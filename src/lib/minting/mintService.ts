import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '../../db/supabaseClient';
import {
  DEFAULT_MINT_POLICY,
  PROOF_BACKED_CYCLE_HOURS,
  SYSTEM_ECOSYSTEM_POOL_WALLET,
  calculateAttributedPatronage,
  computeUpkeepYield,
} from './calculations';
import {
  BountyAttestRequestSchema,
  MintAttestRequestSchema,
  MintPolicyConfigSchema,
  MintReconcileRequestSchema,
  type BountyAttestRequest,
  type MintAttestRequest,
  type MintPolicyConfig,
  type MintReconcileRequest,
  type MintStream,
} from './schemas';

export interface InfrastructureArtifactRecord {
  artifact_ref_id: string;
  builder_user_id: string;
  builder_profile_id?: string | null;
  cumulative_uses: number;
  survival_ratio: number;
  last_invoked_at?: string | null;
}

export interface AttestAndMintRpcParams {
  p_work_item_id: string;
  p_mint_stream: MintStream;
  p_idempotency_key: string;
  p_recipient_wallet_id: string;
  p_amount_sht: number;
  p_ai_cost_usd_deducted: number;
  p_process_efficiency_factor: number;
  p_neglect_multiplier: number;
  p_artifact_ref_id: string | null;
  p_attributed_builder_id: string | null;
  p_patronage_credit_awarded: number;
  p_proof_ref: Record<string, unknown>;
  p_tenant_id: string | null;
  p_project_id: string | null;
}

export interface AttestAndMintRpcResult {
  already_minted: boolean;
  amount_sht: number;
  recipient_wallet_id: string;
  mint_stream: MintStream;
  wallet_balance?: number;
  attestation?: Record<string, unknown>;
}

export interface MintOutboxRow {
  id: string;
  work_item_id: string;
  tenant_id?: string | null;
  project_id?: string | null;
  payload: Record<string, unknown>;
  status: 'pending' | 'attested' | 'failed';
  attempts: number;
}

export interface SupplyTotalsSnapshot {
  minted_total: number;
  circulating_total: number;
  burned_total: number;
  escrowed_total: number;
  invariant_balanced: boolean;
}

export interface MintServiceRepository {
  getPolicyConfig(): Promise<MintPolicyConfig>;
  getInfrastructureArtifact(artifactRefId: string): Promise<InfrastructureArtifactRecord | null>;
  attestAndMintSht(params: AttestAndMintRpcParams): Promise<AttestAndMintRpcResult>;
  listDueOutboxItems(limit: number): Promise<{ available: boolean; items: MintOutboxRow[] }>;
  markOutboxItemStatus(
    id: string,
    status: 'attested' | 'failed',
    attempts: number,
    lastError?: string | null
  ): Promise<void>;
  getOutboxDepth(): Promise<{ available: boolean; pending: number; failed: number }>;
  getSupplyTotals(): Promise<SupplyTotalsSnapshot>;
}

function isMissingRelationError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === '42P01' || error.code === 'PGRST205') return true;
  const msg = String(error.message || '').toLowerCase();
  return msg.includes('does not exist') || msg.includes('could not find the table');
}

export class SupabaseMintRepository implements MintServiceRepository {
  private client: SupabaseClient;

  constructor(client?: SupabaseClient) {
    this.client = client ?? getSupabaseAdmin();
  }

  async getPolicyConfig(): Promise<MintPolicyConfig> {
    const { data, error } = await this.client
      .from('mint_policy_config')
      .select(
        'id, neglect_multiplier_enabled, board_published_at, enable_direct_execution_mint, hourly_rate_sht, usd_hourly_baseline, updated_at'
      )
      .eq('id', 1)
      .maybeSingle();

    if (error) {
      if (isMissingRelationError(error)) {
        return DEFAULT_MINT_POLICY;
      }
      throw new Error(`Failed to fetch mint_policy_config: ${error.message}`);
    }

    if (!data) {
      return DEFAULT_MINT_POLICY;
    }

    return MintPolicyConfigSchema.parse({
      ...data,
      hourly_rate_sht: Number(data.hourly_rate_sht),
      usd_hourly_baseline: Number(data.usd_hourly_baseline),
    });
  }

