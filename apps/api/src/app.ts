import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { errorHandler } from './middleware/errorHandler.js';
import { idempotency } from './middleware/idempotency.js';
import authRoutes from './routes/auth.js';
import admissionsRoutes from './routes/admissions.js';
import academicRoutes from './routes/academic.js';
import automationRoutes from './routes/automation.js';
import staffRoutes from './routes/staff.js';
import studentsRoutes from './routes/students.js';
import coursesRoutes from './routes/courses.js';
import batchesRoutes from './routes/batches.js';
import feesRoutes from './routes/fees.js';
import examsRoutes from './routes/exams.js';
import { checkDbHealth, isDatabaseConfigured } from './prisma.js';
import { config } from './config.js';
import { apiLimiter } from './middleware/rateLimiter.js';

const webDistPath = path.resolve(__dirname, '../../web/dist');

function isAllowedOrigin(origin: string): boolean {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/+$/, '');

  // 1. Explicitly configured origins from env (CORS_ORIGINS, FRONTEND_URL, APP_URL)
  if (config.corsOrigins.some((allowed) => allowed === normalized)) {
    return true;
  }

  // 2. Non-production convenience (local Vite dev, LAN mobile testing, preview branches)
  if (config.env !== 'production') {
    if (config.corsOrigins.includes('*')) return true;
    if (normalized.endsWith('.vercel.app') || normalized.endsWith('.onrender.com')) {
      return true;
    }
    try {
      const url = new URL(normalized);
      const hostname = url.hostname;
      if (hostname === 'localhost' || hostname === '127.0.0.1') return true;
      const octets = hostname.split('.').map(Number);
      if (
        octets.length === 4 &&
        octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
        (octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31))
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

export function createApp(): Express {
  const app = express();

  // Trust reverse proxy (Render, Cloudflare, Vercel) for accurate client IPs and secure cookies
  app.set('trust proxy', 1);

  // Request correlation ID
  app.use((req: Request, res: Response, next) => {
    const reqId = (req.headers['x-request-id'] as string) || randomUUID();
    (req as any).requestId = reqId;
    res.setHeader('X-Request-Id', reqId);
    next();
  });

  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );

  const corsOptions: cors.CorsOptions = {
    origin(origin, callback) {
      if (!origin || isAllowedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Idempotency-Key',
      'X-Request-Id',
      'X-N8N-Secret',
      'Accept',
      'Origin',
    ],
    exposedHeaders: ['Set-Cookie', 'X-Request-Id', 'X-Idempotent-Replay'],
  };

  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));

  app.use('/api', apiLimiter);
  app.use(cookieParser());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.use(idempotency);

  if (fs.existsSync(webDistPath)) {
    app.use(express.static(webDistPath));
  }

  // Honest health & readiness endpoint
  const healthHandler = async (req: Request, res: Response) => {
    const dbHealth = await checkDbHealth();
    const isTestNoDb = config.env === 'test' && process.env.TEST_WITH_REAL_DB !== 'true';
    const isHealthy = dbHealth.connected && dbHealth.migrationsReady;

    const status = isTestNoDb
      ? 'HEALTHY'
      : isHealthy
        ? 'HEALTHY'
        : dbHealth.connected
          ? 'MIGRATION_PENDING'
          : 'DEGRADED';

    const httpCode = isTestNoDb || isHealthy || config.env !== 'production' ? 200 : 503;

    return res.status(httpCode).json({
      status,
      service: 'TEAM B Coaching Institute API',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      process: 'up',
      demoMode: isTestNoDb || !dbHealth.connected,
      database: {
        connected: dbHealth.connected,
        migrationsReady: dbHealth.migrationsReady,
        dialect: dbHealth.dialect,
        ...(dbHealth.error ? { error: dbHealth.error } : {}),
      },
      storage: {
        mode: dbHealth.connected
          ? 'postgresql-prisma'
          : isTestNoDb
            ? 'in-memory-demo'
            : 'degraded-db-unavailable',
        persistent: dbHealth.connected && dbHealth.migrationsReady,
      },
      endpoints: {
        frontend: config.frontendUrl,
        publicEnquiry: '/enquire',
        apiDocs: '/api',
      },
    });
  };

  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  app.get('/', (req: Request, res: Response) => {
    if (req.headers['accept']?.includes('application/json')) {
      return healthHandler(req, res);
    }
    const indexPath = path.join(webDistPath, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
    return healthHandler(req, res);
  });

  app.get('/api', (req: Request, res: Response) => {
    return res.json({
      success: true,
      name: 'TEAM B Coaching Institute API',
      version: '1.0.0',
      documentation: '/docs/API_DOCUMENTATION.md',
      healthCheck: '/api/health',
      routes: {
        auth: ['POST /api/auth/login', 'POST /api/auth/register', 'POST /api/auth/logout', 'GET /api/auth/me'],
        admissions: [
          'POST /api/leads',
          'GET /api/leads',
          'GET /api/leads/:id',
          'PATCH /api/leads/:id',
          'DELETE /api/leads/:id',
          'POST /api/leads/:id/convert',
          'POST /api/leads/:id/score',
          'POST /api/leads/:id/ai-analyze',
          'POST /api/leads/:id/assign',
          'POST /api/leads/:id/stage',
          'POST /api/leads/:id/ai-draft',
          'GET /api/counsellors',
          'PATCH /api/counsellors/:id',
          'GET /api/follow-ups',
          'POST /api/follow-ups/:id/complete',
          'GET /api/admissions/analytics',
        ],
        academic: [
          'GET /api/students',
          'GET /api/students/:id',
          'POST /api/students',
          'PUT /api/students/:id',
          'DELETE /api/students/:id',
          'GET /api/attendance',
          'POST /api/attendance',
          'POST /api/attendance/import',
          'GET /api/attendance/stats',
          'POST /api/imports/attendance',
          'GET /api/imports',
          'GET /api/imports/:id',
          'GET /api/at-risk',
          'POST /api/at-risk/evaluate/:studentId',
          'POST /api/at-risk/:id/resolve',
          'POST /api/at-risk/:id/dismiss',
          'GET /api/tasks',
          'POST /api/tasks',
          'PATCH /api/tasks/:id',
          'GET /api/parents',
          'GET /api/parents/:id',
          'PATCH /api/parents/:id/preferences',
          'GET /api/communications',
          'POST /api/communications',
          'POST /api/communications/:id/approve',
          'GET /api/summaries/weekly',
          'POST /api/summaries/weekly/generate',
          'GET /api/academic/analytics',
        ],
        dashboard: ['GET /api/dashboard', 'GET /api/dashboard/overview'],
        staff: ['GET /api/staff', 'GET /api/staff/stats', 'GET /api/staff/:id', 'POST /api/staff', 'PUT /api/staff/:id', 'DELETE /api/staff/:id'],
        courses: ['GET /api/courses', 'POST /api/courses', 'PUT /api/courses/:id'],
        batches: ['GET /api/batches', 'POST /api/batches', 'POST /api/batches/:id/enroll'],
        fees: ['GET /api/fees/stats', 'GET /api/fees', 'POST /api/fees/assign', 'POST /api/payments', 'GET /api/payments/:id/receipt'],
        examinations: ['GET /api/exams', 'POST /api/exams', 'GET /api/exams/:id', 'POST /api/exams/:id/marks', 'POST /api/exams/:id/publish', 'GET /api/exams/student/:studentId'],
        portals: ['GET /api/portal/student/:studentId?', 'GET /api/portal/parent/:studentId?'],
        automation: ['POST /api/webhooks/n8n/lead', 'POST /api/webhooks/n8n/attendance', 'GET /api/automation/runs', 'POST /api/automation/runs'],
        system: ['GET /api/settings', 'PATCH /api/settings', 'GET /api/audit-logs'],
      },
    });
  });

  // Block business mutations/reads in production if DATABASE_URL is missing (never silently fall back to memory)
  app.use('/api', (req: Request, res: Response, next) => {
    if (req.path === '/health' || req.path === '/' || req.path === '') {
      return next();
    }
    if (config.env === 'production' && !isDatabaseConfigured()) {
      return res.status(503).json({
        success: false,
        error: 'PostgreSQL DATABASE_URL is not configured on the server yet. Attach Vercel Prisma/Neon Postgres and deploy migrations to save live changes.',
      });
    }
    return next();
  });

  // Mount routes in unambiguous order (no duplicate shadowing)
  app.use('/api/auth', authRoutes);
  app.use('/api', authRoutes);
  app.use('/api', admissionsRoutes);
  app.use('/api', coursesRoutes);
  app.use('/api', batchesRoutes);
  app.use('/api', feesRoutes);
  app.use('/api', examsRoutes);
  app.use('/api', studentsRoutes);
  app.use('/api', academicRoutes);
  app.use('/api', staffRoutes);
  app.use('/api', automationRoutes);

  // SPA Fallback
  app.get('*', (req: Request, res: Response, next) => {
    if (req.path.startsWith('/api') || req.headers['accept']?.includes('application/json')) {
      return next();
    }
    const indexPath = path.join(webDistPath, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
    return next();
  });

  app.use(errorHandler);

  return app;
}
