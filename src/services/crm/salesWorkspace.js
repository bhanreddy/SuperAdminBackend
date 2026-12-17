const { visible, getScopedLead, check, delegatedReports, mayDecide } = require('./salesAccess');
const { getLead } = require('./salesCrm');
const { STAGE_STALE_DAYS } = require('./salesCommandRules');
const { today } = require('./salesQuotes');
const config = require('../../config/env');

const permissions = (a) => ({
  write: a.canWrite,
  review: a.canReview,
  review_losses: a.manager,
  assign: a.platform,
  manage: a.manager || a.platform,
  capture: a.canWrite && !a.territory,
  pilot: config.crmFeatures.pilotWrite,
});
async function list(db, access, q) {
  const tab = q.view || 'open';
  const offset = Math.max(0, Math.min(1000000, Number.parseInt(q.offset, 10) || 0));
  const term =
    '%' +
    String(q.q || '')
      .trim()
      .slice(0, 100) +
    '%';
  const day = today();
  const reports = delegatedReports(access);
  const delegated = db`review_status='SUBMITTED' AND review_outcome IN ('LOST','DISQUALIFIED')
    AND EXISTS (SELECT 1 FROM unnest(${reports.map((r) => r.id)}::uuid[],
      ${reports.map((r) => r.owner_id)}::uuid[]) AS rep(uid,owner_id)
      WHERE rep.uid=review_author AND rep.owner_id=assigned_to)`;
  const condition = {
    team_reviews: delegated,
    proposals: db`outcome='OPEN' AND quote_status IS NOT NULL`,
    open: db`outcome='OPEN'`,
    overdue: db`outcome='OPEN' AND due_at<now()`,
    today: db`outcome='OPEN' AND due_at>=now() AND (due_at AT TIME ZONE 'Asia/Kolkata')::date=${day}::date`,
    demos: db`outcome='OPEN' AND next_demo IS NOT NULL`,
    pilots: db`outcome='OPEN' AND has_pilot`,
    expiring: db`outcome='OPEN' AND quote_status='SENT' AND validity_date<=${day}::date+3`,
    upcoming: db`outcome='OPEN' AND (due_at AT TIME ZONE 'Asia/Kolkata')::date>${day}::date`,
    missing: db`outcome='OPEN' AND NOT parked AND next_action_task_id IS NULL`,
    unassigned: db`outcome='OPEN' AND assigned_to IS NULL`,
    nurture: db`outcome='OPEN' AND parked`,
    won: db`outcome='WON'`,
    lost: db`outcome IN ('LOST','DISQUALIFIED')`,
    quotes: db`outcome='OPEN' AND approval='PENDING' AND quote_status='DRAFT'`,
    reviews: db`review_status='SUBMITTED'`,
    failed: db`review_status IN ('FAILED','PROVISIONING')`,
    attention: db`outcome='OPEN' AND attention IS NOT NULL`,
    renewals: db`outcome='WON' AND renewal_date <= ${day}::date + 30`,
    forecast: db`outcome='OPEN' AND expected_close>=date_trunc('month',${day}::date)
      AND expected_close<date_trunc('month',${day}::date)+interval '1 month'`,
    all: db`true`,
  };
  check(Object.hasOwn(condition, tab), 'Unknown view');
  const [result] = await db`WITH base AS (
    SELECT e.id,e.account_id,e.assigned_to,e.next_action_task_id,e.pipeline_stage_code AS stage,e.outcome,
      COALESCE(NULLIF(e.organization,''),e.name) AS name,e.currency,COALESCE(e.value_amount,e.deal_value) AS amount,
      e.stage_entered_at,e.updated_at,f.full_name AS owner,COALESCE(p.confidence,'PIPELINE') AS confidence,
      COALESCE(p.priority,'MEDIUM') AS priority,p.expected_close,p.renewal_date,r.status AS review_status,r.submitted_by AS review_author,r.outcome AS review_outcome,
      v.approval,v.status AS quote_status,v.validity_date,task.title,task.due_at,
      e.next_action_task_id IS NULL AND COALESCE((SELECT x.expires_at>now() FROM crm_next_action_exceptions x
        WHERE x.enquiry_id=e.id ORDER BY created_at DESC LIMIT 1),false) AS parked,
      CASE WHEN e.stage_time_quality='OBSERVED' THEN floor(extract(epoch FROM now()-e.stage_entered_at)/86400)::int END AS days,
      (SELECT min(d.starts_at) FROM crm_demos d WHERE d.enquiry_id=e.id AND d.status='SCHEDULED') AS next_demo,
      EXISTS(SELECT 1 FROM crm_pilots i WHERE i.enquiry_id=e.id AND i.status IN ('PLANNED','ACTIVE')) AS has_pilot,
      EXISTS(SELECT 1 FROM crm_pilots i WHERE i.enquiry_id=e.id AND i.status='ACTIVE' AND i.planned_end_at<now()+interval '2 days') AS pilot_due
    FROM enquiries e LEFT JOIN founders f ON f.id=e.assigned_to LEFT JOIN crm_deal_profiles p ON p.enquiry_id=e.id
    LEFT JOIN LATERAL (SELECT t.due_at,t.title FROM crm_tasks t WHERE t.enquiry_id=e.id AND t.status IN ('OPEN','IN_PROGRESS')
      AND t.task_type IN ('CALL','FOLLOW_UP','EMAIL','MEETING') ORDER BY t.due_at,t.id LIMIT 1) task ON true
    LEFT JOIN LATERAL (SELECT status,submitted_by,outcome FROM crm_sales_reviews WHERE enquiry_id=e.id ORDER BY submitted_at DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT z.status,z.validity_date,c.approval FROM crm_proposals a JOIN crm_proposal_versions z ON z.proposal_id=a.id
      LEFT JOIN crm_sales_quotes c ON c.version_id=z.id WHERE a.enquiry_id=e.id ORDER BY z.created_at DESC,z.version_no DESC LIMIT 1) v ON true
    WHERE ${visible(db, access)} AND (${q.owner || null}::uuid IS NULL OR e.assigned_to=${q.owner || null})
      AND (${q.stage || null}::text IS NULL OR e.pipeline_stage_code=${q.stage || null})
      AND (e.name ILIKE ${term} OR e.organization ILIKE ${term} OR e.phone ILIKE ${term})
      AND (${q.account || null}::uuid IS NULL OR e.account_id=${q.account || null})
      AND (${q.confidence || null}::text IS NULL OR p.confidence=${q.confidence || null})
  ), deals AS (
    SELECT *, CASE WHEN outcome='OPEN' THEN CASE
      WHEN assigned_to IS NULL THEN 'Assign owner'
      WHEN due_at<now() THEN 'Overdue'
      WHEN next_demo<now() THEN 'Record demo result'
      WHEN pilot_due THEN 'Pilot decision'
      WHEN quote_status='SENT' AND validity_date<=${day}::date+3 THEN 'Check quote expiry'
      WHEN NOT parked AND next_action_task_id IS NULL THEN 'Needs next action'
      WHEN days>=(${db.json(STAGE_STALE_DAYS)}::jsonb->>stage)::int THEN 'Stalled'
      WHEN expected_close<${day}::date THEN 'Decision overdue'
    END END AS attention FROM base
  ), filtered AS (SELECT * FROM deals WHERE ${condition[tab]}),
  page AS (SELECT * FROM filtered ORDER BY CASE WHEN ${tab}='demos' THEN next_demo END,
      (attention='Overdue') DESC NULLS LAST,
      (priority='HIGH') DESC,due_at NULLS LAST,updated_at DESC,id LIMIT 60 OFFSET ${offset})
  SELECT (SELECT count(*)::int FROM filtered) AS total,
    (SELECT COALESCE(jsonb_agg(to_jsonb(page)-'updated_at'-'next_action_task_id'-'review_author'), '[]') FROM page) AS rows,
    (SELECT count(*)::int FROM deals WHERE outcome='OPEN') AS open,
    (SELECT count(*)::int FROM deals WHERE ${condition.overdue}) AS overdue,
    (SELECT count(*)::int FROM deals WHERE ${condition.today}) AS today,
    (SELECT count(*)::int FROM deals WHERE ${condition.attention}) AS attention,
    (SELECT count(*)::int FROM deals WHERE ${condition.reviews}) AS reviews,
    (SELECT count(*)::int FROM deals WHERE ${condition.quotes}) AS quotes,
    (SELECT count(*)::int FROM deals WHERE ${condition.failed}) AS failed,
    (SELECT count(*)::int FROM deals WHERE ${delegated}) AS team_reviews,
    (SELECT count(*)::int FROM deals WHERE ${condition.demos}) AS demos,
    (SELECT count(*)::int FROM deals WHERE ${condition.expiring}) AS expiring,
    (SELECT jsonb_object_agg(stage,n) FROM (SELECT stage,count(*) n FROM filtered GROUP BY stage) s) AS stages,
    (SELECT jsonb_object_agg(currency,amount) FROM (SELECT currency,sum(amount)::text amount FROM deals
      WHERE outcome='OPEN' AND currency IS NOT NULL AND amount IS NOT NULL GROUP BY currency) m) AS value`;
  return { ...result, team: access.team, permissions: permissions(access) };
}

