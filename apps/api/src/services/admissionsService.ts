import {
  normalizeEmail,
  normalizePhone,
  calculateLeadScore,
  LeadSource,
  LeadStage,
  CounsellorRoutingResult,
} from '@team-b/shared';
import { store } from '../store/index.js';
import { logger } from '../logger.js';
import { getPrisma } from '../prisma.js';

export interface IngestLeadInput {
  studentName: string;
  email: string;
  phone: string;
  courseInterest: string;
  preferredStartDate?: string | null;
  preferredCounsellingTime?: string | null;
  source?: LeadSource;
  freeTextInterests?: string | null;
  communicationConsent?: boolean;
}

export function toPrismaStage(stage: string): any {
  if (stage === 'Counselling Booked') return 'Counselling_Booked';
  if (stage === 'Application Started') return 'Application_Started';
  return stage;
}

export function fromPrismaStage(stage: string): string {
  if (stage === 'Counselling_Booked') return 'Counselling Booked';
  if (stage === 'Application_Started') return 'Application Started';
  return stage;
}

export function formatDbLead(lead: any) {
  if (!lead) return lead;
  return {
    ...lead,
    stage: fromPrismaStage(lead.stage),
    preferredStartDate: lead.preferredStartDate ? new Date(lead.preferredStartDate).toISOString() : null,
    lastContactedAt: lead.lastContactedAt ? new Date(lead.lastContactedAt).toISOString() : null,
    createdAt: lead.createdAt ? new Date(lead.createdAt).toISOString() : new Date().toISOString(),
    updatedAt: lead.updatedAt ? new Date(lead.updatedAt).toISOString() : new Date().toISOString(),
  };
}

/**
 * In-memory counsellor routing for unit tests (when Prisma is inactive).
 */
