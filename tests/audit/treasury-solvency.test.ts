import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import {
  calculateTreasurySolvency,
  tokensToUsdCents,
  validateTwoPersonTreasuryAction,
} from '../../src/lib/audit/treasurySolvency';

describe('Treasury Escrow Solvency Radar [TASK-TBE-AUDIT-TREASURY-RADAR]', () => {
  it('computes green solvency band when escrow coverage > 100%', () => {
    // $15,000.00 contract -> $2,250.00 (225,000 cents) escrow pool at 15%
    // 600,000 queued tokens = $1,250.00 (125,000 cents) liability
    // Coverage = 225,000 / 125,000 = 180%
    const snapshot = calculateTreasurySolvency({
      grossContractRevenueCents: 1_500_000,
      escrowRatio: 0.15,
      queuedRedemptionTokens: 600_000n,
      circulatingRebateTokens: 1_200_000n,
      utilityTokens: 300_000n,
      poolEscrowTokens: 50_000n,
      redemptionEpochFrozen: false,
      capturedAt: '2026-12-26T06:00:00.000Z',
    });

    expect(snapshot.escrowPoolCents).toBe(225_000);
    expect(snapshot.queuedLiabilitiesCents).toBe(125_000);
    expect(snapshot.escrowCoverageRatioPct).toBe(180);
    expect(snapshot.healthBand).toBe('green');
    expect(snapshot.proRataQueueActive).toBe(false);
    expect(snapshot.unburnedSupply.totalUnburnedTokens).toBe('1550000');
  });

  it('activates amber pro-rata queue band when coverage is between 80% and 100%', () => {
    // Escrow pool = 100,000 cents ($1,000) vs 600,000 tokens = 125,000 cents ($1,250) -> 80%
    const snapshot = calculateTreasurySolvency({
      grossContractRevenueCents: 1_000_000,
      escrowRatio: 0.1,
      queuedRedemptionTokens: 600_000n,
      circulatingRebateTokens: 600_000n,
      utilityTokens: 0n,
      poolEscrowTokens: 0n,
      redemptionEpochFrozen: false,
    });

    expect(snapshot.escrowCoverageRatioPct).toBe(80);
    expect(snapshot.healthBand).toBe('amber');
    expect(snapshot.proRataQueueActive).toBe(true);
  });

  it('flags red band when coverage < 80% or redemption epoch is frozen', () => {
    const lowCoverage = calculateTreasurySolvency({
      grossContractRevenueCents: 500_000,
      escrowRatio: 0.15, // $750 vs $1,250 = 60%
      queuedRedemptionTokens: 600_000n,
      circulatingRebateTokens: 600_000n,
      utilityTokens: 0n,
      poolEscrowTokens: 0n,
      redemptionEpochFrozen: false,
    });
    expect(lowCoverage.escrowCoverageRatioPct).toBe(60);
    expect(lowCoverage.healthBand).toBe('red');

    const frozen = calculateTreasurySolvency({
      grossContractRevenueCents: 1_500_000,
      escrowRatio: 0.15,
      queuedRedemptionTokens: 0n,
      circulatingRebateTokens: 0n,
      utilityTokens: 0n,
      poolEscrowTokens: 0n,
      redemptionEpochFrozen: true,
    });
    expect(frozen.escrowCoverageRatioPct).toBeNull();
    expect(frozen.healthBand).toBe('red');
  });

  it('converts tokens to exact floor USD cents using BigInt math', () => {
    expect(tokensToUsdCents(60_000n)).toBe(12_500);
    expect(tokensToUsdCents(0n)).toBe(0);
    expect(tokensToUsdCents(1_200_000n)).toBe(250_000);
  });

  it('enforces two-person confirmation and blocks frozen epochs for treasury actions', () => {
    expect(
      validateTwoPersonTreasuryAction(
        {
          action: 'open_redemption_window',
          period: '2026-12',
          initiatorAdminId: 'admin-a',
          confirmerAdminId: 'admin-a',
        },
        false
      )
    ).toMatchObject({ permitted: false, statusCode: 403 });

    expect(
      validateTwoPersonTreasuryAction(
        {
          action: 'trigger_payout_batch',
          period: '2026-12',
          initiatorAdminId: 'admin-a',
          confirmerAdminId: 'admin-b',
        },
        true
      )
    ).toMatchObject({ permitted: false, statusCode: 423 });

    expect(
      validateTwoPersonTreasuryAction(
        {
          action: 'trigger_payout_batch',
          period: '2026-12',
          initiatorAdminId: 'admin-a',
          confirmerAdminId: 'admin-b',
        },
        false
      )
    ).toMatchObject({ permitted: true, statusCode: 200 });
  });

  it('serves admin-gated GET /api/v1/escrow/solvency and enforces two-person POST /api/v1/escrow/redemption-window', async () => {
    let frozen = false;
    const app = createApp({
      skipAuth: true,
      treasurySupplyLoader: async () => ({
        circulatingRebateTokens: 1_200_000n,
        utilityTokens: 300_000n,
        poolEscrowTokens: 50_000n,
        redemptionEpochFrozen: frozen,
      }),
    });

    // Reject non-admin
    const unauthRes = await request(app).get('/api/v1/escrow/solvency');
    expect(unauthRes.status).toBe(403);

    // Authorized green solvency snapshot
    const okRes = await request(app)
      .get('/api/v1/escrow/solvency')
      .set('x-admin-key', 'sunshade-test-admin-key')
      .query({
        grossContractRevenueCents: '1500000',
        escrowRatio: '0.15',
        queuedRedemptionTokens: '600000',
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.solvency.healthBand).toBe('green');
    expect(okRes.body.solvency.escrowCoverageRatioPct).toBe(180);

    // Reject same-admin confirmation
    const sameAdminRes = await request(app)
      .post('/api/v1/escrow/redemption-window')
      .set('x-admin-key', 'sunshade-test-admin-key')
      .send({
        action: 'open_redemption_window',
        period: '2026-12',
        initiatorAdminId: 'admin-1',
        confirmerAdminId: 'admin-1',
      });
    expect(sameAdminRes.status).toBe(403);

    // Allow distinct two-person confirmation when unfrozen
    const twoPersonRes = await request(app)
      .post('/api/v1/escrow/redemption-window')
      .set('x-admin-key', 'sunshade-test-admin-key')
      .send({
        action: 'trigger_payout_batch',
        period: '2026-12',
        initiatorAdminId: 'admin-1',
        confirmerAdminId: 'admin-2',
      });
    expect(twoPersonRes.status).toBe(200);
    expect(twoPersonRes.body.authorized).toBe(true);

    // Block with 423 Locked when reconciliation freeze is active
    frozen = true;
    const frozenRes = await request(app)
      .post('/api/v1/escrow/redemption-window')
      .set('x-admin-key', 'sunshade-test-admin-key')
      .send({
        action: 'trigger_payout_batch',
        period: '2026-12',
        initiatorAdminId: 'admin-1',
        confirmerAdminId: 'admin-2',
      });
    expect(frozenRes.status).toBe(423);
  });
});
