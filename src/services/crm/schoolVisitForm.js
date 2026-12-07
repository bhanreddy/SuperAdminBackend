const { CrmError } = require('./errors');

// These codes are also used by the shared school visit form in the app.
const roles = ['OWNER', 'PRINCIPAL', 'MANAGEMENT', 'ADMIN', 'ACCOUNTS', 'TEACHER', 'IT', 'OTHER', 'UNKNOWN'];
const needs = ['FEES', 'ATTENDANCE', 'PARENT_COMMUNICATION', 'TRANSPORT', 'EXAMS', 'ADMISSIONS', 'REPORTING', 'OTHER'];
const brochureFeatures = ['COPILOT', 'VOICE_ALERTS', 'TELUGU_PARENT_APP', 'FEE_RECOVERY', 'LIVE_BUS', 'EXAM_INTELLIGENCE', 'PAPERFORGE', 'EXISTING_ERP'];
const actions = {
  NONE: null, CALL: 'Call the school', DEMO: 'Book a demo', PROPOSAL: 'Send a proposal',
  PILOT: 'Arrange a pilot', REVISIT: 'Visit the school again',
};
const reasons = {
  UNAVAILABLE: 'Decision-maker unavailable', SCHOOL_CLOSED: 'School closed', NO_ACCESS: 'Could not meet anyone',
  RESCHEDULED: 'School asked to reschedule', PRICE: 'Price', TIMING: 'Timing', CONTRACT: 'Existing contract',
  FEATURE: 'Missing feature', NO_NEED: 'No current need', OTHER: 'Other',
};
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function requireChoice(condition, message) {
  if (!condition) throw new CrmError(422, message, 'VISIT_FORM_VALIDATION');
}

function choice(value, options, label) {
  requireChoice(value == null || options.includes(value), `Choose a valid ${label}`);
  return value ?? null;
}

function choices(value, options, max, label) {
  if (value == null) return [];
  requireChoice(Array.isArray(value) && value.length <= max && value.every((item) => options.includes(item)),
    `Choose up to ${max} options for ${label}`);
  return [...new Set(value)];
}

function selectedDate(value, earliest, latest, label) {
  if (value == null) return null;
  requireChoice(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), `Choose a valid ${label}`);
  const date = new Date(`${value}T00:00:00Z`);
  requireChoice(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value &&
    value >= earliest && value <= latest, `Choose a ${label} from ${earliest} through ${latest}`);
  return value;
}

async function contactFor(sql, schoolId, id) {
  if (id == null) return null;
  requireChoice(typeof id === 'string' && uuid.test(id) && schoolId, 'Choose a contact from this school');
  const [contact] = await sql`
    SELECT id,full_name FROM crm_contacts WHERE id=${id} AND account_id=${schoolId} AND archived_at IS NULL`;
  requireChoice(contact, 'This contact is no longer available. Choose another option.');
  return contact;
}

async function prepareSchoolVisit(sql, input, schoolId, { visitDate, today, latest, principal, hasSchool = Boolean(schoolId) }) {
  requireChoice(input && typeof input === 'object' && !Array.isArray(input), 'Choose the visit details');
  const outcome = choice(input.outcome, ['NO_MEETING', 'MET', 'DEMO', 'DECLINED'], 'visit outcome');
  requireChoice(outcome, 'Choose what happened at the school');
  const met = outcome !== 'NO_MEETING';
  const reason = outcome === 'NO_MEETING'
    ? choice(input.reason, ['UNAVAILABLE', 'SCHOOL_CLOSED', 'NO_ACCESS', 'RESCHEDULED', 'OTHER'], 'meeting reason')
    : met ? choice(input.reason, ['PRICE', 'TIMING', 'CONTRACT', 'FEATURE', 'NO_NEED', 'OTHER'], 'blocker') : null;
  requireChoice(!['NO_MEETING', 'DECLINED'].includes(outcome) || reason, 'Choose a reason for the outcome');

  const metContact = met ? await contactFor(sql, schoolId, input.met_contact_id) : null;
  const metRole = met && !metContact ? choice(input.met_role, roles, 'contact role') : null;
  const approval = met ? choice(input.approval, ['MET_APPROVER', 'NOT_MET', 'UNKNOWN'], 'purchase approval') : null;
  const approver = approval === 'NOT_MET' ? await contactFor(sql, schoolId, input.approver_contact_id) : null;
  const approverRole = approval === 'NOT_MET' && !approver ? choice(input.approver_role, roles, 'approver role') : null;
  const erp = met ? choice(input.erp, ['YES', 'NO', 'UNKNOWN'], 'ERP answer') : null;
  const vendor = erp === 'YES'
    ? choice(input.vendor, ['SCHOOLIMS', 'EDUNEXT', 'ENTRAR', 'FEDENA', 'MYCLASSBOARD', 'TEACHMINT', 'LOCAL', 'OTHER', 'UNKNOWN'], 'ERP vendor')
    : null;
  const improvement = erp === 'YES'
    ? choice(input.improvement, [...needs, 'USABILITY', 'SUPPORT', 'INTEGRATION', 'NO_NEED', 'UNKNOWN'], 'ERP improvement')
    : null;
  const timing = met ? choice(input.timing, ['THIS_MONTH', 'THIS_TERM', 'NEXT_TERM', 'NEXT_ACADEMIC_YEAR', 'UNKNOWN'], 'decision timing') : null;
  const nextAction = choice(input.next_action, Object.keys(actions), 'next action') || 'NONE';
  const dueDate = nextAction === 'NONE' || nextAction === 'REVISIT'
    ? null : selectedDate(input.followup_date, visitDate, latest, 'follow-up date');
  requireChoice(!actions[nextAction] || nextAction === 'REVISIT' || dueDate, 'Choose the follow-up date');
  const nextVisit = selectedDate(input.next_visit_date, today > visitDate ? today : visitDate, latest, 'next visit date');
  requireChoice(!nextVisit || nextVisit > visitDate && hasSchool, 'Choose a later day and a saved school for the next visit');
  requireChoice(nextAction !== 'REVISIT' || nextVisit, 'Choose the next visit date');

  const form = {
    outcome, reason, met_contact_id: metContact?.id ?? null, met_role: metRole,
    approval, approver_contact_id: approver?.id ?? null, approver_role: approverRole,
    erp, vendor, improvement, timing, needs: met ? choices(input.needs, needs, 2, 'school needs') : [],
    brochure_interests: met ? choices(input.brochure_interests, brochureFeatures, brochureFeatures.length, 'brochure features') : [],
    next_action: nextAction, followup_date: dueDate, next_visit_date: nextVisit,
  };
  return {
    form,
    contactName: metContact?.full_name || (metRole === 'PRINCIPAL' ? principal || null : null),
    outcome: ({ NO_MEETING: 'DM_UNAVAILABLE', DEMO: 'DEMO_COMPLETED', DECLINED: 'NOT_INTERESTED' })[outcome] ||
      ({ DEMO: 'INTERESTED', PROPOSAL: 'PROPOSAL_REQUESTED', PILOT: 'PILOT_REQUESTED', REVISIT: 'REVISIT_REQUIRED', CALL: 'FOLLOW_UP_REQUIRED' })[nextAction] ||
      (nextVisit ? 'REVISIT_REQUIRED' : null),
    reason: reasons[reason] || null,
    qualification: {
      ...(approval === 'MET_APPROVER' ? { authority: 'DECISION_MAKER' } : approval === 'NOT_MET' ? { authority: 'INFLUENCER' } : {}),
      ...(timing && timing !== 'UNKNOWN' ? { timeline: timing === 'THIS_MONTH' ? '<30_DAYS' : 'LATER' } : {}),
    },
    followup: dueDate ? { action: actions[nextAction], due_at: `${dueDate}T23:59:00+05:30` } : null,
  };
}

