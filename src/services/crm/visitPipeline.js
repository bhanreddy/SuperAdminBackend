const { insertTask, saveLead, finishDemo } = require('./salesCrm');
const { maybeEnquiry } = require('./prospects');
const { check } = require('./salesAccess');

// Mirror the ownership and ambiguity checks used when the visit is saved.
// Only advertise a new opportunity for a contactable school with no enquiry.
async function visitOpportunity(tx, accountId, owner, leadId = null) {
  if (!owner || (!accountId && !leadId)) return {};
  const matches = await tx`SELECT e.id,t.id AS task_id,t.title,t.due_at
    FROM enquiries e LEFT JOIN crm_tasks t ON t.id=e.next_action_task_id AND t.status IN ('OPEN','IN_PROGRESS')
    WHERE e.assigned_to=${owner} AND e.outcome='OPEN' AND crm_school_sales_class(e)='SCHOOL'
      AND (${accountId}::uuid IS NULL OR e.account_id=${accountId})
      AND CASE WHEN ${leadId}::uuid IS NULL THEN e.account_id=${accountId} ELSE e.id=${leadId} END LIMIT 2`;
  if (matches.length || leadId) return {
    opportunity: matches.length === 1 ? matches[0] : null, multiple_deals: matches.length > 1,
  };
  const [prospect] = await tx`SELECT 1 FROM crm_accounts a WHERE a.id=${accountId}
    AND a.owner_founder_id=${owner} AND a.account_type='PROSPECT' AND a.vertical='SCHOOL'
    AND NOT EXISTS (SELECT 1 FROM enquiries WHERE account_id=a.id)
    AND (a.phone IS NOT NULL OR a.email IS NOT NULL OR EXISTS (SELECT 1 FROM crm_contacts c
      WHERE c.account_id=a.id AND c.archived_at IS NULL AND NOT c.do_not_contact
      AND (c.phone IS NOT NULL OR c.email IS NOT NULL)))`;
  return { visit_creates_deal: !!prospect };
}

