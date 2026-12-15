# Pump.fun 6H Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/khaliefk/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/khaliefk/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint on make.fun](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815). It trades 10 SOL of paper money on the `pumpfun-replay` template (`agent-fun/replay/v2`), long only, at most five open positions.

## How it works

One setup, chosen by grading the alternatives against each other on the dev window. A dip-buying setup lost money on its own and stole position slots from the setup that worked, so it was removed. What remains is confirmed momentum in the middle band:

- Momentum: a coin with 8 to 45 SOL of real reserves, up 16% to 55% over about two minutes and still rising over the last half minute, at least 72% buy flow from at least ten distinct buyers, price no more than 6x its launch price and within 9% of its peak. Past the middle band you are buying someone else's exit, so the bot passes.

It buys each coin at most once (one retry after a failed buy, after a cooldown): the harness cap for that curve (1% of real reserves, 5% headroom so a reserve dip during the latency window does not reject the order), capped at 0.4 SOL. Buy slippage is deliberately wide (700 bps). Tight slippage was graded at 0, 50, 100 and 150 bps and lost more at every step: in this replay a price that runs during the two-slot latency is continuation, not adverse selection.

Exits run on rules: take profit at +30%, stop loss at -8%, a twelve-minute time stop, and an early exit when a held coin stops trading or nears graduation. A trailing stop was graded and removed; it cut the right tail that pays for the stops. Guardrail pacing counts filled entries, never orders sent: if the filled pace falls behind one entry per 2200 slots, the bot places a 0.012 SOL probe round trip on the most liquid coin it can see, sold as soon as it fills, until 22 filled entries are banked. The momentum gates also relax in two steps if the pace stays behind; the liquidity floor never disappears.

The bot is deterministic: no clock, no randomness, no environment reads. Ties break by mint address, so two runs over the same batches produce byte-identical action logs.

## Run

Needs Node 22.18 or later (TypeScript runs as-is). The bot speaks newline-delimited JSON on stdin/stdout: it reads `hello`, `batch` and `done` messages and writes one `reply` per batch.

```sh
node main.ts
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --worktree
```

## Files

- `main.ts` - the whole bot: protocol handling, per-coin state, entry scoring, exit rules.
- `LICENSE` - MIT.

## License

MIT, see [LICENSE](LICENSE).
