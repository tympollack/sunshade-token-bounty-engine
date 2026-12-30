import { describe, expect, it } from 'vitest';
import {
  assertProductionRuntimeConfig,
  missingProductionEnvVars,
  PRODUCTION_GATEWAY_CREDENTIAL_REQUIREMENT,
  PRODUCTION_REQUIRED_ENV_VARS,
} from '../src/config/runtime';

function productionEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    ENGINE_API_KEY: 'engine-key',
    MINT_SERVICE_SECRET: 'mint-secret',
    ADMIN_OVERRIDE_KEY: 'admin-key',
    GATEWAY_APP_CREDENTIALS: '{"makerverse":{"apiKey":"app-key","hmacSecret":"hmac-secret"}}',
    ...overrides,
  };
}

describe('production runtime configuration', () => {
  it('does not require production secrets outside production', () => {
    expect(missingProductionEnvVars({ NODE_ENV: 'development' })).toEqual([]);
    expect(() => assertProductionRuntimeConfig({ NODE_ENV: 'test' })).not.toThrow();
  });

  it('fails closed when production secrets are missing', () => {
    const missing = missingProductionEnvVars({ NODE_ENV: 'production' });
    expect(missing).toEqual([
      ...PRODUCTION_REQUIRED_ENV_VARS,
      PRODUCTION_GATEWAY_CREDENTIAL_REQUIREMENT,
    ]);
    expect(() => assertProductionRuntimeConfig({ NODE_ENV: 'production' })).toThrow(
      'Missing required production environment variables'
    );
  });

  it('accepts a complete production configuration', () => {
    expect(missingProductionEnvVars(productionEnv())).toEqual([]);
    expect(() => assertProductionRuntimeConfig(productionEnv())).not.toThrow();
  });

  it('accepts the legacy GATEWAY_APP_KEYS alias when the canonical variable is absent', () => {
    const env = productionEnv({
      GATEWAY_APP_CREDENTIALS: undefined,
      GATEWAY_APP_KEYS: 'makerverse=app-key|hmac-secret',
    });
    expect(missingProductionEnvVars(env)).toEqual([]);
    expect(() => assertProductionRuntimeConfig(env)).not.toThrow();
  });

  it('rejects malformed or empty gateway credential configuration in production', () => {
    expect(() =>
      assertProductionRuntimeConfig(productionEnv({ GATEWAY_APP_CREDENTIALS: '{' }))
    ).toThrow('Gateway application credential configuration is invalid');
    expect(() =>
      assertProductionRuntimeConfig(productionEnv({ GATEWAY_APP_CREDENTIALS: '{}' }))
    ).toThrow('must define at least one application credential');
  });

  it('preserves canonical gateway credential precedence over the legacy alias', () => {
    const env = productionEnv({
      GATEWAY_APP_CREDENTIALS: '{}',
      GATEWAY_APP_KEYS: 'makerverse=app-key|hmac-secret',
    });
    expect(() => assertProductionRuntimeConfig(env)).toThrow(
      'must define at least one application credential'
    );
  });

  it('rejects malformed or insecure Supabase URLs in production', () => {
    expect(() => assertProductionRuntimeConfig(productionEnv({ SUPABASE_URL: 'not-a-url' }))).toThrow(
      'SUPABASE_URL must be a valid URL'
    );
    expect(() =>
      assertProductionRuntimeConfig(productionEnv({ SUPABASE_URL: 'http://example.supabase.co' }))
    ).toThrow('SUPABASE_URL must use https');
  });
});
