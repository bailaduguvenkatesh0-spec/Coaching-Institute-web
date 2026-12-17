import { Router, Request, Response } from 'express';
import { store } from '../store/index.js';
import { config } from '../config.js';
import { ingestLead } from '../services/admissionsService.js';
import { processAttendanceImportAsync, generateWeeklySummaryAsync } from '../services/academicService.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { recordAuditLog } from '../utils/audit.js';
import { logger } from '../logger.js';

const router = Router();

// Middleware: Verify Shared Webhook Secret from n8n across all environments
function verifyN8nSecret(req: Request, res: Response, next: any) {
  const secret = req.headers['x-n8n-secret'] || req.headers['x-shared-secret'];
  if (!secret || secret !== config.n8nSharedWebhookSecret) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized webhook call. Shared secret mismatch.',
    });
  }
  next();
}

// Allow either valid n8n shared secret OR authenticated staff member
async function verifyN8nOrStaff(req: Request, res: Response, next: any) {
  const secret = req.headers['x-n8n-secret'] || req.headers['x-shared-secret'];
  if (secret && secret === config.n8nSharedWebhookSecret) {
    return next();
  }
  return authenticate(req, res, () =>
    requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR', 'COUNSELLOR', 'ADMISSIONS_COUNSELLOR')(req, res, next)
  );
}

