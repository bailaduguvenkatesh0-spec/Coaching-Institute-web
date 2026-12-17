import { Router, Request, Response } from 'express';
import { createStaffSchema, updateStaffSchema, StaffItem } from '@team-b/shared';
import { getPrisma } from '../prisma.js';
import { store } from '../store/index.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { logger } from '../logger.js';
import { recordAuditLog } from '../utils/audit.js';
import { randomUUID } from 'crypto';

const router = Router();
const STAFF_READ_ROLES = ['ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR', 'COUNSELLOR', 'ADMISSIONS_COUNSELLOR', 'FACULTY', 'TEACHER', 'ACCOUNTANT'];

// GET /api/staff/stats (Dynamic metrics)
router.get('/staff/stats', authenticate, requireRole(...STAFF_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const prisma = getPrisma();
    const staffList: any[] = prisma
      ? await prisma.staff.findMany()
      : store.staff || [];

    const total = staffList.length;
    const active = staffList.filter((s) => s.employmentStatus === 'ACTIVE').length;
    const inactive = staffList.filter((s) => s.employmentStatus !== 'ACTIVE').length;

    const byDepartment: Record<string, number> = {};
    for (const s of staffList) {
      const dept = s.department || 'Unassigned';
      byDepartment[dept] = (byDepartment[dept] || 0) + 1;
    }

    return res.json({
      success: true,
      data: {
        total,
        active,
        inactive,
        byDepartment,
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error calculating staff stats');
    return res.status(500).json({ success: false, error: 'Failed to calculate staff statistics' });
  }
});

// GET /api/staff (List with search and filters)
router.get('/staff', authenticate, requireRole(...STAFF_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const { search, department, status, designation } = req.query;
    const prisma = getPrisma();
    let staffList: any[] = [];

    if (prisma) {
      const where: any = {};
      if (department && typeof department === 'string' && department !== 'ALL') {
        if (department.trim().toLowerCase() === 'unassigned') {
          where.department = null;
        } else {
          where.department = { equals: department.trim(), mode: 'insensitive' };
        }
      }
      if (designation && typeof designation === 'string' && designation !== 'ALL') {
        where.designation = { contains: designation.trim(), mode: 'insensitive' };
      }
      if (status && typeof status === 'string' && status !== 'ALL') {
        where.employmentStatus = status.trim().toUpperCase();
      }
      if (search && typeof search === 'string' && search.trim()) {
        const q = search.trim();
        where.OR = [
          { fullName: { contains: q, mode: 'insensitive' } },
          { staffId: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { designation: { contains: q, mode: 'insensitive' } },
        ];
      }

      staffList = await prisma.staff.findMany({
        where,
        orderBy: { staffId: 'asc' },
      });
    } else {
      staffList = [...(store.staff || [])];
      if (search && typeof search === 'string') {
        const q = search.trim().toLowerCase();
        staffList = staffList.filter(
          (s) =>
            (s.fullName && s.fullName.toLowerCase().includes(q)) ||
            (s.staffId && s.staffId.toLowerCase().includes(q)) ||
            (s.email && s.email.toLowerCase().includes(q)) ||
            (s.designation && s.designation.toLowerCase().includes(q))
        );
      }
      if (department && typeof department === 'string' && department !== 'ALL') {
        staffList = staffList.filter(
          (s) => (s.department || 'Unassigned').toLowerCase() === department.trim().toLowerCase()
        );
      }
      if (designation && typeof designation === 'string' && designation !== 'ALL') {
        staffList = staffList.filter(
          (s) => (s.designation || '').toLowerCase().includes(designation.trim().toLowerCase())
        );
      }
      if (status && typeof status === 'string' && status !== 'ALL') {
        staffList = staffList.filter(
          (s) => s.employmentStatus.toUpperCase() === status.trim().toUpperCase()
        );
      }
    }

    return res.json({
      success: true,
      count: staffList.length,
      data: staffList,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error fetching staff records');
    return res.status(500).json({ success: false, error: 'Failed to fetch staff members' });
  }
});

// GET /api/staff/:id (Single profile)
router.get('/staff/:id', authenticate, requireRole(...STAFF_READ_ROLES), async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const prisma = getPrisma();
    const member = prisma
      ? await prisma.staff.findFirst({ where: { OR: [{ id }, { staffId: id }] } })
      : store.staff.find((s) => s.id === id || s.staffId === id);

    if (!member) {
      return res.status(404).json({ success: false, error: 'Staff member not found' });
    }

    return res.json({ success: true, data: member });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error fetching staff profile');
    return res.status(500).json({ success: false, error: 'Failed to retrieve staff member' });
  }
});

// POST /api/staff (Create new staff member - Admin only)
router.post('/staff', authenticate, requireRole('ADMIN'), async (req: Request, res: Response) => {
  const parsed = createStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Validation failed',
      details: parsed.error.issues,
    });
  }

  const data = parsed.data;
  const staffId = data.staffId.trim().toUpperCase();
  const normalizedEmail = data.email ? data.email.trim().toLowerCase() : null;

  try {
    const prisma = getPrisma();

    if (prisma) {
      const existing = await prisma.staff.findUnique({ where: { staffId } });
      if (existing) {
        return res.status(409).json({
          success: false,
          error: `Staff member with ID '${staffId}' already exists`,
        });
      }
      if (normalizedEmail) {
        const emailExisting = await prisma.staff.findUnique({ where: { email: normalizedEmail } });
        if (emailExisting) {
          return res.status(409).json({
            success: false,
            error: `Staff member with email '${normalizedEmail}' already exists`,
          });
        }
      }

      const created = await prisma.staff.create({
        data: {
          id: randomUUID(),
          staffId,
          fullName: data.fullName.trim(),
          email: normalizedEmail,
          phone: data.phone ? data.phone.trim() : null,
          designation: data.designation ? data.designation.trim() : null,
          department: data.department ? data.department.trim() : null,
          joiningDate: data.joiningDate ? new Date(data.joiningDate) : null,
          employmentStatus: data.employmentStatus as any,
        },
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'STAFF_CREATED',
        entityType: 'Staff',
        entityId: created.id,
        details: { staffId: created.staffId, fullName: created.fullName },
        ipAddress: req.ip,
      });

      return res.status(201).json({ success: true, data: created });
    }

    // In-memory test path
    const inMemoryExisting = store.staff.find((s) => s.staffId.toUpperCase() === staffId);
    if (inMemoryExisting) {
      return res.status(409).json({
        success: false,
        error: `Staff member with ID '${staffId}' already exists`,
      });
    }

    const newRecord: StaffItem = {
      id: randomUUID(),
      staffId,
      fullName: data.fullName.trim(),
      email: normalizedEmail,
      phone: data.phone ? data.phone.trim() : null,
      designation: data.designation ? data.designation.trim() : null,
      department: data.department ? data.department.trim() : null,
      joiningDate: data.joiningDate ? new Date(data.joiningDate).toISOString() : null,
      employmentStatus: data.employmentStatus as any,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    store.staff.push(newRecord);
    return res.status(201).json({ success: true, data: newRecord });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error creating staff record');
    if (err.code === 'P2002') {
      return res.status(409).json({ success: false, error: 'Duplicate Staff ID or Email' });
    }
    return res.status(500).json({ success: false, error: 'Failed to create staff member' });
  }
});

