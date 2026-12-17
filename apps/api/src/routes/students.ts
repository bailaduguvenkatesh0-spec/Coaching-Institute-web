import { Router, Request, Response } from 'express';
import { getPrisma } from '../prisma.js';
import { store } from '../store/index.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { logger } from '../logger.js';
import { recordAuditLog } from '../utils/audit.js';
import { FeeStatus, StudentStatus } from '@prisma/client';
import { computeAttendanceMetrics, AttendanceStatus } from '@team-b/shared';

const router = Router();

const DIRECTORY_READ_ROLES = [
  'ADMIN',
  'MANAGER',
  'ACADEMIC_COORDINATOR',
  'FACULTY',
  'TEACHER',
  'COUNSELLOR',
  'ADMISSIONS_COUNSELLOR',
  'ACCOUNTANT',
];

const STUDENT_WRITE_ROLES = ['ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR'];

// GET /api/students/stats (Dynamic student & fee dashboard metrics)
router.get('/students/stats', authenticate, requireRole(...DIRECTORY_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const prisma = getPrisma();
    if (prisma) {
      const [
        total,
        active,
        inactive,
        completed,
        paid,
        partiallyPaid,
        pending,
        courses,
      ] = await Promise.all([
        prisma.student.count(),
        prisma.student.count({ where: { studentStatus: 'ACTIVE' } }),
        prisma.student.count({ where: { studentStatus: 'INACTIVE' } }),
        prisma.student.count({ where: { studentStatus: 'COMPLETED' } }),
        prisma.student.count({ where: { feeStatus: 'PAID' } }),
        prisma.student.count({ where: { feeStatus: 'PARTIALLY_PAID' } }),
        prisma.student.count({ where: { feeStatus: 'PENDING' } }),
        prisma.course.findMany({
          include: {
            _count: { select: { students: true } },
          },
        }),
      ]);

      const byCourse: Record<string, number> = {};
      for (const c of courses) {
        byCourse[c.title] = c._count.students;
      }

      return res.json({
        success: true,
        stats: { total, active, inactive, completed, paid, partiallyPaid, pending, byCourse },
      });
    }

    const memStudents = store.getState().students || [];
    const total = memStudents.length;
    return res.json({
      success: true,
      stats: {
        total,
        active: memStudents.filter((s) => (s.studentStatus || s.enrollmentStatus) === 'ACTIVE').length,
        inactive: memStudents.filter((s) => (s.studentStatus || s.enrollmentStatus) === 'INACTIVE').length,
        completed: memStudents.filter((s) => (s.studentStatus || s.enrollmentStatus) === 'COMPLETED').length,
        paid: memStudents.filter((s) => s.feeStatus === 'PAID').length,
        partiallyPaid: memStudents.filter((s) => s.feeStatus === 'PARTIALLY_PAID').length,
        pending: memStudents.filter((s) => !s.feeStatus || s.feeStatus === 'PENDING').length,
        byCourse: {},
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error calculating student stats');
    return res.status(500).json({ success: false, error: 'Failed to calculate student statistics' });
  }
});

// GET /api/students (List with pagination, search, and filters)
router.get('/students', authenticate, requireRole(...DIRECTORY_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt((req.query.page as string) || '1', 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt((req.query.limit as string) || '10', 10) || 10));
    const search = ((req.query.search as string) || '').trim();
    const courseId = ((req.query.courseId as string) || (req.query.course as string) || '').trim();
    const feeStatus = ((req.query.feeStatus as string) || '').trim();
    const studentStatus = ((req.query.studentStatus as string) || '').trim();

    const prisma = getPrisma();

    if (prisma) {
      const andClauses: any[] = [];

      if (search) {
        andClauses.push({
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { studentIdNumber: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
            { course: { title: { contains: search, mode: 'insensitive' } } },
          ],
        });
      }

      if (courseId) {
        andClauses.push({
          OR: [
            { courseId },
            { course: { id: courseId } },
            { course: { title: { equals: courseId, mode: 'insensitive' } } },
          ],
        });
      }

      if (feeStatus) andClauses.push({ feeStatus: feeStatus as FeeStatus });
      if (studentStatus) andClauses.push({ studentStatus: studentStatus as StudentStatus });

      const where = andClauses.length > 0 ? { AND: andClauses } : {};

      const [total, students] = await Promise.all([
        prisma.student.count({ where }),
        prisma.student.findMany({
          where,
          include: {
            course: { select: { id: true, courseCode: true, title: true } },
            guardians: { take: 1 },
            enrolments: { include: { class: true }, take: 1 },
            attendanceRecords: { select: { status: true, date: true } },
            _count: { select: { engagementFlags: { where: { status: 'ACTIVE' } } } },
          },
          orderBy: { studentIdNumber: 'asc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);

      const formatted = students.map((s: any) => {
        const metrics = computeAttendanceMetrics(
          s.id,
          (s.attendanceRecords || []).map((r: any) => ({ status: r.status as AttendanceStatus, date: r.date })),
          30
        );
        return {
          id: s.id,
          studentId: s.studentIdNumber || s.studentId,
          studentIdNumber: s.studentIdNumber,
          fullName: s.name || s.fullName,
          name: s.name,
          email: s.email,
          phone: s.phone,
          courseId: s.courseId,
          courseName: s.course?.title || 'Unassigned',
          course: s.course,
          class: s.enrolments?.[0]?.class || null,
          guardian: s.guardians?.[0] || null,
          attendancePercentage: metrics.attendancePercentage,
          activeFlagsCount: s._count?.engagementFlags ?? 0,
          admissionDate: s.admissionDate || s.createdAt,
          feeStatus: s.feeStatus || 'PENDING',
          studentStatus: s.studentStatus || 'ACTIVE',
          enrollmentStatus: s.enrollmentStatus || 'ACTIVE',
          isDemoData: s.isDemoData,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        };
      });

      return res.json({
        success: true,
        students: formatted,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      });
    }

    // In-memory test fallback
    let mem = [...(store.getState().students || [])];
    if (search) {
      const q = search.toLowerCase();
      mem = mem.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.email.toLowerCase().includes(q) ||
          s.studentIdNumber.toLowerCase().includes(q)
      );
    }

    const total = mem.length;
    const paginated = mem.slice((page - 1) * limit, page * limit).map((s) => {
      const guardian = store.getState().guardians.find((g) => g.studentId === s.id);
      const enrolment = store.getState().enrolments.find((e) => e.studentId === s.id);
      const targetClass = enrolment ? store.getState().classes.find((c) => c.id === enrolment.classId) : null;
      const attRecords = store.getState().attendanceRecords.filter((r) => r.studentId === s.id);
      const metrics = computeAttendanceMetrics(s.id, attRecords, 30);
      const activeFlags = store.getState().engagementFlags.filter((f) => f.studentId === s.id && f.status === 'ACTIVE');

      return {
        id: s.id,
        studentId: s.studentIdNumber,
        studentIdNumber: s.studentIdNumber,
        fullName: s.name,
        name: s.name,
        email: s.email,
        phone: s.phone || null,
        courseName: 'General Track',
        guardian: guardian || null,
        class: targetClass || null,
        attendancePercentage: metrics.attendancePercentage,
        activeFlagsCount: activeFlags.length,
        admissionDate: s.createdAt,
        feeStatus: s.feeStatus || 'PAID',
        studentStatus: s.studentStatus || 'ACTIVE',
        createdAt: s.createdAt,
      };
    });

    return res.json({
      success: true,
      students: paginated,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error in GET /api/students');
    return res.status(500).json({ success: false, error: 'Failed to fetch students' });
  }
});

// GET /api/students/:id (Single student profile)
router.get('/students/:id', authenticate, requireRole(...DIRECTORY_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const prisma = getPrisma();

    if (prisma) {
      const student = await prisma.student.findFirst({
        where: {
          OR: [{ id }, { studentIdNumber: id }, { studentId: id }],
        },
        include: {
          course: true,
          enrolments: { include: { class: true } },
          guardians: { include: { preference: true } },
          attendanceRecords: { orderBy: { date: 'desc' } },
          assessmentRecords: { orderBy: { assessmentDate: 'desc' } },
          engagementFlags: { orderBy: { createdAt: 'desc' } },
          interventionTasks: { orderBy: { createdAt: 'desc' } },
          fees: { include: { payments: true } },
          examResults: { include: { examination: true } },
        },
      });

      if (!student) {
        return res.status(404).json({ success: false, error: 'Student not found' });
      }

      const metrics = computeAttendanceMetrics(
        student.id,
        student.attendanceRecords.map((r) => ({ status: r.status as AttendanceStatus, date: r.date })),
        30
      );

      const guardian = student.guardians[0] || null;
      const targetClass = student.enrolments[0]?.class || null;

      return res.json({
        success: true,
        student: {
          ...student,
          studentId: student.studentIdNumber || student.studentId,
          fullName: student.name,
          courseName: student.course?.title || 'Unassigned',
          metrics,
          guardian: guardian ? { ...guardian, preference: guardian.preference } : null,
          class: targetClass,
        },
      });
    }

    // In-memory test path
    const mem = store.getState().students.find((s) => s.id === id || s.studentIdNumber === id);
    if (!mem) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    const attRecords = store
      .getState()
      .attendanceRecords.filter((r) => r.studentId === mem.id)
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const metrics = computeAttendanceMetrics(mem.id, attRecords, 30);
    const guardian = store.getState().guardians.find((g) => g.studentId === mem.id);
    const pref = guardian ? store.getState().guardianPreferences.find((p) => p.guardianId === guardian.id) : null;
    const enrolment = store.getState().enrolments.find((e) => e.studentId === mem.id);
    const targetClass = enrolment ? store.getState().classes.find((c) => c.id === enrolment.classId) : null;
    const flags = store.getState().engagementFlags.filter((f) => f.studentId === mem.id);
    const tasks = store.getState().interventionTasks.filter((t) => t.studentId === mem.id);
    const assessmentRecords = store
      .getState()
      .assessmentRecords.filter((r) => r.studentId === mem.id)
      .sort((a, b) => new Date(b.assessmentDate).getTime() - new Date(a.assessmentDate).getTime());

    return res.json({
      success: true,
      student: {
        ...mem,
        studentId: mem.studentIdNumber,
        fullName: mem.name,
        courseName: 'General Track',
        admissionDate: mem.createdAt,
        feeStatus: mem.feeStatus || 'PAID',
        studentStatus: mem.studentStatus || 'ACTIVE',
        metrics,
        guardian: guardian ? { ...guardian, preference: pref } : null,
        class: targetClass,
        attendanceRecords: attRecords,
        assessmentRecords,
        engagementFlags: flags,
        tasks,
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error in GET /api/students/:id');
    return res.status(500).json({ success: false, error: 'Failed to retrieve student profile' });
  }
});

// POST /api/students (Add new student)
router.post(
  '/students',
  authenticate,
  requireRole(...STUDENT_WRITE_ROLES),
  async (req: Request, res: Response) => {
    try {
      const {
        fullName,
        name,
        email,
        phone,
        courseId,
        feeStatus = 'PENDING',
        studentStatus = 'ACTIVE',
        admissionDate,
      } = req.body;

      const studentName = (fullName || name || '').trim();
      if (!studentName || studentName.length < 2) {
        return res.status(400).json({ success: false, error: 'Student name (min 2 chars) is required' });
      }
      if (!email || !String(email).includes('@')) {
        return res.status(400).json({ success: false, error: 'Valid email is required' });
      }

      const normalizedEmail = String(email).toLowerCase().trim();
      const prisma = getPrisma();

      if (prisma) {
        const newStudent = await prisma.$transaction(async (tx) => {
          let courseRecord: any = null;
          if (courseId) {
            courseRecord = await tx.course.findUnique({ where: { id: courseId } });
            if (!courseRecord) {
              throw Object.assign(new Error('Selected course does not exist'), { statusCode: 400 });
            }
          }

          const allStudentIds = await tx.student.findMany({ select: { studentIdNumber: true } });
          let maxNum = 100;
          for (const s of allStudentIds) {
            const m = /^STU(\d+)$/i.exec(s.studentIdNumber || '');
            if (m) {
              const n = parseInt(m[1], 10);
              if (n > maxNum) maxNum = n;
            }
          }
          const nextId = `STU${String(maxNum + 1).padStart(3, '0')}`;

          const created = await tx.student.create({
            data: {
              studentIdNumber: nextId,
              studentId: nextId,
              name: studentName,
              fullName: studentName,
              email: normalizedEmail,
              phone: phone ? String(phone).trim() : null,
              courseId: courseId || null,
              feeStatus: feeStatus as FeeStatus,
              studentStatus: studentStatus as StudentStatus,
              enrollmentStatus: studentStatus,
              admissionDate: admissionDate ? new Date(admissionDate) : new Date(),
              isDemoData: false,
            },
            include: { course: true },
          });

          if (courseRecord && courseRecord.fee > 0) {
            await tx.fee.create({
              data: {
                studentId: created.id,
                courseId: courseRecord.id,
                totalAmount: courseRecord.fee,
                paidAmount: 0,
                balanceAmount: courseRecord.fee,
                status: 'PENDING',
              },
            });
          }

          await tx.auditLog.create({
            data: {
              userId: req.user?.id || null,
              userEmail: req.user?.email || null,
              action: 'STUDENT_CREATED',
              entityType: 'Student',
              entityId: created.id,
              details: { studentIdNumber: nextId, name: studentName, email: normalizedEmail },
              ipAddress: req.ip || null,
            },
          });

          return created;
        });

        return res.status(201).json({
          success: true,
          student: newStudent,
          message: 'Student record created successfully',
        });
      }

      // In-memory test path
      const nextId = `STU${String(store.getState().students.length + 1).padStart(3, '0')}`;
      const newStudent = {
        id: `stu-${Date.now()}`,
        studentIdNumber: nextId,
        studentId: nextId,
        name: studentName,
        fullName: studentName,
        email: normalizedEmail,
        phone: phone ? String(phone).trim() : null,
        courseId: courseId || null,
        feeStatus,
        studentStatus,
        enrollmentStatus: studentStatus,
        admissionDate: admissionDate || new Date().toISOString(),
        isDemoData: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.getState().students.unshift(newStudent);

      return res.status(201).json({
        success: true,
        student: newStudent,
        message: 'Student record created successfully',
      });
    } catch (err: any) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ success: false, error: err.message });
      }
      if (err.code === 'P2002') {
        return res.status(409).json({ success: false, error: 'A student with this email or ID already exists' });
      }
      logger.error({ err: err.message }, 'Error in POST /api/students');
      return res.status(500).json({ success: false, error: 'Failed to create student record' });
    }
  }
);

// PUT /api/students/:id (Update student)
router.put(
  '/students/:id',
  authenticate,
  requireRole(...STUDENT_WRITE_ROLES),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const {
        fullName,
        name,
        email,
        phone,
        courseId,
        feeStatus,
        studentStatus,
        admissionDate,
      } = req.body;

      const prisma = getPrisma();
      if (prisma) {
        const existing = await prisma.student.findUnique({ where: { id } });
        if (!existing) {
          return res.status(404).json({ success: false, error: 'Student not found' });
        }

        const updateData: any = {};
        if (fullName || name) {
          const n = String(fullName || name).trim();
          updateData.name = n;
          updateData.fullName = n;
        }
        if (email) updateData.email = String(email).toLowerCase().trim();
        if (phone !== undefined) updateData.phone = phone ? String(phone).trim() : null;
        if (courseId !== undefined) updateData.courseId = courseId || null;
        if (feeStatus) updateData.feeStatus = feeStatus as FeeStatus;
        if (studentStatus) {
          updateData.studentStatus = studentStatus as StudentStatus;
          updateData.enrollmentStatus = studentStatus;
        }
        if (admissionDate) updateData.admissionDate = new Date(admissionDate);

        const updated = await prisma.student.update({
          where: { id },
          data: updateData,
          include: { course: true },
        });

        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'STUDENT_UPDATED',
          entityType: 'Student',
          entityId: updated.id,
          details: { studentIdNumber: updated.studentIdNumber },
          ipAddress: req.ip,
        });

        return res.json({
          success: true,
          student: updated,
          message: 'Student updated successfully',
        });
      }

      const idx = store.getState().students.findIndex((s) => s.id === id || s.studentIdNumber === id);
      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'Student not found' });
      }
      store.getState().students[idx] = {
        ...store.getState().students[idx],
        ...(fullName || name ? { name: fullName || name, fullName: fullName || name } : {}),
        ...(email ? { email: String(email).toLowerCase().trim() } : {}),
        ...(phone !== undefined ? { phone } : {}),
        ...(courseId !== undefined ? { courseId } : {}),
        ...(feeStatus ? { feeStatus } : {}),
        ...(studentStatus ? { studentStatus, enrollmentStatus: studentStatus } : {}),
        updatedAt: new Date().toISOString(),
      };
      return res.json({ success: true, student: store.getState().students[idx], message: 'Student updated successfully' });
    } catch (err: any) {
      if (err.code === 'P2002') {
        return res.status(409).json({ success: false, error: 'Another student already uses this email' });
      }
      logger.error({ err: err.message }, 'Error in PUT /api/students/:id');
      return res.status(500).json({ success: false, error: 'Failed to update student record' });
    }
  }
);

