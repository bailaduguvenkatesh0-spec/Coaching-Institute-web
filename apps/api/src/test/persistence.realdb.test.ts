import { describe, it, expect, afterAll } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import net from 'net';
import path from 'path';

/**
 * Real PostgreSQL Process-Restart Persistence Test Suite
 * Runs ONLY when TEST_WITH_REAL_DB=true against a disposable PostgreSQL DATABASE_URL.
 * Verifies:
 *   1. Migrations & Prisma connectivity (/api/health reports persistent: true)
 *   2. Creating Staff, Student, and Admissions Lead records via API Process A
 *   3. Killing API Process A completely
 *   4. Starting API Process B against the exact same database
 *   5. Reading back created records from Process B and confirming persistence
 *   6. Safe cleanup of only test-scoped records created by this suite
 */
const runRealDbSuite = process.env.TEST_WITH_REAL_DB === 'true' && Boolean(process.env.DATABASE_URL);

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        return reject(new Error('Could not bind ephemeral port'));
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 20000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`API server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function startApiProcess(port: number): ChildProcess {
  const serverEntry = path.resolve(__dirname, '../server.ts');
  return spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(port),
      HOST: '127.0.0.1',
      TEST_WITH_REAL_DB: 'true',
    },
    stdio: 'pipe',
  });
}

function stopApiProcess(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!proc || proc.killed || proc.exitCode !== null) {
      resolve();
      return;
    }
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      resolve();
    }, 3000);
  });
}

describe.skipIf(!runRealDbSuite)('Real PostgreSQL Process-Restart Persistence Verification', () => {
  const children: ChildProcess[] = [];
  const createdIds: { staffId?: string; studentId?: string; leadId?: string } = {};
  const uniqueTag = Date.now();

  afterAll(async () => {
    for (const c of children) {
      await stopApiProcess(c);
    }
  });

  it('persists newly created Staff, Lead, and Student records across full API process restart', async () => {
    const portA = await getFreePort();
    const baseUrlA = `http://127.0.0.1:${portA}`;
    const procA = startApiProcess(portA);
    children.push(procA);

    const healthA = await waitForHealth(baseUrlA);
    expect(healthA.database.connected).toBe(true);
    expect(healthA.storage.persistent).toBe(true);

    // 1. Login on Process A
    const loginRes = await fetch(`${baseUrlA}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@teamb.edu', password: 'AdminPass123!' }),
    });
    expect(loginRes.status).toBe(200);
    const loginData = await loginRes.json();
    const token = loginData.token;

    // 2. Create Lead on Process A
    const leadRes = await fetch(`${baseUrlA}/api/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        studentName: `Persist Lead ${uniqueTag}`,
        email: `persist.lead.${uniqueTag}@example.com`,
        phone: `+9198${String(uniqueTag).slice(-8)}`,
        courseInterest: 'Java Full Stack',
        source: 'WEB_FORM',
        communicationConsent: true,
      }),
    });
    expect([200, 201]).toContain(leadRes.status);
    const leadBody = await leadRes.json();
    createdIds.leadId = leadBody.lead.id;

    // 3. Create Staff on Process A
    const staffCode = `STFTEST${String(uniqueTag).slice(-4)}`;
    const staffRes = await fetch(`${baseUrlA}/api/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        staffId: staffCode,
        fullName: `Persist Faculty ${uniqueTag}`,
        designation: 'Instructor',
        department: 'QA Verification',
      }),
    });
    expect(staffRes.status).toBe(201);
    const staffBody = await staffRes.json();
    createdIds.staffId = staffBody.staff.id;

    // 4. Create Student on Process A
    const stuRes = await fetch(`${baseUrlA}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: `Persist Student ${uniqueTag}`,
        email: `persist.student.${uniqueTag}@example.com`,
        feeStatus: 'PENDING',
        studentStatus: 'ACTIVE',
      }),
    });
    expect(stuRes.status).toBe(201);
    const stuBody = await stuRes.json();
    createdIds.studentId = stuBody.student.id;

    // 5. Stop Process A completely
    await stopApiProcess(procA);

    // 6. Start Process B on a new port against the same PostgreSQL database
    const portB = await getFreePort();
    const baseUrlB = `http://127.0.0.1:${portB}`;
    const procB = startApiProcess(portB);
    children.push(procB);

    const healthB = await waitForHealth(baseUrlB);
    expect(healthB.database.connected).toBe(true);

    // 7. Read back records from Process B
    const [leadCheck, staffCheck, stuCheck] = await Promise.all([
      fetch(`${baseUrlB}/api/leads/${createdIds.leadId}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch(`${baseUrlB}/api/staff/${createdIds.staffId}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch(`${baseUrlB}/api/students/${createdIds.studentId}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    ]);

    expect(leadCheck.status).toBe(200);
    expect(staffCheck.status).toBe(200);
    expect(stuCheck.status).toBe(200);

    // 8. Clean up only the test records created by this run
    await Promise.all([
      fetch(`${baseUrlB}/api/leads/${createdIds.leadId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch(`${baseUrlB}/api/staff/${createdIds.staffId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch(`${baseUrlB}/api/students/${createdIds.studentId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }),
    ]);

    await stopApiProcess(procB);
  }, 60000);
});