async function linkVisit(tx, actor, visit, at, ownerId, revisitAt, nextStep) {
  const accountId = visit.school_account_id || null;
  const [account] = accountId ? await tx`SELECT * FROM crm_accounts WHERE id=${accountId} FOR UPDATE` : [];
  const owner = ownerId || account?.owner_founder_id;
  const authorized = owner && (!account || owner === account.owner_founder_id);
  const candidates = authorized
    ? await tx`SELECT e.* FROM enquiries e WHERE e.outcome='OPEN'
    AND e.assigned_to=${owner} AND crm_school_sales_class(e)='SCHOOL'
    AND (${accountId}::uuid IS NULL OR e.account_id=${accountId})
    AND CASE WHEN ${visit.lead_id || null}::uuid IS NULL THEN e.account_id=${accountId}
      ELSE e.id=${visit.lead_id || null} END FOR UPDATE`
    : [];
  let lead = candidates.length === 1 ? candidates[0] : null;
  if (
    !lead &&
    authorized &&
    !visit.lead_id &&
    account?.account_type === 'PROSPECT' &&
    account.vertical === 'SCHOOL' &&
    !(await tx`SELECT id FROM enquiries WHERE account_id=${accountId} LIMIT 1`).length
  ) {
    const [contact] = await tx`SELECT phone,email FROM crm_contacts WHERE account_id=${accountId}
      AND NOT do_not_contact AND archived_at IS NULL AND (phone IS NOT NULL OR email IS NOT NULL)
      ORDER BY is_primary DESC,created_at LIMIT 1`;
    const { enquiry } = await maybeEnquiry(
      tx,
      account,
      {
        school_name: account.name,
        contacts: [],
        emails: [{ display: contact?.email || account.email }],
        phones: [{ display: contact?.phone || account.phone }],
      },
      owner
    );
    if (enquiry) [lead] = await tx`SELECT * FROM enquiries WHERE id=${enquiry.id} FOR UPDATE`;
  }
  check(
    (!visit.lead_id && !nextStep) || lead,
    'This opportunity changed owner or closed. Refresh before saving the visit.',
    'VISIT_LEAD_CHANGED',
    409
  );
  const met = visit.visit_form
    ? visit.visit_form.outcome !== 'NO_MEETING'
    : [
        'INTERESTED',
        'DEMO_COMPLETED',
        'PROPOSAL_REQUESTED',
        'PILOT_REQUESTED',
        'NEGOTIATION',
        'NOT_INTERESTED',
      ].includes(visit.visit_outcome);
  const connected = met ? 'CONNECTED' : visit.visit_outcome === 'DM_UNAVAILABLE' ? 'NO_ANSWER' : 'UNKNOWN';
  await tx`INSERT INTO crm_activities(activity_type,account_id,enquiry_id,actor_id,summary,details,occurred_at,contact_outcome,direction)
    VALUES ('VISIT',${accountId},${lead?.id || null},${actor.id},${visit.notes || 'School visit logged'},
      ${tx.json({
        visit_id: visit.id,
        outcome: visit.visit_outcome || 'VISITED',
      })},${at},${connected},'OUTBOUND')`;
  if (!lead) return null;
  await tx`UPDATE sales_visits SET lead_id=${lead.id} WHERE id=${visit.id}`;
  const scope = { actor, founderId: owner, kind: 'owner', canWrite: true };
  const [follow] =
    await tx`SELECT * FROM sales_followups WHERE visit_id=${visit.id} AND crm_task_id IS NULL FOR UPDATE`;
  let next = lead.next_action_task_id;
  if (follow || revisitAt) {
    const task = await insertTask(tx, actor, lead, {
      title: follow?.action || 'Revisit school',
      due_at: follow?.due_at || revisitAt,
      assignee_founder_id: owner,
    });
    next = task.id;
    if (follow)
      await tx`UPDATE sales_followups SET crm_task_id=${task.id},lead_id=${lead.id} WHERE id=${follow.id}`;
  }
  lead = await saveLead(tx, lead, {
    next_action_task_id: next,
    last_activity_at:
      lead.last_activity_at && new Date(lead.last_activity_at) > new Date(at) ? lead.last_activity_at : at,
  });
  const [session] = await tx`SELECT id FROM sales_demo_sessions WHERE visit_id=${visit.id} LIMIT 1`;
  if (session || visit.visit_outcome === 'DEMO_COMPLETED') {
    await tx`UPDATE sales_demo_sessions SET lead_id=${lead.id} WHERE visit_id=${visit.id}`;
    const scheduled = await tx`SELECT id FROM crm_demos WHERE enquiry_id=${lead.id} AND status='SCHEDULED'
      AND (starts_at AT TIME ZONE 'Asia/Kolkata')::date=(${at}::timestamptz AT TIME ZONE 'Asia/Kolkata')::date FOR UPDATE`;
    let demo;
    if (scheduled.length === 1) {
      [demo] = await tx`UPDATE crm_demos SET source_visit_id=${visit.id} WHERE id=${scheduled[0].id} RETURNING id`;
    } else {
      // An unscheduled demonstration has no booking event. Preserve the observed visit interval.
      [demo] =
        await tx`INSERT INTO crm_demos(enquiry_id,account_id,starts_at,ends_at,host_founder_id,created_by,source_visit_id,booked)
        VALUES (${lead.id},${accountId},${visit.checkin_at || at},GREATEST(${at}::timestamptz,
          ${visit.checkin_at || at}::timestamptz + interval '1 second'),${owner},${actor.id},${
          visit.id
        },false) RETURNING id`;
    }
    const finished = await finishDemo({ begin: (fn) => fn(tx) }, scope, demo.id, {
      expected_version: lead.row_version,
      status: 'COMPLETED',
      result: visit.notes || 'Demonstrated during school visit',
      occurred_at: at,
    });
    lead = finished.lead;
  }
  const { advance, confirmStep } = require('./salesProgress');
  if (!follow && !revisitAt && nextStep) await confirmStep(tx, scope, lead.id, nextStep);
  await advance(tx, scope, lead.id);
  return lead.id;
}
module.exports = { linkVisit, visitOpportunity };
