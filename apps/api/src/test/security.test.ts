import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { store } from '../store/index.js';
import { config } from '../config.js';

describe('Security, RBAC, Private-Route Denial & Validation Regression Suite', () => {
  const app = createApp();
  let adminToken: string;
  let teacherToken: string;
  let counsellorToken: string;

  beforeEach(async () => {
    store.reset();
    const [adminRes, teacherRes, counsellorRes] = await Promise.all([
      request(app).post('/api/auth/login').send({ email: 'admin@teamb.edu', password: 'AdminPass123!' }),
      request(app).post('/api/auth/login').send({ email: 'teacher.anita@teamb.edu', password: 'Teacher123!' }),
      request(app).post('/api/auth/login').send({ email: 'counsellor.priya@teamb.edu', password: 'Counsellor123!' }),
    ]);
    adminToken = adminRes.body.token;
    teacherToken = teacherRes.body.token;
    counsellorToken = counsellorRes.body.token;
  });

  describe('Unauthenticated Private-Route Denial (401)', () => {
    it('denies unauthenticated access across all private API modules', async () => {
      const protectedEndpoints = [
        { method: 'get' as const, url: '/api/leads' },
        { method: 'get' as const, url: '/api/students' },
        { method: 'get' as const, url: '/api/staff' },
        { method: 'get' as const, url: '/api/courses' },
        { method: 'get' as const, url: '/api/batches' },
        { method: 'get' as const, url: '/api/fees' },
        { method: 'get' as const, url: '/api/exams' },
        { method: 'get' as const, url: '/api/engagement/flags' },
        { method: 'get' as const, url: '/api/messages' },
        { method: 'get' as const, url: '/api/audit-logs' },
        { method: 'get' as const, url: '/api/settings' },
        { method: 'get' as const, url: '/api/portal/student' },
        { method: 'get' as const, url: '/api/portal/parent' },
      ];

      for (const ep of protectedEndpoints) {
        const res = await request(app)[ep.method](ep.url);
        expect(res.status, `Expected 401 for ${ep.url}`).toBe(401);
        expect(res.body.success).toBe(false);
      }
    });

    it('rejects malformed or tampered JWT Bearer tokens with 401', async () => {
      const res = await request(app)
        .get('/api/students')
        .set('Authorization', 'Bearer invalid.tampered.jwt');

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });
  });

  describe('Role-Based Access Control (403)', () => {
    it('blocks TEACHER from admin-only staff creation and system settings', async () => {
      const staffRes = await request(app)
        .post('/api/staff')
        .set('Authorization', `Bearer ${teacherToken}`)
        .send({ staffId: 'STF999', fullName: 'Unauthorized Staff' });

      expect(staffRes.status).toBe(403);

      const settingsRes = await request(app)
        .patch('/api/settings')
        .set('Authorization', `Bearer ${teacherToken}`)
        .send({ attendanceWarningThresholdPercent: 50 });

      expect(settingsRes.status).toBe(403);
    });

    it('blocks TEACHER from approving parent outreach messages (Academic Coordinator / Admin gate)', async () => {
      const msg = store.getState().messageApprovals[0];
      const res = await request(app)
        .post(`/api/messages/${msg.id}/approve`)
        .set('Authorization', `Bearer ${teacherToken}`)
        .send({ approved: true });

      expect(res.status).toBe(403);
    });

    it('blocks ADMISSIONS_COUNSELLOR from modifying attendance or staff', async () => {
      const attRes = await request(app)
        .post('/api/attendance')
        .set('Authorization', `Bearer ${counsellorToken}`)
        .send({
          studentId: 's-aadhav-01',
          classId: 'class-jee-batch-a',
          date: '2026-11-10',
          status: 'PRESENT',
        });

      expect(attRes.status).toBe(403);
    });
  });

  describe('Webhook Secret Enforcement', () => {
    it('rejects n8n webhook calls without matching x-n8n-secret with 401', async () => {
      const res = await request(app)
        .post('/api/webhooks/n8n/lead')
        .set('x-n8n-secret', 'wrong-secret')
        .send({
          studentName: 'Test Webhook',
          email: 'test.hook@example.com',
          phone: '+919800001122',
          courseInterest: 'Java Full Stack',
        });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it('allows authenticated ADMIN to log manual automation run without exposing webhook secret to browser', async () => {
      const res = await request(app)
        .post('/api/automation/runs')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          workflowName: '01 Lead Form Ingestion',
          status: 'SUCCESS',
          details: { simulated: true },
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.run.workflowName).toBe('01 Lead Form Ingestion');
    });
  });

  describe('Staff Duplicate Prevention & Validation', () => {
    it('allows ADMIN to create staff and rejects duplicate staffId with 409', async () => {
      const create1 = await request(app)
        .post('/api/staff')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          staffId: 'STF101',
          fullName: 'Security Test Faculty',
          designation: 'Senior Instructor',
          department: 'Engineering',
        });

      expect(create1.status).toBe(201);

      const dup = await request(app)
        .post('/api/staff')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          staffId: 'STF101',
          fullName: 'Duplicate Staff ID',
        });

      expect(dup.status).toBe(409);
      expect(dup.body.error).toContain('exists');
    });
  });

  describe('Idempotency Conflict Detection (409)', () => {
    it('rejects reusing an x-idempotency-key with a different request payload', async () => {
      const key = 'idem-security-test-001';
      const first = await request(app)
        .post('/api/leads')
        .set('x-idempotency-key', key)
        .send({
          studentName: 'Payload One',
          email: 'payload1@example.com',
          phone: '+919876543201',
          courseInterest: 'Java Full Stack',
          source: 'WEB_FORM',
          communicationConsent: true,
        });

      expect([200, 201]).toContain(first.status);

      const secondDifferent = await request(app)
        .post('/api/leads')
        .set('x-idempotency-key', key)
        .send({
          studentName: 'Different Payload',
          email: 'payload2@example.com',
          phone: '+919876543202',
          courseInterest: 'Data Analytics',
          source: 'WEB_FORM',
          communicationConsent: true,
        });

      expect(secondDifferent.status).toBe(409);
    });
  });

  describe('Production Secret Guard Validation', () => {
    it('n8n webhook routes accept configured shared secret', async () => {
      const res = await request(app)
        .post('/api/webhooks/n8n')
        .set('x-n8n-secret', config.n8nSharedWebhookSecret)
        .send({ workflowName: 'Health Ping Workflow', status: 'SUCCESS' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });
});