export function routeLeadToCounsellor(courseInterest: string): CounsellorRoutingResult {
  const counsellors = store.getState().counsellors;

  const courseMatched = counsellors.filter((c) =>
    c.supportedCourses.some(
      (crs) => crs.toLowerCase() === courseInterest.toLowerCase()
    )
  );

  if (courseMatched.length === 0) {
    return {
      counsellorId: null,
      counsellorName: null,
      matchedReason: `No counsellor supports target course: '${courseInterest}'. Placed in unassigned fallback queue.`,
      isFallback: true,
      workload: 0,
      maxWorkload: 0,
    };
  }

  const now = new Date();
  const currentHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes()
  ).padStart(2, '0')}`;

  const availableCounsellors = courseMatched.filter((c) => {
    if (!c.isAvailable) return false;
    return currentHHMM >= c.workingHoursStart && currentHHMM <= c.workingHoursEnd;
  });

  const eligible = (availableCounsellors.length > 0 ? availableCounsellors : courseMatched).filter(
    (c) => c.isAvailable && c.currentWorkload < c.maxWorkload
  );

  if (eligible.length === 0) {
    return {
      counsellorId: null,
      counsellorName: null,
      matchedReason: 'All course-qualified counsellors are currently at maximum capacity or unavailable. Placed in triage fallback queue.',
      isFallback: true,
      workload: 0,
      maxWorkload: 0,
    };
  }

  eligible.sort((a, b) => {
    if (a.currentWorkload !== b.currentWorkload) {
      return a.currentWorkload - b.currentWorkload;
    }
    return a.id.localeCompare(b.id);
  });

  const selected = eligible[0];
  selected.currentWorkload += 1;

  return {
    counsellorId: selected.id,
    counsellorName: selected.name,
    matchedReason: `Matched on course compatibility ('${courseInterest}'), active working hours (${selected.workingHoursStart}-${selected.workingHoursEnd}), lowest workload (${selected.currentWorkload - 1}/${selected.maxWorkload}).`,
    isFallback: false,
    workload: selected.currentWorkload,
    maxWorkload: selected.maxWorkload,
  };
}

/**
 * Database-backed counsellor routing using persisted configured capacity and real assigned active leads.
 */
async function routeLeadToCounsellorDb(tx: any, courseInterest: string): Promise<CounsellorRoutingResult> {
  const counsellors = await tx.counsellor.findMany({
    include: { courses: true },
  });

  const activeLeadGroups = await tx.lead.groupBy({
    by: ['assignedCounsellorId'],
    where: {
      assignedCounsellorId: { not: null },
      stage: { notIn: ['Enrolled', 'Lost'] },
    },
    _count: { id: true },
  });

  const workloadMap = new Map<string, number>();
  for (const g of activeLeadGroups) {
    if (g.assignedCounsellorId) {
      workloadMap.set(g.assignedCounsellorId, g._count.id);
    }
  }

  const enriched = counsellors.map((c: any) => ({
    ...c,
    supportedCourses: (c.courses || []).map((cc: any) => cc.courseName),
    realWorkload: workloadMap.get(c.id) ?? 0,
  }));

  const courseMatched = enriched.filter((c: any) =>
    c.supportedCourses.some((crs: string) => crs.toLowerCase() === courseInterest.toLowerCase())
  );

  if (courseMatched.length === 0) {
    return {
      counsellorId: null,
      counsellorName: null,
      matchedReason: `No counsellor supports target course: '${courseInterest}'. Placed in unassigned fallback queue.`,
      isFallback: true,
      workload: 0,
      maxWorkload: 0,
    };
  }

  const now = new Date();
  const currentHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const withinHours = courseMatched.filter(
    (c: any) => c.isAvailable && currentHHMM >= c.workingHoursStart && currentHHMM <= c.workingHoursEnd
  );

  const eligible = (withinHours.length > 0 ? withinHours : courseMatched).filter(
    (c: any) => c.isAvailable && c.realWorkload < c.maxWorkload
  );

  if (eligible.length === 0) {
    return {
      counsellorId: null,
      counsellorName: null,
      matchedReason: 'All course-qualified counsellors are currently at maximum capacity or unavailable. Placed in triage fallback queue.',
      isFallback: true,
      workload: 0,
      maxWorkload: 0,
    };
  }

  eligible.sort((a: any, b: any) => {
    if (a.realWorkload !== b.realWorkload) return a.realWorkload - b.realWorkload;
    return a.id.localeCompare(b.id);
  });

  const selected = eligible[0];
  const nextWorkload = selected.realWorkload + 1;

  await tx.counsellor.update({
    where: { id: selected.id },
    data: { currentWorkload: nextWorkload },
  });

  return {
    counsellorId: selected.id,
    counsellorName: selected.name,
    matchedReason: `Matched on course compatibility ('${courseInterest}'), active working hours (${selected.workingHoursStart}-${selected.workingHoursEnd}), lowest workload (${selected.realWorkload}/${selected.maxWorkload}).`,
    isFallback: false,
    workload: nextWorkload,
    maxWorkload: selected.maxWorkload,
  };
}

/**
 * Lead Ingestion Engine:
 * Uses transactional PostgreSQL persistence when Prisma is active.
 */
export async function ingestLead(input: IngestLeadInput, ingestedBy = 'PUBLIC_API') {
  const rawEmail = input.email;
  const rawPhone = input.phone;
  const normalizedEmail = normalizeEmail(input.email);
  const normalizedPhone = normalizePhone(input.phone);

  const prisma = getPrisma();
  if (prisma) {
    return prisma.$transaction(async (tx) => {
      const existingLead = await tx.lead.findFirst({
        where: {
          OR: [{ email: normalizedEmail }, { phone: normalizedPhone }],
        },
      });

      if (existingLead) {
        logger.info({ existingId: existingLead.id }, 'Duplicate lead detected during PostgreSQL ingestion');

        const stageLabel = fromPrismaStage(existingLead.stage);
        const mergedInterests = input.freeTextInterests || existingLead.freeTextInterests;
        const newScore = calculateLeadScore({
          courseInterest: existingLead.courseInterest,
          preferredStartDate: existingLead.preferredStartDate,
          hasCommunicationConsent: existingLead.communicationConsent,
          preferredCounsellingTime: existingLead.preferredCounsellingTime,
          stage: stageLabel,
        });

        const updatedLead = await tx.lead.update({
          where: { id: existingLead.id },
          data: {
            freeTextInterests: mergedInterests,
            score: newScore.total,
            scoreCategory: newScore.category as any,
            scoreDetails: newScore as any,
          },
        });

        await tx.leadMergeReview.create({
          data: {
            existingLeadId: existingLead.id,
            incomingData: input as any,
            matchType: existingLead.email === normalizedEmail ? 'EMAIL_MATCH' : 'PHONE_MATCH',
            status: 'MERGED',
          },
        });

        await tx.auditLog.create({
          data: {
            userEmail: ingestedBy,
            action: 'LEAD_DUPLICATE_MERGED',
            entityType: 'Lead',
            entityId: existingLead.id,
            details: {
              incomingSource: input.source || 'WEB_FORM',
              match: existingLead.email === normalizedEmail ? 'EMAIL' : 'PHONE',
            },
          },
        });

        return {
          lead: formatDbLead(updatedLead),
          isDuplicate: true,
          duplicateReason: `Matched existing lead TB-${existingLead.id.slice(0, 8)} by ${
            existingLead.email === normalizedEmail ? 'Email' : 'Phone'
          }`,
        };
      }

      const routing = await routeLeadToCounsellorDb(tx, input.courseInterest);

      const scoreResult = calculateLeadScore({
        courseInterest: input.courseInterest,
        preferredStartDate: input.preferredStartDate,
        hasCommunicationConsent: Boolean(input.communicationConsent),
        preferredCounsellingTime: input.preferredCounsellingTime,
        stage: 'New',
      });

      const leadId = `lead-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const now = new Date();
      const aiDraftSummary = generateDeterministicSummary(
        input.studentName,
        input.courseInterest,
        input.freeTextInterests
      );

      const createdLead = await tx.lead.create({
        data: {
          id: leadId,
          studentName: input.studentName.trim(),
          email: normalizedEmail,
          phone: normalizedPhone,
          rawEmail,
          rawPhone,
          courseInterest: input.courseInterest.trim(),
          preferredStartDate: input.preferredStartDate ? new Date(input.preferredStartDate) : null,
          preferredCounsellingTime: input.preferredCounsellingTime || null,
          source: (input.source || 'WEB_FORM') as any,
          stage: 'New',
          score: scoreResult.total,
          scoreCategory: scoreResult.category as any,
          scoreDetails: scoreResult as any,
          assignedCounsellorId: routing.counsellorId,
          freeTextInterests: input.freeTextInterests || null,
          aiSummary: aiDraftSummary,
          communicationConsent: Boolean(input.communicationConsent),
          optedOut: false,
        },
      });

      await tx.leadScoreHistory.create({
        data: {
          leadId: createdLead.id,
          total: scoreResult.total,
          category: scoreResult.category as any,
          factors: scoreResult.factors as any,
          reasons: scoreResult.reasons as any,
        },
      });

      await tx.leadStageHistory.create({
        data: {
          leadId: createdLead.id,
          fromStage: 'New',
          toStage: 'New',
          changedBy: ingestedBy,
          note: 'Initial lead ingestion and validation',
        },
      });

      if (routing.counsellorId) {
        await tx.leadAssignment.create({
          data: {
            leadId: createdLead.id,
            counsellorId: routing.counsellorId,
            assignedBy: ingestedBy,
            reason: routing.matchedReason,
          },
        });

        await tx.followUpTask.create({
          data: {
            leadId: createdLead.id,
            counsellorId: routing.counsellorId,
            attemptNumber: 1,
            dueAt: new Date(now.getTime() + 15 * 60 * 1000),
            scheduledAt: now,
            status: 'OPEN',
            notes: `SLA Initial Contact Task (15 min SLA). ${routing.matchedReason}`,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          userEmail: ingestedBy,
          action: 'LEAD_INGESTED',
          entityType: 'Lead',
          entityId: createdLead.id,
          details: {
            score: scoreResult.total,
            category: scoreResult.category,
            routedTo: routing.counsellorId,
          },
        },
      });

      return {
        lead: formatDbLead(createdLead),
        isDuplicate: false,
        routing,
      };
    });
  }

  // In-memory test path
  const leads = store.getState().leads;
  const existingLead = leads.find(
    (l) => l.email === normalizedEmail || l.phone === normalizedPhone
  );

  if (existingLead) {
    logger.info({ existingId: existingLead.id }, 'Duplicate lead detected during ingestion');

    const updatedLead = {
      ...existingLead,
      updatedAt: new Date().toISOString(),
      freeTextInterests: input.freeTextInterests || existingLead.freeTextInterests,
    };

    const newScore = calculateLeadScore({
      courseInterest: updatedLead.courseInterest,
      preferredStartDate: updatedLead.preferredStartDate,
      hasCommunicationConsent: updatedLead.communicationConsent,
      preferredCounsellingTime: updatedLead.preferredCounsellingTime,
      stage: updatedLead.stage,
    });

    updatedLead.score = newScore.total;
    updatedLead.scoreCategory = newScore.category;
    updatedLead.scoreDetails = newScore;

    store.getState().leadMergeReviews.push({
      id: `rev-${Date.now()}`,
      existingLeadId: existingLead.id,
      incomingData: input,
      matchType: existingLead.email === normalizedEmail ? 'EMAIL_MATCH' : 'PHONE_MATCH',
      status: 'MERGED',
      createdAt: new Date().toISOString(),
    });

    store.logAudit({
      action: 'LEAD_DUPLICATE_MERGED',
      entityType: 'Lead',
      entityId: existingLead.id,
      details: { incomingSource: input.source, match: existingLead.email === normalizedEmail ? 'EMAIL' : 'PHONE' },
    });

    return {
      lead: updatedLead,
      isDuplicate: true,
      duplicateReason: `Matched existing lead TB-${existingLead.id.slice(0, 8)} by ${
        existingLead.email === normalizedEmail ? 'Email' : 'Phone'
      }`,
    };
  }

  const routing = routeLeadToCounsellor(input.courseInterest);

  const scoreResult = calculateLeadScore({
    courseInterest: input.courseInterest,
    preferredStartDate: input.preferredStartDate,
    hasCommunicationConsent: Boolean(input.communicationConsent),
    preferredCounsellingTime: input.preferredCounsellingTime,
    stage: 'New',
  });

  const leadId = `lead-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date();
  const aiDraftSummary = generateDeterministicSummary(input.studentName, input.courseInterest, input.freeTextInterests);

  const newLead = {
    id: leadId,
    studentName: input.studentName,
    email: normalizedEmail,
    phone: normalizedPhone,
    rawEmail,
    rawPhone,
    courseInterest: input.courseInterest,
    preferredStartDate: input.preferredStartDate || null,
    preferredCounsellingTime: input.preferredCounsellingTime || null,
    source: input.source || 'WEB_FORM',
    stage: 'New' as LeadStage,
    score: scoreResult.total,
    scoreCategory: scoreResult.category,
    scoreDetails: scoreResult,
    assignedCounsellorId: routing.counsellorId,
    freeTextInterests: input.freeTextInterests || null,
    aiSummary: aiDraftSummary,
    communicationConsent: Boolean(input.communicationConsent),
    optedOut: false,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  store.getState().leads.unshift(newLead);

  if (routing.counsellorId) {
    store.getState().leadAssignments.push({
      id: `asgn-${Date.now()}`,
      leadId: newLead.id,
      counsellorId: routing.counsellorId,
      assignedBy: ingestedBy,
      reason: routing.matchedReason,
      createdAt: now.toISOString(),
    });

    const dueAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
    store.getState().followUpTasks.push({
      id: `task-fu-${Date.now()}`,
      leadId: newLead.id,
      counsellorId: routing.counsellorId,
      attemptNumber: 1,
      dueAt,
      scheduledAt: now.toISOString(),
      status: 'OPEN',
      notes: `SLA Initial Contact Task (15 min SLA). ${routing.matchedReason}`,
      isOverdue: false,
      createdAt: now.toISOString(),
    });
  }

  store.getState().leadStageHistory.push({
    id: `stage-${Date.now()}`,
    leadId: newLead.id,
    fromStage: null,
    toStage: 'New',
    changedBy: ingestedBy,
    note: 'Initial lead ingestion and validation',
    createdAt: now.toISOString(),
  });

  store.logAudit({
    action: 'LEAD_INGESTED',
    entityType: 'Lead',
    entityId: newLead.id,
    details: { score: scoreResult.total, category: scoreResult.category, routedTo: routing.counsellorId },
  });

  return {
    lead: newLead,
    isDuplicate: false,
    routing,
  };
}

export function generateDeterministicSummary(
  name: string,
  course: string,
  freeText?: string | null
): string {
  if (!freeText || freeText.trim().length === 0) {
    return `[DRAFT - AI SUMMARY] Applicant ${name} indicated interest in ${course}. No additional background notes supplied. Initial contact recommended.`;
  }
  return `[DRAFT - AI SUMMARY] Applicant ${name} expressed interest in ${course}. Focus areas: "${freeText.trim()}". Recommended action: Highlight curriculum alignment and schedule demo class.`;
}

export function generateDeterministicCounsellorReply(
  leadName: string,
  courseName: string,
  counsellorName: string
): string {
  return `[DRAFT - REQUIRES COUNSELLOR APPROVAL] Dear ${leadName}, thank you for your interest in Team B Coaching Institute's ${courseName} program. I am ${counsellorName}, your assigned admissions advisor. I would love to answer your questions and arrange a free counselling session at your convenience. Please let me know if this time suits you!`;
}

