const { check, denied, missing } = require('./salesAccess');
const sales = require('./salesCrm');
const { writeAudit } = require('./contactService');

const plans = ['Core', 'Premium', 'Elite'];
const tiers = [
  [300, 19, 25, 29],
  [700, 15, 21, 24],
  [900, 14, 19, 22],
  [1200, 13, 18, 21],
  [1500, 12, 16, 19],
  [Infinity, 9, 12, 15],
];
function dateOnly(value) {
  if (!value) return null;
  const date = new Date(value);
  check(
    /^\d{4}-\d\d-\d\d$/.test(value) &&
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value,
    'Choose a valid date'
  );
  return value;
}
const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
function money(value) {
  const text = String(value || 0);
  check(/^\d{1,9}(\.\d{1,2})?$/.test(text), 'Enter a non-negative amount with up to two decimals');
  return Math.round(Number(text) * 100);
}
function priceQuote(body) {
  const students = Number(body.students);
  const index = plans.indexOf(body.plan);
  check(
    index >= 0 && Number.isInteger(students) && students >= 1 && students <= 100000,
    'Select a plan and enter 1–100,000 students'
  );
  const rate = tiers.find((t) => students < t[0])[index + 1];
  const discount = money(body.discount);
  check(discount <= 10000, 'Discount must be between 0% and 100%');
  const annual = rate * students * 12;
  const subscription = Math.round((annual * (10000 - discount)) / 100);
  const setup = money(body.setup),
    migration = money(body.migration),
    tax = money(body.tax);
  const custom = String(body.custom_terms || '')
    .trim()
    .slice(0, 1500);
  const validity = dateOnly(body.validity_date);
  check(validity && validity >= today(), 'Choose a valid quotation expiry date');
  return {
    plan: body.plan,
    plan_version: 2,
    students,
    rate,
    monthly: students * rate,
    annual,
    discount: discount / 100,
    subscription: subscription / 100,
    setup: setup / 100,
    migration: migration / 100,
    tax: tax / 100,
    total: (subscription + setup + migration + tax) / 100,
    currency: 'INR',
    validity_date: validity,
    custom_terms: custom,
    term: '12 months',
    issued_on: today(),
    approval: discount || setup || migration || tax || custom ? 'PENDING' : 'STANDARD',
  };
}

async function quoteCommand(tx, access, scope, lead, body) {
  const db = { begin: (fn) => fn(tx) };
  const [latest] = await tx`SELECT v.*,p.proposal_number,q.approval,q.snapshot FROM crm_proposals p
    JOIN crm_proposal_versions v ON v.proposal_id=p.id LEFT JOIN crm_sales_quotes q ON q.version_id=v.id
    WHERE p.enquiry_id=${lead.id} ORDER BY v.created_at DESC,v.version_no DESC LIMIT 1 FOR UPDATE OF v`;
  const version = { expected_version: lead.row_version };
  if (body.action === 'quote') {
    // Older clients used Premium for the highest band. Never silently reprice that request.
    const legacy = body.plan_version == null || body.plan_version === 1;
    check(legacy || body.plan_version === 2, 'Unsupported SchoolIMS plan version');
    const plan = legacy && body.plan === 'Premium' ? 'Elite'
      : legacy && body.plan === 'Standard' ? 'Premium'
      : legacy && body.plan === 'Basic' ? 'Core' : body.plan;
    const snapshot = {
      ...priceQuote({ ...body, plan }),
      school: lead.organization || lead.name,
      rep: access.actor.fullName,
      contact: String(body.contact || '')
        .trim()
        .slice(0, 180),
    };
    check(snapshot.contact && String(body.contact).trim().length <= 180, 'Provide a sales contact phone or email');
    check(!latest || latest.status !== 'ACCEPTED', 'This opportunity already has an accepted quotation');
    check(!latest || latest.status !== 'DRAFT', 'Withdraw the current draft before revising it');
    const data = {
      ...version,
      amount: snapshot.total.toFixed(2),
      currency: 'INR',
      validity_date: snapshot.validity_date,
    };
    let id;
    if (latest) {
      if (latest.status === 'SENT') {
        await sales.transitionProposal(db, scope, latest.id, { ...version, status: 'WITHDRAWN' });
        data.expected_version++;
      }
      const revised = await sales.reviseProposal(db, scope, latest.proposal_id, data);
      id = revised.id;
    } else {
      const created = await sales.createProposal(db, scope, lead.id, data);
      id = created.version.id;
    }
    await tx`INSERT INTO crm_sales_quotes(version_id,snapshot,approval)
      VALUES (${id},${tx.json(snapshot)},${snapshot.approval})`;
    await writeAudit(tx, access.actor, 'proposal', 'DRAFT', id, { approval: snapshot.approval });
    return;
  }
  if (!latest || latest.id !== body.version_id) throw missing();
  if (body.action === 'review_quote') {
    if (!access.canReview) throw denied();
    check(latest.status === 'DRAFT' && latest.approval === 'PENDING', 'Quote is no longer pending');
    check(['APPROVED', 'REJECTED'].includes(body.decision), 'Choose a decision');
    check(body.decision === 'APPROVED' || body.note?.trim().length >= 3, 'Explain why this quote needs changes');
    await tx`UPDATE crm_sales_quotes SET approval=${body.decision},review_note=${body.note || null},
      reviewed_by=${access.actor.id},reviewed_at=now() WHERE version_id=${latest.id}`;
    await writeAudit(tx, access.actor, 'proposal', body.decision, latest.id, { note: body.note });
    await sales.saveLead(tx, lead, {});
    return;
  }
  if (!latest.snapshot && !access.canReview) throw denied();
  if (['SENT', 'ACCEPTED'].includes(body.status)) {
    check(
      !latest.approval || ['STANDARD', 'APPROVED'].includes(latest.approval),
      'Founder approval is required',
      'APPROVAL_REQUIRED',
      409
    );
    check(
      !latest.validity_date || new Date(latest.validity_date).toISOString().slice(0, 10) >= today(),
      'Quotation has expired'
    );
  }
  if (body.status === 'EXPIRED')
    check(
      latest.validity_date && new Date(latest.validity_date).toISOString().slice(0, 10) < today(),
      'This quotation is still valid'
    );
  if (['ACCEPTED', 'REJECTED'].includes(body.status)) {
    check(body.note?.trim().length >= 3, 'Record the customer response and who confirmed it');
    await tx`UPDATE crm_sales_quotes SET response_note=${body.note.trim()} WHERE version_id=${latest.id}`;
  }
  await sales.transitionProposal(db, scope, latest.id, { ...version, status: body.status });
  if (body.status === 'SENT')
    await tx`UPDATE enquiries SET value_amount=${latest.amount},deal_value=${latest.amount},
    currency=${latest.currency} WHERE id=${lead.id}`;
}
module.exports = { priceQuote, quoteCommand, dateOnly, today };
