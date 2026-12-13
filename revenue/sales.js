// @ts-check
const { check, allow, manager, admin, date, day, instant, str, json, digest } = require('./common');
const { deal, user } = require('./read');
const { touch } = require('./imports');
const { verifyEvidence } = require('./studio');
const { contacts, cash, task } = require('./records');
async function sales(q, u, b) {
  const d = await deal(q, u, b.id, b.version);
  check(b.version === d.row_version, 'Reload the school before editing', 409);
  let stage = d.pipeline_stage_code,
    outcome = d.outcome,
    next = d.next_action_task_id,
    owner = d.assigned_to,
    info = d.info,
    summary,
    reason = null;
  const at = (i) => check(d.stage === i && outcome === 'OPEN', 'Invalid transition for this stage');
  const note = () => str(b.evidence, 'Evidence or outcome', 1500);
  const close = async (status) => {
    manager(u);
    outcome = status;
    next = null;
    await q(
      "UPDATE crm_tasks SET status='CANCELLED' WHERE enquiry_id=$1 AND status IN ('OPEN','IN_PROGRESS') AND task_type='FOLLOW_UP'",
      d.id
    );
    await q("UPDATE crm_demos SET status='CANCELLED' WHERE enquiry_id=$1 AND status='SCHEDULED'", d.id);
    await q(
      'INSERT INTO crm_closures(enquiry_id,outcome,notes,closed_at,actor_id,value_amount,currency,proposal_version_id,reason_code) VALUES($1,$2,$3,now(),$4,$5,$6,$7,$8)',
      d.id,
      status,
      note(),
      u.id,
      status === 'WON' ? d.value_amount : null,
      d.currency,
      status === 'WON' ? d.offers[0].id : null,
      status === 'LOST' ? 'OTHER' : null
    );
  };
  switch (b.op) {
    case 'assign': {
      manager(u);
      const target = await user(q, b.owner);
      allow(
        ['sales', 'admin', 'manager'].includes(target.role) &&
          (u.role === 'admin' ||
            (await q('SELECT 1 FROM rev_users WHERE id=$1 AND (manager=$2 OR id=$2)', target.id, u.id))
              .length)
      );
      owner = target.id;
      await q(
        'INSERT INTO crm_owner_history(enquiry_id,from_founder_id,to_founder_id,actor_id) VALUES($1,$2,$3,$4)',
        d.id,
        d.assigned_to,
        owner,
        u.id
      );
      await q(
        'UPDATE crm_accounts SET owner_founder_id=$1,row_version=row_version+1 WHERE id=$2',
        owner,
        d.account_id
      );
      await q(
        "UPDATE crm_tasks SET owner_founder_id=$1 WHERE enquiry_id=$2 AND status IN ('OPEN','IN_PROGRESS')",
        owner,
        d.id
      );
      await q(
        "UPDATE crm_demos SET host_founder_id=$1 WHERE enquiry_id=$2 AND status='SCHEDULED'",
        owner,
        d.id
      );
      summary = 'Assigned to ' + target.handle;
      break;
    }
    case 'campus': {
      manager(u);
      check(d.stage < 5 && !d.offers.length, 'Set coverage before pricing');
      const other = await deal(q, u, b.other);
      check(
        other.buyer === d.buyer && other.account_id !== d.account_id,
        'Choose another branch of this buyer'
      );
      await q('INSERT INTO rev_scope VALUES($1,$2)', d.id, other.account_id);
      summary = 'Coverage added · ' + other.branch;
      break;
    }
    case 'touch': {
      if (b.campaign)
        check((await q('SELECT id FROM rev_campaigns WHERE id=$1', b.campaign)).length, 'Unknown campaign');
      await touch(q, d.id, b, b.campaign, false);
      summary = 'Touchpoint · ' + b.source;
      break;
    }
    case 'contact':
    case 'correct':
    case 'erase':
    case 'optout':
    case 'consent':
      summary = await contacts(q, u, d, b);
      break;
    case 'activity':
      summary = note();
      if (b.objection) info.objection = str(b.objection);
      if (b.decision) info.decision = date(b.decision);
      break;
    case 'nurture':
      check(outcome === 'OPEN', 'Closed opportunity');
      info.nurture = date(b.reactivate);
      check(info.nurture > day(), 'Choose a future date');
      b.next = 'Revisit · ' + note();
      b.due = info.nurture + 'T10:00:00+05:30';
      summary = 'Nurture until ' + info.nurture;
      break;
    case 'resume':
      check(info.nurture, 'Already active');
      delete info.nurture;
      summary = 'Resumed · ' + note();
      break;
    case 'contacted':
      at(0);
      stage = 'CONTACTED';
      summary = 'Contacted · ' + note();
      break;
    case 'qualify':
      at(1);
      check(b.real === true, 'Verify the school first');
      info = {
        ...info,
        verified: note(),
        need: str(b.need, 'Need'),
        fit: str(b.fit, 'Product fit'),
        route: str(b.route, 'Buying route'),
      };
      stage = 'QUALIFIED';
      summary = 'Qualified · ' + info.need;
      await q("UPDATE crm_accounts SET lifecycle_stage='QUALIFIED' WHERE id=$1", d.account_id);
      break;
    case 'book': {
      at(2);
      const start = instant(b.start);
      await q(
        "INSERT INTO crm_demos(enquiry_id,account_id,starts_at,ends_at,host_founder_id,agenda,created_by) VALUES($1,$2,$3,$3::timestamptz+interval '30 minutes',$4,$5,$6)",
        d.id,
        d.account_id,
        start,
        owner,
        str(b.agenda),
        u.id
      );
      stage = 'DEMO';
      summary = 'Demo booked · ' + start;
      break;
    }
    case 'complete': {
      at(3);
      const demo = d.demos.find((x) => x.status === 'SCHEDULED');
      check(demo && new Date(demo.starts_at) <= new Date(), 'Check meeting start time');
      await q(
        "UPDATE crm_demos SET status='COMPLETED',result=$2,row_version=row_version+1 WHERE id=$1",
        demo.id,
        note()
      );
      summary = 'Demo completed · ' + note();
      break;
    }
    case 'deliver':
    case 'win': {
      const win = b.op === 'win';
      if (win) {
        admin(u);
        check([5, 6].includes(d.stage), 'Record delivery first');
      } else at(4);
      const v = d.offers[0];
      check(
        v && v.id === b.offer && v.valid >= day() && v.status === (win ? 'SENT' : 'DRAFT'),
        'Select the current, valid proposal version'
      );
      const [offer] = await q(
        'SELECT t.*,r.digest FROM rev_drafts t JOIN rev_offers r ON r.draft=t.id WHERE r.version=$1',
        v.id
      );
      check(
        offer?.status === 'approved' &&
          offer.digest === digest([offer.body, offer.evidence, v.version, Number(v.amount), v.valid]),
        'Independent approval required for these exact terms'
      );
      await verifyEvidence(q, offer.evidence);
      if (!win) {
        await q(
          "UPDATE crm_proposal_versions SET status='SENT',delivery_state='RECORDED_SENT',sent_recorded_at=now() WHERE id=$1",
          v.id
        );
        await q('UPDATE rev_offers SET delivery=$2 WHERE version=$1', v.id, note());
        stage = 'PROPOSAL';
        summary = 'Delivery recorded · v' + v.version + ' · ' + note();
      } else {
        check(b.signed === true, 'Signed acceptance required');
        d.value_amount = v.amount;
        await q("UPDATE crm_proposal_versions SET status='ACCEPTED' WHERE id=$1", v.id);
        await q('UPDATE rev_offers SET acceptance=$2 WHERE version=$1', v.id, note());
        await close('WON');
        summary = await cash(q, u, d, 'contract', { ...b, amount: v.amount });
        await q(
          "UPDATE crm_accounts SET account_type='CUSTOMER',lifecycle_stage='ONBOARDING' WHERE id=$1",
          d.account_id
        );
      }
      break;
    }
    case 'negotiate':
      at(5);
      stage = 'NEGOTIATION';
      summary = 'Negotiation · ' + note();
      break;
    case 'lose':
      check(outcome === 'OPEN', 'Already closed');
      reason = note();
      if (b.reactivate) info.reactivate = date(b.reactivate);
      await close('LOST');
      summary = 'Lost · ' + reason;
      break;
    case 'invoice':
    case 'payment':
    case 'renewal':
      check(d.outcome === 'WON', 'Acceptance required');
      summary = await cash(q, u, d, b.op, b);
      break;
    case 'implementation':
      check(d.outcome === 'WON', 'Acceptance required');
      info.implementation = note();
      summary = 'Implementation · ' + note();
      break;
    case 'finish': {
      const t = d.tasks.find((t) => t.id === b.task && t.status === 'OPEN');
      check(t, 'Choose an open task');
      if (t.id === next) check(b.next, 'Set a replacement action');
      await q("UPDATE crm_tasks SET status='COMPLETED',completed_at=now() WHERE id=$1", t.id);
      summary = 'Completed · ' + t.title + ' · ' + note();
      break;
    }
    default:
      check(false, 'Unknown sales operation');
  }
  if (['contacted', 'qualify', 'book', 'complete', 'deliver', 'negotiate', 'resume'].includes(b.op))
    check(b.next && !info.nurture, 'Resume active work and enter the next step');
  if (b.next && outcome === 'OPEN') {
    check(Date.parse(instant(b.due)) > Date.now(), 'Next action must be in the future');
    if (next) await q("UPDATE crm_tasks SET status='COMPLETED',completed_at=now() WHERE id=$1", next);
    next = await task(q, u, { ...d, assigned_to: owner }, b.next, b.due);
  }
  check(outcome !== 'OPEN' || (next && owner), 'Set owner and next step');
  if (stage !== d.pipeline_stage_code)
    await q(
      "INSERT INTO crm_stage_history(enquiry_id,from_code,to_code,actor_id,time_quality,recorded_at) VALUES($1,$2,$3,$4,'OBSERVED',now())",
      d.id,
      d.pipeline_stage_code,
      stage,
      u.id
    );
  await q(
    `UPDATE enquiries SET assigned_to=$2,metadata=jsonb_set(metadata,'{revenue}',$3),pipeline_stage_code=$4,outcome=$5,
 stage_entered_at=CASE WHEN pipeline_stage_code<>$4 THEN now() ELSE stage_entered_at END,
 closed_at=CASE WHEN $5='OPEN' THEN null ELSE coalesce(closed_at,now()) END,closed_reason=coalesce($6,closed_reason),
 next_action_task_id=$7,next_follow_up_at=(SELECT due_at FROM crm_tasks WHERE id=$7),last_activity_at=now(),updated_at=now(),row_version=row_version+1,
 status=CASE WHEN $5='WON' THEN 'CLOSED' WHEN $5='LOST' THEN 'REJECTED' ELSE $4 END WHERE id=$1`,
    d.id,
    owner,
    json(info),
    stage,
    outcome,
    reason,
    next
  );
  await q(
    "INSERT INTO crm_activities(enquiry_id,account_id,actor_id,activity_type,summary,details) VALUES($1,$2,$3,'NOTE',$4,$5)",
    d.id,
    d.account_id,
    u.id,
    summary,
    json(
      b.contact
        ? {
            operation: b.op,
            contact: b.contact,
            priorRole: d.contacts.find((c) => c.id === b.contact)?.role,
            role: b.op === 'correct' ? b.role : undefined,
          }
        : { operation: b.op }
    )
  );
  return { id: d.id, summary };
}
module.exports = { sales };
