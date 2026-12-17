import { Router, Request, Response } from 'express';
import {
  createLeadSchema,
  updateLeadStageSchema,
  updateLeadSchema,
  assignLeadSchema,
  counsellorUpdateSchema,
  calculateLeadScore,
  isInQuietHours,
  normalizeEmail,
  normalizePhone,
} from '@team-b/shared';
import { store } from '../store/index.js';
import {
  ingestLead,
  generateDeterministicSummary,
  generateDeterministicCounsellorReply,
  analyzeLeadIntelligenceAsync,
  identifyConversionRecoveryLeadsAsync,
  toPrismaStage,
  fromPrismaStage,
  formatDbLead,
} from '../services/admissionsService.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPrisma } from '../prisma.js';
import { logger } from '../logger.js';
import { recordAuditLog } from '../utils/audit.js';
import { getEffectiveSystemSettings } from './auth.js';

const router = Router();

const ADMISSIONS_READ_ROLES = [
  'ADMIN',
  'MANAGER',
  'ACADEMIC_COORDINATOR',
  'COUNSELLOR',
  'ADMISSIONS_COUNSELLOR',
  'FACULTY',
  'TEACHER',
];

const ADMISSIONS_WRITE_ROLES = [
  'ADMIN',
  'MANAGER',
  'COUNSELLOR',
  'ADMISSIONS_COUNSELLOR',
];

// Helper to compute real active lead workload per counsellor from PostgreSQL
async function getCounsellorWorkloadMap(prismaClient: any): Promise<Map<string, number>> {
  const groups = await prismaClient.lead.groupBy({
    by: ['assignedCounsellorId'],
    where: {
      assignedCounsellorId: { not: null },
      stage: { notIn: ['Enrolled', 'Lost'] },
    },
    _count: { id: true },
  });
  const map = new Map<string, number>();
  for (const g of groups) {
    if (g.assignedCounsellorId) {
      map.set(g.assignedCounsellorId, g._count.id);
    }
  }
  return map;
}

// POST /api/leads (Public or staff ingestion)
router.post('/leads', async (req: Request, res: Response) => {
  const parsed = createLeadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid lead submission data',
      details: parsed.error.issues,
    });
  }

  try {
    const result = await ingestLead(parsed.data, req.user?.email || 'PUBLIC_FORM');
    return res.status(201).json({
      success: true,
      lead: result.lead,
      isDuplicate: result.isDuplicate,
      duplicateReason: (result as any).duplicateReason,
      routing: (result as any).routing,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to ingest lead');
    return res.status(500).json({
      success: false,
      error: 'Failed to save admission lead to database.',
    });
  }
});

// GET /api/leads (Protected)
router.get('/leads', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  const { stage, scoreCategory, counsellorId, search, source } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (stage) where.stage = toPrismaStage(String(stage));
      if (scoreCategory) where.scoreCategory = String(scoreCategory);
      if (counsellorId) where.assignedCounsellorId = String(counsellorId);
      if (source) where.source = String(source);
      if (search && String(search).trim()) {
        const q = String(search).trim();
        where.OR = [
          { studentName: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q } },
          { courseInterest: { contains: q, mode: 'insensitive' } },
        ];
      }

      const dbLeads = await prisma.lead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
      });

      const leads = dbLeads.map(formatDbLead);
      return res.json({
        success: true,
        leads,
        total: leads.length,
        storage: { mode: 'postgresql-prisma', persistent: true },
      });
    }

    // In-memory test path
    let memLeads = store.getState().leads;
    if (stage) memLeads = memLeads.filter((l) => l.stage === stage);
    if (scoreCategory) memLeads = memLeads.filter((l) => l.scoreCategory === scoreCategory);
    if (counsellorId) memLeads = memLeads.filter((l) => l.assignedCounsellorId === counsellorId);
    if (source) memLeads = memLeads.filter((l) => l.source === source);
    if (search) {
      const q = (search as string).toLowerCase();
      memLeads = memLeads.filter(
        (l) =>
          l.studentName.toLowerCase().includes(q) ||
          l.email.toLowerCase().includes(q) ||
          l.phone.includes(q) ||
          l.courseInterest.toLowerCase().includes(q)
      );
    }

    return res.json({
      success: true,
      leads: memLeads,
      total: memLeads.length,
      storage: { mode: 'in-memory-demo', persistent: false },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch leads from PostgreSQL');
    return res.status(500).json({
      success: false,
      error: 'Database error while loading leads.',
    });
  }
});

// POST /api/leads/check-duplicate
router.post('/leads/check-duplicate', async (req: Request, res: Response) => {
  const { email, phone } = req.body;
  if (!email && !phone) {
    return res.status(400).json({
      success: false,
      error: 'Either email or phone is required to check duplicates',
    });
  }

  const normalizedEmail = email ? normalizeEmail(email) : '';
  const normalizedPhone = phone ? normalizePhone(phone) : '';
  const prisma = getPrisma();

  try {
    let match: any = null;
    if (prisma) {
      const orClauses: any[] = [];
      if (normalizedEmail) orClauses.push({ email: normalizedEmail });
      if (normalizedPhone) orClauses.push({ phone: normalizedPhone });
      const found = await prisma.lead.findFirst({ where: { OR: orClauses } });
      match = found ? formatDbLead(found) : null;
    } else {
      match = store.getState().leads.find(
        (l) => (normalizedEmail && l.email === normalizedEmail) || (normalizedPhone && l.phone === normalizedPhone)
      );
    }

    if (match) {
      return res.json({
        success: true,
        isDuplicate: true,
        matchType: match.email === normalizedEmail ? 'EMAIL_MATCH' : 'PHONE_MATCH',
        lead: {
          id: match.id,
          studentName: match.studentName,
          stage: match.stage,
          score: match.score,
          createdAt: match.createdAt,
        },
      });
    }

    return res.json({ success: true, isDuplicate: false });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Duplicate check failed');
    return res.status(500).json({ success: false, error: 'Database error checking duplicate lead' });
  }
});

