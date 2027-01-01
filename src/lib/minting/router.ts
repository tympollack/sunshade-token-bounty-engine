import { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { ZodError } from 'zod';
import { MintService } from './mintService';
import {
  BountyAttestRequestSchema,
  MintAttestRequestSchema,
  MintReconcileRequestSchema,
} from './schemas';
import {
  hasValidInternalHealthToken,
  mintServiceAuth,
  requireMintAdminAuth,
} from './serviceAuth';
import { buildEngineHealthPayload, healthHttpStatus } from '../health/engineHealth';

export interface MintingRouterOptions {
  rateLimitWindowMs?: number;
  rateLimitMax?: number;
}

function readHeaderValue(req: Request, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function sendValidationError(res: Response, error: ZodError): void {
  res.status(400).json({
    success: false,
    error: 'Invalid request payload.',
    details: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  });
}

export function createMintingServiceRouter(
  mintService: MintService,
  options?: MintingRouterOptions
): Router {
  const router = Router();
  const mintRateLimiter = rateLimit({
    windowMs: options?.rateLimitWindowMs ?? 60_000,
    limit: options?.rateLimitMax ?? 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      success: false,
      error: 'Too many requests. Please retry after the rate-limit window resets.',
    },
  });

  // Canonical @digitalcanopy/health payload; mint policy & outbox diagnostics
  // remain gated behind the internal health token.
  router.get('/mint/health', mintRateLimiter, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const payload = await buildEngineHealthPayload({
        isAuthorized: hasValidInternalHealthToken(req),
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
        getAuthorizedExtraFields: async () => {
          try {
            const diagnostics = await mintService.getHealthDiagnostics();
            return {
              policy: diagnostics.policy,
              outbox: diagnostics.outbox,
            };
          } catch (err) {
            // A health endpoint must keep answering during outages: surface
            // the diagnostics failure in-band instead of throwing through
            // the payload builder into a bare 500.
            return {
              diagnosticsError: err instanceof Error ? err.message : 'Diagnostics unavailable',
            };
          }
        },
      });
      res.status(healthHttpStatus(payload)).json(payload);
    } catch (err) {
      next(err);
    }
  });

  // Authoritative work-item mint attestation endpoint
  router.post(
    '/mint/attest',
    mintRateLimiter,
    mintServiceAuth,
    (req: Request, res: Response, next: NextFunction): void => {
      void (async () => {
        const idempotencyKey = readHeaderValue(req, 'idempotency-key');
        if (!idempotencyKey) {
          res.status(400).json({
            success: false,
            error: 'Missing required Idempotency-Key header.',
          });
          return;
        }

        const parsed = MintAttestRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }

        const result = await mintService.attestAndMint(parsed.data, idempotencyKey);
        res.status(200).json(result);
      })().catch(next);
    }
  );

  // Cross-app universal bounty attestation endpoint (aligned with TASK-HUB-UNIVERSAL-BOUNTY-API)
  router.post(
    '/bounties/attest',
    mintRateLimiter,
    mintServiceAuth,
    (req: Request, res: Response, next: NextFunction): void => {
      void (async () => {
        const parsed = BountyAttestRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }

        const headerKey = readHeaderValue(req, 'idempotency-key');
        const bodyKey = parsed.data.idempotencyKey?.trim() || undefined;

        if (headerKey && bodyKey && headerKey !== bodyKey) {
          res.status(400).json({
            success: false,
            error: 'Idempotency-Key header does not match body idempotencyKey.',
          });
          return;
        }

        const idempotencyKey = headerKey ?? bodyKey;
        if (!idempotencyKey) {
          res.status(400).json({
            success: false,
            error: 'Missing required idempotency key (Idempotency-Key header or body idempotencyKey).',
          });
          return;
        }

        const result = await mintService.attestCrossAppBounty(parsed.data, idempotencyKey);
        res.status(200).json(result);
      })().catch(next);
    }
  );

  // Admin-gated reconciliation endpoint (drains outbox + verifies supply totals)
  router.post(
    '/mint/reconcile',
    mintRateLimiter,
    mintServiceAuth,
    requireMintAdminAuth,
    (req: Request, res: Response, next: NextFunction): void => {
      void (async () => {
        const parsed = MintReconcileRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }

        const result = await mintService.reconcile(parsed.data);
        res.status(200).json(result);
      })().catch(next);
    }
  );

  return router;
}