  async getInfrastructureArtifact(
    artifactRefId: string
  ): Promise<InfrastructureArtifactRecord | null> {
    const { data, error } = await this.client
      .from('infrastructure_artifacts')
      .select(
        'artifact_ref_id, builder_user_id, builder_profile_id, cumulative_uses, survival_ratio, last_invoked_at'
      )
      .eq('artifact_ref_id', artifactRefId)
      .maybeSingle();

    if (error) {
      if (isMissingRelationError(error)) {
        return null;
      }
      throw new Error(`Failed to fetch infrastructure_artifact ${artifactRefId}: ${error.message}`);
    }

    if (!data) {
      return null;
    }

    return {
      artifact_ref_id: String(data.artifact_ref_id),
      builder_user_id: String(data.builder_user_id),
      builder_profile_id: data.builder_profile_id ? String(data.builder_profile_id) : null,
      cumulative_uses: Number(data.cumulative_uses ?? 0),
      survival_ratio: Number(data.survival_ratio ?? 1),
      last_invoked_at: data.last_invoked_at ? String(data.last_invoked_at) : null,
    };
  }

  async attestAndMintSht(params: AttestAndMintRpcParams): Promise<AttestAndMintRpcResult> {
    const { data, error } = await this.client.rpc('attest_and_mint_sht', params);

    if (error) {
      throw new Error(`attest_and_mint_sht RPC failed: ${error.message}`);
    }

    const result = (data ?? {}) as Record<string, unknown>;
    return {
      already_minted: Boolean(result.already_minted),
      amount_sht: Number(result.amount_sht ?? 0),
      recipient_wallet_id: String(result.recipient_wallet_id ?? params.p_recipient_wallet_id),
      mint_stream: (result.mint_stream as MintStream) ?? params.p_mint_stream,
      wallet_balance:
        result.wallet_balance !== undefined ? Number(result.wallet_balance) : undefined,
      attestation:
        result.attestation && typeof result.attestation === 'object'
          ? (result.attestation as Record<string, unknown>)
          : undefined,
    };
  }

  async listDueOutboxItems(limit: number): Promise<{ available: boolean; items: MintOutboxRow[] }> {
    const { data, error } = await this.client
      .schema('tracker')
      .from('mint_attestation_outbox')
      .select('id, work_item_id, tenant_id, project_id, payload, status, attempts')
      .in('status', ['pending', 'failed'])
      .lte('next_retry_at', new Date().toISOString())
      .order('next_retry_at', { ascending: true })
      .limit(limit);

    if (error) {
      if (isMissingRelationError(error)) {
        return { available: false, items: [] };
      }
      throw new Error(`Failed to read tracker.mint_attestation_outbox: ${error.message}`);
    }

    return {
      available: true,
      items: (data ?? []) as MintOutboxRow[],
    };
  }

  async markOutboxItemStatus(
    id: string,
    status: 'attested' | 'failed',
    attempts: number,
    lastError?: string | null
  ): Promise<void> {
    const nextRetry =
      status === 'failed'
        ? new Date(Date.now() + Math.min(3600, 2 ** Math.min(attempts, 10) * 15) * 1000).toISOString()
        : null;

    const { error } = await this.client
      .schema('tracker')
      .from('mint_attestation_outbox')
      .update({
        status,
        attempts,
        last_error: lastError ?? null,
        next_retry_at: nextRetry,
        attested_at: status === 'attested' ? new Date().toISOString() : null,
      })
      .eq('id', id);

    if (error) {
      throw new Error(`Failed to update outbox row ${id}: ${error.message}`);
    }
  }