// GET /api/leads/recovery
router.get('/leads/recovery', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const recoveryList = await identifyConversionRecoveryLeadsAsync();
    return res.json({ success: true, total: recoveryList.length, recoveryLeads: recoveryList });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch recovery leads');
    return res.status(500).json({ success: false, error: 'Failed to analyze recovery leads' });
  }
});

// GET /api/leads/recovery/conversion-recovery (Alias)
router.get('/leads/recovery/conversion-recovery', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const recoveryList = await identifyConversionRecoveryLeadsAsync();
    return res.json({ success: true, total: recoveryList.length, recoveryLeads: recoveryList });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to analyze recovery leads' });
  }
});

// GET /api/leads/:id
router.get('/leads/:id', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const dbLead = await prisma.lead.findUnique({
        where: { id: req.params.id },
        include: {
          assignedCounsellor: true,
          assignments: { orderBy: { createdAt: 'desc' } },
          stageHistory: { orderBy: { createdAt: 'desc' } },
          followUpTasks: { orderBy: { createdAt: 'desc' } },
          communicationLogs: { orderBy: { createdAt: 'desc' } },
        },
      });

      if (!dbLead) {
        return res.status(404).json({ success: false, error: 'Lead not found' });
      }

      return res.json({
        success: true,
        lead: {
          ...formatDbLead(dbLead),
          stageHistory: dbLead.stageHistory.map((sh) => ({
            ...sh,
            fromStage: fromPrismaStage(sh.fromStage),
            toStage: fromPrismaStage(sh.toStage),
          })),
        },
      });
    }

    const lead = store.getState().leads.find((l) => l.id === req.params.id);
    if (!lead) {
      return res.status(404).json({ success: false, error: 'Lead not found' });
    }

    const counsellor = store.getState().counsellors.find((c) => c.id === lead.assignedCounsellorId);
    const assignments = store.getState().leadAssignments.filter((a) => a.leadId === lead.id);
    const stageHistory = store.getState().leadStageHistory.filter((s) => s.leadId === lead.id);
    const followUpTasks = store.getState().followUpTasks.filter((t) => t.leadId === lead.id);
    const communicationLogs = store.getState().communicationLogs.filter((c) => c.leadId === lead.id);

    return res.json({
      success: true,
      lead: {
        ...lead,
        assignedCounsellor: counsellor || null,
        assignments,
        stageHistory,
        followUpTasks,
        communicationLogs,
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch lead detail');
    return res.status(500).json({ success: false, error: 'Failed to retrieve lead details' });
  }
});

// PATCH /api/leads/:id (Update lead details)
router.patch('/leads/:id', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const parsed = updateLeadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid lead update parameters',
      details: parsed.error.issues,
    });
  }

  const data = { ...parsed.data };
  if (data.email) data.email = normalizeEmail(data.email);
  if (data.phone) data.phone = normalizePhone(data.phone);

  const prisma = getPrisma();
  try {
    if (prisma) {
      const existing = await prisma.lead.findUnique({ where: { id: req.params.id } });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Lead not found' });
      }

      const nextStage = data.stage || fromPrismaStage(existing.stage);
      const nextCourse = data.courseInterest ?? existing.courseInterest;
      const nextStartDate = data.preferredStartDate !== undefined
        ? (data.preferredStartDate ? new Date(data.preferredStartDate) : null)
        : existing.preferredStartDate;
      const nextConsent = data.communicationConsent !== undefined ? data.communicationConsent : existing.communicationConsent;
      const nextTime = data.preferredCounsellingTime !== undefined ? data.preferredCounsellingTime : existing.preferredCounsellingTime;

      const scoreResult = calculateLeadScore({
        courseInterest: nextCourse,
        preferredStartDate: nextStartDate,
        hasCommunicationConsent: nextConsent,
        preferredCounsellingTime: nextTime,
        stage: nextStage,
      });

      const updated = await prisma.$transaction(async (tx) => {
        const u = await tx.lead.update({
          where: { id: existing.id },
          data: {
            studentName: data.studentName ?? existing.studentName,
            email: data.email ?? existing.email,
            phone: data.phone ?? existing.phone,
            courseInterest: nextCourse,
            preferredStartDate: nextStartDate,
            preferredCounsellingTime: nextTime,
            source: (data.source ?? existing.source) as any,
            stage: toPrismaStage(nextStage),
            freeTextInterests: data.freeTextInterests !== undefined ? data.freeTextInterests : existing.freeTextInterests,
            communicationConsent: nextConsent,
            optedOut: data.optedOut !== undefined ? data.optedOut : existing.optedOut,
            lossReason: data.lossReason !== undefined ? data.lossReason : existing.lossReason,
            score: scoreResult.total,
            scoreCategory: scoreResult.category as any,
            scoreDetails: scoreResult as any,
          },
        });

        await tx.leadScoreHistory.create({
          data: {
            leadId: u.id,
            total: scoreResult.total,
            category: scoreResult.category as any,
            factors: scoreResult.factors as any,
            reasons: scoreResult.reasons as any,
          },
        });

        return u;
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'LEAD_UPDATED',
        entityType: 'Lead',
        entityId: updated.id,
        details: parsed.data,
        ipAddress: req.ip,
      });

      return res.json({ success: true, lead: formatDbLead(updated) });
    }

    const lead = store.getState().leads.find((l) => l.id === req.params.id);
    if (!lead) {
      return res.status(404).json({ success: false, error: 'Lead not found' });
    }

    Object.assign(lead, data);
    lead.updatedAt = new Date().toISOString();

    const scoreResult = calculateLeadScore({
      courseInterest: lead.courseInterest,
      preferredStartDate: lead.preferredStartDate,
      hasCommunicationConsent: lead.communicationConsent,
      preferredCounsellingTime: lead.preferredCounsellingTime,
      stage: lead.stage,
    });
    lead.score = scoreResult.total;
    lead.scoreCategory = scoreResult.category;
    lead.scoreDetails = scoreResult;

    store.logAudit({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'LEAD_UPDATED',
      entityType: 'Lead',
      entityId: lead.id,
      details: parsed.data,
    });

    return res.json({ success: true, lead });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to update lead');
    return res.status(500).json({ success: false, error: 'Failed to update lead in database' });
  }
});

