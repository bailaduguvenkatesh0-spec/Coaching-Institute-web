import {
  calculateAttendancePercentage,
  computeAttendanceMetrics,
  getISOWeekString,
  AttendanceStatus,
  AtRiskRule,
  AtRiskSeverity,
  CSVImportResult,
} from '@team-b/shared';
import { store } from '../store/index.js';
import { logger } from '../logger.js';
import { getPrisma } from '../prisma.js';
import { getEffectiveSystemSettings } from '../routes/auth.js';

export interface AttendanceImportRow {
  studentIdNumber: string;
  classCode: string;
  date: string; // YYYY-MM-DD
  status: 'PRESENT' | 'ABSENT' | 'EXCUSED' | 'LATE';
  remarks?: string;
}

export interface AssessmentImportRow {
  studentIdNumber: string;
  subjectCode: string;
  assessmentDate: string; // YYYY-MM-DD
  assessmentTitle: string;
  scoreObtained: number;
  maxScore: number;
  assessmentType?: string;
}

/**
 * Evaluate At-Risk rules for a student in PostgreSQL:
 * 1. Consecutive absences >= threshold (default 3)
 * 2. Low attendance < threshold (default 75%) in 30-day window (min 5 classes held)
 * 3. Assessment decline over 3 consecutive scores
 * 4. Missing assignments >= threshold (default 3)
 */
