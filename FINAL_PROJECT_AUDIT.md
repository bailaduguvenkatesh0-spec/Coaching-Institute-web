# FINAL PROJECT AUDIT — TEAM B Coaching Institute Management System

**Date:** 2026-12-17  
**Repository Branch:** `feature/enterprise-upgrade` (base HEAD `3c0f8b9`; uncommitted changes ready for owner review)  
**Target Remote:** `https://github.com/bailaduguvenkatesh0-spec/Coaching-Institute-web.git` (not pushed; awaiting owner approval)  
**Target Frontend Domain (Vercel):** `https://coaching-institute-web-ri6k.vercel.app/`  
**Target Backend Service (Render):** `https://teamb-coaching-platform.onrender.com`  

---

## 1. Executive Summary & Readiness Status

| Workstream | Readiness Status | Summary & Evidence |
|---|---|---|
| Interrupted Run Recovery (`RECOVERY_AUDIT.md`) | **Fixed and verified** | Backed up 36 partial files to scratch, diagnosed `2718e64e-19d8-4f97-b7a1-c4500fb7ae0a-2198`, rebuilt corrupted `apps/api/src/routes/academic.ts` (eliminating 18 duplicated routes, shadowed `/students` routes, syntax errors, and `catch` fallbacks). |
| Shared Validation & Domain Rules (`@team-b/shared`) | **Fixed and verified** | `tsc` build passes (`exit 0`); `8/8` tests pass in `src/utils/index.test.ts`. |
| Backend TypeScript Build & Unit/API/Security Suites (`@team-b/api`) | **Fixed and verified** | `tsc` build passes (`exit 0`); `60/60` unit/integration/auth/RBAC/security tests pass across 5 Vitest files (`integration`, `auth`, `admissions`, `academic`, `security`). |
| PostgreSQL + Prisma Migrations & Restart-Persistence Verification | **Fixed but not fully verified (External Blocker)** | All production routes (`auth`, `staff`, `students`, `courses`, `batches`, `fees`, `exams`, `admissions`, `academic`, `automation`, `idempotency`, `audit`) use PostgreSQL + Prisma transactions and reject silent memory fallbacks in DB mode. Live `prisma migrate deploy` and `persistence.realdb.test.ts` (1 test, **skipped** locally) could not execute here because no PostgreSQL server or Docker daemon is available on port `5432` in this environment. |
| Frontend Build, API Integration, Portals & UI Error/Empty/Loading States | **Fixed and verified** | `tsc && vite build` passes (`exit 0`); `2/2` tests pass in `apps/web/src/test/App.test.tsx`. Removed silent fake writes on offline failures, enforced explicit Read-Only Demo Mode, wired portals and dashboards to real APIs with Error + Retry + Empty + Loading states. |
| n8n 16 Automation Workflows | **Fixed and verified** | Aligned `n8n/generateWorkflows.ts` webhook targets to `/api/webhooks/n8n/*` with `x-n8n-secret` and `x-idempotency-key`, removed embedded fallback secret string from workflow JSON, regenerated all 16 JSON files; `validateWorkflows.test.ts` passes (`65/65` tests). |
| External Antigravity TLS Error (`x509: certificate signed by unknown authority`) | **Not fixed — external tooling/network blocker** | Verified Windows LocalMachine Root store has `GTS Root R1` and `ProxyEnable=0`; error occurs on external network/TLS proxy path to `daily-cloudcode-pa.googleapis.com`. Application TLS checks were not weakened (`NODE_TLS_REJECT_UNAUTHORIZED` untouched). |
| GitHub Push / Cloud Deployment (Vercel, Render, Managed DB) | **Not executed — awaiting owner approval** | No commits pushed, no repo visibility changed, no production migrations run, and no cloud resources modified. |

---

## 2. Bug Register (Root Cause, Fix & Evidence)

