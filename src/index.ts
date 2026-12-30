import dotenv from 'dotenv';
import { createApp } from './api/app';
import { assertProductionRuntimeConfig } from './config/runtime';

dotenv.config();

// Export All Core Types
export * from './types';

// Export Constants
export * from './core/constants';

// Export Pure Domain Engines
export * from './core/pricingEngine';
export * from './core/capacityGovernor';
export * from './core/proofValidator';
export * from './core/exchangeService';

// Export Database & Gateway
export * from './db/supabaseClient';
export * from './db/ledgerGateway';

// Export Runtime Config & API App Factory & Client SDK
export * from './config/runtime';
export * from './api/app';
export * from './client/bountyEngineClient';

// Export Isolated Minting Service Module
export * from './lib/minting/schemas';
export * from './lib/minting/mintService';
export * from './lib/minting/serviceAuth';
export * from './lib/minting/router';
export {
  SYSTEM_ECOSYSTEM_POOL_WALLET,
  SYSTEM_ECOSYSTEM_POOL_UUID,
  DEFAULT_HOURLY_RATE_SHT,
  DEFAULT_USD_HOURLY_BASELINE,
  TRIAGE_UPKEEP_HOURS,
  PROOF_BACKED_CYCLE_HOURS,
  MIN_PROCESS_EFFICIENCY_FACTOR,
  MAX_PROCESS_EFFICIENCY_FACTOR,
  NEGLECT_RAMP_WINDOW_DAYS,
  DEFAULT_PATRONAGE_BASE_SLICE,
  DEFAULT_PATRONAGE_ALPHA,
  DEFAULT_MINT_POLICY,
  hasVerifiableProofRef,
  resolveNeglectMultiplier,
  calculateAttributedPatronage,
  computeUpkeepYield,
  type ResolveNeglectMultiplierInput,
  type ResolveNeglectMultiplierResult,
  type ComputeUpkeepYieldInput,
  type ComputeUpkeepYieldResult,
} from './lib/minting/calculations';

// Server bootstrap when run directly
if (require.main === module) {
  const port = process.env.PORT || 4000;
  assertProductionRuntimeConfig();
  const app = createApp();

  app.listen(port, () => {
    console.log(`[SunShade Token Bounty Engine] Server listening on port ${port}`);
  });
}
