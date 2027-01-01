import { buildHealthPayload } from '@digitalcanopy/health';
import type { HealthCheckResponse } from '@digitalcanopy/health';

export interface EngineHealthInvocation {
  isAuthorized: boolean;
  host?: string;
  /**
   * Additional diagnostics folded into the payload only when the request
   * carries a valid internal health token.
   */
  getAuthorizedExtraFields?: () => Promise<Record<string, unknown>>;
}

/**
 * Canonical @digitalcanopy/health payload for the bounty engine. The engine
 * is fully database-dependent (even the mint outbox lives in Supabase), so
 * the database check is critical: when it goes down the payload reports
 * unhealthy rather than degraded.
 */
export async function buildEngineHealthPayload(
  invocation: EngineHealthInvocation
): Promise<HealthCheckResponse> {
  return buildHealthPayload(
    {
      appId: 'sunshade-token-bounty-engine',
      displayName: 'SunShade Token Bounty Engine',
      criticalChecks: ['database'],
      getExtraFields: async (ctx) => {
        if (!ctx.isAuthorized || !invocation.getAuthorizedExtraFields) {
          return undefined;
        }
        return invocation.getAuthorizedExtraFields();
      },
    },
    {
      isAuthorized: invocation.isAuthorized,
      host: invocation.host,
    }
  );
}

export function healthHttpStatus(payload: HealthCheckResponse): number {
  return payload.status === 'unhealthy' ? 503 : 200;
}
