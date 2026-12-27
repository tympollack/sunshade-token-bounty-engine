import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '../../db/supabaseClient';
import {
  CANONICAL_SYSTEM_ECOSYSTEM_POOL_UUID,
  isSystemEcosystemPoolWallet,
} from '../../core/constants';

export const SYSTEM_ECOSYSTEM_POOL_UUID = CANONICAL_SYSTEM_ECOSYSTEM_POOL_UUID;
export const REDEMPTION_EPOCH_FREEZE_FLAG_KEY = 'token_redemption_epoch_frozen';

export interface LedgerAuditSnapshot {
  /** Timestamp of snapshot capture (ISO-8601). */
  capturedAt: string;
  /** Query A: Sum of tokens minted recorded in public.efficiency_mint_attestations (amount_sht or upkeep_tokens_minted). */
  attestedTokensMinted: bigint;
  /** Sum of upkeep_tokens_minted column from legacy attestation rows (if tracked separately). */
  attestedUpkeepTokens: bigint;
  /** Sum of ledger entries that originated from attestations (metadata.attestation_id IS NOT NULL or ECOSYSTEM_UPKEEP_MINT). */
  attestedLedgerMinted: bigint;
  /** Query B: Sum of lifetime_rebate_minted across all public.user_token_wallets. */
  walletLifetimeRebateMinted: bigint;
  /** Sum of prestige_overflow_donated across all public.user_token_wallets. */
  walletPrestigeOverflowDonated: bigint;
  /** Query C (rebate portion): Sum of rebate_balance_vested + rebate_units_pending for non-system wallets. */
  walletCirculatingRebate: bigint;
  /** Sum of rebate_balance_vested + rebate_units_pending for SYSTEM_ECOSYSTEM_POOL wallet. */
  walletSystemPoolRebate: bigint;
  /** Query C (utility portion): Sum of utility_balance across all wallets. */
  walletUtilityBalance: bigint;
  /** Sum of positive work_rebate_token ledger entries excluding PRESTIGE_OVERFLOW_DONATION. */
  ledgerRebateMintedExclOverflow: bigint;
  /** Sum of positive work_rebate_token ledger entries with transaction_type = PRESTIGE_OVERFLOW_DONATION. */
  ledgerPrestigeOverflowMinted: bigint;
  /** Query D (rebate burns): Absolute sum of negative work_rebate_token ledger entries (UTILITY_CONVERSION, SYSTEM_PAYPAL_REDEMPTION, etc.). */
  ledgerRebateBurnedOrConverted: bigint;
  /** Absolute sum of negative utility_token ledger entries (ECOSYSTEM_SERVICE_BURN, etc.). */
  ledgerUtilityBurned: bigint;
  /** Sum of positive utility_token ledger entries (UTILITY_CONVERSION, credits, etc.). */
  ledgerUtilityMinted: bigint;
  /** Optional pending escrow tokens awaiting settlement (e.g., locked redemption queue). */
  pendingEscrowTokens: bigint;
  /** Optional server-side reconciliation RPC check (get_mint_supply_reconciliation). */
  rpcSupplyReconciliation?: {
    available: boolean;
    mintedTotal: bigint;
    circulatingTotal: bigint;
    burnedTotal: bigint;
    escrowedTotal: bigint;
    drift: bigint;
    invariantBalanced: boolean;
  };
  /**
   * True when snapshot figures originate from a single atomic database snapshot
   * (e.g. server-side SQL RPC). False when assembled from multiple PostgREST reads
   * that could observe concurrent mint commits between requests.
   */
  singleSnapshotConsistent?: boolean;
  /** Row counts inspected during snapshot collection (transparency against truncation). */
  rowCounts: {
    attestations: number;
    wallets: number;
    ledgerEntries: number;
  };
}

export interface InvariantCheckResult {
  id:
    | 'lifetime_rebate_mint_parity'
    | 'prestige_overflow_parity'
    | 'work_rebate_conservation'
    | 'utility_balance_conservation'
    | 'attestation_ledger_parity'
    | 'rpc_supply_reconciliation';
  label: string;
  passed: boolean;
  expected: string;
  actual: string;
  delta: string;
  detail: string;
}

export interface DiscrepancyAlertResult {
  pagerDuty?: { sent: boolean; status?: number; error?: string };
  discord?: { sent: boolean; status?: number; error?: string };
}

