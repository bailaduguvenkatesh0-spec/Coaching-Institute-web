import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { logger } from '../logger.js';
import { recordAuditLog } from '../utils/audit.js';

const router = Router();
const EXAM_WRITE_ROLES = ['ADMIN', 'FACULTY', 'TEACHER', 'MANAGER', 'ACADEMIC_COORDINATOR'];

function calculateGrade(percentage: number, passingPercentage: number): { grade: string; status: string } {
  const status = percentage >= passingPercentage ? 'PASSED' : 'FAILED';
  if (percentage >= 90) return { grade: 'A+', status };
  if (percentage >= 80) return { grade: 'A', status };
  if (percentage >= 70) return { grade: 'B', status };
  if (percentage >= 60) return { grade: 'C', status };
  if (percentage >= 40) return { grade: 'D', status };
  return { grade: 'F', status };
}

const createExamSchema = z.object({
  title: z.string().trim().min(2, 'Exam title is required'),
  courseId: z.string().optional().nullable(),
  classId: z.string().optional().nullable(),
  examDate: z.string().min(1, 'Exam date is required'),
  totalMarks: z.coerce.number().positive('Total marks must be greater than 0').default(100),
  passingMarks: z.coerce.number().min(0, 'Passing marks cannot be negative').default(40),
});

// GET /api/exams - List all examinations with real pass analytics
router.get('/exams', authenticate, async (req: Request, res: Response) => {
  const { status, courseId } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (status) where.status = String(status);
      if (courseId) where.courseId = String(courseId);

      const [exams, allResults] = await Promise.all([
        prisma.examination.findMany({
          where,
          include: {
            course: { select: { id: true, title: true, courseCode: true } },
            class: { select: { id: true, name: true, classCode: true } },
            _count: { select: { results: true } },
          },
          orderBy: { examDate: 'desc' },
        }),
        prisma.examResult.findMany({ select: { status: true } }),
      ]);

      const totalResults = allResults.length;
      const passedResults = allResults.filter((r) => r.status === 'PASSED').length;
      const averagePassRate = totalResults > 0 ? Math.round((passedResults / totalResults) * 1000) / 10 : null;

      return res.json({
        success: true,
        count: exams.length,
        averagePassRate,
        exams: exams.map((e) => ({
          id: e.id,
          title: e.title,
          courseId: e.courseId,
          courseTitle: e.course?.title || 'General',
          courseCode: e.course?.courseCode || 'GEN',
          classId: e.classId,
          className: e.class?.name || 'All Batches',
          classCode: e.class?.classCode || 'ALL',
          examDate: e.examDate,
          totalMarks: e.totalMarks,
          passingMarks: e.passingMarks,
          status: e.status,
          resultsCount: e._count.results,
          createdAt: e.createdAt,
        })),
      });
    }

    return res.json({ success: true, count: 0, averagePassRate: null, exams: [] });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch exams from DB');
    return res.status(500).json({ success: false, error: 'Failed to fetch examinations' });
  }
});

// POST /api/exams - Create examination
router.post('/exams', authenticate, requireRole(...EXAM_WRITE_ROLES), async (req: Request, res: Response) => {
  const parsed = createExamSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Invalid exam specification', details: parsed.error.issues });
  }

  const { title, courseId, classId, examDate, totalMarks, passingMarks } = parsed.data;
  if (passingMarks > totalMarks) {
    return res.status(400).json({ success: false, error: 'Passing marks cannot exceed total marks' });
  }

  const prisma = getPrisma();
  try {
    if (!prisma) {
      return res.status(503).json({ success: false, error: 'Database connection required to schedule examinations.' });
    }

    const exam = await prisma.examination.create({
      data: {
        id: `exam-${Date.now()}`,
        title,
        courseId: courseId || null,
        classId: classId || null,
        examDate: new Date(examDate),
        totalMarks,
        passingMarks,
        status: 'SCHEDULED',
      },
    });

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'EXAM_SCHEDULED',
      entityType: 'Examination',
      entityId: exam.id,
      details: { title, totalMarks, passingMarks },
      ipAddress: req.ip,
    });

    return res.status(201).json({ success: true, exam });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to schedule exam');
    return res.status(500).json({ success: false, error: 'Failed to create examination record' });
  }
});

