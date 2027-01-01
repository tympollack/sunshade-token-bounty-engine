import { createHmac } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import express from 'express';
import request from 'supertest';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app';
import {
  DEFAULT_MINT_POLICY,
  SYSTEM_ECOSYSTEM_POOL_WALLET,
  calculateAttributedPatronage,
  computeUpkeepYield,
  resolveNeglectMultiplier,
} from '../../src/lib/minting/calculations';
import {
  MintService,
  SupabaseMintRepository,
  type AttestAndMintRpcParams,
  type AttestAndMintRpcResult,
  type InfrastructureArtifactRecord,
  type MintOutboxRow,
  type MintServiceRepository,
  type SupplyTotalsSnapshot,
} from '../../src/lib/minting/mintService';
import { createMintingServiceRouter } from '../../src/lib/minting/router';
import type { MintPolicyConfig, MintStream } from '../../src/lib/minting/schemas';

class InMemoryMintRepository implements MintServiceRepository {
  policy: MintPolicyConfig = { ...DEFAULT_MINT_POLICY };
  artifacts = new Map<string, InfrastructureArtifactRecord>();
  attestationsByKey = new Map<string, AttestAndMintRpcResult>();
  attestationsByWorkItemStream = new Map<string, AttestAndMintRpcResult>();
  walletBalances = new Map<string, number>();
  ledgerRows: Array<{
    work_item_id: string;
    mint_stream: string;
    wallet: string;
    amount: number;
    idempotency_key: string;
  }> = [];
  outboxRows: MintOutboxRow[] = [];
  rpcCalls = 0;

  async getPolicyConfig(): Promise<MintPolicyConfig> {
    return { ...this.policy };
  }

  async getInfrastructureArtifact(
    artifactRefId: string
  ): Promise<InfrastructureArtifactRecord | null> {
    const existing = this.artifacts.get(artifactRefId);
    return existing ? { ...existing } : null;
  }

  private creditWallet(wallet: string, amount: number): number {
    const next = (this.walletBalances.get(wallet) ?? 0) + amount;
    this.walletBalances.set(wallet, next);
    return next;
  }

  async attestAndMintSht(params: AttestAndMintRpcParams): Promise<AttestAndMintRpcResult> {
    this.rpcCalls += 1;
    const normalizedWorkItemId = params.p_work_item_id.toLowerCase();
    const streamKey = `${normalizedWorkItemId}::${params.p_mint_stream}`;
    const existing =
      this.attestationsByKey.get(params.p_idempotency_key) ??
      this.attestationsByWorkItemStream.get(streamKey);

    if (existing) {
      return {
        ...existing,
        already_minted: true,
        surplus_amount_sht: 0,
        surplus_mint_stream: null,
      };
    }

    if (params.p_artifact_ref_id) {
      const artifact = this.artifacts.get(params.p_artifact_ref_id);
      if (artifact) {
        artifact.cumulative_uses += 1;
        artifact.last_invoked_at = new Date().toISOString();
      }
    }

    const recipientWalletId =
      params.p_mint_stream === 'ECOSYSTEM_UPKEEP_MINT' ||
      params.p_mint_stream === 'ATTRIBUTED_POOL_MINT'
        ? SYSTEM_ECOSYSTEM_POOL_WALLET
        : params.p_recipient_wallet_id;

    let walletBalance = this.walletBalances.get(recipientWalletId) ?? 0;
    if (params.p_amount_sht > 0) {
      this.ledgerRows.push({
        work_item_id: normalizedWorkItemId,
        mint_stream: params.p_mint_stream,
        wallet: recipientWalletId,
        amount: params.p_amount_sht,
        idempotency_key: params.p_idempotency_key,
      });
      walletBalance = this.creditWallet(recipientWalletId, params.p_amount_sht);
    }

    // Atomic dual-leg surplus mint inside the same RPC call
    const surplusAmount = params.p_surplus_amount_sht ?? 0;
    let surplusStream: MintStream | null = null;
    if (surplusAmount > 0) {
      surplusStream = params.p_artifact_ref_id ? 'ATTRIBUTED_POOL_MINT' : 'ECOSYSTEM_UPKEEP_MINT';
      this.ledgerRows.push({
        work_item_id: normalizedWorkItemId,
        mint_stream: surplusStream,
        wallet: SYSTEM_ECOSYSTEM_POOL_WALLET,
        amount: surplusAmount,
        idempotency_key: `${params.p_idempotency_key}:surplus`,
      });
      this.creditWallet(SYSTEM_ECOSYSTEM_POOL_WALLET, surplusAmount);
    }

    const created: AttestAndMintRpcResult = {
      already_minted: false,
      amount_sht: params.p_amount_sht,
      recipient_wallet_id: recipientWalletId,
      mint_stream: params.p_mint_stream,
      wallet_balance: walletBalance,
      surplus_amount_sht: surplusAmount,
      surplus_mint_stream: surplusStream,
      attestation: {
        work_item_ref: normalizedWorkItemId,
        mint_stream: params.p_mint_stream,
        idempotency_key: params.p_idempotency_key,
        amount_sht: params.p_amount_sht,
        recipient_wallet_id: recipientWalletId,
        patronage_credit_awarded: params.p_patronage_credit_awarded,
      },
    };

    this.attestationsByKey.set(params.p_idempotency_key, created);
    this.attestationsByWorkItemStream.set(streamKey, created);
    return created;
  }

