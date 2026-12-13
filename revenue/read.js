// @ts-check
const { report, brief, pacing } = require('./report');
const { check, allow } = require('./common');
async function user(q, id) {
  const [u] = await q(
    'SELECT u.id,CASE WHEN u.superadmin_user_id IS NULL THEN u.handle ELSE f.full_name END AS handle,u.role,u.superadmin_user_id FROM rev_users u JOIN founders f ON f.id=u.id WHERE u.id=$1 AND u.enabled AND (f.is_active OR u.superadmin_user_id IS NOT NULL)',
    id
  );
  allow(u);
  return u;
}
async function schools(q, u, id) {
  const scoped = u.role === 'sales' || u.role === 'manager';
  const rows = await q(
    `SELECT e.id,e.email,e.message,e.created_at,e.updated_at,e.assigned_to,e.pipeline_stage_code,e.outcome,e.account_id,e.last_activity_at,e.closed_at,e.currency,e.value_amount,e.next_follow_up_at,e.next_action_task_id,e.row_version,e.closed_reason,e.metadata->'revenue' info,
 coalesce(a.name,e.organization,e.name) school,c.branch,c.buyer,c.source_id,g.name buyer_name,g.ref group_ref,p.city_raw city,coalesce(o.handle,f.full_name,'Unassigned') owner,
 (SELECT json_agg(t ORDER BY due_at) FROM crm_tasks t WHERE t.enquiry_id=e.id) tasks,
 (SELECT json_agg(t ORDER BY occurred_at DESC) FROM crm_activities t WHERE t.enquiry_id=e.id) activities,
 (SELECT json_agg(t ORDER BY event_seq) FROM crm_stage_history t WHERE t.enquiry_id=e.id) history,
 (SELECT json_agg(t ORDER BY starts_at DESC) FROM crm_demos t WHERE t.enquiry_id=e.id) demos,
 (SELECT json_agg(t ORDER BY at DESC) FROM rev_ledger t WHERE t.deal=e.id) ledger,
 (SELECT json_agg(json_build_object('id',t.id,'full_name',full_name,'email',t.email,'role',role_title,'contact_kind',contact_kind,'suppressed',do_not_contact,'metadata',t.metadata)) FROM crm_contacts t WHERE t.account_id=e.account_id AND t.archived_at IS NULL) contacts,
 (SELECT json_agg(json_build_object('account',t.account,'branch',b.branch)) FROM rev_scope t JOIN rev_campuses b ON b.account=t.account WHERE t.deal=e.id) campuses,
 (SELECT json_agg(json_build_object('id',v.id,'version',v.version_no,'status',v.status,'valid',v.validity_date,'draft',r.draft,'amount',v.amount,'delivery',r.delivery,'currency',v.currency,'delivery_state',v.delivery_state) ORDER BY v.created_at DESC) FROM crm_proposals p JOIN crm_proposal_versions v ON p.id=v.proposal_id LEFT JOIN rev_offers r ON r.version=v.id WHERE p.enquiry_id=e.id) offers,
 (SELECT json_agg(to_jsonb(t)||jsonb_build_object('code',b.code) ORDER BY t.at) FROM rev_touches t LEFT JOIN rev_campaigns b ON b.id=t.campaign WHERE t.deal=e.id) touches
 FROM enquiries e LEFT JOIN crm_accounts a ON a.id=e.account_id LEFT JOIN rev_campuses c ON c.account=a.id LEFT JOIN rev_groups g ON g.id=c.buyer LEFT JOIN crm_school_profiles p ON p.account_id=a.id LEFT JOIN rev_users o ON o.id=e.assigned_to LEFT JOIN founders f ON f.id=e.assigned_to
 WHERE crm_school_sales_class(e)='SCHOOL' AND ($1::uuid IS NULL OR e.id=$1)
 AND (NOT $2::boolean OR e.assigned_to=$3 OR ($4::boolean AND o.manager=$3)) ORDER BY e.updated_at DESC`,
    id || null,
    scoped,
    u.id,
    u.role === 'manager'
  );
  for (const d of rows) {
    for (const k of [
      'tasks',
      'activities',
      'history',
      'demos',
      'ledger',
      'contacts',
      'campuses',
      'offers',
      'touches',
    ])
      d[k] ??= [];
    d.info ??= {};
    d.origin = d.touches.find((t) => t.initial)?.campaign || null;
    d.qualified = d.history.some((h) => h.to_code === 'QUALIFIED') || d.pipeline_stage_code === 'QUALIFIED';
    d.booked = d.demos.some((t) => t.booked);
    d.completed = d.demos.some((t) => t.status === 'COMPLETED');
    d.sent = d.offers.some((o) => o.delivery_state === 'RECORDED_SENT');
    d.next = d.tasks.find((t) => t.id === d.next_action_task_id);
    d.stage =
      d.outcome === 'WON'
        ? 7
        : ['LOST', 'DISQUALIFIED'].includes(d.outcome)
        ? 8
        : {
            NEW: 0,
            CONTACTED: 1,
            QUALIFIED: 2,
            DEMO: d.completed ? 4 : 3,
            PROPOSAL: d.sent ? 5 : 4,
            NEGOTIATION: 6,
          }[d.pipeline_stage_code] ?? 0;
  }
  return rows;
}
async function deal(q, u, id, version) {
  check(id, 'Select a school');
  await q('SELECT id FROM enquiries WHERE id=$1 FOR UPDATE', id);
  const [d] = await schools(q, u, id);
  allow(d);
  if (version !== undefined) check(d.row_version === version, 'Record changed. Refresh and try again.', 409);
  return d;
}
async function snapshot(q, u, range = {}, kind) {
  const [workspace] = await q('SELECT * FROM rev_workspace');
  const deals = await schools(q, u);
  const users = await q(
    "SELECT u.id,handle,role,manager FROM rev_users u JOIN founders f ON f.id=u.id WHERE enabled AND is_active AND role IN ('manager','admin','sales')"
  );
  const facts = await q(
    'SELECT DISTINCT ON(topic) *,verified::text verified_on FROM rev_facts ORDER BY topic,at DESC,id DESC'
  );
  const costs = ['sales', 'manager'].includes(u.role)
    ? []
    : await q('SELECT *,day::text AS day FROM rev_costs ORDER BY synced DESC');
  const campaigns = await q(
    'SELECT c.*,u.handle AS "ownerName" FROM rev_campaigns c JOIN rev_users u ON c.owner=u.id ORDER BY updated DESC'
  );
  const period = { from: range.from, to: range.to };
  for (const c of campaigns) {
    c.report = report(deals, costs, { ...period, campaign: c.id });
    c.pacing = pacing(c, costs);
  }
  const drafts = (await q('SELECT * FROM rev_drafts ORDER BY at DESC')).filter(
    (t) => !t.deal || deals.some((d) => d.id === t.deal)
  );
  const agents = await q("SELECT id,handle FROM rev_users WHERE role='agent' AND enabled");
  const state = {
    agents,
    workspace,
    user: u,
    users,
    deals,
    costs,
    facts,
    campaigns,
    drafts,
    report: report(deals, costs, period),
  };
  state.brief = brief(state, kind);
  const admin = u.role === 'admin';
  state.jobs = await q(
    'SELECT * FROM rev_jobs WHERE $1::boolean OR actor=$2 ORDER BY updated DESC LIMIT 100',
    admin,
    u.id
  );
  if (['sales', 'manager'].includes(u.role)) {
    const visibleIds = new Set(deals.map((d) => d.id));
    state.jobs = state.jobs.filter((j) => !j.payload.deal || visibleIds.has(j.payload.deal));
    for (const job of state.jobs)
      if (job.receipt?.report && job.receipt.report.ids.enquiries.some((id) => !visibleIds.has(id)))
        job.receipt = { message: 'Historical scope changed. Generate a fresh report.' };
  }
  state.events = await q(
    'SELECT * FROM rev_events WHERE $1::boolean OR actor=$2 ORDER BY id DESC LIMIT 100',
    admin,
    u.id
  );
  state.policies = await q(
    'SELECT * FROM rev_policies WHERE $1::boolean OR actor=$2 ORDER BY expires DESC',
    admin,
    u.id
  );
  state.imports = await q(
    'SELECT * FROM rev_imports WHERE $1::boolean OR actor=$2 ORDER BY at DESC LIMIT 30',
    admin,
    u.id
  );
  state.schedules = await q('SELECT * FROM rev_schedules ORDER BY ist');
  state.operations = admin
    ? (
        await q(
          "SELECT count(*)::int AS pending FROM rev_jobs WHERE state IN ('outcome-unknown','executing')"
        )
      )[0]
    : null;
  if (admin) state.versions = await q('SELECT * FROM rev_facts ORDER BY at DESC');
  return state;
}
module.exports = { user, schools, deal, snapshot };