// DELETE /api/leads/:id
router.delete('/leads/:id', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const existing = await prisma.lead.findUnique({ where: { id: req.params.id } });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Lead not found' });
      }

      await prisma.$transaction(async (tx) => {
        await tx.lead.delete({ where: { id: existing.id } });
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'LEAD_DELETED',
        entityType: 'Lead',
        entityId: existing.id,
        details: { studentName: existing.studentName, email: existing.email },
        ipAddress: req.ip,
      });

      return res.json({ success: true, message: 'Lead successfully deleted' });
    }

    const index = store.getState().leads.findIndex((l) => l.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ success: false, error: 'Lead not found' });
    }

    const [deletedLead] = store.getState().leads.splice(index, 1);
    const tasks = store.getState().followUpTasks.filter((t) => t.leadId === deletedLead.id);
    for (const t of tasks) {
      t.status = 'CANCELLED';
      t.notes = 'Lead deleted from database';
    }

    store.logAudit({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'LEAD_DELETED',
      entityType: 'Lead',
      entityId: deletedLead.id,
      details: { studentName: deletedLead.studentName, email: deletedLead.email },
    });

    return res.json({ success: true, message: 'Lead successfully deleted' });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to delete lead');
    return res.status(500).json({ success: false, error: 'Failed to delete lead from database' });
  }
});

// POST /api/leads/:id/score
router.post('/leads/:id/score', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

      const scoreResult = calculateLeadScore({
        courseInterest: lead.courseInterest,
        preferredStartDate: lead.preferredStartDate,
        hasCommunicationConsent: lead.communicationConsent,
        preferredCounsellingTime: lead.preferredCounsellingTime,
        stage: fromPrismaStage(lead.stage),
      });

      const updated = await prisma.$transaction(async (tx) => {
        const u = await tx.lead.update({
          where: { id: lead.id },
          data: {
            score: scoreResult.total,
            scoreCategory: scoreResult.category as any,
            scoreDetails: scoreResult as any,
          },
        });
        await tx.leadScoreHistory.create({
          data: {
            leadId: lead.id,
            total: scoreResult.total,
            category: scoreResult.category as any,
            factors: scoreResult.factors as any,
            reasons: scoreResult.reasons as any,
          },
        });
        return u;
      });

      return res.json({
        success: true,
        leadId: updated.id,
        score: updated.score,
        scoreCategory: updated.scoreCategory,
        scoreDetails: updated.scoreDetails,
      });
    }

    const lead = store.getState().leads.find((l) => l.id === req.params.id);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    const scoreResult = calculateLeadScore({
      courseInterest: lead.courseInterest,
      preferredStartDate: lead.preferredStartDate,
      hasCommunicationConsent: lead.communicationConsent,
      preferredCounsellingTime: lead.preferredCounsellingTime,
      stage: lead.stage,
    });

    lead.score = scoreResult.total;
    lead.scoreCategory = scoreResult.category;
    lead.scoreDetails = scoreResult;
    lead.updatedAt = new Date().toISOString();

    return res.json({
      success: true,
      leadId: lead.id,
      score: lead.score,
      scoreCategory: lead.scoreCategory,
      scoreDetails: lead.scoreDetails,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to recalculate score');
    return res.status(500).json({ success: false, error: 'Failed to recalculate lead score' });
  }
});

// POST /api/leads/:id/ai-analyze
router.post('/leads/:id/ai-analyze', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const intelligence = await analyzeLeadIntelligenceAsync(req.params.id);
    if (!intelligence) {
      return res.status(404).json({ success: false, error: 'Lead not found' });
    }
    return res.json({ success: true, intelligence });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to analyze lead intelligence' });
  }
});

// GET /api/leads/:id/intelligence
router.get('/leads/:id/intelligence', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  try {
    const intelligence = await analyzeLeadIntelligenceAsync(req.params.id);
    if (!intelligence) {
      return res.status(404).json({ success: false, error: 'Lead not found' });
    }
    return res.json({ success: true, intelligence });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to analyze lead intelligence' });
  }
});

