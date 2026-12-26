import crypto from 'crypto';
import { TOKEN_PER_HOUR, isSystemEcosystemPoolWallet } from '../../core/constants';
import {
  REDEMPTION_EPOCH_FREEZE_FLAG_KEY,
  toBigIntExact,
} from './reconcileLedger';
import type { SupabaseClient } from '@supabase/supabase-js';

export type SolvencyHealthBand = 'green' | 'amber' | 'red';

export type TreasuryAdminActionType = 'open_redemption_window' | 'trigger_payout_batch';

export interface TreasurySolvencyInput {
  /** Realized B2B contract revenue in USD cents (must be >= 0). */
  grossContractRevenueCents: number;
  /** Fraction allocated to redemption escrow pool (default 0.15 = 15%). */
  escrowRatio?: number;
  /** Queued contributor redemption tokens awaiting fiat payout (integer >= 0). */
  queuedRedemptionTokens: bigint;
  /** Unburned circulating work-rebate tokens held by non-system wallets. */
  circulatingRebateTokens: bigint;
  /** Unburned utility tokens across all wallets. */
  utilityTokens: bigint;
  /** Work-rebate tokens held in SYSTEM_ECOSYSTEM_POOL. */
  poolEscrowTokens: bigint;
  /** Whether automated ledger reconciliation has frozen redemption epochs. */
  redemptionEpochFrozen: boolean;
  /** ISO-8601 timestamp when snapshot was calculated. */
  capturedAt?: string;
}

export interface TreasurySolvencySnapshot {
  capturedAt: string;
  grossContractRevenueCents: number;
  escrowRatio: number;
  escrowPoolCents: number;
  queuedRedemptionTokens: string;
  queuedLiabilitiesCents: number;
  /** Ratio expressed as percentage: (Escrow Pool USD / Queued Liabilities USD) * 100. Null when liabilities === 0. */
  escrowCoverageRatioPct: number | null;
  /** Green (>100% or 0 liabilities), Amber (80-100%, pro-rata active), Red (<80% or frozen). */
  healthBand: SolvencyHealthBand;
  proRataQueueActive: boolean;
  redemptionEpochFrozen: boolean;
  unburnedSupply: {
    circulatingRebateTokens: string;
    utilityTokens: string;
    poolEscrowTokens: string;
    totalUnburnedTokens: string;
  };
}

const CENTS_PER_HOUR_TOKEN_BLOCK = 12500n; // 60,000 tokens = $125.00 (12,500 cents)
const TOKENS_PER_HOUR_BIGINT = BigInt(TOKEN_PER_HOUR);

/**
 * Converts tokens to USD cents using exact BigInt floor division
 * (60,000 tokens = 12,500 cents / $125.00).
 */
export function tokensToUsdCents(tokens: bigint): number {
  if (tokens <= 0n) {
    return 0;
  }
  const cents = (tokens * CENTS_PER_HOUR_TOKEN_BLOCK) / TOKENS_PER_HOUR_BIGINT;
  return Number(cents);
}

/**
 * Computes real-time Treasury Escrow Solvency Radar metrics.
 */
export function calculateTreasurySolvency(input: TreasurySolvencyInput): TreasurySolvencySnapshot {
  const escrowRatio = input.escrowRatio ?? 0.15;
  if (!Number.isFinite(escrowRatio) || escrowRatio < 0 || escrowRatio > 1) {
    throw new Error('escrowRatio must be between 0 and 1.');
  }

  const grossRevenue = Math.max(0, Math.floor(input.grossContractRevenueCents));
  const escrowPoolCents = Math.floor(grossRevenue * escrowRatio);
  const queuedLiabilitiesCents = tokensToUsdCents(input.queuedRedemptionTokens);

  let escrowCoverageRatioPct: number | null = null;
  let healthBand: SolvencyHealthBand = 'green';
  let proRataQueueActive = false;

  if (queuedLiabilitiesCents > 0) {
    escrowCoverageRatioPct = Number(((escrowPoolCents / queuedLiabilitiesCents) * 100).toFixed(2));
    if (escrowCoverageRatioPct > 100) {
      healthBand = 'green';
    } else if (escrowCoverageRatioPct >= 80) {
      healthBand = 'amber';
      proRataQueueActive = true;
    } else {
      healthBand = 'red';
    }
  } else {
    escrowCoverageRatioPct = null;
    healthBand = 'green';
  }

  if (input.redemptionEpochFrozen) {
    healthBand = 'red';
    proRataQueueActive = false;
  }

  const totalUnburnedTokens =
    input.circulatingRebateTokens + input.utilityTokens + input.poolEscrowTokens;

  return {
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    grossContractRevenueCents: grossRevenue,
    escrowRatio,
    escrowPoolCents,
    queuedRedemptionTokens: input.queuedRedemptionTokens.toString(),
    queuedLiabilitiesCents,
    escrowCoverageRatioPct,
    healthBand,
    proRataQueueActive,
    redemptionEpochFrozen: input.redemptionEpochFrozen,
    unburnedSupply: {
      circulatingRebateTokens: input.circulatingRebateTokens.toString(),
      utilityTokens: input.utilityTokens.toString(),
      poolEscrowTokens: input.poolEscrowTokens.toString(),
      totalUnburnedTokens: totalUnburnedTokens.toString(),
    },
  };
}

export interface TwoPersonActionRequest {
  action: TreasuryAdminActionType;
  period: string;
  initiatorAdminId: string;
  initiatorKey: string;
  confirmerAdminId: string;
  confirmerKey: string;
  reason?: string;
}