  async listDueOutboxItems(limit: number): Promise<{ available: boolean; items: MintOutboxRow[] }> {
    const items = this.outboxRows
      .filter((row) => row.status === 'pending' || row.status === 'failed')
      .slice(0, limit);
    return { available: true, items };
  }

  async markOutboxItemStatus(
    id: string,
    status: 'attested' | 'failed',
    attempts: number
  ): Promise<void> {
    const row = this.outboxRows.find((r) => r.id === id);
    if (row) {
      row.status = status;
      row.attempts = attempts;
    }
  }

  async getOutboxDepth(): Promise<{ available: boolean; pending: number; failed: number }> {
    return {
      available: true,
      pending: this.outboxRows.filter((r) => r.status === 'pending').length,
      failed: this.outboxRows.filter((r) => r.status === 'failed').length,
    };
  }

  async getSupplyTotals(): Promise<SupplyTotalsSnapshot> {
    const minted = this.ledgerRows.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0);
    const burned = this.ledgerRows
      .filter((r) => r.amount < 0)
      .reduce((s, r) => s + Math.abs(r.amount), 0);
    const escrowed = this.walletBalances.get(SYSTEM_ECOSYSTEM_POOL_WALLET) ?? 0;
    let circulating = 0;
    for (const [wallet, balance] of this.walletBalances.entries()) {
      if (wallet !== SYSTEM_ECOSYSTEM_POOL_WALLET) circulating += balance;
    }
    const drift = minted - (circulating + burned + escrowed);
    return {
      available: true,
      minted_total: minted,
      circulating_total: circulating,
      burned_total: burned,
      escrowed_total: escrowed,
      drift,
      invariant_balanced: drift === 0,
    };
  }
}

const TEST_MINT_SECRET = 'test-mint-service-secret-value';
const TEST_HEALTH_TOKEN = 'test-internal-health-token';
const TEST_ADMIN_KEY = 'test-admin-override-key';
const TEST_USER_ID = '11111111-1111-4111-8111-111111111111';
const TEST_TENANT_ID = '22222222-2222-4222-8222-222222222222';
const TEST_PROJECT_ID = '33333333-3333-4333-8333-333333333333';

function signBody(body: string, secret: string, timestamp?: number): string {
  const hmac = createHmac('sha256', secret);
  if (timestamp !== undefined) {
    hmac.update(`${timestamp}.`, 'utf8');
  }
  hmac.update(body, 'utf8');
  return `sha256=${hmac.digest('hex')}`;
}

