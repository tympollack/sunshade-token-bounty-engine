import { Router, Request, Response, NextFunction } from 'express';
import { buildEngineHealthPayload, healthHttpStatus } from '../../lib/health/engineHealth';
import { hasValidInternalHealthToken } from '../../lib/minting/serviceAuth';

export function createHealthRouter(): Router {
  const router = Router();

  router.get('/health', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const payload = await buildEngineHealthPayload({
        isAuthorized: hasValidInternalHealthToken(req),
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      });
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.status(healthHttpStatus(payload)).json(payload);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