export interface TwoPersonValidationResult {
  permitted: boolean;
  statusCode: number;
  reason?: string;
}

export type ApproverKeyVerifier = (adminId: string, providedKey: string) => boolean;

function timingSafeSecretEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Loads distinct administrator approval keys from TREASURY_APPROVER_KEYS JSON map
 * (`{"admin-a":"<secret-a>","admin-b":"<secret-b>"}`). Fails closed when unset or malformed.
 */
export function buildEnvApproverKeyVerifier(
  rawJson: string | undefined = process.env.TREASURY_APPROVER_KEYS
): ApproverKeyVerifier {
  let keyMap: Record<string, string> = {};
  if (rawJson && rawJson.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [adminId, secret] of Object.entries(parsed)) {
          if (typeof secret === 'string' && secret.trim().length >= 16) {
            keyMap[adminId.trim().toLowerCase()] = secret;
          }
        }
      }
    } catch {
      keyMap = {};
    }
  }

  return (adminId: string, providedKey: string): boolean => {
    const normalizedId = adminId.trim().toLowerCase();
    const expected = keyMap[normalizedId];
    if (!expected || !providedKey) {
      return false;
    }
    return timingSafeSecretEqual(providedKey, expected);
  };
}

/**
 * Enforces independently authenticated two-person confirmation and ledger-freeze lock
 * on high-impact treasury actions. Single callers cannot supply two IDs without both
 * distinct administrators' valid secrets.
 */
export function validateTwoPersonTreasuryAction(
  req: TwoPersonActionRequest,
  redemptionEpochFrozen: boolean,
  verifyApproverKey?: ApproverKeyVerifier
): TwoPersonValidationResult {
  if (redemptionEpochFrozen) {
    return {
      permitted: false,
      statusCode: 423,
      reason: `Redemption epoch is frozen (${REDEMPTION_EPOCH_FREEZE_FLAG_KEY}). Resolve ledger reconciliation discrepancies before running ${req.action}.`,
    };
  }

  const initiator = req.initiatorAdminId.trim();
  const confirmer = req.confirmerAdminId.trim();
  const initiatorKey = (req.initiatorKey || '').trim();
  const confirmerKey = (req.confirmerKey || '').trim();

  if (!initiator || !confirmer || !initiatorKey || !confirmerKey) {
    return {
      permitted: false,
      statusCode: 400,
      reason:
        'initiatorAdminId, initiatorKey, confirmerAdminId, and confirmerKey are all required for two-person confirmation.',
    };
  }

  if (initiator.toLowerCase() === confirmer.toLowerCase()) {
    return {
      permitted: false,
      statusCode: 403,
      reason: 'Two-person confirmation requires two distinct administrators (initiatorAdminId !== confirmerAdminId).',
    };
  }

  if (timingSafeSecretEqual(initiatorKey, confirmerKey)) {
    return {
      permitted: false,
      statusCode: 403,
      reason: 'Two-person confirmation requires distinct credentials for each approving administrator.',
    };
  }

  const verifier = verifyApproverKey ?? buildEnvApproverKeyVerifier();
  if (!verifier(initiator, initiatorKey)) {
    return {
      permitted: false,
      statusCode: 403,
      reason: 'Initiating administrator credential verification failed.',
    };
  }

  if (!verifier(confirmer, confirmerKey)) {
    return {
      permitted: false,
      statusCode: 403,
      reason: 'Confirming administrator credential verification failed.',
    };
  }

  return {
    permitted: true,
    statusCode: 200,
  };
}

/**
 * Reads live wallet supply totals and redemption-freeze status from Supabase.
 * Zero mock or hardcoded fallback figures.
 */
export async function fetchLiveTreasurySupplyAndFreeze(
  client: SupabaseClient
): Promise<{
  circulatingRebateTokens: bigint;
  utilityTokens: bigint;
  poolEscrowTokens: bigint;
  redemptionEpochFrozen: boolean;
}> {
  let circulatingRebateTokens = 0n;
  let utilityTokens = 0n;
  let poolEscrowTokens = 0n;
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const { data, error } = await client
      .from('user_token_wallets')
      .select('user_id, utility_balance, rebate_balance_vested, rebate_units_pending')
      .order('user_id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      throw new Error(`Failed to read user_token_wallets for treasury solvency: ${error.message}`);
    }

    const batch = Array.isArray(data) ? data : [];
    for (const w of batch) {
      const vested = toBigIntExact(w.rebate_balance_vested, 'rebate_balance_vested');
      const pending = toBigIntExact(w.rebate_units_pending, 'rebate_units_pending');
      const utility = toBigIntExact(w.utility_balance, 'utility_balance');
      utilityTokens += utility;
      if (isSystemEcosystemPoolWallet(w.user_id)) {
        poolEscrowTokens += vested + pending;
      } else {
        circulatingRebateTokens += vested + pending;
      }
    }

    if (batch.length < pageSize) {
      break;
    }
    offset += pageSize;
  }

  const { data: flagRow, error: flagErr } = await client
    .from('hub_feature_flags')
    .select('enabled')
    .eq('key', REDEMPTION_EPOCH_FREEZE_FLAG_KEY)
    .maybeSingle();

  if (flagErr && flagErr.code !== '42P01' && flagErr.code !== 'PGRST205') {
    throw new Error(`Failed to check redemption freeze flag: ${flagErr.message}`);
  }

  return {
    circulatingRebateTokens,
    utilityTokens,
    poolEscrowTokens,
    redemptionEpochFrozen: flagRow?.enabled === true,
  };
}
