// Strict-proof crowd ladder for the pump.fun 6h paper replay.
//
// The hello message opens the run, each batch carries the events of one
// slot, and the reply is a list of orders for that slot. Most coins that
// look exciting are already at their top, so this bot only scouts a coin
// after strict proof of broad demand: a large real reserve, a price well
// above creation, and dozens of distinct buyers with recent flow still
// dominated by buys and no creator sell. The scout is one capped order.
// Size is only added while the position is already winning by a clear
// margin -- hammer adds into strength, never averaging into a loser --
// and each add is a capped order with a slippage limit, so a fill that
// would chase a two-slot pump is rejected for free instead. Profits are
// banked in small rungs on the way up. Exits use a slippage cap too, so a
// sell decided just before a waterfall is rejected and retried rather
// than filled at the bottom of the cascade; the full exit triggers are a
// stop-loss, a trailing give-back, a reserve collapse, a creator sell
// while barely profitable, a stall, or a dead-money timeout. Everything
// is a pure function of the batches seen, so two runs match byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Curve, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// --- entry: strict proof of broad demand ---------------------------------
const MIN_REAL_SOL = 18.0;
const MAX_REAL_SOL = 55.0;
const MIN_AGE_SLOTS = 20;
const MAX_AGE_SLOTS = 3200;
const MIN_VS_CREATE = 2.2;
const MAX_VS_CREATE = 8.0;
const ENTRY_MAX_DIP = 0.15;      // price within this of its peak
const MIN_BUYS = 90;
const MIN_UNIQUE_BUYERS = 80;
const MIN_BUY_SHARE = 0.62;      // cumulative buy volume share
const RECENT_WINDOW = 400;       // slots
const MIN_RECENT_UNIQUE = 40;
const MIN_RECENT_BUY_SHARE = 0.58;
const MIN_RECENT_BUY_SOL = 2.0;

// --- adds: only into a winning position ----------------------------------
const ADD_MIN_X = 1.32;          // mark/cost needed before adding size
const ADD_MAX_DIP = 0.12;
const ADD_MAX_VS_CREATE = 13.0;
const ADD_MIN_BUY_SHARE = 0.50;  // recent window
const SEAT_FRAC = 0.85;          // max cost as a share of equity
const CASH_KEEP_SOL = 0.4;
const MIN_BUY_SOL = 0.01;

// --- exits and banks ------------------------------------------------------
const BANKS: [number, number][] = [
  [1.25, 0.12], [1.5, 0.14], [1.8, 0.16], [2.2, 0.18], [2.8, 0.20], [3.6, 0.25], [5.0, 0.30],
];
const STOP_LOSS_X = 0.50;
const TRAIL_ARM_X = 1.45;
const TRAIL_GIVEBACK = 0.40;     // exit this far below peak price
const RESERVE_DROP = 0.60;       // exit at this share of peak real reserve
const CREATOR_EXIT_X = 1.25;
const DEAD_SLOTS = 700;
const DEAD_X = 1.02;
const STALL_SLOTS = 900;
const MAX_HOLD_SLOTS = 6000;

const SLIP_BUY_BPS = 300;
const SLIP_SELL_BPS = 500;

interface Coin {
  created: number;
  createPrice: number;
  peakPrice: number;
  buys: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  recent: { slot: number; isBuy: boolean; amount: number; user: string }[];
  lastTrade: number;
  creator: string;
  creatorSold: boolean;
}

interface Entered {
  lane: number;
  firstSlot: number;
  peakX: number;
  peakPrice: number;
  peakReal: bigint;
  banked: boolean[];
}

const coins = new Map<string, Coin>();
const entered = new Map<string, Entered>();
const exitedAt = new Map<string, number>();

