// ─────────────────────────────────────────────────────────────────────────────
// TEAM B Coaching Institute — Seed Student Fee Ledgers, Payments & Exams
// Safe, idempotent, additive seed: sets course fees, updates admin display name,
// creates missing Fee + Payment ledgers matching Student.feeStatus, and populates
// synthetic Examinations & ExamResult records without overwriting user edits.
// ─────────────────────────────────────────────────────────────────────────────

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const COURSE_DEFAULTS: Record<string, { fee: number; duration: string }> = {
  'course-java-fs': { fee: 45000, duration: '6 Months' },
  'course-py-fs': { fee: 42000, duration: '6 Months' },
  'course-web-dev': { fee: 35000, duration: '4 Months' },
  'course-data-analytics': { fee: 40000, duration: '5 Months' },
  'course-jee-01': { fee: 85000, duration: '12 Months' },
  'course-neet-02': { fee: 80000, duration: '12 Months' },
  'course-fnd-03': { fee: 48000, duration: '10 Months' },
  'course-cuet-04': { fee: 25000, duration: '4 Months' },
};

const BASELINE_STUDENT_COURSES: Record<string, string> = {
  's-aadhav-01': 'course-jee-01',
  's-diya-02': 'course-neet-02',
  's-rohit-03': 'course-jee-01',
  's-ananya-04': 'course-neet-02',
  's-kavya-05': 'course-fnd-03',
};

const PAYMENT_METHODS = ['UPI', 'NET_BANKING', 'CARD', 'CASH'] as const;
const PARTIAL_RATIOS = [0.4, 0.5, 0.6, 0.7] as const;

function calcGrade(percentage: number, passingPercentage: number): { grade: string; status: string } {
  const status = percentage >= passingPercentage ? 'PASSED' : 'FAILED';
  if (percentage >= 90) return { grade: 'A+', status };
  if (percentage >= 80) return { grade: 'A', status };
  if (percentage >= 70) return { grade: 'B', status };
  if (percentage >= 60) return { grade: 'C', status };
  if (percentage >= 40) return { grade: 'D', status };
  return { grade: 'F', status };
}

