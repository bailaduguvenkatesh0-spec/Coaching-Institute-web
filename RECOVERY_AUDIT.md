# Recovery Audit — TEAM B Coaching Institute Management System

**Generated:** 2026-12-17  
**Branch:** `feature/enterprise-upgrade` (HEAD `3c0f8b9`)  
**Remote (`origin`):** `https://github.com/bailaduguvenkatesh0-spec/Coaching-Institute-web.git` (credentials redacted; not pushed)  
**Interrupted Run Error IDs Investigated:**
- `2718e64e-19d8-4f97-b7a1-c4500fb7ae0a-2198` (`Unknown: Agent execution terminated due to error`)
- Earlier trajectory `2718e64e-19d8-4f97-b7a1-c4500fb7ae0a` (`Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": tls: failed to verify certificate: x509: certificate signed by unknown authority`)

---

## 1. Current Git & Workspace State

- **Git Branch:** `feature/enterprise-upgrade`
- **Recent Commits:**
  - `3c0f8b9` `feat(enterprise): complete course, batch, fee, and exam modules with live backend healing and portals`
  - `162127f` `feat(enterprise): complete stages 2-6 with 7-role RBAC, lead-to-student conversion, DB-connected analytics & CSV import`
  - `55abdb1` `fix(resilience): dynamic runtime API URL configuration, offline auth & academic analytics fallback, seeded academic batches in db`
  - `c4b6d86` `feat(students): generate and insert 100 demonstration student records, 4 tech courses, add pagination and filters dashboard`
  - `eee4a2c` `fix(backend): connect admissions leads to Prisma/PostgreSQL, add robust DB health check, fix Docker runner prisma engines and robust query-safe demo fallback`
- **Actual Changed & Untracked File Count:** **36 files total**
  - **33 modified tracked files** (`7,933 insertions`, `4,038 deletions` via `git -c core.safecrlf=false diff --stat`)
  - **3 untracked files:**
    1. `apps/api/prisma/migrations/20261215000000_enterprise_schema_sync/migration.sql`
    2. `apps/api/src/utils/audit.ts`
    3. `apps/web/src/components/common/QueryState.tsx`
- **Recovery Backup Created (Safe Non-Repo Snapshot):**
  - Copied all 36 modified/untracked files to scratch backup directory outside the repo:
    `C:\Users\DELL\.gemini\antigravity\brain\9b226fe9-accc-4677-a121-7e545fbb3c8c\scratch\recovery-checkpoint-20261217`
  - No destructive Git commands (`git reset --hard`, `git clean -fd`, force-push) were run.
  - Changes were intentionally **not** committed yet because `apps/api/src/routes/academic.ts` currently contains broken partial edits that fail TypeScript compilation.
- **Tracked `.env*` & Secret Scan:**
  - `git ls-files "*.env*"` returned **only** `.env.example`. `.env` and `.env.local` are ignored by `.gitignore`.
  - Automated regex scan across all 36 changed/untracked files for AWS keys (`AKIA...`), PEM private keys, live Postgres URIs with credentials, and Google API keys returned **0 matches**.

---

## 2. Antigravity Infrastructure Errors vs. Application Code Bugs

### 2.1 External Tooling / Network Errors (Do Not Mask in App Code)
- **`Unknown: Agent execution terminated due to error` (`2718e64e-19d8-4f97-b7a1-c4500fb7ae0a-2198`):** Agent runtime execution failure in Antigravity harness; caused the previous run to terminate mid-refactoring, leaving `apps/api/src/routes/academic.ts` partially interleaved.
- **`x509: certificate signed by unknown authority` on `daily-cloudcode-pa.googleapis.com`:** Host Windows Root CA store (`Cert:\LocalMachine\Root`) contains valid `GTS Root R1` and GlobalSign Root CAs, and Windows Internet Settings has `ProxyEnable=0`. This error originates on the network path / local proxy / SSL inspection layer between the Antigravity host client (`agentexecutor.go`) and Google Cloud Code API, not from Coaching Institute application code. TLS verification was **not** weakened anywhere in project code (`NODE_TLS_REJECT_UNAUTHORIZED` not disabled).
- **Recommended Owner Network Checks:** Compare on a trusted personal mobile hotspot vs. college Wi-Fi, ask campus IT whether HTTPS MITM inspection is active, and check for Antigravity desktop updates.

