# SchoolIMS sales workspace

## Deployment order

1. Take a CRM backup. Run `npm run migrate:crm` in the backend against the intended `CRM_DATABASE_URL`. Verify that `39_sales_workspace` is in `crm_schema_migrations`. The migration follows `37_school_visit_form` and adds tables, indexes, triggers and columns used by the sales, visit and onboarding services. Run it before upgrading the API or worker, even if the navigation is disabled.
2. Verify the school directory, active sales roles, manager links and confirmed territory bindings. Run `node scripts/crmDirectoryRefresh.js` against the intended environments. Check the reported coverage for every active cluster. An unavailable cluster or stale coverage can prevent new school capture. Resolve matches in the prospect directory. Confirm existing school-intake, notification and cluster capacity migrations are installed. Provisioning needs the existing unique school correlation key and default seeding function on every destination cluster.
3. Deploy the backend and notification worker, then release the Expo app. `CRM_FEATURE_SALES_WORKSPACE` and `EXPO_PUBLIC_SALES_WORKSPACE` default to enabled. Set them consistently. Expo reads the public flag at build time. `CRM_FEATURE_PILOT_WRITE` controls optional pilot changes and defaults to disabled. `CRM_FEATURE_SALES_COMMAND_READ` independently gates the older founder analytics dashboard.
4. Verify a sample executive, territory rep, manager and founder before the wider release. Run the checks below in staging. To remove the entry points, rebuild the app with the public flag set to `false`. Disable the API flag after clients switch. Keep migration 39 and the recorded approvals. These flags do not roll back visit history, provisioning or approval rules. For a full rollback, restore compatible app, API and worker versions together.

## Permissions and workflow

| Role | Visible deals | Commercial and operational actions |
| --- | --- | --- |
| Sales executive | Owned SchoolIMS enquiries | Record work, issue standard quotes and request decisions |
| Territory rep | Owned enquiries on schools still assigned through the territory directory | Use My Territory for field capture and Deal pipeline for follow-up and commercial work |
| Sales manager | Own and active direct reports’ deals | Review work, coach, set targets and submit decisions for founder review |
| Founder or Super Admin | Existing CRM scope, including company-wide access for platform admins | Review exceptions, approve or return submissions, reopen losses and resume failed provisioning. Platform admins assign non-territory deals |
| Legacy read-only approver | Existing owned scope | Read only |

- The CRM enquiry remains the deal. Completing a visit records the visit, any demo evidence and linked follow-up in one transaction. A walk-in demo counts as completed without adding a booking. An open deal needs a dated replacement action when its designated task is finished, unless explicitly parked. Other tasks can be finished independently.
- Historical follow-ups are left intact. Open **Field follow-ups** from the pipeline, under **Filters & more** on a phone. Only one unambiguous, owned, open deal on the same school can receive a callback. Review possible duplicates before linking. Otherwise the field callback can be rescheduled, completed or cancelled. No historical activity is fabricated.
- Under **Commercials**, a Premium quote for 500 students is ₹1,26,000 per year. A 10% discount makes the subscription ₹1,13,400 and requires approval. Custom terms, tax amounts, setup and migration fees also require review. The discount applies to the subscription. The saved server snapshot determines the numbered PDF. Downloading does not record delivery. Record the actual send and then the customer’s decision. The standalone calculator produces an indicative estimate. Deploy the quote service before updating clients. New clients send `plan_version: 2` for Core, Premium and Elite. Unversioned Premium requests retain the highest price band. Historical PDFs keep the original name and amounts.
- Submit a win under **Implementation** after acceptance. Verify the school details, evidence, first admin identity and duplicate warnings. Review it in **Sales approvals**. The accepted version supplies the won value. Approving commits the sale, then provisions using the saved handoff. **Resume onboarding** on a failed handoff reuses its correlation key. A stalled operation becomes eligible for recovery after ten minutes. Check the destination for the first admin if the response was interrupted. A generated temporary password is returned once. Use the normal password reset process if the response was lost.
- Independent school intake requests remain in **School intake**. Use the linked decision flow for an existing sale. Submitting a second intake for the same school can block approval during duplicate checks.
- Weekly metrics start Monday in India. Monthly metrics use calendar months. Counts follow the current deal owner. The forecast sums open deals by confidence and currency with a decision this month. The INR target uses won amounts. Collections remain separate. The worker sends direct reminders for due tasks, upcoming demos, parked deals due for review and upcoming renewals to active users with a matching directory entry.

## Verification

Run `npm test` and `npm run lint` in the backend. In the frontend run `npm test`, `npm run test:sales-command`, `npm run typecheck` and `npm run lint`. The sales integration test runs against isolated PostgreSQL-compatible databases and simulates the cluster provisioner.

In staging, confirm that a reassigned territory school disappears for its previous rep, a manager cannot approve a discount, and a returned dossier preserves the editable details. Verify a failed defaults step followed by a successful retry produces one tenant and one closure. Check the notification link after switching users. On both native platforms test PDF sharing, offline visit replay and a long school name in dark mode.
