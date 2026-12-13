// @ts-check
const { day, iso, date, check, money } = require('./common');
const unique = (a) => new Set(a).size;
const sum = (rows, key = 'amount') =>
  rows.length ? rows.reduce((n, x) => n + Math.round(Number(x[key]) * 1e6), 0) / 1e6 : null;
function ratio(n, d, reason = 'Missing matching spend') {
  return n == null
    ? { value: null, reason }
    : !d
    ? { value: null, reason: 'No qualifying buyers' }
    : { value: Math.round((100 * n) / d) / 100, denominator: d };
}
function economics(media, additional, qualified, completed, paying) {
  return {
    perQualified: ratio(media, qualified),
    perDemo: ratio(media, completed),
    mediaCAC: ratio(media, paying),
    blendedCAC: ratio(
      media != null && additional != null ? media + additional : null,
      paying,
      'Need both media and other acquisition costs'
    ),
  };
}
// Scenario inputs are supplied by the operator and never written to history.
function scenario({ media, other, qualified, demos, paying }) {
  for (const n of [qualified, demos, paying]) check(/^\d{1,7}$/.test(String(n)), 'Use whole buyer counts');
  check(+qualified >= +demos && +demos >= +paying, 'Use a nested scenario cohort');
  return {
    assumptions: { media, other, qualified, demos, paying },
    costs: economics(money(media, true), money(other, true), +qualified, +demos, +paying),
  };
}
function pacing(c, costs) {
  const p = c.plan,
    span = (a, b) => 1 + (Date.parse(b) - Date.parse(a)) / 86400000;
  const end = day() < p.end ? day() : p.end;
  const days = Math.max(0, span(p.start, end));
  const media = costs.filter(
    (r) => r.kind === 'media' && r.campaign === c.id && r.day >= p.start && r.day <= end
  );
  const coverage = unique(media.map((r) => r.day));
  const same = media.every((r) => r.currency === 'INR' && r.zone === 'Asia/Kolkata');
  const observed = same ? sum(media) : null;
  const guide = p.budget == null ? null : Math.round(((p.budget * days) / span(p.start, p.end)) * 100) / 100;
  return {
    days,
    coverage,
    observed,
    guide,
    gap:
      !same || coverage !== days || observed == null || guide == null
        ? null
        : Math.round((observed - guide) * 100) / 100,
  };
}
function report(deals, costs, { from = day(iso(-29)), to = day(), campaign = null } = {}) {
  check(date(from) <= date(to) && to <= day(), 'Use a historical date range');
  const inRange = (v) => v >= from && v <= to;
  const cohort = deals.filter((d) => inRange(day(d.created_at)) && (!campaign || d.origin === campaign));
  const selected = cohort.filter((d) => d.origin);
  const within = costs.filter((c) => inRange(c.day) && (!campaign || c.campaign === campaign));
  const media = within.filter((c) => c.kind === 'media');
  const extra = within.filter((c) => c.kind === 'acquisition');
  const comparable = (a) => a.every((c) => c.currency === 'INR' && c.zone === 'Asia/Kolkata');
  const spend = comparable(media) ? sum(media) : null;
  const ledger = cohort.flatMap((d) => d.ledger).filter((l) => l.currency === 'INR');
  const amount = (k) => sum(ledger.filter((l) => l.kind === k));
  const won = cohort.filter((d) => d.outcome === 'WON');
  const paid = (d) => d.ledger.some((l) => l.kind === 'payment');
  const buyers = (a, fn) => unique(a.filter(fn).map((d) => d.buyer || d.account_id || d.id));
  const open = cohort.filter((d) => d.outcome === 'OPEN');
  const cycle = won
    .filter((d) => d.closed_at)
    .map((d) => (+new Date(d.closed_at) - +new Date(d.created_at)) / 86400000);
  const campaignIds = new Set(media.map((c) => c.campaign));
  const matched = selected.filter((d) => campaignIds.has(d.origin));
  const q = (d) => d.qualified,
    completed = (d) => d.completed;
  const missing = selected.some((d) => !campaignIds.has(d.origin));
  const qualified = buyers(matched, q),
    demos = buyers(matched, completed),
    paying = buyers(matched, paid);
  const costsOk = !missing && comparable(media) && media.length;
  const extraOk =
    comparable(extra) &&
    [...campaignIds].every((id) => extra.some((c) => c.campaign === id)) &&
    extra.every((c) => campaignIds.has(c.campaign));
  const ids = {
    enquiries: cohort,
    qualified: cohort.filter(q),
    booked: cohort.filter((d) => d.booked),
    completed: cohort.filter(completed),
    proposals: cohort.filter((d) => d.sent),
    wins: won,
    paying: cohort.filter(paid),
    unattributed: cohort.filter((d) => !d.origin),
  };
  return {
    from,
    to,
    asOf: iso(),
    campaign,
    counts: Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.length])),
    ids: Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.map((d) => d.id)])),
    payingSchools: buyers(cohort, paid),
    payingCampuses: unique(
      cohort
        .filter(paid)
        .flatMap((d) => (d.campuses.length ? d.campuses.map((c) => c.account) : [d.account_id]))
        .filter(Boolean)
    ),
    unattributedWins: won.filter((d) => !d.origin).length,
    completedEvents: cohort.reduce((n, d) => n + d.demos.filter((x) => x.status === 'COMPLETED').length, 0),
    salesDays: ratio(
      cycle.reduce((a, b) => a + b, 0),
      cycle.length
    ),
    followUp: ratio(open.filter((d) => d.next && d.assigned_to).length, open.length),
    contracted: amount('contract'),
    invoiced: amount('invoice'),
    collections: amount('payment'),
    renewed: amount('renewal'),
    recurring: sum(
      ledger.filter((l) => l.kind === 'contract' && l.recurring != null),
      'recurring'
    ),
    pipeline: sum(
      open.filter((d) => d.currency === 'INR' && d.value_amount != null),
      'value_amount'
    ),
    spend,
    other: extraOk ? sum(extra) : null,
    platformConversions: sum(
      media
        .filter((c) => c.detail.conversions !== '' && c.detail.conversions != null)
        .map((c) => ({ amount: c.detail.conversions }))
    ),
    denominators: { qualified, demos, paying },
    ...economics(costsOk ? spend : null, extraOk ? sum(extra) : null, qualified, demos, paying),
    coverage:
      unique(media.map((m) => m.day)) +
      ' reported days · ' +
      selected.length +
      '/' +
      cohort.length +
      ' attributed · ' +
      matched.length +
      ' matched',
    warning: !comparable(within)
      ? 'Currency or timezone mismatch. Original amounts only.'
      : missing || !media.length
      ? 'Missing campaign coverage. Check source reports.'
      : 'Reported days only. Outcomes can lag. Verify volume, capacity and coverage before changing spend.',
  };
}
function brief(s, kind = 'Founder brief') {
  const start = day(iso(kind === 'Weekly review' ? -6 : 0));
  const tasks = s.deals
    .flatMap((d) =>
      d.tasks
        .filter((t) => ['OPEN', 'IN_PROGRESS'].includes(t.status))
        .map((t) => ({ ...t, school: d.school, owner: d.owner }))
    )
    .sort((a, b) => +new Date(a.due_at) - +new Date(b.due_at));
  const meetings = s.deals
    .flatMap((d) =>
      d.demos
        .filter((m) => m.status === 'SCHEDULED' && day(m.starts_at) <= day())
        .map((m) => ({ ...m, school: d.school, owner: d.owner }))
    )
    .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  const changes = s.deals
    .flatMap((d) => [
      ...(day(d.created_at) >= start
        ? [{ id: d.id, school: d.school, summary: 'New enquiry · ' + d.owner, at: d.created_at }]
        : []),
      ...d.activities
        .filter((a) => day(a.occurred_at) >= start)
        .map((a) => ({ id: d.id, school: d.school, summary: a.summary, at: a.occurred_at })),
      ...d.ledger
        .filter((l) => day(l.at) >= start)
        .map((l) => ({
          id: d.id,
          school: d.school,
          summary: l.kind + ' · ' + l.currency + ' ' + l.amount + ' · ' + l.ref,
          at: l.at,
        })),
    ])
    .sort((a, b) => +new Date(b.at) - +new Date(a.at));
  const stalled = s.deals
    .filter(
      (d) =>
        d.outcome === 'OPEN' && (!d.next || new Date(d.last_activity_at || d.created_at) < new Date(iso(-7)))
    )
    .map((d) => d.id);
  const priorities = [];
  const add = (id, title, evidence, benefit, owner, deadline, success, stop, view = 'schools') => {
    if (priorities.length < 3 && !priorities.some((p) => p.id === id && p.view === view))
      priorities.push({
        id,
        view,
        title,
        evidence,
        benefit,
        uncertainty: 'Confirm the latest record and permission before acting.',
        owner,
        deadline,
        success,
        stop,
      });
  };
  for (const m of meetings)
    add(
      m.enquiry_id,
      'Prepare demo · ' + m.school,
      'Appointment ' + m.id,
      'Confirm decision criteria',
      m.owner,
      m.starts_at,
      'Outcome logged',
      'Cancelled or rescheduled'
    );
  for (const t of tasks.filter((t) => day(t.due_at) <= day()))
    add(
      t.enquiry_id,
      t.title + ' · ' + t.school,
      'Task ' + t.id,
      'Prevent missed follow-up',
      t.owner,
      t.due_at,
      'Next step logged',
      'Resolved or opted out'
    );
  for (const d of s.drafts.filter((x) => x.status === 'review'))
    add(
      d.id,
      'Review ' + d.kind,
      'Version ' + d.id,
      'Remove a release blocker',
      'Independent reviewer',
      d.due || day(),
      'Decision recorded',
      'Disputed evidence',
      'drafts'
    );
  for (const c of s.campaigns)
    add(
      c.id,
      'Check tracking · ' + c.plan.name,
      c.report.coverage,
      'Identify attribution gaps',
      c.ownerName,
      c.plan.end,
      'Source reconciled',
      'Incomplete cohort',
      'marketing'
    );
  for (const t of tasks)
    add(
      t.enquiry_id,
      t.title + ' · ' + t.school,
      'Task ' + t.id,
      'Prepare next step',
      t.owner,
      t.due_at,
      'Next step logged',
      'Resolved or opted out'
    );
  for (const f of s.facts.filter((f) => !f.approved))
    add(
      f.id,
      'Verify ' + f.topic,
      f.source,
      'Close a knowledge gap',
      'admin',
      day(iso(1)),
      'Source verified',
      'Source disputed',
      'settings'
    );
  return { kind, start, asOf: iso(), meetings, tasks, changes, stalled, priorities, report: s.report };
}
module.exports = { report, brief, economics, scenario, pacing };
