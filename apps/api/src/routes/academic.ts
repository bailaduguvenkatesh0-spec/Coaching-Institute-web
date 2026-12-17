import { Router, Request, Response } from 'express';
import {
  resolveEngagementFlagSchema,
  dismissEngagementFlagSchema,
  updateInterventionTaskSchema,
  approveMessageSchema,
  computeAttendanceMetrics,
  attendanceRecordCreateSchema,
  createMessageSchema,
  parentPreferenceSchema,
  isInQuietHours,
} from '@team-b/shared';
import { store } from '../store/index.js';
import {
  processAttendanceImportAsync,
  evaluateStudentAtRiskRulesAsync,
  generateWeeklySummaryAsync,
} from '../services/academicService.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { recordAuditLog } from '../utils/audit.js';
import { getEffectiveSystemSettings } from './auth.js';

const router = Router();

const ACADEMIC_READ_ROLES = [
  'ADMIN',
  'MANAGER',
  'ACADEMIC_COORDINATOR',
  'FACULTY',
  'TEACHER',
  'COUNSELLOR',
  'ADMISSIONS_COUNSELLOR',
];
const ATTENDANCE_WRITE_ROLES = ['ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR', 'FACULTY', 'TEACHER'];
const COORDINATOR_ROLES = ['ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR'];

// ============================================================================
// 1. IMPORT BATCHES & CSV ATTENDANCE IMPORT
// ============================================================================

// GET /api/imports
router.get('/imports', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (_req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const batches = await prisma.importBatch.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return res.json({ success: true, batches, total: batches.length });
    }
    const batches = store.getState().importBatches;
    return res.json({ success: true, batches, total: batches.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch import batches');
    return res.status(500).json({ success: false, error: 'Database error loading import batches' });
  }
});

// GET /api/imports/:id
router.get('/imports/:id', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const batch = await prisma.importBatch.findUnique({
        where: { id: req.params.id },
        include: { errors: { orderBy: { rowNumber: 'asc' } } },
      });
      if (!batch) {
        return res.status(404).json({ success: false, error: 'Import batch not found' });
      }
      return res.json({ success: true, batch, errors: batch.errors });
    }

    const batch = store.getState().importBatches.find((b) => b.id === req.params.id);
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Import batch not found' });
    }
    const errors = store.getState().importErrors.filter((e) => e.batchId === batch.id);
    return res.json({ success: true, batch, errors });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch import batch detail');
    return res.status(500).json({ success: false, error: 'Database error loading import batch' });
  }
});

async function handleAttendanceImport(req: Request, res: Response) {
  const { rows, fileName, commit = true } = req.body;
  if (!Array.isArray(rows)) {
    return res.status(400).json({
      success: false,
      error: "Invalid input. Expected 'rows' array of attendance records.",
    });
  }

  try {
    const result = await processAttendanceImportAsync(rows, fileName || 'upload.csv', commit);

    if (commit) {
      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'ATTENDANCE_CSV_IMPORT',
        entityType: 'ImportBatch',
        entityId: (result as any).batchId || undefined,
        details: {
          fileName: fileName || 'upload.csv',
          totalRows: result.totalRows,
          validRows: result.validRows,
          rejectedRows: result.rejectedRows,
          importedRecordsCount: result.importedRecordsCount,
        },
        ipAddress: req.ip,
      });
    }

    return res.status(200).json({ success: true, result });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Attendance CSV import failed');
    return res.status(500).json({ success: false, error: 'Database error processing attendance import' });
  }
}

// POST /api/imports/attendance & alias POST /api/attendance/import
router.post('/imports/attendance', authenticate, requireRole(...ATTENDANCE_WRITE_ROLES), handleAttendanceImport);
router.post('/attendance/import', authenticate, requireRole(...ATTENDANCE_WRITE_ROLES), handleAttendanceImport);

// ============================================================================
// 2. ATTENDANCE RECORDS & STATS
// ============================================================================

// GET /api/attendance
router.get('/attendance', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (req: Request, res: Response) => {
  const { studentId, classId, status, limit = '200' } = req.query;
  const take = Math.min(500, Math.max(1, parseInt(String(limit), 10) || 200));
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (studentId) where.studentId = String(studentId);
      if (classId) where.classId = String(classId);
      if (status) where.status = String(status).toUpperCase();

      const records = await prisma.attendanceRecord.findMany({
        where,
        take,
        orderBy: { date: 'desc' },
        include: {
          student: { select: { name: true, fullName: true, studentIdNumber: true } },
          class: { select: { classCode: true, name: true } },
        },
      });

      const enriched = records.map((r) => ({
        id: r.id,
        studentId: r.studentId,
        classId: r.classId,
        date: r.date.toISOString(),
        status: r.status,
        remarks: r.remarks,
        batchId: r.batchId,
        createdAt: r.createdAt.toISOString(),
        studentName: r.student?.fullName || r.student?.name || 'Unknown Student',
        studentIdNumber: r.student?.studentIdNumber || '-',
        classCode: r.class?.classCode || '-',
        className: r.class?.name || '-',
      }));

      return res.json({ success: true, records: enriched, total: enriched.length });
    }

    let records = store.getState().attendanceRecords;
    if (studentId) records = records.filter((r) => r.studentId === String(studentId));
    if (classId) records = records.filter((r) => r.classId === String(classId));
    if (status) records = records.filter((r) => r.status === String(status).toUpperCase());

    const enriched = records.slice(0, take).map((r) => {
      const st = store.getState().students.find((s) => s.id === r.studentId);
      const cls = store.getState().classes.find((c) => c.id === r.classId);
      return {
        ...r,
        studentName: st?.name || 'Unknown Student',
        studentIdNumber: st?.studentIdNumber || '-',
        classCode: cls?.classCode || '-',
        className: cls?.name || '-',
      };
    });

    return res.json({ success: true, records: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch attendance records');
    return res.status(500).json({ success: false, error: 'Database error loading attendance records' });
  }
});

