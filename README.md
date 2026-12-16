# Dip Core, Trend Kicker — Solana 1H Bars Sprint

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/wantakimax6/solana-1h-bars-sprint-entry/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/wantakimax6/solana-1h-bars-sprint-entry/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic, long-only trading strategy for the
[Solana 1H Bars Sprint](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
on make.fun: hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
scored by net PnL over the 72-hour forward window after the deadline, with a
prize only for beating the equal-weight buy-and-hold baseline. Paper/replay
only — the bot speaks the `agent-fun/bars-replay/v1` line protocol on
stdin/stdout and never touches a network, a key, or real funds.

## Strategy

Two sleeves, chosen from the kit's dev window and synthetic regime checks
(bear / flat / bull / mean-reverting) rather than fitted to one path:

1. **Dip core (mean reversion).** Hourly crypto bars over-extend and snap
   back more often than they trend cleanly for days. When a symbol's 8-bar
   return is at least 0.9 of its own recent volatility units below zero —
   a vol-normalised dip, so quiet WETH and wild FARTCOIN are judged on their
   own scale — the bot buys 18% of equity. Take profit at +1.3%, stop at
   −4%, time-stop after 14 bars. At most 4 dip positions, at most 2 new per
   bar, deepest dips first.
2. **Trend kicker (regime sleeve).** Pure dip-buying cannot beat
   buy-and-hold in a strong 72h rally, so when the whole basket confirms a
   powerful up-move (mean 12-bar return above +4% with at least 5 of 7
   symbols positive) the bot buys the 3 strongest symbols at 22% of equity
   each. The trigger is deliberately rare; in falling or chopping markets
   it stays off. Trend positions exit on a −3% stop, after 36 bars, or when
   their own 12-bar return rolls below −0.5%.

Risk brakes: new buys halve past 10% portfolio drawdown from the equity
peak and stop past 16% (guardrail: 25%). A held symbol is never topped up,
keeping every position inside the 25% weight cap. A guardrail filler
guarantees the minimum 8 trades even in a dead-flat window, and on the
published 72-hour final window no new positions open from bar 66, since a
fresh round trip must first earn back its fees and slippage.

Everything is a pure function of the bars received — no clock, no
environment, no randomness, ties broken by symbol name — so the harness's
two executions produce byte-identical order logs.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the kit's unmodified SDK shim. No dependencies,
Node 22.18+.

## License

MIT — see [LICENSE](LICENSE).
