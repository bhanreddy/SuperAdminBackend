# Tasks & Progress

Local implementation and verification, 25 December 2026. The live company database was untouched. The browser screenshots use synthetic staff and disposable progress.

## Open the local preview

The demo uses the full Expo web export and an isolated Express fixture with the existing login, team, notification and task routes. PGlite and attachment bytes live in memory. External identity provisioning is simulated. No background workers run. Other SuperAdmin modules are outside the demo API. Use only the synthetic logins listed in the private file printed by the demo command.

From the parent folder that contains both repositories, with the existing dependencies installed and Node 24 available, run the following commands. Stop a running preview before starting another instance.

```sh
cd SuperAdminFrontend
CI=1 EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1 \
  EXPO_PUBLIC_SUPERADMIN_API_URL=http://127.0.0.1:9168 \
  EXPO_PUBLIC_SUPERADMIN_API_URL_WEB=http://127.0.0.1:9168 \
  npm run build:web -- --output-dir /tmp/nexsyrus-employee-web --max-workers 4 --clear
cd ../SuperAdminBackend
TASK_DEMO_PORT=9168 npm run tasks:demo -- /tmp/nexsyrus-employee-web
```

Open [the tracker](http://127.0.0.1:9168/tasks), enter `TEST-ADMIN` and the generated local password, then choose **Tasks & Progress**. The demo deliberately starts from a fresh, unassigned backlog on every run. Ctrl+C discards the database, files and temporary login. The normal application never seeds on startup.

Try these two flows in the demo.

1. Select MP02 on Overview. Use **Assign 1**, choose Test intern and Test reviewer, preview and confirm. Switch to the intern account in a private window. Start the task, log progress and submit a synthetic test result. Use Test reviewer to request changes or accept.
2. Choose **Full backlog** and filter to Waiting. Approve MP02 and inspect MP08, MP09 and MP11. Reopen MP02 with a reason to see its dependants wait again. MP13 still requires MP09 and MP10.

## Add technical staff

Open **Team Management → Add Employee → Technical**. The permission role controls access. Select a specialty to fill the editable job title. For example, choose Technical Intern and Mobile for a Mobile Intern, or Software Engineer and Backend for a Backend Engineer. Choose Sales for the territory field.

| Role | Reporting manager | Default tracker permissions |
|---|---|---|
| Technical Intern or Software Engineer | Technical Lead, Founder or Super Admin | View and contribute to assigned work |
| Technical Lead | Founder or Super Admin | Contribute, manage and independently review work within authorised products or teams |

For an active account, an authorised task administrator can save the workforce and product or team access immediately after creating it. The first step saves the account. Closing the second step leaves new accounts without a product or team grant. Reopen **Task access** on the employee card to finish. Entering a home team alone does not grant access. Use **Team workload → Access & capacity** for hours. Existing QA Engineer, Technical Support and Deployment Manager accounts keep their previous permissions.

No extra schema migration is needed for these roles. The role codes live in the frontend and backend RBAC catalogues. The account form uses the directory's existing job title field from migration 23. Task access uses the tracker tables from migration 43.

[Account form](evidence/technical-account.png) · [Product access](evidence/technical-access.png) · [Mobile form](evidence/technical-phone.png)

## Assign the 43 employee briefs from Team Management

1. In [Team Management](http://127.0.0.1:9168/users) select **Add Employee → Technical** and choose **Software Engineer** or **Technical Lead**. Select a specialization and save the account. Confirm **Employee** as the workforce, grant the appropriate product or team access and select **Save access & choose tasks**. For existing staff, select **Assign tasks** on the employee card.
2. The saved job title suggests a filter. With full access, Backend matches 12 briefs including SI02 and NX08. Mobile matches five including SI01 and SI08. All 11 source roles are covered. Frontend includes Web, AI / ML includes AI and Technical includes Tech lead. Full-stack, QA, UI / UX and Data show related suggestions with reasons. Switch specializations or choose **All 43 tasks** to reset filters. Scoped managers see only their authorised briefs.
3. Read the scope, estimate and acceptance criteria. Select one or more available tasks and choose **Review selection**. Choose an independent reviewer and a target date, adjust individual tasks as needed, then preview and confirm. A lead can own a task but cannot review their own work.

Of the 43 original briefs, seven are ready and 26 can be assigned while waiting for prerequisites. The ten parked briefs require reactivation in **Tasks & Progress** first. Already assigned work is protected. The picker never grants access. QA Engineer, Technical Support and Deployment Manager require explicit `tasks.read` and `tasks.contribute` permissions to own work, along with access to the relevant product or team.

[Employee account](evidence/employee-account.png) · [Employee picker](evidence/employee-selection.png) · [Lead picker](evidence/lead-selection.png) · [Preview](evidence/employee-preview.png) · [Phone](evidence/employee-phone.png)

## Assign the 38 intern briefs from Team Management

1. Choose **Technical Intern** and a specialty or enter an editable job title. Create the account, confirm the Intern workforce, and explicitly choose the products or teams the intern can work on. Select **Save access & choose tasks**. For an existing active Technical Intern, choose **Assign tasks** on the employee card.
2. The picker uses the saved title to suggest a specialization. Mobile surfaces SI19, NM13 and NM17. Frontend surfaces web briefs NM04 and NX04. UI / UX maps to Design. Backend, Full-stack, DevOps and AI / ML have no direct role in the source. Their related suggestions show a reason. Use **All 38 tasks** to reset the filters or choose another specialty. Changing a filter never edits the job title.
3. Read a brief with **Show brief**. Select one or more available tasks, then **Review selection**. Choose a shared reviewer and target date or adjust individual rows. **Preview assignments** shows workload, missing capacity, prerequisites and conflicts. Confirm to save. Closing the picker leaves the account and previously saved access intact.

The picker reads live records for the original backlog and external IDs. It only shows work within the manager's scope. It keeps the intern as owner, excludes employee work and child batches, and blocks takeover of assigned work. Waiting briefs can be assigned now and started once their prerequisites pass. The tracker rechecks eligibility, independence and versions on confirmation. Use **Tasks & Progress** for reassignment or reactivation.

[Brief selection](evidence/technical-selection.png) · [Phone selection](evidence/technical-selection-phone.png) · [Assignment preview](evidence/technical-preview.png)

## Audit and changes

The working copies were on `main` at backend `0efa856` and frontend `903673b`, respectively three and six commits behind the locally recorded remote tips. Both had existing edits. No pull, reset, commit, push, production operation or staff communication was performed.

The traced Requirements flow runs from `RequirementsScreen` through `superAdminApi` and `superAdminClient` to authenticated GET, POST and PATCH handlers and `school_requirements`. It requires school scope. CRM tasks require a customer account or enquiry. Sprint requires prescribed days and roles. The tracker keeps a separate internal work model in the same control-plane database.

| Area | Files added or extended |
|---|---|
| Backend routes and access | `src/routes/index.js`, `src/routes/superadmin/tasks.js`, `src/config/rbac.js`, `src/middleware/rbac.js` |
| Data and migration | `src/data/NexSyrus_SuperAdmin_Tasks.json`, `src/db/migrations/43_work_tracker.sql`, its down migration, `src/db/run-work-migration.js`, `package.json` |
| Business rules | `src/services/tasks/` contains model, store, workflow, assignment, import and router modules |
| Expo | `app/(app)/tasks/`, authenticated layout and index, `src/api/tasks.ts`, `src/screens/tasks/` |
| Team Management | `src/screens/team/` contains the directory, account form, shared employee and intern assignment picker, role definitions and specialty mapping |
| Shared UI | Sidebar, AppRouteGuard, dashboardWorkspaces, workspaceDesign, RBAC constants, NotificationCenterScreen and Connect file helpers |
| Verification | Backend `test/tasks/`, frontend `tests/tasks.test.cjs`, `tests/team-roles.test.cjs` and the screenshots linked below |

## Data and access

The bundled JSON is byte-identical to `NexSyrus_SuperAdmin_Tasks (1).json`. The Tasks and Briefs sheets in `NexSyrus_43_Employee_Tasks.xlsx` matched the 43 employee records, including the scope, outputs, acceptance criteria and estimates. The original 38 intern records remain unchanged. The workbooks are used for validation only. Initial records have no owner, reviewer, date, progress or approval.

| Scope | Total | Active | Ready | Waiting | Parked |
|---|---:|---:|---:|---:|---:|
| Intern | 38 | 36 | 17 | 19 | 2 |
| Employee | 43 | 33 | 7 | 26 | 10 |
| Full | 81 | 69 | 24 | 45 | 12 |

The first import created 81 unique records and 74 dependency edges. Repeat preview reported 81 unchanged, 0 new, 0 conflicting and 0 invalid. The five ready P0 intern tasks MP01, MP02, SI03, NM02 and NM04 total 25–38 hours. All 38 intern estimates total 808–1,492 hours. Excluding the two parked tasks leaves 788–1,462 active hours. The 43 employee estimates total 604–1,058 hours, including 486–864 hours for the 33 active tasks.

| Member | Required permissions and limits |
|---|---|
| Founder or Super Admin | Existing root rights plus active NexSyrus membership. Import, configure access, plan, export and review independently. |
| Delegated administrator | `tasks.read` and `tasks.admin`. Add `tasks.import` for imports and rollback, `tasks.export` for CSV and `tasks.review` for review. |
| Lead | `tasks.read` and `tasks.manage` within explicit product or team scopes. Add `tasks.review` for assigned review and `tasks.review.override` for another lead’s decision with a recorded reason. |
| Owner or collaborator | `tasks.read` and `tasks.contribute` with matching access and assignment. The Task contributor role supplies these grants without school, finance or CRM rights. |
| Reviewer | `tasks.read` and `tasks.review` with matching scope and reviewer assignment. Current and prior contributors cannot approve. |

Use **Team management** for logins and grants, then **Team workload → Access & capacity** for product and team scopes, workforce classification, optional exact payroll code and hours. Membership is checked on every request using active internal users and Connect organisation membership. A linked payroll profile supplies workforce, department and eligibility. No salary or bank data is returned. No name, suggested role or default school selects a person.

The default capacity window spans seven calendar dates starting today in Asia/Kolkata. Capacity is an explicit entry for that exact period. Open work due by the period end includes carried-over deadlines. Undated work is shown separately. Estimates use updated remaining hours or the midpoint. The six-hour planning divisor is editable and does not generate availability or dates. Scoped leads see load only for authorised tasks.

For NM10 and NM12, use approved references for one pilot volume first. The original register was absent. No volume names or QR assignments were generated. NM10 needs an independent correction note. NM12 requires confirmation of all four exports for every referenced volume. The tracker records evidence and review, without inspecting the actual PDFs or granting print or deployment permission.

## Migration, import and recovery

For a persistent **local** control plane, use the existing directory and session schema, employee payroll migration 12, Connect migrations 31–33 and notification migration 34. The work runner requires an explicit loopback `SCHOOL_DATABASE_URL` and refuses production mode. The preview above needs no persistent database or real credentials.

```sh
cd SuperAdminBackend
npm run migrate:tasks
npm run migrate:tasks -- --apply
```

In the configured development app choose **Tasks & Progress → Import → Preview import**. Leave replacement JSON empty for the supplied backlog. Review every conflict and record a reason before confirmation. Save the displayed recovery ID. Only a confirmed transaction writes tasks, then dependency edges. Duplicate IDs, missing references, cycles or stale previews prevent the write. The identity is company, backlog and case-sensitive external ID. Existing live fields survive a repeat import.

When upgrading the original unedited 81-task backlog, the preview shows 43 employee planning conflicts, 38 unchanged intern records and no new rows. Review the updated descriptions, scope, outputs and estimates. Confirm with a reason. The upgrade test preserved the owner, reviewer, due date, logged time and remaining hours on work in progress. Existing review rules still apply to previously approved work and dependent tasks. A second preview should show 81 unchanged records.

Use an authenticated, authorised development session for recovery. In the following command, `LOCAL_API` is the local SuperAdmin API origin, `IMPORT_ID` is the returned batch UUID and `LOCAL_TOKEN` is a short-lived local administrator token. Keep tokens out of files and shared logs.

```sh
curl --fail-with-body -X POST "$LOCAL_API/api/super-admin/tasks/import/rollback" \
  -H "Authorization: Bearer $LOCAL_TOKEN" -H "Content-Type: application/json" \
  --data "{\"batch\":\"$IMPORT_ID\",\"reason\":\"Reverse the reviewed development import\"}"
```

Batch rollback removes untouched created rows or restores previous planning values while retaining history. It refuses later edits, child work and broken dependency references. Changes to approved prerequisites may require fresh review after recovery. An empty tracker can be removed with `npm run migrate:tasks -- --apply --down`. For a populated tracker preserve the database and restore a verified development backup if full recovery is needed.

The API base is `/api/super-admin/tasks`. GET supports list, detail, workload, CSV and authenticated evidence downloads. POST handles create, access, assignment preview/confirm, import preview/confirm/rollback, actions, evidence and reminders. PATCH edits the plan. Task changes require the current version. Confirmations recompute the preview token. Bulk saves are atomic and retries return the stored result. In-app events use the shared inbox and preferences. The owner’s tracker checks deadlines due today or tomorrow on focus. No external transports or scheduled jobs are required.

## Verification

Run the following commands with the preview stopped. The browser tests use the loopback web build above and require Chrome and Playwright. Ports 9168 and 9169 must be available.

```sh
cd SuperAdminBackend
npm run test:tasks
NODE_ENV=test SCHOOL_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:9/postgres \
  CRM_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:9/postgres \
  SCHOOL_SUPABASE_URL=http://127.0.0.1:9 SCHOOL_SUPABASE_SERVICE_ROLE_KEY=test SCHOOL_SUPABASE_ANON_KEY=test \
  node --test --test-concurrency=1 test/auth/*.test.js test/connect/*.test.js \
  test/notifications/*.test.js test/crm/*.test.js tests/sprint-definition.test.cjs \
  tests/media-gateway.test.cjs test/tasks/*.test.js
NODE_PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules" \
  TASK_DEMO_PORT=9168 node test/tasks/browser.cjs /tmp/nexsyrus-employee-web
NODE_PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules" \
  TASK_DEMO_PORT=9168 node test/tasks/team-browser.cjs /tmp/nexsyrus-employee-web
cd ../SuperAdminFrontend
npm test
npm run typecheck
```

Regression checks passed 140 backend and 213 frontend tests. The employee flow created a Mobile Lead and assigned SI01, then created a Backend Engineer and assigned SI02 and NX08. At phone width the test reopened the employee card and assigned SI06 while it was waiting for prerequisites. The Team Management browser test created a Mobile Intern, filtered the original 38 briefs to three matches, set a reviewer and date, and confirmed SI19 and NM17. A new sign-in verified the assigned tasks. Reopening the picker at phone width verified search and protection against duplicate assignment. TypeScript, changed-file ESLint, git whitespace checks and Expo web export passed. Chrome exercised the session, intern and full scopes, repeat preview, phone search, assignment, refresh, submission, independent acceptance and downstream readiness. One earlier combined run hit a local socket reset. The tracker suite passed three consecutive reruns, the fixture now reuses a listener, and the complete backend suite passed again.

The disposable environment exercised real PostgreSQL-compatible migrations and application sessions. Private file storage was simulated in memory. Production storage, real organisation configuration, physical Android/iOS devices, native sharing, a live QR registry, multi-host concurrency and external providers remain unverified. PGlite serialises database access. The current implementation builds the dependency graph and directory in memory for each request and serialises writes with a transaction lock. Reassess that cost before scaling beyond internal backlogs.

[Desktop overview](evidence/overview.png) · [Phone overview](evidence/phone.png) · [Phone brief](evidence/phone-brief.png) · [Import preview](evidence/import.png) · [Assignment preview](evidence/assignment.png) · [Workload](evidence/workload.png) · [Task detail](evidence/brief.png) · [Independent review](evidence/review.png)
