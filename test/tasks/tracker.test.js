const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setup, base } = require('./fixture');
const fixture = require('../../src/data/NexSyrus_SuperAdmin_Tasks.json');
const { summary, compute } = require('../../src/services/tasks/model');
let f,
  call,
  users,
  all = {};
test.before(async () => {
  f = await setup();
  ({ call, users } = f);
});
test.after(async () => f?.close());
const get = (k, name = 'admin') => call(name, '/' + all[k]);
async function act(k, name, action, data = {}, status = 200) {
  const t = await get(k, name);
  return call(name, '/' + t.id + '/action', { version: t.version, action, ...data }, status);
}
async function assign(k, owner = 'intern', reviewer = 'reviewer', name = 'admin', extra = {}) {
  const t = await get(k);
  const rows = [{ id: t.id, version: t.version, owner_id: users[owner], reviewer_id: reviewer ? users[reviewer] : null, ...extra }];
  const p = await call(name, '/assign/preview', { rows });
  assert.deepEqual(p.rows[0].errors, []);
  const b = { rows, token: p.token };
  await call(name, '/assign/confirm', b);
  return b;
}
test('empty, real import, all dashboard counts, P0 hours and safe retries', async () => {
  assert.equal((await call('admin')).totals.percent, null);
  await call('lead', '/import/preview', {}, 403);
  const first = await f.seed();
  assert.deepEqual(first.counts, { create: 81, unchanged: 0, conflict: 0, invalid: 0 });
  const full = await call('admin', '?size=100');
  assert.equal(full.rows.length, 81);
  for (const row of full.rows) {
    all[row.external_id] = row.id;
    assert.equal(row.owner_id, null);
    assert.equal(row.reviewer_id, null);
    assert.ok(row.available_owner_ids.includes(users.intern));
    assert.ok(row.available_owner_ids.includes(users.employee));
    assert.ok(!row.available_owner_ids.includes(users.outside));
    assert.equal(row.due_on, null);
  }
  const employee = await call('admin', '?workforce=employee&size=100');
  assert.equal(employee.count, 43);
  assert.ok(employee.rows.every((t) => t.description && t.expected_output && t.scope && t.hours_low > 0 && t.hours_high >= t.hours_low));
  assert.deepEqual(['hours_low', 'hours_high'].map((k) => employee.rows.reduce((sum, t) => sum + t[k], 0)), [604, 1058]);
  assert.deepEqual([employee.totals.low, employee.totals.high], [486, 864]);
  const intern = await call('admin', '?workforce=intern');
  for (const [view, expected] of [
    [full, [81, 69, 24, 45, 12]],
    [intern, [38, 36, 17, 19, 2]],
    [employee, [43, 33, 7, 26, 10]],
  ]) {
    const t = view.totals;
    assert.deepEqual([t.total, t.active, t.ready, t.waiting, t.parked], expected);
    for (const k of [
      'active',
      'ready',
      'waiting',
      'blocked',
      'overdue',
      'review',
      'done',
      'unassigned',
      'unestimated',
      'parked',
      'undated',
      'reopened',
      'archived',
    ]) {
      const q = view === full ? '' : '&workforce=' + (view === employee ? 'employee' : 'intern');
      assert.equal((await call('admin', '?metric=' + k + q)).count, t[k], k);
    }
  }
  assert.equal(full.totals.unestimated, 0);
  const p = await call('admin', '?workforce=intern&priority=P0&metric=ready');
  assert.deepEqual(p.rows.map((t) => t.external_id).sort(), ['MP01', 'MP02', 'NM02', 'NM04', 'SI03']);
  assert.deepEqual(
    ['hours_low', 'hours_high'].map((k) => p.rows.reduce((n, t) => n + t[k], 0)),
    [25, 38]
  );
  assert.equal((await f.seed()).counts.unchanged, 81);
  assert.equal(
    (await call('admin', '/import/preview', { document: { ...fixture, tasks: [...fixture.tasks].reverse() } }))
      .counts.unchanged,
    81
  );
});
test('reject invalid rows and graph edits atomically', async () => {
  for (const bad of [
    { depends_on: ['NOPE'] },
    { depends_on: ['MP09'] },
    { depends_on: ['MP02'] },
    { hours_low: 0 },
    { due_on: '2026-02-30' },
    { external_id: 'MP01' },
  ]) {
    const doc = structuredClone(fixture);
    Object.assign(
      doc.tasks.find((t) => t.external_id === 'MP02'),
      bad
    );
    const p = await call('admin', '/import/preview', { document: doc });
    assert.ok(p.counts.invalid, JSON.stringify(bad));
    await call('admin', '/import/confirm', { document: doc, token: p.token }, 422);
  }
  const t = await get('MP02');
  await call('admin', '/' + t.id, { version: t.version, reason: 'Cycle', depends_on: ['MP09'] }, 400, 'patch');
});
test('bulk scope, stale versions, capacity warnings, notification deduplication, school-independent sessions', async () => {
  await call('outside', '', undefined, 403);
  await call('lead', '/' + all.SI03, undefined, 404);
  await call('intern', '/workload', undefined, 403);
  await call('intern', '/export', undefined, 403);
  await call('admin', '/access', { user_id: users.intern, capacity: 1 });
  const { today } = (await call('admin')).settings;
  const original = await get('MP02');
  const b = await assign('MP02', 'intern', 'reviewer', 'lead', { due_on: today });
  const result = await call('lead', '/assign/confirm', b);
  assert.ok(result.rows[0].warnings.includes('Exceeds capacity'));
  const [{ n }] =
    await f.sql`SELECT count(*)::int n FROM superadmin_notification_events WHERE kind='task.assigned'`;
  assert.equal(n, 1);
  await f.login('intern');
  const own = await get('MP02', 'intern');
  assert.equal(own.owner_id, users.intern);
  assert.equal(own.overdue, false);
  await call('unrelated', '/' + own.id, undefined, 404);
  await call('intern', '/' + own.id, { version: own.version, plan: { priority: 'P2' } }, 403, 'patch');
  await call('admin', '/' + own.id, { version: original.version, plan: { priority: 'P2' } }, 409, 'patch');
  const rows = [{ ...b.rows[0], version: own.version }];
  const p = await call('lead', '/assign/preview', { rows });
  await act('MP02', 'intern', 'start');
  await call('lead', '/assign/confirm', { rows, token: p.token }, 409);
});
test('evidence privacy, independent review, submission history and dependencies', async () => {
  await act('MP02', 'intern', 'submit', { output: 'First attempt' }, 400);
  await act('MP02', 'intern', 'progress', {
    completed: 'Imported sample',
    next: 'Reconcile',
    effort: 2,
    remaining: 1,
  });
  const item = await get('MP02');
  await request(f.app)
    .post(base + '/' + item.id + '/files')
    .set('Authorization', 'Bearer ' + f.tokens.intern)
    .field('version', String(item.version))
    .attach('file', Buffer.from('%PDF-1.4\n%%EOF'), { filename: 'proof.pdf', contentType: 'application/pdf' })
    .expect(200);
  const current = await get('MP02');
  const path = '/' + current.id + '/files/' + current.evidence[0].id;
  await call('unrelated', path, undefined, 404);
  await call('reviewer', path);
  await act('MP02', 'intern', 'submit', { output: 'Dataset' });
  await act('MP02', 'intern', 'accept', {}, 403);
  await act('MP02', 'reviewer', 'return', { comment: 'Check lots' });
  await assign('MP02', 'intern', 'second');
  await act('MP02', 'intern', 'submit', { output: 'Dataset with lots', result: 'Verified' });
  await act('MP02', 'second', 'accept');
  for (const k of ['MP08', 'MP09', 'MP11']) assert.equal((await get(k)).status, 'ready');
  await f.seed();
  const after = await get('MP02');
  assert.equal(after.valid, true);
  assert.equal(after.actual, 2);
  assert.equal(after.evidence.length, 1);
  assert.equal(after.feedback, 'Check lots');
  assert.equal(after.history.filter((h) => h.kind === 'submit').length, 2);
  await assign('MP09');
  await act('MP09', 'intern', 'start');
  await act('MP09', 'intern', 'submit', { output: 'Done', result: 'Verified' });
  await act('MP09', 'reviewer', 'accept');
  assert.deepEqual((await get('MP13')).waiting_on, ['MP10']);
  await act('MP02', 'lead', 'reopen', { reason: 'Retest' });
  assert.equal((await get('MP09')).valid, false);
  assert.equal((await get('MP09')).revalidate, true);
  await assign('MP08');
  await act('MP08', 'intern', 'start', {}, 409);
  await call(
    'admin',
    '/import/rollback',
    { batch: (await f.sql`SELECT id FROM work_imports LIMIT 1`)[0].id, reason: 'Undo' },
    409
  );
});
test('reviewed plan diff, safe scoped reversal and exact duplicate detection', async () => {
  const document = { ...fixture, tasks: [{ ...fixture.tasks[0], title: 'Updated plan' }] };
  const preview = await call('admin', '/import/preview', { document });
  assert.equal(preview.counts.conflict, 1);
  const batch = await call('admin', '/import/confirm', { document, token: preview.token, reason: 'Reviewed' });
  assert.equal((await get('NX01')).title, 'Updated plan');
  await call('admin', '/import/rollback', { batch: batch.batch, reason: 'Undo plan correction' });
  assert.equal((await get('NX01')).title, fixture.tasks[0].title);
});
test('local day, archived tasks and unknown estimates', () => {
  const t = { id: 'example', external_id: 'X', depends_on: [], actual: 0, stage: 'queued', due_on: '2026-12-25' };
  compute([t], '2026-12-25');
  assert.equal(t.overdue, false);
  assert.equal(summary([t]).low, null);
  compute([t], '2026-12-26');
  assert.equal(t.overdue, true);
  t.archived = true;
  compute([t], '2026-12-26');
  assert.equal(summary([t]).percent, null);
});
test('one-volume pilot, independent recheck, budget rollup and four-export gate', async () => {
  const document = {
    ...fixture,
    backlog_key: 'pilot',
    tasks: fixture.tasks
      .filter((t) => ['NM10', 'NM12'].includes(t.external_id))
      .map((t) => ({ ...t, depends_on: [] })),
  };
  const { token } = await call('admin', '/import/preview', { document });
  await call('admin', '/import/confirm', { document, token });
  const parents = (await call('admin', '?backlog=pilot')).rows;
  for (const parent of parents) {
    const code = parent.external_id,
      child = code + '-PILOT';
    all[code] = parent.id;
    const b = {
      external_id: child,
      title: 'Test pilot',
      parent_id: parent.id,
      version: parent.version,
      volumes: ['Synthetic pilot'],
      approval: 'Synthetic approval',
    };
    await call('admin', '', { ...b, volumes: ['A', 'B'] }, 400);
    const saved = await call('admin', '', b);
    all[child] = saved.id;
    await call('admin', '', { ...b, version: b.version + 1, external_id: child + '2', volumes: ['B'] }, 400);
    await assign(code);
    await assign(child);
    await act(child, 'intern', 'start');
    const proof = { output: 'Test coverage', result: 'All checked' };
    if (code === 'NM12') await act(child, 'intern', 'submit', proof, 400);
    await act(child, 'intern', 'submit', {
      ...proof,
      exports: ['single-sided', 'mirrored', 'cutting proof', 'digital'],
    });
    if (code === 'NM10') await act(child, 'reviewer', 'accept', {}, 400);
    await act(child, 'reviewer', 'accept', { recheck: 'Synthetic comparison complete' });
    await act(code, 'intern', 'start');
    await act(code, 'intern', 'submit', proof, 400);
    const load = (await call('admin', '/workload')).people.find((p) => p.id === users.intern);
    assert.ok(!load.assignments.some((a) => a.id === parent.id));
  }
  const stats = (await call('admin', '?backlog=pilot')).totals;
  assert.equal(stats.total, 2);
  assert.equal(stats.low, 488);
  assert.equal(stats.high, 976);
  assert.equal(stats.done, 0);
});
test('task editing, blocker and verification follow-up, parking, checklist and CSV safety', async () => {
  const created = await call('lead', '', {
    ...fixture.tasks[1],
    external_id: 'CUSTOM-1',
    title: '=NOT_A_FORMULA',
  });
  all.custom = created.id;
  const exported = await request(f.app)
    .get(base + '/export')
    .set('Authorization', 'Bearer ' + f.tokens.lead)
    .expect(200);
  assert.ok(exported.text.includes("'=NOT_A_FORMULA"));
  assert.ok(!exported.text.includes('NX01'));
  await call(
    'lead',
    '/' + created.id,
    { version: created.version, reason: 'Defined brief', plan: { scope: 'Test sample' } },
    200,
    'patch'
  );
  await act('custom', 'lead', 'park', { reason: 'Pause' });
  await act('custom', 'lead', 'reactivate', { reason: 'Ready' });
  await assign('custom');
  await act('custom', 'intern', 'start');
  const check_on = (await call('admin')).settings.today;
  await act('custom', 'intern', 'block', { reason: 'Waiting on tool', responsible: users.intern, check_on });
  assert.equal((await get('custom')).status, 'blocked');
  await act('custom', 'intern', 'start');
  await act('custom', 'intern', 'check', { label: 'Confirm' });
  const submission = {
    outcome: 'failed',
    output: 'Found problem',
    result: 'See logs',
    severity: 'high',
    reproduction: 'Offline retry',
  };
  await act('custom', 'intern', 'submit', submission, 400);
  await act('custom', 'intern', 'check', { item: (await get('custom')).checklist[0].id });
  await act('custom', 'intern', 'submit', submission, 400);
  await act('custom', 'intern', 'submit', { ...submission, follow_up: 'MP02' });
  await act('custom', 'reviewer', 'accept');
  assert.equal((await get('MP02')).valid, false);
});
test('mounted SuperAdmin router uses actual sessions and checks company membership on every request', async () => {
  const { createApp } = require('../../src/app');
  const app = createApp();
  await request(app).get(base).expect(401);
  const token = (await f.login('intern')).session.access_token;
  await request(app)
    .get(base + '?mine=1')
    .set('Authorization', 'Bearer ' + token)
    .expect(200);
  await request(app)
    .get('/api/super-admin/payroll/employees')
    .set('Authorization', 'Bearer ' + token)
    .expect(403);
  await f.sql`DELETE FROM collaboration_organization_members WHERE user_id=${users.intern}`;
  await request(app)
    .get(base)
    .set('Authorization', 'Bearer ' + token)
    .expect(403);
  await f.sql`INSERT INTO collaboration_organization_members(organization_id,user_id) VALUES(${f.org},${users.intern})`;
});
test('list assignment restricts owners by scope and allows planning a parked task without starting it', async () => {
  const task = async (name) => (await call(name, '?q=SI26')).rows.find((t) => t.external_id === 'SI26');
  await call('admin', '/access', {
    user_id: users.unrelated, workforce: 'employee', products: ['Medical POS'], teams: [],
  });
  const parked = await task('admin');
  assert.equal(parked.stage, 'parked');
  assert.ok(!parked.available_owner_ids.includes(users.unrelated));
  const preview = (changes) => call('admin', '/assign/preview', {
    rows: [{ id: parked.id, version: parked.version, owner_id: users.intern, ...changes }],
  });
  assert.ok((await preview({ owner_id: users.unrelated })).rows[0].errors.length);
  assert.ok((await preview({ reviewer_id: users.reviewer })).rows[0].errors.length);
  await assign('SI26', 'intern', null);
  const assigned = await task('admin');
  assert.equal(assigned.active, false);
  assert.equal(assigned.owner_id, users.intern);
  assert.ok(!assigned.available_owner_ids.includes(users.intern));
  assert.equal((await task('intern')).available_owner_ids, undefined);
  await act('SI26', 'intern', 'start', {}, 403);
  await assign('SI26', 'employee', null);
  const changed = await task('admin');
  assert.equal(changed.owner_id, users.employee);
  assert.equal(changed.stage, 'parked');
  assert.equal(await task('intern'), undefined);
  await act('SI26', 'admin', 'archive', { reason: 'Test archive' });
  assert.equal((await task('admin')).available_owner_ids, undefined);
  await act('SI26', 'admin', 'restore', { reason: 'Restore fixture' });
});
test('account grants, exact capacity period, historical contributors, stale writes and deadline deduplication', async () => {
  await call('admin', '/access', {
    user_id: users.employee,
    workforce: 'employee',
    team: 'QA',
    teams: ['QA'],
    products: ['Medical POS'],
  });
  const { today } = (await call('admin')).settings;
  await call('admin', '/access', { user_id: users.employee, start: today, end: today, capacity: 8 });
  await assign('MP01', 'employee', 'reviewer', 'admin', { due_on: today, collaborators: [users.intern] });
  const load = await call('admin', '/workload?start=' + today + '&end=' + today);
  assert.equal(load.people.find((p) => p.id === users.employee).available, 3);
  await call('employee', '/reminders', {});
  await call('employee', '/reminders', {});
  assert.equal(
    (await f.sql`SELECT count(*)::int n FROM superadmin_notification_events WHERE kind='task.due'`)[0].n,
    1
  );
  const current = await get('MP01');
  const race = await Promise.all(
    [1, 2].map(() =>
      request(f.app)
        .post(base + '/' + current.id + '/action')
        .set('Authorization', 'Bearer ' + f.tokens.employee)
        .send({ version: current.version, action: 'start' })
    )
  );
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  await act('MP01', 'intern', 'progress', { completed: 'Sampled', next: 'Verify' });
  await f.sql`INSERT INTO internal_user_permission_overrides(user_id,permission,effect) VALUES(${users.intern},'tasks.review','GRANT')`;
  const t = await get('MP01');
  const bad = await call('admin', '/assign/preview', {
    rows: [
      { id: t.id, version: t.version, owner_id: users.employee, reviewer_id: users.intern, collaborators: [] },
    ],
  });
  assert.ok(bad.rows[0].errors.includes('Reviewer must be eligible and independent'));
  await f.sql`DELETE FROM internal_user_permission_overrides WHERE user_id=${users.intern} AND permission='tasks.review'`;
});
test('disposable rollback removes only the untouched batch and preserves prior tasks', async () => {
  const document = { ...fixture, backlog_key: 'recovery', tasks: [fixture.tasks[1], fixture.tasks[2]] };
  const { token } = await call('admin', '/import/preview', { document });
  const { batch } = await call('admin', '/import/confirm', { document, token });
  await call('admin', '/import/rollback', { batch, reason: 'Test recovery' });
  assert.equal((await call('admin', '?backlog=recovery')).count, 0);
  assert.ok(await get('MP02'));
});
