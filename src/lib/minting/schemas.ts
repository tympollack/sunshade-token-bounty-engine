import { z } from 'zod';

export const MintStreamSchema = z.enum([
  'ECOSYSTEM_UPKEEP_MINT',
  'ATTRIBUTED_POOL_MINT',
  'EXECUTION_BOUNTY_MINT',
]);
export type MintStream = z.infer<typeof MintStreamSchema>;

export const MintLedgerModeSchema = z.enum([
  'standard_workspace',
  'audited_production',
  'personal_organizer',
]);
export type MintLedgerMode = z.infer<typeof MintLedgerModeSchema>;

export const MintPolicyConfigSchema = z.object({
  id: z.literal(1).default(1),
  neglect_multiplier_enabled: z.boolean().default(false),
  board_published_at: z.string().nullable().default(null),
  enable_direct_execution_mint: z.boolean().default(false),
  hourly_rate_sht: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(60000),
  usd_hourly_baseline: z.number().positive().default(125.0),
  updated_at: z.string().optional(),
});
export type MintPolicyConfig = z.infer<typeof MintPolicyConfigSchema>;

export const MintAttestRequestSchema = z.object({
  work_item_id: z.string().trim().min(1, 'work_item_id is required').max(255),
  tenant_id: z.string().uuid().optional().nullable(),
  project_id: z.string().uuid().optional().nullable(),
  ledger_mode: MintLedgerModeSchema.default('standard_workspace'),
  story_points: z.number().nonnegative().optional().nullable(),
  complexity: z.number().nonnegative().optional().nullable(),
  item_type: z.string().trim().min(1).max(64).default('task'),
  assignee: z.string().trim().max(255).optional().nullable(),
  recipient_user_id: z.string().uuid().optional().nullable(),
  artifact_ref_id: z.string().trim().min(1).max(255).optional().nullable(),
  ai_cost_usd: z.number().nonnegative().default(0),
  proof_ref: z.record(z.string(), z.unknown()).default({}),
  process_efficiency_factor: z.number().min(0.25).max(1.0).optional(),
  rollup_hours: z.number().nonnegative().max(40).default(0),
  created_at: z.string().optional().nullable(),
  updated_at: z.string().optional().nullable(),
  completed_at: z.string().optional().nullable(),
});
export type MintAttestRequest = z.infer<typeof MintAttestRequestSchema>;

const ProofRefValueSchema = z.union([
  z.string().trim().min(1, 'proofRef cannot be empty'),
  z.record(z.string(), z.unknown()).refine((obj) => Object.keys(obj).length > 0, {
    message: 'proofRef object cannot be empty',
  }),
]);

export const BountyAttestRequestSchema = z.object({
  userId: z.string().uuid('userId must be a valid UUID'),
  originApp: z.string().trim().min(1, 'originApp is required').max(120),
  bountySlug: z.string().trim().min(1, 'bountySlug is required').max(160),
  idempotencyKey: z.string().trim().min(1).max(255).optional(),
  proofRef: ProofRefValueSchema,
  amountSht: z.number().int().positive().max(8400000).optional(),
  bountyHours: z.number().positive().max(40).optional(),
  workItemId: z.string().trim().min(1).max(255).optional(),
  tenantId: z.string().uuid().optional().nullable(),
  projectId: z.string().uuid().optional().nullable(),
  artifactRefId: z.string().trim().min(1).max(255).optional().nullable(),
  aiCostUsd: z.number().nonnegative().default(0),
  ledgerMode: MintLedgerModeSchema.default('standard_workspace'),
});
export type BountyAttestRequest = z.infer<typeof BountyAttestRequestSchema>;

export const MintReconcileRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    dryRun: z.boolean().default(false),
  })
  .default({ limit: 50, dryRun: false });
export type MintReconcileRequest = z.infer<typeof MintReconcileRequestSchema>;
