# Architecture and ownership

## Boundaries

The existing backend already uses Express, CommonJS, PostgreSQL, a dedicated CRM migration sequence, a bounded spreadsheet parser and PGlite. The revenue entry point reuses these foundations and the NexSyrus logo. SuperAdmin embeds the dashboard in its existing web shell and uses the Expo SDK 50 WebView on mobile. The web frame and native view exchange requests and responses with the SuperAdmin client. The client keeps access tokens in its existing session flow and sends requests to the central CRM API. The primary backend runs the durable jobs. Each environment uses one CRM database.

| Component | Responsibility |
|---|---|
| `.agents/skills/nexsyrus-*` | Seven bounded operating workflows. Codex directs and reviews, with no unattended execution. |
| `revenue/server.js` and `web` | Same-origin, loopback Express server, eight-hour HttpOnly SameSite session for standalone local use, file previews, dashboard, local capture and runner. Standalone sessions expire on restart. The embedded UI uses the existing SuperAdmin session. |
| `service.js`, `read.js`, `sales.js`, `records.js` | Authentication, current role and scope, transactional commands, version guards, stage evidence, commercial ledger, contact corrections and audit. |
| `imports.js`, `studio.js`, `integrations.js` | Bounded tabular data, approved sources, template or optional structured drafts, campaign plans and read-only Google Ads reports. Only server-side code can request configured providers. |
| `report.js` and `jobs.js` | Calculations, report snapshots, scheduled and manual job claims, authorization, reservations and receipts. |
| `database.js`, `src/db/migrations/41_revenue_os.sql` | Existing CRM manifest followed by an additive revenue migration. File-backed [PGlite](https://pglite.dev/docs/api) uses the existing schema, skips the optional pgcrypto extension locally and uses built-in UUIDs. Central mode uses the existing postgres driver. |

### One pipeline

Core records are `enquiries`, `crm_accounts`, `crm_school_profiles`, `crm_contacts`, `crm_tasks`, `crm_activities`, `crm_demos` and `crm_proposal_versions`. The underlying DEMO and PROPOSAL stages are refined by actual meeting status and recorded delivery. Outcome is separate. Stage display labels are editable without removing evidence checks. Group, campus and scope tables preserve many-campus opportunities. Model scoring cannot change stage.

In the local evaluation database, the sales module writes these same tables. A transaction locks the workspace and target enquiry, rechecks ownership, validates the expected row version and records history. Changed imports are rejected instead of overwriting an earlier source ID. A second campus with a similar name needs explicit confirmation. The selected group ID is authoritative for grouping. Check the other branch's independent deal disposition before including it in group pricing.

Central mode reads existing SchoolIMS enquiries directly. SuperAdmin users open the embedded module from the main sidebar. Their authenticated directory ID binds to a CRM audit identity without a standalone credential. The API checks their role on every request. Queued reports check their surviving directory access before execution. It never imports a parallel pipeline, mutates the original CRM, provisions schools or reaches student data. Use the existing Sales Workspace for central ownership, territory, contact, quote, win, renewal and implementation changes. Revenue-owned internal drafts, knowledge, campaign cost reports, schedules and approvals are independent extensions. Existing CRM touch or payment data without verified revenue mappings stays unavailable or unattributed. No automatic legacy quote or accounting backfill. Scope and conflict resolution must be verified against real directory mappings before deployment.

### Identities and scope

A database is dedicated to `NexSyrus/SchoolIMS`. Every visible deal is checked for the SCHOOL vertical. An existing CRM founder ID binds each local or hosted identity. New tables have RLS enabled and no direct access for public, anon or authenticated clients. A private server database role with the necessary table ownership executes scoped queries. Browser and Codex use HTTP only. Never share the raw CRM connection or expose the PGlite directory. The trusted deployment operator controls keys and migration access.

| Identity | Scope |
|---|---|
| Founder / admin | Entire workspace, knowledge approval, settings, assignments, policies, action approval and local signed wins. Cannot approve own draft. |
| Sales manager | Own and directly managed enquiries, shared internal campaign work, independent content reviews and local commercial records. No spending policy or win authority. |
| Salesperson | Own enquiries, dated tasks, demos, drafts and recording delivered approved local proposals. No review or cash authority. |
| Viewer | Read and scoped export, including business contact data. Grant only to authorized staff. |
| Agent | Workspace read, internal drafts, proposals for action and internal report requests. No authority updates, review decisions or live writes. |

Manager and rep reports omit organization-wide costs to prevent mixing a partial CRM population with full spend. Visibility follows current ownership. Campaign and knowledge resources are organization-wide. Use a dedicated non-personal agent identity. Local keys under a single OS account are for development. They do not isolate mutually untrusted users on the same computer.

### Execution rules

1. A request has a stable event key and immutable digest. The caller cannot set their role. The API locks the workspace and replays committed command receipts for identical retries. A changed payload with the same key conflicts.
2. Task, email and budget requests have explicit scoped fields. The service stores the exact payload and digest, actor, evidence, cost and expiry. The control starts stopped. Only internal tasks have an executable application path. External actions stay proposed. Tests alone inject a demo adapter.
3. Exact one-time authorization or a matching standing grant is checked when queued and again on execution. Changes to payload, school version, account, permission, expiry, source freshness or policy invalidate execution. Reservations use an atomic conditional update and are conservative. Cancelled reservations do not silently restore headroom. No grant can connect a provider.
4. Claims use row locks with skip-locked semantics. Reports retry up to three attempts with 30 and 60 second backoff. Action failures require review. An interrupted action lease or ambiguous external result becomes outcome-unknown. Inspect the actual provider receipt and record reconciliation before considering a fresh event. Never retry an uncertain write automatically.
5. The stop control blocks new queued actions and cancels pending authorized or queued actions. Running, uncertain or already hosted work requires independent confirmation. Internal reports continue. Opt-out suppresses matching addresses and cancels pending outreach. Only documented email audience permission would pass a test send check. No user input can enable a live adapter.

Business approval, platform budget, reported media cost and pending requests remain separate. Shared or uncertain budget ownership, stale reports, lag, concurrent edits and unreported delivery can invalidate calculations. A live connector would also need a fresh provider-side comparison, idempotency, reconciliation, account verification and exposure accounting. No hard cash limit or live provider control is claimed.

### Operating limits

For a small team or pilot. Reads assemble the visible book and its activity in memory. Files are bounded, and large tables are paged in the browser. Validate performance, retention, user mapping, session storage and least-privilege production database roles before central deployment. No public tenant onboarding, external notifications, auto-refresh of OAuth tokens, tax engine, credit notes, currency conversion or accounting reconciliation is implemented.