function buildLeadIntelligence(lead: any, counsellor: any, routing: CounsellorRoutingResult) {
  const scoreResult = calculateLeadScore({
    courseInterest: lead.courseInterest,
    preferredStartDate: lead.preferredStartDate,
    hasCommunicationConsent: lead.communicationConsent,
    preferredCounsellingTime: lead.preferredCounsellingTime,
    stage: lead.stage,
  });

  let recoveryPriority: 'HIGH' | 'MEDIUM' | 'LOW' = 'LOW';
  const recoveryTriggers: string[] = [];

  const now = Date.now();
  const leadAgeHours = Math.round((now - new Date(lead.createdAt).getTime()) / (1000 * 60 * 60));

  if (lead.stage === 'New' && leadAgeHours > 2) {
    recoveryPriority = 'HIGH';
    recoveryTriggers.push(`Initial SLA exceeded: Lead untouched for ${leadAgeHours} hours.`);
  }

  if (lead.stage === 'Lost') {
    recoveryPriority = lead.score >= 50 ? 'HIGH' : 'MEDIUM';
    recoveryTriggers.push(`Candidate marked as Lost: ${lead.lossReason || 'No loss reason recorded'}. Candidate profile indicates high salvage potential.`);
  }

  if (['Contacted', 'Counselling Booked'].includes(lead.stage) && leadAgeHours > 72) {
    recoveryPriority = 'MEDIUM';
    recoveryTriggers.push('Follow-up inactivity over 72 hours.');
  }

  return {
    leadId: lead.id,
    studentName: lead.studentName,
    courseInterest: lead.courseInterest,
    priority: scoreResult.category,
    score: scoreResult.total,
    scoreBreakdown: scoreResult.factors,
    reasons: scoreResult.reasons,
    aiProvider: 'DETERMINISTIC_FALLBACK (DEMO MODE)',
    recommendations: {
      counsellor: {
        currentCounsellorId: lead.assignedCounsellorId,
        currentCounsellorName: counsellor?.name || 'Unassigned',
        recommendedCounsellorId: routing.counsellorId,
        recommendedCounsellorName: routing.counsellorName,
        routingJustification: routing.matchedReason,
      },
      nextAction: {
        channel: lead.communicationConsent ? 'WHATSAPP' : 'PHONE',
        recommendedTiming: lead.preferredCounsellingTime || 'Between 10:00 AM and 01:00 PM',
        suggestedSubject: `Invitation to ${lead.courseInterest} Academic Counselling Session`,
        talkingPoints: [
          `Highlight recent Team B rank achievements in ${lead.courseInterest}`,
          lead.freeTextInterests ? `Address applicant focus area: "${lead.freeTextInterests}"` : 'Offer free diagnostic scholarship test',
          'Explain weekend vs. weekday batch flexibility',
        ],
      },
      conversionRecovery: {
        requiresRecovery: recoveryTriggers.length > 0,
        recoveryPriority,
        triggers: recoveryTriggers,
        suggestedRecoveryStrategy: lead.stage === 'Lost'
          ? 'Special scholarship discount or masterclass invite outreach.'
          : 'Urgent counsellor telephone outreach with personalized course syllabus.',
      },
    },
  };
}

