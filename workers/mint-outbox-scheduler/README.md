# mint-outbox-scheduler

Cloudflare Workers cron trigger that drains the tracker mint attestation
outbox on a fixed cadence. This worker is intentionally dumb: all batching,
re-verification, retry, and reconciliation logic lives in the tracker's
`POST /api/cron/mint-outbox-retry` route. The worker only forwards the
shared cron secret and surfaces failures into Cloudflare's cron-trigger
observability.

## Why this exists

Work-item completion in the tracker is enqueue-only: it writes a durable
`pending` row into `tracker.mint_attestation_outbox` and returns without
contacting the Bounty Engine. This worker's cron tick is what turns those
pending rows into actual attestations, amortizing engine cold starts across
each batch. Mint latency is bounded by the cron interval (20 minutes) plus
drain time, which the pipeline's `pending`/`failed` ledger states are
designed to tolerate.

## Configuration

| Binding | Kind | Purpose |
| --- | --- | --- |
| `TRACKER_BASE_URL` | var (per environment) | Tracker deployment to drain (`track-stag` / `track`) |
| `TRACKER_CRON_SECRET` | secret | Same value as the tracker deployment's `CRON_SECRET` |

## Deploy

```bash
npm install
npm run deploy              # staging
npm run deploy:production   # production
```

Set the secret once per environment (never commit it):

```bash
npx wrangler secret put TRACKER_CRON_SECRET --env staging
npx wrangler secret put TRACKER_CRON_SECRET --env production
```

Production currently drains to a no-op until the production engine is stood
up (TBE-01), because production completion skips enqueueing while
`BOUNTY_ENGINE_URL` is unconfigured there. Deploy it anyway so the pipeline
activates the moment production wiring lands — no second deploy needed.

## Verification

```bash
npm test
npm run typecheck
```
