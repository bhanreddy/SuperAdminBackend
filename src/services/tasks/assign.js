const {
  check,
  can,
  manages,
  eligible,
  independent,
  digest,
  products,
  text,
  date,
  number,
} = require('./model');
const backlog = require('../../data/NexSyrus_SuperAdmin_Tasks.json');
const { ROLES } = require('../../config/rbac');
// Keep the two original lists separate, even if a plan is edited or another backlog reuses an ID.
const briefWorkforce = new Map(backlog.tasks.map((t) => [t.external_id, t.workforce]));
const technicalRoles = {
  intern: new Set([ROLES.TECHNICAL_INTERN]),
  employee: new Set([
    ROLES.SOFTWARE_ENGINEER,
    ROLES.TECHNICAL_MANAGER,
    ROLES.QA,
    ROLES.DEPLOYMENT_MANAGER,
    ROLES.TECHNICAL_SUPPORT,
  ]),
};

function originalBrief(t, workforce) {
  return (
    t.backlog === backlog.backlog_key &&
    !t.parent_id &&
    t.workforce === workforce &&
    briefWorkforce.get(t.external_id) === workforce
  );
}

function unavailable(p, t) {
  if (t.owner_id) return t.owner_id === p.id ? 'Already assigned to this ' + t.workforce : 'Already assigned';
  if (!t.active || t.stage !== 'queued') return 'Unavailable for a new assignment';
  if (t.reviewer_id === p.id || t.collaborators.includes(p.id)) return 'Already a reviewer or collaborator';
  if (!p.active || !can(p, 'read') || !can(p, 'contribute')) return 'Active contributor access required';
  if (p.workforce !== t.workforce)
    return 'Set the workforce to ' + (t.workforce === 'intern' ? 'Intern' : 'Employee');
  if (!eligible(p, t, 'contribute')) return 'Needs access to ' + t.product + (t.team ? ' or ' + t.team : '');
  return null;
}

