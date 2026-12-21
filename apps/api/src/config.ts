import dotenv from 'dotenv';
import path from 'path';

dotenv.config();
// Also load the monorepo-root environment file when running the API workspace locally.
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const env = process.env.NODE_ENV || 'development';
const DEV_JWT_FALLBACK = 'teamb-super-secure-dev-jwt-secret-key-must-be-long';
const DEV_COOKIE_FALLBACK = 'teamb-cookie-secret-key';
const DEV_N8N_FALLBACK = 'teamb-n8n-shared-secret-demo';

if (env === 'production') {
  const jwt = process.env.JWT_SECRET || '';
  const cookie = process.env.COOKIE_SECRET || '';
  const dbUrl = process.env.DATABASE_URL || '';
  const n8n = process.env.N8N_WEBHOOK_SECRET || process.env.N8N_SHARED_WEBHOOK_SECRET || '';

  const errors: string[] = [];
  if (!jwt || jwt.length < 32 || jwt === DEV_JWT_FALLBACK || jwt.includes('replace-with')) {
    errors.push('JWT_SECRET must be set to a strong secret (>= 32 chars) in production');
  }
  if (!cookie || cookie.length < 16 || cookie === DEV_COOKIE_FALLBACK || cookie.includes('replace-with')) {
    errors.push('COOKIE_SECRET must be set to a strong secret in production');
  }
  if (n8n && (n8n === DEV_N8N_FALLBACK || n8n.includes('replace-with'))) {
    errors.push('N8N_SHARED_WEBHOOK_SECRET must not use the demo placeholder in production');
  }

  if (errors.length > 0) {
    throw new Error(`[PRODUCTION CONFIG ERROR] Refusing to start with unsafe configuration: ${errors.join('; ')}`);
  }
}

const vercelOrigins = [
  process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
  process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : '',
  process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '',
].filter(Boolean);

export const config = {
  env,
  host: process.env.HOST || '0.0.0.0',
  port: parseInt(process.env.PORT || '4000', 10),
  jwtSecret: process.env.JWT_SECRET || DEV_JWT_FALLBACK,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  cookieSecret: process.env.COOKIE_SECRET || DEV_COOKIE_FALLBACK,
  databaseUrl:
    process.env.DATABASE_URL ||
    (env === 'production' ? '' : 'postgresql://postgres:postgres@localhost:5432/teamb_db?schema=public'),
  appTimezone: process.env.APP_TIMEZONE || 'Asia/Kolkata',
  n8nSharedWebhookSecret: process.env.N8N_WEBHOOK_SECRET || process.env.N8N_SHARED_WEBHOOK_SECRET || DEV_N8N_FALLBACK,
  llmProvider: process.env.LLM_PROVIDER || 'mock',
  frontendUrl: process.env.FRONTEND_URL || process.env.APP_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : 'http://localhost:5173'),
  corsOrigins: Array.from(
    new Set([
      ...(process.env.CORS_ORIGINS || process.env.CORS_ORIGIN || process.env.FRONTEND_URL || process.env.APP_URL || 'http://localhost:5173')
        .split(',')
        .map((origin) => origin.trim().replace(/\/+$/, ''))
        .filter(Boolean),
      ...vercelOrigins,
    ])
  ),
  emailProvider: process.env.EMAIL_PROVIDER || 'demo',
};