// PUT /api/staff/:id (Update staff member - Admin only)
router.put('/staff/:id', authenticate, requireRole('ADMIN'), async (req: Request, res: Response) => {
  const { id } = req.params;
  const parsed = updateStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Validation failed',
      details: parsed.error.issues,
    });
  }

  const data = parsed.data;

  try {
    const prisma = getPrisma();

    if (prisma) {
      const currentStaff = await prisma.staff.findFirst({
        where: { OR: [{ id }, { staffId: id }] },
      });

      if (!currentStaff) {
        return res.status(404).json({ success: false, error: 'Staff member not found' });
      }

      const normalizedEmail =
        data.email !== undefined ? (data.email ? data.email.trim().toLowerCase() : null) : currentStaff.email;

      if (normalizedEmail && normalizedEmail !== currentStaff.email) {
        const conflict = await prisma.staff.findFirst({
          where: { email: normalizedEmail, NOT: { id: currentStaff.id } },
        });
        if (conflict) {
          return res.status(409).json({
            success: false,
            error: `Another staff member is already registered with email '${normalizedEmail}'`,
          });
        }
      }

      const updated = await prisma.staff.update({
        where: { id: currentStaff.id },
        data: {
          fullName: data.fullName !== undefined ? data.fullName.trim() : currentStaff.fullName,
          email: normalizedEmail,
          phone: data.phone !== undefined ? (data.phone ? data.phone.trim() : null) : currentStaff.phone,
          designation: data.designation !== undefined ? (data.designation ? data.designation.trim() : null) : currentStaff.designation,
          department: data.department !== undefined ? (data.department ? data.department.trim() : null) : currentStaff.department,
          joiningDate: data.joiningDate !== undefined ? (data.joiningDate ? new Date(data.joiningDate) : null) : currentStaff.joiningDate,
          employmentStatus: data.employmentStatus !== undefined ? (data.employmentStatus as any) : currentStaff.employmentStatus,
        },
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'STAFF_UPDATED',
        entityType: 'Staff',
        entityId: updated.id,
        details: { staffId: updated.staffId, changes: Object.keys(data) },
        ipAddress: req.ip,
      });

      return res.json({ success: true, data: updated });
    }

    // In-memory test path
    const idx = store.staff.findIndex((s) => s.id === id || s.staffId === id);
    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Staff member not found' });
    }

    const currentStaff = store.staff[idx];
    const updatedData = {
      fullName: data.fullName !== undefined ? data.fullName.trim() : currentStaff.fullName,
      email: data.email !== undefined ? (data.email ? data.email.trim().toLowerCase() : null) : currentStaff.email,
      phone: data.phone !== undefined ? (data.phone ? data.phone.trim() : null) : currentStaff.phone,
      designation: data.designation !== undefined ? (data.designation ? data.designation.trim() : null) : currentStaff.designation,
      department: data.department !== undefined ? (data.department ? data.department.trim() : null) : currentStaff.department,
      joiningDate: data.joiningDate !== undefined ? (data.joiningDate ? new Date(data.joiningDate).toISOString() : null) : currentStaff.joiningDate,
      employmentStatus: data.employmentStatus !== undefined ? (data.employmentStatus as any) : currentStaff.employmentStatus,
      updatedAt: new Date().toISOString(),
    };
    store.staff[idx] = { ...currentStaff, ...updatedData };
    return res.json({ success: true, data: store.staff[idx] });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error updating staff member');
    return res.status(500).json({ success: false, error: 'Failed to update staff member' });
  }
});

