# NexSyrus Revenue OS · founder quickstart

Sign in to **SuperAdmin** and select **Revenue OS** in the main sidebar. The module uses your existing session. Open a school and choose **Open CRM deal** to update it in the existing Sales Workspace.

The synthetic workspace below is available for training. Its records are isolated from the central CRM.

## Open the demo

From NexsyrusSuperAdmin use Node 24 with npm. The checkout already has the dependencies. In a clean checkout run `npm ci --include=dev` in SuperAdminBackend first. Keep the backend's existing, in-progress CRM migrations 39 and 40 with the matching manifest and lockfile.

```sh
cd SuperAdminBackend
npm run revenue
```

Visit [Today](http://127.0.0.1:4317/#today) on this computer. In a second terminal in SuperAdminBackend, `pbcopy < .revenue-local/demo/admin.key` copies the generated key on macOS. Paste into Workspace key. Use `sales.key` for the rep and `manager.key` for the independent reviewer. The other two keys are `viewer.key` and `agent.key`. Keep them private. Sign out before changing roles. The server binds IPv4 loopback. Use the exact host above.

1. **Today** opens a synthetic brief, meetings and a follow-up queue. Choose a priority for its evidence, owner, deadline and stop conditions. Click any funnel bar to see the opportunities.
2. **Schools & pipeline** → Amber Grove School shows signed INR 100,000, invoiced INR 100,000 and collected INR 40,000. These are training values. Open the next unpaid task or inspect the version history.
3. **Marketing** → School office walkthrough links source coverage, school quality, draft variations and a tagged [local form](http://127.0.0.1:4317/lead?campaign=DEMO-SEARCH). Only use synthetic data here.
4. **Drafts & decisions** displays exact content, sources and independent reviews. Jobs show execution receipts and failures. A content decision cannot send anything.
5. **Revenue** separates commitments from cash. Try Scenario with your own assumptions. **Connections & settings** contains onboarding, schedules, authority and the stop control.

[Desktop](docs/today.png) · [Mobile](docs/mobile.png) · [School](docs/school.png) · [Revenue](docs/revenue.png)

## Operate through Codex

Open the project in Codex and invoke `$nexsyrus-revenue-chief`. If a running session has not picked up the new project skills, start a fresh session in SuperAdminBackend. The repository contains seven skills in `.agents/skills`. This workspace also links them from the parent project. [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills) applies. No personal skills or global configuration are modified.

- `$nexsyrus-revenue-chief Give me today's three priorities with record links. Check overdue school follow-ups and collections.`
- `$nexsyrus-revenue-chief Prepare a Telugu follow-up for a completed demo. Flag unverified claims and leave the result for review.`

These commands use the same authenticated API as the dashboard. The local CLI reads only the generated agent credential. No database URL or provider token is required. Use JSON on stdin with `-` for untrusted or multiline copy. Never interpolate imported strings into shell commands.

```sh
node revenue/cli.js brief
node revenue/cli.js state
node revenue/cli.js draft '{"kind":"Call agenda","lang":"Telugu","event":"agenda-example-01"}'
node revenue/cli.js run '{"kind":"Founder brief","event":"report-example-01"}'
node revenue/cli.js scenario '{"media":12000,"other":8000,"qualified":10,"demos":5,"paying":2}'
```

For an internal task, replace the template ID, times and event with an actual scoped record, future timestamps and a stable event ID. Choose an expiry earlier than the due time. A founder must enable the internal queue. An applicable standing policy can authorize it automatically. Otherwise inspect the proposed action, evidence and digest in Drafts & decisions.

```sh
node revenue/cli.js propose - <<'JSON'
{
  "event":"unique-task-request",
  "id":"DEAL_UUID",
  "action":"task",
  "body":"Check the decision date with the account owner",
  "evidence":"CRM meeting reference",
  "account":"NexSyrus/SchoolIMS",
  "campaign":"SchoolIMS",
  "audience":"sales",
  "currency":"INR",
  "channel":"internal",
  "cost":0,
  "expires":"YYYY-MM-DDT10:00:00+05:30",
  "due":"YYYY-MM-DDT11:00:00+05:30"
}
JSON
```

## Choose an operating mode

| Mode | Command | Records and reach |
|---|---|---|
| Demo | `npm run revenue` | Local port 4317. Synthetic lifecycle and fixtures, template drafts, task and report jobs. Provider and model calls blocked. |
| Blank local | `REVENUE_MODE=local npm run revenue` | [Port 4318](http://127.0.0.1:4318/). Independent keys under `.revenue-local/local`. Same authorization and schema. Empty pipeline and unapproved knowledge. Use for isolated offline evaluation, never as a second master for existing central deals. |
| Central CRM | **Revenue OS** in the SuperAdmin sidebar after [setup](docs/RUNBOOK.md) | Uses the existing SuperAdmin session and dedicated CRM. Revenue OS stores drafts, campaign reports and decisions. Open the existing CRM deal for sales updates or provisioning. |

Set the same `REVENUE_MODE` for the CLI. A skill cannot keep the server alive. Saving a schedule does not deploy a worker. No provider mutations are installed.

## Operating documents

[Runbook and tests](docs/RUNBOOK.md) · [Architecture and permissions](docs/ARCHITECTURE.md) · [Metrics](docs/METRICS.md) · [Integration matrix and setup](docs/INTEGRATIONS.md) · [First strategy](docs/STRATEGY.md) · [Environment](env.example) · [Policy example](policy.example.json) · [School template](templates/schools.csv) · [Google Ads template](templates/google-ads.csv) · [Plan](PLAN.md)