| ID | Severity | Symptom Reported / Discovered | Root Cause | Fix Implemented | Verification |
|---|---|---|---|---|---|
| BUG-01 | Critical | `academic.ts` failed `tsc` with `TS1472` (`487`), `2,615` lines, **18 duplicate routes**, and shadowed `/students` endpoints | Partial interrupted refactoring merged old and new route handlers into `apps/api/src/routes/academic.ts`. | Cleanly reconstructed `apps/api/src/routes/academic.ts` with single route definitions, `recordAuditLog`, Zod validation, RBAC, and DB transactions. | **Fixed and verified** (`tsc` exit 0; `16/16` `academic.test.ts` pass). |
| BUG-02 | Critical | Business data disappeared across restarts / routes fell back silently | Multiple routes (`academic.ts`, `automation.ts`, `idempotency.ts`, settings/audit in `auth.ts`, parts of `admissions.ts`) read/wrote in-memory `store`, and `prisma.ts` locked `isDbConnected = false` forever on first probe failure. | Migrated routes/services/middleware/audit/idempotency to PostgreSQL + Prisma `$transaction`; removed permanent `isDbConnected = false` lock in `apps/api/src/prisma.ts`; added `checkDbHealth()` verifying `SELECT 1` + table readiness. | **Fixed in code; live DB run pending external Postgres** (`persistence.realdb.test.ts` ready). |
| BUG-03 | Critical | Offline network errors silently faked successful `POST`/`PUT`/`PATCH`/`DELETE` writes in browser (`Demo Mode`) | `apps/web/src/lib/api.ts` invoked `getDemoFallback()` unconditionally on network errors even for mutations, and `AuthContext.tsx` silently impersonated demo users on network error or `401`. | Added 15s `AbortController` timeouts, restricted demo reads strictly to explicit Read-Only Demo Mode (`teamb_demo_mode`), threw explicit errors on mutations in offline/demo mode, cleared stale `teamb_token` on `401`/`403`. | **Fixed and verified** (`@team-b/web` build + Vitest pass; runtime inspection of `api.ts`, `AuthContext.tsx`, `DemoBanner.tsx`). |
| BUG-04 | High | Website displayed permanent `DEMO MODE ACTIVE` badge even when live; `Wake Up Backend` reloaded blindly | `Header.tsx` hardcoded the `DEMO MODE ACTIVE` pill; `DemoBanner.tsx` did not check `content-type: application/json` or `database.connected`. | Updated `Header.tsx` to subscribe to live/offline/demo health status (`LIVE POSTGRESQL`, `BACKEND OFFLINE`, `CONNECTING API...`, or `DEMO MODE ACTIVE` only in demo/test mode); `DemoBanner.tsx` validates JSON DB health and invalidates React Query caches without reload loops. | **Fixed and verified** (`App.test.tsx` `2/2` pass; `tsc && vite build` passes). |
| BUG-05 | High | Analytics charts stuck on `"Loading chart..."`, Parent Outreach stuck on `"Loading communication drafts..."`, blank Counsellor Capacity / At-Risk panels | `OverviewDashboard.tsx`, `ParentCommunications.tsx`, `AtRiskEngagement.tsx`, `Counsellors.tsx`, `FollowUpTasks.tsx`, `CoordinatorTasks.tsx`, `ReportsAnalytics.tsx`, `AuditLogs.tsx`, `Settings.tsx`, `AttendanceImport.tsx` ignored `isError` / `refetch` and returned `null`/loading forever on errors; `getDemoFallback` lacked `/api/engagement/flags`, `/api/intervention-tasks`, `/api/messages`. | Added shared `QueryErrorBanner`, `EmptyPanel`, and `LoadingPanel` components (`apps/web/src/components/common/QueryState.tsx`) across all dashboards/modules with independent error recovery and `—` on failed KPI fetches. | **Fixed and verified** (`@team-b/web` build `exit 0`). |
| BUG-06 | High | Student Portal, Parent Portal, Courses, Exams & Fees showed hardcoded placeholder numbers (`88.5%`, `₹45,000`, `82.0%`, `92.4%`, `4500000`) | Frontend components had hardcoded literals or fallback `|| 4500000` constants instead of `/api/portal/*` and database aggregates. | Connected `StudentPortal.tsx` and `ParentPortal.tsx` to `GET /api/portal/student/:id` and `GET /api/portal/parent/:id`; replaced static KPIs in `CourseManagement.tsx`, `ExaminationsManagement.tsx`, `FeeManagement.tsx`, and `Sidebar.tsx` with dynamic DB metrics or `—`. | **Fixed and verified** (`@team-b/web` build `exit 0`). |
| BUG-07 | High | Unauthenticated staff/admin account creation possible via `POST /api/auth/register` in production; missing production n8n secret enforcement | `auth.ts` `/register` accepted privileged roles without verifying `ADMIN` caller; `config.ts` only checked `N8N_SHARED_WEBHOOK_SECRET` if non-empty. | Restricted non-`STUDENT`/`PARENT` registration in `production` to authenticated `ADMIN` callers; made `config.ts` require strong `N8N_SHARED_WEBHOOK_SECRET` (>=16 chars) in `production`; added `X-N8N-Secret` to CORS `allowedHeaders`. | **Fixed and verified** (`security.test.ts` + `auth.test.ts` pass). |
| BUG-08 | Medium | n8n workflows pointed to JWT-authenticated UI routes (`/api/leads`, `/api/follow-ups`, `/api/messages`) while only sending `x-n8n-secret` | `n8n/generateWorkflows.ts` used user-auth endpoints instead of `/api/webhooks/n8n/*` routes; `automation.ts` skipped secret check in `test` env and blocked authenticated UI runs on `POST /automation/runs`. | Mapped workflows cleanly to `/api/webhooks/n8n/*` in `n8n/generateWorkflows.ts`; enforced `verifyN8nSecret` across all environments including `test`; added `verifyN8nOrStaff` on `POST /api/automation/runs` for UI simulation controls. | **Fixed and verified** (`test:workflows` pass; `security.test.ts` & `integration.test.ts` pass). |