// DELETE /api/students/:id (Deactivate by default, hard delete for ADMIN with ?hard=true)
router.delete(
  '/students/:id',
  authenticate,
  requireRole(...STUDENT_WRITE_ROLES),
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const isHardDelete = req.query.hard === 'true';

    if (isHardDelete && req.user?.role !== 'ADMIN') {
      return res.status(403).json({ success: false, error: 'Only ADMIN may permanently delete student records.' });
    }

    const prisma = getPrisma();
    try {
      if (prisma) {
        const existing = await prisma.student.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ success: false, error: 'Student not found' });

        if (isHardDelete) {
          await prisma.student.delete({ where: { id } });
          await recordAuditLog({
            userId: req.user?.id,
            userEmail: req.user?.email,
            action: 'STUDENT_DELETED',
            entityType: 'Student',
            entityId: id,
            details: { studentIdNumber: existing.studentIdNumber },
            ipAddress: req.ip,
          });
          return res.json({ success: true, message: 'Student deleted permanently' });
        }

        const updated = await prisma.student.update({
          where: { id },
          data: { studentStatus: 'INACTIVE', enrollmentStatus: 'SUSPENDED' },
        });
        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'STUDENT_DEACTIVATED',
          entityType: 'Student',
          entityId: id,
          details: { studentIdNumber: existing.studentIdNumber },
          ipAddress: req.ip,
        });
        return res.json({ success: true, student: updated, message: 'Student deactivated successfully' });
      }

      const idx = store.getState().students.findIndex((s) => s.id === id);
      if (idx === -1) return res.status(404).json({ success: false, error: 'Student not found' });
      if (isHardDelete) {
        store.getState().students.splice(idx, 1);
        return res.json({ success: true, message: 'Student deleted permanently' });
      }
      store.getState().students[idx].studentStatus = 'INACTIVE';
      return res.json({ success: true, student: store.getState().students[idx], message: 'Student deactivated successfully' });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'Failed to deactivate student' });
    }
  }
);

