import { PrismaClient } from '@prisma/client';
import { logger } from './logger.js';

let prismaInstance: PrismaClient | null = null;
let lastDbConnected: boolean | null = null;

/**
 * Returns the singleton PrismaClient for PostgreSQL persistence.
 * In unit tests (`NODE_ENV === 'test'`), returns null unless `TEST_WITH_REAL_DB=true`
 * so isolated unit suites can test deterministic rules without requiring a live Postgres server.
 * Never permanently caches a transient connection failure.
 */
export function isDatabaseConfigured(): boolean {
  const url = process.env.DATABASE_URL || '';
  if (process.env.NODE_ENV === 'production') {
    return url.startsWith('postgres://') || url.startsWith('postgresql://');
  }
  return Boolean(url);
}

export function getPrisma(): PrismaClient | null {
  if (process.env.NODE_ENV === 'test' && process.env.TEST_WITH_REAL_DB !== 'true') {
    return null;
  }

  if (process.env.NODE_ENV === 'production' && !isDatabaseConfigured()) {
    lastDbConnected = false;
    return null;
  }

  if (!prismaInstance) {
    try {
      prismaInstance = new PrismaClient({
        log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
      });
    } catch (err: any) {
      logger.error({ err: err.message }, 'PrismaClient failed to instantiate');
      lastDbConnected = false;
      return null;
    }
  }
  return prismaInstance;
}

export interface DbHealthStatus {
  connected: boolean;
  migrationsReady: boolean;
  dialect: 'postgresql';
  error?: string;
}

export async function checkDbHealth(): Promise<DbHealthStatus> {
  if (process.env.NODE_ENV === 'test' && process.env.TEST_WITH_REAL_DB !== 'true') {
    lastDbConnected = false;
    return { connected: false, migrationsReady: false, dialect: 'postgresql' };
  }

  if (process.env.NODE_ENV === 'production' && !isDatabaseConfigured()) {
    lastDbConnected = false;
    return {
      connected: false,
      migrationsReady: false,
      dialect: 'postgresql',
      error: 'DATABASE_URL is not configured. Connect a PostgreSQL database (Vercel Storage / Neon / Prisma Postgres) to enable persistent saving.',
    };
  }

  const p = getPrisma();
  if (!p) {
    lastDbConnected = false;
    return {
      connected: false,
      migrationsReady: false,
      dialect: 'postgresql',
      error: 'PrismaClient unavailable',
    };
  }

  try {
    const checkPromise = p.$queryRaw`SELECT 1`;
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Database connection probe timed out')), 2500)
    );
    await Promise.race([checkPromise, timeoutPromise]);
    lastDbConnected = true;

    // Verify migrations/tables exist in PostgreSQL
    let migrationsReady = false;
    try {
      const rows = (await p.$queryRaw`
        SELECT COUNT(*)::int AS cnt
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('users', 'leads', 'students', 'staff', 'courses', 'attendance_records')
      `) as Array<{ cnt: number }>;
      migrationsReady = (rows?.[0]?.cnt ?? 0) >= 6;
    } catch {
      migrationsReady = false;
    }

    return {
      connected: true,
      migrationsReady,
      dialect: 'postgresql',
    };
  } catch (err: any) {
    lastDbConnected = false;
    return {
      connected: false,
      migrationsReady: false,
      dialect: 'postgresql',
      error: err?.code || 'Database unreachable',
    };
  }
}

export async function checkDbConnection(): Promise<boolean> {
  const status = await checkDbHealth();
  return status.connected;
}

export function isDbLive(): boolean {
  return lastDbConnected === true;
}

export async function disconnectPrisma(): Promise<void> {
  if (prismaInstance) {
    await prismaInstance.$disconnect();
    prismaInstance = null;
  }
}

export { prismaInstance as prisma };
