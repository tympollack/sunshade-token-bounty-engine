import express, { Express } from 'express';
import cors from 'cors';
import { apiKeyAuth } from './middleware/auth';
import { errorHandler } from './middleware/errorHandler';
import { LedgerGateway } from '../db/ledgerGateway';
import {
  createMintRouter,
  type ClaimantIdentityResolverFn,
  type GitProofValidatorFn,
} from './routes/mint';
import { createBountiesRouter } from './routes/bounties';
import { createExchangeRouter } from './routes/exchange';
import { createWalletsRouter } from './routes/wallets';
import { createEscrowRouter, type TreasurySupplyLoader } from './routes/escrow';
import type { ApproverKeyVerifier } from '../lib/audit/treasurySolvency';
import { createHealthRouter } from './routes/health';
import { createGatewayTokensRouter } from './routes/gateway/tokens';
import { MintService } from '../lib/minting/mintService';
import { createMintingServiceRouter } from '../lib/minting/router';

export interface CreateAppOptions {
  gateway?: LedgerGateway;
  mintService?: MintService;
  skipAuth?: boolean;
  gitProofValidator?: GitProofValidatorFn;
  claimantIdentityResolver?: ClaimantIdentityResolverFn;
  treasurySupplyLoader?: TreasurySupplyLoader;
  approverKeyVerifier?: ApproverKeyVerifier;
}

export function createApp(options?: CreateAppOptions): Express {
  const app = express();
  const gateway = options?.gateway || new LedgerGateway();
  const mintService = options?.mintService || new MintService();

  app.use(cors());
  const rejectCompressedBody = (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ): void => {
    const contentEncoding = String(req.headers['content-encoding'] || 'identity').toLowerCase();
    if (contentEncoding !== 'identity') {
      res.status(415).json({
        success: false,
        error: 'Signed mutation requests must send an uncompressed JSON body.',
      });
      return;
    }
    next();
  };
  app.use('/api/v1/gateway/tokens', rejectCompressedBody);
  app.use('/api/v1/mint/attest', rejectCompressedBody);
  app.use('/api/v1/mint/reconcile', rejectCompressedBody);
  app.use('/api/v1/bounties/attest', rejectCompressedBody);
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    })
  );

  // Health route is mounted first (public, no auth)
  app.use('/api/v1', createHealthRouter());
  // Unversioned alias so the natural /api/health URL answers instead of
  // falling through to the API-key guard.
  app.use('/api', createHealthRouter());

  // Cross-app token gateway uses application-specific bearer keys and HMAC validation.
  app.use('/api/v1/gateway/tokens', createGatewayTokensRouter(gateway));

  // Authoritative minting service router (isolated auth & health contract).
  app.use('/api/v1', createMintingServiceRouter(mintService));

  // Authentication guard
  if (!options?.skipAuth) {
    app.use(apiKeyAuth);
  }

  // Mounted API routes
  app.use(
    '/api/v1/mint',
    createMintRouter(gateway, {
      gitProofValidator: options?.gitProofValidator,
      claimantIdentityResolver: options?.claimantIdentityResolver,
    })
  );
  app.use('/api/v1/bounties', createBountiesRouter());
  app.use('/api/v1/exchange', createExchangeRouter(gateway));
  app.use('/api/v1/wallets', createWalletsRouter(gateway));
  app.use(
    '/api/v1/escrow',
    createEscrowRouter(gateway, {
      treasurySupplyLoader: options?.treasurySupplyLoader,
      approverKeyVerifier: options?.approverKeyVerifier,
    })
  );

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
