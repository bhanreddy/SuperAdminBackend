const { check, date, text, external, plan, deps, digest, can, eligible, graph, keys } = require('./model');
const { graphFor, edges } = require('./store');
const fixture = require('../../data/NexSyrus_SuperAdmin_Tasks.json');
const { isDeepStrictEqual: equal } = require('node:util');
function preview(c, doc = fixture) {
  check(can(c.me, 'admin') && can(c.me, 'import'), 'Import permission required', 403);
  check(
    doc?.schema_version === 1 && Array.isArray(doc.tasks) && doc.tasks.length > 0 && doc.tasks.length <= 2000,
    'Expected schema_version 1 and a nonempty tasks array'
  );
  const backlog = external(doc.backlog_key),
    g = graphFor(c, backlog),
    seen = new Set(),
    rows = [];
  for (const [i, r] of doc.tasks.entries()) {
    const row = {
      row: i + 1,
      external_id: typeof r?.external_id === 'string' ? r.external_id.slice(0, 80) : '',
      status: 'invalid',
    };
    rows.push(row);
    try {
      const id = external(r?.external_id);
      check(!seen.has(id), 'Duplicate ID ' + id);
      seen.add(id);
      const current = c.byKey.get(backlog + ':' + id);
      check(!current?.parent_id, 'Reserved child ID');
      const p = plan(r),
        links = deps(r.depends_on);
      check(['queued', 'parked'].includes(r.stage), 'Invalid initial stage');
      if (r.due_on != null) date(r.due_on);
      for (const [id, role] of [
        [r.assignee_id, 'contribute'],
        [r.reviewer_id, 'review'],
      ])
        if (id != null) check(eligible(c.people.get(id), p, role), 'Ineligible member');
      check(!r.assignee_id || r.assignee_id !== r.reviewer_id, 'Reviewer must be independent');
      const source = {
        ...p,
        depends_on: links,
        stage: r.stage,
        assignee_id: r.assignee_id ?? null,
        reviewer_id: r.reviewer_id ?? null,
        due_on: r.due_on ?? null,
      };
      const changed = current
        ? [...keys, 'depends_on'].filter(
            (k) => !equal(source[k], (current.original || current)[k]) && !equal(source[k], current[k])
          )
        : [];
      const next = { ...current?.plan };
      for (const k of changed) if (k !== 'depends_on') next[k] = source[k];
      const depends_on = current && !changed.includes('depends_on') ? current.depends_on : links;
      if (current && changed.length) {
        check(!current.children.length, 'Review batch scope manually');
        if (['NM10', 'NM12'].includes(id))
          check(!changed.some((k) => k.startsWith('hours_')), 'Preserve original parent budgets');
        plan(next);
        for (const id of [current.owner_id, ...current.collaborators])
          if (id) check(eligible(c.people.get(id), next, 'contribute'), 'Owner or collaborator outside new scope');
        if (current.reviewer_id)
          check(eligible(c.people.get(current.reviewer_id), next, 'review'), 'Reviewer outside new scope');
      }
      g.set(id, depends_on);
      const action = r.stage === 'parked' ? 'parked' : links.length ? 'waiting' : 'ready';
      Object.assign(row, {
        status: !current ? 'create' : changed.length ? 'conflict' : 'unchanged',
        source,
        current,
        depends_on,
        next: current ? next : p,
        action,
        warning: r.initial_action && r.initial_action !== action ? 'Initial action mismatch' : undefined,
        diff: changed.map((field) => ({ field, before: current[field], after: source[field] })),
      });
    } catch (e) {
      row.error = e.message;
    }
  }
  for (const row of rows)
    if (row.status !== 'invalid') {
      try {
        for (const id of row.depends_on) {
          check(g.has(id), 'Missing prerequisite ' + id);
          check(!c.byKey.get(backlog + ':' + id)?.parent_id, 'Use parent task as prerequisite');
        }
        const reachable = new Map();
        const walk = (k) => {
          if (reachable.has(k)) return;
          reachable.set(k, g.get(k) || []);
          for (const n of g.get(k) || []) walk(n);
        };
        walk(row.external_id);
        graph(reachable);
      } catch (e) {
        row.status = 'invalid';
        row.error = e.message;
      }
    }
  const report = rows.map(({ current, next, source, depends_on, ...r }) => ({
    ...r,
    version: current?.version,
    workforce: source?.workforce,
    title: source?.title,
    owner: source?.assignee_id,
    reviewer: source?.reviewer_id,
    due_on: source?.due_on,
  }));
  const counts = {};
  for (const status of ['create', 'unchanged', 'conflict', 'invalid'])
    counts[status] = rows.filter((r) => r.status === status).length;
  const token = digest([c.org, c.me.id, doc, report]);
  return { backlog, rows, public: { backlog, counts, rows: report, token } };
}
async function apply(c, body) {
  const { tx, org, me } = c;
  const { backlog, rows, public: result } = preview(c, body.document);
  check(result.token === body.token, 'Import preview expired. Preview again.', 409);
  check(!result.counts.invalid, 'Correct invalid rows before importing', 422, result);
  const reason = result.counts.conflict ? text(body.reason, 'Planning change reason') : null;
  const changes = [];
  for (const row of rows) {
    if (row.status === 'unchanged') continue;
    const { current: t, source, next, external_id: id } = row;
    if (t) {
      changes.push({
        id: t.id,
        before: { plan: t.plan, original: t.original, depends_on: t.depends_on },
        version: t.version + 1,
      });
      await c.bump(
        t,
        {
          plan: tx.json(next),
          original: tx.json(source),
          revalidate: t.revalidate || ['done', 'in_review'].includes(t.stage),
        },
        'import_update',
        { reason, fields: row.diff.map((d) => d.field) }
      );
      await c.notify(t, 'edited');
      await c.invalidate(t, 'Prerequisite plan changed');
    } else {
      const [saved] =
        await tx`INSERT INTO work_tasks(org,backlog,external_id,plan,original,stage,owner_id,reviewer_id,due_on) VALUES(${org},${backlog},${id},${tx.json(
          next
        )},${tx.json(source)},${source.stage},${source.assignee_id},${source.reviewer_id},${
          source.due_on
        }) RETURNING id`;
      changes.push({ id: saved.id, version: 1 });
      if (source.assignee_id || source.reviewer_id)
        await c.notify(
          {
            ...next,
            id: saved.id,
            version: 1,
            owner_id: source.assignee_id,
            reviewer_id: source.reviewer_id,
            collaborators: [],
          },
          'assigned'
        );
      await c.history(saved, 'import', { external_id: id });
    }
    row.id = changes.at(-1).id;
  }
  for (const row of rows) if (row.id) await edges(c, { id: row.id, backlog }, row.depends_on);
  for (const change of changes) if (change.before) change.version = c.byId.get(change.id).version;
  const [batch] = changes.length
    ? await tx`INSERT INTO work_imports(org,backlog,actor,changes) VALUES(${org},${backlog},${me.id},${tx.json(
        changes
      )}) RETURNING id`
    : [];
  return { ...result, batch: batch?.id || null };
}
async function rollback(c, body) {
  const { tx, org } = c;
  check(can(c.me, 'admin') && can(c.me, 'import'), 'Import permission required', 403);
  const reason = text(body.reason, 'Rollback reason');
  const [batch] =
    await tx`SELECT * FROM work_imports WHERE org=${org} AND id=${body.batch} AND rolled_back IS NULL FOR UPDATE`;
  check(batch, 'Import not found', 404);
  const changed = batch.changes.map((r) => r.id);
  const g = graphFor(c, batch.backlog);
  for (const r of batch.changes) {
    const t = c.byId.get(r.id);
    check(t?.version === r.version && !t.children.length, 'Later work exists. Rollback refused.', 409);
    if (r.before) g.set(t.external_id, r.before.depends_on);
    else g.delete(t.external_id);
  }
  graph(g);
  await tx`DELETE FROM work_dependencies WHERE task IN ${tx(changed)}`;
  for (const r of batch.changes) {
    const t = c.byId.get(r.id);
    if (r.before) {
      const b = r.before;
      await c.bump(t, { plan: tx.json(b.plan), original: b.original ? tx.json(b.original) : null }, 'rollback', {
        reason,
      });
      await edges(c, t, b.depends_on);
      await c.invalidate(t, 'Prior plan restored');
    } else {
      await c.history(t, 'rollback', { reason });
      await tx`DELETE FROM work_tasks WHERE org=${org} AND id=${t.id}`;
    }
  }
  await tx`UPDATE work_imports SET rolled_back=now() WHERE id=${batch.id}`;
  return { restored: changed.length };
}
module.exports = { preview, apply, rollback };
