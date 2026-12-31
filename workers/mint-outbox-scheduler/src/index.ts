/**
 * Dumb scheduler for the tracker mint-outbox drain.
 *
 * All drain logic (re-verification, batching, retries, warm-up) lives in the
 * tracker's /api/cron/mint-outbox-retry route; this worker only provides the
 * Cloudflare cron trigger and forwards authentication. Failures throw so they
 * surface in Cloudflare's cron-trigger observability instead of going silent.
 */

export interface Env {
  TRACKER_BASE_URL: string;
  TRACKER_CRON_SECRET: string;
}

export async function runDrain(
  env: Env,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; body: string }> {
  let baseUrl = env.TRACKER_BASE_URL ?? '';
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  if (!baseUrl) {
    throw new Error('TRACKER_BASE_URL is not configured');
  }
  if (!env.TRACKER_CRON_SECRET) {
    throw new Error('TRACKER_CRON_SECRET is not configured');
  }

  const response = await fetchImpl(`${baseUrl}/api/cron/mint-outbox-retry`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.TRACKER_CRON_SECRET}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  const body = await response.text();
  return { ok: response.ok, status: response.status, body };
}

export default {
  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const result = await runDrain(env);
        console.log(
          `mint-outbox drain: status=${result.status} body=${result.body.slice(0, 500)}`
        );
        if (!result.ok) {
          throw new Error(
            `mint-outbox drain failed with HTTP ${result.status}: ${result.body.slice(0, 200)}`
          );
        }
      })()
    );
  },
};
