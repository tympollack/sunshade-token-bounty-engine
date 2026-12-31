import { describe, expect, it, vi } from 'vitest';
import { runDrain } from './index';

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('runDrain', () => {
  const env = {
    TRACKER_BASE_URL: 'https://track-stag.sunshade.icu/',
    TRACKER_CRON_SECRET: 'test-cron-secret',
  };

  it('POSTs the drain endpoint with bearer authentication', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { success: true, processed: 3 }));
    const result = await runDrain(env, fetchImpl as never);

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://track-stag.sunshade.icu/api/cron/mint-outbox-retry');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer test-cron-secret'
    );
  });

  it('reports non-2xx responses as not ok', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse(401, { error: 'Unauthorized' }));
    const result = await runDrain(env, fetchImpl as never);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
  });

  it('throws when configuration is missing instead of silently skipping', async () => {
    const fetchImpl = vi.fn();
    await expect(
      runDrain({ TRACKER_BASE_URL: '', TRACKER_CRON_SECRET: 'x' }, fetchImpl as never)
    ).rejects.toThrow('TRACKER_BASE_URL');
    await expect(
      runDrain(
        { TRACKER_BASE_URL: 'https://track-stag.sunshade.icu', TRACKER_CRON_SECRET: '' },
        fetchImpl as never
      )
    ).rejects.toThrow('TRACKER_CRON_SECRET');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