// POST /api/attendance
router.post('/attendance', authenticate, requireRole(...ATTENDANCE_WRITE_ROLES), async (req: Request, res: Response) => {
  const parsed = attendanceRecordCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid attendance payload',
      details: parsed.error.issues,
    });
  }

  const { studentId, classId, date, status, remarks } = parsed.data;
  const datePrefix = date.split('T')[0];
  const prisma = getPrisma();

  try {
    if (prisma) {
      const [student, targetClass] = await Promise.all([
        prisma.student.findUnique({ where: { id: studentId } }),
        prisma.class.findUnique({ where: { id: classId } }),
      ]);
      if (!student) {
        return res.status(404).json({ success: false, error: 'Student not found' });
      }
      if (!targetClass) {
        return res.status(404).json({ success: false, error: 'Class not found' });
      }

      const dayStart = new Date(`${datePrefix}T00:00:00.000Z`);
      const dayEnd = new Date(`${datePrefix}T23:59:59.999Z`);
      const existing = await prisma.attendanceRecord.findFirst({
        where: {
          studentId,
          classId,
          date: { gte: dayStart, lte: dayEnd },
        },
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          error: `Attendance already recorded for student ${student.name} on ${datePrefix}`,
        });
      }

      const record = await prisma.attendanceRecord.create({
        data: {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          studentId,
          classId,
          date: new Date(`${datePrefix}T09:00:00.000Z`),
          status,
          remarks: remarks || null,
        },
      });

      await evaluateStudentAtRiskRulesAsync(studentId);
      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'ATTENDANCE_RECORDED',
        entityType: 'AttendanceRecord',
        entityId: record.id,
        details: { studentId, classId, status, date: datePrefix },
        ipAddress: req.ip,
      });

      return res.status(201).json({ success: true, record });
    }

    const student = store.getState().students.find((s) => s.id === studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });
    const targetClass = store.getState().classes.find((c) => c.id === classId);
    if (!targetClass) return res.status(404).json({ success: false, error: 'Class not found' });

    const exists = store
      .getState()
      .attendanceRecords.some((r) => r.studentId === studentId && r.classId === classId && r.date.startsWith(datePrefix));
    if (exists) {
      return res.status(409).json({
        success: false,
        error: `Attendance already recorded for student ${student.name} on ${datePrefix}`,
      });
    }

    const record = {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      studentId,
      classId,
      date: date.includes('T') ? date : `${date}T09:00:00.000Z`,
      status,
      remarks: remarks || null,
      createdAt: new Date().toISOString(),
    };
    store.getState().attendanceRecords.push(record);
    await evaluateStudentAtRiskRulesAsync(studentId);
    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'ATTENDANCE_RECORDED',
      entityType: 'AttendanceRecord',
      entityId: record.id,
      details: { studentId, status, date: datePrefix },
      ipAddress: req.ip,
    });

    return res.status(201).json({ success: true, record });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to record attendance');
    return res.status(500).json({ success: false, error: 'Database error saving attendance record' });
  }
});

// GET /api/attendance/stats
router.get('/attendance/stats', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (req: Request, res: Response) => {
  const { studentId } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      if (studentId) {
        const sid = String(studentId);
        const records = await prisma.attendanceRecord.findMany({ where: { studentId: sid } });
        const metrics = computeAttendanceMetrics(sid, records.map((r) => ({ status: r.status as any, date: r.date })));
        return res.json({ success: true, studentId: sid, metrics });
      }
      const allRecords = await prisma.attendanceRecord.findMany({ select: { status: true, date: true } });
      const metrics = computeAttendanceMetrics('all', allRecords.map((r) => ({ status: r.status as any, date: r.date })));
      return res.json({ success: true, metrics, totalRecords: allRecords.length });
    }

    if (studentId) {
      const sid = String(studentId);
      const records = store.getState().attendanceRecords.filter((r) => r.studentId === sid);
      const metrics = computeAttendanceMetrics(sid, records);
      return res.json({ success: true, studentId: sid, metrics });
    }
    const allRecords = store.getState().attendanceRecords;
    const metrics = computeAttendanceMetrics('all', allRecords);
    return res.json({ success: true, metrics, totalRecords: allRecords.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to compute attendance stats');
    return res.status(500).json({ success: false, error: 'Database error computing attendance stats' });
  }
});

// ============================================================================
// 3. AT-RISK ENGAGEMENT FLAGS & RULE EVALUATION
// ============================================================================

async function listFlagsHandler(req: Request, res: Response) {
  const { studentId, status } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (studentId) where.studentId = String(studentId);
      if (status) where.status = String(status).toUpperCase();

      const flags = await prisma.engagementFlag.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          student: { select: { name: true, fullName: true, studentIdNumber: true } },
        },
      });

      const enriched = flags.map((f) => ({
        ...f,
        observationWindowStart: f.observationWindowStart.toISOString(),
        observationWindowEnd: f.observationWindowEnd.toISOString(),
        createdAt: f.createdAt.toISOString(),
        updatedAt: f.updatedAt.toISOString(),
        studentName: f.student?.fullName || f.student?.name || 'Unknown Student',
        studentIdNumber: f.student?.studentIdNumber || '-',
      }));
      return res.json({ success: true, flags: enriched, total: enriched.length });
    }

    let flags = store.getState().engagementFlags;
    if (studentId) flags = flags.filter((f) => f.studentId === String(studentId));
    if (status) flags = flags.filter((f) => f.status === String(status).toUpperCase());

    const enriched = flags.map((f) => {
      const student = store.getState().students.find((s) => s.id === f.studentId);
      return {
        ...f,
        studentName: student?.name || 'Unknown Student',
        studentIdNumber: student?.studentIdNumber || '-',
      };
    });
    return res.json({ success: true, flags: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch engagement flags');
    return res.status(500).json({ success: false, error: 'Database error loading engagement flags' });
  }
}

async function resolveFlagHandler(req: Request, res: Response) {
  const parsed = resolveEngagementFlagSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Resolution requires explanatory notes (min 10 chars)',
      details: parsed.error.issues,
    });
  }

  const { resolutionNotes } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const existing = await prisma.engagementFlag.findUnique({ where: { id: req.params.id } });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Engagement flag not found' });
      }

      const updatedFlag = await prisma.$transaction(async (tx) => {
        const flag = await tx.engagementFlag.update({
          where: { id: existing.id },
          data: { status: 'RESOLVED', resolutionNotes },
        });
        await tx.interventionTask.updateMany({
          where: { flagId: existing.id, status: { in: ['OPEN', 'IN_PROGRESS'] } },
          data: { status: 'RESOLVED', resolutionReason: resolutionNotes },
        });
        return flag;
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'ENGAGEMENT_FLAG_RESOLVED',
        entityType: 'EngagementFlag',
        entityId: updatedFlag.id,
        details: { studentId: updatedFlag.studentId, resolutionNotes },
        ipAddress: req.ip,
      });

      return res.json({ success: true, flag: updatedFlag });
    }

    const flag = store.getState().engagementFlags.find((f) => f.id === req.params.id);
    if (!flag) return res.status(404).json({ success: false, error: 'Engagement flag not found' });

    flag.status = 'RESOLVED';
    flag.resolutionNotes = resolutionNotes;
    flag.updatedAt = new Date().toISOString();

    store.getState().interventionTasks.forEach((t) => {
      if (t.flagId === flag.id && (t.status === 'OPEN' || t.status === 'IN_PROGRESS')) {
        t.status = 'RESOLVED';
        t.resolutionReason = resolutionNotes;
        t.updatedAt = new Date().toISOString();
      }
    });

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'ENGAGEMENT_FLAG_RESOLVED',
      entityType: 'EngagementFlag',
      entityId: flag.id,
      details: { studentId: flag.studentId, resolutionNotes },
      ipAddress: req.ip,
    });

    return res.json({ success: true, flag });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to resolve engagement flag');
    return res.status(500).json({ success: false, error: 'Database error resolving engagement flag' });
  }
}