  async getOutboxDepth(): Promise<{ available: boolean; pending: number; failed: number }> {
    const [pendingRes, failedRes] = await Promise.all([
      this.client
        .schema('tracker')
        .from('mint_attestation_outbox')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'pending'),
      this.client
        .schema('tracker')
        .from('mint_attestation_outbox')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'failed'),
    ]);

    if (isMissingRelationError(pendingRes.error) || isMissingRelationError(failedRes.error)) {
      return { available: false, pending: 0, failed: 0 };
    }
    if (pendingRes.error) {
      throw new Error(`Failed to count pending outbox rows: ${pendingRes.error.message}`);
    }
    if (failedRes.error) {
      throw new Error(`Failed to count failed outbox rows: ${failedRes.error.message}`);
    }

    return {
      available: true,
      pending: pendingRes.count ?? 0,
      failed: failedRes.count ?? 0,
    };
  }

  async getSupplyTotals(): Promise<SupplyTotalsSnapshot> {
    const { data, error } = await this.client
      .from('hub_tokens_ledger')
      .select('transaction_type, amount');

    if (error) {
      if (isMissingRelationError(error)) {
        return {
          minted_total: 0,
          circulating_total: 0,
          burned_total: 0,
          escrowed_total: 0,
          invariant_balanced: true,
        };
      }
      throw new Error(`Failed to aggregate hub_tokens_ledger supply totals: ${error.message}`);
    }

    let mintedTotal = 0;
    let burnedTotal = 0;
    let escrowedTotal = 0;

    for (const row of data ?? []) {
      const amount = Number(row.amount ?? 0);
      const txType = String(row.transaction_type ?? '');

      if (txType === 'ECOSYSTEM_UPKEEP_MINT') {
        mintedTotal += amount;
        escrowedTotal += amount;
      } else if (txType === 'SYSTEM_BOUNTY_ESCROW' || txType === 'PRESTIGE_OVERFLOW_DONATION') {
        if (amount > 0) mintedTotal += amount;
      } else if (txType === 'ECOSYSTEM_SERVICE_BURN' || txType === 'SYSTEM_PAYPAL_REDEMPTION') {
        burnedTotal += Math.abs(amount);
      }
    }

    const circulatingTotal = Math.max(0, mintedTotal - burnedTotal - escrowedTotal);
    const invariantBalanced = mintedTotal === circulatingTotal + burnedTotal + escrowedTotal;

    return {
      minted_total: mintedTotal,
      circulating_total: circulatingTotal,
      burned_total: burnedTotal,
      escrowed_total: escrowedTotal,
      invariant_balanced: invariantBalanced,
    };
  }
}

export interface MintAttestServiceResult {
  success: true;
  already_minted: boolean;
  work_item_id: string;
  mint_stream: MintStream;
  recipient_wallet_id: string;
  amount_sht: number;
  gross_mint_tokens: number;
  routine_payout_tokens: number;
  reclaimed_tooling_surplus_tokens: number;
  patronage_credit_awarded: number;
  attributed_builder_id: string | null;
  ai_cost_usd_deducted: number;
  process_efficiency_factor: number;
  neglect_multiplier: number;
  neglect_frozen: boolean;
  direct_execution_mint_enabled: boolean;
  excluded: boolean;
  reason?: string;
  surplus_attestation?: AttestAndMintRpcResult;
  attestation?: Record<string, unknown>;
}

export interface BountyAttestServiceResult {
  success: true;
  duplicate: boolean;
  already_minted: boolean;
  user_id: string;
  origin_app: string;
  bounty_slug: string;
  work_item_id: string;
  idempotency_key: string;
  amount_sht: number;
  recipient_wallet_id: string;
  wallet_balance?: number;
  excluded?: boolean;
  reason?: string;
  attestation?: Record<string, unknown>;
}

export interface ReconcileServiceResult {
  success: true;
  dry_run: boolean;
  outbox_available: boolean;
  processed: number;
  attested: number;
  failed: number;
  supply: SupplyTotalsSnapshot;
}

export interface MintHealthDiagnostics {
  policy: {
    neglect_multiplier_enabled: boolean;
    board_published: boolean;
    enable_direct_execution_mint: boolean;
    hourly_rate_sht: number;
    usd_hourly_baseline: number;
  };
  outbox: {
    available: boolean;
    pending: number;
    failed: number;
  };
}

