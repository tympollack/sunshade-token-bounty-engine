import { describe, expect, it, vi } from 'vitest';
import {
  REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
  SYSTEM_ECOSYSTEM_POOL_UUID,
  SupabaseLedgerAuditAdapter,
  evaluateLedgerInvariants,
  runLedgerReconciliation,
  toBigIntExact,
  type LedgerAuditAdapter,
  type LedgerAuditSnapshot,
  type ReconciliationReport,
} from '../../src/lib/audit/reconcileLedger';

function makeCleanSnapshot(overrides?: Partial<LedgerAuditSnapshot>): LedgerAuditSnapshot {
  return {
    capturedAt: '2026-12-26T06:00:00.000Z',
    attestedTokensMinted: 3000n,
    attestedUpkeepTokens: 3000n,
    attestedLedgerMinted: 3000n,
    walletLifetimeRebateMinted: 103000n,
    walletPrestigeOverflowDonated: 5000n,
    walletCirculatingRebate: 60000n,
    walletSystemPoolRebate: 3000n,
    walletUtilityBalance: 25000n,
    ledgerRebateMintedExclOverflow: 103000n,
    ledgerPrestigeOverflowMinted: 5000n,
    ledgerRebateBurnedOrConverted: 40000n,
    ledgerUtilityMinted: 50000n,
    ledgerUtilityBurned: 25000n,
    pendingEscrowTokens: 0n,
    rpcSupplyReconciliation: {
      available: true,
      mintedTotal: 108000n,
      circulatingTotal: 60000n,
      burnedTotal: 40000n,
      escrowedTotal: 8000n, // 3000 pool + 5000 overflow
      drift: 0n,
      invariantBalanced: true,
    },
    rowCounts: {
      attestations: 1,
      wallets: 2,
      ledgerEntries: 5,
    },
    ...overrides,
  };
}

function makeMockAdapter(snapshot: LedgerAuditSnapshot) {
  const freezeSpy = vi.fn(
    async (_reason: string, _report: ReconciliationReport) => ({
      attempted: true,
      frozen: true,
      flagKey: REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
    })
  );

  const adapter: LedgerAuditAdapter = {
    fetchSnapshot: vi.fn(async () => snapshot),
    freezeRedemptionEpoch: freezeSpy,
  };

  return { adapter, freezeSpy };
}