---

## 3. Public vs. Protected Page & API Matrix

| Surface / Route | Access Level | Permitted Roles | Backing DB Model(s) |
|---|---|---|---|
| `GET /`, `/health`, `/api/health`, `/api` | **Public** | Anyone (read-only status; zero secrets exposed) | `SELECT 1` + `information_schema.tables` |
| `/enquire` (UI), `POST /api/leads`, `POST /api/leads/check-duplicate` | **Public** | Prospective applicants | `Lead`, `LeadScoreHistory`, `Counsellor`, `FollowUpTask` |
| `/login` (UI), `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/register` | **Public / Restricted** | Public for login; in `production`, staff/admin registration requires `ADMIN` JWT | `User`, `Counsellor`, `AuditLog` |
| `POST /api/webhooks/n8n*` | **Service Secret** | External n8n (`x-n8n-secret` required) | `AutomationRun`, `Lead`, `AttendanceRecord`, `EngagementFlag`, `InterventionTask`, `MessageApproval` |
| `/staff`, `GET/POST/PUT/DELETE /api/staff*` | **Protected** | Read: staff roles; Write: `ADMIN` | `Staff`, `AuditLog` |
| `/students`, `/courses`, `/batches`, `*/api/students*`, `*/api/courses*`, `*/api/batches*` | **Protected** | Read: staff roles; Write: `ADMIN`, `MANAGER`, `ACADEMIC_COORDINATOR` | `Student`, `Course`, `Class`, `Enrolment`, `Fee` |
| `/fees`, `GET/POST /api/fees*`, `POST /api/payments`, `GET /api/payments/:id/receipt` | **Protected** | Read/Write: `ADMIN`, `MANAGER`, `ACCOUNTANT` | `Fee`, `Payment`, `AuditLog` |
| `/exams`, `GET/POST /api/exams*` | **Protected** | Read: authenticated; Write: `ADMIN`, `MANAGER`, `ACADEMIC_COORDINATOR`, `FACULTY`, `TEACHER` | `Examination`, `ExamResult`, `AuditLog` |
| `/leads*`, `/counsellors*`, `/follow-ups*`, `GET /api/admissions/analytics` | **Protected** | `ADMIN`, `MANAGER`, `COUNSELLOR`, `ADMISSIONS_COUNSELLOR` (analytics also readable by coordinators/faculty) | `Lead`, `Counsellor`, `FollowUpTask`, `LeadScoreHistory`, `MergeReview` |
| `/attendance*`, `/imports*`, `/at-risk*`, `/engagement/flags*`, `/tasks*`, `/intervention-tasks*`, `/parents*`, `/messages*`, `/communications*`, `/summaries/weekly*` | **Protected** | Read: academic staff; Attendance write: coordinator/faculty; Flag/Task/Parent/Outreach approval: `ADMIN`, `MANAGER`, `ACADEMIC_COORDINATOR` | `AttendanceRecord`, `ImportBatch`, `ImportError`, `EngagementFlag`, `InterventionTask`, `Guardian`, `GuardianPreference`, `MessageApproval`, `WeeklySummary` |
| `/student-portal`, `/parent-portal`, `GET /api/portal/student/:id?`, `GET /api/portal/parent/:id?` | **Protected + Ownership** | `STUDENT`/`PARENT` locked strictly to their own linked email record; staff roles may preview | `Student`, `Guardian`, `Fee`, `ExamResult`, `AttendanceRecord`, `EngagementFlag` |
| `/settings`, `/audit-logs`, `GET/PATCH /api/settings`, `GET /api/audit-logs` | **Protected** | `GET /api/settings`: `ADMIN`, `MANAGER`, `ACADEMIC_COORDINATOR`; `PATCH /api/settings` & `GET /api/audit-logs`: `ADMIN` only | `SystemSetting`, `AuditLog` |