export interface RedemptionFreezeResult {
  attempted: boolean;
  frozen: boolean;
  flagKey: string;
  error?: string;
}

export interface ReconciliationReport {
  capturedAt: string;
  balanced: boolean;
  dryRun: boolean;
  totals: {
    attestedTokensMinted: string;
    walletLifetimeRebateMinted: string;
    walletCirculatingRebate: string;
    walletSystemPoolRebate: string;
    walletPrestigeOverflowDonated: string;
    walletUtilityBalance: string;
    totalCirculatingCombined: string;
    totalRebateMintedInclOverflow: string;
    totalRebateBurnedOrConverted: string;
    totalUtilityBurned: string;
    pendingEscrowTokens: string;
  };
  invariants: InvariantCheckResult[];
  discrepancies: InvariantCheckResult[];
  /** True when multi-request reads may have observed concurrent writes; avoids false automatic freezes. */
  snapshotSkewWarning?: boolean;
  rowCounts: LedgerAuditSnapshot['rowCounts'];
  alerts: DiscrepancyAlertResult;
  redemptionFreeze: RedemptionFreezeResult;
}

export interface LedgerAuditAdapter {
  fetchSnapshot(): Promise<LedgerAuditSnapshot>;
  freezeRedemptionEpoch(reason: string, report: ReconciliationReport): Promise<RedemptionFreezeResult>;
}

/**
 * Safely parses a Postgres bigint / numeric / string / number value into a JS BigInt.
 * Rejects decimal fractions or non-integer strings to preserve single-integer precision.
 */
