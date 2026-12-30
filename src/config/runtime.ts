export const PRODUCTION_REQUIRED_ENV_VARS = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'ENGINE_API_KEY',
  'MINT_SERVICE_SECRET',
  'ADMIN_OVERRIDE_KEY',
  'GATEWAY_APP_CREDENTIALS',
] as const;

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export function missingProductionEnvVars(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== 'production') {
    return [];
  }
  return PRODUCTION_REQUIRED_ENV_VARS.filter((key) => !hasValue(env[key]));
}

export function assertProductionRuntimeConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') {
    return;
  }

  const missing = missingProductionEnvVars(env);
  if (missing.length > 0) {
    throw new Error(`Missing required production environment variables: ${missing.join(', ')}`);
  }

  let supabaseUrl: URL;
  try {
    supabaseUrl = new URL(env.SUPABASE_URL as string);
  } catch {
    throw new Error('SUPABASE_URL must be a valid URL in production.');
  }

  if (supabaseUrl.protocol !== 'https:') {
    throw new Error('SUPABASE_URL must use https in production.');
  }
}