### 2.2 Baseline Build & Test Check Against Current 36-File State
- `npm run --workspace=@team-b/shared build`: **PASS** (exit 0)
- `npm run --workspace=@team-b/web build` (`tsc && vite build`): **PASS** (exit 0; built `dist/` cleanly; note chunk size warning >500 kB)
- `npm run --workspace=@team-b/web test` (`vitest run`): **PASS** (2/2 tests in `src/test/App.test.tsx`)
- `npm run --workspace=@team-b/api build` (`tsc`): **FAIL (exit 2)** — errors isolated **exclusively** to `apps/api/src/routes/academic.ts` (confirmed via `npx --workspace=@team-b/api tsc --noEmit`). All other 23 modified/new backend files typecheck cleanly.
- **Local PostgreSQL Availability Blocker:** No PostgreSQL instance is running locally (`127.0.0.1:5432` refuses TCP, Docker engine pipe absent, `C:\Program Files\PostgreSQL` absent, WSL access denied). Live `prisma migrate deploy` and restart-persistence checks against PostgreSQL remain blocked until a disposable PostgreSQL instance (local/Docker or cloud test DB) is provided.

---

## 3. Complete Account of All 36 Changed / Untracked Files

### Group A — Database, Prisma & Shared Backend Utilities (Valid, Retained)
| # | File | Status | Assessment & Notes |
|---|---|---|---|
| 1 | `apps/api/prisma/schema.prisma` | Modified | **Valid (retained).** Added `AutomationRun` model, changed `Student.isDemoData` default to `false`, added indexes on `leads`, `attendance_records`, `message_approvals`. Passes `prisma validate`. |
| 2 | `apps/api/prisma/migrations/20261215000000_enterprise_schema_sync/migration.sql` | Added (Untracked) | **Valid (retained).** Additive idempotent SQL synchronizing enums (`UserRole`, `EmploymentStatus`, `FeeStatus`, `StudentStatus`), `staff`, `fees`, `payments`, `examinations`, `exam_results`, `automation_runs`, columns, and indexes. Needs verification against live PostgreSQL once DB is available. |
| 3 | `apps/api/prisma/seed.ts` | Modified | **Valid (retained).** Prevents overwriting real edits (`update: {}`), makes guardian/preference seeding idempotent, calls `seedAcademicData()`. Needs verification against live PostgreSQL. |
| 4 | `apps/api/src/utils/audit.ts` | Added (Untracked) | **Valid (retained).** Writes `AuditLog` to PostgreSQL when Prisma is active (with fallback omitting `userId` FK if actor is external/demo), or `store.logAudit` in non-DB unit test mode. |
| 5 | `apps/api/src/prisma.ts` | Modified | **Valid (retained).** Removes permanent `isDbConnected = false` lock so backend recovers after DB wake/reconnect; adds `checkDbHealth()` probing `SELECT 1` + `information_schema.tables` migration readiness, and `disconnectPrisma()`. |
| 6 | `apps/api/src/config.ts` | Modified | **Valid with 1 security refinement needed.** Fails safely in `production` on weak `JWT_SECRET`, `COOKIE_SECRET`, or missing `DATABASE_URL`. **Issue found:** Line 29 checks `if (n8n && ...)` — if `N8N_SHARED_WEBHOOK_SECRET` is omitted entirely in production, line 47 falls back to `DEV_N8N_FALLBACK` (`'teamb-n8n-shared-secret-demo'`). Must enforce non-demo secret in production in Phase 2/5. |
| 7 | `apps/api/src/logger.ts` | Modified | **Valid (retained).** Adds Pino `redact` paths censoring `authorization`, `cookie`, `x-n8n-secret`, `password`, `passwordHash`, `token`, `databaseUrl`, etc. |
| 8 | `apps/api/src/server.ts` | Modified | **Valid (retained).** Hooks `disconnectPrisma()` into `SIGINT`/`SIGTERM` graceful shutdown. |
| 9 | `apps/api/src/app.ts` | Modified | **Valid with 1 minor CORS header addition needed.** Adds `X-Request-Id`, tightens production CORS, upgrades `/health` & `/api/health` to `checkDbHealth()`, removes route shadowing. **Minor gap:** add `'X-N8N-Secret'` / `'x-n8n-secret'` to `corsOptions.allowedHeaders`. |
| 10 | `apps/api/src/middleware/auth.ts` | Modified | **Valid (retained).** Removes DB-to-memory fallback in `authenticate` when Prisma is active (returns HTTP 503 on DB error instead of accepting in-memory users). |
| 11 | `apps/api/src/middleware/errorHandler.ts` | Modified | **Valid (retained).** Maps Prisma `P2002` (409), `P2025` (404), `P2003` (400), logs `requestId`, suppresses 500 internal error details in `production`. |
| 12 | `apps/api/src/middleware/idempotency.ts` | Modified | **Valid (retained).** Migrated to PostgreSQL `prisma.idempotencyRecord` with `requestHash` conflict check (`409`) when Prisma is active. |

