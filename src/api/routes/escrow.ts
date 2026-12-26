import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { processEscrowWaterfall } from '../../core/exchangeService';
import { LedgerGateway } from '../../db/ledgerGateway';
import { getSupabaseAdmin } from '../../db/supabaseClient';
import {
  calculateTreasurySolvency,
  fetchLiveTreasurySupplyAndFreeze,
  validateTwoPersonTreasuryAction,
  type ApproverKeyVerifier,
} from '../../lib/audit/treasurySolvency';

export type TreasurySupplyLoader = () => Promise<{
  circulatingRebateTokens: bigint;
  utilityTokens: bigint;
  poolEscrowTokens: bigint;
  redemptionEpochFrozen: boolean;
}>;

export interface CreateEscrowRouterOptions {
  treasurySupplyLoader?: TreasurySupplyLoader;
  approverKeyVerifier?: ApproverKeyVerifier;
  rateLimitWindowMs?: number;
  rateLimitMax?: number;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Strictly requires a configured ADMIN_OVERRIDE_KEY matching x-admin-key in constant time.
 * Always fails closed when unconfigured (no header-claim or dev hardcoded-key fallbacks).
 */
function isAuthorizedTreasuryAdmin(req: Request): boolean {
  const adminKey = req.headers['x-admin-key'];
  const configuredAdminKey = process.env.ADMIN_OVERRIDE_KEY;

  if (!configuredAdminKey || typeof adminKey !== 'string' || adminKey.length === 0) {
    return false;
  }

  return timingSafeStringEqual(adminKey, configuredAdminKey);
}

const EscrowWaterfallSchema = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/, 'Period must be in YYYY-MM format'),
  grossRevenueCents: z.number().int().nonnegative(),
  escrowPercentage: z.number().min(0).max(1).optional(),
  claims: z.array(
    z.object({
      userId: z.string(),
      tokensToRedeem: z.number().int().positive(),
      paypalEmail: z.string().email().optional(),
      ytdFiatRedeemedCents: z.number().int().nonnegative().optional(),
      taxComplianceVerified: z.boolean().optional(),
    })
  ),
});

const SolvencyQuerySchema = z.object({
  grossContractRevenueCents: z.coerce.number().int().nonnegative().default(0),
  escrowRatio: z.coerce.number().min(0).max(1).optional(),
  queuedRedemptionTokens: z
    .string()
    .regex(/^\d+$/, 'queuedRedemptionTokens must be a non-negative integer string')
    .default('0'),
});

const RedemptionWindowActionSchema = z.object({
  action: z.enum(['open_redemption_window', 'trigger_payout_batch']),
  period: z.string().regex(/^\d{4}-\d{2}$/, 'Period must be in YYYY-MM format'),
  initiatorAdminId: z.string().trim().min(1),
  initiatorKey: z.string().trim().min(1),
  confirmerAdminId: z.string().trim().min(1),
  confirmerKey: z.string().trim().min(1),
  reason: z.string().trim().max(500).optional(),
});

export function createEscrowRouter(
  gateway?: LedgerGateway,
  options?: CreateEscrowRouterOptions
): Router {
  const router = Router();
  const treasuryRateLimiter = rateLimit({
    windowMs: options?.rateLimitWindowMs ?? 60_000,
    limit: options?.rateLimitMax ?? 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      success: false,
      error: 'Too many treasury requests. Please retry after the rate-limit window resets.',
    },
  });
  const loadSupply: TreasurySupplyLoader =
    options?.treasurySupplyLoader ??
    (() => fetchLiveTreasurySupplyAndFreeze(getSupabaseAdmin()));

  // Calculate monthly revenue-gated PayPal escrow waterfall
  router.post('/waterfall', async (req: Request, res: Response): Promise<void> => {
    const parsed = EscrowWaterfallSchema.parse(req.body);

    // If claims lack YTD tax state and gateway is provided, enrich from user wallet rollups
    if (gateway) {
      await Promise.all(
        parsed.claims.map(async (claim) => {
          if (claim.ytdFiatRedeemedCents === undefined || claim.taxComplianceVerified === undefined) {
            try {
              const wallet = await gateway.getUserWallet(claim.userId);
              if (claim.ytdFiatRedeemedCents === undefined) {
                claim.ytdFiatRedeemedCents = wallet.ytd_fiat_redeemed_cents ?? 0;
              }
              if (claim.taxComplianceVerified === undefined) {
                claim.taxComplianceVerified = wallet.tax_compliance_verified ?? false;
              }
            } catch {
              // Fallback to defaults if wallet lookup fails
            }
          }
        })
      );
    }

    const result = processEscrowWaterfall(parsed);

    res.json({
      success: true,
      result,
    });
  });

  // Real-time Treasury Escrow Solvency Radar snapshot (admin-gated, rate-limited, zero mock data)
  router.get('/solvency', treasuryRateLimiter, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!isAuthorizedTreasuryAdmin(req)) {
        res.status(403).json({
          success: false,
          error: 'Administrative authorization required to inspect treasury solvency.',
        });
        return;
      }

      const parsed = SolvencyQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Invalid solvency query parameters.',
          details: parsed.error.issues,
        });
        return;
      }

      const envRatioRaw = process.env.TREASURY_ESCROW_RATIO;
      const defaultRatio =
        envRatioRaw && Number.isFinite(Number(envRatioRaw)) ? Number(envRatioRaw) : 0.15;

      const live = await loadSupply();
      const solvency = calculateTreasurySolvency({
        grossContractRevenueCents: parsed.data.grossContractRevenueCents,
        escrowRatio: parsed.data.escrowRatio ?? defaultRatio,
        queuedRedemptionTokens: BigInt(parsed.data.queuedRedemptionTokens),
        circulatingRebateTokens: live.circulatingRebateTokens,
        utilityTokens: live.utilityTokens,
        poolEscrowTokens: live.poolEscrowTokens,
        redemptionEpochFrozen: live.redemptionEpochFrozen,
      });

      res.json({
        success: true,
        solvency,
      });
    } catch (err) {
      next(err);
    }
  });

  // Two-person confirmed treasury redemption actions (rate-limited, blocked when frozen)
  router.post('/redemption-window', treasuryRateLimiter, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!isAuthorizedTreasuryAdmin(req)) {
        res.status(403).json({
          success: false,
          error: 'Administrative authorization required for treasury redemption actions.',
        });
        return;
      }

      const parsed = RedemptionWindowActionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Invalid treasury action payload.',
          details: parsed.error.issues,
        });
        return;
      }

      const live = await loadSupply();
      const check = validateTwoPersonTreasuryAction(
        parsed.data,
        live.redemptionEpochFrozen,
        options?.approverKeyVerifier
      );
      if (!check.permitted) {
        res.status(check.statusCode).json({
          success: false,
          error: check.reason,
        });
        return;
      }

      res.json({
        success: true,
        authorized: true,
        action: parsed.data.action,
        period: parsed.data.period,
        initiatorAdminId: parsed.data.initiatorAdminId,
        confirmerAdminId: parsed.data.confirmerAdminId,
        authorizedAt: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
