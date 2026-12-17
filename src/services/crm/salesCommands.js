const { getScopedLead, check, denied, missing } = require('./salesAccess');
const { requireVersion, parseMoney } = require('./helpers');
const { quoteCommand, dateOnly } = require('./salesQuotes');
const sales = require('./salesCrm');
const pilots = require('./pilots');
const reviews = require('./salesReviews');
const { advance, confirmStep, milestones } = require('./salesProgress');
const contacts = require('./contactService');
const prospects = require('./prospects');
const { normalizeSchool } = require('./normalization');
const config = require('../../config/env');

function nextAction(body, owner) {
  check(owner, 'Assign an active owner first');
  check(new Date(body.due_at) > new Date(), 'Choose a future date and time');
  return { title: String(body.title || 'Follow up').trim(), assignee_founder_id: owner, due_at: body.due_at };
}

async function capture(db, directory, access, body) {
  if (!access.canWrite || access.territory) throw denied();
  const owner = access.platform
    ? access.team.find((t) => t.owner_id === body.owner_id && t.role !== 'TERRITORY_SUPER_ADMIN')?.owner_id
    : access.own;
  const task = nextAction(body, owner);
  const scope = { actor: access.actor, founderId: owner, kind: 'owner', canWrite: true };
  const school = normalizeSchool({
    school_name: body.name,
    phone: body.phone,
    email: body.email,
    country: 'IN',
    city: body.city,
  });
  school.contacts = [];
  check(
    school.valid && (school.phones.length || school.emails.length),
    'Provide a school name and valid phone or email'
  );
  const coverage = await prospects.currentCoverage(db, directory);
  return db.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${school.school_name_normalized})::bigint)`;
    const match = await prospects.classifySchool(tx, scope, school, { coverage });
    check(
      match.permitted_actions.includes('IMPORT_NEW') && match.classification !== 'POSSIBLE_DUPLICATE',
      'Review this school in the prospect directory first. A duplicate or incomplete directory check needs attention.',
      'DUPLICATE_REVIEW',
      409
    );
    const account = await prospects.insertSchoolAccount(tx, scope, school, { source: 'sales' });
    const { enquiry } = await prospects.maybeEnquiry(tx, account, school, owner);
    const [lead] = await tx`SELECT * FROM enquiries WHERE id=${enquiry.id}`;
    const saved = await sales.insertTask(tx, access.actor, lead, task);
    await sales.saveLead(tx, lead, { next_action_task_id: saved.id });
    return { id: lead.id };
  });
}

async function updateProfile(tx, lead, b) {
  const discovery = {};
  for (const field of [
    'approver',
    'operator',
    'erp',
    'budget',
    'needs',
    'competitor',
    'training',
    'blockers',
    'segment',
    'migration',
  ]) {
    discovery[field] = String(b[field] || '')
      .trim()
      .slice(0, 800);
  }
  check(
    ['PIPELINE', 'BEST_CASE', 'COMMIT'].includes(b.confidence) && ['HIGH', 'MEDIUM', 'LOW'].includes(b.priority),
    'Choose a priority and forecast category'
  );
  const amount = parseMoney(b.value);
  check(
    b.confidence === 'PIPELINE' || (amount && b.expected_close),
    'Forecasting requires a value and expected decision date'
  );
  await tx`INSERT INTO crm_deal_profiles(enquiry_id,discovery,confidence,priority,expected_close,renewal_date)
    VALUES (${lead.id},${tx.json(discovery)},${b.confidence},${b.priority},${dateOnly(
    b.expected_close
  )},${dateOnly(b.renewal_date)})
    ON CONFLICT(enquiry_id) DO UPDATE SET discovery=excluded.discovery,confidence=excluded.confidence,priority=excluded.priority,
    expected_close=excluded.expected_close,renewal_date=excluded.renewal_date`;
  await sales.saveLead(tx, lead, lead.outcome === 'OPEN' ? { value_amount: amount, deal_value: amount } : {});
}

async function runCommand(db, directory, access, id, b, services) {
  if (!access.canWrite) throw denied();
  const completed = await db.begin(async (tx) => {
    const { lead, scope } = await getScopedLead(tx, access, id, true);
    const version = requireVersion(b.expected_version);
    check(
      version === lead.row_version,
      'This deal changed. Refresh and check your edits.',
      'VERSION_CONFLICT',
      409
    );
    const commandDb = { begin: (fn) => fn(tx) };
    const [pending] = await tx`SELECT id FROM crm_sales_reviews WHERE enquiry_id=${id}
      AND status IN ('SUBMITTED','PROVISIONING','FAILED','ONBOARDED')`;
    if (['review', 'retry'].includes(b.action)) {
      const operation = await reviews.decide(tx, access, scope, lead, b, services.inspect);
      return { operation, scope };
    }
    if (b.action === 'reopen') {
      if (!access.canReview) throw denied();
      check(
        !pending && ['LOST', 'DISQUALIFIED'].includes(lead.outcome),
        'Only lost or disqualified deals can be reopened'
      );
      await sales.reopenLead(commandDb, scope, id, {
        expected_version: version,
        reason: b.note,
        next_action: nextAction(b, lead.assigned_to),
      });
      return;
    }
    if (b.action === 'profile' && lead.outcome === 'WON') {
      await updateProfile(tx, lead, b);
      return;
    }
    check(lead.outcome === 'OPEN', 'This deal is closed', 'LEAD_CLOSED', 409);
    check(
      !pending || ['activity', 'coach', 'task', 'complete', 'reschedule_task'].includes(b.action),
      'Awaiting review. Request changes to edit this deal.',
      'IN_REVIEW',
      409
    );
    const owner = lead.assigned_to;
    if (b.action === 'assign') {
      if (!access.platform) throw denied();
      const rep = access.team.find((t) => t.owner_id === b.owner_id && t.role !== 'TERRITORY_SUPER_ADMIN');
      check(rep, 'Choose an active sales employee');
      if (lead.account_id) {
        const [r] =
          await tx`SELECT id FROM crm_accounts WHERE id=${lead.account_id} AND (owner_founder_id IS NULL OR owner_founder_id=${owner})
          AND NOT EXISTS(SELECT 1 FROM crm_territory_schools WHERE account_id=${lead.account_id})
          AND NOT EXISTS(SELECT 1 FROM enquiries WHERE account_id=${lead.account_id} AND outcome='OPEN' AND id<>${id}) FOR UPDATE`;
        check(r, 'Transfer territory schools in My Territory. Resolve shared ownership before reassigning.');
        await tx`UPDATE crm_accounts SET owner_founder_id=${rep.owner_id},row_version=row_version+1 WHERE id=${lead.account_id}`;
      }
      await sales.assignOwner(commandDb, scope, id, {
        expected_version: version,
        owner_founder_id: rep.owner_id,
        next_action: lead.next_action_task_id ? undefined : nextAction(b, rep.owner_id),
      });
      await tx`UPDATE crm_tasks SET owner_founder_id=${rep.owner_id} WHERE enquiry_id=${id} AND status IN ('OPEN','IN_PROGRESS')`;
      await tx`UPDATE crm_demos SET host_founder_id=${rep.owner_id} WHERE enquiry_id=${id} AND status='SCHEDULED'`;
      return;
    }
    check(owner, 'Assign an owner and next action first');
    const common = { expected_version: version };
    switch (b.action) {
      case 'activity':
      case 'coach': {
        const coach = b.action === 'coach';
        if (coach && !access.manager && !access.canReview) throw denied();
        const type = coach ? 'NOTE' : b.type;
        check(
          ['CALL', 'CUSTOMER_MESSAGE', 'EMAIL', 'MEETING', 'NOTE'].includes(type),
          'Use the demo workflow for demonstrations'
        );
        check(b.note?.trim().length >= 2, 'Enter an interaction summary');
        await sales.logActivity(commandDb, scope, id, {
          ...common,
          activity_type: type,
          summary: coach ? 'Coaching · ' + String(b.note || '').trim() : b.note,
          contact_outcome: coach ? 'NOT_APPLICABLE' : b.result,
          direction: type === 'NOTE' ? 'INTERNAL' : b.result === 'RECEIVED' ? 'INBOUND' : 'OUTBOUND',
          follow_up: !b.next_step && b.due_at ? nextAction(b, owner) : undefined,
        });
        break;
      }
      case 'contact':
        check(lead.account_id, 'Link a school prospect before adding contacts');
        await contacts.createContact(
          commandDb,
          scope,
          lead.account_id,
          {
            full_name: b.name,
            role_title: b.role,
            is_decision_maker: b.decision_maker === true,
            phone: b.phone,
            email: b.email,
            preferred_channel: b.channel,
            country_code: 'IN',
          },
          { type: 'sales' }
        );
        await sales.saveLead(tx, lead, {});
        break;
      case 'profile':
        await updateProfile(tx, lead, b);
        break;
      case 'task':
        await sales.createTask(commandDb, scope, id, { ...common, ...nextAction(b, owner) });
        break;
      case 'complete': {
        const park = Boolean(b.park);
        if (park)
          check(
            b.task_id === lead.next_action_task_id && b.note?.trim().length >= 3,
            'Explain why you are parking this deal'
          );
        await sales.completeTask(commandDb, scope, id, b.task_id, {
          ...common,
          task_expected_version: requireVersion(b.task_version),
          cancel: !!b.cancel,
          replacement: !park && b.due_at ? nextAction(b, owner) : undefined,
          exception: park ? { reason: b.note, expires_at: b.due_at } : undefined,
        });
        break;
      }
      case 'reschedule_task': {
        const task = nextAction(b, owner);
        const [row] = await tx`UPDATE crm_tasks SET due_at=${task.due_at},title=${task.title},updated_at=now()
          WHERE id=${b.task_id} AND enquiry_id=${id} AND status IN ('OPEN','IN_PROGRESS')
          AND row_version=${requireVersion(b.task_version)} RETURNING id`;
        check(row, 'Task changed. Refresh and retry.', 'VERSION_CONFLICT', 409);
        await sales.saveLead(tx, lead, {});
        break;
      }
      case 'stage':
        check(lead.next_action_task_id, 'Schedule a next action before advancing');
        if (lead.pipeline_stage_code === 'NEW' && b.stage === 'CONTACTED')
          check((await milestones(tx, lead)).contacted, 'Record a confirmed conversation first');
        if (lead.pipeline_stage_code === 'DEMO' && b.stage === 'PROPOSAL')
          check((await milestones(tx, lead)).sent, 'Record delivery of an approved quote first');
        await sales.moveStage(commandDb, scope, id, { ...common, stage: b.stage, reason: b.note });
        break;
      case 'demo':
      case 'reschedule_demo':
      case 'finish_demo': {
        if (
          b.action !== 'demo' &&
          !(await tx`SELECT id FROM crm_demos WHERE id=${b.demo_id} AND enquiry_id=${id}`).length
        )
          throw missing();
        if (b.action === 'finish_demo') {
          check(b.note?.trim().length >= 2, 'Record the result or objection');
          await sales.finishDemo(commandDb, scope, b.demo_id, { ...common, status: b.status, result: b.note });
        } else {
          check(new Date(b.due_at) > new Date(), 'Choose a future demo time');
          const demo = {
            ...common,
            starts_at: b.due_at,
            ends_at: new Date(Date.parse(b.due_at) + 45 * 60000).toISOString(),
            timezone: 'Asia/Kolkata',
            host_founder_id: owner,
            location: b.location,
            agenda: b.note,
            reason: b.note,
          };
          if (b.action === 'demo') await sales.scheduleDemo(commandDb, scope, id, demo);
          else await sales.rescheduleDemo(commandDb, scope, b.demo_id, demo);
        }
        break;
      }
      case 'quote':
      case 'review_quote':
      case 'quote_status':
        await quoteCommand(tx, access, scope, lead, b);
        break;
      case 'pilot': {
        check(config.crmFeatures.pilotWrite, 'Pilot commands are disabled', 'FEATURE_DISABLED', 404);
        const data = {
          ...common,
          planned_start_at: b.start,
          planned_end_at: b.end,
          objective: b.objective,
          success_criteria: b.criteria,
          pilot_expected_version: b.pilot_version,
          idempotency_key: b.key,
          result: b.note,
          decision_notes: b.note,
          action: b.transition,
        };
        if (b.transition === 'PLAN') {
          check(
            ['PROPOSAL', 'NEGOTIATION', 'PILOT'].includes(lead.pipeline_stage_code),
            'Move the deal to Proposal or Negotiation first'
          );
          check(b.criteria && b.start && b.end, 'Enter pilot dates, responsible staff and success criteria');
          check(
            !(await tx`SELECT 1 FROM crm_pilots WHERE enquiry_id=${id} AND status IN ('PLANNED','ACTIVE')`).length,
            'A pilot already exists'
          );
          await pilots.createPilot(commandDb, scope, id, data);
        } else {
          if (!(await tx`SELECT id FROM crm_pilots WHERE id=${b.pilot_id} AND enquiry_id=${id}`).length)
            throw missing();
          if (b.transition === 'EXTEND') await pilots.patchPilot(commandDb, scope, b.pilot_id, data);
          else await pilots.transitionPilot(commandDb, scope, b.pilot_id, data);
        }
        await tx`UPDATE enquiries SET row_version=row_version+1 WHERE id=${id} AND row_version=${version}`;
        break;
      }
      case 'submit':
        await reviews.submit(tx, access, lead, b, services.inspect);
        break;
      default:
        check(false, 'Unknown sales action');
    }
    const interaction = b.action === 'activity' && b.type !== 'NOTE';
    const demo = ['demo', 'reschedule_demo', 'finish_demo'].includes(b.action);
    const delivered = b.action === 'quote_status' && b.status === 'SENT';
    if (interaction || demo || delivered)
      await confirmStep(tx, scope, id, b.next_step);
    if (interaction || demo || delivered || (b.action === 'stage' &&
        ((lead.pipeline_stage_code === 'CONTACTED' && b.stage === 'QUALIFIED') ||
        (lead.pipeline_stage_code === 'QUALIFIED' && b.stage === 'DEMO'))))
      await advance(tx, scope, id);
    await contacts.writeAudit(tx, access.actor, 'enquiry', b.action.toUpperCase(), id, { version });
  });
  if (completed?.operation)
    return reviews.provision(db, directory, completed.scope, completed.operation, services.provisioner);
  return { status: 'SAVED' };
}

module.exports = { runCommand, capture };