async function dismissFlagHandler(req: Request, res: Response) {
  const parsed = dismissEngagementFlagSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Dismissal requires a reason',
      details: parsed.error.issues,
    });
  }

  const { dismissalReason } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const existing = await prisma.engagementFlag.findUnique({ where: { id: req.params.id } });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Engagement flag not found' });
      }

      const updatedFlag = await prisma.$transaction(async (tx) => {
        const flag = await tx.engagementFlag.update({
          where: { id: existing.id },
          data: { status: 'DISMISSED', dismissalReason },
        });
        await tx.interventionTask.updateMany({
          where: { flagId: existing.id, status: { in: ['OPEN', 'IN_PROGRESS'] } },
          data: { status: 'DISMISSED', resolutionReason: dismissalReason },
        });
        return flag;
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'ENGAGEMENT_FLAG_DISMISSED',
        entityType: 'EngagementFlag',
        entityId: updatedFlag.id,
        details: { studentId: updatedFlag.studentId, dismissalReason },
        ipAddress: req.ip,
      });

      return res.json({ success: true, flag: updatedFlag });
    }

    const flag = store.getState().engagementFlags.find((f) => f.id === req.params.id);
    if (!flag) return res.status(404).json({ success: false, error: 'Engagement flag not found' });

    flag.status = 'DISMISSED';
    flag.dismissalReason = dismissalReason;
    flag.updatedAt = new Date().toISOString();

    store.getState().interventionTasks.forEach((t) => {
      if (t.flagId === flag.id && (t.status === 'OPEN' || t.status === 'IN_PROGRESS')) {
        t.status = 'DISMISSED';
        t.resolutionReason = dismissalReason;
        t.updatedAt = new Date().toISOString();
      }
    });

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'ENGAGEMENT_FLAG_DISMISSED',
      entityType: 'EngagementFlag',
      entityId: flag.id,
      details: { studentId: flag.studentId, dismissalReason },
      ipAddress: req.ip,
    });

    return res.json({ success: true, flag });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to dismiss engagement flag');
    return res.status(500).json({ success: false, error: 'Database error dismissing engagement flag' });
  }
}

async function evaluateFlagsHandler(req: Request, res: Response) {
  const { studentId } = req.params;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const student = await prisma.student.findUnique({ where: { id: studentId } });
      if (!student) return res.status(404).json({ success: false, error: 'Student not found' });
      const newFlags = await evaluateStudentAtRiskRulesAsync(studentId);
      const allActiveFlags = await prisma.engagementFlag.findMany({
        where: { studentId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });
      return res.json({
        success: true,
        studentId,
        newFlagsCount: newFlags.length,
        newFlags,
        totalActiveFlags: allActiveFlags.length,
        activeFlags: allActiveFlags,
      });
    }

    const student = store.getState().students.find((s) => s.id === studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });
    const newFlags = await evaluateStudentAtRiskRulesAsync(studentId);
    const activeFlags = store.getState().engagementFlags.filter((f) => f.studentId === studentId && f.status === 'ACTIVE');
    return res.json({
      success: true,
      studentId,
      newFlagsCount: newFlags.length,
      newFlags,
      totalActiveFlags: activeFlags.length,
      activeFlags,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'At-risk evaluation failed');
    return res.status(500).json({ success: false, error: 'Database error evaluating at-risk rules' });
  }
}

router.get('/engagement/flags', authenticate, requireRole(...ACADEMIC_READ_ROLES), listFlagsHandler);
router.post('/engagement/flags/:id/resolve', authenticate, requireRole(...COORDINATOR_ROLES), resolveFlagHandler);
router.post('/engagement/flags/:id/dismiss', authenticate, requireRole(...COORDINATOR_ROLES), dismissFlagHandler);
router.post('/engagement/evaluate/:studentId', authenticate, requireRole(...COORDINATOR_ROLES), evaluateFlagsHandler);

router.get('/at-risk', authenticate, requireRole(...ACADEMIC_READ_ROLES), listFlagsHandler);
router.post('/at-risk/:id/resolve', authenticate, requireRole(...COORDINATOR_ROLES), resolveFlagHandler);
router.post('/at-risk/:id/dismiss', authenticate, requireRole(...COORDINATOR_ROLES), dismissFlagHandler);
router.post('/at-risk/evaluate/:studentId', authenticate, requireRole(...COORDINATOR_ROLES), evaluateFlagsHandler);

// ============================================================================
// 4. INTERVENTION TASKS (/intervention-tasks & /tasks)
// ============================================================================

async function listTasksHandler(req: Request, res: Response) {
  const { studentId, status } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (studentId) where.studentId = String(studentId);
      if (status) where.status = String(status).toUpperCase();

      const tasks = await prisma.interventionTask.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          student: { select: { name: true, fullName: true, studentIdNumber: true } },
          coordinator: { select: { name: true } },
        },
      });

      const now = Date.now();
      const enriched = tasks.map((t) => ({
        ...t,
        dueDate: t.dueDate.toISOString(),
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
        studentName: t.student?.fullName || t.student?.name || 'Unknown Student',
        studentIdNumber: t.student?.studentIdNumber || '-',
        coordinatorName: t.coordinator?.name || 'Coordinator',
        isOverdue: (t.status === 'OPEN' || t.status === 'IN_PROGRESS') && t.dueDate.getTime() < now,
      }));
      return res.json({ success: true, tasks: enriched, total: enriched.length });
    }

    let tasks = store.getState().interventionTasks;
    if (studentId) tasks = tasks.filter((t) => t.studentId === String(studentId));
    if (status) tasks = tasks.filter((t) => t.status === String(status).toUpperCase());

    const enriched = tasks.map((t) => {
      const student = store.getState().students.find((s) => s.id === t.studentId);
      const coord = store.getState().users.find((u) => u.id === t.coordinatorId);
      return {
        ...t,
        studentName: student?.name || 'Unknown Student',
        studentIdNumber: student?.studentIdNumber || '-',
        coordinatorName: coord?.name || 'Coordinator',
        isOverdue: (t.status === 'OPEN' || t.status === 'IN_PROGRESS') && new Date(t.dueDate).getTime() < Date.now(),
      };
    });
    return res.json({ success: true, tasks: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch intervention tasks');
    return res.status(500).json({ success: false, error: 'Database error loading intervention tasks' });
  }
}

