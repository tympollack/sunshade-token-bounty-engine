import express, { Express } from 'express';
import cors from 'cors';
import { apiKeyAuth } from './middleware/auth';
import { errorHandler } from './middleware/errorHandler';
import { LedgerGateway } from '../db/ledgerGateway';
import { createMintRouter } from './routes/mint';
import { createBountiesRouter } from './routes/bounties';
import { createExchangeRouter } from './routes/exchange';
import { createWalletsRouter } from './routes/wallets';
import { createEscrowRouter } from './routes/escrow';
import { createHealthRouter } from './routes/health';
import { createGatewayTokensRouter } from './routes/gateway/tokens';

export interface CreateAppOptions {
  gateway?: LedgerGateway;
  skipAuth?: boolean;
}

export function createApp(options?: CreateAppOptions): Express {
  const app = express();
  const gateway = options?.gateway || new LedgerGateway();

  app.use(cors());
  app.use('/api/v1/gateway/tokens', (req, res, next) => {
    const contentEncoding = String(req.headers['content-encoding'] || 'identity').toLowerCase();
    if (contentEncoding !== 'identity') {
      res.status(415).json({
        success: false,
        error: 'Gateway token mutation requests must send an uncompressed JSON body.',
      });
      return;
    }
    next();
  });
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    })
  );

  // Health route is mounted first (public, no auth)
  app.use('/api/v1', createHealthRouter());

  // Cross-app token gateway uses application-specific bearer keys and HMAC validation.
  app.use('/api/v1/gateway/tokens', createGatewayTokensRouter(gateway));

  // Authentication guard
  if (!options?.skipAuth) {
    app.use(apiKeyAuth);
  }

  // Mounted API routes
  app.use('/api/v1/mint', createMintRouter(gateway));
  app.use('/api/v1/bounties', createBountiesRouter());
  app.use('/api/v1/exchange', createExchangeRouter(gateway));
  app.use('/api/v1/wallets', createWalletsRouter(gateway));
  app.use('/api/v1/escrow', createEscrowRouter(gateway));

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