export async function evaluateStudentAtRiskRulesAsync(studentId: string): Promise<any[]> {
  const prisma = getPrisma();
  if (!prisma) {
    return evaluateStudentAtRiskRules(studentId);
  }

  const student = await prisma.student.findUnique({ where: { id: studentId } });
  if (!student) return [];

  const settings = await getEffectiveSystemSettings();
  const consecutiveLimit = Number(settings.consecutiveAbsenceLimit ?? 3);
  const attendanceThreshold = Number(settings.attendanceWarningThresholdPercent ?? 75);
  const missingAssignmentsLimit = Number(settings.missingAssignmentsLimit ?? 3);

  const [attRecords, assessments, assignments, existingFlags, coordinatorUser] = await Promise.all([
    prisma.attendanceRecord.findMany({
      where: { studentId },
      orderBy: { date: 'asc' },
    }),
    prisma.assessmentRecord.findMany({
      where: { studentId },
      orderBy: { assessmentDate: 'asc' },
    }),
    prisma.assignmentRecord.findMany({
      where: { studentId, status: 'MISSING' },
    }),
    prisma.engagementFlag.findMany({
      where: { studentId, status: 'ACTIVE' },
    }),
    prisma.user.findFirst({
      where: {
        role: { in: ['ACADEMIC_COORDINATOR', 'MANAGER', 'ADMIN'] as any },
        isActive: true,
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const metrics = computeAttendanceMetrics(
    studentId,
    attRecords.map((r) => ({ status: r.status as AttendanceStatus, date: r.date })),
    30
  );

  const flagsToCreate: Array<{
    rule: AtRiskRule;
    severity: AtRiskSeverity;
    evidence: string;
    observationWindowStart: Date;
    observationWindowEnd: Date;
    suggestedAction: string;
  }> = [];

  // Rule 1: Consecutive Absences
  if (metrics.consecutiveAbsences >= consecutiveLimit) {
    const hasActive = existingFlags.some((f) => f.rule === 'CONSECUTIVE_ABSENCES');
    if (!hasActive) {
      flagsToCreate.push({
        rule: 'CONSECUTIVE_ABSENCES',
        severity: 'HIGH',
        evidence: `Student recorded ${metrics.consecutiveAbsences} consecutive unexcused absences.`,
        observationWindowStart: new Date(metrics.windowStartDate),
        observationWindowEnd: new Date(metrics.windowEndDate),
        suggestedAction: 'Immediate telephone outreach to guardian to confirm student wellbeing.',
      });
    }
  }

  // Rule 2: Low Attendance in 30-day window
  if (metrics.classesHeld >= 5 && metrics.attendancePercentage < attendanceThreshold) {
    const hasActive = existingFlags.some((f) => f.rule === 'LOW_ATTENDANCE_WINDOW');
    if (!hasActive) {
      flagsToCreate.push({
        rule: 'LOW_ATTENDANCE_WINDOW',
        severity: 'MEDIUM',
        evidence: `Attendance dropped to ${metrics.attendancePercentage}% (below ${attendanceThreshold}% threshold) over past 30 days (${metrics.classesPresent}/${metrics.classesHeld} classes).`,
        observationWindowStart: new Date(metrics.windowStartDate),
        observationWindowEnd: new Date(metrics.windowEndDate),
        suggestedAction: 'Conduct attendance review meeting with student and send warning alert.',
      });
    }
  }

  // Rule 4: Missing Assignments
  if (assignments.length >= missingAssignmentsLimit) {
    const hasActive = existingFlags.some((f) => f.rule === 'MISSING_ASSIGNMENTS');
    if (!hasActive) {
      flagsToCreate.push({
        rule: 'MISSING_ASSIGNMENTS',
        severity: 'MEDIUM',
        evidence: `Student has ${assignments.length} overdue/missing assignments (threshold: ${missingAssignmentsLimit}).`,
        observationWindowStart: new Date(metrics.windowStartDate),
        observationWindowEnd: new Date(metrics.windowEndDate),
        suggestedAction: 'Assign peer-tutor catch-up session and check academic workload.',
      });
    }
  }

  // Rule 5: Assessment Decline over 3 consecutive scores
  if (assessments.length >= 3) {
    const last3 = assessments.slice(-3);
    if (last3[0].percentage > last3[1].percentage && last3[1].percentage > last3[2].percentage) {
      const hasActive = existingFlags.some((f) => f.rule === 'ASSESSMENT_DECLINE');
      if (!hasActive) {
        flagsToCreate.push({
          rule: 'ASSESSMENT_DECLINE',
          severity: 'MEDIUM',
          evidence: `Academic decline observed over 3 consecutive assessments: ${last3[0].percentage}% -> ${last3[1].percentage}% -> ${last3[2].percentage}%.`,
          observationWindowStart: new Date(last3[0].assessmentDate),
          observationWindowEnd: new Date(last3[2].assessmentDate),
          suggestedAction: 'Arrange 1-on-1 subject remediation doubt clearing session with teacher.',
        });
      }
    }
  }

  if (flagsToCreate.length === 0) return [];

  const createdFlags: any[] = [];
  await prisma.$transaction(async (tx) => {
    for (const f of flagsToCreate) {
      const flag = await tx.engagementFlag.upsert({
        where: {
          studentId_rule_observationWindowStart_observationWindowEnd: {
            studentId,
            rule: f.rule,
            observationWindowStart: f.observationWindowStart,
            observationWindowEnd: f.observationWindowEnd,
          },
        },
        update: {
          severity: f.severity,
          evidence: f.evidence,
          suggestedAction: f.suggestedAction,
          status: 'ACTIVE',
        },
        create: {
          studentId,
          rule: f.rule,
          severity: f.severity,
          evidence: f.evidence,
          observationWindowStart: f.observationWindowStart,
          observationWindowEnd: f.observationWindowEnd,
          suggestedAction: f.suggestedAction,
          status: 'ACTIVE',
        },
      });
      createdFlags.push(flag);

      if (coordinatorUser) {
        const existingOpenTask = await tx.interventionTask.findFirst({
          where: { studentId, flagId: flag.id, status: 'OPEN' },
        });
        if (!existingOpenTask) {
          await tx.interventionTask.create({
            data: {
              studentId,
              flagId: flag.id,
              coordinatorId: coordinatorUser.id,
              severity: flag.severity,
              evidence: flag.evidence,
              recommendedAction: flag.suggestedAction,
              dueDate: new Date(Date.now() + 48 * 60 * 60 * 1000),
              status: 'OPEN',
              notes: 'Auto-generated by At-Risk Engine',
            },
          });
        }
      }
    }
  });

  return createdFlags;
}

/**
 * Async CSV Import Engine for Attendance (PostgreSQL transactional + Unit-test in-memory)
 */
export async function processAttendanceImportAsync(
  rows: AttendanceImportRow[],
  fileName = 'attendance_upload.csv',
  commit = true
): Promise<CSVImportResult> {
  const batchId = `batch-att-${Date.now()}`;
  const prisma = getPrisma();

  let students: any[] = [];
  let classes: any[] = [];
  let existingRecords: any[] = [];

  if (prisma) {
    const [dbStudents, dbClasses, dbRecords] = await Promise.all([
      prisma.student.findMany({
        select: { id: true, studentIdNumber: true, studentId: true, name: true },
      }),
      prisma.class.findMany({
        select: { id: true, classCode: true, name: true },
      }),
      prisma.attendanceRecord.findMany({
        select: { studentId: true, classId: true, date: true },
      }),
    ]);
    students = dbStudents;
    classes = dbClasses;
    existingRecords = dbRecords;
  } else {
    students = store.getState().students;
    classes = store.getState().classes;
    existingRecords = store.getState().attendanceRecords;
  }

  const errors: { row: number; error: string; data?: any }[] = [];
  const validRecords: any[] = [];
  let duplicateRows = 0;
  const batchKeys = new Set<string>();

  rows.forEach((row, idx) => {
    const rowNum = idx + 1;

    if (!row.studentIdNumber || row.studentIdNumber.trim() === '') {
      errors.push({ row: rowNum, error: 'Student ID Number is required', data: row });
      return;
    }
    const targetStudentId = row.studentIdNumber.trim().toLowerCase();
    const student = students.find(
      (s) =>
        (s.studentIdNumber && s.studentIdNumber.toLowerCase() === targetStudentId) ||
        (s.studentId && s.studentId.toLowerCase() === targetStudentId) ||
        (s.id && s.id.toLowerCase() === targetStudentId)
    );
    if (!student) {
      errors.push({
        row: rowNum,
        error: `Unknown Student ID '${row.studentIdNumber}'. Student not found in database.`,
        data: row,
      });
      return;
    }

    if (!row.date || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      errors.push({ row: rowNum, error: 'Invalid date format. Expected YYYY-MM-DD.', data: row });
      return;
    }

    const parsedDate = new Date(`${row.date}T09:00:00.000Z`);
    if (isNaN(parsedDate.getTime())) {
      errors.push({ row: rowNum, error: `Invalid calendar date '${row.date}'.`, data: row });
      return;
    }

    const targetClassCode = (row.classCode || '').trim().toLowerCase();
    const targetClass = classes.find(
      (c) =>
        (c.classCode && c.classCode.toLowerCase() === targetClassCode) ||
        (c.id && c.id.toLowerCase() === targetClassCode)
    );
    if (!targetClass) {
      errors.push({
        row: rowNum,
        error: `Unknown Class Code '${row.classCode}'. Class not found.`,
        data: row,
      });
      return;
    }

    const validStatuses = ['PRESENT', 'ABSENT', 'EXCUSED', 'LATE'];
    if (!validStatuses.includes(row.status)) {
      errors.push({
        row: rowNum,
        error: `Invalid status '${row.status}'. Must be one of: ${validStatuses.join(', ')}`,
        data: row,
      });
      return;
    }

    const uniqueKey = `${student.id}_${targetClass.id}_${row.date}`;
    if (batchKeys.has(uniqueKey)) {
      duplicateRows++;
      errors.push({
        row: rowNum,
        error: `Duplicate entry in batch: Student ${row.studentIdNumber} already has attendance for ${row.date} in class ${row.classCode}`,
        data: row,
      });
      return;
    }
    batchKeys.add(uniqueKey);

    const isAlreadyStored = existingRecords.some((r) => {
      const rDate = r.date ? (typeof r.date === 'string' ? r.date : new Date(r.date).toISOString()) : '';
      return r.studentId === student.id && r.classId === targetClass.id && rDate.startsWith(row.date);
    });
    if (isAlreadyStored) {
      duplicateRows++;
      errors.push({
        row: rowNum,
        error: `Duplicate record in database: Attendance already recorded for student ${row.studentIdNumber} on ${row.date}`,
        data: row,
      });
      return;
    }

    validRecords.push({
      id: `att-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
      studentId: student.id,
      classId: targetClass.id,
      date: `${row.date}T09:00:00.000Z`,
      status: row.status,
      remarks: row.remarks || null,
      batchId,
      createdAt: new Date().toISOString(),
    });
  });

  const totalRows = rows.length;
  const validCount = validRecords.length;
  const rejectedCount = errors.length;
  const batchStatus = rejectedCount === 0 ? 'COMPLETED' : validCount > 0 ? 'PARTIAL' : 'FAILED';

  if (commit) {
    if (prisma) {
      await prisma.$transaction(async (tx) => {
        await tx.importBatch.create({
          data: {
            id: batchId,
            type: 'ATTENDANCE',
            fileName,
            totalRows,
            validRows: validCount,
            rejectedRows: rejectedCount,
            duplicateRows,
            status: batchStatus,
          },
        });

        if (errors.length > 0) {
          await tx.importError.createMany({
            data: errors.map((err) => ({
              batchId,
              rowNumber: err.row,
              rawData: (err.data || {}) as any,
              errorMessage: err.error,
            })),
          });
        }

        if (validCount > 0) {
          await tx.attendanceRecord.createMany({
            data: validRecords.map((r) => ({
              id: r.id,
              studentId: r.studentId,
              classId: r.classId,
              date: new Date(r.date),
              status: r.status,
              remarks: r.remarks,
              batchId: r.batchId,
            })),
            skipDuplicates: true,
          });
        }
      });

      const uniqueStudentIds = Array.from(new Set(validRecords.map((r) => r.studentId)));
      for (const sid of uniqueStudentIds) {
        await evaluateStudentAtRiskRulesAsync(sid);
      }
    } else if (validCount > 0) {
      store.getState().attendanceRecords.push(...validRecords);

      store.getState().importBatches.unshift({
        id: batchId,
        type: 'ATTENDANCE',
        fileName,
        totalRows,
        validRows: validCount,
        rejectedRows: rejectedCount,
        duplicateRows,
        status: rejectedCount === 0 ? 'COMPLETED' : 'PARTIAL',
        createdAt: new Date().toISOString(),
      });

      errors.forEach((err) => {
        store.getState().importErrors.push({
          id: `err-${batchId}-${err.row}`,
          batchId,
          rowNumber: err.row,
          rawData: err.data || {},
          errorMessage: err.error,
          createdAt: new Date().toISOString(),
        });
      });

      const uniqueStudentIds = Array.from(new Set(validRecords.map((r) => r.studentId)));
      uniqueStudentIds.forEach((sid) => evaluateStudentAtRiskRules(sid));
    }
  }

  return {
    importBatchId: batchId,
    totalRows,
    validRows: validCount,
    rejectedRows: rejectedCount,
    duplicateRows,
    errors,
    importedRecordsCount: commit ? validCount : 0,
    status: batchStatus as any,
    validRecords: commit ? validRecords : [],
    committed: commit,
  };
}

/**
 * Synchronous CSV Import wrapper used by legacy unit tests when Prisma is off
 */
export function processAttendanceImport(
  rows: AttendanceImportRow[],
  fileName = 'attendance_upload.csv',
  commit = true
): CSVImportResult {
  const batchId = `batch-att-${Date.now()}`;
  const students = store.getState().students;
  const classes = store.getState().classes;
  const existingRecords = store.getState().attendanceRecords;

  const errors: { row: number; error: string; data?: any }[] = [];
  const validRecords: any[] = [];
  let duplicateRows = 0;
  const batchKeys = new Set<string>();

  rows.forEach((row, idx) => {
    const rowNum = idx + 1;

    if (!row.studentIdNumber || row.studentIdNumber.trim() === '') {
      errors.push({ row: rowNum, error: 'Student ID Number is required', data: row });
      return;
    }
    const student = students.find(
      (s) => s.studentIdNumber.toLowerCase() === row.studentIdNumber.trim().toLowerCase()
    );
    if (!student) {
      errors.push({
        row: rowNum,
        error: `Unknown Student ID '${row.studentIdNumber}'. Student not found in database.`,
        data: row,
      });
      return;
    }

    if (!row.date || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      errors.push({ row: rowNum, error: 'Invalid date format. Expected YYYY-MM-DD.', data: row });
      return;
    }

    const targetClass = classes.find(
      (c) => c.classCode.toLowerCase() === (row.classCode || '').trim().toLowerCase()
    );
    if (!targetClass) {
      errors.push({
        row: rowNum,
        error: `Unknown Class Code '${row.classCode}'. Class not found.`,
        data: row,
      });
      return;
    }

    const validStatuses = ['PRESENT', 'ABSENT', 'EXCUSED', 'LATE'];
    if (!validStatuses.includes(row.status)) {
      errors.push({
        row: rowNum,
        error: `Invalid status '${row.status}'. Must be one of: ${validStatuses.join(', ')}`,
        data: row,
      });
      return;
    }

    const uniqueKey = `${student.id}_${targetClass.id}_${row.date}`;
    if (batchKeys.has(uniqueKey)) {
      duplicateRows++;
      errors.push({
        row: rowNum,
        error: `Duplicate entry in batch: Student ${row.studentIdNumber} already has attendance for ${row.date} in class ${row.classCode}`,
        data: row,
      });
      return;
    }
    batchKeys.add(uniqueKey);

    const isAlreadyStored = existingRecords.some(
      (r) => r.studentId === student.id && r.classId === targetClass.id && r.date.startsWith(row.date)
    );
    if (isAlreadyStored) {
      duplicateRows++;
      errors.push({
        row: rowNum,
        error: `Duplicate record in database: Attendance already recorded for student ${row.studentIdNumber} on ${row.date}`,
        data: row,
      });
      return;
    }

    validRecords.push({
      id: `att-${Date.now()}-${idx}`,
      studentId: student.id,
      classId: targetClass.id,
      date: `${row.date}T09:00:00.000Z`,
      status: row.status,
      remarks: row.remarks || null,
      batchId,
      createdAt: new Date().toISOString(),
    });
  });

  const totalRows = rows.length;
  const validCount = validRecords.length;
  const rejectedCount = errors.length;

  if (commit && validCount > 0) {
    store.getState().attendanceRecords.push(...validRecords);

    store.getState().importBatches.unshift({
      id: batchId,
      type: 'ATTENDANCE',
      fileName,
      totalRows,
      validRows: validCount,
      rejectedRows: rejectedCount,
      duplicateRows,
      status: rejectedCount === 0 ? 'COMPLETED' : 'PARTIAL',
      createdAt: new Date().toISOString(),
    });

    errors.forEach((err) => {
      store.getState().importErrors.push({
        id: `err-${Date.now()}-${err.row}`,
        batchId,
        rowNumber: err.row,
        rawData: err.data || {},
        errorMessage: err.error,
        createdAt: new Date().toISOString(),
      });
    });

    const affectedStudentIds = [...new Set(validRecords.map((r) => r.studentId))];
    affectedStudentIds.forEach((studentId) => {
      evaluateStudentAtRiskRules(studentId);
    });
  }

  return {
    importBatchId: batchId,
    totalRows,
    validRows: validCount,
    rejectedRows: rejectedCount,
    duplicateRows,
    errors,
    importedRecordsCount: commit ? validCount : 0,
    status: rejectedCount === 0 ? 'COMPLETED' : validCount > 0 ? 'PARTIAL' : 'FAILED',
  };
}

/**
 * In-memory At-Risk Engine (used in isolated unit tests when Prisma is off)
 */
export function evaluateStudentAtRiskRules(studentId: string) {
  const student = store.getState().students.find((s) => s.id === studentId);
  if (!student) return [];

  const now = new Date();
  const flagsCreated: any[] = [];

  const attRecords = store.getState().attendanceRecords.filter((r) => r.studentId === studentId);
  const metrics = computeAttendanceMetrics(studentId, attRecords, 30);

  if (metrics.consecutiveAbsences >= 3) {
    const existing = store.getState().engagementFlags.find(
      (f) => f.studentId === studentId && f.rule === 'CONSECUTIVE_ABSENCES' && f.status === 'ACTIVE'
    );

    if (!existing) {
      const flag = {
        id: `flag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        studentId,
        rule: 'CONSECUTIVE_ABSENCES' as AtRiskRule,
        severity: 'HIGH' as AtRiskSeverity,
        evidence: `Student recorded ${metrics.consecutiveAbsences} consecutive unexcused absences.`,
        observationWindowStart: metrics.windowStartDate,
        observationWindowEnd: metrics.windowEndDate,
        suggestedAction: 'Immediate telephone outreach to guardian to confirm student wellbeing.',
        status: 'ACTIVE',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      store.getState().engagementFlags.unshift(flag);
      flagsCreated.push(flag);
      createInterventionTaskForFlag(flag, student.name);
    }
  }

  if (metrics.classesHeld >= 5 && metrics.attendancePercentage < 75) {
    const existing = store.getState().engagementFlags.find(
      (f) => f.studentId === studentId && f.rule === 'LOW_ATTENDANCE_WINDOW' && f.status === 'ACTIVE'
    );

    if (!existing) {
      const flag = {
        id: `flag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        studentId,
        rule: 'LOW_ATTENDANCE_WINDOW' as AtRiskRule,
        severity: 'MEDIUM' as AtRiskSeverity,
        evidence: `Attendance dropped to ${metrics.attendancePercentage}% (below 75% threshold) over past 30 days (${metrics.classesPresent}/${metrics.classesHeld} classes).`,
        observationWindowStart: metrics.windowStartDate,
        observationWindowEnd: metrics.windowEndDate,
        suggestedAction: 'Conduct attendance review meeting with student and send warning alert.',
        status: 'ACTIVE',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      store.getState().engagementFlags.unshift(flag);
      flagsCreated.push(flag);
      createInterventionTaskForFlag(flag, student.name);
    }
  }

  const assessments = store
    .getState()
    .assessmentRecords.filter((a) => a.studentId === studentId)
    .sort((a, b) => new Date(a.assessmentDate).getTime() - new Date(b.assessmentDate).getTime());

  if (assessments.length >= 3) {
    const last3 = assessments.slice(-3);
    const isDeclining =
      last3[0].percentage > last3[1].percentage && last3[1].percentage > last3[2].percentage;

    if (isDeclining) {
      const existing = store.getState().engagementFlags.find(
        (f) => f.studentId === studentId && f.rule === 'ASSESSMENT_DECLINE' && f.status === 'ACTIVE'
      );

      if (!existing) {
        const flag = {
          id: `flag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          studentId,
          rule: 'ASSESSMENT_DECLINE' as AtRiskRule,
          severity: 'MEDIUM' as AtRiskSeverity,
          evidence: `Academic decline observed over 3 consecutive assessments: ${last3[0].percentage}% -> ${last3[1].percentage}% -> ${last3[2].percentage}%.`,
          observationWindowStart: last3[0].assessmentDate,
          observationWindowEnd: last3[2].assessmentDate,
          suggestedAction: 'Arrange 1-on-1 subject remediation doubt clearing session with teacher.',
          status: 'ACTIVE',
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
        store.getState().engagementFlags.unshift(flag);
        flagsCreated.push(flag);
        createInterventionTaskForFlag(flag, student.name);
      }
    }
  }

  return flagsCreated;
}

export function createInterventionTaskForFlag(flag: any, studentName: string) {
  const existingOpenTask = store.getState().interventionTasks.find(
    (t) => t.studentId === flag.studentId && t.flagId === flag.id && t.status === 'OPEN'
  );

  if (existingOpenTask) return existingOpenTask;

  const coordinator =
    store.getState().users.find((u) => u.role === 'ACADEMIC_COORDINATOR') || store.getState().users[0];

  const now = new Date();
  const dueDate = new Date(now.getTime() + 48 * 60 * 60 * 1000).toISOString();

  const task = {
    id: `task-int-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    studentId: flag.studentId,
    studentName,
    flagId: flag.id,
    coordinatorId: coordinator.id,
    coordinatorName: coordinator.name,
    severity: flag.severity,
    evidence: flag.evidence,
    recommendedAction: flag.suggestedAction,
    dueDate,
    status: 'OPEN',
    notes: 'Auto-generated by At-Risk Engine',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  store.getState().interventionTasks.unshift(task);
  return task;
}

/**
 * Weekly Summary Generator (PostgreSQL transactional + Unit-test in-memory)
 */
export async function generateWeeklySummaryAsync(studentId: string, customDate = new Date()) {
  const prisma = getPrisma();
  if (!prisma) {
    return generateWeeklySummary(studentId, customDate);
  }

  const student = await prisma.student.findUnique({ where: { id: studentId } });
  if (!student) throw new Error('Student not found');

  const isoWeek = getISOWeekString(customDate);
  const existing = await prisma.weeklySummary.findUnique({
    where: { studentId_isoWeek: { studentId, isoWeek } },
  });
  if (existing) {
    return {
      summary: { ...existing, studentName: student.name, generatedAt: existing.createdAt.toISOString() },
      isNew: false,
    };
  }

  const [attRecords, assessments, assignments, openFlags, guardian] = await Promise.all([
    prisma.attendanceRecord.findMany({ where: { studentId } }),
    prisma.assessmentRecord.findMany({ where: { studentId } }),
    prisma.assignmentRecord.findMany({ where: { studentId } }),
    prisma.engagementFlag.findMany({ where: { studentId, status: 'ACTIVE' } }),
    prisma.guardian.findFirst({
      where: { studentId },
      include: { preference: true },
    }),
  ]);

  const metrics = computeAttendanceMetrics(
    studentId,
    attRecords.map((r) => ({ status: r.status as AttendanceStatus, date: r.date })),
    7
  );

  const avgScore =
    assessments.length > 0
      ? Math.round((assessments.reduce((sum, a) => sum + a.percentage, 0) / assessments.length) * 10) / 10
      : null;

  const assessmentTrend =
    avgScore === null
      ? 'NO_ASSESSMENTS'
      : avgScore >= 80
      ? 'CONSISTENT_STRONG'
      : avgScore >= 65
      ? 'MODERATE'
      : 'NEEDS_ATTENTION';

  const completedAssignments = assignments.filter((a) => a.status === 'COMPLETED').length;
  const assignmentCompletionRate =
    assignments.length > 0 ? Math.round((completedAssignments / assignments.length) * 100) : 100;

  const createdSummary = await prisma.$transaction(async (tx) => {
    const summary = await tx.weeklySummary.create({
      data: {
        studentId,
        isoWeek,
        attendancePercentage: metrics.attendancePercentage,
        classesAttended: metrics.classesPresent,
        classesMissed: metrics.classesAbsent,
        classesExcused: metrics.classesExcused,
        assignmentCompletionRate,
        assessmentTrend,
        improvementAreas:
          metrics.attendancePercentage < 75
            ? ['Attendance regularity in scheduled sessions', 'Active class participation']
            : ['Continue steady progress'],
        outstandingInterventions: openFlags.map((f) => f.suggestedAction),
        nextSteps:
          metrics.attendancePercentage < 75
            ? 'Parent meeting requested to address unexcused absence patterns.'
            : 'Continue consistent progress; prepare for upcoming periodic benchmark.',
        aiEnhanced: false,
      },
    });

    if (guardian) {
      const draftContent = `[DRAFT - SIMULATED DELIVERY] Dear ${guardian.name}, weekly summary for ${student.name} (Week ${isoWeek}): Attendance ${metrics.attendancePercentage}% (${metrics.classesPresent} attended, ${metrics.classesAbsent} missed). Assessment status: ${assessmentTrend}. Team B Coaching Institute.`;
      await tx.messageApproval.create({
        data: {
          studentId,
          guardianId: guardian.id,
          summaryId: summary.id,
          channel: guardian.preference?.preferredChannel || 'WHATSAPP',
          draftContent,
          status: 'PENDING_APPROVAL',
          deliveryStatus: 'SIMULATED',
          deliveryAttemptCount: 0,
          isSimulated: true,
        },
      });
    }

    return summary;
  });

  return {
    summary: {
      ...createdSummary,
      studentName: student.name,
      generatedAt: createdSummary.createdAt.toISOString(),
    },
    isNew: true,
  };
}

export function generateWeeklySummary(studentId: string, customDate = new Date()) {
  const student = store.getState().students.find((s) => s.id === studentId);
  if (!student) throw new Error('Student not found');

  const isoWeek = getISOWeekString(customDate);

  const existing = store
    .getState()
    .weeklySummaries.find((w) => w.studentId === studentId && w.isoWeek === isoWeek);

  if (existing) {
    return { summary: existing, isNew: false };
  }

  const attRecords = store.getState().attendanceRecords.filter((r) => r.studentId === studentId);
  const metrics = computeAttendanceMetrics(studentId, attRecords, 7);

  const assessments = store.getState().assessmentRecords.filter((r) => r.studentId === studentId);
  const avgScore =
    assessments.length > 0
      ? Math.round((assessments.reduce((sum, a) => sum + a.percentage, 0) / assessments.length) * 10) / 10
      : 80;

  const assessmentTrend =
    avgScore >= 80 ? 'CONSISTENT_STRONG' : avgScore >= 65 ? 'MODERATE' : 'NEEDS_ATTENTION';

  const openFlags = store
    .getState()
    .engagementFlags.filter((f) => f.studentId === studentId && f.status === 'ACTIVE')
    .map((f) => f.suggestedAction);

  const summary = {
    id: `summary-${Date.now()}`,
    studentId,
    studentName: student.name,
    isoWeek,
    attendancePercentage: metrics.attendancePercentage,
    classesAttended: metrics.classesPresent,
    classesMissed: metrics.classesAbsent,
    classesExcused: metrics.classesExcused,
    assignmentCompletionRate: 90,
    assessmentTrend,
    improvementAreas:
      metrics.attendancePercentage < 75
        ? ['Attendance regularity in morning sessions', 'Active class participation']
        : ['Advanced numerical problem practice'],
    outstandingInterventions: openFlags,
    nextSteps:
      metrics.attendancePercentage < 75
        ? 'Parent meeting requested to address unexcused absence patterns.'
        : 'Continue consistent progress; prepare for upcoming periodic benchmark.',
    aiEnhanced: false,
    generatedAt: new Date().toISOString(),
  };

  store.getState().weeklySummaries.unshift(summary);

  const guardian = store.getState().guardians.find((g) => g.studentId === studentId);
  if (guardian) {
    const pref = store.getState().guardianPreferences.find((p) => p.guardianId === guardian.id);

    const draftContent = `[DRAFT - SIMULATED DELIVERY] Dear ${guardian.name}, weekly summary for ${student.name} (Week ${isoWeek}): Attendance ${metrics.attendancePercentage}% (${metrics.classesPresent} attended, ${metrics.classesAbsent} missed). Assessment status: ${assessmentTrend}. Team B Coaching Institute.`;

    const existingDraft = store.getState().messageApprovals.find(
      (m) => m.studentId === studentId && m.summaryId === summary.id
    );

    if (!existingDraft) {
      store.getState().messageApprovals.unshift({
        id: `msg-${Date.now()}`,
        studentId,
        guardianId: guardian.id,
        guardianName: guardian.name,
        guardianContact: guardian.phone,
        channel: (pref?.preferredChannel as any) || 'WHATSAPP',
        summaryId: summary.id,
        draftContent,
        status: 'PENDING_APPROVAL',
        deliveryStatus: 'SIMULATED',
        deliveryAttemptCount: 0,
        isSimulated: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
  }

  return { summary, isNew: true };
}