### Group B — Backend Routes & Services
| # | File | Status | Assessment & Notes |
|---|---|---|---|
| 13 | `apps/api/src/services/admissionsService.ts` | Modified | **Compiles cleanly (`tsc` 0 errors).** Added transactional `ingestLead`, `analyzeLeadIntelligenceAsync`, `identifyConversionRecoveryLeadsAsync`, stage enum mappers. Needs full runtime integration test review in Phase 2/8. |
| 14 | `apps/api/src/services/academicService.ts` | Modified | **Compiles cleanly (`tsc` 0 errors).** Added DB-backed transactional `processAttendanceImportAsync`, `evaluateStudentAtRiskRulesAsync`, `generateWeeklySummaryAsync`. Needs runtime verification in Phase 2/4. |
| 15 | `apps/api/src/routes/admissions.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 20 routes, 0 duplicate declarations, 0 catch-fallbacks).** Migrated leads, counsellors, follow-ups, analytics, lead-to-student conversion to PostgreSQL + transactions; calculates counsellor workload dynamically. Retain and verify via tests. |
| 16 | **`apps/api/src/routes/academic.ts`** | **Modified — BROKEN** | **CRITICAL RECOVERY REPAIR TARGET.** Corrupted by partial/interleaved edit during interrupted run: `2,615` lines, **18 duplicated endpoint registrations** (e.g. `GET /imports`, `GET /attendance`, `GET /attendance/stats`, `GET /engagement/flags`, `GET /at-risk`, `GET /tasks`, `GET /intervention-tasks`, `GET /messages`, `GET /communications`, `GET /summaries/weekly`, `GET /parents`, `GET /academic/analytics`, `GET /dashboard`), shadowed `/students` endpoints (lines 32–186) that conflict with `students.ts`, syntax errors starting at line 487 (`TS1472`), and 3 `catch` fallbacks to `store.getState()`. Must be cleanly reconstructed in Phase 2 preserving all PostgreSQL transactions, RBAC, consent/quiet-hours checks, and unit-test compatibility. |
| 17 | `apps/api/src/routes/auth.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 7 routes, 0 duplicates, 0 catch-fallbacks).** Transactional `/register`, DB `/login`, DB-backed `/settings` (`SystemSetting`) and `/audit-logs`. |
| 18 | `apps/api/src/routes/automation.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 11 routes, 0 duplicates, 0 catch-fallbacks).** Uses `prisma.automationRun` and DB domain updates when Prisma is active. |
| 19 | `apps/api/src/routes/batches.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 3 routes, 0 duplicates, 0 catch-fallbacks).** Zod validation, DB capacity enforcement on batch enrollment, audit logging. |
| 20 | `apps/api/src/routes/courses.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 3 routes, 0 duplicates, 0 catch-fallbacks).** Zod validation, `PUT /courses/:id`, DB queries/mutations. |
| 21 | `apps/api/src/routes/exams.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 6 routes, 0 duplicates, 0 catch-fallbacks).** Mark range bounds validation, prevents publishing exams with 0 results, real pass-rate metrics. |
| 22 | `apps/api/src/routes/fees.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 5 routes, 0 duplicates, 0 catch-fallbacks).** Fixed search filtering, removed hardcoded sample stats/receipts, added overpayment guard & HTML escaping (`escapeHtml`). |
| 23 | `apps/api/src/routes/staff.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 6 routes, 0 duplicates, 0 catch-fallbacks).** Removed DB-to-memory fallbacks, added RBAC + designation filtering + audit logging. |
| 24 | `apps/api/src/routes/students.ts` | Modified | **Compiles cleanly (`tsc` 0 errors, 8 routes, 0 duplicates, 0 catch-fallbacks).** Unified `/students` routes with attendance/flag enrichment, transactional `STUxxx` ID + auto `Fee` creation, `/portal/student` & `/portal/parent` ownership-checked endpoints. |

