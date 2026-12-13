const { visible, check, denied } = require('./salesAccess');
const { writeAudit } = require('./contactService');
const { today } = require('./salesQuotes');
const metrics = ['conversations', 'visits', 'qualified', 'demos', 'proposals', 'wins', 'value'];
function periodStart(period) {
  check(['week', 'month'].includes(period), 'Choose a week or month');
  const d = new Date(today() + 'T00:00Z');
  d.setUTCDate(period === 'month' ? 1 : d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
async function targets(db, access, b) {
  if (!access.platform && !access.manager) throw denied();
  check(
    access.team.some((t) => t.owner_id === b.owner_id),
    'Choose a team member'
  );
  const start = periodStart(b.period);
  const goals = {};
  for (const k of metrics) {
    if (b.goals?.[k] == null || b.goals[k] === '') continue;
    check(/^\d{1,12}$/.test(String(b.goals[k])), 'Targets must be whole numbers');
    goals[k] = Number(b.goals[k]);
  }
  return db.begin(async (tx) => {
    await tx`INSERT INTO crm_sales_targets(owner_id,period,start_date,goals,updated_by)
      VALUES (${b.owner_id},${b.period},${start},${tx.json(goals)},${access.actor.id})
      ON CONFLICT(owner_id,period,start_date) DO UPDATE SET goals=excluded.goals,updated_by=excluded.updated_by`;
    await writeAudit(tx, access.actor, 'sales_target', 'UPDATE', b.owner_id, { start, goals });
    return { goals };
  });
}
async function performance(db, access, period) {
  const start = periodStart(period);
  const since = start + 'T00:00:00+05:30';
  const rows = await db`WITH deals AS (SELECT e.id,e.assigned_to AS owner,e.outcome,e.currency,e.value_amount,
    p.expected_close,p.confidence,p.discovery->>'competitor' competitor FROM enquiries e
    LEFT JOIN crm_deal_profiles p ON p.enquiry_id=e.id WHERE ${visible(db, access)}),
    events AS (
      SELECT d.owner,'conversations' k,count(*) n FROM deals d JOIN crm_activities a ON a.enquiry_id=d.id
        WHERE a.contact_outcome IN ('CONNECTED','RECEIVED') AND a.occurred_at BETWEEN ${since} AND now()
        AND a.activity_type IN ('CALL','EMAIL','CUSTOMER_MESSAGE','MEETING') GROUP BY d.owner
      UNION ALL SELECT d.owner,'visits',count(*) FROM deals d JOIN sales_visits v ON v.lead_id=d.id
        WHERE v.status='COMPLETED' AND v.checkout_at BETWEEN ${since} AND now() GROUP BY d.owner
      UNION ALL SELECT d.owner,'qualified',count(DISTINCT d.id) FROM deals d JOIN crm_stage_history h ON h.enquiry_id=d.id
        WHERE h.event_kind='STAGE' AND h.to_code='QUALIFIED' AND h.entered_at BETWEEN ${since} AND now() GROUP BY d.owner
      UNION ALL SELECT d.owner,'demos',count(*) FROM deals d JOIN crm_demos m ON m.enquiry_id=d.id
        WHERE m.completed_at BETWEEN ${since} AND now() GROUP BY d.owner
      UNION ALL SELECT d.owner,'proposals',count(DISTINCT d.id) FROM deals d JOIN crm_proposals a ON a.enquiry_id=d.id
        JOIN crm_proposal_versions v ON v.proposal_id=a.id WHERE v.sent_recorded_at BETWEEN ${since} AND now() GROUP BY d.owner
      UNION ALL SELECT d.owner,'wins',count(*) FROM deals d JOIN crm_closures c ON c.enquiry_id=d.id
        WHERE c.outcome='WON' AND c.closed_at BETWEEN ${since} AND now() GROUP BY d.owner
      UNION ALL SELECT d.owner,'value',sum(c.value_amount) FROM deals d JOIN crm_closures c ON c.enquiry_id=d.id
        WHERE c.outcome='WON' AND c.currency='INR' AND c.closed_at BETWEEN ${since} AND now() GROUP BY d.owner
    ) SELECT owner,jsonb_object_agg(k,n) AS actual FROM events GROUP BY owner`;
  const goals =
    await db`SELECT owner_id,goals FROM crm_sales_targets WHERE period=${period} AND start_date=${start}
    AND owner_id=ANY(${access.team.map((t) => t.owner_id)}::uuid[])`;
  const forecast =
    await db`SELECT p.confidence,e.currency,count(*)::int AS deals,sum(e.value_amount)::text AS amount
    FROM enquiries e JOIN crm_deal_profiles p ON p.enquiry_id=e.id WHERE ${visible(
      db,
      access
    )} AND e.outcome='OPEN'
      AND p.expected_close>=date_trunc('month',${today()}::date) AND p.expected_close<date_trunc('month',${today()}::date)+interval '1 month'
    GROUP BY p.confidence,e.currency ORDER BY p.confidence,e.currency`;
  const losses =
    await db`SELECT c.reason_code,p.discovery->>'competitor' competitor,count(*)::int AS total FROM enquiries e
    JOIN crm_closures c ON c.enquiry_id=e.id LEFT JOIN crm_deal_profiles p ON p.enquiry_id=e.id WHERE ${visible(
      db,
      access
    )}
      AND c.outcome='LOST' AND c.closed_at BETWEEN ${since} AND now() GROUP BY 1,2 ORDER BY total DESC LIMIT 30`;
  return {
    start,
    period,
    forecast,
    losses,
    manage: access.manager || access.platform,
    team: access.team.map((t) => ({
      ...t,
      actual: rows.find((r) => r.owner === t.owner_id)?.actual || {},
      goals: goals.find((g) => g.owner_id === t.owner_id)?.goals || {},
    })),
  };
}
module.exports = { performance, targets };