async function detail(db, access, id) {
  return db.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (tx) => {
    const { lead, scope } = await getScopedLead(tx, access, id);
    const bundle = await getLead(tx, scope, id);
    const allowed = bundle.account_visibility === 'full';
    const [profile] =
      await tx`SELECT *,expected_close::text AS decision,renewal_date::text AS renewal FROM crm_deal_profiles WHERE enquiry_id=${id}`;
    const contacts = allowed
      ? await tx`SELECT id,full_name,phone,email,role_title,is_decision_maker,preferred_channel,do_not_contact
      FROM crm_contacts WHERE account_id=${lead.account_id} AND archived_at IS NULL ORDER BY is_primary DESC,full_name`
      : [];
    const blockedNumbers = lead.account_id
      ? await tx`SELECT phone FROM crm_contacts WHERE account_id=${lead.account_id} AND do_not_contact
      UNION SELECT details->>'phone' FROM crm_territory_events WHERE account_id=${lead.account_id}
        AND kind='OUTREACH_RESULT' AND details->>'result' IN ('OPTED_OUT','WRONG_NUMBER')`
      : [];
    const key = (value) =>
      String(value || '')
        .replace(/\D/g, '')
        .slice(-10);
    const blocked = new Set(blockedNumbers.map((r) => key(r.phone)).filter(Boolean));
    for (const c of contacts) if (blocked.has(key(c.phone))) c.do_not_contact = true;
    const [visit] = await tx`SELECT visit_form,contact_name FROM sales_visits WHERE lead_id=${id}
      AND status='COMPLETED' AND visit_form IS NOT NULL ORDER BY checkout_at DESC LIMIT 1`;
    const [school] = allowed
      ? await tx`SELECT a.name,p.city_raw,p.address_line_1,p.board,
       COALESCE(s.total_students,p.estimated_student_count) AS students,a.lifecycle_stage
       FROM crm_accounts a LEFT JOIN crm_school_profiles p ON p.account_id=a.id LEFT JOIN school_sales_profiles s ON s.account_id=a.id
       WHERE a.id=${lead.account_id}`
      : [];
    const proposals =
      await tx`SELECT p.id,p.proposal_number,v.currency,v.id AS version_id,v.version_no,v.amount,v.status,v.validity_date::text,
      v.sent_recorded_at,c.snapshot,c.approval,c.review_note,c.response_note
      FROM crm_proposals p JOIN crm_proposal_versions v ON v.proposal_id=p.id LEFT JOIN crm_sales_quotes c ON c.version_id=v.id
      WHERE p.enquiry_id=${id} ORDER BY v.created_at DESC,v.version_no DESC LIMIT 60`;
    const reviews = await tx`SELECT id,status,evidence,reason_code,outcome,submitted_at,submitted_by,review_note,failure_reason,
      CASE WHEN ${access.canReview} OR submitted_by=${access.actor.id} THEN dossier END AS dossier,
      intelligence->>'brief' AS brief,intelligence->'warnings' AS warnings,updated_at
      FROM crm_sales_reviews WHERE enquiry_id=${id} ORDER BY submitted_at DESC LIMIT 20`;
    const stages = await tx`SELECT d.code,d.label,t.requires_reason,d.entry_requirements FROM crm_stage_edges t
      JOIN crm_stage_definitions d ON d.code=t.to_code AND d.archived_at IS NULL
      WHERE t.from_code=${lead.pipeline_stage_code} AND t.archived_at IS NULL ORDER BY d.sort_order`;
    const reasons =
      await tx`SELECT code,label,outcome FROM crm_outcome_reasons WHERE archived_at IS NULL AND outcome IN ('LOST','DISQUALIFIED')`;
    const [park] = await tx`SELECT expires_at,reason FROM crm_next_action_exceptions WHERE enquiry_id=${id}
      AND expires_at>now() ORDER BY created_at DESC LIMIT 1`;
    return {
      ...bundle,
      lead: {
        id,
        name: lead.organization || lead.name,
        assigned_to: lead.assigned_to,
        owner: bundle.lead.owner_name,
        account_id: lead.account_id,
        stage: lead.pipeline_stage_code,
        outcome: lead.outcome,
        phone: blocked.has(key(lead.phone)) ? null : lead.phone,
        email: lead.email,
        version: lead.row_version,
        amount: bundle.lead.value,
        currency: lead.currency,
        next: lead.next_action_task_id,
      },
      onboarding: bundle.onboarding.map(({ status, steps, target_school_id, failure_reason }) => ({
        status,
        steps,
        target_school_id,
        failure_reason,
      })),
      permissions: permissions(access),
      proposals,
      profile,
      contacts,
      stages,
      reasons,
      reviews: reviews.map((review) => {
        const { submitted_by, ...fields } = review;
        return { ...fields, can_decide: mayDecide(access, lead, review), own_submission: submitted_by === access.actor.id };
      }),
      milestones: await require('./salesProgress').milestones(tx, lead),
      visit,
      school,
      team: access.team,
      park: lead.next_action_task_id ? undefined : park,
    };
  });
}
module.exports = { list, detail, permissions };
