import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { logger } from '../logger.js';

export function errorHandler(
  err: any,
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (res.headersSent) {
    return next(err);
  }

  if (err instanceof ZodError) {
    logger.warn({ path: req.path, issues: err.issues }, 'Validation failure');
    return res.status(400).json({
      success: false,
      error: 'Validation failed',
      details: err.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  }

  // Known Prisma client errors
  if (err?.code === 'P2002') {
    return res.status(409).json({
      success: false,
      error: 'A record with the same unique identifier already exists.',
    });
  }
  if (err?.code === 'P2025') {
    return res.status(404).json({
      success: false,
      error: 'Requested record was not found.',
    });
  }
  if (err?.code === 'P2003') {
    return res.status(400).json({
      success: false,
      error: 'Invalid foreign-key reference in request.',
    });
  }

  const statusCode = err.statusCode || err.status || 500;
  const isProd = process.env.NODE_ENV === 'production';
  const message =
    isProd && statusCode >= 500
      ? 'Internal server error'
      : err.message || 'Internal Server Error';

  logger.error(
    {
      requestId: (req as any).requestId,
      path: req.path,
      method: req.method,
      statusCode,
      err: err.message,
    },
    'Request error'
  );

  return res.status(statusCode).json({
    success: false,
    error: message,
    ...(req && (req as any).requestId ? { requestId: (req as any).requestId } : {}),
  });
}