async function briefOptions(c, id, workforce) {
  check(can(c.me, 'manage') || can(c.me, 'admin'), 'Management permission required', 403);
  const load = await workload(c, {});
  const recipient = c.people.get(id);
  check(
    technicalRoles[workforce].has(recipient?.role) && load.people.some((p) => p.id === id),
    'Technical ' + workforce + ' unavailable',
    404
  );
  const rows = c.tasks
    .filter((t) => originalBrief(t, workforce) && manages(c.me, t))
    .map((t) => ({
      ...c.present(t),
      unavailable: unavailable(recipient, t),
      reviewer_ids: load.people
        .filter(
          (p) => p.id !== id && p.review && independent(p.id, t) && eligible(c.people.get(p.id), t, 'review')
        )
        .map((p) => p.id),
    }));
  return { load, rows };
}
function period(c, q) {
  const from = date(q.start || c.today),
    to = date(q.end || new Date(Date.parse(from) + 6 * 86400000).toISOString().slice(0, 10));
  check(from <= to, 'End date precedes start date');
  return { from, to };
}
function reachable(me, p) {
  return (
    can(me, 'admin') ||
    me.id === p.id ||
    me.products.some((k) => p.products.includes(k) || can(p, 'admin')) ||
    me.teams.some((k) => p.teams.includes(k) || can(p, 'admin'))
  );
}
function canChangeOwner(t) {
  return !t.archived && (t.active || t.stage === 'parked') && !t.valid && t.stage !== 'in_review';
}
function ownerOptions(c, t) {
  if (!manages(c.me, t) || !canChangeOwner(t)) return undefined;
  return c.directory
    .filter((p) => p.id !== t.owner_id && p.id !== t.reviewer_id && reachable(c.me, p) && eligible(p, t, 'contribute'))
    .map((p) => p.id);
}
async function workload(c, q, proposed = new Map()) {
  const { tx, me, org } = c,
    { from, to } = period(c, q);
  const caps =
    await tx`SELECT user_id,hours::float AS hours FROM work_capacity WHERE org=${org} AND start_on=${from} AND end_on=${to}`;
  const people = c.directory.filter((p) => reachable(me, p)).map((p) => {
    const assigned = c.tasks.filter(
      (t) =>
        t.active &&
        !t.valid &&
        !t.children.length &&
        manages(me, t) &&
        (proposed.get(t.id) || t).owner_id === p.id
    );
    const inWindow = assigned.filter((t) => {
      const d = (proposed.get(t.id) || t).due_on;
      return d && d <= to;
    });
    const hours =
      inWindow.length && inWindow.every((t) => t.open_hours == null)
        ? null
        : inWindow.reduce((n, t) => n + (t.open_hours ?? 0), 0);
    const total =
      assigned.length && assigned.every((t) => t.open_hours == null)
        ? null
        : assigned.reduce((n, t) => n + (t.open_hours ?? 0), 0);
    const missing = assigned.filter((t) => t.open_hours == null).length;
    const capacity = caps.find((r) => r.user_id === p.id)?.hours ?? null;
    const { employee, rights, products, teams, ...profile } = p;
    return {
      ...profile,
      ...(can(me, 'admin') ? { employee, products, teams, rights } : {}),
      own: can(p, 'read') && can(p, 'contribute'),
      review: can(p, 'read') && can(p, 'review'),
      hours,
      total,
      missing,
      capacity,
      available: capacity == null || missing ? null : capacity - hours,
      conflict: capacity != null && hours > capacity,
      undated: assigned.filter((t) => !(proposed.get(t.id) || t).due_on).length,
      assignments: assigned.map((t) => ({
        id: t.id,
        code: t.external_id,
        hours: t.open_hours,
        due_on: (proposed.get(t.id) || t).due_on,
      })),
    };
  });
  return { people, from, to };
}
async function access(c, b) {
  const { tx, me, org } = c;
  check(can(me, 'admin'), 'Administrator required', 403);
  if (b.hours_per_day != null) {
    check(number(b.hours_per_day) > 0 && b.hours_per_day <= 24, 'Use 0–24 focused hours');
    await tx`UPDATE work_settings SET hours_per_day=${b.hours_per_day} WHERE org=${org}`;
    await c.history(null, 'planning', { hours_per_day: b.hours_per_day });
    return { ok: true };
  }
  const p = c.people.get(b.user_id);
  check(p, 'Unknown company member');
  if (b.capacity != null) {
    const { from, to } = period(c, b);
    await tx`INSERT INTO work_capacity(org,user_id,start_on,end_on,hours) VALUES(${org},${
      p.id
    },${from},${to},${number(b.capacity)})
 ON CONFLICT(org,user_id,start_on,end_on) DO UPDATE SET hours=excluded.hours`;
    await c.history(null, 'capacity', { user_id: p.id, from, to, hours: b.capacity });
    return { ok: true };
  }
  check(
    Array.isArray(b.products) && b.products.every((k) => products.includes(k)) && Array.isArray(b.teams),
    'Invalid scopes'
  );
  const teams = b.teams.map((s) => text(s, 'Team', 100));
  check(['employee', 'intern'].includes(b.workforce), 'Select employee or intern');
  let employee = p.employee || null;
  if (b.employee_code) {
    const [match] = await tx`SELECT id FROM employees WHERE employee_code=${text(
      b.employee_code,
      'Employee code',
      100
    )}`;
    check(match, 'Payroll record not found');
    employee = match.id;
  }
  const team = b.team ? text(b.team, 'Team', 100) : '';
  await tx`INSERT INTO work_access(org,user_id,workforce,employee,team,products,teams) VALUES(${org},${
    p.id
  },${b.workforce},${employee},${team},${tx.array(b.products)},${tx.array(teams)})
 ON CONFLICT(org,user_id) DO UPDATE SET workforce=excluded.workforce,employee=excluded.employee,team=excluded.team,products=excluded.products,teams=excluded.teams`;
  await c.history(null, 'access', {
    user_id: p.id,
    team,
    teams,
    products: b.products,
    workforce: b.workforce,
    linked: !!employee,
  });
  return { ok: true };
}
async function preview(c, b) {
  check(Array.isArray(b.rows) && b.rows.length && b.rows.length <= 200, 'Select 1–200 tasks');
  check(b.intern_id === undefined || b.employee_id === undefined, 'Choose one assignment recipient');
  const workforce = b.intern_id !== undefined ? 'intern' : b.employee_id !== undefined ? 'employee' : null;
  const recipient = workforce && c.people.get(b[workforce + '_id']);
  if (workforce) {
    check(can(c.me, 'manage') || can(c.me, 'admin'), 'Management permission required', 403);
    check(technicalRoles[workforce].has(recipient?.role), 'Technical ' + workforce + ' unavailable', 404);
  }
  const proposed = new Map(),
    rows = [];
  for (const input of b.rows) {
    check(input && typeof input.id === 'string', 'Task ID required');
    const t = c.find(input.id);
    check(manages(c.me, t), 'Assignment outside your scope', 403);
    const errors = [],
      warnings = [];
    const {
      owner_id = t.owner_id,
      reviewer_id = t.reviewer_id,
      due_on = t.due_on,
      collaborators = t.collaborators,
    } = input;
    const owner = c.people.get(owner_id),
      reviewer = c.people.get(reviewer_id);
    check(
      Array.isArray(collaborators) && new Set(collaborators).size === collaborators.length,
      'Invalid collaborators'
    );
    if (proposed.has(t.id)) errors.push('Duplicate task');
    if (workforce) {
      check(
        originalBrief(t, workforce) && owner_id === recipient.id,
        'Select a matching ' + workforce + ' brief for this account'
      );
      const reason = unavailable(recipient, t);
      if (reason) errors.push(reason);
    }
    if (t.version !== input.version) errors.push('Stale version');
    if (!canChangeOwner(t)) errors.push('Restore, return or reopen first');
    if (t.stage === 'parked') {
      // A single owner can be planned without reactivating work or changing its other assignments.
      const remaining = t.collaborators.filter((id) => id !== owner_id);
      if (
        b.rows.length !== 1 || owner_id === t.owner_id || reviewer_id !== t.reviewer_id ||
        due_on !== t.due_on || collaborators.length !== remaining.length ||
        remaining.some((id) => !collaborators.includes(id))
      )
        errors.push('Reactivate before making other assignment changes');
      warnings.push('This task will stay parked until reactivated');
    }
    if (!eligible(owner, t, 'contribute')) errors.push('Owner unavailable or missing access');
    if (collaborators.some((id) => id === owner_id || !eligible(c.people.get(id), t, 'contribute')))
      errors.push('Invalid collaborator');
    if (
      reviewer_id !== null &&
      (!eligible(reviewer, t, 'review') || !independent(reviewer_id, { ...t, owner_id, collaborators }))
    )
      errors.push('Reviewer must be eligible and independent');
    if (t.due_on && due_on !== t.due_on && !(typeof b.reason === 'string' && b.reason.trim()))
      errors.push('Deadline change needs a reason');
    if (due_on !== null) {
      try {
        if (date(due_on) < c.today) warnings.push('Date is in the past');
      } catch {
        errors.push('Invalid target date');
      }
    } else warnings.push('No target date');
    if (!reviewer_id) warnings.push('Reviewer needed before submission');
    if (t.waiting_on.length) warnings.push('Waiting on prerequisites');
    if (t.open_hours == null) warnings.push('Missing estimate');
    if (owner?.workforce && owner.workforce !== t.workforce) warnings.push('Different suggested workforce');
    const row = {
      id: t.id,
      external_id: t.external_id,
      version: t.version,
      owner_id,
      owner: eligible(owner, t, 'contribute') ? owner.name : undefined,
      reviewer_id,
      reviewer: eligible(reviewer, t, 'review') ? reviewer.name : undefined,
      collaborators,
      due_on,
      errors,
      warnings,
    };
    proposed.set(t.id, row);
    rows.push(row);
  }
  const before = await workload(c, b),
    after = await workload(c, b, proposed);
  for (const row of rows) {
    const t = c.byId.get(row.id);
    const prior = before.people.find((p) => p.id === row.owner_id),
      next = after.people.find((p) => p.id === row.owner_id);
    if (!next) row.errors.push('Recipient outside directory scope');
    if (next?.capacity == null) row.warnings.push('Capacity unknown');
    if (next?.conflict) row.warnings.push('Exceeds capacity');
    if (next?.missing) row.warnings.push('Incomplete load');
    if (row.due_on && row.due_on > after.to) row.warnings.push('Outside selected period');
    if (
      row.due_on &&
      t.depends_on.some((k) => {
        const d = c.byKey.get(t.backlog + ':' + k);
        return d && !d.valid && (proposed.get(d.id) || d).due_on > row.due_on;
      })
    )
      row.warnings.push('Prerequisite due later');
    row.load = {
      before: prior?.hours,
      after: next?.hours,
      totalBefore: prior?.total,
      totalAfter: next?.total,
      capacity: next?.capacity,
      undated: next?.undated,
    };
  }
  const token = digest([
    c.org,
    c.me.id,
    ...(workforce ? [workforce, recipient.id] : []),
    b.reason || '',
    before.from,
    before.to,
    rows,
    c.tasks.map((t) => [t.id, t.version]),
  ]);
  return { rows, token, from: before.from, to: before.to };
}
async function assign(c, b) {
  const { tx, org, me } = c;
  check(typeof b.token === 'string', 'Preview required');
  const [prior] =
    await tx`SELECT result FROM work_receipts WHERE org=${org} AND actor=${me.id} AND token=${b.token}`;
  if (prior) {
    for (const r of prior.result.rows) check(manages(me, c.find(r.id)), 'Access changed', 403);
    return prior.result;
  }
  const result = await preview(c, b);
  check(result.token === b.token, 'Preview is stale. Preview assignments again.', 409, result);
  check(!result.rows.some((r) => r.errors.length), 'Resolve assignment errors', 422, result);
  for (const r of result.rows) {
    const t = c.find(r.id);
    const patch = { owner_id: r.owner_id, reviewer_id: r.reviewer_id, due_on: r.due_on };
    await tx`UPDATE work_people SET collaborator=false WHERE task=${t.id}`;
    for (const member of r.collaborators)
      await tx`INSERT INTO work_people(task,member,collaborator) VALUES(${t.id},${member},true) ON CONFLICT(task,member) DO UPDATE SET collaborator=true`;
    await c.bump(t, patch, 'assigned', {
      owner: r.owner,
      reviewer: r.reviewer || null,
      due_on: r.due_on,
      collaborators: r.collaborators.map(c.person),
      reason: b.reason ? text(b.reason) : null,
    });
    t.collaborators = r.collaborators;
    await c.notify(t, 'assigned');
    r.saved = true;
  }
  await tx`INSERT INTO work_receipts(org,actor,token,result) VALUES(${org},${me.id},${result.token},${tx.json(
    result
  )})`;
  return result;
}
module.exports = { workload, preview, assign, access, briefOptions, ownerOptions };