// POST /api/leads/:id/stage
router.post('/leads/:id/stage', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const parsed = updateLeadStageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid stage update request',
      details: parsed.error.issues,
    });
  }

  const { stage, lossReason, note } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

      const prevStage = fromPrismaStage(lead.stage);
      const scoreResult = calculateLeadScore({
        courseInterest: lead.courseInterest,
        preferredStartDate: lead.preferredStartDate,
        hasCommunicationConsent: lead.communicationConsent,
        preferredCounsellingTime: lead.preferredCounsellingTime,
        stage,
      });

      const updated = await prisma.$transaction(async (tx) => {
        const u = await tx.lead.update({
          where: { id: lead.id },
          data: {
            stage: toPrismaStage(stage),
            lossReason: lossReason ?? lead.lossReason,
            score: scoreResult.total,
            scoreCategory: scoreResult.category as any,
            scoreDetails: scoreResult as any,
          },
        });

        await tx.leadStageHistory.create({
          data: {
            leadId: lead.id,
            fromStage: lead.stage,
            toStage: toPrismaStage(stage),
            changedBy: req.user?.email || 'SYSTEM',
            note: note || `Stage updated to ${stage}`,
          },
        });

        if (stage === 'Enrolled' || stage === 'Lost') {
          await tx.followUpTask.updateMany({
            where: { leadId: lead.id, status: 'OPEN' },
            data: {
              status: 'CANCELLED',
              notes: `Auto-cancelled due to lead transitioning to '${stage}' stage.`,
            },
          });
        }

        return u;
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'LEAD_STAGE_UPDATED',
        entityType: 'Lead',
        entityId: lead.id,
        details: { fromStage: prevStage, toStage: stage, lossReason },
        ipAddress: req.ip,
      });

      return res.json({ success: true, lead: formatDbLead(updated) });
    }

    // In-memory test path
    const lead = store.getState().leads.find((l) => l.id === req.params.id);
    if (!lead) {
      return res.status(404).json({ success: false, error: 'Lead not found' });
    }

    const prevStage = lead.stage;
    lead.stage = stage;
    lead.updatedAt = new Date().toISOString();
    if (lossReason) lead.lossReason = lossReason;

    store.getState().leadStageHistory.push({
      id: `sh-${Date.now()}`,
      leadId: lead.id,
      fromStage: prevStage,
      toStage: stage,
      changedBy: req.user?.email || 'SYSTEM',
      note: note || `Stage updated to ${stage}`,
      createdAt: new Date().toISOString(),
    });

    if (stage === 'Enrolled' || stage === 'Lost') {
      const openTasks = store.getState().followUpTasks.filter((t) => t.leadId === lead.id && t.status === 'OPEN');
      for (const t of openTasks) {
        t.status = 'CANCELLED';
        t.notes = `Auto-cancelled due to lead transitioning to '${stage}' stage.`;
      }
    }

    const scoreResult = calculateLeadScore({
      courseInterest: lead.courseInterest,
      preferredStartDate: lead.preferredStartDate,
      hasCommunicationConsent: lead.communicationConsent,
      preferredCounsellingTime: lead.preferredCounsellingTime,
      stage: lead.stage,
    });
    lead.score = scoreResult.total;
    lead.scoreCategory = scoreResult.category;
    lead.scoreDetails = scoreResult;

    store.logAudit({
      userId: req.user?.id,
      userEmail: req.user?.email,
      action: 'LEAD_STAGE_UPDATED',
      entityType: 'Lead',
      entityId: lead.id,
      details: { fromStage: prevStage, toStage: stage, lossReason },
    });

    return res.json({ success: true, lead });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to update lead stage');
    return res.status(500).json({ success: false, error: 'Failed to update lead stage' });
  }
});

// POST /api/leads/:id/assign
router.post('/leads/:id/assign', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const parsed = assignLeadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid assignment parameters',
      details: parsed.error.issues,
    });
  }

  const { counsellorId, manualOverride, reason } = parsed.data;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

      if (counsellorId) {
        const target = await prisma.counsellor.findUnique({ where: { id: counsellorId } });
        if (!target) {
          return res.status(404).json({ success: false, error: 'Target counsellor not found' });
        }

        const realActiveCount = await prisma.lead.count({
          where: {
            assignedCounsellorId: target.id,
            stage: { notIn: ['Enrolled', 'Lost'] },
          },
        });

        if (!manualOverride && realActiveCount >= target.maxWorkload) {
          return res.status(400).json({
            success: false,
            error: `Counsellor ${target.name} is at maximum capacity (${realActiveCount}/${target.maxWorkload}). Enable manual override if intentional.`,
          });
        }
      }

      const updated = await prisma.$transaction(async (tx) => {
        const u = await tx.lead.update({
          where: { id: lead.id },
          data: { assignedCounsellorId: counsellorId || null },
        });

        if (counsellorId) {
          await tx.leadAssignment.create({
            data: {
              leadId: lead.id,
              counsellorId,
              assignedBy: req.user?.email || 'SYSTEM',
              reason: reason || (manualOverride ? 'Manual Counsellor Reassignment' : 'Direct Assignment'),
            },
          });
        }

        return u;
      });

      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'LEAD_ASSIGNED',
        entityType: 'Lead',
        entityId: lead.id,
        details: { counsellorId: counsellorId || null, manualOverride },
        ipAddress: req.ip,
      });

      return res.json({ success: true, lead: formatDbLead(updated) });
    }

    // In-memory test path
    const lead = store.getState().leads.find((l) => l.id === req.params.id);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    if (counsellorId) {
      const target = store.getState().counsellors.find((c) => c.id === counsellorId);
      if (!target) {
        return res.status(404).json({ success: false, error: 'Target counsellor not found' });
      }
      if (!manualOverride && target.currentWorkload >= target.maxWorkload) {
        return res.status(400).json({
          success: false,
          error: `Counsellor ${target.name} is at maximum capacity (${target.currentWorkload}/${target.maxWorkload}). Enable manual override if intentional.`,
        });
      }

      if (lead.assignedCounsellorId) {
        const prev = store.getState().counsellors.find((c) => c.id === lead.assignedCounsellorId);
        if (prev && prev.currentWorkload > 0) prev.currentWorkload -= 1;
      }

      target.currentWorkload += 1;
      lead.assignedCounsellorId = target.id;
    } else {
      if (lead.assignedCounsellorId) {
        const prev = store.getState().counsellors.find((c) => c.id === lead.assignedCounsellorId);
        if (prev && prev.currentWorkload > 0) prev.currentWorkload -= 1;
      }
      lead.assignedCounsellorId = null;
    }

    lead.updatedAt = new Date().toISOString();

    store.getState().leadAssignments.push({
      id: `asgn-${Date.now()}`,
      leadId: lead.id,
      counsellorId: counsellorId || 'UNASSIGNED',
      assignedBy: req.user?.email || 'SYSTEM',
      reason: reason || (manualOverride ? 'Manual Counsellor Reassignment' : 'Direct Assignment'),
      createdAt: new Date().toISOString(),
    });

    return res.json({ success: true, lead });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to assign lead');
    return res.status(500).json({ success: false, error: 'Failed to assign lead' });
  }
});

