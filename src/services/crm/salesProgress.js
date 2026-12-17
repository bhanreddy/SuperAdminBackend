const { check } = require('./salesAccess');
const { applyStageMove, saveLead, insertTask, completeTask } = require('./salesCrm');
const { writeAudit } = require('./contactService');

// Evaluate authoritative events, including work recorded before qualification.
// Never infer contact from outbound sends or generate an event for a skipped step.
async function milestones(tx, lead) {
  const [state] = await tx`SELECT
    EXISTS (SELECT 1 FROM crm_activities WHERE enquiry_id=${lead.id}
      AND contact_outcome IN ('CONNECTED','RECEIVED')
      AND activity_type IN ('CALL','EMAIL','CUSTOMER_MESSAGE','MEETING','VISIT','DEMO')) AS contacted,
    EXISTS (SELECT 1 FROM crm_demos WHERE enquiry_id=${lead.id} AND status IN ('SCHEDULED','COMPLETED')) AS demo,
    COALESCE((SELECT v.status IN ('SENT','ACCEPTED') AND v.sent_recorded_at IS NOT NULL
      AND COALESCE(q.approval,'STANDARD') IN ('STANDARD','APPROVED')
      FROM crm_proposal_versions v JOIN crm_proposals p ON p.id=v.proposal_id
      LEFT JOIN crm_sales_quotes q ON q.version_id=v.id WHERE p.enquiry_id=${lead.id}
      ORDER BY v.created_at DESC,v.version_no DESC LIMIT 1),false) AS sent`;
  return state;
}

async function advance(tx, scope, id) {
  let [lead] = await tx`SELECT * FROM enquiries e WHERE id=${id} AND outcome='OPEN'
    AND NOT EXISTS(SELECT 1 FROM crm_sales_reviews WHERE enquiry_id=e.id AND status='SUBMITTED') FOR UPDATE`;
  if (!lead || !['NEW', 'QUALIFIED', 'DEMO'].includes(lead.pipeline_stage_code)) return;
  const evidence = await milestones(tx, lead);
  const moves = {
    NEW: evidence.contacted && 'CONTACTED',
    QUALIFIED: evidence.demo && 'DEMO',
    DEMO: evidence.sent && 'PROPOSAL',
  };
  while (moves[lead.pipeline_stage_code]) {
    const target = moves[lead.pipeline_stage_code];
    const [edge] = await tx`SELECT 1 FROM crm_stage_edges WHERE from_code=${lead.pipeline_stage_code}
      AND to_code=${target} AND archived_at IS NULL AND NOT requires_reason`;
    if (!edge) return;
    lead = await applyStageMove(tx, scope, lead, target, { reason: 'Recorded sales milestone' });
  }
}

// The caller owns the lead lock. Keep, re-plan or explicitly pause the
// designated action in the same transaction as the interaction.
async function confirmStep(tx, scope, id, step) {
  const [lead] = await tx`SELECT * FROM enquiries WHERE id=${id} AND outcome='OPEN' FOR UPDATE`;
  if (!lead) return;
  const [task] = await tx`SELECT id,row_version,due_at FROM crm_tasks
    WHERE id=${lead.next_action_task_id} AND enquiry_id=${id} AND status IN ('OPEN','IN_PROGRESS') FOR UPDATE`;
  check(
    !step?.task_id || step.task_id === task?.id,
    'The next action changed. Refresh before saving.',
    'VERSION_CONFLICT',
    409
  );
  if (!step || step.mode === 'keep') {
    check(
      task && new Date(task.due_at) > new Date(),
      'Confirm an upcoming action, schedule the next step or pause this deal.',
      'NEXT_ACTION_REQUIRED'
    );
    return;
  }
  const pause = step.mode === 'pause';
  check(pause || step.mode === 'plan', 'Choose a next step');
  check(new Date(step.due_at) > new Date(), 'Choose a future date and time');
  const reason = String(step.reason || '').trim();
  check(!pause || reason.length >= 3, 'Explain why you are pausing this deal');
  check(
    pause || (typeof step.title === 'string' && step.title.trim().length >= 2),
    'Describe the next action'
  );
  const replacement = { title: step.title, due_at: step.due_at, assignee_founder_id: lead.assigned_to };
  if (task) {
    check(
      step.task_id === task.id,
      'The next action changed. Refresh before replacing it.',
      'VERSION_CONFLICT',
      409
    );
    await completeTask({ begin: (fn) => fn(tx) }, scope, id, task.id, {
      expected_version: lead.row_version,
      task_expected_version: task.row_version,
      cancel: true,
      replacement: pause ? undefined : replacement,
      exception: pause ? { reason, expires_at: step.due_at } : undefined,
    });
  } else if (pause) {
    await tx`INSERT INTO crm_next_action_exceptions(enquiry_id,reason,expires_at,created_by)
      VALUES (${id},${reason},${step.due_at},${scope.actor.id})`;
    await saveLead(tx, lead, { next_action_task_id: null });
  } else {
    const created = await insertTask(tx, scope.actor, lead, replacement);
    await saveLead(tx, lead, { next_action_task_id: created.id });
  }
  await writeAudit(tx, scope.actor, 'enquiry', pause ? 'PAUSE' : 'NEXT_ACTION', id, { due_at: step.due_at });
}

module.exports = { milestones, advance, confirmStep };