export function toBigIntExact(value: unknown, fieldName: string = 'value'): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (value === null || value === undefined) {
    return 0n;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`Expected exact integer for ${fieldName}, received ${value}`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') {
      return 0n;
    }
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Expected exact integer string for ${fieldName}, received "${trimmed}"`);
    }
    return BigInt(trimmed);
  }
  throw new Error(`Unsupported integer type for ${fieldName}: ${typeof value}`);
}

/**
 * Evaluates all mathematical balance-sheet invariants to the single integer using BigInt math.
 */
export function evaluateLedgerInvariants(snapshot: LedgerAuditSnapshot): InvariantCheckResult[] {
  const invariants: InvariantCheckResult[] = [];

  // 1. Lifetime Rebate Mint Parity (Ledger positive excl. overflow === Wallet lifetime_rebate_minted)
  const mintParityDelta =
    snapshot.ledgerRebateMintedExclOverflow - snapshot.walletLifetimeRebateMinted;
  invariants.push({
    id: 'lifetime_rebate_mint_parity',
    label: 'Lifetime Rebate Mint Parity',
    passed: mintParityDelta === 0n,
    expected: snapshot.ledgerRebateMintedExclOverflow.toString(),
    actual: snapshot.walletLifetimeRebateMinted.toString(),
    delta: mintParityDelta.toString(),
    detail:
      mintParityDelta === 0n
        ? 'Positive work_rebate_token ledger entries match SUM(user_token_wallets.lifetime_rebate_minted).'
        : 'Mismatch between work_rebate_token minted in hub_tokens_ledger and SUM(lifetime_rebate_minted).',
  });

  // 2. Prestige Overflow Parity
  const overflowDelta =
    snapshot.ledgerPrestigeOverflowMinted - snapshot.walletPrestigeOverflowDonated;
  invariants.push({
    id: 'prestige_overflow_parity',
    label: '1B Prestige Cap Overflow Parity',
    passed: overflowDelta === 0n,
    expected: snapshot.ledgerPrestigeOverflowMinted.toString(),
    actual: snapshot.walletPrestigeOverflowDonated.toString(),
    delta: overflowDelta.toString(),
    detail:
      overflowDelta === 0n
        ? 'PRESTIGE_OVERFLOW_DONATION ledger entries match SUM(prestige_overflow_donated).'
        : 'Mismatch between PRESTIGE_OVERFLOW_DONATION ledger entries and wallet overflow counters.',
  });

  // 3. Work-Rebate Conservation:
  //    Total_Minted (incl. overflow) === Circulating + SystemPool + OverflowDonated + BurnedOrConverted + PendingEscrow
  const totalRebateMintedInclOverflow =
    snapshot.ledgerRebateMintedExclOverflow + snapshot.ledgerPrestigeOverflowMinted;
  const rebateAccountedFor =
    snapshot.walletCirculatingRebate +
    snapshot.walletSystemPoolRebate +
    snapshot.walletPrestigeOverflowDonated +
    snapshot.ledgerRebateBurnedOrConverted +
    snapshot.pendingEscrowTokens;
  const rebateConservationDelta = totalRebateMintedInclOverflow - rebateAccountedFor;
  invariants.push({
    id: 'work_rebate_conservation',
    label: 'Work-Rebate Balance-Sheet Conservation',
    passed: rebateConservationDelta === 0n,
    expected: totalRebateMintedInclOverflow.toString(),
    actual: rebateAccountedFor.toString(),
    delta: rebateConservationDelta.toString(),
    detail:
      rebateConservationDelta === 0n
        ? 'Total work_rebate_token minted equals circulating + system pool + overflow + burned/converted + pending escrow.'
        : 'Work-rebate supply conservation violated (unauthorized minting, missing burn, or wallet balance drift).',
  });

  // 4. Utility Token Conservation:
  //    (Utility Minted - Utility Burned) === SUM(user_token_wallets.utility_balance)
  const expectedUtilitySupply = snapshot.ledgerUtilityMinted - snapshot.ledgerUtilityBurned;
  const utilityDelta = expectedUtilitySupply - snapshot.walletUtilityBalance;
  invariants.push({
    id: 'utility_balance_conservation',
    label: 'Utility Token Balance-Sheet Conservation',
    passed: utilityDelta === 0n,
    expected: expectedUtilitySupply.toString(),
    actual: snapshot.walletUtilityBalance.toString(),
    delta: utilityDelta.toString(),
    detail:
      utilityDelta === 0n
        ? 'Net utility_token ledger entries match SUM(user_token_wallets.utility_balance).'
        : 'Utility token supply mismatch between hub_tokens_ledger and user_token_wallets.utility_balance.',
  });

  // 5. Attestation <-> Ledger Parity (for attested mint rows)
  const attestationDelta = snapshot.attestedTokensMinted - snapshot.attestedLedgerMinted;
  invariants.push({
    id: 'attestation_ledger_parity',
    label: 'Efficiency Attestation Ledger Parity',
    passed: attestationDelta === 0n,
    expected: snapshot.attestedTokensMinted.toString(),
    actual: snapshot.attestedLedgerMinted.toString(),
    delta: attestationDelta.toString(),
    detail:
      attestationDelta === 0n
        ? 'Sum of efficiency_mint_attestations minted tokens matches attested ledger entries.'
        : 'Mismatch between efficiency_mint_attestations and attested mint entries in hub_tokens_ledger.',
  });

  // 6. Server-side RPC cross-check when available
  if (snapshot.rpcSupplyReconciliation?.available) {
    const rpc = snapshot.rpcSupplyReconciliation;
    const rpcAccounted = rpc.circulatingTotal + rpc.burnedTotal + rpc.escrowedTotal;
    const rpcDelta = rpc.mintedTotal - rpcAccounted;
    const passed = rpc.invariantBalanced && rpc.drift === 0n && rpcDelta === 0n;
    invariants.push({
      id: 'rpc_supply_reconciliation',
      label: 'Server-Side SQL Supply Reconciliation RPC',
      passed,
      expected: rpc.mintedTotal.toString(),
      actual: rpcAccounted.toString(),
      delta: rpcDelta.toString(),
      detail: passed
        ? 'public.get_mint_supply_reconciliation() confirmed zero drift.'
        : 'public.get_mint_supply_reconciliation() reported non-zero drift.',
    });
  }

  return invariants;
}

export interface AlertDispatchOptions {
  discordWebhookUrl?: string;
  pagerDutyRoutingKey?: string;
  pagerDutyEventsUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

function isAllowedWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Dispatches immediate PagerDuty and/or Discord alerts with exact integer discrepancy breakdowns.
 */
export async function dispatchDiscrepancyAlerts(
  report: ReconciliationReport,
  options?: AlertDispatchOptions
): Promise<DiscrepancyAlertResult> {
  const result: DiscrepancyAlertResult = {};
  const fetchImpl = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 8_000;

  if (report.discrepancies.length === 0) {
    return result;
  }

  const discordUrl = options?.discordWebhookUrl ?? process.env.DISCORD_AUDIT_WEBHOOK_URL;
  const pagerDutyKey = options?.pagerDutyRoutingKey ?? process.env.PAGERDUTY_ROUTING_KEY;
  const pagerDutyUrl =
    options?.pagerDutyEventsUrl ?? 'https://events.pagerduty.com/v2/enqueue';

  const summaryLines = report.discrepancies.map(
    (d) => `- ${d.label} (${d.id}): expected=${d.expected}, actual=${d.actual}, delta=${d.delta}`
  );
  const summaryText = [
    `[CRITICAL] Token Ledger Invariant Violation detected at ${report.capturedAt}`,
    `Discrepancies (${report.discrepancies.length}):`,
    ...summaryLines,
    `Redemption epoch freeze requested: ${report.redemptionFreeze.frozen ? 'ACTIVE' : 'PENDING/MANUAL_CHECK'}`,
  ].join('\n');

  if (discordUrl) {
    if (!isAllowedWebhookUrl(discordUrl)) {
      result.discord = { sent: false, error: 'Discord webhook URL must use https: protocol.' };
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(discordUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'SunShade Ledger Auditor',
            content: summaryText,
          }),
          signal: controller.signal,
        });
        result.discord = {
          sent: res.ok,
          status: res.status,
          ...(res.ok ? {} : { error: `Discord webhook returned HTTP ${res.status}` }),
        };
      } catch (err) {
        result.discord = {
          sent: false,
          error: err instanceof Error ? err.message : 'Discord webhook dispatch failed',
        };
      } finally {
        clearTimeout(timer);
      }
    }
  }

  if (pagerDutyKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(pagerDutyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routing_key: pagerDutyKey,
          event_action: 'trigger',
          dedup_key: `sunshade-ledger-invariant-${report.capturedAt.slice(0, 10)}`,
          payload: {
            summary: `Token Ledger Invariant Violation (${report.discrepancies.length} failing checks)`,
            severity: 'critical',
            source: 'sunshade-token-bounty-engine/reconcile-token-ledger',
            timestamp: report.capturedAt,
            custom_details: {
              discrepancies: report.discrepancies,
              totals: report.totals,
              rowCounts: report.rowCounts,
              redemptionFreeze: report.redemptionFreeze,
            },
          },
        }),
        signal: controller.signal,
      });
      result.pagerDuty = {
        sent: res.ok,
        status: res.status,
        ...(res.ok ? {} : { error: `PagerDuty Events API returned HTTP ${res.status}` }),
      };
    } catch (err) {
      result.pagerDuty = {
        sent: false,
        error: err instanceof Error ? err.message : 'PagerDuty dispatch failed',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return result;
}

function isMissingRelationOrFunctionError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (
    error.code === '42P01' ||
    error.code === '42703' ||
    error.code === '42883' ||
    error.code === 'PGRST202' ||
    error.code === 'PGRST205'
  ) {
    return true;
  }
  const msg = String(error.message || '').toLowerCase();
  return (
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    msg.includes('column') && msg.includes('does not exist')
  );
}

/**
 * Paginates through a Supabase query in fixed batches to guarantee zero PostgREST 1,000-row truncation.
 */
async function fetchAllRows<T>(
  pageFetcher: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string; code?: string } | null }>,
  pageSize: number = 1000
): Promise<T[]> {
  const rows: T[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await pageFetcher(offset, offset + pageSize - 1);
    if (error) {
      throw new Error(error.message);
    }
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
    offset += pageSize;
  }

  return rows;
}

export class SupabaseLedgerAuditAdapter implements LedgerAuditAdapter {
  private client: SupabaseClient;
  private pageSize: number;

  constructor(client?: SupabaseClient, options?: { pageSize?: number }) {
    this.client = client ?? getSupabaseAdmin();
    this.pageSize = options?.pageSize ?? 1000;
  }

  async fetchSnapshot(): Promise<LedgerAuditSnapshot> {
    const capturedAt = new Date().toISOString();

    // 1. Fetch efficiency_mint_attestations (handle pre- and post-20261225130000 schemas cleanly)
    let attestations: Array<{
      id?: string;
      upkeep_tokens_minted?: unknown;
      amount_sht?: unknown;
      mint_stream?: string | null;
    }> = [];
    try {
      attestations = await fetchAllRows(
        (from, to) =>
          this.client
            .from('efficiency_mint_attestations')
            .select('id, upkeep_tokens_minted, amount_sht, mint_stream')
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        this.pageSize
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isMissingRelationOrFunctionError({ message })) {
        attestations = await fetchAllRows(
          (from, to) =>
            this.client
              .from('efficiency_mint_attestations')
              .select('id, upkeep_tokens_minted')
              .order('created_at', { ascending: true })
              .order('id', { ascending: true })
              .range(from, to),
          this.pageSize
        );
      } else {
        throw new Error(`Failed to read public.efficiency_mint_attestations: ${message}`, { cause: err });
      }
    }

    let attestedTokensMinted = 0n;
    let attestedUpkeepTokens = 0n;
    const attestationIds = new Set<string>();
    for (const row of attestations) {
      if (row.id) {
        attestationIds.add(String(row.id));
      }
      const upkeep = toBigIntExact(row.upkeep_tokens_minted, 'efficiency_mint_attestations.upkeep_tokens_minted');
      attestedUpkeepTokens += upkeep;
      const amountSht =
        row.amount_sht !== undefined && row.amount_sht !== null
          ? toBigIntExact(row.amount_sht, 'efficiency_mint_attestations.amount_sht')
          : 0n;
      attestedTokensMinted += amountSht > 0n ? amountSht : upkeep;
    }

    // 2. Fetch all user_token_wallets (paginated)
    const wallets = await fetchAllRows<{
      user_id: string;
      utility_balance: unknown;
      rebate_balance_vested: unknown;
      rebate_units_pending: unknown;
      lifetime_rebate_minted: unknown;
      prestige_overflow_donated: unknown;
    }>(
      (from, to) =>
        this.client
          .from('user_token_wallets')
          .select(
            'user_id, utility_balance, rebate_balance_vested, rebate_units_pending, lifetime_rebate_minted, prestige_overflow_donated'
          )
          .order('user_id', { ascending: true })
          .range(from, to),
      this.pageSize
    );

    let walletLifetimeRebateMinted = 0n;
    let walletPrestigeOverflowDonated = 0n;
    let walletCirculatingRebate = 0n;
    let walletSystemPoolRebate = 0n;
    let walletUtilityBalance = 0n;

    for (const w of wallets) {
      const vested = toBigIntExact(w.rebate_balance_vested, 'user_token_wallets.rebate_balance_vested');
      const pending = toBigIntExact(w.rebate_units_pending, 'user_token_wallets.rebate_units_pending');
      const utility = toBigIntExact(w.utility_balance, 'user_token_wallets.utility_balance');
      const lifetime = toBigIntExact(w.lifetime_rebate_minted, 'user_token_wallets.lifetime_rebate_minted');
      const overflow = toBigIntExact(w.prestige_overflow_donated, 'user_token_wallets.prestige_overflow_donated');

      walletLifetimeRebateMinted += lifetime;
      walletPrestigeOverflowDonated += overflow;
      walletUtilityBalance += utility;

      if (isSystemEcosystemPoolWallet(w.user_id)) {
        walletSystemPoolRebate += vested + pending;
      } else {
        walletCirculatingRebate += vested + pending;
      }
    }

    // 3. Fetch all hub_tokens_ledger entries (paginated)
    const ledgerEntries = await fetchAllRows<{
      token_class: string;
      transaction_type: string;
      amount: unknown;
      metadata: Record<string, unknown> | null;
    }>(
      (from, to) =>
        this.client
          .from('hub_tokens_ledger')
          .select('token_class, transaction_type, amount, metadata')
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      this.pageSize
    );

    let ledgerRebateMintedExclOverflow = 0n;
    let ledgerPrestigeOverflowMinted = 0n;
    let ledgerRebateBurnedOrConverted = 0n;
    let ledgerUtilityMinted = 0n;
    let ledgerUtilityBurned = 0n;
    let attestedLedgerMinted = 0n;

    for (const entry of ledgerEntries) {
      const amt = toBigIntExact(entry.amount, 'hub_tokens_ledger.amount');
      const txType = String(entry.transaction_type || '');
      const metaAttestationId =
        entry.metadata && typeof entry.metadata === 'object' && typeof entry.metadata.attestation_id === 'string'
          ? entry.metadata.attestation_id
          : null;

      if (entry.token_class === 'work_rebate_token') {
        if (amt > 0n) {
          if (txType === 'PRESTIGE_OVERFLOW_DONATION') {
            ledgerPrestigeOverflowMinted += amt;
          } else {
            ledgerRebateMintedExclOverflow += amt;
          }
          if (
            (metaAttestationId && attestationIds.has(metaAttestationId)) ||
            txType === 'ECOSYSTEM_UPKEEP_MINT'
          ) {
            attestedLedgerMinted += amt;
          }
        } else if (amt < 0n) {
          ledgerRebateBurnedOrConverted += -amt;
        }
      } else if (entry.token_class === 'utility_token') {
        if (amt > 0n) {
          ledgerUtilityMinted += amt;
        } else if (amt < 0n) {
          ledgerUtilityBurned += -amt;
        }
      }
    }

    // 4. Optional server-side SQL reconciliation RPC cross-check
    let rpcSupplyReconciliation: LedgerAuditSnapshot['rpcSupplyReconciliation'];
    const { data: rpcData, error: rpcError } = await this.client.rpc('get_mint_supply_reconciliation');
    if (!rpcError && rpcData && typeof rpcData === 'object') {
      const row = rpcData as Record<string, unknown>;
      if (row.available !== false) {
        rpcSupplyReconciliation = {
          available: true,
          mintedTotal: toBigIntExact(row.minted_total, 'rpc.minted_total'),
          circulatingTotal: toBigIntExact(row.circulating_total, 'rpc.circulating_total'),
          burnedTotal: toBigIntExact(row.burned_total, 'rpc.burned_total'),
          escrowedTotal: toBigIntExact(row.escrowed_total, 'rpc.escrowed_total'),
          drift: toBigIntExact(row.drift, 'rpc.drift'),
          invariantBalanced: Boolean(row.invariant_balanced),
        };
      }
    } else if (rpcError && !isMissingRelationOrFunctionError(rpcError)) {
      throw new Error(`get_mint_supply_reconciliation RPC failed: ${rpcError.message}`);
    }

    return {
      capturedAt,
      attestedTokensMinted,
      attestedUpkeepTokens,
      attestedLedgerMinted,
      walletLifetimeRebateMinted,
      walletPrestigeOverflowDonated,
      walletCirculatingRebate,
      walletSystemPoolRebate,
      walletUtilityBalance,
      ledgerRebateMintedExclOverflow,
      ledgerPrestigeOverflowMinted,
      ledgerRebateBurnedOrConverted,
      ledgerUtilityBurned,
      ledgerUtilityMinted,
      pendingEscrowTokens: 0n,
      rpcSupplyReconciliation,
      singleSnapshotConsistent: Boolean(rpcSupplyReconciliation?.available),
      rowCounts: {
        attestations: attestations.length,
        wallets: wallets.length,
        ledgerEntries: ledgerEntries.length,
      },
    };
  }

  async freezeRedemptionEpoch(
    reason: string,
    report: ReconciliationReport
  ): Promise<RedemptionFreezeResult> {
    const nowIso = new Date().toISOString();
    const { error } = await this.client.from('hub_feature_flags').upsert(
      {
        key: REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
        name: 'Token Redemption Epoch Freeze',
        description: reason,
        category: 'treasury_audit',
        enabled: true,
        metadata: {
          frozen_at: nowIso,
          frozen_by: 'reconcile-token-ledger',
          discrepancy_count: report.discrepancies.length,
          discrepancies: report.discrepancies.map((d) => ({
            id: d.id,
            expected: d.expected,
            actual: d.actual,
            delta: d.delta,
          })),
        },
        updated_at: nowIso,
      },
      { onConflict: 'key' }
    );

    if (error) {
      return {
        attempted: true,
        frozen: false,
        flagKey: REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
        error: error.message,
      };
    }

    return {
      attempted: true,
      frozen: true,
      flagKey: REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
    };
  }
}

export interface RunReconciliationOptions {
  adapter?: LedgerAuditAdapter;
  dryRun?: boolean;
  freezeOnDiscrepancy?: boolean;
  /**
   * When false (default), automatic redemption freezes only trigger on discrepancies
   * confirmed by a single atomic database snapshot (preventing false freezes caused by
   * concurrent mint commits between separate PostgREST table reads).
   */
  allowMultiReadFreeze?: boolean;
  alertOnDiscrepancy?: boolean;
  alertOptions?: AlertDispatchOptions;
}

/**
 * Runs the full balance-sheet invariant audit.
 * On any non-zero delta (and when not dryRun), freezes redemption epoch processing and dispatches alerts.
 */
export async function runLedgerReconciliation(
  options?: RunReconciliationOptions
): Promise<ReconciliationReport> {
  const adapter = options?.adapter ?? new SupabaseLedgerAuditAdapter();
  const dryRun = options?.dryRun === true;
  const freezeOnDiscrepancy = options?.freezeOnDiscrepancy !== false;
  const allowMultiReadFreeze = options?.allowMultiReadFreeze === true;
  const alertOnDiscrepancy = options?.alertOnDiscrepancy !== false;

  const snapshot = await adapter.fetchSnapshot();
  const invariants = evaluateLedgerInvariants(snapshot);
  const discrepancies = invariants.filter((i) => !i.passed);
  const balanced = discrepancies.length === 0;
  const rpcCheck = invariants.find((i) => i.id === 'rpc_supply_reconciliation');
  const singleSnapshotConfirmedDiscrepancy =
    snapshot.singleSnapshotConsistent === undefined
      ? true
      : rpcCheck
      ? !rpcCheck.passed
      : snapshot.singleSnapshotConsistent;
  const snapshotSkewWarning =
    !balanced && !singleSnapshotConfirmedDiscrepancy && snapshot.singleSnapshotConsistent === false;

  const totalRebateMintedInclOverflow =
    snapshot.ledgerRebateMintedExclOverflow + snapshot.ledgerPrestigeOverflowMinted;

  const report: ReconciliationReport = {
    capturedAt: snapshot.capturedAt,
    balanced,
    dryRun,
    totals: {
      attestedTokensMinted: snapshot.attestedTokensMinted.toString(),
      walletLifetimeRebateMinted: snapshot.walletLifetimeRebateMinted.toString(),
      walletCirculatingRebate: snapshot.walletCirculatingRebate.toString(),
      walletSystemPoolRebate: snapshot.walletSystemPoolRebate.toString(),
      walletPrestigeOverflowDonated: snapshot.walletPrestigeOverflowDonated.toString(),
      walletUtilityBalance: snapshot.walletUtilityBalance.toString(),
      totalCirculatingCombined: (
        snapshot.walletCirculatingRebate + snapshot.walletUtilityBalance
      ).toString(),
      totalRebateMintedInclOverflow: totalRebateMintedInclOverflow.toString(),
      totalRebateBurnedOrConverted: snapshot.ledgerRebateBurnedOrConverted.toString(),
      totalUtilityBurned: snapshot.ledgerUtilityBurned.toString(),
      pendingEscrowTokens: snapshot.pendingEscrowTokens.toString(),
    },
    invariants,
    discrepancies,
    ...(snapshotSkewWarning ? { snapshotSkewWarning: true } : {}),
    rowCounts: snapshot.rowCounts,
    alerts: {},
    redemptionFreeze: {
      attempted: false,
      frozen: false,
      flagKey: REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
    },
  };

  if (!balanced && !dryRun) {
    const shouldFreeze =
      freezeOnDiscrepancy && (singleSnapshotConfirmedDiscrepancy || allowMultiReadFreeze);
    if (shouldFreeze) {
      try {
        report.redemptionFreeze = await adapter.freezeRedemptionEpoch(
          `Automatic freeze triggered by ${discrepancies.length} ledger invariant violation(s) at ${snapshot.capturedAt}. Manual admin review required to clear.`,
          report
        );
      } catch (err) {
        report.redemptionFreeze = {
          attempted: true,
          frozen: false,
          flagKey: REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
          error: err instanceof Error ? err.message : 'Failed to freeze redemption epoch',
        };
      }
    }

    if (alertOnDiscrepancy && (singleSnapshotConfirmedDiscrepancy || allowMultiReadFreeze)) {
      report.alerts = await dispatchDiscrepancyAlerts(report, options?.alertOptions);
    }
  }

  return report;
}