// POST /api/leads/:id/ai-draft
router.post('/leads/:id/ai-draft', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    let lead: any = null;
    let counsellorName = 'Admissions Team';

    if (prisma) {
      const dbLead = await prisma.lead.findUnique({
        where: { id: req.params.id },
        include: { assignedCounsellor: true },
      });
      if (!dbLead) return res.status(404).json({ success: false, error: 'Lead not found' });
      lead = dbLead;
      if (dbLead.assignedCounsellor) counsellorName = dbLead.assignedCounsellor.name;
    } else {
      lead = store.getState().leads.find((l) => l.id === req.params.id);
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });
      const c = store.getState().counsellors.find((c) => c.id === lead.assignedCounsellorId);
      if (c) counsellorName = c.name;
    }

    const replyDraft = generateDeterministicCounsellorReply(lead.studentName, lead.courseInterest, counsellorName);
    const summaryDraft = generateDeterministicSummary(lead.studentName, lead.courseInterest, lead.freeTextInterests);

    return res.json({
      success: true,
      aiProvider: 'DETERMINISTIC_FALLBACK (DEMO MODE)',
      status: 'DRAFT',
      requiresApproval: true,
      summaryDraft,
      replyDraft,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Failed to generate AI draft' });
  }
});

// GET /api/counsellors
router.get('/counsellors', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  try {
    if (prisma) {
      const [dbCounsellors, workloadMap] = await Promise.all([
        prisma.counsellor.findMany({
          include: { courses: true },
          orderBy: { name: 'asc' },
        }),
        getCounsellorWorkloadMap(prisma),
      ]);

      const counsellors = dbCounsellors.map((c) => ({
        id: c.id,
        userId: c.userId,
        name: c.name,
        email: c.email,
        workingHoursStart: c.workingHoursStart,
        workingHoursEnd: c.workingHoursEnd,
        isAvailable: c.isAvailable,
        maxWorkload: c.maxWorkload,
        currentWorkload: workloadMap.get(c.id) ?? 0,
        supportedCourses: c.courses.map((cc) => cc.courseName),
      }));

      return res.json({ success: true, counsellors });
    }

    return res.json({ success: true, counsellors: store.getState().counsellors });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch counsellors');
    return res.status(500).json({ success: false, error: 'Failed to load counsellors' });
  }
});

// PATCH /api/counsellors/:id
router.patch('/counsellors/:id', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const parsed = counsellorUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: 'Invalid counsellor updates',
      details: parsed.error.issues,
    });
  }

  const prisma = getPrisma();
  try {
    if (prisma) {
      const existing = await prisma.counsellor.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ success: false, error: 'Counsellor not found' });

      const updated = await prisma.$transaction(async (tx) => {
        const c = await tx.counsellor.update({
          where: { id: existing.id },
          data: {
            isAvailable: parsed.data.isAvailable ?? existing.isAvailable,
            maxWorkload: parsed.data.maxWorkload ?? existing.maxWorkload,
            workingHoursStart: parsed.data.workingHoursStart ?? existing.workingHoursStart,
            workingHoursEnd: parsed.data.workingHoursEnd ?? existing.workingHoursEnd,
          },
          include: { courses: true },
        });

        if (parsed.data.supportedCourses) {
          await tx.counsellorCourse.deleteMany({ where: { counsellorId: c.id } });
          for (const courseName of parsed.data.supportedCourses) {
            await tx.counsellorCourse.create({ data: { counsellorId: c.id, courseName } });
          }
        }

        return c;
      });

      const workloadMap = await getCounsellorWorkloadMap(prisma);
      await recordAuditLog({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'COUNSELLOR_UPDATED',
        entityType: 'Counsellor',
        entityId: updated.id,
        details: parsed.data,
        ipAddress: req.ip,
      });

      return res.json({
        success: true,
        counsellor: {
          ...updated,
          currentWorkload: workloadMap.get(updated.id) ?? 0,
          supportedCourses: parsed.data.supportedCourses ?? updated.courses.map((cc) => cc.courseName),
        },
      });
    }

    const counsellor = store.getState().counsellors.find((c) => c.id === req.params.id);
    if (!counsellor) return res.status(404).json({ success: false, error: 'Counsellor not found' });

    Object.assign(counsellor, parsed.data);
    return res.json({ success: true, counsellor });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to update counsellor');
    return res.status(500).json({ success: false, error: 'Failed to update counsellor' });
  }
});

