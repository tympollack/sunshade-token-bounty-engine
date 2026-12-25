import type { MintLedgerMode, MintPolicyConfig, MintStream } from './schemas';

export const SYSTEM_ECOSYSTEM_POOL_WALLET = 'SYSTEM_ECOSYSTEM_POOL';
export const SYSTEM_ECOSYSTEM_POOL_UUID = '00000000-0000-0000-0000-000000000000';

export const DEFAULT_HOURLY_RATE_SHT = 60_000;
export const DEFAULT_USD_HOURLY_BASELINE = 125.0;
export const TRIAGE_UPKEEP_HOURS = 0.05; // 3,000 $SHT at 60,000/hr
export const PROOF_BACKED_CYCLE_HOURS = 0.20; // 12,000 $SHT at 60,000/hr

export const MIN_PROCESS_EFFICIENCY_FACTOR = 0.25;
export const MAX_PROCESS_EFFICIENCY_FACTOR = 1.0;

export const MIN_NEGLECT_MULTIPLIER = 1.0;
export const MAX_NEGLECT_MULTIPLIER = 3.5;
export const NEGLECT_THRESHOLD_DAYS = 7;
export const NEGLECT_RAMP_WINDOW_DAYS = 14;

export const DEFAULT_PATRONAGE_BASE_SLICE = 2500;
export const DEFAULT_PATRONAGE_ALPHA = 2.8;

export const DEFAULT_MINT_POLICY: MintPolicyConfig = {
  id: 1,
  neglect_multiplier_enabled: false,
  board_published_at: null,
  enable_direct_execution_mint: false,
  hourly_rate_sht: DEFAULT_HOURLY_RATE_SHT,
  usd_hourly_baseline: DEFAULT_USD_HOURLY_BASELINE,
};