describe('Minting Service Invariant Suite', () => {
  let repo: InMemoryMintRepository;
  let mintService: MintService;
  let app: ReturnType<typeof createApp>;

  const savedEnv = {
    MINT_SERVICE_SECRET: process.env.MINT_SERVICE_SECRET,
    INTERNAL_HEALTH_TOKEN: process.env.INTERNAL_HEALTH_TOKEN,
    ADMIN_OVERRIDE_KEY: process.env.ADMIN_OVERRIDE_KEY,
    ENABLE_DIRECT_EXECUTION_MINT: process.env.ENABLE_DIRECT_EXECUTION_MINT,
  };

  beforeEach(() => {
    process.env.MINT_SERVICE_SECRET = TEST_MINT_SECRET;
    process.env.INTERNAL_HEALTH_TOKEN = TEST_HEALTH_TOKEN;
    process.env.ADMIN_OVERRIDE_KEY = TEST_ADMIN_KEY;
    process.env.ENABLE_DIRECT_EXECUTION_MINT = 'false';

    repo = new InMemoryMintRepository();
    repo.artifacts.set('art-core-router', {
      artifact_ref_id: 'art-core-router',
      builder_user_id: 'builder-001',
      cumulative_uses: 0,
      survival_ratio: 1.0,
    });

    mintService = new MintService({ repository: repo });
    app = createApp({ mintService });
  });

  afterEach(() => {
    process.env.MINT_SERVICE_SECRET = savedEnv.MINT_SERVICE_SECRET;
    process.env.INTERNAL_HEALTH_TOKEN = savedEnv.INTERNAL_HEALTH_TOKEN;
    process.env.ADMIN_OVERRIDE_KEY = savedEnv.ADMIN_OVERRIDE_KEY;
    process.env.ENABLE_DIRECT_EXECUTION_MINT = savedEnv.ENABLE_DIRECT_EXECUTION_MINT;
  });

  it('1. Duplicate Idempotency-Key and (work_item_id, mint_stream) replay returns already_minted=true, zero new amount, and zero new patronage', async () => {
    const payload = {
      work_item_id: 'task-idem-001',
      tenant_id: TEST_TENANT_ID,
      project_id: TEST_PROJECT_ID,
      ledger_mode: 'audited_production',
      artifact_ref_id: 'art-core-router',
      proof_ref: { commit_sha: 'abcdef1234567890' },
    };

    const first = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-key-001')
      .send(payload);

    expect(first.status).toBe(200);
    expect(first.body.already_minted).toBe(false);
    expect(first.body.amount_sht).toBe(15000);
    expect(first.body.recipient_wallet_id).toBe(SYSTEM_ECOSYSTEM_POOL_WALLET);
    expect(first.body.mint_stream).toBe('ATTRIBUTED_POOL_MINT');
    expect(first.body.patronage_credit_awarded).toBe(2500);
    expect(first.body.attestation.patronage_credit_awarded).toBe(2500);

    // Replay with identical Idempotency-Key (artifact uses is now 1)
    const replayByKey = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-key-001')
      .send(payload);

    expect(replayByKey.status).toBe(200);
    expect(replayByKey.body.already_minted).toBe(true);
    expect(replayByKey.body.amount_sht).toBe(0);
    expect(replayByKey.body.patronage_credit_awarded).toBe(0);
    expect(replayByKey.body.attestation.patronage_credit_awarded).toBe(2500);

    // Replay with different Idempotency-Key but same (work_item_id, mint_stream)
    const replayByStream = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-key-002')
      .send(payload);

    expect(replayByStream.status).toBe(200);
    expect(replayByStream.body.already_minted).toBe(true);
    expect(replayByStream.body.amount_sht).toBe(0);
    expect(replayByStream.body.patronage_credit_awarded).toBe(0);
    expect(replayByStream.body.attestation.patronage_credit_awarded).toBe(2500);

    expect(repo.ledgerRows).toHaveLength(1);
    expect(repo.artifacts.get('art-core-router')?.cumulative_uses).toBe(1);

    // Cross-app bounty replay returns duplicate: true with 0 additional $SHT
    const bountyFirst = await request(app)
      .post('/api/v1/bounties/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .send({
        userId: TEST_USER_ID,
        originApp: 'cozy',
        bountySlug: 'first-post-badge',
        idempotencyKey: 'cozy-bounty-001',
        proofRef: 'post-uuid-123',
        amountSht: 5000,
      });

    expect(bountyFirst.status).toBe(200);
    expect(bountyFirst.body.duplicate).toBe(false);
    expect(bountyFirst.body.already_minted).toBe(false);
    expect(bountyFirst.body.amount_sht).toBe(5000);

    const bountyReplay = await request(app)
      .post('/api/v1/bounties/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .send({
        userId: TEST_USER_ID,
        originApp: 'cozy',
        bountySlug: 'first-post-badge',
        idempotencyKey: 'cozy-bounty-001',
        proofRef: 'post-uuid-123',
        amountSht: 5000,
      });

    expect(bountyReplay.status).toBe(200);
    expect(bountyReplay.body.duplicate).toBe(true);
    expect(bountyReplay.body.already_minted).toBe(true);
    expect(bountyReplay.body.amount_sht).toBe(0);
    expect(repo.ledgerRows).toHaveLength(2);
  });

  it('1a. zod 4 compatibility preserves legacy hexadecimal UUID-shaped identifiers', async () => {
    const legacyUserId = '00000000-0000-0000-0000-000000000001';
    const legacyTenantId = '00000000-0000-0000-0000-000000000002';
    const legacyProjectId = '00000000-0000-0000-0000-000000000003';

    const mintAttest = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-legacy-guid-001')
      .send({
        work_item_id: 'task-legacy-guid-001',
        tenant_id: legacyTenantId,
        project_id: legacyProjectId,
        recipient_user_id: legacyUserId,
        ledger_mode: 'audited_production',
        proof_ref: { commit_sha: 'abcdef1234567890' },
      });
    expect(mintAttest.status).toBe(200);

    const bountyAttest = await request(app)
      .post('/api/v1/bounties/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .send({
        userId: legacyUserId,
        tenantId: legacyTenantId,
        projectId: legacyProjectId,
        originApp: 'cozy',
        bountySlug: 'legacy-guid-bounty',
        idempotencyKey: 'cozy-bounty-001',
        proofRef: 'legacy-proof',
        amountSht: 100,
      });
    expect(bountyAttest.status).toBe(200);
    expect(bountyAttest.body.user_id).toBe(legacyUserId);
  });

  it('2. personal_organizer ledger_mode returns 0 tokens and triggers zero ledger mutations', async () => {
    const res = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-personal-001')
      .send({
        work_item_id: 'chore-001',
        ledger_mode: 'personal_organizer',
        proof_ref: { commit_sha: 'abcdef1234567890' },
      });

    expect(res.status).toBe(200);
    expect(res.body.amount_sht).toBe(0);
    expect(res.body.excluded).toBe(true);
    expect(repo.rpcCalls).toBe(0);
    expect(repo.ledgerRows).toHaveLength(0);
  });

  it('3. AI compute cost exceeding gross upkeep hours clamps cleanly to 0 (never negative)', async () => {
    const pure = computeUpkeepYield({
      ledger_mode: 'audited_production',
      proof_ref: { commit_sha: 'abcdef1234567890' },
      ai_cost_usd: 50, // 0.40 hrs at $125/hr > 0.25 gross hrs
    });

    expect(pure.grossHours).toBeCloseTo(0.25, 6);
    expect(pure.aiCostHoursDeducted).toBeCloseTo(0.4, 6);
    expect(pure.netHours).toBe(0);
    expect(pure.grossMintTokens).toBe(0);
    expect(pure.routinePayoutTokens).toBe(0);
    expect(pure.reclaimedToolingSurplusTokens).toBe(0);

    const res = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-aicost-001')
      .send({
        work_item_id: 'task-aicost-001',
        ledger_mode: 'audited_production',
        ai_cost_usd: 50,
        proof_ref: { commit_sha: 'abcdef1234567890' },
      });

    expect(res.status).toBe(200);
    expect(res.body.amount_sht).toBe(0);
    expect(repo.rpcCalls).toBe(0);
    expect(repo.ledgerRows).toHaveLength(0);
  });

  it('4. process_efficiency_factor 0.80 reduces routine payout by 20% and routes exact delta to reclaimedToolingSurplusTokens atomically', async () => {
    const result = computeUpkeepYield({
      ledger_mode: 'audited_production',
      proof_ref: { commit_sha: 'abcdef1234567890' },
      process_efficiency_factor: 0.8,
    });

    expect(result.grossMintTokens).toBe(15000);
    expect(result.routinePayoutTokens).toBe(12000);
    expect(result.reclaimedToolingSurplusTokens).toBe(3000);
    expect(result.routinePayoutTokens + result.reclaimedToolingSurplusTokens).toBe(
      result.grossMintTokens
    );

    // Direct execution dual-leg mint commits both legs in a SINGLE atomic RPC call
    repo.policy.enable_direct_execution_mint = true;
    process.env.ENABLE_DIRECT_EXECUTION_MINT = 'true';

    const first = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-dual-leg-001')
      .send({
        work_item_id: 'task-dual-leg-001',
        ledger_mode: 'audited_production',
        recipient_user_id: TEST_USER_ID,
        process_efficiency_factor: 0.8,
        proof_ref: { commit_sha: 'abcdef1234567890' },
      });

    expect(first.status).toBe(200);
    expect(first.body.direct_execution_mint_enabled).toBe(true);
    expect(first.body.amount_sht).toBe(12000);
    expect(first.body.surplus_amount_sht).toBe(3000);
    expect(repo.rpcCalls).toBe(1);
    expect(repo.ledgerRows).toHaveLength(2);
    expect(repo.walletBalances.get(TEST_USER_ID)).toBe(12000);
    expect(repo.walletBalances.get(SYSTEM_ECOSYSTEM_POOL_WALLET)).toBe(3000);

    const replay = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-dual-leg-001')
      .send({
        work_item_id: 'task-dual-leg-001',
        ledger_mode: 'audited_production',
        recipient_user_id: TEST_USER_ID,
        process_efficiency_factor: 0.8,
        proof_ref: { commit_sha: 'abcdef1234567890' },
      });

    expect(replay.status).toBe(200);
    expect(replay.body.already_minted).toBe(true);
    expect(replay.body.amount_sht).toBe(0);
    expect(replay.body.surplus_amount_sht).toBe(0);
    expect(repo.ledgerRows).toHaveLength(2);
  });

  it('5. calculateAttributedPatronage matches logarithmic survival-weighted curve', () => {
    expect(calculateAttributedPatronage(0, 1.0)).toBe(2500);
    const uses10k = calculateAttributedPatronage(10000, 1.0);
    expect(uses10k).toBeGreaterThanOrEqual(10);
    expect(uses10k).toBeLessThanOrEqual(100);
    expect(calculateAttributedPatronage(0, 0)).toBe(0);
    expect(calculateAttributedPatronage(500, 0)).toBe(0);
  });

  it('6. neglect_multiplier_enabled=false or board_published_at=null locks M_neglect at 1.0 even for stale items', () => {
    const staleDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();

    const flagOff = resolveNeglectMultiplier({
      policy: {
        neglect_multiplier_enabled: false,
        board_published_at: staleDate,
      },
      createdAt: staleDate,
      updatedAt: staleDate,
    });
    expect(flagOff.multiplier).toBe(1.0);
    expect(flagOff.frozen).toBe(true);

    const unpublished = resolveNeglectMultiplier({
      policy: {
        neglect_multiplier_enabled: true,
        board_published_at: null,
      },
      createdAt: staleDate,
      updatedAt: staleDate,
    });
    expect(unpublished.multiplier).toBe(1.0);
    expect(unpublished.frozen).toBe(true);

    const active = resolveNeglectMultiplier({
      policy: {
        neglect_multiplier_enabled: true,
        board_published_at: staleDate,
      },
      createdAt: staleDate,
      updatedAt: staleDate,
    });
    expect(active.frozen).toBe(false);
    expect(active.multiplier).toBe(3.5);
  });

  it('7a. Auth, browser-origin, and idempotency-header gates behave strictly', async () => {
    const bodyObj = {
      work_item_id: 'task-auth-001',
      ledger_mode: 'audited_production',
      proof_ref: { commit_sha: 'abcdef1234567890' },
    };
    const rawBody = JSON.stringify(bodyObj);

    // Missing credentials -> 401
    const missingAuth = await request(app)
      .post('/api/v1/mint/attest')
      .set('Idempotency-Key', 'idem-auth-1')
      .send(bodyObj);
    expect(missingAuth.status).toBe(401);

    // Invalid Bearer -> 401
    const badBearer = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', 'Bearer wrong-secret')
      .set('Idempotency-Key', 'idem-auth-2')
      .send(bodyObj);
    expect(badBearer.status).toBe(401);

    // Browser-originated request -> 403
    const browserReq = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Origin', 'https://app.sunshade.icu')
      .set('Idempotency-Key', 'idem-auth-3')
      .send(bodyObj);
    expect(browserReq.status).toBe(403);

    const browserMetadataReq = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Sec-Fetch-Dest', 'empty')
      .set('Idempotency-Key', 'idem-auth-browser-metadata')
      .send(bodyObj);
    expect(browserMetadataReq.status).toBe(403);

    const nodeFetchReq = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Sec-Fetch-Mode', 'cors')
      .set('Idempotency-Key', 'idem-auth-node-fetch')
      .send({ ...bodyObj, work_item_id: 'task-auth-node-fetch' });
    expect(nodeFetchReq.status).toBe(200);

    // Valid HMAC with fresh timestamp -> 200
    const ts = Math.floor(Date.now() / 1000);
    const sig = signBody(rawBody, TEST_MINT_SECRET, ts);
    const validHmac = await request(app)
      .post('/api/v1/mint/attest')
      .set('Content-Type', 'application/json')
      .set('X-SunShade-Signature-256', sig)
      .set('X-SunShade-Timestamp', String(ts))
      .set('Idempotency-Key', 'idem-auth-hmac')
      .send(rawBody);
    expect(validHmac.status).toBe(200);
    expect(validHmac.body.already_minted).toBe(false);

    // Stale HMAC timestamp -> 401
    const staleTs = ts - 300;
    const staleSig = signBody(rawBody, TEST_MINT_SECRET, staleTs);
    const staleHmac = await request(app)
      .post('/api/v1/mint/attest')
      .set('Content-Type', 'application/json')
      .set('X-SunShade-Signature-256', staleSig)
      .set('X-SunShade-Timestamp', String(staleTs))
      .set('Idempotency-Key', 'idem-auth-stale')
      .send(rawBody);
    expect(staleHmac.status).toBe(401);

    // Missing Idempotency-Key header -> 400
    const missingIdem = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .send(bodyObj);
    expect(missingIdem.status).toBe(400);
  });

  it('7b. Health contract strips diagnostics publicly and reveals them only with the internal token', async () => {
    // Unauthenticated health response strips policy & outbox
    const publicHealth = await request(app).get('/api/v1/mint/health');
    expect(publicHealth.status).toBe(200);
    expect(publicHealth.headers['cache-control']).toBe('no-store');
    expect(publicHealth.body).toMatchObject({
      status: 'healthy',
      appId: 'sunshade-token-bounty-engine',
    });
    expect(publicHealth.body.policy).toBeUndefined();
    expect(publicHealth.body.outbox).toBeUndefined();

    // Authenticated health response includes diagnostics
    const internalHealth = await request(app)
      .get('/api/v1/mint/health')
      .set('x-health-token', TEST_HEALTH_TOKEN);
    expect(internalHealth.status).toBe(200);
    expect(internalHealth.headers['cache-control']).toBe('no-store');
    expect(internalHealth.body.policy).toBeDefined();
    expect(internalHealth.body.outbox).toEqual({ available: true, pending: 0, failed: 0 });
  });

  it('7c. Admin reconciliation fails closed, requires the admin key, drains outbox, and verifies supply totals', async () => {
    // Reconcile fails closed (503) when ADMIN_OVERRIDE_KEY is unset (no built-in fallback)
    delete process.env.ADMIN_OVERRIDE_KEY;
    const unsetAdmin = await request(app)
      .post('/api/v1/mint/reconcile')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('x-admin-key', 'sunshade-test-admin-key')
      .send({});
    expect(unsetAdmin.status).toBe(503);
    process.env.ADMIN_OVERRIDE_KEY = TEST_ADMIN_KEY;

    // Reconcile requires matching admin key
    const nonAdminReconcile = await request(app)
      .post('/api/v1/mint/reconcile')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .send({});
    expect(nonAdminReconcile.status).toBe(403);

    // Admin reconcile drains outbox and verifies supply totals
    repo.outboxRows.push({
      id: 'outbox-1',
      work_item_id: 'task-outbox-001',
      status: 'pending',
      attempts: 0,
      payload: {
        ledger_mode: 'audited_production',
        proof_ref: { commit_sha: '1234567890abcdef' },
      },
    });
    const adminReconcile = await request(app)
      .post('/api/v1/mint/reconcile')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('x-admin-key', TEST_ADMIN_KEY)
      .send({ limit: 10 });
    expect(adminReconcile.status).toBe(200);
    expect(adminReconcile.body.attested).toBe(1);
    expect(adminReconcile.body.supply.available).toBe(true);
    expect(adminReconcile.body.supply.drift).toBe(0);
    expect(adminReconcile.body.supply.invariant_balanced).toBe(true);
  });

  it('8. ENABLE_DIRECT_EXECUTION_MINT=false routes 100% of verified upkeep exclusively to SYSTEM_ECOSYSTEM_POOL', async () => {
    repo.policy.enable_direct_execution_mint = true;
    process.env.ENABLE_DIRECT_EXECUTION_MINT = 'false';

    const res = await request(app)
      .post('/api/v1/mint/attest')
      .set('Authorization', `Bearer ${TEST_MINT_SECRET}`)
      .set('Idempotency-Key', 'idem-pool-lock-001')
      .send({
        work_item_id: 'task-pool-lock-001',
        ledger_mode: 'audited_production',
        assignee: 'tympollack',
        recipient_user_id: TEST_USER_ID,
        proof_ref: { commit_sha: 'abcdef1234567890' },
      });

    expect(res.status).toBe(200);
    expect(res.body.direct_execution_mint_enabled).toBe(false);
    expect(res.body.recipient_wallet_id).toBe(SYSTEM_ECOSYSTEM_POOL_WALLET);
    expect(res.body.mint_stream).toBe('ECOSYSTEM_UPKEEP_MINT');
    expect(res.body.amount_sht).toBe(15000);
    expect(repo.ledgerRows).toHaveLength(1);
    expect(repo.ledgerRows[0].wallet).toBe(SYSTEM_ECOSYSTEM_POOL_WALLET);
  });

  it('9. SupabaseMintRepository.getSupplyTotals calls reconciliation RPC, detects drift, and fails closed when unavailable', async () => {
    const rpcDrift = vi.fn().mockResolvedValue({
      data: {
        available: true,
        minted_total: 100,
        circulating_total: 60,
        burned_total: 10,
        escrowed_total: 20,
        drift: 10,
        invariant_balanced: false,
      },
      error: null,
    });
    const driftRepo = new SupabaseMintRepository({ rpc: rpcDrift } as unknown as SupabaseClient);
    const driftTotals = await driftRepo.getSupplyTotals();
    expect(rpcDrift).toHaveBeenCalledWith('get_mint_supply_reconciliation');
    expect(driftTotals.available).toBe(true);
    expect(driftTotals.drift).toBe(10);
    expect(driftTotals.invariant_balanced).toBe(false);

    const rpcMissing = vi.fn().mockResolvedValue({
      data: null,
      error: { code: 'PGRST202', message: 'Could not find the function public.get_mint_supply_reconciliation' },
    });
    const missingRepo = new SupabaseMintRepository({ rpc: rpcMissing } as unknown as SupabaseClient);
    const missingTotals = await missingRepo.getSupplyTotals();
    expect(missingTotals.available).toBe(false);
    expect(missingTotals.invariant_balanced).toBe(false);
  });

  it('10. Rate limiter returns 429 once route limit is exceeded', async () => {
    const limitedApp = express();
    limitedApp.use(express.json());
    limitedApp.use('/api/v1', createMintingServiceRouter(mintService, { rateLimitMax: 2 }));

    const r1 = await request(limitedApp).get('/api/v1/mint/health');
    const r2 = await request(limitedApp).get('/api/v1/mint/health');
    const r3 = await request(limitedApp).get('/api/v1/mint/health');

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
  });
});
