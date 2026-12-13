# WhatsApp Automation

The existing Super Admin AppSail service owns the Baileys socket. It binds the AppSail port or local port 9000 before it attempts a connection. The dashboard is at `/whatsapp` in Sales & relationships. Founder and Super Admin access is required.

## Release

The CRM migration has a focused entry point, `npm run migrate:whatsapp`. It checks the CRM migration ledger, applies migration 40 in a transaction, and verifies the singleton settings. It leaves unrelated migrations alone. The full CRM manifest also includes migration 40.

The 13 December 2026 release uses the existing India Development service behind `https://superadminapi.nexsyrus.com`. The private folder `NexsyrusSuperAdmin/release-artifacts/whatsapp-20261213` contains the previous AppSail ZIP, its extracted `routing` directory, the isolated API and the web export. The API was checked against the deployed archive to exclude pending sales, territory filter and billing sandbox changes. Do not publish the release folder or its local configuration.

For subsequent releases, work from a clean checkout with the intended changes. Run the CRM migration, set `CATALYST_TERRITORY_ROUTER_DIR` to the complete routing folder, then follow [Catalyst deployment](CATALYST_DEPLOYMENT.md). The bundle contains `config.json`, `release.json`, `tiles.tar`, `valhalla/bin/valhalla_service` and shared libraries. Without it, territory routing stops. Verify `GET /health` reports `territory_routing` as `ready` after startup. The console deploys through the `superadminfrontend` Cloudflare build on the frontend repository’s main branch.

## Schedules

The two [pre-defined crons](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/) use the `WhatsAppAutomation` Webhook job pool and Asia/Kolkata time. Edit the existing jobs in Catalyst Job Scheduling. Keep `x-internal-secret` synchronized with `WHATSAPP_INTERNAL_SECRET` on both jobs. Never put the secret in a URL or Expo environment. For a rotation, pause both jobs, update the backend and job headers, then enable the jobs and check their execution history.

| Job | Schedule | Method | URL |
| --- | --- | --- | --- |
| WhatsAppKeepAlive | `*/3 * * * *` | GET | `https://superadmin-backend-50046840729.development.catalystappsail.in/internal/health` |
| WhatsAppFollowups | `*/10 * * * *` | POST | `https://superadmin-backend-50046840729.development.catalystappsail.in/internal/run-followups` |

You can run each job once from Catalyst to check for HTTP 200 without enabling recurrence. A disconnected phone returns `accepted: false` for follow-ups. A successful job confirms the webhook call. Check the chat timeline separately for delivery.

Before enabling recurrence, check the account's [shared free tier](https://catalyst.zoho.com/free-tier/) and [billing for Development](https://docs.catalyst.zoho.com/en/faq/billing/development-environment-billing/). The 3-minute interval can keep this 512 MB instance running continuously, consuming about 21,600 GB-minutes over 30 days. The dashboard also polls while open. With both schedules paused, idle instances can stop and automatic follow-ups will not run.

## Pair and test

Open [WhatsApp Automation](https://founderconsole.nexsyrus.com/whatsapp), choose **Connect / Show QR**, then scan from WhatsApp Business under **Linked devices → Link a device**. From the allowlisted phone send “Need details about SchoolIMS”. Check for one welcome and a next follow-up. Reply again and verify that the next follow-up clears. Review the templates, business hours and any scheduled test leads before setting `WHATSAPP_TEST_MODE=false` in the AppSail environment. Keep the source environment in sync for subsequent releases. The isolated deployment command deliberately starts in test mode.

## Operation

- Test mode with an empty allowlist blocks all automated sends. The environment switch `WHATSAPP_AUTOMATION_ENABLED` and the dashboard toggle both have to be on. Follow-up hours use an inclusive start and exclusive end. Welcomes respond to new enquiries after 4–8 seconds. A brochure must be a public, direct HTTPS PDF of at most 8 MB.
- The CRM stores exact JIDs and links unambiguous active phone matches. Any matching do-not-contact preference stops outbound automation. An inbound reply ends the follow-up sequence. A manual team reply pauses it. Resume schedules a new delay for an eligible lead.
- A renewable PostgreSQL lease allows one socket owner across AppSail instances. The cron trigger queues at most one batch for the owner and returns promptly. Check the timeline to confirm delivery. If a send is uncertain, check the business phone before resuming. Logout removes the database credentials and Signal keys.
- `npm run test:whatsapp` uses PGlite, a simulated socket and HTTP requests. It never contacts real users. Run `npm test` and `npm run lint` in both repositories and `npm run typecheck` in the console. Use `npm run build:web -- --clear` with the deployed API origin set before a new export to avoid stale Expo environment values.
- Baileys uses the linked-device protocol. Availability and account restrictions are outside this application's control. Monitor usage of the existing AppSail and database plans.
