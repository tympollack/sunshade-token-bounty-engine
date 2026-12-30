import { createHmac } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/api/app';
import { DatabaseError, LedgerGateway } from '../src/db/ledgerGateway';
import { parseGatewayAppCredentials } from '../src/api/routes/gateway/tokens';

const APP_ID = 'makerverse';
const APP_KEY = 'tk_live_app_makerverse_test_key';
const HMAC_SECRET = 'gateway-test-hmac-secret';
const COZY_KEY = 'tk_live_app_cozy_test_key';
const COZY_HMAC_SECRET = 'cozy-test-hmac-secret';
const USER_ID = '11111111-1111-4111-8111-111111111111';

function signPayload(rawBody: string | Buffer, direction: 'debit' | 'credit', timestamp?: string) {
  const ts = timestamp || String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', HMAC_SECRET)
    .update(`${ts}.${direction}.`, 'utf8')
    .update(rawBody)
    .digest('hex');
  return { timestamp: ts, signature: `sha256=${signature}` };
}

describe('Cross-App Token Gateway Routes', () => {
  const originalCredentials = process.env.GATEWAY_APP_CREDENTIALS;
  const originalKeys = process.env.GATEWAY_APP_KEYS;

  let mutateUserTokens: ReturnType<typeof vi.fn>;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    process.env.GATEWAY_APP_CREDENTIALS = JSON.stringify({
      [APP_ID]: {
        apiKey: APP_KEY,
        hmacSecret: HMAC_SECRET,
      },
      cozy: {
        apiKey: COZY_KEY,
        hmacSecret: COZY_HMAC_SECRET,
      },
      ignored_shared_secret_app: {
        apiKey: 'same-token-and-secret',
        hmacSecret: 'same-token-and-secret',
      },
      ignored_token_only_app: 'tk_live_app_token_only',
    });
    delete process.env.GATEWAY_APP_KEYS;

    mutateUserTokens = vi.fn().mockResolvedValue(45000);
    app = createApp({
      gateway: { mutateUserTokens } as unknown as LedgerGateway,
    });
  });

  afterEach(() => {
    if (originalCredentials === undefined) delete process.env.GATEWAY_APP_CREDENTIALS;
    else process.env.GATEWAY_APP_CREDENTIALS = originalCredentials;
    if (originalKeys === undefined) delete process.env.GATEWAY_APP_KEYS;
    else process.env.GATEWAY_APP_KEYS = originalKeys;
  });

  function payload(overrides: Record<string, any> = {}) {
    return JSON.stringify({
      user_id: USER_ID,
      amount_bigint: 5000,
      operation_type: 'game_event_debit',
      idempotency_key: 'game-event-001',
      app_id: APP_ID,
      ...overrides,
    });
  }

  function signedHeaders(rawBody: string | Buffer, direction: 'debit' | 'credit' = 'debit', timestamp?: string) {
    const signed = signPayload(rawBody, direction, timestamp);
    return {
      Authorization: `Bearer ${APP_KEY}`,
      'x-sunshade-timestamp': signed.timestamp,
      'x-sunshade-signature': signed.signature,
    };
  }

  it('debits utility tokens through mutate_user_tokens with a negative delta', async () => {
    const rawBody = payload();
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      user_id: USER_ID,
      app_id: APP_ID,
      token_class: 'utility_token',
      direction: 'debit',
      amount_bigint: 5000,
      operation_type: 'game_event_debit',
      idempotency_key: 'game-event-001',
      updated_balance: 45000,
    });
    expect(res.body.server_timestamp).toBeTruthy();
    expect(mutateUserTokens).toHaveBeenCalledWith(
      USER_ID,
      'utility_token',
      -5000,
      'game_event_debit',
      'game-event-001',
      expect.objectContaining({
        app_id: APP_ID,
        gateway_endpoint: '/api/v1/gateway/tokens/debit',
      })
    );
  });

  it('preserves legacy hexadecimal UUID-shaped user IDs after the zod 4 upgrade', async () => {
    const legacyUserId = '00000000-0000-0000-0000-000000000001';
    const rawBody = payload({ user_id: legacyUserId, idempotency_key: 'legacy-guid-001' });
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body.user_id).toBe(legacyUserId);
    expect(mutateUserTokens).toHaveBeenCalledWith(
      legacyUserId,
      'utility_token',
      -5000,
      'game_event_debit',
      'legacy-guid-001',
      expect.any(Object)
    );
  });

  it('credits utility tokens through mutate_user_tokens with a positive delta', async () => {
    const rawBody = payload({ operation_type: 'game_reward_credit', idempotency_key: 'game-reward-001' });
    const res = await request(app)
      .post('/api/v1/gateway/tokens/credit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody, 'credit'))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body.direction).toBe('credit');
    expect(mutateUserTokens).toHaveBeenCalledWith(
      USER_ID,
      'utility_token',
      5000,
      'game_reward_credit',
      'game-reward-001',
      expect.any(Object)
    );
  });

  it('rejects missing, invalid, stale, and incorrectly signed callers with 401', async () => {
    const rawBody = payload();

    const missingAuth = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(missingAuth.status).toBe(401);

    const badTokenHeaders = { ...signedHeaders(rawBody), Authorization: 'Bearer tk_live_app_wrong' };
    const badToken = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(badTokenHeaders)
      .send(rawBody);
    expect(badToken.status).toBe(401);

    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 61);
    const stale = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody, 'debit', staleTimestamp))
      .send(rawBody);
    expect(stale.status).toBe(401);

    const badSignatureHeaders = { ...signedHeaders(rawBody), 'x-sunshade-signature': `sha256=${'0'.repeat(64)}` };
    const badSignature = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(badSignatureHeaders)
      .send(rawBody);
    expect(badSignature.status).toBe(401);
    expect(mutateUserTokens).not.toHaveBeenCalled();
  });

  it('binds HMAC signatures to the requested mutation direction', async () => {
    const rawBody = payload({ idempotency_key: 'direction-replay-001' });
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody, 'credit'))
      .send(rawBody);

    expect(res.status).toBe(401);
    expect(mutateUserTokens).not.toHaveBeenCalled();
  });

  it('verifies signatures over the original UTF-16 request bytes', async () => {
    const rawBody = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(payload({ idempotency_key: 'utf16-event-001' }), 'utf16le'),
    ]);
    const server = app.listen(0);

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/gateway/tokens/debit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-16',
          ...signedHeaders(rawBody),
        },
        body: rawBody as unknown as BodyInit,
      });

      expect(res.status).toBe(200);
      expect(mutateUserTokens).toHaveBeenCalledWith(
        USER_ID,
        'utility_token',
        -5000,
        'game_event_debit',
        'utf16-event-001',
        expect.any(Object)
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('rejects compressed bodies instead of signing a different byte representation', async () => {
    const compressedBody = gzipSync(Buffer.from(payload({ idempotency_key: 'gzip-event-001' }), 'utf8'));
    const server = app.listen(0);

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/gateway/tokens/debit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          ...signedHeaders(compressedBody),
        },
        body: compressedBody as unknown as BodyInit,
      });

      expect(res.status).toBe(415);
      expect(mutateUserTokens).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('ignores credentials that do not configure a distinct signing secret', () => {
    const credentials = parseGatewayAppCredentials(process.env.GATEWAY_APP_CREDENTIALS);

    expect(credentials.get(APP_ID)?.hmacSecret).toBe(HMAC_SECRET);
    expect(credentials.has('ignored_shared_secret_app')).toBe(false);
    expect(credentials.has('ignored_token_only_app')).toBe(false);
  });

  it('rejects malformed payloads with 400 after authentication', async () => {
    const rawBody = payload({ amount_bigint: -5000 });
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid gateway token mutation payload.');
    expect(mutateUserTokens).not.toHaveBeenCalled();
  });

  it('rejects app_id spoofing even when the bearer token is valid for another app', async () => {
    const rawBody = payload({ app_id: APP_ID });
    const signed = signPayload(rawBody, 'debit', undefined);
    const cozySignature = createHmac('sha256', COZY_HMAC_SECRET)
      .update(`${signed.timestamp}.debit.`, 'utf8')
      .update(rawBody)
      .digest('hex');

    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set({
        Authorization: `Bearer ${COZY_KEY}`,
        'x-sunshade-timestamp': signed.timestamp,
        'x-sunshade-signature': `sha256=${cozySignature}`,
      })
      .send(rawBody);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain('not authorized for the requested app_id');
    expect(mutateUserTokens).not.toHaveBeenCalled();
  });

  it('maps ERR_INSUFFICIENT_FUNDS to a deterministic 409 response', async () => {
    mutateUserTokens.mockRejectedValue(
      new DatabaseError('Failed to mutate utility_token balance: ERR_INSUFFICIENT_FUNDS', {})
    );
    const rawBody = payload();
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('ERR_INSUFFICIENT_FUNDS');
  });

  it('maps mismatched idempotency-key reuse to a 409 conflict', async () => {
    mutateUserTokens.mockRejectedValue(
      new DatabaseError('Failed to mutate utility_token balance: ERR_IDEMPOTENCY_KEY_CONFLICT', {})
    );
    const rawBody = payload({ idempotency_key: 'conflicting-key-001' });
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('ERR_IDEMPOTENCY_KEY_CONFLICT');
  });

  it('maps reserved ledger metadata keys to a deterministic 400 response', async () => {
    mutateUserTokens.mockRejectedValue(
      new DatabaseError('Failed to mutate utility_token balance: Metadata contains a reserved ledger key.', {})
    );
    const rawBody = payload({ metadata: { work_item_id: 'task-spoof-001' } });
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('reserved ledger keys');
  });

  it('forwards repeated idempotency keys to the atomic RPC without client-side replay handling', async () => {
    mutateUserTokens.mockResolvedValue(40000);
    const rawBody = payload({ idempotency_key: 'duplicate-key-001' });

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await request(app)
        .post('/api/v1/gateway/tokens/debit')
        .set('Content-Type', 'application/json')
        .set(signedHeaders(rawBody))
        .send(rawBody);
      expect(res.status).toBe(200);
      expect(res.body.updated_balance).toBe(40000);
      expect(res.body.idempotency_key).toBe('duplicate-key-001');
    }

    expect(mutateUserTokens).toHaveBeenCalledTimes(2);
    expect(mutateUserTokens).toHaveBeenNthCalledWith(
      2,
      USER_ID,
      'utility_token',
      -5000,
      'game_event_debit',
      'duplicate-key-001',
      expect.any(Object)
    );
  });

  it('fails closed with 503 when gateway credentials are not configured', async () => {
    delete process.env.GATEWAY_APP_CREDENTIALS;
    const rawBody = payload();
    const res = await request(app)
      .post('/api/v1/gateway/tokens/debit')
      .set('Content-Type', 'application/json')
      .set(signedHeaders(rawBody))
      .send(rawBody);

    expect(res.status).toBe(503);
    expect(res.body.error).toContain('credentials are not configured');
  });
});
