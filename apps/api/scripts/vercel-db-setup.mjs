import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(__dirname, '..');

async function run() {
  const isVercel = Boolean(process.env.VERCEL);
  const pooledUrl = process.env.DATABASE_URL || '';
  const directUrl = process.env.DATABASE_URL_UNPOOLED || pooledUrl;

  if (!isVercel || !directUrl.startsWith('postgres')) {
    console.log('[vercel-db-setup] Skipping remote DB migration/seed (not running in Vercel with Postgres).');
    return;
  }

  const migrationEnv = {
    ...process.env,
    DATABASE_URL: directUrl,
  };

  console.log('[vercel-db-setup] Running additive Prisma migrations (migrate deploy)...');
  execSync('npx prisma migrate deploy', {
    cwd: apiDir,
    env: migrationEnv,
    stdio: 'inherit',
  });

  const require = createRequire(import.meta.url);
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: directUrl } },
  });

  try {
    const userCount = await prisma.user.count();
    const staffCount = await prisma.staff.count();
    console.log(`[vercel-db-setup] Current DB state -> users: ${userCount}, staff: ${staffCount}`);

    if (userCount === 0 || staffCount === 0) {
      console.log('[vercel-db-setup] Fresh database detected. Seeding initial accounts, staff, courses, and demo data...');
      execSync('npx tsx prisma/seed.ts', {
        cwd: apiDir,
        env: migrationEnv,
        stdio: 'inherit',
      });
    } else {
      console.log('[vercel-db-setup] Existing database records detected. Skipping seed to preserve user edits.');
    }
  } finally {
    await prisma.$disconnect();
  }
}

run().catch((err) => {
  console.error('[vercel-db-setup] Failed:', err?.message || err);
  process.exit(1);
});