export async function analyzeLeadIntelligenceAsync(leadId: string) {
  const prisma = getPrisma();
  if (prisma) {
    const dbLead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: { assignedCounsellor: true },
    });
    if (!dbLead) return null;

    const lead = formatDbLead(dbLead);
    // Read-only routing preview without mutating DB workload
    const counsellors = await prisma.counsellor.findMany({ include: { courses: true } });
    const activeGroups = await prisma.lead.groupBy({
      by: ['assignedCounsellorId'],
      where: { assignedCounsellorId: { not: null }, stage: { notIn: ['Enrolled', 'Lost'] } },
      _count: { id: true },
    });
    const workloadMap = new Map<string, number>(
      activeGroups.filter((g) => g.assignedCounsellorId).map((g) => [g.assignedCounsellorId!, g._count.id])
    );
    const eligible = counsellors
      .filter((c) => c.isAvailable && c.courses.some((cc) => cc.courseName.toLowerCase() === lead.courseInterest.toLowerCase()))
      .map((c) => ({ ...c, realWorkload: workloadMap.get(c.id) ?? 0 }))
      .filter((c) => c.realWorkload < c.maxWorkload)
      .sort((a, b) => a.realWorkload - b.realWorkload || a.id.localeCompare(b.id));

    const routing: CounsellorRoutingResult = eligible[0]
      ? {
          counsellorId: eligible[0].id,
          counsellorName: eligible[0].name,
          matchedReason: `Matched on course compatibility ('${lead.courseInterest}'), lowest active workload (${eligible[0].realWorkload}/${eligible[0].maxWorkload}).`,
          isFallback: false,
          workload: eligible[0].realWorkload,
          maxWorkload: eligible[0].maxWorkload,
        }
      : {
          counsellorId: null,
          counsellorName: null,
          matchedReason: 'No eligible counsellor currently available for this course.',
          isFallback: true,
          workload: 0,
          maxWorkload: 0,
        };

    return buildLeadIntelligence(lead, dbLead.assignedCounsellor, routing);
  }

  return analyzeLeadIntelligence(leadId);
}

