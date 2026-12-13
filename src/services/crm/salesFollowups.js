const { check, denied, missing, visible } = require('./salesAccess');
const { insertTask, saveLead } = require('./salesCrm');
const { writeAudit } = require('./contactService');

// Unlinked historical callbacks and visits without a prospect contact remain actionable.
// Once linked they disappear here and follow the same completion rules as every CRM task.
function eligible(db, access) {
  const users = access.team.map((t) => t.id);
  if (access.own) users.push(access.own);
  users.push(access.actor.id);
  return db`f.crm_task_id IS NULL AND f.status IN ('OPEN','BREACHED') AND a.vertical='SCHOOL'
    AND a.archived_at IS NULL AND (${access.platform} OR (f.executive_id=ANY(${users}::uuid[]) AND
    (a.owner_founder_id=ANY(${access.owners || []}::uuid[]) OR (a.owner_founder_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM crm_territory_schools WHERE account_id=a.id)))))`;
}
async function callbacks(db, access, offset) {
  return db`SELECT f.id,f.action,f.due_at,f.updated_at::text AS revision,a.name,count(*) OVER()::int AS total,
    (SELECT CASE WHEN count(*)=1 THEN min(e.id::text) END FROM enquiries e
      WHERE ${visible(db, access)} AND e.outcome='OPEN' AND e.account_id=f.account_id
      AND e.assigned_to=a.owner_founder_id AND (f.lead_id IS NULL OR e.id=f.lead_id)
      AND NOT EXISTS(SELECT 1 FROM crm_tasks t WHERE t.enquiry_id=e.id AND t.title=f.action
        AND t.due_at=f.due_at AND t.status IN ('OPEN','IN_PROGRESS'))) AS candidate
    FROM sales_followups f JOIN crm_accounts a ON a.id=f.account_id
    WHERE ${eligible(db, access)} ORDER BY f.due_at, f.id LIMIT 25 OFFSET ${Math.max(
    0,
    Number.parseInt(offset, 10) || 0
  )}`;
}
async function editCallback(db, access, id, b) {
  if (!access.canWrite) throw denied();
  return db.begin(async (tx) => {
    const [f] = await tx`SELECT f.*,a.owner_founder_id,f.updated_at::text AS revision FROM sales_followups f
      JOIN crm_accounts a ON a.id=f.account_id WHERE f.id=${id} AND ${eligible(tx, access)} FOR UPDATE OF a,f`;
    if (!f) throw missing();
    check(b.revision === f.revision, 'This follow-up changed. Refresh and retry.', 'VERSION_CONFLICT', 409);
    if (b.action === 'LINK') {
      const leads = await tx`SELECT e.* FROM enquiries e WHERE ${visible(tx, access)} AND e.outcome='OPEN'
        AND e.account_id=${f.account_id} AND e.assigned_to=${f.owner_founder_id}
        AND (${f.lead_id}::uuid IS NULL OR e.id=${f.lead_id}) FOR UPDATE`;
      check(leads.length === 1 && leads[0].id === b.candidate, 'Review ownership and open deals before linking.');
      const lead = leads[0];
      const [dupe] =
        await tx`SELECT id FROM crm_tasks WHERE enquiry_id=${lead.id} AND title=${f.action} AND due_at=${f.due_at} AND status IN ('OPEN','IN_PROGRESS')`;
      check(!dupe, 'This scheduled action already exists. Review the deal first.');
      const task = await insertTask(tx, access.actor, lead, {
        title: f.action,
        due_at: f.due_at,
        assignee_founder_id: lead.assigned_to,
      });
      await tx`UPDATE sales_followups SET lead_id=${lead.id},crm_task_id=${task.id},updated_at=now() WHERE id=${id}`;
      await saveLead(tx, lead, { next_action_task_id: lead.next_action_task_id || task.id });
    } else {
      const change = b.action === 'RESCHEDULE';
      check(change || ['DONE', 'CANCELLED'].includes(b.action), 'Select a follow-up action');
      if (change) check(new Date(b.due_at) > new Date(), 'Choose a future date and time');
      await tx`UPDATE sales_followups SET status=${change ? 'OPEN' : b.action},
        due_at=${change ? b.due_at : f.due_at},updated_at=now() WHERE id=${id}`;
    }
    await writeAudit(tx, access.actor, 'sales_followup', b.action, id, { prior_due: f.due_at });
    return { status: 'SAVED' };
  });
}
module.exports = { callbacks, editCallback };
