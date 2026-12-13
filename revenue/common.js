// @ts-check
const { createHash, randomUUID } = require('node:crypto');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const canonical = (o) =>
  Array.isArray(o)
    ? o.map(canonical)
    : o && typeof o === 'object' && !(o instanceof Date)
    ? Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, canonical(o[k])])
      )
    : o;
const digest = (o) => hash(JSON.stringify(canonical(o)));
function check(ok, message = 'Access denied', status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
const allow = (ok) => check(ok, 'Outside your authority or record scope', 403);
function str(v, label = 'Value', max = 500) {
  check(
    typeof v === 'string' && v.trim() && v.length <= max && !v.includes('\0'),
    label + ' required (up to ' + max + ' characters)'
  );
  return v.trim();
}
function date(v) {
  check(
    /^\d{4}-\d\d-\d\d$/.test(v) && !isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v,
    'Use a valid YYYY-MM-DD date'
  );
  return v;
}
const iso = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString();
const day = (v = iso()) => new Date(new Date(v).getTime() + 19800000).toISOString().slice(0, 10);
function instant(v) {
  check(
    typeof v === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v)),
    'Include a valid time and timezone'
  );
  return new Date(v).toISOString();
}
function money(v, zero = false) {
  check(
    /^\d{1,10}(\.\d{1,2})?$/.test(String(v)) && (zero || Number(v) > 0),
    'Enter a valid amount in major units'
  );
  return Number(v);
}
function email(v) {
  v = str(v, 'Business email', 150).toLowerCase();
  check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Invalid business email');
  return v;
}
const json = JSON.stringify;
const audit = (q, u, op, target, data = {}) =>
  q(
    'INSERT INTO rev_events(actor,op,target,data) VALUES ($1,$2,$3,$4)',
    u?.id || null,
    op,
    target || null,
    json(data)
  );
const admin = (u) => allow(u.role === 'admin');
const manager = (u) => allow(['admin', 'manager'].includes(u.role));
const agent = (u) => u.role === 'agent';
const visible = (u, d) => u.role !== 'sales' || d.assigned_to === u.id;
module.exports = {
  hash,
  digest,
  check,
  allow,
  str,
  date,
  instant,
  iso,
  day,
  money,
  email,
  json,
  audit,
  admin,
  manager,
  agent,
  visible,
  uuid: randomUUID,
};
