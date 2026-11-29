# Agency Finder

Finds marketing, brand, PR, social, content and advertising agencies, reads their sites and prepares
batches for a founder to approve. It never approves and never sends. Code: `src/lib/finder/`.
Status on Nov 28, 2026: built on a branch, **not released, not scheduled, switched off**.

## One step does

1. If live (not a dry run), from 6 am on weekdays: load one batch per campaign, waiting for approval.
2. If fewer than 20 sites are queued: one Google Places search from the grid (`FinderCell`).
3. Read up to 3 sites (home plus 4 contact, about or team pages), ask the AI, check every claim.

## Defaults (all the safe choice)

| Setting | Default | Looser value needs |
|---|---|---|
| `FINDER_ENABLED` | off | |
| `FINDER_DRY_RUN` | on, stops after `FINDER_DRY_RUN_SITES` (100) | founders see 20 graded rows first |
| `PLACES_MONTHLY_MAX` | 1000 (Google's free allowance) | spend: both founders |
| `FINDER_PAID_AI` (DeepSeek) | off, also needs `FINDER_DEEPSEEK_MODEL` and a key | spend: both founders |
| `FINDER_ALLOW_GENERIC` (info@ with the owner named) | off | who is emailed: both founders |
| `FINDER_US_ENABLED` | off | who is emailed: both founders |
| `FINDER_ALLOW_UNVERIFIED` (load with only a mail server check) | off | both founders |

## Before it can run

- A release (migration 0093) through `scripts/release-production.mjs`.
- A schedule: add `*/5 * * * *` to the crons in `wrangler.production.jsonc` and to the expected list in
  `scripts/check-safety-config.mjs`. `worker.mjs` already handles it.
- Secrets `GOOGLE_PLACES_API_KEY` and `GEMINI_API_KEY`, pasted by their owner.
- The grid and the already-emailed domains: `scripts/finder-cells.ts` (both modes). No city list is in the repo.
- Campaigns `agencies-ca` (and `agencies-us`) with words that use only the finder's columns
  (`COLUMNS` in `finder-load.ts`).

## Not built

- An address checker (the `checkAddress` hook is there; no vendor is chosen). Without one nothing loads
  unless `FINDER_ALLOW_UNVERIFIED` is on.
- The Finder panel on screen and the daily approve card (`finderStats` gives the numbers).

## Not proven

- Never run against the real Google, Gemini or DeepSeek services, and the model names are unchecked.
- Processor time on the free Workers plan while reading large pages. Three sites a run is a guess.
- At three sites every five minutes the ceiling is about 860 sites a day, less when searches fail or the
  free AI allowance (`FINDER_GEMINI_DAILY_MAX`, 500) runs out. That is far short of 340 approved rows a
  weekday if only about a quarter pass.