### Group C — Frontend (`apps/web`, Compiles & Passes Existing UI Unit Tests)
| # | File | Status | Assessment & Notes |
|---|---|---|---|
| 25 | `apps/web/src/components/common/QueryState.tsx` | Added (Untracked) | **Valid (retained).** Reusable `QueryErrorBanner` (with Retry button), `EmptyPanel`, and `LoadingPanel`. |
| 26 | `apps/web/src/lib/api.ts` | Modified | **Valid (retained).** Adds `AbortController` 15s timeouts, removes silent demo fallback on failed requests/writes, requires explicit read-only Demo Mode (`teamb_demo_mode`), validates `application/json` on `/api/health`, clears stale tokens on `401`. |
| 27 | `apps/web/src/context/AuthContext.tsx` | Modified | **Valid (retained).** Supports all RBAC roles, clears expired `401`/`403` sessions instead of restoring stale `localStorage` user, exposes explicit `enterDemoMode()`. |
| 28 | `apps/web/src/components/common/DemoBanner.tsx` | Modified | **Valid (retained).** Verifies `ok && databaseConnected` on Wake Up Backend, refreshes React Query cache, and lets user explicitly toggle Read-Only Demo Mode vs Live API. |
| 29 | `apps/web/src/components/layout/Header.tsx` | Modified | **Valid (retained).** Replaces hardcoded permanent `DEMO MODE ACTIVE` badge with live status (`LIVE POSTGRESQL`, `BACKEND OFFLINE`, `CONNECTING API...`, or `DEMO MODE ACTIVE` in explicit demo/test mode). Passes `App.test.tsx`. |
| 30 | `apps/web/src/pages/OverviewDashboard.tsx` | Modified | **Valid (retained).** Independent Loading / Empty / Error + Retry handling for Admissions Pipeline chart, Class-wise Attendance chart, Counsellor Active Capacity panel, and KPI cards (shows `—` instead of `0` on API errors). |
| 31 | `apps/web/src/pages/AtRiskEngagement.tsx` | Modified | **Valid (retained).** Loading, empty, error + retry, and mutation error banners. |
| 32 | `apps/web/src/pages/ParentCommunications.tsx` | Modified | **Valid (retained).** Fixes stuck `"Loading communication drafts..."` by adding error/retry and mutation error handling. |
| 33 | `apps/web/src/pages/Counsellors.tsx` | Modified | **Valid (retained).** Loading, empty, error + retry, and toggle availability error state. |
| 34 | `apps/web/src/pages/FollowUpTasks.tsx` | Modified | **Valid (retained).** Loading, empty, error + retry, and completion mutation error state. |
| 35 | `apps/web/src/pages/CoordinatorTasks.tsx` | Modified | **Valid (retained).** Loading, empty, error + retry, and status mutation error state. |
| 36 | `apps/web/src/pages/Login.tsx` | Modified | **Valid (retained).** Cleanly distinguishes network/offline errors from credential errors and offers explicit button to enter Read-Only Offline Demo Mode. |

