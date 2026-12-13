# Metrics dictionary

All dashboard periods are inclusive Asia/Kolkata dates, initially today and the prior 29 days. The filter selects enquiries by creation day. Outcomes for those deals accumulate through the report timestamp, even after the cohort end. This is an acquisition cohort, so its collections should not be used as a bank statement by payment date. Today tasks and meetings cover the active book regardless of the cohort filter. A weekly review uses seven IST calendar days through the run, and an activity summary includes changes since IST midnight.

| Metric | Numerator, denominator or rule |
|---|---|
| Enquiries | Distinct visible SchoolIMS enquiry IDs created in the window. One CRM enquiry is one opportunity. |
| Qualified | Opportunities with a qualified stage observation or current qualified status. Missing historical events are never inferred from a later stage. |
| Demo booked / completed | Distinct opportunities with a booked flag / completed demo. Completed event count is shown separately. A completed walk-in need not have a booking. |
| Proposals / wins | Distinct enquiries with recorded proposal delivery / current WON outcome. An approved draft has no delivery credit. |
| Paying schools | Distinct purchasing group IDs with a verified payment. Fall back to the primary campus where there is no group. Covered campuses count distinct branch IDs linked to paying deals. Contacts are excluded. |
| Sales cycle / coverage | Mean elapsed days to dated wins. Open enquiries with owner and designated next task divided by open enquiries. Nurture stays open with a dated review. No designated task or seven inactive days triggers a stalled flag. |
| Pipeline | Open opportunities with explicit INR values. Unknown amounts are excluded. No weighting or invented win probability. |
| Signed / recurring / invoiced / collected | Separate contract amounts, explicitly supplied annual recurring portions, invoice amounts and verified settlements. Renewal amounts use renewal events. Each invoice references a contract. Each settlement references an invoice. No monthly cash inference. |
| Attribution | First captured campaign on the original touch, immutable. Later touches are evidence only. Unknown campaigns remain unattributed. Platform conversions stay separate. Attribution cannot establish causation. |
| Media | Sum of imported Google campaign-day costs within the selected dates. Missing reports, non-INR currency or non-Kolkata account days cannot produce comparable INR ratios. Original values remain in the expense ledger. |
| Other acquisition | Explicit allocated campaign sales and marketing expense for the same window. Requires an allocation for each included campaign. AI, tool and hosting expenses are excluded. |
| Cost per qualified buyer / demo | Matching media divided by distinct matched buyers with qualification / at least one completed demo. The funnel itself counts opportunities. |
| Media / blended CAC | Matched media, or media plus other acquisition, divided by distinct matched paying buyers. This is cohort acquisition cost. It does not independently establish lifetime first purchase. |
| Pacing | Over the scheduled period to date, compare reported cost with a straight-line fraction of the proposed budget only with complete daily coverage. A proposal has no spending authority. |

Reporting joins explicit campaign IDs. Use a single provider account per campaign code. Manual expense allocations require an immutable reference. Missing matched campaigns block ratios. Reported-day coverage is visible. Partial reports and recent cohorts are provisional. A zero denominator or missing cost yields a reason and no ratio. Zero-count CRM observations describe the visible record set only. Review late conversions, missing days, school duplication, sales capacity and reporting lag before making a recommendation.

The synthetic unit test uses INR 12,000 media, INR 8,000 other, ten qualified buying groups, five with completed demos and two paying. The resulting costs are INR 1,200, INR 2,400, INR 6,000 and INR 10,000. A separate lifecycle test verifies INR 100,000 accepted and INR 40,000 settled. The demo dashboard uses its own twelve-enquiry fixture. Scenario inputs are explicitly hypothetical, calculated by the service and never posted to the ledger.