export interface MintServiceOptions {
  repository?: MintServiceRepository;
  envEnableDirectExecutionMint?: boolean;
}

export class MintService {
  private repo: MintServiceRepository;
  private envDirectMintOverride?: boolean;

  constructor(options?: MintServiceOptions) {
    this.repo = options?.repository ?? new SupabaseMintRepository();
    this.envDirectMintOverride = options?.envEnableDirectExecutionMint;
  }

  private isEnvDirectMintEnabled(): boolean {
    if (this.envDirectMintOverride !== undefined) {
      return this.envDirectMintOverride;
    }
    return String(process.env.ENABLE_DIRECT_EXECUTION_MINT ?? 'false').toLowerCase() === 'true';
  }

  async getPolicyConfig(): Promise<MintPolicyConfig> {
    return this.repo.getPolicyConfig();
  }

  async attestAndMint(
    rawInput: MintAttestRequest | unknown,
    idempotencyKey: string
  ): Promise<MintAttestServiceResult> {
    const input = MintAttestRequestSchema.parse(rawInput);
    const cleanKey = idempotencyKey.trim();
    if (!cleanKey) {
      throw new Error('Idempotency-Key is required.');
    }

    const policy = await this.repo.getPolicyConfig();
    const calculation = computeUpkeepYield({
      ledger_mode: input.ledger_mode,
      proof_ref: input.proof_ref,
      ai_cost_usd: input.ai_cost_usd,
      rollup_hours: input.rollup_hours,
      process_efficiency_factor: input.process_efficiency_factor,
      artifact_ref_id: input.artifact_ref_id,
      recipient_user_id: input.recipient_user_id,
      policy,
      envEnableDirectExecutionMint: this.isEnvDirectMintEnabled(),
      created_at: input.created_at,
      updated_at: input.updated_at,
    });

    if (calculation.excluded || calculation.grossMintTokens === 0) {
      return {
        success: true,
        already_minted: false,
        work_item_id: input.work_item_id,
        mint_stream: calculation.mintStream,
        recipient_wallet_id: SYSTEM_ECOSYSTEM_POOL_WALLET,
        amount_sht: 0,
        gross_mint_tokens: 0,
        routine_payout_tokens: 0,
        reclaimed_tooling_surplus_tokens: 0,
        patronage_credit_awarded: 0,
        attributed_builder_id: null,
        ai_cost_usd_deducted: calculation.aiCostUsdDeducted,
        process_efficiency_factor: calculation.processEfficiencyFactor,
        neglect_multiplier: calculation.neglectMultiplier,
        neglect_frozen: calculation.neglectFrozen,
        direct_execution_mint_enabled: calculation.directExecutionMintEnabled,
        excluded: calculation.excluded,
        reason:
          calculation.exclusionReason ??
          'Net upkeep yield clamped to 0 after AI compute cost deduction; zero ledger mutations performed.',
      };
    }

    let attributedBuilderId: string | null = null;
    let patronageCreditAwarded = 0;
    const artifactRefId = input.artifact_ref_id?.trim() || null;

    if (artifactRefId) {
      const artifact = await this.repo.getInfrastructureArtifact(artifactRefId);
      if (artifact) {
        attributedBuilderId = artifact.builder_profile_id ?? artifact.builder_user_id;
        patronageCreditAwarded = calculateAttributedPatronage(
          artifact.cumulative_uses,
          artifact.survival_ratio
        );
      }
    }

    const primaryAmount = calculation.directExecutionMintEnabled
      ? calculation.directExecutionMintTokens
      : calculation.totalPoolMintTokens;

    const rpcResult = await this.repo.attestAndMintSht({
      p_work_item_id: input.work_item_id,
      p_mint_stream: calculation.mintStream,
      p_idempotency_key: cleanKey,
      p_recipient_wallet_id: calculation.recipientWalletId,
      p_amount_sht: primaryAmount,
      p_ai_cost_usd_deducted: calculation.aiCostUsdDeducted,
      p_process_efficiency_factor: calculation.processEfficiencyFactor,
      p_neglect_multiplier: calculation.neglectMultiplier,
      p_artifact_ref_id: artifactRefId,
      p_attributed_builder_id: attributedBuilderId,
      p_patronage_credit_awarded: patronageCreditAwarded,
      p_proof_ref: input.proof_ref,
      p_tenant_id: input.tenant_id ?? null,
      p_project_id: input.project_id ?? null,
    });

    let surplusAttestation: AttestAndMintRpcResult | undefined;
    if (
      !rpcResult.already_minted &&
      calculation.directExecutionMintEnabled &&
      calculation.reclaimedToolingSurplusTokens > 0
    ) {
      surplusAttestation = await this.repo.attestAndMintSht({
        p_work_item_id: input.work_item_id,
        p_mint_stream: artifactRefId ? 'ATTRIBUTED_POOL_MINT' : 'ECOSYSTEM_UPKEEP_MINT',
        p_idempotency_key: `${cleanKey}:surplus`,
        p_recipient_wallet_id: SYSTEM_ECOSYSTEM_POOL_WALLET,
        p_amount_sht: calculation.reclaimedToolingSurplusTokens,
        p_ai_cost_usd_deducted: 0,
        p_process_efficiency_factor: calculation.processEfficiencyFactor,
        p_neglect_multiplier: calculation.neglectMultiplier,
        p_artifact_ref_id: null,
        p_attributed_builder_id: attributedBuilderId,
        p_patronage_credit_awarded: 0,
        p_proof_ref: input.proof_ref,
        p_tenant_id: input.tenant_id ?? null,
        p_project_id: input.project_id ?? null,
      });
    }

    return {
      success: true,
      already_minted: rpcResult.already_minted,
      work_item_id: input.work_item_id,
      mint_stream: rpcResult.mint_stream,
      recipient_wallet_id: rpcResult.recipient_wallet_id,
      amount_sht: rpcResult.already_minted ? 0 : rpcResult.amount_sht,
      gross_mint_tokens: calculation.grossMintTokens,
      routine_payout_tokens: calculation.routinePayoutTokens,
      reclaimed_tooling_surplus_tokens: calculation.reclaimedToolingSurplusTokens,
      patronage_credit_awarded: patronageCreditAwarded,
      attributed_builder_id: attributedBuilderId,
      ai_cost_usd_deducted: calculation.aiCostUsdDeducted,
      process_efficiency_factor: calculation.processEfficiencyFactor,
      neglect_multiplier: calculation.neglectMultiplier,
      neglect_frozen: calculation.neglectFrozen,
      direct_execution_mint_enabled: calculation.directExecutionMintEnabled,
      excluded: false,
      surplus_attestation: surplusAttestation,
      attestation: rpcResult.attestation,
    };
  }