async function createTaskHandler(req: Request, res: Response) {
  const { studentId, severity = 'MEDIUM', evidence, recommendedAction, dueDate } = req.body;
  if (!studentId || !evidence || !recommendedAction) {
    return res.status(400).json({
      success: false,
      error: 'studentId, evidence, and recommendedAction are required',
    });
  }

  const normalizedSeverity = String(severity).toUpperCase();
  if (!['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(normalizedSeverity)) {
    return res.status(400).json({ success: false, error: 'Invalid severity level' });
  }

  const prisma = getPrisma();
  const parsedDueDate = dueDate ? new Date(dueDate) : new Date(Date.now() + 48 * 3600000);
  if (Number.isNaN(parsedDueDate.getTime())) {
    return res.status(400).json({ success: false, error: 'Invalid dueDate format' });
  }

  try {
    if (prisma) {
      const student = await prisma.student.findUnique({ where: { id: String(studentId) } });
      if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

      let coordinatorId = req.user?.id;
      if (coordinatorId) {
        const actor = await prisma.user.findUnique({ where: { id: coordinatorId }, select: { id: true } });
        if (!actor) coordinatorId = undefined;
      }
      if (!coordinatorId) {
        const fallbackCoord = await prisma.user.findFirst({
          where: { role: { in: ['ACADEMIC_COORDINATOR', 'MANAGER', 'ADMIN'] as any }, isActive: true },
          select: { id: true },
        });
        coordinatorId = fallbackCoord?.id;
      }
      if (!coordinatorId) {
        return res.status(400).json({ success: false, error: 'No active coordinator user available to assign task' });
      }

      const task = await prisma.interventionTask.create({
        data: {
          id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          studentId: student.id,
          coordinatorId,
          severity: normalizedSeverity,
          evidence: String(evidence),
          recommendedAction: String(recommendedAction),
          dueDate: parsedDueDate,
          status: 'OPEN',
        },
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'INTERVENTION_TASK_CREATED',
        entityType: 'InterventionTask',
        entityId: task.id,
        details: { studentId: student.id, severity: normalizedSeverity },
        ipAddress: req.ip,
      });

      return res.status(201).json({ success: true, task });
    }

    const student = store.getState().students.find((s) => s.id === String(studentId));
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

    const coordinator =
      store.getState().users.find((u) => u.id === req.user?.id) ||
      store.getState().users.find((u) => u.role === 'ACADEMIC_COORDINATOR');

    const task = {
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      studentId: student.id,
      coordinatorId: coordinator?.id || 'u-coord-01',
      severity: normalizedSeverity as any,
      evidence: String(evidence),
      recommendedAction: String(recommendedAction),
      dueDate: parsedDueDate.toISOString(),
      status: 'OPEN' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.getState().interventionTasks.push(task);

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'INTERVENTION_TASK_CREATED',
      entityType: 'InterventionTask',
      entityId: task.id,
      details: { studentId: student.id, severity: normalizedSeverity },
      ipAddress: req.ip,
    });

    return res.status(201).json({ success: true, task });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to create intervention task');
    return res.status(500).json({ success: false, error: 'Database error creating intervention task' });
  }
}

async function updateTaskHandler(req: Request, res: Response) {
  const parsed = updateInterventionTaskSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid task update data',
      details: parsed.error.issues,
    });
  }

  const { status, notes, resolutionReason } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const existing = await prisma.interventionTask.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ success: false, error: 'Intervention task not found' });

      const task = await prisma.interventionTask.update({
        where: { id: existing.id },
        data: {
          status: status as any,
          ...(notes !== undefined ? { notes } : {}),
          ...(resolutionReason !== undefined ? { resolutionReason } : {}),
        },
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'INTERVENTION_TASK_UPDATED',
        entityType: 'InterventionTask',
        entityId: task.id,
        details: { status, notes, resolutionReason },
        ipAddress: req.ip,
      });

      return res.json({ success: true, task });
    }

    const task = store.getState().interventionTasks.find((t) => t.id === req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Intervention task not found' });

    task.status = status;
    if (notes !== undefined) task.notes = notes;
    if (resolutionReason !== undefined) task.resolutionReason = resolutionReason;
    task.updatedAt = new Date().toISOString();

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'INTERVENTION_TASK_UPDATED',
      entityType: 'InterventionTask',
      entityId: task.id,
      details: { status, notes },
      ipAddress: req.ip,
    });

    return res.json({ success: true, task });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to update intervention task');
    return res.status(500).json({ success: false, error: 'Database error updating intervention task' });
  }
}

router.get('/intervention-tasks', authenticate, requireRole(...ACADEMIC_READ_ROLES), listTasksHandler);
router.post('/intervention-tasks', authenticate, requireRole(...COORDINATOR_ROLES), createTaskHandler);
router.patch('/intervention-tasks/:id', authenticate, requireRole(...COORDINATOR_ROLES), updateTaskHandler);
router.get('/tasks', authenticate, requireRole(...ACADEMIC_READ_ROLES), listTasksHandler);
router.post('/tasks', authenticate, requireRole(...COORDINATOR_ROLES), createTaskHandler);
router.patch('/tasks/:id', authenticate, requireRole(...COORDINATOR_ROLES), updateTaskHandler);

// ============================================================================
// 5. WEEKLY SUMMARIES
// ============================================================================

// GET /api/summaries/weekly
router.get('/summaries/weekly', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (req: Request, res: Response) => {
  const { studentId } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const summaries = await prisma.weeklySummary.findMany({
        where: studentId ? { studentId: String(studentId) } : undefined,
        orderBy: { createdAt: 'desc' },
        include: { student: { select: { name: true, fullName: true } } },
      });
      const enriched = summaries.map((s) => ({
        ...s,
        studentName: s.student?.fullName || s.student?.name || 'Unknown Student',
        generatedAt: s.createdAt.toISOString(),
      }));
      return res.json({ success: true, summaries: enriched, total: enriched.length });
    }

    let summaries = store.getState().weeklySummaries;
    if (studentId) summaries = summaries.filter((s) => s.studentId === String(studentId));
    const enriched = summaries.map((s) => {
      const st = store.getState().students.find((u) => u.id === s.studentId);
      return { ...s, studentName: st?.name || 'Unknown Student' };
    });
    return res.json({ success: true, summaries: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch weekly summaries');
    return res.status(500).json({ success: false, error: 'Database error loading weekly summaries' });
  }
});

