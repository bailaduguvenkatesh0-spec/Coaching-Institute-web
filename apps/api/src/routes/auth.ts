import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { loginSchema, registerSchema, systemSettingsSchema } from '@team-b/shared';
import { config } from '../config.js';
import { store } from '../store/index.js';
import { SEED_SYSTEM_SETTINGS } from '../store/seedData.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { loginLimiter } from '../middleware/rateLimiter.js';
import { getPrisma } from '../prisma.js';
import { recordAuditLog } from '../utils/audit.js';
import { logger } from '../logger.js';

const router = Router();

// POST /api/auth/register
router.post('/register', async (req: Request, res: Response) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid registration input',
      details: parsed.error.issues,
    });
  }

  const { email, password, name, role } = parsed.data;
  const normalizedEmail = email.trim().toLowerCase();
  const prisma = getPrisma();

  // In production, unauthenticated callers cannot self-register privileged staff/admin roles.
  if (config.env === 'production' && !['STUDENT', 'PARENT'].includes(role)) {
    const authHeader = req.headers.authorization;
    let isAdminCaller = false;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded: any = jwt.verify(authHeader.slice(7), config.jwtSecret);
        isAdminCaller = decoded?.role === 'ADMIN';
      } catch {
        isAdminCaller = false;
      }
    }
    if (!isAdminCaller) {
      return res.status(403).json({
        success: false,
        error: 'Only an authenticated ADMIN may create staff or privileged user accounts in production.',
      });
    }
  }

  try {
    if (prisma) {
      const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (existingUser) {
        return res.status(409).json({
          success: false,
          error: 'User already exists with this email address',
        });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const newId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const createdUser = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            id: newId,
            email: normalizedEmail,
            passwordHash,
            name: name.trim(),
            role: role as any,
            isActive: true,
          },
        });

        if (role === 'ADMISSIONS_COUNSELLOR' || role === 'COUNSELLOR') {
          const counsellor = await tx.counsellor.create({
            data: {
              id: `c-${user.id}`,
              userId: user.id,
              name: user.name,
              email: user.email,
              workingHoursStart: '09:00',
              workingHoursEnd: '18:00',
              isAvailable: true,
              maxWorkload: 25,
              currentWorkload: 0,
            },
          });

          const defaultCourses = ['JEE Advanced FastTrack', 'NEET Comprehensive', 'Foundation 10th'];
          for (const courseName of defaultCourses) {
            await tx.counsellorCourse.create({
              data: {
                counsellorId: counsellor.id,
                courseName,
              },
            });
          }
        }

        await tx.auditLog.create({
          data: {
            userId: user.id,
            userEmail: user.email,
            action: 'USER_REGISTERED',
            entityType: 'User',
            entityId: user.id,
            details: { role: user.role },
            ipAddress: req.ip || null,
          },
        });

        return user;
      });

      const token = jwt.sign(
        {
          id: createdUser.id,
          email: createdUser.email,
          name: createdUser.name,
          role: createdUser.role,
        },
        config.jwtSecret,
        { expiresIn: config.jwtExpiresIn as any }
      );

      res.cookie('token', token, {
        httpOnly: true,
        secure: config.env === 'production',
        sameSite: config.env === 'production' ? 'none' : 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });

      return res.status(201).json({
        success: true,
        user: {
          id: createdUser.id,
          email: createdUser.email,
          name: createdUser.name,
          role: createdUser.role,
        },
        token,
      });
    }

    // In-memory test path
    const existingMem = store.getState().users.find((u) => u.email.toLowerCase() === normalizedEmail);
    if (existingMem) {
      return res.status(409).json({
        success: false,
        error: 'User already exists with this email address',
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const newId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newUser = {
      id: newId,
      email: normalizedEmail,
      passwordHash,
      name: name.trim(),
      role,
      isActive: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    store.getState().users.push(newUser as any);

    if (role === 'ADMISSIONS_COUNSELLOR' || role === 'COUNSELLOR') {
      store.getState().counsellors.push({
        id: `c-${newUser.id}`,
        userId: newUser.id,
        name: newUser.name,
        email: newUser.email,
        supportedCourses: ['JEE Advanced FastTrack', 'NEET Comprehensive', 'Foundation 10th'],
        workingHoursStart: '09:00',
        workingHoursEnd: '18:00',
        isAvailable: true,
        maxWorkload: 25,
        currentWorkload: 0,
      });
    }

    const token = jwt.sign(
      { id: newUser.id, email: newUser.email, name: newUser.name, role: newUser.role },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn as any }
    );

    res.cookie('token', token, {
      httpOnly: true,
      secure: config.env === 'production',
      sameSite: config.env === 'production' ? 'none' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    store.logAudit({
      userId: newUser.id,
      userEmail: newUser.email,
      action: 'USER_REGISTERED',
      entityType: 'User',
      entityId: newUser.id,
      details: { role: newUser.role },
      ipAddress: req.ip,
    });

    return res.status(201).json({
      success: true,
      user: {
        id: newUser.id,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
      },
      token,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Registration failed');
    if (err.code === 'P2002') {
      return res.status(409).json({ success: false, error: 'User already exists with this email address' });
    }
    return res.status(500).json({ success: false, error: 'Registration failed due to server error' });
  }
});

// POST /api/auth/login
router.post('/login', loginLimiter, async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid input',
      details: parsed.error.issues,
    });
  }

  const { email, password } = parsed.data;
  const normalizedEmail = email.trim().toLowerCase();
  const prisma = getPrisma();

  try {
    let user: any = null;

    if (prisma) {
      user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });
    } else {
      user = store.getState().users.find((u) => u.email.toLowerCase() === normalizedEmail);
    }

    if (!user || user.isActive === false) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password',
      });
    }

    const isValidPassword = await bcrypt.compare(password, user.passwordHash);
    if (!isValidPassword) {
      await recordAuditLog({
        userId: user.id,
        userEmail: user.email,
        action: 'LOGIN_FAILED',
        entityType: 'User',
        entityId: user.id,
        ipAddress: req.ip,
      });

      return res.status(401).json({
        success: false,
        error: 'Invalid email or password',
      });
    }

    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn as any }
    );

    res.cookie('token', token, {
      httpOnly: true,
      secure: config.env === 'production',
      sameSite: config.env === 'production' ? 'none' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    await recordAuditLog({
      userId: user.id,
      userEmail: user.email,
      action: 'LOGIN_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      ipAddress: req.ip,
    });

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      token,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Login error');
    return res.status(503).json({
      success: false,
      error: 'Authentication database error. Please verify PostgreSQL connectivity.',
    });
  }
});

