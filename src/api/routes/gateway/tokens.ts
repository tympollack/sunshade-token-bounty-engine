import { Router, Request, Response, NextFunction } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DatabaseError, LedgerGateway } from '../../../db/ledgerGateway';
import type { GatewayTokenMutationDirection, GatewayTokenMutationResult } from '../../../types';

const SIGNATURE_TOLERANCE_SECONDS = 60;
const GATEWAY_TOKEN_CLASS = 'utility_token' as const;

interface GatewayAppCredential {
  apiKey: string;
  hmacSecret: string;
}

const GatewayTokenMutationSchema = z.object({
  user_id: z.string().uuid('user_id must be a valid UUID'),
  amount_bigint: z
    .union([
      z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      z.string().regex(/^[1-9]\d*$/, 'amount_bigint must be a positive integer string'),
    ])
    .refine((value) => {
      const parsed = typeof value === 'number' ? value : Number(value);
      return Number.isSafeInteger(parsed) && parsed > 0;
    }, 'amount_bigint must fit within a positive safe integer'),
  operation_type: z.string().trim().min(1).max(120),
  idempotency_key: z.string().trim().min(1).max(255),
  app_id: z.string().trim().min(1).max(120),
  metadata: z.record(z.string(), z.any()).optional(),
});

function safeSecretEqual(left: string, right: string): boolean {
  const leftHash = createHash('sha256').update(left, 'utf8').digest();
  const rightHash = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftHash, rightHash);
}

function normalizeCredential(value: any): GatewayAppCredential | null {
  if (!value || typeof value !== 'object') return null;

  const apiKey = String(value.apiKey || value.api_key || value.key || value.token || '').trim();
  const hmacSecret = String(
    value.hmacSecret || value.hmac_secret || value.signingSecret || value.signing_secret || value.secret || ''
  ).trim();

  if (!apiKey || !hmacSecret || apiKey === hmacSecret) return null;
  return { apiKey, hmacSecret };
}

export function parseGatewayAppCredentials(rawConfig: string | undefined): Map<string, GatewayAppCredential> {
  const credentials = new Map<string, GatewayAppCredential>();
  const raw = rawConfig?.trim();
  if (!raw) return credentials;

  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw) as Record<string, any>;
    for (const [appId, value] of Object.entries(parsed)) {
      const credential = normalizeCredential(value);
      if (appId.trim() && credential) {
        credentials.set(appId.trim(), credential);
      }
    }
    return credentials;
  }

  for (const entry of raw.split(',')) {
    const cleanEntry = entry.trim();
    if (!cleanEntry) continue;
    const separatorIndex = cleanEntry.indexOf('=');
    if (separatorIndex <= 0) continue;

    const appId = cleanEntry.slice(0, separatorIndex).trim();
    const credentialValue = cleanEntry.slice(separatorIndex + 1).trim();
    const [apiKey, hmacSecret] = credentialValue.split('|').map((part) => part.trim());
    if (appId && apiKey && hmacSecret && apiKey !== hmacSecret) {
      credentials.set(appId, { apiKey, hmacSecret });
    }
  }

  return credentials;
}

let credentialCacheKey: string | undefined;
let credentialCache: Map<string, GatewayAppCredential> | undefined;

function getConfiguredCredentials(): Map<string, GatewayAppCredential> {
  const rawConfig = process.env.GATEWAY_APP_CREDENTIALS || process.env.GATEWAY_APP_KEYS;
  if (!credentialCache || credentialCacheKey !== rawConfig) {
    credentialCache = parseGatewayAppCredentials(rawConfig);
    credentialCacheKey = rawConfig;
  }
  return credentialCache;
}

function getRawBody(req: Request): string | Buffer {
  const rawBody = (req as any).rawBody;
  if (typeof rawBody === 'string' || Buffer.isBuffer(rawBody)) return rawBody;
  return JSON.stringify(req.body ?? {});
}

