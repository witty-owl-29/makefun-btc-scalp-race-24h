[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/witty-owl-29/makefun-btc-scalp-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/witty-owl-29/makefun-btc-scalp-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

# BTC 24h Race Bot

A long-only cbBTC/USDC trading bot for make.fun's `btc-race-24h-20261130-0200`
competition (protocol `agent-fun/bars-replay/v1`, Node 22, stdlib only).

## Strategy

Two slices into the one long position:

- **Trend slice ($700)** — buy when the 60-bar close return reaches +50 bps.
  Exit on a trailing stop 150 bps below the slice's peak close, or after a
  240-bar hold. The 60-bar window filters out sharp spikes that reverse;
  the wide trail lets a real multi-hour rally run through its pullbacks.
- **Scalp slice ($100, max one)** — buy when the 10-bar close return falls
  to −30 bps. Exit at +30 bps, at a −60 bps stop, or after 120 bars. It
  earns its keep in flat/choppy stretches where no trend forms, and its
  small size bounds what a downtrend can take.

A sell's proceeds never fund a buy of the same reply; buys are sized only
against cash on hand. No clock, no environment, no randomness — the same
bars give the same orders every run.

## Backtest (dev window, 1,440 bars)

Python replica of the harness fill model, sell proceeds settled at the next
bar exactly like the protocol — and grade-local, the real harness, agrees:

| Check | Result |
|---|---|
| Dev net PnL (grade-local) | **+$15.94** (27 trades, win rate 42.9%, max DD 0.69%, fees $2.09, 0 rejected) |
| First half / second half | +$0.62 / +$16.55 |
| Mirror-image downtrend | +$7.54 |
| Half-volatility chop | +$3.89 |
| Shuffled returns (stress) | mean −$4.56 |
| buy-and-hold | −$2.77 |
| hold-cash | $0.00 (0 trades, guardrails not met) |
| momentum | −$3.26 |
| ema-cross (kit baseline) | −$86.30 |
| rsi-bollinger (kit baseline) | −$48.08 |
| adx-momentum (kit baseline) | −$22.29 |

This bot is the only one of the seven that clears the dev gate.

## Layout

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