describe('Ledger Invariant Reconciliation Engine [TASK-TBE-AUDIT-BALANCE-INVARIANT]', () => {
  it('passes every invariant with zero discrepancies on a balanced snapshot', async () => {
    const { adapter, freezeSpy } = makeMockAdapter(makeCleanSnapshot());
    const fetchSpy = vi.fn();

    const report = await runLedgerReconciliation({
      adapter,
      alertOptions: {
        discordWebhookUrl: 'https://discord.com/api/webhooks/test/abc',
        pagerDutyRoutingKey: 'pd-test-key',
        fetchFn: fetchSpy as unknown as typeof fetch,
      },
    });

    expect(report.balanced).toBe(true);
    expect(report.discrepancies).toHaveLength(0);
    expect(report.invariants).toHaveLength(6);
    expect(report.invariants.every((i) => i.passed && i.delta === '0')).toBe(true);
    expect(freezeSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('preserves exact single-integer BigInt precision above Number.MAX_SAFE_INTEGER', () => {
    const hugeBase = 9_007_199_254_740_993n; // MAX_SAFE_INTEGER + 2
    const drifted = makeCleanSnapshot({
      walletLifetimeRebateMinted: hugeBase + 1n,
      ledgerRebateMintedExclOverflow: hugeBase,
      walletCirculatingRebate: hugeBase - 40000n - 3000n,
    });

    const checks = evaluateLedgerInvariants(drifted);
    const mintParity = checks.find((c) => c.id === 'lifetime_rebate_mint_parity');
    expect(mintParity?.passed).toBe(false);
    expect(mintParity?.delta).toBe('-1');
  });

  it('rejects non-integer strings in toBigIntExact', () => {
    expect(toBigIntExact('123456789012345678901234')).toBe(123456789012345678901234n);
    expect(() => toBigIntExact('12.5', 'amount')).toThrow(/Expected exact integer string/);
    expect(() => toBigIntExact(1.25, 'amount')).toThrow(/Expected exact integer/);
  });

  it('detects balance drift, freezes redemption epoch, and fires Discord + PagerDuty alerts', async () => {
    const drifted = makeCleanSnapshot({
      walletCirculatingRebate: 60500n, // +500 unauthorized balance inflation
      walletUtilityBalance: 24999n, // -1 missing utility token
    });
    const { adapter, freezeSpy } = makeMockAdapter(drifted);

    const fetchSpy = vi.fn(async () => new Response('ok', { status: 202 }));

    const report = await runLedgerReconciliation({
      adapter,
      alertOptions: {
        discordWebhookUrl: 'https://discord.com/api/webhooks/test/xyz',
        pagerDutyRoutingKey: 'pd-routing-key',
        fetchFn: fetchSpy as unknown as typeof fetch,
      },
    });

    expect(report.balanced).toBe(false);
    const failingIds = report.discrepancies.map((d) => d.id);
    expect(failingIds).toContain('work_rebate_conservation');
    expect(failingIds).toContain('utility_balance_conservation');
    expect(report.discrepancies.find((d) => d.id === 'work_rebate_conservation')?.delta).toBe('-500');
    expect(report.discrepancies.find((d) => d.id === 'utility_balance_conservation')?.delta).toBe('1');

    expect(freezeSpy).toHaveBeenCalledTimes(1);
    expect(report.redemptionFreeze.frozen).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(report.alerts.discord?.sent).toBe(true);
    expect(report.alerts.pagerDuty?.sent).toBe(true);

    const pdBody = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body));
    expect(pdBody.payload.severity).toBe('critical');
    expect(pdBody.payload.custom_details.discrepancies).toHaveLength(2);
  });

  it('skips freeze and alerts when dryRun is true', async () => {
    const drifted = makeCleanSnapshot({
      attestedTokensMinted: 4000n, // +1000 attestation mismatch
    });
    const { adapter, freezeSpy } = makeMockAdapter(drifted);
    const fetchSpy = vi.fn();

    const report = await runLedgerReconciliation({
      adapter,
      dryRun: true,
      alertOptions: {
        discordWebhookUrl: 'https://discord.com/api/webhooks/test/dry',
        fetchFn: fetchSpy as unknown as typeof fetch,
      },
    });

    expect(report.balanced).toBe(false);
    expect(report.dryRun).toBe(true);
    expect(freezeSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses non-https Discord webhook URLs', async () => {
    const drifted = makeCleanSnapshot({ walletUtilityBalance: 26000n });
    const { adapter } = makeMockAdapter(drifted);
    const fetchSpy = vi.fn();

    const report = await runLedgerReconciliation({
      adapter,
      alertOptions: {
        discordWebhookUrl: 'http://insecure.example.com/webhook',
        fetchFn: fetchSpy as unknown as typeof fetch,
      },
    });

    expect(report.alerts.discord?.sent).toBe(false);
    expect(report.alerts.discord?.error).toMatch(/https:/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('paginates across multiple pages in SupabaseLedgerAuditAdapter without truncation', async () => {
    const mockTables: Record<string, any[]> = {
      efficiency_mint_attestations: [
        { id: 'att-1', upkeep_tokens_minted: '1000', amount_sht: '1000' },
        { id: 'att-2', upkeep_tokens_minted: '2000', amount_sht: '0' }, // legacy row fallback to upkeep
        { id: 'att-3', upkeep_tokens_minted: '3000', amount_sht: '3000' },
      ],
      user_token_wallets: [
        {
          user_id: SYSTEM_ECOSYSTEM_POOL_UUID,
          utility_balance: '0',
          rebate_balance_vested: '6000',
          rebate_units_pending: '0',
          lifetime_rebate_minted: '6000',
          prestige_overflow_donated: '0',
        },
        {
          user_id: '11111111-1111-4111-8111-111111111111',
          utility_balance: '5000',
          rebate_balance_vested: '10000',
          rebate_units_pending: '2000',
          lifetime_rebate_minted: '12000',
          prestige_overflow_donated: '0',
        },
      ],
      hub_tokens_ledger: [
        {
          token_class: 'work_rebate_token',
          transaction_type: 'ECOSYSTEM_UPKEEP_MINT',
          amount: '6000',
          metadata: { attestation_id: 'att-1' },
        },
        {
          token_class: 'work_rebate_token',
          transaction_type: 'SYSTEM_BOUNTY_ESCROW',
          amount: '12000',
          metadata: {},
        },
        {
          token_class: 'utility_token',
          transaction_type: 'UTILITY_CONVERSION',
          amount: '5000',
          metadata: {},
        },
      ],
    };

    const client = {
      from: (table: string) => {
        const builder: any = {
          select: () => builder,
          order: () => builder,
          range: async (from: number, to: number) => ({
            data: (mockTables[table] || []).slice(from, to + 1),
            error: null,
          }),
          upsert: async () => ({ error: null }),
        };
        return builder;
      },
      rpc: async () => ({
        data: {
          available: true,
          minted_total: '18000',
          circulating_total: '12000',
          burned_total: '0',
          escrowed_total: '6000',
          drift: '0',
          invariant_balanced: true,
        },
        error: null,
      }),
    };

    const adapter = new SupabaseLedgerAuditAdapter(client as any, { pageSize: 2 });
    const snapshot = await adapter.fetchSnapshot();
    const report = await runLedgerReconciliation({ adapter });

    expect(snapshot.rowCounts).toEqual({ attestations: 3, wallets: 2, ledgerEntries: 3 });
    expect(report.balanced).toBe(true);
  });

  it('counts legacy SYSTEM_ECOSYSTEM_POOL_USER_ID (0001) as pool escrow, not circulating supply', async () => {
    const mockTables: Record<string, any[]> = {
      efficiency_mint_attestations: [],
      user_token_wallets: [
        {
          user_id: '00000000-0000-0000-0000-000000000001',
          utility_balance: '0',
          rebate_balance_vested: '3000',
          rebate_units_pending: '0',
          lifetime_rebate_minted: '3000',
          prestige_overflow_donated: '0',
        },
      ],
      hub_tokens_ledger: [
        {
          token_class: 'work_rebate_token',
          transaction_type: 'SYSTEM_BOUNTY_ESCROW',
          amount: '3000',
          metadata: { stream: 'triage_upkeep' },
        },
      ],
    };

    const client = {
      from: (table: string) => {
        const builder: any = {
          select: () => builder,
          order: () => builder,
          range: async (from: number, to: number) => ({
            data: (mockTables[table] || []).slice(from, to + 1),
            error: null,
          }),
          upsert: async () => ({ error: null }),
        };
        return builder;
      },
      rpc: async () => ({ data: { available: false }, error: null }),
    };

    const adapter = new SupabaseLedgerAuditAdapter(client as any);
    const snapshot = await adapter.fetchSnapshot();
    expect(snapshot.walletSystemPoolRebate).toBe(3000n);
    expect(snapshot.walletCirculatingRebate).toBe(0n);
    expect(snapshot.singleSnapshotConsistent).toBe(false);
  });

  it('does not auto-freeze redemptions on multi-read snapshot skew when single-snapshot RPC is absent', async () => {
    const skewed = makeCleanSnapshot({
      walletCirculatingRebate: 48000n,
      ledgerRebateMintedExclOverflow: 103000n,
      rpcSupplyReconciliation: undefined,
      singleSnapshotConsistent: false,
    });
    const { adapter, freezeSpy } = makeMockAdapter(skewed);
    const fetchSpy = vi.fn();

    const report = await runLedgerReconciliation({
      adapter,
      alertOptions: {
        discordWebhookUrl: 'https://discord.com/api/webhooks/test/skew',
        fetchFn: fetchSpy as unknown as typeof fetch,
      },
    });

    expect(report.balanced).toBe(false);
    expect(report.snapshotSkewWarning).toBe(true);
    expect(freezeSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