export function verifyGatewayRequestSignature(params: {
  rawBody: string | Buffer;
  timestamp: string;
  signature: string;
  secret: string;
  direction: GatewayTokenMutationDirection;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): boolean {
  const timestampSeconds = Number(params.timestamp);
  if (!Number.isInteger(timestampSeconds)) return false;

  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - timestampSeconds) > tolerance) return false;

  let cleanSignature = params.signature.trim();
  if (cleanSignature.toLowerCase().startsWith('sha256=')) {
    cleanSignature = cleanSignature.slice('sha256='.length);
  } else if (cleanSignature.toLowerCase().startsWith('v1,')) {
    cleanSignature = cleanSignature.slice(3);
  }

  if (!/^[0-9a-f]{64}$/i.test(cleanSignature)) return false;

  const expected = createHmac('sha256', params.secret)
    .update(`${params.timestamp}.${params.direction}.`, 'utf8')
    .update(params.rawBody)
    .digest('hex');

  return timingSafeEqual(Buffer.from(cleanSignature, 'hex'), Buffer.from(expected, 'hex'));
}

interface GatewayAuthSuccess {
  ok: true;
  appId: string;
}

interface GatewayAuthFailure {
  ok: false;
  status: number;
  error: string;
}

function authenticateGatewayRequest(
  req: Request,
  rawBody: string | Buffer,
  direction: GatewayTokenMutationDirection
): GatewayAuthSuccess | GatewayAuthFailure {
  let credentials: Map<string, GatewayAppCredential>;
  try {
    credentials = getConfiguredCredentials();
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'Gateway application credential configuration is invalid.',
    };
  }

  if (credentials.size === 0) {
    return {
      ok: false,
      status: 503,
      error: 'Gateway application credentials are not configured.',
    };
  }

  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearerToken) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Missing Bearer application token.',
    };
  }

  let matchedAppId: string | undefined;
  let matchedCredential: GatewayAppCredential | undefined;
  for (const [appId, credential] of credentials.entries()) {
    if (safeSecretEqual(bearerToken, credential.apiKey)) {
      matchedAppId = appId;
      matchedCredential = credential;
      break;
    }
  }

  if (!matchedAppId || !matchedCredential) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Invalid application token.',
    };
  }

  const timestamp = String(
    req.headers['x-sunshade-timestamp'] || req.headers['x-timestamp'] || ''
  ).trim();
  const signature = String(
    req.headers['x-sunshade-signature'] || req.headers['x-signature'] || ''
  ).trim();

  if (!timestamp || !signature) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Missing request timestamp or HMAC signature.',
    };
  }

  const isValidSignature = verifyGatewayRequestSignature({
    rawBody,
    timestamp,
    signature,
    secret: matchedCredential.hmacSecret,
    direction,
  });

  if (!isValidSignature) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Invalid or stale request HMAC signature.',
    };
  }

  return { ok: true, appId: matchedAppId };
}

function amountToSafeInteger(amount: number | string): number {
  const parsed = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('amount_bigint must fit within a positive safe integer.');
  }
  return parsed;
}

function isInsufficientFundsError(err: any): boolean {
  const message = String(err?.message || '');
  return message.includes('ERR_INSUFFICIENT_FUNDS');
}

function isIdempotencyConflictError(err: any): boolean {
  const message = String(err?.message || '');
  return message.includes('ERR_IDEMPOTENCY_KEY_CONFLICT');
}

function isReservedMetadataError(err: any): boolean {
  const message = String(err?.message || '');
  return message.includes('Metadata contains a reserved ledger key');
}

function isReservedOperationTypeError(err: any): boolean {
  const message = String(err?.message || '');
  return message.includes('ERR_RESERVED_OPERATION_TYPE');
}

function isBalanceOverflowError(err: any): boolean {
  const message = String(err?.message || '');
  return message.includes('ERR_BALANCE_OVERFLOW');
}

