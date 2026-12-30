export interface GatewayAppCredential {
  apiKey: string;
  hmacSecret: string;
}

export function getGatewayAppCredentialsRaw(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.GATEWAY_APP_CREDENTIALS || env.GATEWAY_APP_KEYS;
}

function normalizeCredential(value: unknown): GatewayAppCredential | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;

  const apiKey = String(record.apiKey || record.api_key || record.key || record.token || '').trim();
  const hmacSecret = String(
    record.hmacSecret ||
      record.hmac_secret ||
      record.signingSecret ||
      record.signing_secret ||
      record.secret ||
      ''
  ).trim();

  if (!apiKey || !hmacSecret || apiKey === hmacSecret) return null;
  return { apiKey, hmacSecret };
}

export function parseGatewayAppCredentials(rawConfig: string | undefined): Map<string, GatewayAppCredential> {
  const credentials = new Map<string, GatewayAppCredential>();
  const raw = rawConfig?.trim();
  if (!raw) return credentials;

  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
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
