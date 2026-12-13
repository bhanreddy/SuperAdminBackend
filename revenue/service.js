// @ts-check
const { user, snapshot } = require('./read');
const { sales } = require('./sales');
const { imports, output, create, normalize } = require('./imports');
const { fact, draft, review, campaign, kinds, topics } = require('./studio');
const {
  check,
  str,
  admin,
  allow,
  agent,
  day,
  date,
  iso,
  money,
  json,
  audit,
  digest,
  hash,
} = require('./common');
const { control } = require('./jobs');
const { connections } = require('./integrations');
const { bindSuperAdmin } = require('./superAdminIdentity');
async function handle(q, u, b, ctx) {
  const op = b.op;
  allow(u.role !== 'viewer');
  if (agent(u)) allow(['draft', 'propose', 'run'].includes(op));
  if (op === 'preview' || op === 'import') return imports(q, u, b, op === 'import', ctx.mode);
  if (op === 'fact') return fact(q, u, b);
  if (op === 'campaign') return campaign(q, u, b);
  if (op === 'review') return review(q, u, b);
  if (op === 'draft') return draft(q, u, b, ctx.mode);
  if (op === 'labels') {
    admin(u);
    check(
      Array.isArray(b.labels) && b.labels.length === 9 && new Set(b.labels).size === 9,
      'Use nine distinct stage names'
    );
    await q('UPDATE rev_workspace SET labels=$1', json(b.labels.map((l) => str(l, 'Label', 35))));
    return { ok: true };
  }
  if (op === 'cost') {
    admin(u);
    check(['acquisition', 'AI', 'tools', 'hosting'].includes(b.kind), 'Choose a cost category');
    check(b.kind !== 'acquisition' || b.campaign, 'Select a matching campaign');
    await q(
      "INSERT INTO rev_costs(event,campaign,kind,day,account,currency,zone,amount,detail) VALUES($1,$2,$3,$4,$5,'INR','Asia/Kolkata',$6,$7)",
      'manual/' + str(b.ref),
      b.campaign || null,
      b.kind,
      date(b.day),
      str(b.account),
      money(b.amount, true),
      json({ evidence: str(b.evidence) })
    );
    return { ok: true };
  }
  if (
    ['run', 'propose', 'authorize', 'stop', 'cancel', 'policy', 'revoke', 'schedule', 'reconcile'].includes(
      op
    )
  )
    return control(q, u, b, ctx);
  allow(ctx.mode !== 'crm');
  return sales(q, u, b);
}
function command(ctx, token, body) {
  const identity = async (q) => {
    const [auth] = await q('SELECT id FROM rev_users WHERE token_hash=$1 AND enabled', hash(token || ''));
    check(auth, 'Sign in with a valid workspace key', 401);
    return user(q, auth.id);
  };
  return executeCommand(ctx, body, identity);
}

function commandForSuperAdmin(ctx, actor, body) {
  allow(ctx.mode === 'crm' && actor?.id && actor.isFounder);
  return executeCommand(ctx, body, (q) => bindSuperAdmin(q, actor));
}

async function executeCommand(ctx, body, identity) {
  const b = structuredClone(body);
  let actingUser;
  try {
    return await ctx.tx(async (q) => {
      const u = await identity(q);
      actingUser = u;
      if (b.op === 'scenario') return require('./report').scenario(b);
      if (['state', 'brief', 'export'].includes(b.op)) {
        const state = await snapshot(q, u, b.range);
        if (b.op === 'export') {
          await audit(q, u, 'export', b.format || 'csv');
          return b.format === 'contacts'
            ? state.deals.map((d) => ({ id: d.id, school: d.school, branch: d.branch, contacts: d.contacts }))
            : output(state.deals, b.format === 'xlsx');
        }
        if (b.op === 'brief') return state.brief;
        return {
          ...state,
          connections: connections(state),
          kinds,
          topics,
          model: ctx.mode !== 'demo' && !!process.env.REVENUE_MODEL_KEY && !!process.env.REVENUE_MODEL,
        };
      }
      check(!b.ai || ctx.mode !== 'demo', 'No external AI in demo');
      await q('SELECT id FROM rev_workspace FOR UPDATE');
      const key = u.id + '/' + str(b.event, 'Event ID', 140),
        signature = digest(b);
      const [old] = await q('SELECT * FROM rev_receipts WHERE event=$1', key);
      if (old) {
        check(old.digest === signature, 'Event key reused with changed content', 409);
        if (b.id && ['draft', 'propose'].includes(b.op)) await require('./read').deal(q, u, b.id);
        return old.result;
      }
      const result = await handle(q, u, b, ctx);
      await audit(q, u, b.op, b.id || result.id || null, { event: b.event });
      if (b.op !== 'preview')
        await q('INSERT INTO rev_receipts VALUES($1,$2,$3)', key, signature, json(result));
      return result;
    });
  } catch (e) {
    if (!e.status && ctx.debug) console.error(e.message);
    if (!['state', 'brief'].includes(b.op))
      await ctx
        .tx(async (q) => {
          if (actingUser)
            await audit(q, actingUser, 'failed', null, {
              code: e.status || e.code || 500,
              op: String(b.op).slice(0, 50),
            });
        })
        .catch(() => {});
    if (e.code === '23505') check(false, 'Duplicate record or reference', 409);
    if (e.code === '22P02' || e.code === '23503') check(false, 'Invalid reference');
    throw e;
  }
}
async function lead(ctx, b) {
  allow(ctx.mode !== 'crm');
  check(!b.website && b.adult === true && b.permission === true, 'Only adult demo requests with permission');
  const source_id =
    'lead/' + digest([str(b.school).toLowerCase(), str(b.branch).toLowerCase(), str(b.email).toLowerCase()]);
  const r = normalize(
    { ...b, source_id, source: 'Local demo request', note: str(b.note, 'Interest'), verified: '' },
    false
  );
  return ctx.tx(async (q) => {
    await q('SELECT id FROM rev_workspace FOR UPDATE');
    if ((await q('SELECT 1 FROM rev_campuses WHERE source_id=$1', source_id)).length) return { ok: true };
    const [u] = await q("SELECT id FROM rev_users WHERE role='admin' AND enabled LIMIT 1");
    const [c] = await q('SELECT id FROM rev_campaigns WHERE code=$1', r.campaign);
    const id = await create(q, u, { ...r, group_id: '', group_name: '' }, c?.id, iso(1), true);
    await audit(q, null, 'enquiry', id, { permission: 'requested demo only', at: iso() });
    return { ok: true };
  });
}
module.exports = { command, commandForSuperAdmin, lead };
