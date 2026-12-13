# Integration matrix and setup

| Surface | Implemented | Local evidence | Connected real read | Verified live execution |
|---|---|---|---|---|
| SuperAdmin CRM | Native local tables and scoped central read-through | File restart and test PostgreSQL socket | No | None |
| CSV and XLSX | School preview, mapping, import, export and report ingestion | Repeated school files, XLSX round-trip and synthetic Google rows | User-supplied files only | Local commits only |
| Local request form | School office capture with explicit request permission, source tags, rate limit, honeypot and replay protection | Browser and service test | No public traffic | None |
| Google Ads | Daily campaign file import and optional REST Search report | Injected HTTP response, original units and currency preserved | No | No write method |
| Meta Ads and analytics | Disconnected capability entries only | No operations available | No | None |
| Messaging and calendar | No external adapter connected to Revenue OS | Test double checks suppression and unknown outcomes | No | None |
| OpenAI | Optional access-checked Responses API draft adapter | Simulated valid and malformed responses | No | None |
| Codex | Agent-only CLI workflows and project skills | Real local API, brief, Telugu draft, job receipt and scenario | Local demo only | Internal records only |

The SuperAdmin repository contains separate WhatsApp, website and tracking work. This module does not inherit credentials, send messages, import student information or assume that any account is connected. Status labels describe the adapter's actual capability. A first successful read cannot authorize a write.

## Google Ads files

1. Create the internal campaign with its exact Google campaign ID as the campaign code. Preserve IDs as text. Select a single verified account per code. For a tagged request use `/lead?campaign=CODE&utm_source=google&utm_medium=cpc&utm_campaign=NAME`. A gclid or click_id and ad_id can also be captured.
2. Export campaign rows segmented by account-local day. Remove title and total rows. Map the columns to [the CSV template](../templates/google-ads.csv) in Marketing → Import Google Ads. Required fields are day, account, campaign, currency, zone and amount. Use ISO dates, the account's actual currency, an IANA timezone and decimal cost in major units without currency symbols or grouping. Optional fields include clicks, conversions, platform budget, shared flag, creative and search term context. Use one row per account, campaign and day. Do not repeat the same spend per creative or keyword. Granular keyword reporting needs a separate verified feed.
3. Review duplicate conflicts, rejected rows and the saved report. A changed daily report is flagged, never automatically added to previous spend. Resolve adjusted provider exports against the original before posting corrections. No automatic financial restatement or foreign exchange conversion is provided. The template contains synthetic examples and is limited to demo mode.

## Optional Google Ads REST read

The chosen live read path uses [Google Ads API access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels), [OAuth 2.0](https://developers.google.com/google-ads/api/docs/oauth/overview), [HTTP headers](https://developers.google.com/google-ads/api/rest/auth) and [Search](https://developers.google.com/google-ads/api/rest/common/search). See the [developer token transition](https://developers.google.com/google-ads/api/docs/api-policy/developer-token) and [release notes](https://developers.google.com/google-ads/api/docs/release-notes). Verify the configured version remains available at deployment.

1. Select an authorized Google Cloud project, enable the Google Ads API, complete the Google Ads API overview requirements and request an access level and permissible use that cover reporting on the intended account. Test access alone does not permit a production read.
2. Configure OAuth consent, application audience and a client with an approved redirect URI in that project. Use the organization's OAuth flow to request `https://www.googleapis.com/auth/adwords` for a user with read-only access to the chosen customer. Complete any verification or account linking. Keep credentials in the server secret manager.
3. Set `REVENUE_ADS_CUSTOMER` to the ten-digit customer ID without dashes. When accessed through a manager, set `REVENUE_ADS_MANAGER` to its unformatted ID. Inject the short-lived access token as `REVENUE_ADS_TOKEN`. `REVENUE_ADS_VERSION` defaults to `v26`. This build does not mint or refresh OAuth tokens. Rotate through the authorized flow and restart the process. Old developer tokens are not needed in this adapter.
4. In local or central mode only, register each matching campaign code and use **Read Google Ads** as admin. Inspect the saved job, returned account, source dates, currency and totals. The request uses the previous seven provider days and rejects more than 500 rows, unmapped campaigns or conflicting revised exports. Failed reads retry with backoff. Check error and last success separately. Do not enable the optional recurring job until credentials and refresh operations have an owner.
5. Budget values are provider settings. An [average daily budget can overdeliver](https://support.google.com/google-ads/answer/2375423). Verify shared budgets, lag, pending delivery, effective schedule and any provider-side changes. No production mutation API is installed.

## Optional server AI

Choose an API project with the right data permissions and available credit. Supply `REVENUE_MODEL_KEY` and an explicit `REVENUE_MODEL` after checking [model availability](https://developers.openai.com/api/reference/resources/models/methods/retrieve) and [structured output support](https://developers.openai.com/api/docs/guides/structured-outputs/). No model is preselected. An explicit AI draft checks model access and makes one Responses request with an eight-second timeout per request, at most 800 characters of approved feature content, 450 output tokens, no tools and storage disabled. No contact details, sales notes or credentials are included in the model input. Malformed, incomplete or tool-shaped responses fail closed. The model can supply copy only. Proposal terms come from approved records. Human review remains mandatory.

## Costs

No new paid connector or hosted infrastructure was purchased. Local operation uses the computer's CPU, storage and power. The [existing embedded PostgreSQL runtime](https://pglite.dev/docs/api) is already installed. The [MIT-licensed PyYAML validator dependency](https://pypi.org/project/PyYAML/) is confined to an ignored development virtual environment. No production dependency was added.

Codex usage follows the user's existing plan. Model API calls are separately metered at [current API rates](https://developers.openai.com/api/docs/pricing). The audit records successful token usage. Check failed calls against provider billing. Hosting, database storage, backups, monitoring, account access fees and runtime expenses depend on the chosen providers. Enter verified AI, tool or hosting costs in their separate categories. Advertising spend and sales acquisition allocation remain distinct. No actual balances, margins, rates or budget limits are assumed.