  async attestCrossAppBounty(
    rawInput: BountyAttestRequest | unknown,
    idempotencyKey: string
  ): Promise<BountyAttestServiceResult> {
    const input = BountyAttestRequestSchema.parse(rawInput);
    const cleanKey = idempotencyKey.trim();
    if (!cleanKey) {
      throw new Error('Idempotency key is required.');
    }

    const workItemId =
      input.workItemId ?? `bounty:${input.originApp}:${input.bountySlug}:${input.userId}`;

    if (input.ledgerMode === 'personal_organizer') {
      return {
        success: true,
        duplicate: false,
        already_minted: false,
        user_id: input.userId,
        origin_app: input.originApp,
        bounty_slug: input.bountySlug,
        work_item_id: workItemId,
        idempotency_key: cleanKey,
        amount_sht: 0,
        recipient_wallet_id: input.userId,
        excluded: true,
        reason: 'personal_organizer items are strictly excluded from all $SHT minting (0 tokens).',
      };
    }

    const policy = await this.repo.getPolicyConfig();
    const rawTokens =
      input.amountSht !== undefined
        ? input.amountSht
        : Math.round(
            Math.max(
              0,
              (input.bountyHours ?? PROOF_BACKED_CYCLE_HOURS) -
                input.aiCostUsd / policy.usd_hourly_baseline
            ) * policy.hourly_rate_sht
          );

    if (rawTokens === 0) {
      return {
        success: true,
        duplicate: false,
        already_minted: false,
        user_id: input.userId,
        origin_app: input.originApp,
        bounty_slug: input.bountySlug,
        work_item_id: workItemId,
        idempotency_key: cleanKey,
        amount_sht: 0,
        recipient_wallet_id: input.userId,
        reason: 'Net bounty clamped to 0 after AI compute cost deduction.',
      };
    }

    const proofObject =
      typeof input.proofRef === 'string'
        ? { ref: input.proofRef, origin_app: input.originApp, bounty_slug: input.bountySlug }
        : {
            ...input.proofRef,
            origin_app: input.originApp,
            bounty_slug: input.bountySlug,
          };

    const rpcResult = await this.repo.attestAndMintSht({
      p_work_item_id: workItemId,
      p_mint_stream: 'EXECUTION_BOUNTY_MINT',
      p_idempotency_key: cleanKey,
      p_recipient_wallet_id: input.userId,
      p_amount_sht: rawTokens,
      p_ai_cost_usd_deducted: input.aiCostUsd,
      p_process_efficiency_factor: 1.0,
      p_neglect_multiplier: 1.0,
      p_artifact_ref_id: input.artifactRefId ?? null,
      p_attributed_builder_id: null,
      p_patronage_credit_awarded: 0,
      p_proof_ref: proofObject,
      p_tenant_id: input.tenantId ?? null,
      p_project_id: input.projectId ?? null,
    });

    return {
      success: true,
      duplicate: rpcResult.already_minted,
      already_minted: rpcResult.already_minted,
      user_id: input.userId,
      origin_app: input.originApp,
      bounty_slug: input.bountySlug,
      work_item_id: workItemId,
      idempotency_key: cleanKey,
      amount_sht: rpcResult.already_minted ? 0 : rpcResult.amount_sht,
      recipient_wallet_id: rpcResult.recipient_wallet_id,
      wallet_balance: rpcResult.wallet_balance,
      attestation: rpcResult.attestation,
    };
  }