// DELETE /api/staff/:id (Deactivate or delete staff member - Admin only)
router.delete('/staff/:id', authenticate, requireRole('ADMIN'), async (req: Request, res: Response) => {
  const { id } = req.params;
  const isHardDelete = req.query.hard === 'true';

  try {
    const prisma = getPrisma();

    if (prisma) {
      const currentStaff = await prisma.staff.findFirst({
        where: { OR: [{ id }, { staffId: id }] },
      });

      if (!currentStaff) {
        return res.status(404).json({ success: false, error: 'Staff member not found' });
      }

      if (isHardDelete) {
        await prisma.staff.delete({ where: { id: currentStaff.id } });
        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'STAFF_DELETED',
          entityType: 'Staff',
          entityId: currentStaff.id,
          details: { staffId: currentStaff.staffId },
          ipAddress: req.ip,
        });
        return res.json({ success: true, message: `Staff member ${currentStaff.staffId} permanently deleted` });
      } else {
        const deactivated = await prisma.staff.update({
          where: { id: currentStaff.id },
          data: { employmentStatus: 'INACTIVE' },
        });
        await recordAuditLog({
          userId: req.user?.id,
          userEmail: req.user?.email,
          action: 'STAFF_DEACTIVATED',
          entityType: 'Staff',
          entityId: deactivated.id,
          details: { staffId: deactivated.staffId },
          ipAddress: req.ip,
        });
        return res.json({
          success: true,
          message: `Staff member ${currentStaff.staffId} deactivated successfully`,
          data: deactivated,
        });
      }
    }

    // In-memory test path
    const idx = store.staff.findIndex((s) => s.id === id || s.staffId === id);
    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Staff member not found' });
    }
    const currentStaff = store.staff[idx];

    if (isHardDelete) {
      store.staff = store.staff.filter((s) => s.id !== currentStaff.id && s.staffId !== currentStaff.staffId);
      return res.json({ success: true, message: `Staff member ${currentStaff.staffId} permanently deleted` });
    }

    store.staff[idx].employmentStatus = 'INACTIVE';
    store.staff[idx].updatedAt = new Date().toISOString();
    return res.json({
      success: true,
      message: `Staff member ${currentStaff.staffId} deactivated successfully`,
      data: store.staff[idx],
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error deactivating staff member');
    return res.status(500).json({ success: false, error: 'Failed to deactivate staff member' });
  }
});

export default router;
