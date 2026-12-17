import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { store } from '../store/index.js';
import { getPrisma } from '../prisma.js';
import { logger } from '../logger.js';

export async function idempotency(
  req: Request,
  res: Response,
  next: NextFunction
) {
  // Only apply idempotency to mutating requests
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }

  const idempotencyKey =
    (req.headers['x-idempotency-key'] as string) ||
    (req.body && req.body.idempotencyKey);

  if (!idempotencyKey || typeof idempotencyKey !== 'string') {
    return next();
  }

  const normalizedKey = idempotencyKey.trim();
  if (!normalizedKey) {
    return next();
  }

  const requestHash = crypto
    .createHash('sha256')
    .update(`${req.method}:${req.originalUrl}:${JSON.stringify(req.body || {})}`)
    .digest('hex');

  const prisma = getPrisma();

  if (prisma) {
    try {
      const existing = await prisma.idempotencyRecord.findUnique({
        where: { idempotencyKey: normalizedKey },
      });

      if (existing) {
        if (existing.requestHash !== requestHash) {
          return res.status(409).json({
            success: false,
            error: 'Idempotency key reuse with different request payload is not allowed.',
          });
        }
        logger.info({ idempotencyKey: normalizedKey, endpoint: req.originalUrl }, 'PostgreSQL idempotent replay');
        res.setHeader('X-Idempotent-Replay', 'true');
        return res.status(existing.responseStatus).json(existing.responseBody);
      }
    } catch (err: any) {
      logger.warn({ err: err.message }, 'Idempotency lookup error in PostgreSQL');
    }
  } else {
    const existing = store.getIdempotency(normalizedKey);
    if (existing) {
      if (existing.requestHash && existing.requestHash !== requestHash) {
        return res.status(409).json({
          success: false,
          error: 'Idempotency key reuse with different request payload is not allowed.',
        });
      }
      logger.info({ idempotencyKey: normalizedKey, endpoint: req.originalUrl }, 'Idempotent request replay detected');
      res.setHeader('X-Idempotent-Replay', 'true');
      return res.status(existing.responseStatus).json(existing.responseBody);
    }
  }

  // Intercept response to persist idempotency record
  const originalJson = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode < 500) {
      if (prisma) {
        prisma.idempotencyRecord
          .upsert({
            where: { idempotencyKey: normalizedKey },
            update: {},
            create: {
              idempotencyKey: normalizedKey,
              endpoint: req.originalUrl,
              requestHash,
              responseStatus: res.statusCode,
              responseBody: body ?? {},
            },
          })
          .catch((e: any) => logger.warn({ err: e.message }, 'Failed to persist idempotency record to PostgreSQL'));
      } else {
        try {
          store.setIdempotency({
            idempotencyKey: normalizedKey,
            endpoint: req.originalUrl,
            requestHash,
            responseStatus: res.statusCode,
            responseBody: body,
          });
        } catch (e: any) {
          logger.error({ err: e.message }, 'Failed to persist idempotency record');
        }
      }
    }
    return originalJson(body);
  };

  next();
}