const GIT_COMMIT_SHA_REGEX = /^(commit-|sha-)?[0-9a-f]{7,64}$/i;
const PR_URL_REGEX = /^https?:\/\/[^\s/$.?#].[^\s]*(\/pull\/|\/merge_requests?\/|\/pull-requests?\/)\d+/i;
const ZKP_PROOF_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function hasVerifiableProofRef(proofRef?: Record<string, unknown> | null): boolean {
  if (!proofRef || typeof proofRef !== 'object') {
    return false;
  }

  const commitSha = proofRef.commit_sha ?? proofRef.commit_hash;
  if (typeof commitSha === 'string' && GIT_COMMIT_SHA_REGEX.test(commitSha.trim())) {
    return true;
  }

  if (Array.isArray(proofRef.commit_hashes)) {
    if (proofRef.commit_hashes.some((h) => typeof h === 'string' && GIT_COMMIT_SHA_REGEX.test(h.trim()))) {
      return true;
    }
  }

  if (typeof proofRef.pr_url === 'string') {
    const trimmed = proofRef.pr_url.trim();
    if (PR_URL_REGEX.test(trimmed) || (trimmed.startsWith('http') && trimmed.includes('/pull/'))) {
      return true;
    }
  }

  const prNum = proofRef.pr_number;
  if (
    (typeof prNum === 'number' && Number.isInteger(prNum) && prNum > 0) ||
    (typeof prNum === 'string' && /^\d+$/.test(prNum.trim()) && Number(prNum.trim()) > 0)
  ) {
    return true;
  }

  const zkp = proofRef.zkp_attestation_id ?? proofRef.zkp_hash;
  if (typeof zkp === 'string') {
    const trimmed = zkp.trim();
    if (ZKP_PROOF_REGEX.test(trimmed) && !/^(true|false|null|undefined)$/i.test(trimmed)) {
      return true;
    }
  }

  if (
    Array.isArray(proofRef.ai_usage_logs) &&
    proofRef.ai_usage_logs.length > 0 &&
    typeof proofRef.ai_usage_logs[0] === 'object' &&
    proofRef.ai_usage_logs[0] !== null
  ) {
    return true;
  }

  if (typeof proofRef.type === 'string' && typeof proofRef.ref === 'string') {
    return proofRef.type.trim().length > 0 && proofRef.ref.trim().length > 0;
  }

  return false;
}

export interface ResolveNeglectMultiplierInput {
  policy: Pick<MintPolicyConfig, 'neglect_multiplier_enabled' | 'board_published_at'>;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  referenceDate?: Date;
}

export interface ResolveNeglectMultiplierResult {
  multiplier: number;
  daysNeglected: number;
  frozen: boolean;
}

/**
 * Resolves the neglect multiplier M_neglect.
 * Strictly frozen at 1.0 whenever neglect_multiplier_enabled is false or board_published_at is null.
 */
export function resolveNeglectMultiplier(
  input: ResolveNeglectMultiplierInput
): ResolveNeglectMultiplierResult {
  if (!input.policy.neglect_multiplier_enabled || !input.policy.board_published_at) {
    return {
      multiplier: MIN_NEGLECT_MULTIPLIER,
      daysNeglected: 0,
      frozen: true,
    };
  }

  const publishedTime = new Date(input.policy.board_published_at).getTime();
  if (!Number.isFinite(publishedTime)) {
    return {
      multiplier: MIN_NEGLECT_MULTIPLIER,
      daysNeglected: 0,
      frozen: true,
    };
  }

  const refDate = input.referenceDate ?? new Date();
  const refTime = refDate.getTime();
  const createdTime = input.createdAt ? new Date(input.createdAt).getTime() : refTime;
  const updatedTime = input.updatedAt ? new Date(input.updatedAt).getTime() : createdTime;

  const candidateTime =
    Number.isFinite(updatedTime) && updatedTime > 0 ? updatedTime : createdTime;
  if (!Number.isFinite(candidateTime) || candidateTime <= 0) {
    return {
      multiplier: MIN_NEGLECT_MULTIPLIER,
      daysNeglected: 0,
      frozen: false,
    };
  }

  // Neglect clock cannot start before the board was publicly published
  const effectiveStart = Math.max(candidateTime, publishedTime);
  const ageMs = Math.max(0, refTime - effectiveStart);
  const daysNeglected = Number((ageMs / (1000 * 60 * 60 * 24)).toFixed(2));

  if (daysNeglected <= NEGLECT_THRESHOLD_DAYS) {
    return {
      multiplier: MIN_NEGLECT_MULTIPLIER,
      daysNeglected,
      frozen: false,
    };
  }

  const daysOverThreshold = daysNeglected - NEGLECT_THRESHOLD_DAYS;
  const rawMultiplier =
    MIN_NEGLECT_MULTIPLIER +
    (daysOverThreshold / NEGLECT_RAMP_WINDOW_DAYS) * (MAX_NEGLECT_MULTIPLIER - MIN_NEGLECT_MULTIPLIER);
  const multiplier = Number(
    clampNumber(rawMultiplier, MIN_NEGLECT_MULTIPLIER, MAX_NEGLECT_MULTIPLIER).toFixed(2)
  );

  return {
    multiplier,
    daysNeglected,
    frozen: false,
  };
}

/**
 * Logarithmic, survival-weighted Attributed Patronage credit curve.
 * Returns 0 when survivalRatio <= 0.
 */
export function calculateAttributedPatronage(
  cumulativeUses: number,
  survivalRatio: number,
  baseUpkeepSlice: number = DEFAULT_PATRONAGE_BASE_SLICE,
  alpha: number = DEFAULT_PATRONAGE_ALPHA
): number {
  if (!Number.isFinite(survivalRatio) || survivalRatio <= 0) {
    return 0;
  }
  if (!Number.isFinite(baseUpkeepSlice) || baseUpkeepSlice <= 0) {
    return 0;
  }

  const uses = Math.max(0, Math.floor(Number.isFinite(cumulativeUses) ? cumulativeUses : 0));
  const survival = clampNumber(survivalRatio, 0, 1);
  const safeAlpha = Number.isFinite(alpha) && alpha >= 0 ? alpha : DEFAULT_PATRONAGE_ALPHA;

  const attenuation = 1 / (1 + safeAlpha * Math.log(1 + uses));
  return Math.max(0, Math.round(baseUpkeepSlice * attenuation * survival));
}

export interface ComputeUpkeepYieldInput {
  ledger_mode: MintLedgerMode;
  proof_ref?: Record<string, unknown> | null;
  ai_cost_usd?: number;
  rollup_hours?: number;
  process_efficiency_factor?: number;
  artifact_ref_id?: string | null;
  recipient_user_id?: string | null;
  policy?: MintPolicyConfig;
  envEnableDirectExecutionMint?: boolean;
  created_at?: string | Date | null;
  updated_at?: string | Date | null;
  referenceDate?: Date;
}

export interface ComputeUpkeepYieldResult {
  excluded: boolean;
  exclusionReason?: string;
  hasProof: boolean;
  grossHours: number;
  aiCostUsdDeducted: number;
  aiCostHoursDeducted: number;
  netHours: number;
  neglectMultiplier: number;
  neglectFrozen: boolean;
  daysNeglected: number;
  processEfficiencyFactor: number;
  grossMintTokens: number;
  routinePayoutTokens: number;
  reclaimedToolingSurplusTokens: number;
  directExecutionMintEnabled: boolean;
  directExecutionMintTokens: number;
  totalPoolMintTokens: number;
  mintStream: MintStream;
  recipientWalletId: string;
}

/**
 * Pure BIGINT-safe $SHT upkeep yield calculation engine.
 * - Strictly returns 0 when ledger_mode === 'personal_organizer'.
 * - Deducts ai_cost_usd / usd_hourly_baseline before scaling by hourly_rate_sht and clamps at 0.
 * - Applies process_efficiency_factor in [0.25, 1.0] and routes exact delta to reclaimedToolingSurplusTokens.
 * - Defaults to Attributed Pool Capture (SYSTEM_ECOSYSTEM_POOL) unless both DB policy and env flag enable direct mint.
 */
export function computeUpkeepYield(input: ComputeUpkeepYieldInput): ComputeUpkeepYieldResult {
  const policy = input.policy ?? DEFAULT_MINT_POLICY;
  const clampedFactor = Number(
    clampNumber(
      input.process_efficiency_factor ?? MAX_PROCESS_EFFICIENCY_FACTOR,
      MIN_PROCESS_EFFICIENCY_FACTOR,
      MAX_PROCESS_EFFICIENCY_FACTOR
    ).toFixed(3)
  );
  const aiCostUsd = Math.max(0, Number.isFinite(input.ai_cost_usd ?? 0) ? (input.ai_cost_usd ?? 0) : 0);

  if (input.ledger_mode === 'personal_organizer') {
    return {
      excluded: true,
      exclusionReason:
        'personal_organizer items are strictly excluded from all $SHT minting (0 tokens).',
      hasProof: false,
      grossHours: 0,
      aiCostUsdDeducted: 0,
      aiCostHoursDeducted: 0,
      netHours: 0,
      neglectMultiplier: MIN_NEGLECT_MULTIPLIER,
      neglectFrozen: true,
      daysNeglected: 0,
      processEfficiencyFactor: clampedFactor,
      grossMintTokens: 0,
      routinePayoutTokens: 0,
      reclaimedToolingSurplusTokens: 0,
      directExecutionMintEnabled: false,
      directExecutionMintTokens: 0,
      totalPoolMintTokens: 0,
      mintStream: 'ECOSYSTEM_UPKEEP_MINT',
      recipientWalletId: SYSTEM_ECOSYSTEM_POOL_WALLET,
    };
  }

  const hasProof = hasVerifiableProofRef(input.proof_ref);
  const rollupHours = Math.max(0, Number.isFinite(input.rollup_hours ?? 0) ? (input.rollup_hours ?? 0) : 0);
  const grossHours = TRIAGE_UPKEEP_HOURS + (hasProof ? PROOF_BACKED_CYCLE_HOURS : 0) + rollupHours;

  const usdBaseline = policy.usd_hourly_baseline > 0 ? policy.usd_hourly_baseline : DEFAULT_USD_HOURLY_BASELINE;
  const hourlyRate = policy.hourly_rate_sht > 0 ? policy.hourly_rate_sht : DEFAULT_HOURLY_RATE_SHT;

  const aiCostHoursDeducted = aiCostUsd / usdBaseline;
  const netHours = Math.max(0, grossHours - aiCostHoursDeducted);

  const neglect = resolveNeglectMultiplier({
    policy,
    createdAt: input.created_at,
    updatedAt: input.updated_at,
    referenceDate: input.referenceDate,
  });

  const grossMintTokens = Math.max(0, Math.round(netHours * hourlyRate * neglect.multiplier));
  const routinePayoutTokens = Math.max(0, Math.round(grossMintTokens * clampedFactor));
  const reclaimedToolingSurplusTokens = Math.max(0, grossMintTokens - routinePayoutTokens);

  const envDirectEnabled = input.envEnableDirectExecutionMint === true;
  const directExecutionMintEnabled =
    Boolean(policy.enable_direct_execution_mint && envDirectEnabled) &&
    Boolean(input.recipient_user_id) &&
    hasProof;

  const hasArtifactRef = Boolean(input.artifact_ref_id && input.artifact_ref_id.trim().length > 0);

  if (directExecutionMintEnabled && input.recipient_user_id) {
    return {
      excluded: false,
      hasProof,
      grossHours,
      aiCostUsdDeducted: aiCostUsd,
      aiCostHoursDeducted,
      netHours,
      neglectMultiplier: neglect.multiplier,
      neglectFrozen: neglect.frozen,
      daysNeglected: neglect.daysNeglected,
      processEfficiencyFactor: clampedFactor,
      grossMintTokens,
      routinePayoutTokens,
      reclaimedToolingSurplusTokens,
      directExecutionMintEnabled: true,
      directExecutionMintTokens: routinePayoutTokens,
      totalPoolMintTokens: reclaimedToolingSurplusTokens,
      mintStream: 'EXECUTION_BOUNTY_MINT',
      recipientWalletId: input.recipient_user_id,
    };
  }

  return {
    excluded: false,
    hasProof,
    grossHours,
    aiCostUsdDeducted: aiCostUsd,
    aiCostHoursDeducted,
    netHours,
    neglectMultiplier: neglect.multiplier,
    neglectFrozen: neglect.frozen,
    daysNeglected: neglect.daysNeglected,
    processEfficiencyFactor: clampedFactor,
    grossMintTokens,
    routinePayoutTokens,
    reclaimedToolingSurplusTokens,
    directExecutionMintEnabled: false,
    directExecutionMintTokens: 0,
    totalPoolMintTokens: grossMintTokens,
    mintStream: hasArtifactRef ? 'ATTRIBUTED_POOL_MINT' : 'ECOSYSTEM_UPKEEP_MINT',
    recipientWalletId: SYSTEM_ECOSYSTEM_POOL_WALLET,
  };
}