export function analyzeLeadIntelligence(leadId: string) {
  const lead = store.getState().leads.find((l) => l.id === leadId);
  if (!lead) return null;
  const routing = routeLeadToCounsellor(lead.courseInterest);
  const counsellor = store.getState().counsellors.find((c) => c.id === lead.assignedCounsellorId);
  return buildLeadIntelligence(lead, counsellor, routing);
}

export async function identifyConversionRecoveryLeadsAsync() {
  const prisma = getPrisma();
  const leads = prisma
    ? (await prisma.lead.findMany({ orderBy: { createdAt: 'desc' } })).map(formatDbLead)
    : store.getState().leads;

  const now = Date.now();
  return leads
    .map((lead) => {
      const ageHours = Math.round((now - new Date(lead.createdAt).getTime()) / (1000 * 60 * 60));
      const isLost = lead.stage === 'Lost';
      const isNewUncontacted = lead.stage === 'New' && ageHours > 1;
      const isStalled = ['Contacted', 'Counselling Booked'].includes(lead.stage) && ageHours > 48;

      let urgency: 'HIGH' | 'MEDIUM' | 'LOW' | null = null;
      let reason = '';

      if (isLost && lead.score >= 50) {
        urgency = 'HIGH';
        reason = `High-potential lead (${lead.score} pts) marked Lost: ${lead.lossReason || 'Fee or timing constraint'}`;
      } else if (isNewUncontacted) {
        urgency = 'HIGH';
        reason = `SLA breached: New enquiry uncontacted for ${ageHours}h`;
      } else if (isStalled) {
        urgency = 'MEDIUM';
        reason = `Stalled progression in stage '${lead.stage}' for ${ageHours}h`;
      } else if (isLost) {
        urgency = 'LOW';
        reason = `Standard re-nurture candidate: Lost reason: ${lead.lossReason || 'Unknown'}`;
      }

      if (!urgency) return null;

      return {
        id: lead.id,
        studentName: lead.studentName,
        email: lead.email,
        phone: lead.phone,
        courseInterest: lead.courseInterest,
        stage: lead.stage,
        score: lead.score,
        scoreCategory: lead.scoreCategory,
        recoveryUrgency: urgency,
        recoveryReason: reason,
        suggestedAction: isLost ? 'Offer scholarship waiver / demo masterclass' : 'Immediate priority telephone follow-up',
      };
    })
    .filter(Boolean);
}

