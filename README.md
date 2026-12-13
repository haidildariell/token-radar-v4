# Token Radar v4

[![make.fun bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/haidildariell/token-radar-v4/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/haidildariell/token-radar-v4/reward.svg)](https://make.fun/bounty/token-radar-01)

Bounty: https://make.fun/bounty/token-radar-01

An implied-value radar for protocols that record no token yet, built for the
make.fun token-radar-01 bounty. `main.ts` (Node 22, standard library only)
reads the sealed snapshot, classifies every protocol into exactly one ledger
bucket (ranked / live-token / set-aside), fits a value model and a launch-odds
model with sequential term selection (slug-length placebos must be rejected),
prices a $7,500 / 12-week farm scenario per row, and writes `board.json`, a
static dashboard, and `dossier.json` via the vendored `vendor/makefun-board.ts`.

Run locally:

```
mkdir -p out
SNAPSHOT_PATH=<snapshot.json> OUTPUT_DIR=out node main.ts
```

The dashboard is static and renders with no network; its integrity strip
recomputes the board checksum, watchlist coverage, ledger accounting and the
value-formula refit in the browser from the shipped data.

## License

MIT — see `LICENSE`.
