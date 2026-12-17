# Strict-Proof Crowd Ladder

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/shincanx/pump17-ladder-m4p8z1/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/shincanx/pump17-ladder-m4p8z1/reward.svg)

Entry for the [make.fun bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123):
a deterministic pump.fun paper-trading bot on the `pumpfun-replay` template.

## Strategy

Two lanes, both built on one rule: never average into a loser.

- **Lane 1 (strict proof):** scout a coin only after broad demand is proven —
  a large real reserve, price well above creation, dozens of distinct buyers,
  recent flow still dominated by buys, and no creator sell.
- **Lane 2 (small scouts):** smaller capped scouts on looser proof, so the
  book trades enough distinct coins, with tighter dead-money exits.
- **Adds only into strength:** position size is added in capped orders only
  while the mark is already clearly above cost, with a slippage limit so a
  fill that would chase a two-slot pump is rejected instead.
- **Banks and exits:** profits are banked in small rungs on the way up; full
  exits (stop-loss, trailing give-back, reserve collapse, creator sell,
  stall, dead-money timeout) also carry a slippage cap, so a sell decided
  just before a waterfall is retried rather than filled at the bottom.

The bot is a pure function of the batches it has seen: no clock, no network,
no randomness, so two executions produce identical orders.

## Run

`main.ts` speaks the `agent-fun/replay/v2` protocol over stdin/stdout using
the vendored shim in `vendor/makefun-bot.ts` (Node 22+, no dependencies).