function priceOf(curve: Curve): number {
  if (curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function noteEvents(state: BotState, batch: Batch): string[] {
  const slot = batch.slot;
  const touched: string[] = [];
  for (const e of batch.events) {
    const curve = state.curves.get(e.mint);
    if (!curve) continue;
    const price = priceOf(curve);
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          created: slot, createPrice: price, peakPrice: price, buys: 0,
          buyVol: 0, sellVol: 0, buyers: new Set(), recent: [],
          lastTrade: slot, creator: e.creator, creatorSold: false,
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = {
        created: slot, createPrice: price, peakPrice: price, buys: 0,
        buyVol: 0, sellVol: 0, buyers: new Set(), recent: [],
        lastTrade: slot, creator: e.creator, creatorSold: false,
      };
      coins.set(e.mint, coin);
    }
    const amount = Number(e.sol_amount ?? 0);
    if (e.is_buy) {
      coin.buys += 1;
      coin.buyVol += amount;
      coin.buyers.add(e.user);
    } else {
      coin.sellVol += amount;
      if (e.user === coin.creator) coin.creatorSold = true;
    }
    coin.lastTrade = slot;
    if (price > coin.peakPrice) coin.peakPrice = price;
    coin.recent.push({ slot, isBuy: !!e.is_buy, amount, user: e.user });
    while (coin.recent.length && coin.recent[0].slot < slot - 600) coin.recent.shift();
    touched.push(e.mint);
  }
  return touched;
}

function recentFlow(coin: Coin, slot: number, window: number) {
  let buy = 0;
  let sell = 0;
  const users = new Set<string>();
  for (const r of coin.recent) {
    if (r.slot < slot - window) continue;
    if (r.isBuy) {
      buy += r.amount;
      users.add(r.user);
    } else {
      sell += r.amount;
    }
  }
  return { buy, sell, unique: users.size };
}

function entryScore(state: BotState, mint: string, slot: number): number | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete) return null;
  const age = slot - coin.created;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  const price = priceOf(curve);
  if (price <= 0 || coin.createPrice <= 0) return null;
  const vsCreate = price / coin.createPrice;
  if (vsCreate < MIN_VS_CREATE || vsCreate > MAX_VS_CREATE) return null;
  if (price < coin.peakPrice * (1 - ENTRY_MAX_DIP)) return null;
  if (coin.buys < MIN_BUYS || coin.buyers.size < MIN_UNIQUE_BUYERS) return null;
  const total = coin.buyVol + coin.sellVol;
  if (total <= 0 || coin.buyVol / total < MIN_BUY_SHARE) return null;
  if (coin.creatorSold) return null;
  const flow = recentFlow(coin, slot, RECENT_WINDOW);
  if (flow.unique < MIN_RECENT_UNIQUE) return null;
  if (flow.buy + flow.sell > 0 && flow.buy / (flow.buy + flow.sell) < MIN_RECENT_BUY_SHARE) return null;
  if (flow.buy < MIN_RECENT_BUY_SOL * SOL) return null;
  return flow.unique * 2.0 + Math.min(flow.buy / SOL, 5) * 1.5
    + Math.min(vsCreate, 6) * 0.8 + Math.min(realSol, 20) * 0.15
    + coin.buyers.size * 0.05;
}

function pendingMints(state: BotState, side: string): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