// ==========================================
// STUDENT & PARENT SELF-SERVICE PORTALS (WITH OWNERSHIP CHECKS)
// ==========================================

async function loadPortalStudentData(studentIdParam: string | undefined, req: Request) {
  const prisma = getPrisma();
  const role = req.user?.role;

  if (prisma) {
    let student: any = null;

    if (role === 'STUDENT') {
      // Strictly isolate to the logged-in student's own email
      student = await prisma.student.findFirst({
        where: { email: req.user?.email?.toLowerCase() },
        include: {
          course: true,
          enrolments: { include: { class: true } },
          guardians: { include: { preference: true } },
          attendanceRecords: { orderBy: { date: 'desc' } },
          fees: { include: { payments: { orderBy: { paymentDate: 'desc' } } } },
          examResults: { include: { examination: true }, orderBy: { createdAt: 'desc' } },
          weeklySummaries: { orderBy: { createdAt: 'desc' }, take: 5 },
          engagementFlags: { where: { status: 'ACTIVE' } },
        },
      });
    } else if (role === 'PARENT') {
      // Strictly isolate to wards whose guardian matches the logged-in parent's email
      const guardian = await prisma.guardian.findFirst({
        where: { email: req.user?.email?.toLowerCase() },
        include: {
          student: {
            include: {
              course: true,
              enrolments: { include: { class: true } },
              guardians: { include: { preference: true } },
              attendanceRecords: { orderBy: { date: 'desc' } },
              fees: { include: { payments: { orderBy: { paymentDate: 'desc' } } } },
              examResults: { include: { examination: true }, orderBy: { createdAt: 'desc' } },
              weeklySummaries: { orderBy: { createdAt: 'desc' }, take: 5 },
              engagementFlags: { where: { status: 'ACTIVE' } },
            },
          },
        },
      });
      student = guardian?.student || null;
    } else {
      // Staff / Admin preview mode
      student = await prisma.student.findFirst({
        where: studentIdParam
          ? { OR: [{ id: studentIdParam }, { studentIdNumber: studentIdParam }] }
          : undefined,
        include: {
          course: true,
          enrolments: { include: { class: true } },
          guardians: { include: { preference: true } },
          attendanceRecords: { orderBy: { date: 'desc' } },
          fees: { include: { payments: { orderBy: { paymentDate: 'desc' } } } },
          examResults: { include: { examination: true }, orderBy: { createdAt: 'desc' } },
          weeklySummaries: { orderBy: { createdAt: 'desc' }, take: 5 },
          engagementFlags: { where: { status: 'ACTIVE' } },
        },
        orderBy: { studentIdNumber: 'asc' },
      });
    }

    if (!student) return null;

    const metrics = computeAttendanceMetrics(
      student.id,
      student.attendanceRecords.map((r: any) => ({ status: r.status as AttendanceStatus, date: r.date })),
      30
    );

    const communications = await prisma.communicationLog.findMany({
      where: { studentId: student.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    const totalExpected = student.fees.reduce((acc: number, f: any) => acc + f.totalAmount, 0);
    const totalPaid = student.fees.reduce((acc: number, f: any) => acc + f.paidAmount, 0);
    const totalBalance = Math.max(0, totalExpected - totalPaid);

    const publishedResults = student.examResults.filter(
      (r: any) => r.examination?.status === 'PUBLISHED' || role !== 'STUDENT'
    );

    return {
      student: {
        id: student.id,
        studentIdNumber: student.studentIdNumber,
        name: student.name,
        email: student.email,
        phone: student.phone,
        courseName: student.course?.title || 'Unassigned',
        batch: student.enrolments?.[0]?.class || null,
        feeStatus: student.feeStatus,
        studentStatus: student.studentStatus,
      },
      attendance: metrics,
      fees: {
        totalExpected,
        totalPaid,
        totalBalance,
        feeStatus: student.feeStatus,
        records: student.fees,
      },
      examResults: publishedResults.map((r: any) => ({
        id: r.id,
        examTitle: r.examination?.title || 'Assessment',
        examDate: r.examination?.examDate || r.createdAt,
        totalMarks: r.examination?.totalMarks || 100,
        marksObtained: r.marksObtained,
        percentage: r.percentage,
        grade: r.grade,
        status: r.status,
      })),
      weeklySummaries: student.weeklySummaries,
      activeFlags: student.engagementFlags,
      communications,
    };
  }

  // In-memory test path
  const memStudents = store.getState().students;
  let target = studentIdParam
    ? memStudents.find((s) => s.id === studentIdParam || s.studentIdNumber === studentIdParam)
    : memStudents[0];
  if (role === 'STUDENT') {
    target = memStudents.find((s) => s.email.toLowerCase() === req.user?.email?.toLowerCase());
  } else if (role === 'PARENT') {
    const guardian = store.getState().guardians.find((g) => g.email.toLowerCase() === req.user?.email?.toLowerCase());
    target = guardian ? memStudents.find((s) => s.id === guardian.studentId) : undefined;
  }
  if (!target) return null;

  const att = store.getState().attendanceRecords.filter((r) => r.studentId === target.id);
  return {
    student: {
      id: target.id,
      studentIdNumber: target.studentIdNumber,
      name: target.name,
      email: target.email,
      phone: target.phone,
      courseName: 'General Track',
      batch: null,
      feeStatus: target.feeStatus || 'PENDING',
      studentStatus: target.studentStatus || 'ACTIVE',
    },
    attendance: computeAttendanceMetrics(target.id, att, 30),
    fees: { totalExpected: 0, totalPaid: 0, totalBalance: 0, feeStatus: target.feeStatus || 'PENDING', records: [] },
    examResults: [],
    weeklySummaries: store.getState().weeklySummaries.filter((w) => w.studentId === target.id),
    activeFlags: store.getState().engagementFlags.filter((f) => f.studentId === target.id && f.status === 'ACTIVE'),
    communications: store.getState().communicationLogs.filter((c) => c.studentId === target.id),
  };
}

router.get('/portal/student/:studentId?', authenticate, async (req: Request, res: Response) => {
  try {
    const data = await loadPortalStudentData(req.params.studentId, req);
    if (!data) {
      return res.status(404).json({ success: false, error: 'Linked student record not found for your account.' });
    }
    return res.json({ success: true, ...data });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error loading student portal');
    return res.status(500).json({ success: false, error: 'Failed to load student portal data' });
  }
});

router.get('/portal/parent/:studentId?', authenticate, async (req: Request, res: Response) => {
  try {
    const data = await loadPortalStudentData(req.params.studentId, req);
    if (!data) {
      return res.status(404).json({ success: false, error: 'No linked student ward found for your guardian account.' });
    }
    return res.json({ success: true, ...data });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error loading parent portal');
    return res.status(500).json({ success: false, error: 'Failed to load parent portal data' });
  }
});

export default router;
