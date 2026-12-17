import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { store } from '../store/index.js';
import { logger } from '../logger.js';
import { recordAuditLog } from '../utils/audit.js';

const router = Router();

const createCourseSchema = z.object({
  courseCode: z.string().trim().min(2, 'Course code is required'),
  title: z.string().trim().min(2, 'Course title is required'),
  description: z.string().trim().optional().nullable(),
  duration: z.string().trim().optional().default('6 Months'),
  fee: z.coerce.number().min(0, 'Fee must be non-negative').default(45000),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).default('ACTIVE'),
  facultyId: z.string().optional().nullable(),
});

// GET /api/courses (List all courses with class count and student count)
router.get('/courses', authenticate, async (req: Request, res: Response) => {
  const prisma = getPrisma();

  try {
    if (prisma) {
      const courses = await prisma.course.findMany({
        include: {
          classes: true,
          _count: {
            select: { students: true, classes: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      return res.json({
        success: true,
        count: courses.length,
        courses: courses.map((c) => ({
          id: c.id,
          courseCode: c.courseCode,
          title: c.title,
          description: c.description,
          duration: c.duration || '6 Months',
          fee: c.fee || 0,
          status: c.status || 'ACTIVE',
          facultyId: c.facultyId,
          classesCount: c._count.classes,
          enrolledStudentsCount: c._count.students,
          createdAt: c.createdAt,
        })),
      });
    }

    const memCourses = store.getState().courses.map((c: any) => ({
      ...c,
      duration: c.duration || '6 Months',
      fee: c.fee || 45000,
      status: c.status || 'ACTIVE',
      classesCount: store.getState().classes.filter((cls) => cls.courseId === c.id).length,
      enrolledStudentsCount: 0,
    }));

    return res.json({ success: true, count: memCourses.length, courses: memCourses });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch courses');
    return res.status(500).json({ success: false, error: 'Failed to load courses from database' });
  }
});

// POST /api/courses (Create a course)
router.post(
  '/courses',
  authenticate,
  requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR'),
  async (req: Request, res: Response) => {
    const parsed = createCourseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid course details',
        details: parsed.error.issues,
      });
    }

    const { courseCode, title, description, duration, fee, status, facultyId } = parsed.data;
    const normalizedCode = courseCode.toUpperCase();
    const prisma = getPrisma();

    try {
      if (prisma) {
        const existing = await prisma.course.findUnique({ where: { courseCode: normalizedCode } });
        if (existing) {
          return res.status(409).json({ success: false, error: `Course code '${normalizedCode}' already exists` });
        }

        const course = await prisma.course.create({
          data: {
            id: `course-${Date.now()}`,
            courseCode: normalizedCode,
            title,
            description: description || null,
            duration,
            fee,
            status,
            facultyId: facultyId || null,
          },
        });

        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'COURSE_CREATED',
          entityType: 'Course',
          entityId: course.id,
          details: { courseCode: normalizedCode, title, fee },
          ipAddress: req.ip,
        });

        return res.status(201).json({ success: true, course });
      }

      const newCourse = {
        id: `course-${Date.now()}`,
        courseCode: normalizedCode,
        title,
        description: description || '',
        duration,
        fee,
        status,
        enrolledStudentsCount: 0,
        createdAt: new Date().toISOString(),
      };
      (store.getState().courses as any[]).unshift(newCourse);
      return res.status(201).json({ success: true, course: newCourse });
    } catch (err: any) {
      if (err.code === 'P2002') {
        return res.status(409).json({ success: false, error: `Course code '${normalizedCode}' already exists` });
      }
      logger.error({ err: err.message }, 'Failed to create course');
      return res.status(500).json({ success: false, error: 'Failed to create course in database' });
    }
  }
);

// PUT /api/courses/:id (Update course details)
router.put(
  '/courses/:id',
  authenticate,
  requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR'),
  async (req: Request, res: Response) => {
    const parsed = createCourseSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: 'Invalid course update payload', details: parsed.error.issues });
    }

    const prisma = getPrisma();
    try {
      if (prisma) {
        const existing = await prisma.course.findUnique({ where: { id: req.params.id } });
        if (!existing) return res.status(404).json({ success: false, error: 'Course not found' });

        const updated = await prisma.course.update({
          where: { id: existing.id },
          data: {
            title: parsed.data.title ?? existing.title,
            description: parsed.data.description !== undefined ? parsed.data.description : existing.description,
            duration: parsed.data.duration ?? existing.duration,
            fee: parsed.data.fee ?? existing.fee,
            status: parsed.data.status ?? existing.status,
            facultyId: parsed.data.facultyId !== undefined ? parsed.data.facultyId : existing.facultyId,
          },
        });

        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'COURSE_UPDATED',
          entityType: 'Course',
          entityId: updated.id,
          details: parsed.data,
          ipAddress: req.ip,
        });

        return res.json({ success: true, course: updated });
      }

      const idx = store.getState().courses.findIndex((c) => c.id === req.params.id);
      if (idx === -1) return res.status(404).json({ success: false, error: 'Course not found' });
      Object.assign(store.getState().courses[idx], parsed.data);
      return res.json({ success: true, course: store.getState().courses[idx] });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to update course' });
    }
  }
);

export default router;