// GET /api/follow-ups
router.get('/follow-ups', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  const { counsellorId, status, leadId } = req.query;
  const prisma = getPrisma();

  try {
    if (prisma) {
      const where: any = {};
      if (counsellorId) where.counsellorId = String(counsellorId);
      if (status) where.status = String(status);
      if (leadId) where.leadId = String(leadId);

      const dbTasks = await prisma.followUpTask.findMany({
        where,
        orderBy: { dueAt: 'asc' },
      });

      const now = Date.now();
      const enriched = dbTasks.map((t) => ({
        ...t,
        dueAt: t.dueAt.toISOString(),
        scheduledAt: t.scheduledAt.toISOString(),
        completedAt: t.completedAt ? t.completedAt.toISOString() : null,
        createdAt: t.createdAt.toISOString(),
        isOverdue: t.status === 'OPEN' && t.dueAt.getTime() < now,
      }));

      return res.json({ success: true, tasks: enriched, total: enriched.length });
    }

    let tasks = store.getState().followUpTasks;
    if (counsellorId) tasks = tasks.filter((t) => t.counsellorId === counsellorId);
    if (status) tasks = tasks.filter((t) => t.status === status);
    if (leadId) tasks = tasks.filter((t) => t.leadId === leadId);

    const now = new Date();
    const enriched = tasks.map((t) => ({
      ...t,
      isOverdue: t.status === 'OPEN' && new Date(t.dueAt).getTime() < now.getTime(),
    }));

    return res.json({ success: true, tasks: enriched, total: enriched.length });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to fetch follow-ups');
    return res.status(500).json({ success: false, error: 'Failed to load follow-up tasks' });
  }
});