  async reconcile(rawInput?: MintReconcileRequest | unknown): Promise<ReconcileServiceResult> {
    const input = MintReconcileRequestSchema.parse(rawInput ?? {});
    const due = await this.repo.listDueOutboxItems(input.limit);

    let processed = 0;
    let attested = 0;
    let failed = 0;

    if (!input.dryRun && due.available) {
      for (const row of due.items) {
        processed += 1;
        try {
          await this.attestAndMint(
            {
              ...row.payload,
              work_item_id: row.payload.work_item_id ?? row.work_item_id,
              tenant_id: row.payload.tenant_id ?? row.tenant_id ?? undefined,
              project_id: row.payload.project_id ?? row.project_id ?? undefined,
            },
            `outbox:${row.id}`
          );
          await this.repo.markOutboxItemStatus(row.id, 'attested', row.attempts + 1, null);
          attested += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Outbox replay failed';
          await this.repo.markOutboxItemStatus(row.id, 'failed', row.attempts + 1, message);
          failed += 1;
        }
      }
    }

    const supply = await this.repo.getSupplyTotals();
    return {
      success: true,
      dry_run: input.dryRun,
      outbox_available: due.available,
      processed,
      attested,
      failed,
      supply,
    };
  }

  async getHealthDiagnostics(): Promise<MintHealthDiagnostics> {
    const [policy, outbox] = await Promise.all([
      this.repo.getPolicyConfig(),
      this.repo.getOutboxDepth(),
    ]);

    return {
      policy: {
        neglect_multiplier_enabled: policy.neglect_multiplier_enabled,
        board_published: policy.board_published_at !== null,
        enable_direct_execution_mint:
          policy.enable_direct_execution_mint && this.isEnvDirectMintEnabled(),
        hourly_rate_sht: policy.hourly_rate_sht,
        usd_hourly_baseline: policy.usd_hourly_baseline,
      },
      outbox,
    };
  }
}