// POST /api/auth/logout
router.post('/logout', (req: Request, res: Response) => {
  res.clearCookie('token', {
    httpOnly: true,
    secure: config.env === 'production',
    sameSite: config.env === 'production' ? 'none' : 'lax',
  });
  return res.json({ success: true, message: 'Successfully logged out' });
});

// GET /api/auth/me
router.get('/me', authenticate, (req: Request, res: Response) => {
  return res.json({
    success: true,
    user: req.user,
  });
});

// Helper to load system settings from DB or defaults
export async function getEffectiveSystemSettings() {
  const prisma = getPrisma();
  if (prisma) {
    const rows = await prisma.systemSetting.findMany();
    const merged: Record<string, any> = { ...SEED_SYSTEM_SETTINGS };
    for (const row of rows) {
      try {
        merged[row.key] = JSON.parse(row.value);
      } catch {
        merged[row.key] = row.value;
      }
    }
    return merged;
  }
  return store.getState().systemSettings;
}

// GET /api/settings
router.get('/settings', authenticate, async (req: Request, res: Response) => {
  try {
    const settings = await getEffectiveSystemSettings();
    return res.json({ success: true, settings });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch settings');
    return res.status(500).json({ success: false, error: 'Failed to load platform settings' });
  }
});

// PATCH /api/settings (Admin only)
router.patch(
  '/settings',
  authenticate,
  requireRole('ADMIN'),
  async (req: Request, res: Response) => {
    const parsed = systemSettingsSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid settings configuration',
        details: parsed.error.issues,
      });
    }

    const prisma = getPrisma();
    try {
      if (prisma) {
        await prisma.$transaction(async (tx) => {
          for (const [key, val] of Object.entries(parsed.data)) {
            if (val !== undefined) {
              await tx.systemSetting.upsert({
                where: { key },
                update: { value: JSON.stringify(val) },
                create: { key, value: JSON.stringify(val), description: `Platform setting: ${key}` },
              });
            }
          }

          await tx.auditLog.create({
            data: {
              userId: req.user?.id || null,
              userEmail: req.user?.email || null,
              action: 'SETTINGS_UPDATED',
              entityType: 'SystemSetting',
              details: parsed.data as any,
              ipAddress: req.ip || null,
            },
          });
        });

        const updated = await getEffectiveSystemSettings();
        return res.json({ success: true, settings: updated });
      }

      const current = store.getState().systemSettings;
      const updated = { ...current, ...parsed.data };
      store.getState().systemSettings = updated as any;

      store.logAudit({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'SETTINGS_UPDATED',
        entityType: 'SystemSetting',
        details: parsed.data,
        ipAddress: req.ip,
      });

      return res.json({ success: true, settings: updated });
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to update settings');
      return res.status(500).json({ success: false, error: 'Failed to save platform settings' });
    }
  }
);

// GET /api/audit-logs
router.get(
  '/audit-logs',
  authenticate,
  requireRole('ADMIN', 'MANAGER', 'ACADEMIC_COORDINATOR'),
  async (req: Request, res: Response) => {
    const { entityType, action, limit = '50' } = req.query;
    const parsedLimit = Math.min(200, Math.max(1, parseInt(limit as string, 10) || 50));
    const prisma = getPrisma();

    try {
      if (prisma) {
        const where: any = {};
        if (entityType) where.entityType = String(entityType);
        if (action) where.action = String(action);

        const [logs, total] = await Promise.all([
          prisma.auditLog.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: parsedLimit,
          }),
          prisma.auditLog.count({ where }),
        ]);

        return res.json({ success: true, logs, total });
      }

      let logs = store.getState().auditLogs;
      if (entityType) {
        logs = logs.filter((l) => l.entityType === entityType);
      }
      if (action) {
        logs = logs.filter((l) => l.action === action);
      }

      return res.json({
        success: true,
        logs: logs.slice(0, parsedLimit),
        total: logs.length,
      });
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to fetch audit logs');
      return res.status(500).json({ success: false, error: 'Failed to fetch audit logs' });
    }
  }
);

export default router;