// POST /api/follow-ups/:id/complete
router.post('/follow-ups/:id/complete', authenticate, requireRole(...ADMISSIONS_WRITE_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();

  try {
    if (prisma) {
      const task = await prisma.followUpTask.findUnique({ where: { id: req.params.id } });
      if (!task) return res.status(404).json({ success: false, error: 'Follow-up task not found' });

      const lead = await prisma.lead.findUnique({ where: { id: task.leadId } });
      if (!lead) return res.status(404).json({ success: false, error: 'Associated lead not found' });

      if (lead.optedOut) {
        await prisma.followUpTask.update({
          where: { id: task.id },
          data: {
            status: 'CANCELLED',
            notes: 'Candidate has opted out of communication. Outreach stopped.',
          },
        });
        return res.status(400).json({
          success: false,
          error: 'Cannot complete outreach. Candidate has explicitly opted out of communications.',
        });
      }

      const settings = await getEffectiveSystemSettings();
      const inQuietHours = isInQuietHours(new Date(), settings.appTimezone || 'Asia/Kolkata');

      const completedTask = await prisma.$transaction(async (tx) => {
        const updatedTask = await tx.followUpTask.update({
          where: { id: task.id },
          data: {
            status: 'COMPLETED',
            completedAt: new Date(),
            notes: req.body.notes || 'Counsellor contact attempt completed',
          },
        });

        await tx.lead.update({
          where: { id: lead.id },
          data: {
            lastContactedAt: new Date(),
            stage: lead.stage === 'New' ? 'Contacted' : lead.stage,
          },
        });

        await tx.communicationLog.create({
          data: {
            leadId: lead.id,
            channel: 'WHATSAPP',
            recipient: lead.phone,
            direction: 'OUTBOUND',
            content: req.body.notes || 'Follow-up call/message conducted by admissions counsellor.',
            status: inQuietHours ? 'QUEUED_QUIET_HOURS' : 'SENT',
            isSimulated: true,
          },
        });

        const maxAttempts = settings.maxFollowUpAttempts || 3;
        const intervals = settings.followUpDelaysDays || [1, 3, 7];
        const stageStr = fromPrismaStage(lead.stage);

        if (task.attemptNumber < maxAttempts && !['Enrolled', 'Lost'].includes(stageStr)) {
          const delayDays = intervals[task.attemptNumber] || 7;
          const nextDueDate = new Date(Date.now() + delayDays * 24 * 60 * 60 * 1000);
          await tx.followUpTask.create({
            data: {
              leadId: lead.id,
              counsellorId: task.counsellorId,
              attemptNumber: task.attemptNumber + 1,
              dueAt: nextDueDate,
              scheduledAt: new Date(),
              status: 'OPEN',
              notes: `Scheduled Follow-Up Attempt #${task.attemptNumber + 1} (+${delayDays} days)`,
            },
          });
        }

        return updatedTask;
      });

      return res.json({
        success: true,
        task: completedTask,
        quietHoursActive: inQuietHours,
        simulated: true,
      });
    }

    // In-memory test path
    const task = store.getState().followUpTasks.find((t) => t.id === req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Follow-up task not found' });

    const lead = store.getState().leads.find((l) => l.id === task.leadId);
    if (!lead) return res.status(404).json({ success: false, error: 'Associated lead not found' });

    if (lead.optedOut) {
      task.status = 'CANCELLED';
      task.notes = 'Candidate has opted out of communication. Outreach stopped.';
      return res.status(400).json({
        success: false,
        error: 'Cannot complete outreach. Candidate has explicitly opted out of communications.',
      });
    }

    const inQuietHours = isInQuietHours(new Date(), store.getState().systemSettings.appTimezone);
    task.status = 'COMPLETED';
    task.completedAt = new Date().toISOString();
    task.notes = req.body.notes || 'Counsellor contact attempt completed';

    lead.lastContactedAt = new Date().toISOString();
    if (lead.stage === 'New') lead.stage = 'Contacted';

    store.getState().communicationLogs.push({
      id: `log-${Date.now()}`,
      leadId: lead.id,
      channel: 'WHATSAPP',
      recipient: lead.phone,
      direction: 'OUTBOUND',
      content: req.body.notes || 'Follow-up call/message conducted by admissions counsellor.',
      status: inQuietHours ? 'QUEUED_QUIET_HOURS' : 'SENT',
      isSimulated: true,
      createdAt: new Date().toISOString(),
    });

    const maxAttempts = store.getState().systemSettings.maxFollowUpAttempts || 3;
    const intervals = store.getState().systemSettings.followUpDelaysDays || [1, 3, 7];

    if (task.attemptNumber < maxAttempts && !['Enrolled', 'Lost'].includes(lead.stage)) {
      const delayDays = intervals[task.attemptNumber] || 7;
      const nextDueDate = new Date(Date.now() + delayDays * 24 * 60 * 60 * 1000).toISOString();

      store.getState().followUpTasks.push({
        id: `task-fu-${Date.now()}`,
        leadId: lead.id,
        counsellorId: task.counsellorId,
        attemptNumber: task.attemptNumber + 1,
        dueAt: nextDueDate,
        scheduledAt: new Date().toISOString(),
        status: 'OPEN',
        notes: `Scheduled Follow-Up Attempt #${task.attemptNumber + 1} (+${delayDays} days)`,
        isOverdue: false,
        createdAt: new Date().toISOString(),
      });
    }

    return res.json({
      success: true,
      task,
      quietHoursActive: inQuietHours,
      simulated: true,
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to complete follow-up task');
    return res.status(500).json({ success: false, error: 'Failed to complete follow-up task' });
  }
});

// GET /api/admissions/analytics
router.get('/admissions/analytics', authenticate, requireRole(...ADMISSIONS_READ_ROLES), async (req: Request, res: Response) => {
  const prisma = getPrisma();
  let leads: any[] = [];
  let counsellors: any[] = [];
  let followUps: any[] = [];
  let isDb = false;

  try {
    if (prisma) {
      const [dbLeads, dbCounsellors, dbTasks, workloadMap] = await Promise.all([
        prisma.lead.findMany(),
        prisma.counsellor.findMany({ orderBy: { name: 'asc' } }),
        prisma.followUpTask.findMany(),
        getCounsellorWorkloadMap(prisma),
      ]);
      leads = dbLeads.map(formatDbLead);
      counsellors = dbCounsellors.map((c) => ({
        ...c,
        currentWorkload: workloadMap.get(c.id) ?? 0,
      }));
      followUps = dbTasks;
      isDb = true;
    } else {
      leads = store.getState().leads;
      counsellors = store.getState().counsellors;
      followUps = store.getState().followUpTasks;
    }

    const totalEnquiries = leads.length;
    const newUncontacted = leads.filter((l) => l.stage === 'New').length;
    const enrolled = leads.filter((l) => l.stage === 'Enrolled').length;
    const conversionRate = totalEnquiries > 0 ? Math.round((enrolled / totalEnquiries) * 1000) / 10 : 0;

    const sources = ['WEB_FORM', 'SIMULATED_WHATSAPP', 'INCOMING_CALL', 'REFERRAL', 'CSV_IMPORT', 'EXTERNAL_CAMPAIGN'];
    const sourceWise = sources.map((src) => {
      const totalSrc = leads.filter((l) => l.source === src).length;
      const enrolledSrc = leads.filter((l) => l.source === src && l.stage === 'Enrolled').length;
      const rate = totalSrc > 0 ? Math.round((enrolledSrc / totalSrc) * 1000) / 10 : 0;
      return { source: src, total: totalSrc, enrolled: enrolledSrc, conversionRate: rate };
    });

    const stageDistribution = [
      'New',
      'Contacted',
      'Counselling Booked',
      'Attended',
      'Application Started',
      'Enrolled',
      'Lost',
      'Nurture',
    ].map((st) => ({
      stage: st,
      count: leads.filter((l) => l.stage === st).length,
    }));

    const hotLeads = leads.filter((l) => l.scoreCategory === 'HOT' || l.score >= 70).length;
    const warmLeads = leads.filter(
      (l) => (l.scoreCategory === 'WARM' || (l.score >= 40 && l.score < 70)) && l.scoreCategory !== 'HOT'
    ).length;
    const coldLeads = leads.filter((l) => l.scoreCategory === 'COLD' || l.score < 40).length;

    const counsellorWorkloads = counsellors.map((c) => ({
      id: c.id,
      name: c.name,
      currentWorkload: c.currentWorkload || 0,
      maxWorkload: c.maxWorkload || 25,
      capacityUtilizedPercent:
        (c.maxWorkload || 25) > 0 ? Math.round(((c.currentWorkload || 0) / (c.maxWorkload || 25)) * 100) : 0,
      isAvailable: c.isAvailable ?? true,
    }));

    const completedTasks = followUps.filter((t) => t.status === 'COMPLETED');
    const onTimeTasks = completedTasks.filter((t) => t.completedAt && new Date(t.completedAt) <= new Date(t.dueAt));
    const slaCompliancePercent =
      completedTasks.length > 0 ? Math.round((onTimeTasks.length / completedTasks.length) * 100) : 100;

    const now = new Date();
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
    const dueToday = followUps.filter((t) => t.status === 'OPEN' && new Date(t.dueAt) <= todayEnd).length;

    return res.json({
      success: true,
      storage: {
        mode: isDb ? 'postgresql-prisma' : 'in-memory-demo',
        persistent: isDb,
      },
      metrics: {
        totalEnquiries,
        newUncontacted,
        enrolled,
        conversionRate,
        conversionFormula: 'Enrolled Leads / Total Ingested Leads * 100',
        slaCompliancePercent,
        slaComplianceFormula: 'Completed Follow-ups On Time / Total Completed Follow-ups * 100',
        dueToday,
        scoreDistribution: { hot: hotLeads, warm: warmLeads, cold: coldLeads },
        sourceWise,
        stageDistribution,
        counsellorWorkloads,
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to calculate admissions analytics');
    return res.status(500).json({ success: false, error: 'Database error loading admissions analytics' });
  }
});

// POST /api/leads/:id/convert (Lead-to-Student Conversion Workflow)
router.post(
  '/leads/:id/convert',
  authenticate,
  requireRole(...ADMISSIONS_WRITE_ROLES),
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { courseId, feeStatus = 'PENDING' } = req.body;
    const prisma = getPrisma();

    try {
      if (prisma) {
        const result = await prisma.$transaction(async (tx) => {
          const lead = await tx.lead.findUnique({ where: { id } });
          if (!lead) {
            return { errorStatus: 404, error: 'Lead not found' };
          }

          if (lead.convertedToStudentId) {
            return {
              errorStatus: 409,
              error: `Lead has already been converted to student with ID ${lead.convertedToStudentId}`,
            };
          }

          const existingStudent = await tx.student.findFirst({
            where: {
              OR: [{ convertedFromLeadId: lead.id }, { email: lead.email }],
            },
          });
          if (existingStudent) {
            return {
              errorStatus: 409,
              error: `Student record already exists for this candidate (${existingStudent.studentIdNumber})`,
            };
          }

          let targetCourseId = courseId || null;
          if (!targetCourseId && lead.courseInterest) {
            const matchedCourse = await tx.course.findFirst({
              where: {
                OR: [
                  { title: { contains: lead.courseInterest, mode: 'insensitive' } },
                  { courseCode: { contains: lead.courseInterest, mode: 'insensitive' } },
                ],
              },
            });
            if (matchedCourse) targetCourseId = matchedCourse.id;
          }

          // Compute collision-safe STUxxx ID
          const allStudentIds = await tx.student.findMany({ select: { studentIdNumber: true } });
          let maxNum = 100;
          for (const s of allStudentIds) {
            const m = /^STU(\d+)$/i.exec(s.studentIdNumber || '');
            if (m) {
              const n = parseInt(m[1], 10);
              if (n > maxNum) maxNum = n;
            }
          }
          const studentIdNumber = `STU${String(maxNum + 1).padStart(3, '0')}`;

          const student = await tx.student.create({
            data: {
              studentIdNumber,
              studentId: studentIdNumber,
              name: lead.studentName,
              fullName: lead.studentName,
              email: lead.email,
              phone: lead.phone,
              courseId: targetCourseId,
              admissionDate: new Date(),
              feeStatus: feeStatus as any,
              studentStatus: 'ACTIVE',
              enrollmentStatus: 'ACTIVE',
              convertedFromLeadId: lead.id,
              isDemoData: false,
            },
          });

          const updatedLead = await tx.lead.update({
            where: { id: lead.id },
            data: {
              stage: 'Enrolled',
              convertedToStudentId: student.id,
            },
          });

          await tx.leadStageHistory.create({
            data: {
              leadId: lead.id,
              fromStage: lead.stage,
              toStage: 'Enrolled',
              changedBy: req.user?.email || 'SYSTEM',
              note: `Converted to Student ${studentIdNumber}`,
            },
          });

          await tx.followUpTask.updateMany({
            where: { leadId: lead.id, status: 'OPEN' },
            data: {
              status: 'CANCELLED',
              notes: `Auto-cancelled upon conversion to Student ${studentIdNumber}.`,
            },
          });

          await tx.auditLog.create({
            data: {
              userId: req.user?.id || null,
              userEmail: req.user?.email || null,
              action: 'LEAD_CONVERTED_TO_STUDENT',
              entityType: 'Student',
              entityId: student.id,
              details: { leadId: lead.id, studentIdNumber, studentName: student.name },
              ipAddress: req.ip || null,
            },
          });

          return { student, lead: formatDbLead(updatedLead) };
        });

        if ('errorStatus' in result) {
          return res.status(result.errorStatus as number).json({ success: false, error: result.error });
        }

        return res.status(201).json({
          success: true,
          message: 'Lead converted to student record successfully',
          student: result.student,
          lead: result.lead,
        });
      }

      // In-memory test path
      const lead = store.getState().leads.find((l) => l.id === id);
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });
      if ((lead as any).convertedToStudentId) {
        return res.status(409).json({
          success: false,
          error: `Lead has already been converted to student with ID ${(lead as any).convertedToStudentId}`,
        });
      }

      const studentIdNumber = `STU${String(store.getState().students.length + 1).padStart(3, '0')}`;
      const student = {
        id: `stu-${Date.now()}`,
        studentIdNumber,
        studentId: studentIdNumber,
        name: lead.studentName,
        fullName: lead.studentName,
        email: lead.email,
        phone: lead.phone,
        courseId: courseId || null,
        admissionDate: new Date().toISOString(),
        feeStatus,
        studentStatus: 'ACTIVE',
        enrollmentStatus: 'ACTIVE',
        isDemoData: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.getState().students.unshift(student);
      lead.stage = 'Enrolled';
      (lead as any).convertedToStudentId = student.id;

      store.logAudit({
        userId: req.user?.id,
        userEmail: req.user?.email,
        action: 'LEAD_CONVERTED_TO_STUDENT',
        entityType: 'Student',
        entityId: student.id,
        details: { leadId: lead.id, studentIdNumber, studentName: student.name },
      });

      return res.status(201).json({
        success: true,
        message: 'Lead converted to student record successfully',
        student,
        lead,
      });
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to convert lead to student');
      return res.status(500).json({ success: false, error: 'Failed to convert lead to student record' });
    }
  }
);

export default router;
