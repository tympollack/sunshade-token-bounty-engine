# `$SHT` Minting & Attestation Service Runbook

This service is currently **co-hosted** inside `@sunshade/token-bounty-engine` under the isolated boundary `src/lib/minting/` so no new repository is required today while keeping standalone Render extraction turnkey.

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
| `BOUNTY_ENGINE_URL` | Callers | `https://bounty-stag.sunshade.icu` | Staging/production base URL for upstream callers. |
| `INTERNAL_HEALTH_TOKEN` | Optional | — | Enables `policy` and `outbox` diagnostics on `GET /api/v1/mint/health` via `x-health-token`. |
| `ADMIN_OVERRIDE_KEY` | Yes (prod) | — | Required (`x-admin-key`) on `POST /api/v1/mint/reconcile`. |
| `ENABLE_DIRECT_EXECUTION_MINT` | No | `false` | Second safety lock (in addition to `public.mint_policy_config.enable_direct_execution_mint`). Keep `false` during Attributed Pool Capture. |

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

## 6. Standalone Render Extraction Checklist (Phase 2 / Phase 3)

Once Phase 2 PayPal webhooks and Phase 3 reconciliation daemons warrant a dedicated service:

1. Create a new repository containing `package.json`, `tsconfig.json`, `src/lib/minting/`, `src/db/supabaseClient.ts`, `tests/minting/mintService.test.ts`, `docker/minting-service.Dockerfile`, and `docker/render.minting-service.yaml` (rename to `render.yaml`).
2. Add a minimal Express entrypoint mounting `createMintingServiceRouter(new MintService())` at `/api/v1` with raw-body capture and compressed-body rejection (`415`).
3. Verify zero `@sunshade/*` or host-specific imports remain inside `src/lib/minting/`.
4. Provision staging & production services on Render using `render.yaml`, setting all `sync: false` secrets (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `MINT_SERVICE_SECRET`, `INTERNAL_HEALTH_TOKEN`, `ADMIN_OVERRIDE_KEY`).
5. Update `BOUNTY_ENGINE_URL` in upstream callers (`sunshade-hub`, `sunshade-tracker`, game services) to point at the new Render hostname and confirm `/api/v1/mint/health` returns HTTP `200`.
6. Remove or proxy the legacy co-hosted routes only after traffic drains cleanly.