// POST /api/summaries/weekly/generate
router.post(
  '/summaries/weekly/generate',
  authenticate,
  requireRole(...COORDINATOR_ROLES),
  async (req: Request, res: Response) => {
    const { studentId } = req.body;
    if (!studentId) {
      return res.status(400).json({ success: false, error: 'studentId is required' });
    }

    try {
      const result = await generateWeeklySummaryAsync(String(studentId));
      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'WEEKLY_SUMMARY_GENERATED',
        entityType: 'WeeklySummary',
        entityId: result.summary.id,
        details: { studentId, isoWeek: result.summary.isoWeek, isNew: result.isNew },
        ipAddress: req.ip,
      });
      return res.status(result.isNew ? 201 : 200).json({ success: true, ...result });
    } catch (err: any) {
      if (err?.message === 'Student not found') {
        return res.status(404).json({ success: false, error: 'Student not found' });
      }
      logger.error({ err: err.message }, 'Failed to generate weekly summary');
      return res.status(500).json({ success: false, error: err.message || 'Database error generating summary' });
    }
  }
);

// ============================================================================
// 6. PARENTS & GUARDIAN PREFERENCES
// ============================================================================

// GET /api/parents
router.get('/parents', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (_req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const guardians = await prisma.guardian.findMany({
        include: {
          student: { select: { name: true, fullName: true, studentIdNumber: true } },
          preference: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      const enriched = guardians.map((g) => ({
        id: g.id,
        studentId: g.studentId,
        name: g.name,
        relationship: g.relationship,
        email: g.email,
        phone: g.phone,
        createdAt: g.createdAt.toISOString(),
        studentName: g.student?.fullName || g.student?.name || 'Unknown',
        studentIdNumber: g.student?.studentIdNumber || '-',
        preferences: g.preference || { preferredChannel: 'WHATSAPP', consentGiven: true },
      }));
      return res.json({ success: true, parents: enriched, total: enriched.length });
    }

    const enriched = store.getState().guardians.map((g) => {
      const student = store.getState().students.find((s) => s.id === g.studentId);
      const pref = store.getState().guardianPreferences.find((p) => p.guardianId === g.id);
      return {
        ...g,
        studentName: student?.name || 'Unknown',
        studentIdNumber: student?.studentIdNumber || '-',
        preferences: pref || { preferredChannel: 'WHATSAPP', consentGiven: true },
      };
    });
    return res.json({ success: true, parents: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch parents');
    return res.status(500).json({ success: false, error: 'Database error loading guardians' });
  }
});

// GET /api/parents/:id
router.get('/parents/:id', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const guardian = await prisma.guardian.findUnique({
        where: { id: req.params.id },
        include: { student: true, preference: true },
      });
      if (!guardian) return res.status(404).json({ success: false, error: 'Guardian record not found' });
      return res.json({
        success: true,
        parent: {
          ...guardian,
          studentName: guardian.student?.fullName || guardian.student?.name || 'Unknown',
          preferences: guardian.preference || { preferredChannel: 'WHATSAPP', consentGiven: true },
        },
      });
    }

    const guardian = store.getState().guardians.find((g) => g.id === req.params.id);
    if (!guardian) return res.status(404).json({ success: false, error: 'Guardian record not found' });
    const student = store.getState().students.find((s) => s.id === guardian.studentId);
    const pref = store.getState().guardianPreferences.find((p) => p.guardianId === guardian.id);
    return res.json({
      success: true,
      parent: { ...guardian, studentName: student?.name, preferences: pref },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch guardian detail');
    return res.status(500).json({ success: false, error: 'Database error loading guardian' });
  }
});

// PATCH /api/parents/:id/preferences
router.patch(
  '/parents/:id/preferences',
  authenticate,
  requireRole(...COORDINATOR_ROLES),
  async (req: Request, res: Response) => {
    const parsed = parentPreferenceSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid preference format',
        details: parsed.error.issues,
      });
    }

    const prisma = getPrisma();
    try {
      if (prisma) {
        const guardian = await prisma.guardian.findUnique({ where: { id: req.params.id } });
        if (!guardian) return res.status(404).json({ success: false, error: 'Guardian not found' });

        const pref = await prisma.guardianPreference.upsert({
          where: { guardianId: guardian.id },
          update: {
            ...(parsed.data.preferredChannel ? { preferredChannel: parsed.data.preferredChannel } : {}),
            ...(parsed.data.consentGiven !== undefined ? { consentGiven: parsed.data.consentGiven } : {}),
            ...(parsed.data.quietHoursStart ? { quietHoursStart: parsed.data.quietHoursStart } : {}),
            ...(parsed.data.quietHoursEnd ? { quietHoursEnd: parsed.data.quietHoursEnd } : {}),
          },
          create: {
            guardianId: guardian.id,
            preferredChannel: parsed.data.preferredChannel || 'WHATSAPP',
            consentGiven: parsed.data.consentGiven !== undefined ? parsed.data.consentGiven : true,
            quietHoursStart: parsed.data.quietHoursStart || '21:00',
            quietHoursEnd: parsed.data.quietHoursEnd || '08:00',
          },
        });

        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'GUARDIAN_PREFERENCES_UPDATED',
          entityType: 'GuardianPreference',
          entityId: pref.id,
          details: parsed.data,
          ipAddress: req.ip,
        });

        return res.json({ success: true, preferences: pref });
      }

      const guardian = store.getState().guardians.find((g) => g.id === req.params.id);
      if (!guardian) return res.status(404).json({ success: false, error: 'Guardian not found' });

      let pref = store.getState().guardianPreferences.find((p) => p.guardianId === guardian.id);
      if (!pref) {
        pref = {
          id: `pref-${Date.now()}`,
          guardianId: guardian.id,
          preferredChannel: parsed.data.preferredChannel || 'WHATSAPP',
          consentGiven: parsed.data.consentGiven !== undefined ? parsed.data.consentGiven : true,
          quietHoursStart: parsed.data.quietHoursStart || '21:00',
          quietHoursEnd: parsed.data.quietHoursEnd || '08:00',
        };
        store.getState().guardianPreferences.push(pref);
      } else {
        if (parsed.data.preferredChannel) pref.preferredChannel = parsed.data.preferredChannel;
        if (parsed.data.consentGiven !== undefined) pref.consentGiven = parsed.data.consentGiven;
        if (parsed.data.quietHoursStart) pref.quietHoursStart = parsed.data.quietHoursStart;
        if (parsed.data.quietHoursEnd) pref.quietHoursEnd = parsed.data.quietHoursEnd;
      }

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'GUARDIAN_PREFERENCES_UPDATED',
        entityType: 'GuardianPreference',
        entityId: pref.id,
        details: parsed.data,
        ipAddress: req.ip,
      });

      return res.json({ success: true, preferences: pref });
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to update guardian preferences');
      return res.status(500).json({ success: false, error: 'Database error updating guardian preferences' });
    }
  }
);