// GET /api/exams/student/:studentId - Get all exam results for a student
router.get('/exams/student/:studentId', authenticate, async (req: Request, res: Response) => {
  const { studentId } = req.params;
  const prisma = getPrisma();

  try {
    if (!prisma) {
      return res.json({ success: true, count: 0, results: [] });
    }

    const whereClause: any = {
      OR: [{ studentId }, { student: { studentIdNumber: studentId } }],
    };

    if (req.user?.role === 'STUDENT' || req.user?.role === 'PARENT') {
      whereClause.examination = { status: 'PUBLISHED' };
    }

    const results = await prisma.examResult.findMany({
      where: whereClause,
      include: {
        examination: {
          include: {
            course: { select: { title: true, courseCode: true } },
          },
        },
      },
      orderBy: { examination: { examDate: 'desc' } },
    });

    return res.json({
      success: true,
      count: results.length,
      results: results.map((r) => ({
        id: r.id,
        examTitle: r.examination.title,
        courseTitle: r.examination.course?.title || 'General',
        examDate: r.examination.examDate,
        totalMarks: r.examination.totalMarks,
        marksObtained: r.marksObtained,
        percentage: r.percentage,
        grade: r.grade,
        status: r.status,
        remarks: r.remarks,
      })),
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch student results');
    return res.status(500).json({ success: false, error: 'Failed to load student exam results' });
  }
});

// GET /api/exams/:id - Get exam details with all student results
router.get('/exams/:id', authenticate, async (req: Request, res: Response) => {
  const { id } = req.params;
  const prisma = getPrisma();

  try {
    if (!prisma) {
      return res.status(404).json({ success: false, error: 'Examination not found' });
    }

    const exam = await prisma.examination.findUnique({
      where: { id },
      include: {
        course: true,
        class: true,
        results: {
          include: {
            student: {
              select: { id: true, studentIdNumber: true, name: true, email: true },
            },
          },
          orderBy: { marksObtained: 'desc' },
        },
      },
    });

    if (!exam) {
      return res.status(404).json({ success: false, error: 'Examination not found' });
    }

    const totalAppeared = exam.results.length;
    const passedCount = exam.results.filter((r) => r.status === 'PASSED').length;
    const passRate = totalAppeared > 0 ? Math.round((passedCount / totalAppeared) * 100) : 0;
    const avgMarks =
      totalAppeared > 0
        ? Math.round((exam.results.reduce((acc, r) => acc + r.marksObtained, 0) / totalAppeared) * 10) / 10
        : 0;

    return res.json({
      success: true,
      exam: {
        ...exam,
        analytics: {
          totalAppeared,
          passedCount,
          failedCount: totalAppeared - passedCount,
          passRate,
          avgMarks,
        },
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch exam detail');
    return res.status(500).json({ success: false, error: 'Failed to fetch examination details' });
  }
});

// POST /api/exams/:id/marks - Bulk enter or update student marks
router.post('/exams/:id/marks', authenticate, requireRole(...EXAM_WRITE_ROLES), async (req: Request, res: Response) => {
  const { id: examId } = req.params;
  const { marks } = req.body;

  if (!Array.isArray(marks) || marks.length === 0) {
    return res.status(400).json({ success: false, error: 'marks array is required' });
  }

  const prisma = getPrisma();
  try {
    if (!prisma) {
      return res.status(503).json({ success: false, error: 'Database connection required to record marks' });
    }

    const exam = await prisma.examination.findUnique({ where: { id: examId } });
    if (!exam) {
      return res.status(404).json({ success: false, error: 'Examination not found' });
    }

    // Validate all mark entries within [0, exam.totalMarks]
    for (const m of marks) {
      const score = Number(m.marksObtained);
      if (!m.studentId || isNaN(score) || score < 0 || score > exam.totalMarks) {
        return res.status(400).json({
          success: false,
          error: `Invalid mark value '${m.marksObtained}' for student '${m.studentId}'. Must be between 0 and ${exam.totalMarks}.`,
        });
      }
    }

    const passingPercentage = (exam.passingMarks / exam.totalMarks) * 100;

    await prisma.$transaction(async (tx) => {
      for (const m of marks) {
        const marksObtained = Number(m.marksObtained);
        const percentage = Math.round((marksObtained / exam.totalMarks) * 1000) / 10;
        const { grade } = calculateGrade(percentage, passingPercentage);
        const status = marksObtained >= exam.passingMarks ? 'PASSED' : 'FAILED';

        await tx.examResult.upsert({
          where: { examId_studentId: { examId, studentId: m.studentId } },
          create: {
            id: `res-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            examId,
            studentId: m.studentId,
            marksObtained,
            percentage,
            grade,
            status,
            remarks: m.remarks || null,
          },
          update: {
            marksObtained,
            percentage,
            grade,
            status,
            remarks: m.remarks || null,
          },
        });
      }

      if (exam.status === 'SCHEDULED') {
        await tx.examination.update({ where: { id: examId }, data: { status: 'COMPLETED' } });
      }
    });

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'EXAM_MARKS_RECORDED',
      entityType: 'Examination',
      entityId: examId,
      details: { count: marks.length },
      ipAddress: req.ip,
    });

    return res.json({ success: true, message: `Successfully recorded ${marks.length} marks` });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to record exam marks');
    return res.status(500).json({ success: false, error: 'Failed to save marks to database' });
  }
});

// POST /api/exams/:id/publish - Publish examination results (prevent publishing empty results)
router.post('/exams/:id/publish', authenticate, requireRole(...EXAM_WRITE_ROLES), async (req: Request, res: Response) => {
  const { id } = req.params;
  const prisma = getPrisma();

  try {
    if (!prisma) {
      return res.status(503).json({ success: false, error: 'Database connection required to publish results' });
    }

    const exam = await prisma.examination.findUnique({
      where: { id },
      include: { _count: { select: { results: true } } },
    });
    if (!exam) return res.status(404).json({ success: false, error: 'Examination not found' });

    if (exam._count.results === 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot publish examination results before student marks have been recorded.',
      });
    }

    const updated = await prisma.examination.update({
      where: { id },
      data: { status: 'PUBLISHED' },
    });

    await recordAuditLog({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'EXAM_RESULTS_PUBLISHED',
      entityType: 'Examination',
      entityId: id,
      details: { resultsCount: exam._count.results },
      ipAddress: req.ip,
    });

    return res.json({ success: true, exam: updated });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to publish exam');
    return res.status(500).json({ success: false, error: 'Failed to publish examination results' });
  }
});

export default router;
