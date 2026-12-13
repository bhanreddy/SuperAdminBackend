// @ts-check
const {
  check,
  allow,
  admin,
  str,
  date,
  day,
  instant,
  money,
  iso,
  hash,
  json,
  digest,
  audit,
  uuid,
} = require('./common');
const { deal, user, snapshot } = require('./read');
const { task } = require('./records');
const { assertJobIdentity } = require('./superAdminIdentity');
const { google, ingest, writable } = require('./integrations');
const reports = ['Founder brief', 'Activity summary', 'Weekly review', 'Google Ads read'];
const active = ['authorized', 'queued', 'proposed'];
async function enqueue(q, u, kind, event, payload = {}, state = 'queued', expires = null) {
  const [job] = await q(
    `INSERT INTO rev_jobs(event,kind,actor,payload,state,digest,expires) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(event) DO NOTHING RETURNING *`,
    event,
    kind,
    u.id,
    json(payload),
    state,
    digest(payload),
    expires
  );
  if (job) await audit(q, u, state, job.id, { kind });
  return job;
}
function match(terms, p) {
  return (
    ['account', 'action', 'audience', 'channel', 'currency', 'campaign'].every((k) => terms[k] === p[k]) &&
    p.cost <= terms.limit
  );
}
function scope(b) {
  const p = {
    action: str(b.action),
    account: str(b.account),
    audience: str(b.audience),
    channel: str(b.channel),
    currency: str(b.currency),
    campaign: str(b.campaign),
  };
  check(
    ['task', 'email', 'budget'].includes(p.action) && /^[A-Z]{3}$/.test(p.currency),
    'Unsupported action or currency'
  );
  check(
    p.channel === { task: 'internal', email: 'email', budget: 'ads' }[p.action],
    'Channel does not match action'
  );
  return p;
}
async function guard(q, j, ctx, execute = false) {
  const u = await user(q, j.actor),
    p = j.payload;
  allow(u.role !== 'viewer');
  if (execute) await assertJobIdentity(ctx, u);
  check(digest(p) === j.digest, 'Payload changed');
  check(new Date(j.expires) > new Date(), 'Action expired');
  const [w] = await q('SELECT * FROM rev_workspace FOR UPDATE');
  check(!w.stopped, 'Stop control is on');
  let d;
  if (p.action !== 'task') {
    check(writable(ctx.adapter, w.mode) && ctx.adapter.account === p.account, 'No matching write adapter');
    check(w.mode === 'demo', 'No production write provider installed');
    // A fresh event key cannot bypass reconciliation of an earlier uncertain submission.
    const [unresolved] = await q(
      `SELECT id FROM rev_jobs WHERE kind='Action' AND id<>$1
        AND state IN ('outcome-unknown','executing')
        AND payload->>'account'=$2 AND payload->>'action'=$3
        AND (CASE WHEN $3='email' THEN payload->>'recipientHash' ELSE payload->>'campaign' END)=$4 LIMIT 1`,
      j.id,
      p.account,
      p.action,
      p.recipientHash || p.campaign
    );
    check(!unresolved, 'Reconcile the prior provider request first');
  }
  if (p.action !== 'budget') {
    d = await deal(q, u, p.deal);
    check(d.row_version === p.version && d.outcome === 'OPEN', 'School changed. Prepare again.');
    if (p.action === 'task')
      check(
        Date.parse(p.due) > Date.now() && w.mode !== 'crm' && p.account === w.id,
        'Check task date and account'
      );
    else {
      const c = d.contacts.find((c) => c.id === p.contact);
      check(
        c &&
          !c.suppressed &&
          hash(c.email) === p.recipientHash &&
          c.metadata.permission === 'email' &&
          c.metadata.audience === p.audience,
        'Permission missing or withdrawn'
      );
    }
  } else {
    const [cost] = await q(
      "SELECT * FROM rev_costs WHERE event=$1 AND kind='media' AND campaign=$2",
      p.source,
      p.campaign
    );
    check(
      cost &&
        cost.account === p.account &&
        cost.currency === p.currency &&
        cost.detail.shared === 'no' &&
        String(cost.detail.budget) === p.before,
      'Unknown, shared or changed provider budget'
    );
  }
  let maxAge = 24;
  if (j.policy) {
    const [policy] = await q('SELECT * FROM rev_policies WHERE id=$1 FOR UPDATE', j.policy);
    allow(
      policy &&
        !policy.revoked &&
        policy.actor === u.id &&
        new Date(policy.expires) > new Date() &&
        match(policy.terms, p)
    );
    maxAge = policy.terms.hours;
    if (!execute) {
      const reserved = await q(
        'UPDATE rev_policies SET reserved=reserved+$1 WHERE id=$2 AND reserved+$1<=$3 RETURNING id',
        p.cost,
        policy.id,
        policy.terms.total
      );
      check(reserved.length, 'Standing limit exhausted');
    }
  } else {
    const issuer = await user(q, j.approval?.by);
    admin(issuer);
    if (execute) await assertJobIdentity(ctx, issuer);
    check(j.approval.digest === j.digest, 'Approval invalidated');
  }
  check(Date.parse(p.fresh) >= Date.now() - maxAge * 3600000, 'Stale evidence');
  return { u, d };
}
async function control(q, u, b, ctx) {
  if (b.op === 'run') {
    check(reports.includes(b.kind), 'Unknown report');
    if (b.kind === 'Google Ads read') admin(u);
    return enqueue(q, u, b.kind, 'manual/' + u.id + '/' + b.event);
  }
  if (b.op === 'propose') {
    /** @type {ReturnType<typeof scope> & {evidence:string,body:string,cost:number,fresh:string,deal?:string,version?:number,contact?:string,recipientHash?:string,due?:string,source?:string,before?:string}} */
    const p = {
      ...scope(b),
      evidence: str(b.evidence),
      body: str(b.body, 'Payload', 2000),
      cost: money(b.cost ?? 0, true),
      fresh: iso(),
    };
    if (p.action !== 'budget') {
      const d = await deal(q, u, b.id);
      p.deal = d.id;
      p.version = d.row_version;
      if (p.action === 'email') {
        const c = d.contacts.find((c) => c.id === b.contact);
        check(c, 'Select contact');
        p.contact = c.id;
        p.recipientHash = hash(c.email);
      } else {
        p.due = instant(b.due);
        check(!p.cost, 'Internal tasks have no spend');
      }
    } else {
      const [report] = await q('SELECT *,day::text report_date FROM rev_costs WHERE event=$1', b.source);
      check(report, 'Select a source report');
      p.source = b.source;
      p.before = String(report.detail.budget);
      p.fresh = new Date(
        Math.min(+new Date(report.synced), Date.parse(report.report_date + 'T23:59:59+05:30'))
      ).toISOString();
      check(p.cost > 0, 'Set hypothetical exposure');
    }
    const expires = instant(b.expires);
    check(Date.parse(expires) > Date.now(), 'Choose a future expiry');
    const j = await enqueue(q, u, 'Action', 'action/' + u.id + '/' + b.event, p, 'proposed', expires);
    const policies = await q(
      'SELECT * FROM rev_policies WHERE actor=$1 AND expires>now() AND NOT revoked ORDER BY expires',
      u.id
    );
    const policy = policies.find((x) => match(x.terms, p));
    if (policy) {
      await q('SAVEPOINT policy_check');
      try {
        j.policy = policy.id;
        await guard(q, j, ctx);
        await q("UPDATE rev_jobs SET policy=$2,state='authorized' WHERE id=$1", j.id, policy.id);
        await audit(q, u, 'authorized', j.id, { policy: policy.id });
        await q("UPDATE rev_jobs SET state='queued' WHERE id=$1", j.id);
        await audit(q, u, 'queued', j.id);
        return { id: j.id, state: 'queued' };
      } catch (e) {
        await q('ROLLBACK TO SAVEPOINT policy_check');
        if (!e.status) throw e;
        await q('UPDATE rev_jobs SET error=$2 WHERE id=$1', j.id, e.message);
      }
    }
    return { id: j.id, state: 'proposed' };
  }
  admin(u);
  switch (b.op) {
    case 'stop':
      await q('UPDATE rev_workspace SET stopped=$1', b.stopped !== false);
      if (b.stopped !== false)
        await q(
          "UPDATE rev_jobs SET state='cancelled',updated=now(),error='Stop control' WHERE kind='Action' AND state IN ('authorized','queued')"
        );
      break;
    case 'schedule':
      check(reports.includes(b.kind) && /^([01]\d|2[0-3]):[0-5]\d$/.test(b.ist), 'Invalid schedule');
      await q(
        'UPDATE rev_schedules SET ist=$1, enabled=$2, actor=$3 WHERE name=$4',
        b.ist,
        b.enabled === true,
        u.id,
        b.kind
      );
      break;
    case 'policy': {
      const terms = {
        ...scope(b),
        hours: Number(b.hours),
        limit: money(b.limit, true),
        total: money(b.total, true),
      };
      check(
        terms.hours > 0 &&
          terms.hours <= 24 &&
          terms.total >= terms.limit &&
          Date.parse(instant(b.expires)) > Date.now(),
        'Check freshness, limits and expiry'
      );
      await user(q, b.actor);
      const [policy] = await q(
        'INSERT INTO rev_policies(actor,terms,expires,issuer) VALUES($1,$2,$3,$4) RETURNING id',
        b.actor,
        json(terms),
        b.expires,
        u.id
      );
      return policy;
    }
    case 'revoke':
      await q('UPDATE rev_policies SET revoked=true WHERE id=$1', b.id);
      break;
    default: {
      const [j] = await q("SELECT * FROM rev_jobs WHERE id=$1 AND kind='Action' FOR UPDATE", b.id);
      check(j, 'Action not found');
      if (b.op === 'cancel') {
        check(active.includes(j.state), 'Cannot cancel this state');
        await q("UPDATE rev_jobs SET state='cancelled',updated=now() WHERE id=$1", j.id);
        break;
      }
      if (b.op === 'reconcile') {
        check(j.state === 'outcome-unknown', 'No uncertain result');
        const status = b.confirmed === true ? 'succeeded' : 'failed';
        await q(
          'UPDATE rev_jobs SET state=$2,receipt=$3,updated=now() WHERE id=$1',
          j.id,
          status,
          json({ reconciledBy: u.id, evidence: str(b.evidence), status })
        );
        break;
      }
      check(
        b.op === 'authorize' && j.state === 'proposed' && j.digest === b.digest,
        'Review the unchanged payload'
      );
      j.approval = { by: u.id, digest: b.digest, at: iso(), note: str(b.evidence) };
      await guard(q, j, ctx);
      await q(
        "UPDATE rev_jobs SET state='authorized',approval=$2,error=null WHERE id=$1",
        j.id,
        json(j.approval)
      );
      await audit(q, u, 'authorized', j.id, j.approval);
      await q("UPDATE rev_jobs SET state='queued',updated=now() WHERE id=$1", j.id);
      await audit(q, u, 'queued', j.id);
    }
  }
  return { ok: true };
}
async function tick(ctx, now = new Date()) {
  return ctx.tx(async (q) => {
    const today = day(now.toISOString()),
      time = new Date(+now + 19800000).toISOString().slice(11, 16);
    for (const s of await q(
      'SELECT s.* FROM rev_schedules s JOIN rev_users u ON u.id=s.actor WHERE s.enabled AND s.ist<=$1 AND (u.superadmin_user_id IS NULL OR $2::boolean)',
      time,
      Boolean(ctx.isActiveSuperAdmin)
    )) {
      if (s.monday && new Date(today).getUTCDay() !== 1) continue;
      await enqueue(q, { id: s.actor }, s.name, today + '/' + s.name);
    }
    await q(
      `UPDATE rev_jobs SET state=CASE WHEN kind='Action' THEN 'outcome-unknown' WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,error='Lease interrupted',updated=now() WHERE state='executing' AND updated<now()-interval '2 minutes'`
    );
  });
}
async function work(ctx) {
  const j = await ctx.tx(async (q) => {
    const [job] = await q(
      `UPDATE rev_jobs SET state='executing',updated=now(),attempts=attempts+1 WHERE id=(
        SELECT j.id FROM rev_jobs j JOIN rev_users u ON u.id=j.actor
        WHERE j.state='queued' AND j.available<=now() AND (u.superadmin_user_id IS NULL OR $1::boolean)
        ORDER BY j.created FOR UPDATE OF j SKIP LOCKED LIMIT 1
      ) RETURNING *`,
      Boolean(ctx.isActiveSuperAdmin)
    );
    if (job) await audit(q, { id: job.actor }, 'executing', job.id);
    return job;
  });
  if (!j) return false;
  let submitted = false;
  try {
    await ctx.tx(async (q) => {
      const actor = await user(q, j.actor);
      await assertJobIdentity(ctx, actor);
      if (j.kind === 'Google Ads read') admin(actor);
    });
    const rows = j.kind === 'Google Ads read' ? await google(ctx.mode, ctx.request) : null;
    await ctx.tx(async (q) => {
      const u = await user(q, j.actor);
      await assertJobIdentity(ctx, u);
      let receipt;
      if (j.kind === 'Action') {
        const { d } = await guard(q, j, ctx, true);
        const p = j.payload;
        if (p.action === 'task') receipt = { task: await task(q, u, d, p.body, p.due) };
        else {
          submitted = true;
          receipt = await ctx.adapter.execute(j.id, p);
          check(receipt?.confirmed, 'Unconfirmed receipt');
        }
      } else if (rows) {
        admin(u);
        receipt = await ingest(q, u, ctx.mode, rows);
      } else {
        allow(u.role !== 'viewer');
        receipt = (await snapshot(q, u, j.kind === 'Weekly review' ? { from: day(iso(-6)) } : {}, j.kind))
          .brief;
      }
      await q(
        "UPDATE rev_jobs SET state='succeeded',receipt=$2,updated=now(),error=null WHERE id=$1",
        j.id,
        json(receipt)
      );
      await audit(q, u, 'succeeded', j.id);
    });
  } catch (e) {
    const state = submitted
      ? 'outcome-unknown'
      : j.kind === 'Action' || j.attempts >= 3
      ? 'failed'
      : 'queued';
    const error = e.status
      ? e.message
      : submitted
      ? 'Reconcile provider receipt before retry'
      : 'Job failed. Check integration configuration.';
    await ctx.tx(async (q) => {
      await q(
        "UPDATE rev_jobs SET state=$2,error=$3,updated=now(),available=now()+$4::int*interval '1 second' WHERE id=$1",
        j.id,
        state,
        error,
        15 * 2 ** j.attempts
      );
      await audit(q, { id: j.actor }, state, j.id, { error });
    });
  }
  return true;
}
module.exports = { control, tick, work, reports, match };