// ============================================================================
// 7. PARENT OUTREACH APPROVAL QUEUE (/messages & /communications)
// ============================================================================

async function listMessagesHandler(_req: Request, res: Response) {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const messages = await prisma.messageApproval.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
          student: { select: { name: true, fullName: true, studentIdNumber: true } },
          guardian: { select: { name: true, email: true, phone: true } },
        },
      });
      const approverIds = Array.from(new Set(messages.map((m) => m.approverId).filter(Boolean) as string[]));
      const approvers = approverIds.length
        ? await prisma.user.findMany({ where: { id: { in: approverIds } }, select: { id: true, name: true } })
        : [];
      const approverMap = new Map(approvers.map((u) => [u.id, u.name]));

      const enriched = messages.map((m) => ({
        ...m,
        studentName: m.student?.fullName || m.student?.name || 'Unknown Student',
        studentIdNumber: m.student?.studentIdNumber || '-',
        guardianName: m.guardian?.name || 'Parent',
        guardianContact: m.channel === 'EMAIL' ? m.guardian?.email || '' : m.guardian?.phone || '',
        approverName: m.approverId ? approverMap.get(m.approverId) || m.approverId : undefined,
        approvedAt: m.approvedAt ? m.approvedAt.toISOString() : undefined,
        createdAt: m.createdAt.toISOString(),
        updatedAt: m.updatedAt.toISOString(),
      }));
      return res.json({ success: true, messages: enriched, total: enriched.length });
    }

    const enriched = store.getState().messageApprovals.map((m) => {
      const st = store.getState().students.find((s) => s.id === m.studentId);
      const g = store.getState().guardians.find((x) => x.id === m.guardianId);
      return {
        ...m,
        studentName: st?.name || 'Unknown Student',
        studentIdNumber: st?.studentIdNumber || '-',
        guardianName: m.guardianName || g?.name || 'Parent',
        guardianContact: m.guardianContact || (m.channel === 'EMAIL' ? g?.email : g?.phone) || '',
      };
    });
    return res.json({ success: true, messages: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch parent outreach messages');
    return res.status(500).json({ success: false, error: 'Database error loading parent communication drafts' });
  }
}

async function createMessageHandler(req: Request, res: Response) {
  const parsed = createMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid communication draft format',
      details: parsed.error.issues,
    });
  }

  const { studentId, draftContent, channel } = parsed.data;
  const guardianId = typeof req.body?.guardianId === 'string' ? req.body.guardianId : undefined;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const student = await prisma.student.findUnique({ where: { id: studentId } });
      if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

      const guardian = guardianId
        ? await prisma.guardian.findUnique({ where: { id: guardianId }, include: { preference: true } })
        : await prisma.guardian.findFirst({ where: { studentId }, include: { preference: true } });

      if (!guardian) {
        return res.status(404).json({ success: false, error: 'No guardian associated with this student' });
      }

      const resolvedChannel = channel || guardian.preference?.preferredChannel || 'WHATSAPP';
      const newMessage = await prisma.messageApproval.create({
        data: {
          id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          studentId: student.id,
          guardianId: guardian.id,
          channel: resolvedChannel,
          draftContent,
          status: 'PENDING_APPROVAL',
          deliveryStatus: 'SIMULATED',
          deliveryAttemptCount: 0,
          isSimulated: true,
        },
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'COMMUNICATION_DRAFT_CREATED',
        entityType: 'MessageApproval',
        entityId: newMessage.id,
        details: { studentId: student.id, channel: resolvedChannel },
        ipAddress: req.ip,
      });

      return res.status(201).json({
        success: true,
        message: {
          ...newMessage,
          guardianName: guardian.name,
          guardianContact: resolvedChannel === 'EMAIL' ? guardian.email : guardian.phone,
        },
      });
    }

    const student = store.getState().students.find((s) => s.id === studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

    const guardian = guardianId
      ? store.getState().guardians.find((g) => g.id === guardianId)
      : store.getState().guardians.find((g) => g.studentId === studentId);

    if (!guardian) return res.status(404).json({ success: false, error: 'No guardian associated with this student' });

    const pref = store.getState().guardianPreferences.find((p) => p.guardianId === guardian.id);
    const resolvedChannel = channel || pref?.preferredChannel || 'WHATSAPP';

    const newMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      studentId: student.id,
      guardianId: guardian.id,
      guardianName: guardian.name,
      guardianContact: resolvedChannel === 'EMAIL' ? guardian.email : guardian.phone,
      channel: resolvedChannel as any,
      draftContent,
      status: 'PENDING_APPROVAL' as const,
      deliveryStatus: 'SIMULATED' as const,
      deliveryAttemptCount: 0,
      isSimulated: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.getState().messageApprovals.unshift(newMessage);

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'COMMUNICATION_DRAFT_CREATED',
      entityType: 'MessageApproval',
      entityId: newMessage.id,
      details: { studentId: student.id, channel: resolvedChannel },
      ipAddress: req.ip,
    });

    return res.status(201).json({ success: true, message: newMessage });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to create parent communication draft');
    return res.status(500).json({ success: false, error: 'Database error creating communication draft' });
  }
}

