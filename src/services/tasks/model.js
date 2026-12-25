const { createHash } = require('node:crypto');
const products = ['Medical POS', 'SchoolIMS', 'NexMaxx', 'NexSyrus'];
const states = ['queued', 'in_progress', 'blocked', 'in_review', 'changes_requested', 'done', 'parked'];
const keys = [
  'product',
  'team',
  'title',
  'priority',
  'workforce',
  'suggested_role',
  'review_role',
  'basis',
  'source_ref',
  'description',
  'expected_output',
  'acceptance',
  'scope',
  'hours_low',
  'hours_high',
];
const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function check(test, message, status = 400, extra) {
  if (!test) throw Object.assign(Error(message), { status, extra });
}
function text(s, label = 'Text', max = 5000) {
  check(
    typeof s === 'string' &&
      s.trim() &&
      s.length <= max &&
      // eslint-disable-next-line no-control-regex -- reject binary control characters in briefs
      !/[\x00-\x08\x0B\x0C\x0E-\x1F]|SIMS1[A-Z]-[A-Za-z0-9_-]{16,}/i.test(s),
    label + ' is missing, unsafe or too long'
  );
  return s.trim();
}
function date(s) {
  check(
    typeof s === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(s) &&
      Number.isFinite(Date.parse(s)) &&
      new Date(s).toISOString().slice(0, 10) === s,
    'Expected a valid YYYY-MM-DD date'
  );
  return s;
}
function number(n) {
  check(Number.isFinite(n) && n >= 0 && n <= 1000000, 'Invalid hours');
  return n;
}
function external(id) {
  check(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id), 'Invalid task ID');
  return id;
}
function deps(list) {
  check(Array.isArray(list) && new Set(list).size === list.length, 'Expected unique prerequisites');
  return list.map(external).sort();
}
function plan(input) {
  const p = {};
  for (const k of keys) {
    const v = input[k];
    if (k.startsWith('hours_')) p[k] = v == null ? null : number(v);
    else if (['team', 'scope', 'expected_output', 'source_ref', 'basis'].includes(k) && (v == null || v === ''))
      p[k] = null;
    else p[k] = text(v, k, ['description', 'scope', 'expected_output', 'acceptance'].includes(k) ? 8000 : 200);
  }
  check(
    products.includes(p.product) &&
      ['P0', 'P1', 'P2'].includes(p.priority) &&
      ['intern', 'employee'].includes(p.workforce),
    'Invalid product, priority or workforce'
  );
  check(
    p.hours_low === null ? p.hours_high === null : p.hours_low > 0 && p.hours_high >= p.hours_low,
    'Invalid estimate range'
  );
  return p;
}
// Graph is evaluated over the full company backlog before applying caller visibility.
function graph(map) {
  const visiting = new Set(),
    done = new Set();
  function visit(k) {
    if (done.has(k)) return;
    check(map.has(k), 'Missing prerequisite ' + k);
    check(!visiting.has(k), 'Dependency cycle through ' + [...visiting, k].join(' → '));
    visiting.add(k);
    for (const parent of map.get(k)) {
      check(k !== parent, 'Self-link ' + k);
      visit(parent);
    }
    visiting.delete(k);
    done.add(k);
  }
  for (const k of map.keys()) visit(k);
}
const key = (t) => t.backlog + ':' + t.external_id;
const midpoint = (t) => (t.hours_low == null ? null : (t.hours_low + t.hours_high) / 2);
function can(p, cap) {
  return !!p?.rights.includes('tasks.' + cap);
}
function scope(p, t) {
  return can(p, 'admin') || p.products.includes(t.product) || !!(t.team && p.teams.includes(t.team));
}
function manages(p, t) {
  return can(p, 'admin') || (can(p, 'manage') && scope(p, t));
}
function eligible(p, t, cap) {
  return !!p && p.active && can(p, 'read') && can(p, cap) && scope(p, t);
}
function contributor(p, t) {
  return t.owner_id === p.id || t.collaborators.includes(p.id);
}
function independent(id, t) {
  return id !== t.owner_id && !t.collaborators.includes(id) && !t.contributors.includes(id);
}
function visible(p, t) {
  return (
    !!t &&
    can(p, 'read') &&
    (manages(p, t) ||
      (contributor(p, t) && eligible(p, t, 'contribute')) ||
      (p.id === t.reviewer_id && eligible(p, t, 'review')))
  );
}
function compute(tasks, today) {
  const byKey = new Map(tasks.map((t) => [key(t), t])),
    children = new Map(),
    byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks)
    if (t.parent_id) {
      if (!children.has(t.parent_id)) children.set(t.parent_id, []);
      children.get(t.parent_id).push(t);
    }
  const cache = new Map();
  function valid(t) {
    if (!t || t.stage !== 'done' || t.revalidate || !t.approver || !t.completed_at) return false;
    if (!cache.has(t.id)) {
      cache.set(t.id, false);
      cache.set(
        t.id,
        t.depends_on.every((k) => valid(byKey.get(t.backlog + ':' + k))) && (children.get(t.id) || []).every(valid)
      );
    }
    return cache.get(t.id);
  }
  for (const t of tasks) {
    t.children = children.get(t.id) || [];
    t.waiting_on = t.depends_on.filter((k) => !valid(byKey.get(t.backlog + ':' + k)));
    t.valid = valid(t);
    const parent = byId.get(t.parent_id);
    t.active = !t.archived && t.stage !== 'parked' && (!parent || (!parent.archived && parent.stage !== 'parked'));
    t.status = t.archived
      ? 'archived'
      : !t.active
      ? 'parked'
      : t.stage === 'blocked'
      ? 'blocked'
      : t.waiting_on.length
      ? 'waiting'
      : t.revalidate && t.stage === 'done'
      ? 'revalidation'
      : t.stage === 'queued'
      ? 'ready'
      : t.stage;
    t.open_hours = t.valid ? 0 : t.remaining ?? midpoint(t);
    t.overdue = !!(t.active && !t.valid && t.due_on && t.due_on < today);
    t.metrics = {
      active: t.active,
      ready: t.status === 'ready',
      unassigned: t.active && !t.owner_id,
      waiting: t.active && !!t.waiting_on.length,
      blocked: t.active && t.stage === 'blocked',
      overdue: t.overdue,
      review: t.active && t.stage === 'in_review',
      done: t.active && t.valid,
      parked: !t.archived && t.stage === 'parked',
      reopened: t.active && (t.reopened || t.revalidate),
      unestimated: t.active && t.hours_low == null,
      undated: t.active && !t.due_on,
      archived: t.archived,
    };
  }
  return byKey;
}
function filters(list, q, me) {
  const query = String(q.q || '').toLowerCase();
  return list.filter(
    (t) =>
      (!q.mine || (contributor(me, t) && t.active && !t.valid)) &&
      (!q.reviews || (t.active && t.stage === 'in_review' && (t.reviewer_id === me.id || manages(me, t)))) &&
      (!q.person || [t.owner_id, t.reviewer_id, ...t.collaborators].includes(q.person)) &&
      ['product', 'team', 'workforce', 'owner_id', 'priority', 'reviewer_id', 'stage', 'status', 'backlog'].every(
        (k) => !q[k] || q[k] === t[k]
      ) &&
      (!q.from || (t.due_on && t.due_on >= date(q.from))) &&
      (!q.to || (t.due_on && t.due_on <= date(q.to))) &&
      (!query || [t.external_id, t.title, t.suggested_role, t.description].join(' ').toLowerCase().includes(query))
  );
}
function summary(rows) {
  const totals = {};
  for (const k of [
    'active',
    'ready',
    'waiting',
    'blocked',
    'overdue',
    'review',
    'done',
    'parked',
    'reopened',
    'unestimated',
    'undated',
    'unassigned',
    'archived',
  ])
    totals[k] = rows.filter((t) => t.metrics[k]).length;
  const estimated = rows.filter((t) => t.active && t.hours_low != null);
  const sum = (k) => (estimated.length ? estimated.reduce((n, t) => n + t[k], 0) : null);
  return {
    ...totals,
    total: rows.length,
    low: sum('hours_low'),
    high: sum('hours_high'),
    actual: rows
      .filter((t) => t.active)
      .reduce((n, t) => n + t.actual + t.children.reduce((s, c) => s + c.actual, 0), 0),
    percent: totals.active ? Math.round((totals.done / totals.active) * 1000) / 10 : null,
  };
}
module.exports = {
  check,
  text,
  date,
  number,
  external,
  deps,
  plan,
  graph,
  digest,
  key,
  midpoint,
  can,
  scope,
  manages,
  eligible,
  contributor,
  independent,
  visible,
  compute,
  filters,
  summary,
  keys,
  products,
  states,
};
