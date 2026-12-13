# Operating runbook

## Local workflow

1. Follow the [founder quickstart](../README.md). Keep the terminal running. One process owns each local database. Stop it with Ctrl-C before moving files, backing up or changing modes. Keep the service and local database on a private OS account. Back up the stopped directory and keys securely. Restore them as a unit. A missing key needs an intentional identity reset, so never delete a key to rotate it.
2. In an empty sandbox record the verified Feature, numeric Price INR and Terms with source, version and verification date. Price is the complete scoped INR amount, with tax treatment described in Terms. There is no automatic discounting. If pricing depends on campus count, confirm the exact scope before preparing a proposal. Record any superseding fact as a new version. Recheck existing drafts after a change.
3. Use the sales identity to import a school. Map headers and preview. Required fields are source_id, school, branch, email and source. Use stable IDs for each branch, a shared group_id and group_name for a single buyer and an office email. Retain a source reference and verified date. Use the first Excel sheet or CSV. Maximum 500 rows and 2 MB via the screen. Convert formulas to values. Unmapped columns are ignored. A conflicting ID requires correction at source. Review similar names and shared office addresses. Confirm only verified distinct branches. Check rejects in import history. Never import student, family or private messaging lists.
4. Record contact evidence and a dated next action. Qualify only after verifying the school, need, plausible fit and buying route. Book the IST appointment, then record what happened after its actual start. A new task replaces the designated task. Nurture keeps a review date outside the stage sequence.
5. Prepare a proposal from the completed demo. Sign in as a different manager or founder with access. Check campus scope, feature, price, terms and validity in Drafts & decisions. Record approval or corrections. Create a new version for material changes. When the author is the admin, assign the deal to a member of the manager's team before seeking that manager's review.
6. Only record delivery if there is actual evidence. No delivery happens here. A founder can record a signed acceptance with reference and renewal date. Implementation progress stays separate. Record an invoice and a verified receipt against that invoice. Partial receipts keep the collection task open. Check Revenue and the founder brief. A renewal creates the next reminder. Payment and invoice totals cannot exceed their parents.
7. Correct adult contacts from the school, log evidence and obtain fresh permission after any change. Choose Opt out immediately on withdrawal. Erase redacts the local directory entry and matching office email projections, preserving historical IDs and suppression. Export business contacts as JSON for a scoped review. Review free text, screenshots, imports, previous exports and backups separately for any retained personal data. Do not put private information in event IDs or evidence references. Define retention and deletion procedures with the responsible owner before handling real accounts.

## Worker and incident handling

The same server runs an interval every four seconds. A tick creates unique IST day and schedule events and processes up to five jobs. Disabled suggestions are founder brief at 09:00, activity summary at 18:00, Monday review at 09:30 and optional Google reporting at 08:30. Change them in Connections & settings. When started after the configured time the current day can catch up. Earlier missed days are not replayed automatically. Use the CLI or Drafts & decisions → Run report for a manual job. Refresh to see the receipt. A queued receipt does not prove completion. No notifications are sent.

- For exhausted read retries, check account access, last source date, campaign mapping, duplicates and token expiry. Correct the input and create a new event. Earlier receipts remain available.
- For provider uncertainty, stop new actions and inspect outstanding jobs and provider state independently. Reconcile against an external receipt or confirmed non-execution. Do not clear a job to force another attempt.
- For an approval conflict, reload the exact record, compare evidence, generate a new proposal and review again. A stale worker lease is checked after two minutes.
- For a model failure, use templates. No campaign, CRM state transition or grant depends on AI. Successful model token usage, failed operation codes and command history are in the audit view. Record subscription and hosting expenses separately under Revenue.
- For a commercial correction, preserve the underlying document. Overpayments and duplicate references are blocked. There is no journal reversal interface. Reconcile with the authoritative accounting owner before importing genuine settlements.

## SuperAdmin deployment

Apply the existing CRM migration manifest through `42_revenue_superadmin` using `npm run migrate:crm` against the dedicated `CRM_DATABASE_URL`. The migration adds the SuperAdmin identity link. A newly initialized central workspace starts with unapproved onboarding entries. Test against a staging CRM copy before production rollout.

Release the updated SuperAdmin backend and frontend together. The web integration uses the configured central SuperAdmin API URL. For mobile, build an updated app binary with the Expo SDK 50 WebView dependency. Confirm the browser origin is covered by the existing API CORS configuration. The primary SuperAdmin backend processes Revenue OS jobs through the existing CRM connection.

Sign in as SuperAdmin and choose **Revenue OS**. First use creates an audit identity tied to the existing directory account. The dashboard session and its role are checked on every request. Sales roles lack dashboard access. Use **Open CRM deal** for pipeline changes. Revoked sessions are denied, and scheduled reports check the owner's current role before running.

The optional standalone central service can still serve separately enrolled CLI identities. Its setup uses `REVENUE_MODE=crm`, `REVENUE_CRM_URL` and `REVENUE_ORIGIN`. Dashboard users use their SuperAdmin login.

## Reproduce verification

Run these commands in SuperAdminBackend with Node 24 and the installed development dependencies.

```sh
npm run revenue:build
npm run revenue:lint
npm run revenue:test
npm run revenue:browser
npm test
npm run lint
```

The build type-checks the new server and browser JavaScript using TypeScript, checks syntax and assembles a source runtime with hashes in the ignored `.revenue-local/build` directory. It depends on the backend node_modules. The browser test uses an isolated Chrome profile and database. Set `CHROME` to an installed Chromium executable if needed. It refreshes the synthetic screenshots here. Automated tests use disposable PGlite databases, one local PostgreSQL socket for central-mode read-through and injected transports. No provider or production credentials are needed.