async function approveMessageHandler(req: Request, res: Response) {
  const parsed = approveMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid approval request',
      details: parsed.error.issues,
    });
  }

  const { approved, editedContent, rejectionReason } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const existing = await prisma.messageApproval.findUnique({
        where: { id: req.params.id },
        include: {
          guardian: { include: { preference: true } },
        },
      });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Message draft not found' });
      }

      const pref = existing.guardian?.preference;
      const settings = await getEffectiveSystemSettings();

      if (approved && pref && pref.consentGiven === false) {
        return res.status(400).json({
          success: false,
          error: 'Cannot approve or dispatch message: guardian has revoked communication consent.',
        });
      }

      const quietStart = pref?.quietHoursStart || settings.quietHoursStart || '21:00';
      const quietEnd = pref?.quietHoursEnd || settings.quietHoursEnd || '08:00';
      const quietHoursActive = isInQuietHours(new Date(), quietStart, quietEnd, config.appTimezone);

      const updated = await prisma.messageApproval.update({
        where: { id: existing.id },
        data: approved
          ? {
              status: 'APPROVED',
              approverId: req.user?.id || 'STAFF',
              approvedAt: new Date(),
              ...(editedContent ? { draftContent: editedContent } : {}),
              deliveryStatus: 'SIMULATED',
              deliveryAttemptCount: { increment: 1 },
              isSimulated: true,
              deliveryError: null,
            }
          : {
              status: 'REJECTED',
              approverId: req.user?.id || 'STAFF',
              approvedAt: new Date(),
              deliveryError: rejectionReason || 'Rejected by coordinator review',
            },
      });

      const guardianContact =
        existing.channel === 'EMAIL' ? existing.guardian?.email || '' : existing.guardian?.phone || '';

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: approved ? 'PARENT_MESSAGE_APPROVED_SIMULATED' : 'PARENT_MESSAGE_REJECTED',
        entityType: 'MessageApproval',
        entityId: updated.id,
        details: { guardianContact, channel: updated.channel, quietHoursActive },
        ipAddress: req.ip,
      });

      return res.json({
        success: true,
        message: {
          ...updated,
          guardianName: existing.guardian?.name || 'Parent',
          guardianContact,
          approverName: req.user?.name || 'Staff Approver',
        },
        quietHoursActive,
        isSimulated: true,
        simulatedNotice: quietHoursActive
          ? `SIMULATED (QUIET HOURS ${quietStart}-${quietEnd}): Approved and queued safely.`
          : 'SIMULATED: Message processed via safe mock channel.',
      });
    }

    const message = store.getState().messageApprovals.find((m) => m.id === req.params.id);
    if (!message) {
      return res.status(404).json({ success: false, error: 'Message draft not found' });
    }

    const pref = store.getState().guardianPreferences.find((p) => p.guardianId === message.guardianId);
    if (approved && pref && !pref.consentGiven) {
      return res.status(400).json({
        success: false,
        error: 'Cannot approve or dispatch message: guardian has revoked communication consent.',
      });
    }

    const settings = await getEffectiveSystemSettings();
    const quietStart = pref?.quietHoursStart || settings.quietHoursStart || '21:00';
    const quietEnd = pref?.quietHoursEnd || settings.quietHoursEnd || '08:00';
    const quietHoursActive = isInQuietHours(new Date(), quietStart, quietEnd, config.appTimezone);

    if (approved) {
      message.status = 'APPROVED';
      message.approverId = req.user?.id || 'STAFF';
      message.approverName = req.user?.name || 'Staff Approver';
      message.approvedAt = new Date().toISOString();
      if (editedContent) message.draftContent = editedContent;
      message.deliveryStatus = 'SIMULATED';
      message.deliveryAttemptCount += 1;
      message.isSimulated = true;
      message.updatedAt = new Date().toISOString();

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'PARENT_MESSAGE_APPROVED_SIMULATED',
        entityType: 'MessageApproval',
        entityId: message.id,
        details: { guardianContact: message.guardianContact, channel: message.channel, quietHoursActive },
        ipAddress: req.ip,
      });
    } else {
      message.status = 'REJECTED';
      message.deliveryError = rejectionReason || 'Rejected by coordinator review';
      message.updatedAt = new Date().toISOString();
    }

    return res.json({
      success: true,
      message,
      quietHoursActive,
      isSimulated: true,
      simulatedNotice: quietHoursActive
        ? `SIMULATED (QUIET HOURS ${quietStart}-${quietEnd}): Approved and queued safely.`
        : 'SIMULATED: Message processed via safe mock channel.',
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to update message approval');
    return res.status(500).json({ success: false, error: 'Database error updating message approval' });
  }
}

router.get('/messages', authenticate, requireRole(...ACADEMIC_READ_ROLES), listMessagesHandler);
router.post('/messages', authenticate, requireRole(...COORDINATOR_ROLES), createMessageHandler);
router.post('/messages/:id/approve', authenticate, requireRole(...COORDINATOR_ROLES), approveMessageHandler);

router.get('/communications', authenticate, requireRole(...ACADEMIC_READ_ROLES), listMessagesHandler);
router.post('/communications', authenticate, requireRole(...COORDINATOR_ROLES), createMessageHandler);
router.post('/communications/:id/approve', authenticate, requireRole(...COORDINATOR_ROLES), approveMessageHandler);

// ============================================================================
// 8. ACADEMIC ANALYTICS & CONSOLIDATED EXECUTIVE DASHBOARD
// ============================================================================