export function identifyConversionRecoveryLeads() {
  const leads = store.getState().leads;
  const now = Date.now();

  return leads
    .map((lead) => {
      const ageHours = Math.round((now - new Date(lead.createdAt).getTime()) / (1000 * 60 * 60));
      const isLost = lead.stage === 'Lost';
      const isNewUncontacted = lead.stage === 'New' && ageHours > 1;
      const isStalled = ['Contacted', 'Counselling Booked'].includes(lead.stage) && ageHours > 48;

      let urgency: 'HIGH' | 'MEDIUM' | 'LOW' | null = null;
      let reason = '';

      if (isLost && lead.score >= 50) {
        urgency = 'HIGH';
        reason = `High-potential lead (${lead.score} pts) marked Lost: ${lead.lossReason || 'Fee or timing constraint'}`;
      } else if (isNewUncontacted) {
        urgency = 'HIGH';
        reason = `SLA breached: New enquiry uncontacted for ${ageHours}h`;
      } else if (isStalled) {
        urgency = 'MEDIUM';
        reason = `Stalled progression in stage '${lead.stage}' for ${ageHours}h`;
      } else if (isLost) {
        urgency = 'LOW';
        reason = `Standard re-nurture candidate: Lost reason: ${lead.lossReason || 'Unknown'}`;
      }

      if (!urgency) return null;

      return {
        id: lead.id,
        studentName: lead.studentName,
        email: lead.email,
        phone: lead.phone,
        courseInterest: lead.courseInterest,
        stage: lead.stage,
        score: lead.score,
        scoreCategory: lead.scoreCategory,
        recoveryUrgency: urgency,
        recoveryReason: reason,
        suggestedAction: isLost ? 'Offer scholarship waiver / demo masterclass' : 'Immediate priority telephone follow-up',
      };
    })
    .filter(Boolean);
}
