import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { store } from '../store/index.js';
import { logger } from '../logger.js';
import { recordAuditLog } from '../utils/audit.js';

const router = Router();

const createBatchSchema = z.object({
  classCode: z.string().trim().min(2, 'Batch code is required'),
  name: z.string().trim().min(2, 'Batch name is required'),
  courseId: z.string().min(1, 'Course ID is required'),
  teacherId: z.string().optional().nullable(),
  schedule: z.string().trim().optional().default('Mon-Fri 09:00 - 12:30'),
  maxCapacity: z.coerce.number().int().positive('Max capacity must be positive').default(40),
  status: z.enum(['ACTIVE', 'INACTIVE', 'COMPLETED']).default('ACTIVE'),
});

// GET /api/batches (List all batches/classes)
router.get('/batches', authenticate, async (req: Request, res: Response) => {
  const prisma = getPrisma();

  try {
    if (prisma) {
      const batches = await prisma.class.findMany({
        include: {
          course: true,
          enrolments: {
            include: {
              student: {
                select: { id: true, studentIdNumber: true, name: true, email: true, feeStatus: true, studentStatus: true },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      return res.json({
        success: true,
        count: batches.length,
        batches: batches.map((b) => ({
          id: b.id,
          classCode: b.classCode,
          name: b.name,
          courseId: b.courseId,
          courseName: b.course?.title || 'Unassigned',
          teacherId: b.teacherId,
          schedule: b.schedule || 'Mon-Fri 09:00 - 12:30',
          maxCapacity: b.maxCapacity || 40,
          enrolledCount: b.enrolments.length,
          status: b.status || 'ACTIVE',
          startDate: b.startDate,
          endDate: b.endDate,
          students: b.enrolments.map((e) => e.student),
          createdAt: b.createdAt,
        })),
      });
    }

    const memClasses = store.getState().classes.map((c) => {
      const course = store.getState().courses.find((crs) => crs.id === c.courseId);
      const enrolled = store.getState().enrolments.filter((e) => e.classId === c.id);
      return {
        ...c,
        courseName: course?.title || 'General Track',
        enrolledCount: enrolled.length,
        maxCapacity: 40,
        status: 'ACTIVE',
        students: enrolled
          .map((e) => store.getState().students.find((s) => s.id === e.studentId))
          .filter(Boolean),
      };
    });

    return res.json({ success: true, count: memClasses.length, batches: memClasses });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch batches');
    return res.status(500).json({ success: false, error: 'Failed to load academic batches from database' });
  }
});

// POST /api/batches (Create a batch/class)
router.post(
  '/batches',
  authenticate,
  requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR'),
  async (req: Request, res: Response) => {
    const parsed = createBatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid batch payload',
        details: parsed.error.issues,
      });
    }

    const { classCode, name, courseId, teacherId, schedule, maxCapacity, status } = parsed.data;
    const normalizedCode = classCode.toUpperCase();
    const prisma = getPrisma();

    try {
      if (prisma) {
        const [existing, course] = await Promise.all([
          prisma.class.findUnique({ where: { classCode: normalizedCode } }),
          prisma.course.findUnique({ where: { id: courseId } }),
        ]);
        if (existing) {
          return res.status(409).json({ success: false, error: `Batch code '${normalizedCode}' already exists` });
        }
        if (!course) {
          return res.status(400).json({ success: false, error: 'Selected course does not exist' });
        }

        const batch = await prisma.class.create({
          data: {
            id: `class-${Date.now()}`,
            classCode: normalizedCode,
            name,
            courseId,
            teacherId: teacherId || null,
            schedule,
            maxCapacity,
            status,
          },
          include: { course: true },
        });

        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'BATCH_CREATED',
          entityType: 'Class',
          entityId: batch.id,
          details: { classCode: normalizedCode, name, courseId },
          ipAddress: req.ip,
        });

        return res.status(201).json({ success: true, batch });
      }

      const newBatch = {
        id: `class-${Date.now()}`,
        classCode: normalizedCode,
        name,
        courseId,
        teacherId: teacherId || 'u-teacher-01',
        schedule,
        maxCapacity,
        status,
        enrolledCount: 0,
        createdAt: new Date().toISOString(),
      };
      store.getState().classes.push(newBatch as any);
      return res.status(201).json({ success: true, batch: newBatch });
    } catch (err: any) {
      if (err.code === 'P2002') {
        return res.status(409).json({ success: false, error: `Batch code '${normalizedCode}' already exists` });
      }
      logger.error({ err: err.message }, 'Failed to create batch');
      return res.status(500).json({ success: false, error: 'Failed to create batch' });
    }
  }
);

// POST /api/batches/:id/enroll (Enroll student into batch with capacity check)
router.post(
  '/batches/:id/enroll',
  authenticate,
  requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR', 'FACULTY', 'TEACHER'),
  async (req: Request, res: Response) => {
    const { id: classId } = req.params;
    const { studentId } = req.body;

    if (!studentId) {
      return res.status(400).json({ success: false, error: 'studentId is required' });
    }

    const prisma = getPrisma();
    try {
      if (prisma) {
        const [batch, student] = await Promise.all([
          prisma.class.findUnique({ where: { id: classId }, include: { _count: { select: { enrolments: true } } } }),
          prisma.student.findUnique({ where: { id: studentId } }),
        ]);

        if (!batch) return res.status(404).json({ success: false, error: 'Batch not found' });
        if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

        const alreadyEnrolled = await prisma.enrolment.findUnique({
          where: { studentId_classId: { studentId, classId } },
        });

        if (!alreadyEnrolled && batch._count.enrolments >= batch.maxCapacity) {
          return res.status(400).json({
            success: false,
            error: `Batch '${batch.name}' is at full capacity (${batch._count.enrolments}/${batch.maxCapacity}).`,
          });
        }

        const enrolment = await prisma.enrolment.upsert({
          where: { studentId_classId: { studentId, classId } },
          update: { status: 'ACTIVE' },
          create: {
            id: `enr-${studentId}-${classId}`,
            studentId,
            classId,
            status: 'ACTIVE',
          },
        });

        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'STUDENT_ENROLLED_IN_BATCH',
          entityType: 'Enrolment',
          entityId: enrolment.id,
          details: { studentId, classId, classCode: batch.classCode },
          ipAddress: req.ip,
        });

        return res.json({ success: true, message: 'Student enrolled into batch successfully', enrolment });
      }

      const existing = store.getState().enrolments.find((e) => e.studentId === studentId && e.classId === classId);
      if (!existing) {
        store.getState().enrolments.push({
          id: `enr-${Date.now()}`,
          studentId,
          classId,
          status: 'ACTIVE',
          enrolledAt: new Date().toISOString(),
        });
      }

      return res.json({ success: true, message: 'Student enrolled into batch successfully' });
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to enroll student in batch');
      return res.status(500).json({ success: false, error: 'Failed to enroll student into batch' });
    }
  }
);

export default router;