async function scheduleSchoolRevisit(tx, visit, date, actor, territory = false) {
  if (!date) return null;
  const executiveId = visit.executive_id;
  await tx`INSERT INTO sales_field_days(executive_id,executive_name,date,status,client_key,territory_activity)
    VALUES (${executiveId},${actor.fullName || null},${date},'PLANNED',${`revisit-day:${executiveId}:${date}`},
      ${territory ? 'FIELD' : null}) ON CONFLICT(executive_id,date) DO NOTHING`;
  const [day] = await tx`SELECT id,status,territory_activity FROM sales_field_days
    WHERE executive_id=${executiveId} AND date=${date} FOR UPDATE`;
  if (day.status === 'COMPLETED' || day.territory_activity === 'OFFICE') {
    throw new CrmError(409, 'That day is unavailable for visits. Select a different date.', 'REVISIT_DAY_UNAVAILABLE');
  }
  const reminderAt = `${date}T08:00:00+05:30`;
  const [existing] = await tx`SELECT id,status FROM sales_visits
    WHERE field_day_id=${day.id} AND school_account_id=${visit.school_account_id} AND status<>'SKIPPED'
    ORDER BY sequence_number LIMIT 1 FOR UPDATE`;
  if (existing) {
    if (existing.status !== 'PLANNED') {
      throw new CrmError(409, 'This school already has a visit in progress or completed that day.', 'REVISIT_DAY_UNAVAILABLE');
    }
    await tx`UPDATE sales_visits SET revisit_reminder_at=COALESCE(revisit_reminder_at,${reminderAt})
      WHERE id=${existing.id}`;
    return existing.id;
  }
  if (territory && !day.territory_activity) {
    await tx`UPDATE sales_field_days SET territory_activity='FIELD' WHERE id=${day.id}`;
  }
  const [stop] = await tx`INSERT INTO sales_visits(executive_id,field_day_id,school_account_id,lead_id,sequence_number,
      planned,unplanned,status,contact_name,contact_phone,area_label,priority,client_key,revisit_reminder_at)
    SELECT ${executiveId},${day.id},${visit.school_account_id},${visit.lead_id},COALESCE(max(sequence_number),0)+1,
      true,false,'PLANNED',${visit.contact_name || null},${visit.contact_phone || null},${visit.area_label || null},
      ${visit.priority || 'MEDIUM'},${`revisit:${visit.id}`},${reminderAt}
    FROM sales_visits WHERE field_day_id=${day.id} RETURNING id`;
  await tx`UPDATE sales_field_days SET planned_count=planned_count+1,updated_at=now() WHERE id=${day.id}`;
  await tx`INSERT INTO sales_visit_events(visit_id,event_type,label,actor_id)
    VALUES (${stop.id},'PLANNED','Next school visit scheduled',${actor.id || executiveId})`;
  if (territory) {
    await tx`UPDATE crm_territory_trips SET released_at=NULL,signature='',updated_at=now() WHERE field_day_id=${day.id}`;
  }
  return stop.id;
}

module.exports = { prepareSchoolVisit, scheduleSchoolRevisit };
