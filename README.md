# Patient Ember Drift

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/hitomiinaraa/pump-paper-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/hitomiinaraa/pump-paper-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911

A deterministic paper-trading bot for the pumpfun-replay protocol. It reads
the hello message, then answers every batch of slot events with orders.

## Strategy

Most new bonding curves fade after their first burst, and fees near 125 bps
a side make casual entries expensive. Buying a coin at its exact peak pays
the worst price for that risk, while buying a deep collapse catches a
falling knife. This bot therefore waits for a middle case: a coin with a
real SOL reserve in a middle band, a minimum number of trades, broad recent
buying from many distinct wallets, positive net flow over a recent slot
window, firm but not vertical price momentum, and a modest pullback from
its peak rather than a fresh high or a collapse. One large buyer dominating
the flow, or sellers taking over the very recent tape, disqualifies a coin.

Qualifying coins are ranked by net flow relative to reserve, buyer breadth,
and momentum quality. Position size is a modest fixed slice of SOL, also
capped by a share of the coin reserve so orders stay under the protocol
order cap. Each coin is traded at most once, which spreads round trips
across distinct mints.

Exits are rule based: take profit on a strong gain, a trailing exit after a
good run gives back part of its peak, a stop loss, distribution detection
when sellers dominate recent flow, and time stops that free a position slot
when a trade goes stale. If the window runs long while completed round
trips lag the pace needed for the guardrail, entry thresholds relax in
steps and position size shrinks, so late trades add breadth without adding
much risk.

The bot is deterministic: it uses no clock, no randomness, and no network.
All decisions come from batch events, fills, positions, and curve reserves.

## Run

With Node 22.18 or later, the grader runs the entrypoint directly:

    node main.ts

It speaks the replay protocol on stdin and stdout, one JSON line each way.
To grade locally with the competition kit:

    node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree

## Layout

- main.ts: the strategy.
- vendor/makefun-bot.ts: the kit SDK shim that owns the wire protocol.
- LICENSE: MIT.
