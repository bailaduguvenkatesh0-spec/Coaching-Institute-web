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
    const [seedMarker, feesAdminMarker, userCount, staffCount, attendanceCount] = await Promise.all([
      prisma.systemSetting.findUnique({ where: { key: 'initial_seed_completed_v1' } }),
      prisma.systemSetting.findUnique({ where: { key: 'fees_exams_admin_seed_v1' } }),
      prisma.user.count(),
      prisma.staff.count(),
      prisma.attendanceRecord.count(),
    ]);
    console.log(
      `[vercel-db-setup] Current DB state -> users: ${userCount}, staff: ${staffCount}, attendance: ${attendanceCount}, seededMarker: ${Boolean(seedMarker)}, feesAdminMarker: ${Boolean(feesAdminMarker)}`
    );

    if (!seedMarker && (userCount === 0 || staffCount === 0 || attendanceCount === 0)) {
      console.log('[vercel-db-setup] Initial or incomplete seed state detected. Seeding initial accounts, staff, courses, and demo data...');
      execSync('npx tsx prisma/seed.ts', {
        cwd: apiDir,
        env: migrationEnv,
        stdio: 'inherit',
      });
      await prisma.systemSetting.upsert({
        where: { key: 'initial_seed_completed_v1' },
        update: { value: 'true' },
        create: {
          key: 'initial_seed_completed_v1',
          value: 'true',
          description: 'Marks successful completion of initial Vercel/Neon seed.',
        },
      });
      await prisma.systemSetting.upsert({
        where: { key: 'fees_exams_admin_seed_v1' },
        update: { value: 'true' },
        create: {
          key: 'fees_exams_admin_seed_v1',
          value: 'true',
          description: 'Marks completion of additive fees, exams, and Admin display name update.',
        },
      });
    } else if (!feesAdminMarker) {
      console.log('[vercel-db-setup] Applying additive fee ledgers, exam results, and Admin name update...');
      execSync('npx tsx prisma/seed-fees-exams.ts', {
        cwd: apiDir,
        env: migrationEnv,
        stdio: 'inherit',
      });
      await prisma.systemSetting.upsert({
        where: { key: 'fees_exams_admin_seed_v1' },
        update: { value: 'true' },
        create: {
          key: 'fees_exams_admin_seed_v1',
          value: 'true',
          description: 'Marks completion of additive fees, exams, and Admin display name update.',
        },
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