async function saveAutomationRun(params: {
  id?: string;
  workflowName: string;
  status: string;
  details: any;
}) {
  const prisma = getPrisma();
  const id = params.id || `run-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

  if (prisma) {
    const created = await prisma.automationRun.create({
      data: {
        id,
        workflowName: params.workflowName,
        status: params.status,
        details: params.details ?? {},
      },
    });
    return { ...created, timestamp: created.timestamp.toISOString() };
  }

  const runRecord = {
    id,
    workflowName: params.workflowName,
    status: params.status,
    details: params.details,
    timestamp: new Date().toISOString(),
  };
  store.getState().automationRuns.unshift(runRecord);
  return runRecord;
}

// POST /api/webhooks/n8n/lead
router.post('/webhooks/n8n/lead', verifyN8nSecret, async (req: Request, res: Response) => {
  const leadData = req.body;
  if (!leadData.studentName || !leadData.email || !leadData.phone || !leadData.courseInterest) {
    return res.status(400).json({
      success: false,
      error: 'Missing required lead fields (studentName, email, phone, courseInterest)',
    });
  }

  try {
    const result = await ingestLead(leadData, 'N8N_WORKFLOW_01');
    const runRecord = await saveAutomationRun({
      workflowName: '01 Lead Form Ingestion',
      status: 'SUCCESS',
      details: { leadId: result.lead.id, isDuplicate: result.isDuplicate },
    });

    return res.status(201).json({
      success: true,
      runId: runRecord.id,
      lead: result.lead,
      isDuplicate: result.isDuplicate,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'n8n lead webhook failed');
    return res.status(500).json({ success: false, error: 'Failed to ingest lead via n8n webhook' });
  }
});

// POST /api/webhooks/n8n/attendance
router.post('/webhooks/n8n/attendance', verifyN8nSecret, async (req: Request, res: Response) => {
  const { rows, fileName = 'n8n_attendance.csv' } = req.body;
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({
      success: false,
      error: "Missing or invalid 'rows' array",
    });
  }

  try {
    const result = await processAttendanceImportAsync(rows, fileName, true);
    const runRecord = await saveAutomationRun({
      workflowName: '10 Attendance CSV Import',
      status: result.rejectedRows === 0 ? 'SUCCESS' : 'PARTIAL_SUCCESS',
      details: { valid: result.validRows, rejected: result.rejectedRows, batchId: result.importBatchId },
    });

    return res.json({
      success: true,
      runId: runRecord.id,
      result,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'n8n attendance webhook failed');
    return res.status(500).json({ success: false, error: 'Failed to process attendance import webhook' });
  }
});

// POST /api/webhooks/n8n/counsellor-assignment
router.post('/webhooks/n8n/counsellor-assignment', verifyN8nSecret, async (req: Request, res: Response) => {
  const { leadId, counsellorId, reason, executionId } = req.body;
  if (!leadId || !counsellorId) {
    return res.status(400).json({
      success: false,
      error: 'Missing required fields (leadId, counsellorId)',
    });
  }

  const prisma = getPrisma();
  try {
    if (prisma) {
      const [lead, counsellor] = await Promise.all([
        prisma.lead.findUnique({ where: { id: leadId } }),
        prisma.counsellor.findUnique({ where: { id: counsellorId } }),
      ]);
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });
      if (!counsellor) return res.status(404).json({ success: false, error: 'Counsellor not found' });

      const assignment = await prisma.$transaction(async (tx) => {
        await tx.lead.update({ where: { id: lead.id }, data: { assignedCounsellorId: counsellor.id } });
        return tx.leadAssignment.create({
          data: {
            leadId: lead.id,
            counsellorId: counsellor.id,
            assignedBy: 'N8N_WORKFLOW_04',
            reason: reason || 'Automated assignment notification from n8n',
          },
        });
      });

      const runRecord = await saveAutomationRun({
        id: executionId,
        workflowName: '04 Counsellor Routing & Notification',
        status: 'SUCCESS',
        details: { leadId, counsellorId, counsellorName: counsellor.name },
      });

      return res.json({ success: true, runId: runRecord.id, assignment });
    }

    const lead = store.getState().leads.find((l) => l.id === leadId);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });
    const counsellor = store.getState().counsellors.find((c) => c.id === counsellorId);
    if (!counsellor) return res.status(404).json({ success: false, error: 'Counsellor not found' });

    lead.assignedCounsellorId = counsellor.id;
    lead.updatedAt = new Date().toISOString();

    const asgnRecord = {
      id: `asgn-n8n-${Date.now()}`,
      leadId: lead.id,
      counsellorId: counsellor.id,
      assignedBy: 'N8N_WORKFLOW_04',
      reason: reason || 'Automated assignment notification from n8n',
      createdAt: new Date().toISOString(),
    };
    store.getState().leadAssignments.push(asgnRecord);

    const runRecord = await saveAutomationRun({
      id: executionId,
      workflowName: '04 Counsellor Routing & Notification',
      status: 'SUCCESS',
      details: { leadId, counsellorId, counsellorName: counsellor.name },
    });

    return res.json({ success: true, runId: runRecord.id, assignment: asgnRecord });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to process counsellor assignment webhook' });
  }
});

// POST /api/webhooks/n8n/at-risk-alert
router.post('/webhooks/n8n/at-risk-alert', verifyN8nSecret, async (req: Request, res: Response) => {
  const { studentId, rule, severity, evidence, suggestedAction, executionId } = req.body;
  if (!studentId || !evidence) {
    return res.status(400).json({
      success: false,
      error: 'Missing required alert fields (studentId, evidence)',
    });
  }

  const prisma = getPrisma();
  try {
    if (prisma) {
      const student = await prisma.student.findUnique({ where: { id: studentId } });
      if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

      const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const end = new Date();
      const flag = await prisma.engagementFlag.create({
        data: {
          id: `flag-n8n-${Date.now()}`,
          studentId: student.id,
          rule: rule || 'ENGAGEMENT_ANOMALY',
          severity: severity || 'HIGH',
          evidence,
          observationWindowStart: start,
          observationWindowEnd: end,
          suggestedAction: suggestedAction || 'Review student engagement immediately',
          status: 'ACTIVE',
        },
      });

      const runRecord = await saveAutomationRun({
        id: executionId,
        workflowName: '12 At-Risk Alert Notification',
        status: 'SUCCESS',
        details: { flagId: flag.id, studentId: student.id },
      });

      return res.status(201).json({ success: true, runId: runRecord.id, flag });
    }

    const student = store.getState().students.find((s) => s.id === studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

    const flag = {
      id: `flag-n8n-${Date.now()}`,
      studentId: student.id,
      rule: rule || 'ENGAGEMENT_ANOMALY',
      severity: severity || 'HIGH',
      evidence,
      observationWindowStart: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      observationWindowEnd: new Date().toISOString(),
      suggestedAction: suggestedAction || 'Review student engagement immediately',
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.getState().engagementFlags.unshift(flag);

    const runRecord = await saveAutomationRun({
      id: executionId,
      workflowName: '12 At-Risk Alert Notification',
      status: 'SUCCESS',
      details: { flagId: flag.id, studentId: student.id },
    });

    return res.status(201).json({ success: true, runId: runRecord.id, flag });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to create at-risk flag via webhook' });
  }
});

// POST /api/webhooks/n8n/coordinator-task
router.post('/webhooks/n8n/coordinator-task', verifyN8nSecret, async (req: Request, res: Response) => {
  const { studentId, severity = 'MEDIUM', evidence, recommendedAction, dueDate, executionId } = req.body;
  if (!studentId || !evidence || !recommendedAction) {
    return res.status(400).json({
      success: false,
      error: 'Missing required coordinator task fields (studentId, evidence, recommendedAction)',
    });
  }

  const prisma = getPrisma();
  try {
    if (prisma) {
      const student = await prisma.student.findUnique({ where: { id: studentId } });
      if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

      const coordinator =
        (await prisma.user.findFirst({ where: { role: 'ACADEMIC_COORDINATOR', isActive: true } })) ||
        (await prisma.user.findFirst({ where: { isActive: true } }));

      if (!coordinator) return res.status(400).json({ success: false, error: 'No coordinator account available' });

      const task = await prisma.interventionTask.create({
        data: {
          studentId: student.id,
          coordinatorId: coordinator.id,
          severity,
          evidence,
          recommendedAction,
          dueDate: dueDate ? new Date(dueDate) : new Date(Date.now() + 48 * 60 * 60 * 1000),
          status: 'OPEN',
          notes: 'Triggered via n8n automation workflow 13',
        },
      });

      const runRecord = await saveAutomationRun({
        id: executionId,
        workflowName: '13 Coordinator Task Creation',
        status: 'SUCCESS',
        details: { taskId: task.id, studentId: student.id },
      });

      return res.status(201).json({ success: true, runId: runRecord.id, task });
    }

    const student = store.getState().students.find((s) => s.id === studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

    const coordinator = store.getState().users.find((u) => u.role === 'ACADEMIC_COORDINATOR') || store.getState().users[0];
    const task = {
      id: `task-n8n-${Date.now()}`,
      studentId: student.id,
      studentName: student.name,
      flagId: null,
      coordinatorId: coordinator.id,
      coordinatorName: coordinator.name,
      severity,
      evidence,
      recommendedAction,
      dueDate: dueDate || new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      status: 'OPEN',
      notes: 'Triggered via n8n automation workflow 13',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.getState().interventionTasks.unshift(task);

    const runRecord = await saveAutomationRun({
      id: executionId,
      workflowName: '13 Coordinator Task Creation',
      status: 'SUCCESS',
      details: { taskId: task.id, studentId: student.id },
    });

    return res.status(201).json({ success: true, runId: runRecord.id, task });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to create coordinator task via webhook' });
  }
});

// POST /api/webhooks/n8n/weekly-summary
router.post('/webhooks/n8n/weekly-summary', verifyN8nSecret, async (req: Request, res: Response) => {
  const { studentId, executionId } = req.body;
  if (!studentId) {
    return res.status(400).json({ success: false, error: 'studentId is required' });
  }

  try {
    const result = await generateWeeklySummaryAsync(studentId);
    const runRecord = await saveAutomationRun({
      id: executionId,
      workflowName: '14 Weekly Summary Generation',
      status: 'SUCCESS',
      details: { summaryId: result.summary.id, studentId },
    });

    return res.status(201).json({ success: true, runId: runRecord.id, summary: result.summary });
  } catch (e: any) {
    const status = e.message === 'Student not found' ? 404 : 500;
    return res.status(status).json({ success: false, error: e.message });
  }
});

// POST /api/webhooks/n8n/parent-communication
router.post('/webhooks/n8n/parent-communication', verifyN8nSecret, async (req: Request, res: Response) => {
  const { messageId, approved, executionId } = req.body;
  if (!messageId) {
    return res.status(400).json({ success: false, error: 'messageId is required' });
  }

  const prisma = getPrisma();
  try {
    if (prisma) {
      const existing = await prisma.messageApproval.findUnique({ where: { id: messageId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Message not found' });

      const message = await prisma.messageApproval.update({
        where: { id: messageId },
        data: approved
          ? {
              status: 'APPROVED',
              deliveryStatus: 'SIMULATED',
              deliveryAttemptCount: existing.deliveryAttemptCount + 1,
              isSimulated: true,
              approvedAt: new Date(),
            }
          : { status: 'REJECTED' },
      });

      const runRecord = await saveAutomationRun({
        id: executionId,
        workflowName: '15 Parent Message Approval & Dispatch',
        status: 'SUCCESS',
        details: { messageId, approved, status: message.status },
      });

      return res.json({ success: true, runId: runRecord.id, message });
    }

    const message = store.getState().messageApprovals.find((m) => m.id === messageId);
    if (!message) return res.status(404).json({ success: false, error: 'Message not found' });

    if (approved) {
      message.status = 'APPROVED';
      message.deliveryStatus = 'SIMULATED';
      message.deliveryAttemptCount += 1;
      message.isSimulated = true;
      message.updatedAt = new Date().toISOString();
    } else {
      message.status = 'REJECTED';
      message.updatedAt = new Date().toISOString();
    }

    const runRecord = await saveAutomationRun({
      id: executionId,
      workflowName: '15 Parent Message Approval & Dispatch',
      status: 'SUCCESS',
      details: { messageId, approved, status: message.status },
    });

    return res.json({ success: true, runId: runRecord.id, message });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to update parent communication webhook' });
  }
});

// POST /api/webhooks/n8n/workflow-error
router.post('/webhooks/n8n/workflow-error', verifyN8nSecret, async (req: Request, res: Response) => {
  const { workflowName, errorMessage, errorDetails, executionId } = req.body;

  try {
    const errorRun = await saveAutomationRun({
      id: executionId || `run-err-${Date.now()}`,
      workflowName: workflowName || 'Unknown Workflow',
      status: 'FAILED',
      details: {
        error: errorMessage || 'An unexpected workflow execution error occurred in n8n',
        diagnostics: errorDetails || {},
      },
    });

    await recordAuditLog({
      action: 'N8N_WORKFLOW_ERROR',
      entityType: 'AutomationRun',
      entityId: errorRun.id,
      details: { workflowName, error: errorMessage },
    });

    return res.status(201).json({
      success: true,
      runId: errorRun.id,
      message: 'Workflow error recorded and audit logged',
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to record workflow error' });
  }
});

// POST /api/webhooks/n8n (General root webhook)
router.post('/webhooks/n8n', verifyN8nSecret, async (req: Request, res: Response) => {
  const payload = req.body;
  try {
    const runRecord = await saveAutomationRun({
      id: payload.executionId,
      workflowName: payload.workflowName || 'n8n Inbound Webhook',
      status: payload.status || 'SUCCESS',
      details: payload.data || payload,
    });

    return res.json({
      success: true,
      runId: runRecord.id,
      received: true,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to record webhook run' });
  }
});

// GET /api/automation/runs
router.get(
  '/automation/runs',
  authenticate,
  requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR', 'COUNSELLOR', 'ADMISSIONS_COUNSELLOR'),
  async (req: Request, res: Response) => {
    const prisma = getPrisma();
    try {
      if (prisma) {
        const runs = await prisma.automationRun.findMany({
          orderBy: { timestamp: 'desc' },
          take: 100,
        });
        return res.json({
          success: true,
          runs: runs.map((r) => ({ ...r, timestamp: r.timestamp.toISOString() })),
          total: runs.length,
        });
      }

      const runs = store.getState().automationRuns;
      return res.json({ success: true, runs, total: runs.length });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to load automation run history' });
    }
  }
);

// POST /api/automation/runs (authenticated staff or webhook secret logging)
router.post('/automation/runs', verifyN8nOrStaff, async (req: Request, res: Response) => {
  const { workflowName, status, details, executionId } = req.body;
  try {
    const runRecord = await saveAutomationRun({
      id: executionId,
      workflowName: workflowName || 'Unknown Workflow',
      status: status || 'SUCCESS',
      details: details || {},
    });
    return res.json({ success: true, run: runRecord });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to save automation run' });
  }
});

export default router;