// GET /api/academic/analytics
router.get('/academic/analytics', authenticate, requireRole(...ACADEMIC_READ_ROLES), async (_req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    let students: any[] = [];
    let attRecords: any[] = [];
    let flags: any[] = [];
    let tasks: any[] = [];
    let messages: any[] = [];
    let classes: any[] = [];
    let isDb = false;

    if (prisma) {
      const [dbStudents, dbRecords, dbFlags, dbTasks, dbMessages, dbClasses] = await Promise.all([
        prisma.student.findMany({ select: { id: true } }),
        prisma.attendanceRecord.findMany({ select: { classId: true, status: true } }),
        prisma.engagementFlag.findMany({ select: { status: true } }),
        prisma.interventionTask.findMany({ select: { status: true } }),
        prisma.messageApproval.findMany({ select: { status: true } }),
        prisma.class.findMany({ include: { enrolments: { select: { studentId: true } } } }),
      ]);
      students = dbStudents;
      attRecords = dbRecords;
      flags = dbFlags;
      tasks = dbTasks;
      messages = dbMessages;
      classes = dbClasses;
      isDb = true;
    } else {
      students = store.getState().students;
      attRecords = store.getState().attendanceRecords;
      flags = store.getState().engagementFlags;
      tasks = store.getState().interventionTasks;
      messages = store.getState().messageApprovals;
      classes = store.getState().classes;
    }

    const totalStudents = students.length;
    const activeFlagsCount = flags.filter((f) => f.status === 'ACTIVE').length;
    const openTasksCount = tasks.filter((t) => t.status === 'OPEN').length;

    const classWise = classes.map((cls) => {
      const studentIds = new Set<string>();
      if (Array.isArray(cls.enrolments)) {
        cls.enrolments.forEach((e: any) => studentIds.add(e.studentId));
      } else {
        store
          .getState()
          .enrolments.filter((e) => e.classId === cls.id)
          .forEach((e) => studentIds.add(e.studentId));
      }

      const clsRecords = attRecords.filter((r) => r.classId === cls.id);
      let present = 0;
      let excused = 0;
      clsRecords.forEach((r) => {
        if (r.status === 'PRESENT' || r.status === 'LATE') present++;
        else if (r.status === 'EXCUSED') excused++;
      });

      const held = clsRecords.length;
      const effDenominator = held - excused;
      const rate = effDenominator > 0 ? Math.round(((present + excused) / effDenominator) * 1000) / 10 : held > 0 ? 100 : 0;

      return {
        classCode: cls.classCode,
        className: cls.name,
        enrolledCount: studentIds.size,
        recordsCount: held,
        attendancePercentage: Math.min(100, Math.max(0, rate)),
      };
    });

    let totalPresent = 0;
    let totalExcused = 0;
    attRecords.forEach((r) => {
      if (r.status === 'PRESENT' || r.status === 'LATE') totalPresent++;
      else if (r.status === 'EXCUSED') totalExcused++;
    });
    const totalHeld = attRecords.length;
    const overallAttendancePercent =
      totalHeld - totalExcused > 0
        ? Math.round(((totalPresent + totalExcused) / (totalHeld - totalExcused)) * 1000) / 10
        : totalHeld > 0
        ? 100
        : 0;

    return res.json({
      success: true,
      storage: {
        mode: isDb ? 'postgresql-prisma' : 'in-memory-demo',
        persistent: isDb,
      },
      metrics: {
        totalStudents,
        overallAttendancePercent: Math.min(100, overallAttendancePercent),
        attendanceFormula: '(present + excused) / (held - excused) * 100',
        activeFlagsCount,
        openTasksCount,
        classWise,
        outreachSummary: {
          total: messages.length,
          approved: messages.filter((m) => m.status === 'APPROVED').length,
          pending: messages.filter((m) => m.status === 'PENDING_APPROVAL').length,
          isSimulated: true,
        },
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to load academic analytics');
    return res.status(500).json({ success: false, error: 'Database error loading academic analytics' });
  }
});

// GET /api/dashboard & GET /api/dashboard/overview
async function dashboardOverviewHandler(_req: Request, res: Response) {
  const prisma = getPrisma();
  try {
    let leads: any[] = [];
    let counsellors: any[] = [];
    let students: any[] = [];
    let attRecords: any[] = [];
    let flags: any[] = [];
    let tasks: any[] = [];
    let messages: any[] = [];
    let isDb = false;

    if (prisma) {
      const [dbLeads, dbCounsellors, dbStudents, dbRecords, dbFlags, dbTasks, dbMessages, workloadGroups] =
        await Promise.all([
          prisma.lead.findMany({ select: { scoreCategory: true, stage: true } }),
          prisma.counsellor.findMany({ select: { id: true, name: true, maxWorkload: true, isAvailable: true } }),
          prisma.student.findMany({ select: { id: true } }),
          prisma.attendanceRecord.findMany({ select: { status: true } }),
          prisma.engagementFlag.findMany({ select: { studentId: true, status: true } }),
          prisma.interventionTask.findMany({ select: { status: true } }),
          prisma.messageApproval.findMany({ select: { status: true } }),
          prisma.lead.groupBy({
            by: ['assignedCounsellorId'],
            where: { assignedCounsellorId: { not: null }, stage: { notIn: ['Enrolled', 'Lost'] } },
            _count: { id: true },
          }),
        ]);

      const wlMap = new Map(
        workloadGroups.filter((g) => g.assignedCounsellorId).map((g) => [g.assignedCounsellorId!, g._count.id])
      );
      leads = dbLeads.map((l) => ({ ...l, stage: l.stage.replace(/_/g, ' ') }));
      counsellors = dbCounsellors.map((c) => ({ ...c, currentWorkload: wlMap.get(c.id) ?? 0 }));
      students = dbStudents;
      attRecords = dbRecords;
      flags = dbFlags;
      tasks = dbTasks;
      messages = dbMessages;
      isDb = true;
    } else {
      leads = store.getState().leads;
      counsellors = store.getState().counsellors;
      students = store.getState().students;
      attRecords = store.getState().attendanceRecords;
      flags = store.getState().engagementFlags;
      tasks = store.getState().interventionTasks;
      messages = store.getState().messageApprovals;
    }

    const totalEnquiries = leads.length;
    const hotLeads = leads.filter((l) => l.scoreCategory === 'HOT').length;
    const warmLeads = leads.filter((l) => l.scoreCategory === 'WARM').length;
    const coldLeads = leads.filter((l) => l.scoreCategory === 'COLD').length;
    const enrolled = leads.filter((l) => l.stage === 'Enrolled').length;
    const conversionRate = totalEnquiries > 0 ? Math.round((enrolled / totalEnquiries) * 1000) / 10 : 0;

    const counsellorPerformance = counsellors.map((c) => ({
      id: c.id,
      name: c.name,
      currentWorkload: c.currentWorkload || 0,
      maxWorkload: c.maxWorkload || 25,
      utilizationPercent: (c.maxWorkload || 25) > 0 ? Math.round(((c.currentWorkload || 0) / (c.maxWorkload || 25)) * 100) : 0,
      isAvailable: c.isAvailable,
    }));

    let totalPresent = 0;
    let totalExcused = 0;
    attRecords.forEach((r) => {
      if (r.status === 'PRESENT' || r.status === 'LATE') totalPresent++;
      else if (r.status === 'EXCUSED') totalExcused++;
    });
    const totalHeld = attRecords.length;
    const overallAttendancePercentage =
      totalHeld - totalExcused > 0
        ? Math.round(((totalPresent + totalExcused) / (totalHeld - totalExcused)) * 1000) / 10
        : totalHeld > 0
        ? 100
        : 0;

    const atRiskStudentCount = new Set(flags.filter((f) => f.status === 'ACTIVE').map((f) => f.studentId)).size;
    const pendingInterventionTasks = tasks.filter((t) => t.status === 'OPEN').length;

    return res.json({
      success: true,
      storage: {
        mode: isDb ? 'postgresql-prisma' : 'in-memory-demo',
        persistent: isDb,
      },
      dashboard: {
        admissions: {
          totalEnquiries,
          leadScoreDistribution: { hot: hotLeads, warm: warmLeads, cold: coldLeads },
          enrolledCount: enrolled,
          conversionRate,
          counsellorPerformance,
        },
        academics: {
          totalStudents: students.length,
          overallAttendancePercentage: Math.min(100, overallAttendancePercentage),
          atRiskStudentCount,
          pendingInterventionTasks,
          parentCommunicationStatus: {
            total: messages.length,
            approved: messages.filter((m) => m.status === 'APPROVED').length,
            pendingApproval: messages.filter((m) => m.status === 'PENDING_APPROVAL').length,
            rejected: messages.filter((m) => m.status === 'REJECTED').length,
            isSimulated: true,
            mode: isDb ? 'LIVE DB + SIMULATED CHANNELS' : 'DEMO MODE',
          },
        },
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to load dashboard overview');
    return res.status(500).json({ success: false, error: 'Database error loading overview dashboard' });
  }
}

router.get('/dashboard', authenticate, requireRole(...ACADEMIC_READ_ROLES), dashboardOverviewHandler);
router.get('/dashboard/overview', authenticate, requireRole(...ACADEMIC_READ_ROLES), dashboardOverviewHandler);

export default router;