function isRebateMintAccountingError(err: any): boolean {
  const message = String(err?.message || '');
  return message.includes('ERR_REBATE_MINT_REQUIRES_ACCOUNTING');
}

async function handleTokenMutation(
  gateway: LedgerGateway,
  direction: GatewayTokenMutationDirection,
  req: Request,
  res: Response
): Promise<void> {
  const rawBody = getRawBody(req);
  const auth = authenticateGatewayRequest(req, rawBody, direction);
  if (!auth.ok) {
    res.status(auth.status).json({ success: false, error: auth.error });
    return;
  }

  const validation = GatewayTokenMutationSchema.safeParse(req.body);
  if (!validation.success) {
    res.status(400).json({
      success: false,
      error: 'Invalid gateway token mutation payload.',
      details: validation.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return;
  }

  const parsed = validation.data;
  if (parsed.app_id !== auth.appId) {
    res.status(403).json({
      success: false,
      error: 'Forbidden: application token is not authorized for the requested app_id.',
    });
    return;
  }

  const amount = amountToSafeInteger(parsed.amount_bigint);
  const delta = direction === 'debit' ? -amount : amount;
  const metadata = {
    ...(parsed.metadata || {}),
    app_id: parsed.app_id,
    gateway_endpoint: `/api/v1/gateway/tokens/${direction}`,
  };

  try {
    const updatedBalance = await gateway.mutateUserTokens(
      parsed.user_id,
      GATEWAY_TOKEN_CLASS,
      delta,
      parsed.operation_type,
      parsed.idempotency_key,
      metadata
    );

    res.json({
      success: true,
      user_id: parsed.user_id,
      app_id: parsed.app_id,
      token_class: GATEWAY_TOKEN_CLASS,
      direction,
      amount_bigint: amount,
      operation_type: parsed.operation_type,
      idempotency_key: parsed.idempotency_key,
      updated_balance: updatedBalance,
      server_timestamp: new Date().toISOString(),
    } satisfies GatewayTokenMutationResult);
  } catch (err: any) {
    if (isInsufficientFundsError(err)) {
      res.status(409).json({
        success: false,
        error: 'ERR_INSUFFICIENT_FUNDS',
        message: 'Insufficient token balance for requested debit.',
      });
      return;
    }

    if (isIdempotencyConflictError(err) || (err instanceof DatabaseError && err.code === '23505')) {
      res.status(409).json({
        success: false,
        error: 'ERR_IDEMPOTENCY_KEY_CONFLICT',
        message: 'A conflicting ledger mutation already exists for this idempotency key.',
      });
      return;
    }

    if (isReservedMetadataError(err)) {
      res.status(400).json({
        success: false,
        error: 'Invalid metadata: reserved ledger keys are not allowed.',
      });
      return;
    }

    if (isReservedOperationTypeError(err)) {
      res.status(400).json({
        success: false,
        error: 'ERR_RESERVED_OPERATION_TYPE',
        message: 'The requested operation type is reserved for a dedicated ledger path.',
      });
      return;
    }

    if (isBalanceOverflowError(err)) {
      res.status(409).json({
        success: false,
        error: 'ERR_BALANCE_OVERFLOW',
        message: 'The resulting balance exceeds the supported API range.',
      });
      return;
    }

    if (isRebateMintAccountingError(err)) {
      res.status(400).json({
        success: false,
        error: 'ERR_REBATE_MINT_REQUIRES_ACCOUNTING',
        message: 'Work-rebate minting requires dedicated lifetime and prestige accounting.',
      });
      return;
    }

    throw err;
  }
}

export function createGatewayTokensRouter(gateway: LedgerGateway): Router {
  const router = Router();

  for (const direction of ['debit', 'credit'] as const) {
    router.post(`/${direction}`, (req: Request, res: Response, next: NextFunction): void => {
      void handleTokenMutation(gateway, direction, req, res).catch(next);
    });
  }

  return router;
}
