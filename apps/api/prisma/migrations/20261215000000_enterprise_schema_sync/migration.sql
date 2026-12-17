-- Additive Enterprise Schema Synchronization Migration
-- Safely adds new UserRole values, Staff, Student extensions, Course/Class extensions,
-- Fees, Payments, Examinations, ExamResults, AutomationRuns, and missing indexes.

-- 1. Extend UserRole enum safely
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'MANAGER';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'COUNSELLOR';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'FACULTY';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'ACCOUNTANT';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'STUDENT';
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'PARENT';

-- 2. Create new enums safely
DO $$ BEGIN
  CREATE TYPE "EmploymentStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'ON_LEAVE', 'TERMINATED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "FeeStatus" AS ENUM ('PAID', 'PARTIALLY_PAID', 'PENDING');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "StudentStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'COMPLETED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. Staff table
CREATE TABLE IF NOT EXISTS "staff" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "staffId" TEXT NOT NULL UNIQUE,
    "fullName" TEXT NOT NULL,
    "email" TEXT UNIQUE,
    "phone" TEXT,
    "designation" TEXT,
    "department" TEXT,
    "joiningDate" TIMESTAMP(3),
    "employmentStatus" "EmploymentStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "staff_staffId_idx" ON "staff"("staffId");
CREATE INDEX IF NOT EXISTS "staff_department_idx" ON "staff"("department");
CREATE INDEX IF NOT EXISTS "staff_employmentStatus_idx" ON "staff"("employmentStatus");

-- 4. Lead extensions & indexes
ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "convertedToStudentId" TEXT;
CREATE INDEX IF NOT EXISTS "leads_assignedCounsellorId_idx" ON "leads"("assignedCounsellorId");
CREATE INDEX IF NOT EXISTS "leads_createdAt_idx" ON "leads"("createdAt");

-- 5. Course & Class extensions
ALTER TABLE "courses" ADD COLUMN IF NOT EXISTS "duration" TEXT;
ALTER TABLE "courses" ADD COLUMN IF NOT EXISTS "fee" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "courses" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "courses" ADD COLUMN IF NOT EXISTS "facultyId" TEXT;

ALTER TABLE "classes" ADD COLUMN IF NOT EXISTS "startDate" TIMESTAMP(3);
ALTER TABLE "classes" ADD COLUMN IF NOT EXISTS "endDate" TIMESTAMP(3);
ALTER TABLE "classes" ADD COLUMN IF NOT EXISTS "maxCapacity" INTEGER NOT NULL DEFAULT 40;
ALTER TABLE "classes" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'ACTIVE';

-- 6. Student extensions
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "studentId" TEXT;
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "fullName" TEXT;
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "courseId" TEXT;
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "admissionDate" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "feeStatus" "FeeStatus" NOT NULL DEFAULT 'PENDING';
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "studentStatus" "StudentStatus" NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "isDemoData" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "students" ALTER COLUMN "isDemoData" SET DEFAULT false;
ALTER TABLE "students" ADD COLUMN IF NOT EXISTS "convertedFromLeadId" TEXT;

DO $$ BEGIN
  ALTER TABLE "students" ADD CONSTRAINT "students_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "students_courseId_idx" ON "students"("courseId");
CREATE INDEX IF NOT EXISTS "students_feeStatus_idx" ON "students"("feeStatus");
CREATE INDEX IF NOT EXISTS "students_studentStatus_idx" ON "students"("studentStatus");

-- 7. Attendance & MessageApproval indexes
CREATE INDEX IF NOT EXISTS "attendance_records_classId_date_idx" ON "attendance_records"("classId", "date");
CREATE INDEX IF NOT EXISTS "message_approvals_guardianId_idx" ON "message_approvals"("guardianId");

-- 8. Fees & Payments
CREATE TABLE IF NOT EXISTS "fees" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "studentId" TEXT NOT NULL,
    "courseId" TEXT,
    "totalAmount" DOUBLE PRECISION NOT NULL,
    "paidAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "balanceAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "dueDate" TIMESTAMP(3),
    "status" "FeeStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "fees_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE,
    CONSTRAINT "fees_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS "fees_studentId_idx" ON "fees"("studentId");
CREATE INDEX IF NOT EXISTS "fees_status_idx" ON "fees"("status");

CREATE TABLE IF NOT EXISTS "payments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "feeId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "paymentDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paymentMethod" TEXT NOT NULL DEFAULT 'CASH',
    "transactionReference" TEXT,
    "receiptNumber" TEXT NOT NULL UNIQUE,
    "remarks" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "payments_feeId_fkey" FOREIGN KEY ("feeId") REFERENCES "fees"("id") ON DELETE CASCADE,
    CONSTRAINT "payments_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "payments_feeId_idx" ON "payments"("feeId");
CREATE INDEX IF NOT EXISTS "payments_studentId_idx" ON "payments"("studentId");
CREATE INDEX IF NOT EXISTS "payments_receiptNumber_idx" ON "payments"("receiptNumber");

-- 9. Examinations & Exam Results
CREATE TABLE IF NOT EXISTS "examinations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "courseId" TEXT,
    "classId" TEXT,
    "examDate" TIMESTAMP(3) NOT NULL,
    "totalMarks" DOUBLE PRECISION NOT NULL DEFAULT 100,
    "passingMarks" DOUBLE PRECISION NOT NULL DEFAULT 40,
    "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "examinations_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE SET NULL,
    CONSTRAINT "examinations_classId_fkey" FOREIGN KEY ("classId") REFERENCES "classes"("id") ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS "examinations_courseId_idx" ON "examinations"("courseId");
CREATE INDEX IF NOT EXISTS "examinations_classId_idx" ON "examinations"("classId");

CREATE TABLE IF NOT EXISTS "exam_results" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "examId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "marksObtained" DOUBLE PRECISION NOT NULL,
    "percentage" DOUBLE PRECISION NOT NULL,
    "grade" TEXT NOT NULL DEFAULT 'F',
    "status" TEXT NOT NULL DEFAULT 'PASSED',
    "remarks" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "exam_results_examId_fkey" FOREIGN KEY ("examId") REFERENCES "examinations"("id") ON DELETE CASCADE,
    CONSTRAINT "exam_results_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE,
    CONSTRAINT "exam_results_examId_studentId_key" UNIQUE ("examId", "studentId")
);
CREATE INDEX IF NOT EXISTS "exam_results_examId_idx" ON "exam_results"("examId");
CREATE INDEX IF NOT EXISTS "exam_results_studentId_idx" ON "exam_results"("studentId");

-- 10. Automation Runs
CREATE TABLE IF NOT EXISTS "automation_runs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "workflowName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SUCCESS',
    "details" JSONB,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "automation_runs_timestamp_idx" ON "automation_runs"("timestamp");