### Remaining Frontend Pages Not Yet Updated (Tracked for Phase 3/4)
- `apps/web/src/pages/StudentPortal.tsx` (still contains hardcoded `88.5%`, `₹45,000`, `82.0%`, `78 + idx * 6` fallback marks — wire to `/api/portal/student/:studentId`)
- `apps/web/src/pages/ParentPortal.tsx` (still contains hardcoded `88.5%`, `₹45,000`, static SMS cards — wire to `/api/portal/parent/:studentId`)
- `apps/web/src/pages/CourseManagement.tsx` (still displays static `₹45,000` "Standard Base Fee" card and lacks `isError`/`QueryErrorBanner`)
- `apps/web/src/pages/ExaminationsManagement.tsx` (still displays static `92.4%` Institute Pass Rate and fallback values)
- `apps/web/src/pages/FeeManagement.tsx` (lines 77–83 still use static fallback totals when `statsData` is missing/loading and lacks `isError`/`QueryErrorBanner`)
- `apps/web/src/pages/ReportsAnalytics.tsx`, `AttendanceImport.tsx`, `AutomationMonitoring.tsx`, `AuditLogs.tsx`, `Settings.tsx` (audit and add consistent `QueryErrorBanner` / Retry states)
- `apps/web/src/components/layout/Sidebar.tsx` (remove hardcoded `'5 Staff'` / `'100'` static badges)

---

## 4. Next Steps (In Exact Execution Order After Phase 1)

1. **Phase 2 — Repair `apps/api/src/routes/academic.ts` & Backend Hardening:**
   - Reconstruct `apps/api/src/routes/academic.ts` cleanly without duplicate route blocks, shadowed `/students` endpoints, syntax errors, or catch-to-`store` fallbacks.
   - Enforce `N8N_SHARED_WEBHOOK_SECRET` non-demo check in `apps/api/src/config.ts` (`production`) and add `'X-N8N-Secret'` to `apps/api/src/app.ts` CORS `allowedHeaders`.
   - Run `npm run --workspace=@team-b/api build` and `npm run --workspace=@team-b/api test` to confirm all 50+ API tests pass with 0 TS errors.
2. **Phase 3 & 4 — Finish Frontend Pages & Portals (`StudentPortal`, `ParentPortal`, `CourseManagement`, `ExaminationsManagement`, `FeeManagement`, `ReportsAnalytics`, `AuditLogs`, `Settings`, `Sidebar`)**:
   - Wire portals to `/api/portal/student` & `/api/portal/parent`, replace static KPI fallbacks with real API/empty/error states.
3. **Phase 5 & 8 — Security, n8n Workflow Alignment & Test Expansion (`persistence.realdb.test.ts`, RBAC, Consent/Quiet-Hours, CSV, Fee/Exam tests):**
   - Align `n8n/generateWorkflows.ts` webhook endpoints where needed and regenerate JSON workflows.
   - Add real-DB restart-persistence test suite (gated on `TEST_WITH_REAL_DB=true`) and expand unit/integration/RBAC tests.
4. **Phase 6, 7 & 10 — Documentation, GitHub & Vercel/Render Preparation:**
   - Audit `.env.example`, `README.md`, `FINAL_PROJECT_AUDIT.md`, public-vs-protected matrix, and create clean delivery ZIP excluding `.env*`, `node_modules`, `.git`, `dist`, and private data.
   - Present pre-push/pre-deployment checklist to owner for explicit approval before any push or deploy.
