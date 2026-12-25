import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SIGNATURE_TOLERANCE_SECONDS = 60;

export function safeSecretEqual(left: string, right: string): boolean {
  const leftHash = createHash('sha256').update(left, 'utf8').digest();
  const rightHash = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftHash, rightHash);
}

function getRawBodyBuffer(req: Request): Buffer {
  const rawBody = (req as { rawBody?: Buffer | string }).rawBody;
  if (Buffer.isBuffer(rawBody)) {
    return rawBody;
  }
  if (typeof rawBody === 'string') {
    return Buffer.from(rawBody, 'utf8');
  }
  return Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
}

function isBrowserOriginatedRequest(req: Request): boolean {
  return Boolean(
    req.headers.origin ||
      req.headers['sec-fetch-mode'] ||
      req.headers['sec-fetch-site'] ||
      req.headers['sec-fetch-dest']
  );
}

function verifyHmacSignature(params: {
  rawBody: Buffer;
  signatureHeader: string;
  timestampHeader?: string;
  secret: string;
  nowSeconds?: number;
}): boolean {
  let cleanSignature = params.signatureHeader.trim();
  if (cleanSignature.toLowerCase().startsWith('sha256=')) {
    cleanSignature = cleanSignature.slice('sha256='.length);
  }

  if (!/^[0-9a-f]{64}$/i.test(cleanSignature)) {
    return false;
  }

  const hmac = createHmac('sha256', params.secret);
  if (params.timestampHeader !== undefined && params.timestampHeader.trim() !== '') {
    const trimmedTs = params.timestampHeader.trim();
    const tsSeconds = Number(trimmedTs);
    if (!Number.isInteger(tsSeconds)) {
      return false;
    }
    const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - tsSeconds) > SIGNATURE_TOLERANCE_SECONDS) {
      return false;
    }
    hmac.update(`${trimmedTs}.`, 'utf8');
  }

  hmac.update(params.rawBody);
  const expectedHex = hmac.digest('hex');

  return timingSafeEqual(Buffer.from(cleanSignature, 'hex'), Buffer.from(expectedHex, 'hex'));
}

/**
 * Authenticates server-to-server minting service requests via either:
 *   - Authorization: Bearer <MINT_SERVICE_SECRET>
 *   - X-SunShade-Signature-256: [sha256=]<hex-hmac-sha256>
 * Browser-originated requests are unconditionally rejected with 403.
 */
export function mintServiceAuth(req: Request, res: Response, next: NextFunction): void {
  if (isBrowserOriginatedRequest(req)) {
    res.status(403).json({
      success: false,
      error: 'Forbidden: browser-originated requests are not permitted on minting endpoints.',
    });
    return;
  }

  const secret = process.env.MINT_SERVICE_SECRET?.trim();
  if (!secret) {
    res.status(503).json({
      success: false,
      error: 'Service unavailable: minting authentication is not configured.',
    });
    return;
  }

  const authHeader = req.headers.authorization;
  const bearerMatch = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
  if (bearerMatch) {
    const token = bearerMatch[1].trim();
    if (token && safeSecretEqual(token, secret)) {
      next();
      return;
    }
    res.status(401).json({
      success: false,
      error: 'Unauthorized: invalid service bearer credential.',
    });
    return;
  }

  const signatureHeader = req.headers['x-sunshade-signature-256'];
  if (typeof signatureHeader === 'string' && signatureHeader.trim().length > 0) {
    const timestampHeader = req.headers['x-sunshade-timestamp'];
    const isValid = verifyHmacSignature({
      rawBody: getRawBodyBuffer(req),
      signatureHeader,
      timestampHeader: typeof timestampHeader === 'string' ? timestampHeader : undefined,
      secret,
    });
    if (isValid) {
      next();
      return;
    }
    res.status(401).json({
      success: false,
      error: 'Unauthorized: invalid or stale request signature.',
    });
    return;
  }

  res.status(401).json({
    success: false,
    error: 'Unauthorized: missing service bearer token or HMAC signature.',
  });
}

/**
 * Administrative gate for sensitive minting operations (e.g. reconciliation).
 */
export function requireMintAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const adminKeyHeader = req.headers['x-admin-key'];
  const providedKey = typeof adminKeyHeader === 'string' ? adminKeyHeader.trim() : '';
  const configuredKey = process.env.ADMIN_OVERRIDE_KEY?.trim();

  if (configuredKey) {
    if (providedKey && safeSecretEqual(providedKey, configuredKey)) {
      next();
      return;
    }
    res.status(403).json({
      success: false,
      error: 'Forbidden: valid administrative authorization is required.',
    });
    return;
  }

  if (process.env.NODE_ENV !== 'production' && providedKey && safeSecretEqual(providedKey, 'sunshade-test-admin-key')) {
    next();
    return;
  }

  res.status(403).json({
    success: false,
    error: 'Forbidden: valid administrative authorization is required.',
  });
}

/**
 * Validates the internal health diagnostics token (x-health-token).
 */
export function hasValidInternalHealthToken(req: Request): boolean {
  const configuredToken = process.env.INTERNAL_HEALTH_TOKEN?.trim();
  if (!configuredToken) {
    return false;
  }
  const headerToken = req.headers['x-health-token'];
  if (typeof headerToken !== 'string' || !headerToken.trim()) {
    return false;
  }
  return safeSecretEqual(headerToken.trim(), configuredToken);
}
