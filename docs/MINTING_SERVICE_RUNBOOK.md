# `$SHT` Minting & Attestation Service Runbook

This repository is the standalone home of the `$SHT` Minting & Attestation Service. The minting boundary remains isolated under `src/lib/minting/` so it can still be embedded in another host during emergency bootstrap, but the canonical deployment is the Express service in this repository.

---

## 1. Local Boot & Verification

```bash
# Install dependencies
npm ci

# Configure local environment (placeholders only; never commit real secrets)
cp .env.example .env

# Typecheck, test suite, and build
npx tsc --noEmit
npm test
npm run build

# Start locally
npm run dev
```

Verify health locally:

```bash
# Public healthcheck (Cache-Control: no-store, no policy/outbox details)
curl -i http://localhost:4000/api/v1/mint/health

# Internal diagnostics (requires matching INTERNAL_HEALTH_TOKEN)
curl -i -H "x-health-token: $INTERNAL_HEALTH_TOKEN" http://localhost:4000/api/v1/mint/health
```

---

## 2. Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `SUPABASE_URL` | Yes | — | Supabase project URL (`-stag` for staging). |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | — | Server-side service-role key (never expose to browsers). |
| `MINT_SERVICE_SECRET` | Yes | — | Shared bearer / HMAC-SHA256 secret for `/api/v1/mint/attest`, `/api/v1/mint/reconcile`, and `/api/v1/bounties/attest`. |
| `ENGINE_API_KEY` | Yes (prod) | — | Bearer/API key for the legacy authenticated engine routes. |
| `GATEWAY_APP_CREDENTIALS` | Yes (prod) | — | JSON map of cross-app gateway bearer tokens and distinct HMAC signing secrets. Legacy `GATEWAY_APP_KEYS` is accepted as a fallback alias. |
| `BOUNTY_ENGINE_URL` | Callers | `https://bounty-stag.sunshade.icu` | Staging/production base URL for upstream callers. |
| `INTERNAL_HEALTH_TOKEN` | Optional | — | Enables `policy` and `outbox` diagnostics on `GET /api/v1/mint/health` via `x-health-token`. |
| `ADMIN_OVERRIDE_KEY` | Yes (prod) | — | Required (`x-admin-key`) on `POST /api/v1/mint/reconcile`. |
| `ENABLE_DIRECT_EXECUTION_MINT` | No | `false` | Second safety lock (in addition to `public.mint_policy_config.enable_direct_execution_mint`). Keep `false` during Attributed Pool Capture. |

In production, the server bootstrap fails closed before listening when required secrets are missing or `SUPABASE_URL` is not a valid HTTPS URL. This prevents Render from reporting a healthy service that cannot reach the ledger or authenticate mutations.

All authenticated minting routes reject browser-originated requests (`Origin`, `Sec-Fetch-Mode`, `Sec-Fetch-Site`, `Sec-Fetch-Dest`) with `403`, compressed bodies with `415`, and missing/invalid bearer or HMAC credentials with `401`. Never log or return secrets in error payloads or unauthenticated health responses.

---

## 3. Supavisor Transaction Pooling (`port 6543`) Compatibility

The database migration `supabase/migrations/20261225130000_minting_service_attestations.sql` in `sunshade-db-platform` is designed specifically for Supavisor / PgBouncer transaction pooling on port `6543`:

- Uses **transaction-scoped** `pg_catalog.pg_advisory_xact_lock(...)` (never session-scoped `pg_advisory_lock`).
- Sets `SET lock_timeout = '3s'` and `SET search_path = ''` on `public.attest_and_mint_sht(...)`.
- Uses `persistSession: false` and `autoRefreshToken: false` in `src/db/supabaseClient.ts`.
- Idempotency is enforced both by advisory lock **and** partial unique indexes on `idempotency_key` and `(work_item_ref, mint_stream)`, with a `unique_violation` fallback returning `already_minted: true`.
- Uses `auth.role()` for `service_role` checks (never legacy `request.jwt.claim.role`, per `SEC-L-001`).

---

## 4. `M_neglect` Pre-Launch Freeze & Launch-Gate Checklist

The neglect multiplier `M_neglect` is strictly frozen at `1.0` whenever `public.mint_policy_config.neglect_multiplier_enabled` is `false` **or** `board_published_at` is `NULL`.

Before flipping `M_neglect` live:

- [ ] Confirm `public.efficiency_mint_attestations`, `public.infrastructure_artifacts`, and `public.mint_policy_config` migrations are deployed on staging and production.
- [ ] Run `supabase/test_minting_service_attestations.sql`, `supabase/test_mint_surface_invariant.sql`, `supabase/test_security_posture_invariants.sql`, and `supabase/test_sec_l001_service_claims.sql`.
- [ ] Run `POST /api/v1/mint/reconcile` (`{ "dryRun": true }`) and confirm `supply.invariant_balanced === true`.
- [ ] Verify public bounty board is published and contributors have visibility into aging items.
- [ ] Set `board_published_at = now()` and `neglect_multiplier_enabled = true` on `public.mint_policy_config` (`id = 1`) so neglect clocks start strictly from publication time.
- [ ] Confirm `ENABLE_DIRECT_EXECUTION_MINT` remains `false` until Phase 2 PayPal escrow and 1099-NEC compliance gates are signed off.

---

## 5. Runtime & Patch Baselines

- **Node.js (Standalone / Container):** Target Node `26.15.0+` Active LTS (`docker/minting-service.Dockerfile` defaults to `NODE_VERSION=26.15.0-alpine`). Supported patched fallback lines: `24.24.0+` or `22.24.0+`.
- **Next.js (if co-hosted in `sunshade-hub`):** Verify patched baseline `next >= 16.5.2` (16.x line) or `next >= 15.5.31` (15.x line) before mounting `src/lib/minting/` inside a Next.js App Router host.

---

## 5b. Render Production Activation Checklist (TBE-01)

The production service `sunshade-minting-service` (`bounty.sunshade.icu`) is defined alongside staging in `render.yaml`. Unlike initial Blueprint creation, **dashboard blueprint syncs do not prompt for `sync: false` secrets** — after the sync creates the production service, set every required secret manually on the new service in the Render dashboard before expecting a healthy deploy:

`SUPABASE_URL` (production project), `SUPABASE_SERVICE_ROLE_KEY` (production service-role key), `MINT_SERVICE_SECRET`, `ENGINE_API_KEY`, `INTERNAL_HEALTH_TOKEN`, `ADMIN_OVERRIDE_KEY`, and `GATEWAY_APP_CREDENTIALS`. Use distinct values from staging everywhere. The server fails closed before listening until all required values are present, so a crash-looping service at this stage is the expected activation gate, not a defect.

Then, in order: verify public health returns HTTP 200 with `Cache-Control: no-store`; confirm internal diagnostics with `x-health-token`; run an authenticated reconcile dry run; complete the Render custom-domain flow and DNS for `bounty.sunshade.icu`; only then wire production callers (`BOUNTY_ENGINE_URL` + `BOUNTY_ENGINE_API_KEY` = `MINT_SERVICE_SECRET` in the tracker) and re-enable the production cron trigger on the mint-outbox-scheduler worker.

---

## 6. Render Staging Activation Checklist

The canonical infrastructure blueprint is `render.yaml` at the repository root. It builds `docker/minting-service.Dockerfile`, attaches `bounty-stag.sunshade.icu`, and keeps every secret as `sync: false` so no credential enters git.

1. Merge the deployment-hardening change to `staging`.
2. In Render, choose **New > Blueprint**, select this repository, link the `staging` branch, and validate the plan. If using the Render CLI locally, `render blueprints validate render.yaml` is the preflight check.
3. Approve the plan and provide the prompted secret values: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `MINT_SERVICE_SECRET`, `INTERNAL_HEALTH_TOKEN`, `ADMIN_OVERRIDE_KEY`, `ENGINE_API_KEY`, and `GATEWAY_APP_CREDENTIALS`. Never commit these values.
4. Finish the Render custom-domain flow for `bounty-stag.sunshade.icu` and create or verify the required DNS record in the SunShade DNS provider.
5. Confirm the public healthcheck returns HTTP `200` with `Cache-Control: no-store`, then confirm internal diagnostics with `x-health-token` and run an authenticated `POST /api/v1/mint/reconcile` dry run.
6. Only after those checks pass, update `BOUNTY_ENGINE_URL` and server-only service-token configuration in upstream callers (`sunshade-tracker`, `sunshade-hub`, and game services), then retry failed mint outbox rows through the existing retry path.