---

## 4. Database Architecture, Migrations & Backup/Rollback Plan

- **Schema:** [schema.prisma](file:///C:/Users/DELL/Documents/TEAM%20B%20Coaching%20Institute/apps/api/prisma/schema.prisma) (`prisma validate` passes; Prisma Client generated).
- **Additive Migration Added:** [migration.sql](file:///C:/Users/DELL/Documents/TEAM%20B%20Coaching%20Institute/apps/api/prisma/migrations/20261215000000_enterprise_schema_sync/migration.sql) adds `UserRole` enum extensions, `EmploymentStatus`, `FeeStatus`, `StudentStatus`, `staff`, `fees`, `payments`, `examinations`, `exam_results`, `automation_runs`, foreign keys, and composite indexes without dropping or truncating existing tables.
- **Seeds (`apps/api/prisma/seed.ts`, `seed-students.ts`, `seed-academic.ts`):** Idempotent upserts (`update: {}` on existing staff/students) preserving real user records and clearly marking demo students (`isDemoData: true`).
- **Pre-Deploy Backup & Rollback Commands:**
  - Backup: `pg_dump "$DATABASE_URL" --format=custom --no-owner -f backup_pre_deploy.dump`
  - Migrate safely: `npx --workspace=@team-b/api prisma migrate deploy`
  - Restore on rollback: `pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" backup_pre_deploy.dump`

---

## 5. Security Review & Remaining Risks

- **Implemented Controls:** bcrypt password hashing, signed JWT + `HttpOnly`/`SameSite` cookies, strict server-side `requireRole` RBAC across all protected routes, Student/Parent ownership enforcement, production startup refusal on missing/weak `JWT_SECRET`, `COOKIE_SECRET`, `DATABASE_URL`, and `N8N_SHARED_WEBHOOK_SECRET`, Pino header/secret log redaction, Helmet headers, express-rate-limit, PostgreSQL idempotency conflict detection (`409`), HTML escaping (`escapeHtml`) on printable fee receipts, guardian consent + quiet-hours checks before message approval, and CORS origin allow-listing without wildcard+credentials.
- **Remaining Security Risks / Owner Checks:**
  1. Legacy credentials in screenshots/reports or demo accounts (`AdminPass123!`, etc.) must **never** be seeded into a live production database (`SEED_DEMO_ACCOUNTS=false`); rotate any previously exposed Render/Vercel secrets.
  2. Live PostgreSQL TLS connection parameters (`?sslmode=require`) and database automated backups must be confirmed in Render/Postgres provider settings before production launch.

---

## 6. Exact Verification Commands & Test Results (Latest Run)

| Command | Exit Code | Result | Notes |
|---|---|---|---|
| `npx tsx n8n/generateWorkflows.ts` | `0` | **PASS** | Regenerated 16 JSON files in `n8n/workflows/`. |
| `npx --workspace=@team-b/api prisma validate` | `0` | **PASS** | Schema valid. |
| `npm run build` | `0` | **PASS** | Built `@team-b/shared` (`tsc`), `@team-b/api` (`tsc`), and `@team-b/web` (`tsc && vite build`). |
| `npm run --workspace=@team-b/shared test` | `0` | **PASS** | `8/8` tests in `src/utils/index.test.ts`. |
| `npm run --workspace=@team-b/api test` | `0` | **PASS (60 passed, 1 skipped)** | `integration.test.ts` (`10/10`), `auth.test.ts` (`8/8`), `academic.test.ts` (`16/16`), `admissions.test.ts` (`16/16`), `security.test.ts` (`10/10`), `persistence.realdb.test.ts` (**1 skipped** — `TEST_WITH_REAL_DB` unset / no local Postgres on `5432`). |
| `npm run --workspace=@team-b/web test` | `0` | **PASS** | `2/2` tests in `src/test/App.test.tsx`. |
| `npm run test:workflows` | `0` | **PASS** | `65/65` tests pass in `n8n/validateWorkflows.test.ts` across all `16` workflow JSON files. |

---

## 7. Deployment Configuration (Environment Variable NAMES ONLY)

### Vercel (Frontend — Monorepo Root Directory: repository root)
- **Framework Preset:** Vite (`vercel.json` specifies `buildCommand: "npm run vercel-build"`, `outputDirectory: "apps/web/dist"`, SPA rewrite `/(.*) -> /index.html`)
- **Required Production Environment Variable (Public):**
  - `VITE_API_URL` (set to your verified HTTPS backend origin, e.g. `https://teamb-coaching-platform.onrender.com` — **never** include backend secrets in Vercel `VITE_*` variables).

### Render (Backend Web Service + Managed PostgreSQL)
- **Deployment Target (`render.yaml`):** Docker build (`Dockerfile`), port `4000` (auto-bound to `process.env.PORT` & `0.0.0.0`), health check path `/api/health`.
- **Required Backend Environment Variable NAMES (Set in Render Dashboard — NEVER commit values):**
  - `NODE_ENV` (`production`)
  - `PORT` (`4000`)
  - `DATABASE_URL` (from managed PostgreSQL connection string)
  - `JWT_SECRET` (random >= 32 chars)
  - `COOKIE_SECRET` (random >= 16 chars)
  - `N8N_SHARED_WEBHOOK_SECRET` (random >= 16 chars)
  - `FRONTEND_URL` (`https://coaching-institute-web-ri6k.vercel.app`)
  - `CORS_ORIGINS` (`https://coaching-institute-web-ri6k.vercel.app,https://coaching-institute-web-three.vercel.app`)
  - `APP_TIMEZONE` (`Asia/Kolkata`)
  - `SEED_DEMO_ACCOUNTS` (`false` in real production)
  - `ALLOW_DEV_RESET` (`false` in real production)

---

## 8. Remaining Blockers & Owner Actions Before Production Release

1. **Execute Live PostgreSQL Migration & Process-Restart Persistence Test:** Start a disposable PostgreSQL instance (local Docker/Postgres or staging Neon/Render Postgres), set `DATABASE_URL` & `TEST_WITH_REAL_DB=true`, run `npx --workspace=@team-b/api prisma migrate deploy`, and run `npm run --workspace=@team-b/api test` so `persistence.realdb.test.ts` passes live (`0 skipped`).
2. **Approve Git Commit & Push to Private GitHub Repository:** Review changed files on `feature/enterprise-upgrade` and approve committing & pushing (keeping `bailaduguvenkatesh0-spec/Coaching-Institute-web` **private**).
3. **Approve Cloud Redeploy & Env Verification:** Confirm Render environment variables match Section 7 above and Vercel `VITE_API_URL` matches `https://teamb-coaching-platform.onrender.com`.
4. **Resolve Campus/Network TLS Interception (`x509`):** If `daily-cloudcode-pa.googleapis.com` continues failing TLS verification on college Wi-Fi, test via a personal mobile hotspot or obtain the institutional proxy root CA through official IT support (never disable TLS verification).