function equityLamports(state: BotState): number {
  let eq = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) eq += Number(holding.token_amount) * priceOf(curve);
  }
  return eq;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const touched = noteEvents(state, batch);
  const caps = state.hello.caps;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const orders: OrderInput[] = [];
  const room = () => orders.length < caps.max_orders_per_batch;
  const equity = equityLamports(state);

  // Exits and banks first.
  const selling = pendingMints(state, 'sell');
  for (const [mint, holding] of state.positions) {
    if (!room() || selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    const info = entered.get(mint);
    const coin = coins.get(mint);
    if (!curve || !info) continue;
    const price = priceOf(curve);
    const x = holding.cost_lamports > 0n
      ? (Number(holding.token_amount) * price) / Number(holding.cost_lamports)
      : 0;
    if (x > info.peakX) info.peakX = x;
    if (price > info.peakPrice) info.peakPrice = price;
    if (curve.real_quote_reserves > info.peakReal) info.peakReal = curve.real_quote_reserves;
    let full = false;
    if (curve.complete) full = true;
    else if (info.lane === 2 && x <= 0.72) full = true;
    else if (info.lane === 2 && slot - info.firstSlot >= 500 && x < 1.05) full = true;
    else if (x <= STOP_LOSS_X) full = true;
    else if (info.peakX >= TRAIL_ARM_X && price <= info.peakPrice * (1 - TRAIL_GIVEBACK)) full = true;
    else if (info.peakReal > 0n
      && curve.real_quote_reserves <= (info.peakReal * BigInt(Math.round(RESERVE_DROP * 100))) / 100n) full = true;
    else if (slot - info.firstSlot >= MAX_HOLD_SLOTS) full = true;
    else if (coin && slot - coin.lastTrade >= STALL_SLOTS) full = true;
    else if (slot - info.firstSlot >= DEAD_SLOTS && x < DEAD_X) full = true;
    else if (coin && coin.creatorSold && x < CREATOR_EXIT_X) full = true;
    if (full) {
      orders.push({
        side: 'sell', mint, token_amount: holding.token_amount,
        max_slippage_bps: SLIP_SELL_BPS,
      });
      free -= tx;
      exitedAt.set(mint, slot);
      continue;
    }
    for (let i = 0; i < BANKS.length; i++) {
      if (x >= BANKS[i][0] && !info.banked[i]) {
        info.banked[i] = true;
        const tokens = (holding.token_amount * BigInt(Math.round(BANKS[i][1] * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIP_SELL_BPS });
          free -= tx;
        }
        break;
      }
    }
  }

  // Adds: only while the position is already winning clearly.
  const buying = pendingMints(state, 'buy');
  for (const [mint, info] of entered) {
    if (!room() || exitedAt.has(mint) || buying.has(mint) || selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    const coin = coins.get(mint);
    const holding = state.positions.get(mint);
    if (!curve || curve.complete || !coin || !holding) continue;
    const price = priceOf(curve);
    if (price < info.peakPrice * (1 - ADD_MAX_DIP)) continue;
    if (coin.createPrice > 0 && price / coin.createPrice > ADD_MAX_VS_CREATE) continue;
    if (coin.creatorSold) continue;
    const flow = recentFlow(coin, slot, 600);
    if (flow.buy + flow.sell > 0 && flow.buy / (flow.buy + flow.sell) < ADD_MIN_BUY_SHARE) continue;
    const spent = holding.cost_lamports;
    const x = spent > 0n ? (Number(holding.token_amount) * price) / Number(spent) : 0;
    if (x < (info.lane === 2 ? 1.4 : ADD_MIN_X)) continue;
    const seat = BigInt(Math.round((info.lane === 2 ? 0.12 : SEAT_FRAC) * equity));
    const want = seat - spent;
    if (want < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
    const cap = state.maxBuyLamports(mint);
    const amount = want < cap ? want : cap;
    if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
    if (free - amount - tx < BigInt(Math.round(CASH_KEEP_SOL * SOL))) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIP_BUY_BPS });
    free -= amount + tx;
  }

  // Fresh scouts, best score first.
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && room()) {
    const seen = new Set<string>();
    const candidates: { score: number; mint: string }[] = [];
    for (const mint of touched) {
      if (seen.has(mint) || entered.has(mint) || state.positions.has(mint)) continue;
      seen.add(mint);
      const score = entryScore(state, mint, slot);
      if (score !== null) candidates.push({ score, mint });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      if (slotsFree <= 0 || !room()) break;
      const amount = state.maxBuyLamports(cand.mint);
      if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
      if (free - amount - tx < BigInt(Math.round(CASH_KEEP_SOL * SOL))) continue;
      orders.push({
        side: 'buy', mint: cand.mint, quote_lamports: amount,
        max_slippage_bps: SLIP_BUY_BPS,
      });
      free -= amount + tx;
      slotsFree -= 1;
      entered.set(cand.mint, {
        lane: 1, firstSlot: slot, peakX: 1.0, peakPrice: priceOf(state.curves.get(cand.mint)!),
        peakReal: state.curves.get(cand.mint)!.real_quote_reserves,
        banked: BANKS.map(() => false),
      });
    }
  }

  // Lane 2: small scouts on looser proof, only with a spare slot and cash,
  // so the book still trades at least twenty coins. No averaging down:
  // adds need an even clearer win than lane 1.
  if (room() && state.committedPositionCount() < 4 && free > BigInt(2 * SOL)) {
    const seen2 = new Set<string>();
    const cand2: { score: number; mint: string }[] = [];
    for (const mint of touched) {
      if (seen2.has(mint) || entered.has(mint) || state.positions.has(mint)) continue;
      seen2.add(mint);
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.creatorSold) continue;
      const age = slot - coin.created;
      if (age < 15 || age > 1500) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < 8 || realSol > 45) continue;
      const price = priceOf(curve);
      if (price <= 0 || coin.createPrice <= 0) continue;
      const vs = price / coin.createPrice;
      if (vs < 1.8 || vs > 7) continue;
      if (price < coin.peakPrice * 0.85) continue;
      if (coin.buyers.size < 25) continue;
      const flow = recentFlow(coin, slot, RECENT_WINDOW);
      if (flow.unique < 18) continue;
      if (flow.buy + flow.sell > 0 && flow.buy / (flow.buy + flow.sell) < 0.58) continue;
      cand2.push({ score: flow.unique + coin.buyers.size * 0.1, mint });
    }
    cand2.sort((a, b) => b.score - a.score);
    for (const cand of cand2) {
      if (!room() || state.committedPositionCount() >= 4) break;
      const cap = state.maxBuyLamports(cand.mint);
      const scout = BigInt(Math.round(0.10 * SOL));
      const amount = cap < scout ? cap : scout;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
      if (free - amount - tx < BigInt(Math.round(CASH_KEEP_SOL * SOL))) continue;
      orders.push({
        side: 'buy', mint: cand.mint, quote_lamports: amount,
        max_slippage_bps: SLIP_BUY_BPS,
      });
      free -= amount + tx;
      entered.set(cand.mint, {
        lane: 2, firstSlot: slot, peakX: 1.0,
        peakPrice: priceOf(state.curves.get(cand.mint)!),
        peakReal: state.curves.get(cand.mint)!.real_quote_reserves,
        banked: BANKS.map(() => false),
      });
      break;
    }
  }
  return orders;
}

await runBot({ onBatch });