export async function seedFeesAndExams() {
  console.log('======================================================');
  console.log('  SEEDING ADMIN NAME, COURSE FEES, STUDENT FEES & EXAMS');
  console.log('======================================================\n');

  // 1. Update primary Admin display name to Dr. Venkatesh
  const adminUser = await prisma.user.findUnique({ where: { email: 'admin@teamb.edu' } });
  if (adminUser && adminUser.name !== 'Dr. Venkatesh') {
    await prisma.user.update({
      where: { email: 'admin@teamb.edu' },
      data: { name: 'Dr. Venkatesh' },
    });
    console.log('  ✓ Updated admin@teamb.edu display name to Dr. Venkatesh');
  }

  // 2. Ensure courses have realistic non-zero fee & duration if still 0
  for (const [courseId, defaults] of Object.entries(COURSE_DEFAULTS)) {
    const crs = await prisma.course.findUnique({ where: { id: courseId } });
    if (crs && (crs.fee === 0 || !crs.duration)) {
      await prisma.course.update({
        where: { id: courseId },
        data: {
          fee: crs.fee === 0 ? defaults.fee : crs.fee,
          duration: crs.duration || defaults.duration,
        },
      });
    }
  }
  console.log('  ✓ Ensured all seeded courses have tuition fees and durations');

  // 3. Assign courseId on baseline foundation/JEE/NEET students if missing
  for (const [studentId, courseId] of Object.entries(BASELINE_STUDENT_COURSES)) {
    const stu = await prisma.student.findUnique({ where: { id: studentId } });
    if (stu && !stu.courseId) {
      await prisma.student.update({
        where: { id: studentId },
        data: { courseId },
      });
    }
  }

  // 4. Seed synthetic Fee Ledger & Payment records for students lacking any Fee row
  const students = await prisma.student.findMany({
    include: {
      course: true,
      fees: { select: { id: true } },
    },
    orderBy: { studentIdNumber: 'asc' },
  });

  const now = new Date();
  let feesCreated = 0;
  let paymentsCreated = 0;

  for (let i = 0; i < students.length; i++) {
    const student = students[i];
    if (student.fees.length > 0) continue;

    const courseFee =
      student.course?.fee && student.course.fee > 0
        ? student.course.fee
        : 45000;

    let paidAmount = 0;
    if (student.feeStatus === 'PAID') {
      paidAmount = courseFee;
    } else if (student.feeStatus === 'PARTIALLY_PAID') {
      const ratio = PARTIAL_RATIOS[i % PARTIAL_RATIOS.length];
      paidAmount = Math.round((courseFee * ratio) / 500) * 500;
      if (paidAmount <= 0) paidAmount = 15000;
      if (paidAmount >= courseFee) paidAmount = courseFee - 5000;
    }

    const balanceAmount = Math.max(0, courseFee - paidAmount);
    const feeId = `fee-${student.id}`;
    const baseAdmissionDate = student.admissionDate ?? student.createdAt ?? now;
    const dueDate = new Date(baseAdmissionDate.getTime() + 45 * 24 * 60 * 60 * 1000);

    await prisma.fee.upsert({
      where: { id: feeId },
      update: {},
      create: {
        id: feeId,
        studentId: student.id,
        courseId: student.courseId || null,
        totalAmount: courseFee,
        paidAmount,
        balanceAmount,
        dueDate,
        status: student.feeStatus,
      },
    });
    feesCreated++;

    if (paidAmount > 0) {
      const receiptNumber = `RCT-2026-${String(i + 1).padStart(4, '0')}`;
      const paymentDate = new Date(
        Math.min(
          now.getTime() - 24 * 60 * 60 * 1000,
          baseAdmissionDate.getTime() + ((i % 10) + 1) * 24 * 60 * 60 * 1000
        )
      );
      const method = PAYMENT_METHODS[i % PAYMENT_METHODS.length];
      const txRef = `${method}-DEMO-${String(104501 + i * 37)}`;

      await prisma.payment.upsert({
        where: { receiptNumber },
        update: {},
        create: {
          id: `pay-${student.id}`,
          feeId,
          studentId: student.id,
          amount: paidAmount,
          paymentDate,
          paymentMethod: method,
          transactionReference: txRef,
          receiptNumber,
          remarks:
            student.feeStatus === 'PAID'
              ? 'Demo full tuition payment (seeded)'
              : 'Demo partial installment payment (seeded)',
        },
      });
      paymentsCreated++;
    }
  }

  console.log(`  ✓ Seeded ${feesCreated} student fee ledger accounts and ${paymentsCreated} payment receipts`);

  // 5. Seed synthetic Examinations & Student Exam Results
  const examsToSeed = [
    {
      id: 'exam-java-core-01',
      title: 'Java Full Stack Core Evaluation',
      courseId: 'course-java-fs',
      classId: 'class-java-batch-d',
      examDate: new Date('2026-11-18T09:30:00.000Z'),
      totalMarks: 100,
      passingMarks: 40,
      status: 'PUBLISHED',
    },
    {
      id: 'exam-py-data-02',
      title: 'Python & FastAPI Assessment',
      courseId: 'course-py-fs',
      classId: 'class-py-batch-e',
      examDate: new Date('2026-11-24T09:30:00.000Z'),
      totalMarks: 100,
      passingMarks: 40,
      status: 'PUBLISHED',
    },
    {
      id: 'exam-jee-diag-03',
      title: 'JEE Physics & Calculus Diagnostic',
      courseId: 'course-jee-01',
      classId: 'class-jee-batch-a',
      examDate: new Date('2026-11-12T09:30:00.000Z'),
      totalMarks: 100,
      passingMarks: 40,
      status: 'PUBLISHED',
    },
    {
      id: 'exam-data-bi-04',
      title: 'Data Analytics & SQL Capstone Test',
      courseId: 'course-data-analytics',
      classId: 'class-data-batch-g',
      examDate: new Date('2026-12-28T09:30:00.000Z'),
      totalMarks: 100,
      passingMarks: 40,
      status: 'SCHEDULED',
    },
  ];

  for (const ex of examsToSeed) {
    await prisma.examination.upsert({
      where: { id: ex.id },
      update: {},
      create: ex,
    });
  }

  let resultsCreated = 0;
  for (const ex of examsToSeed.filter((e) => e.status === 'PUBLISHED')) {
    const courseStudents = students.filter((s) => s.courseId === ex.courseId);
    const passPct = (ex.passingMarks / ex.totalMarks) * 100;

    for (let j = 0; j < courseStudents.length; j++) {
      const stu = courseStudents[j];
      // Generate realistic deterministic varied marks (at-risk students score lower)
      let marks = 54 + ((j * 17 + stu.studentIdNumber.charCodeAt(stu.studentIdNumber.length - 1)) % 43);
      if (stu.id === 's-rohit-03') marks = 34;
      if (stu.id === 's-ananya-04') marks = 38;
      if (marks > ex.totalMarks) marks = ex.totalMarks;

      const percentage = Math.round((marks / ex.totalMarks) * 1000) / 10;
      const { grade, status } = calcGrade(percentage, passPct);

      await prisma.examResult.upsert({
        where: {
          examId_studentId: {
            examId: ex.id,
            studentId: stu.id,
          },
        },
        update: {},
        create: {
          id: `res-${ex.id}-${stu.id}`,
          examId: ex.id,
          studentId: stu.id,
          marksObtained: marks,
          percentage,
          grade,
          status,
          remarks: status === 'FAILED' ? 'Remedial coaching recommended (demo)' : 'Demo assessment result',
        },
      });
      resultsCreated++;
    }
  }

  console.log(`  ✓ Seeded ${examsToSeed.length} examinations and ${resultsCreated} student exam results`);
  console.log('\n======================================================\n');
}

if (process.argv[1]?.includes('seed-fees-exams')) {
  seedFeesAndExams()
    .catch((err) => {
      console.error('Seed fees & exams error:', err);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
