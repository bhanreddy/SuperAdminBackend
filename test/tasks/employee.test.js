const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./fixture');
const fixture = require('../../src/data/NexSyrus_SuperAdmin_Tasks.json');

test('reviewed upgrade of the 43 employee briefs preserves live work and rolls back cleanly', async (t) => {
  const f = await setup();
  t.after(() => f.close());
  const { call, users } = f;
  // In the first snapshot employee descriptions repeated the acceptance text.
  const document = structuredClone(fixture);
  for (const row of document.tasks.filter((t) => t.workforce === 'employee')) {
    Object.assign(row, {
      description: row.acceptance,
      scope: null,
      expected_output: null,
      hours_low: null,
      hours_high: null,
    });
  }
  const old = await call('admin', '/import/preview', { document });
  await call('admin', '/import/confirm', { document, token: old.token });
  const list = await call('admin', '?size=100');
  const employee = list.rows.find((r) => r.external_id === 'SI02');
  const intern = list.rows.find((r) => r.external_id === 'MP02');
  const rows = [employee, intern].map((r) => ({
    id: r.id,
    version: r.version,
    owner_id: users[r.workforce],
    reviewer_id: users.reviewer,
    due_on: list.settings.today,
  }));
  const preview = await call('admin', '/assign/preview', { rows });
  await call('admin', '/assign/confirm', { rows, token: preview.token });
  const detail = () => call('employee', '/' + employee.id);
  await call('employee', '/' + employee.id + '/action', {
    version: (await detail()).version,
    action: 'start',
  });
  await call('employee', '/' + employee.id + '/action', {
    version: (await detail()).version,
    action: 'progress',
    completed: 'Role matrix',
    next: 'Run test cases',
    effort: 3,
    remaining: 7,
  });
  const internBefore = await call('intern', '/' + intern.id);
  const before = await detail();
  const upgrade = await call('admin', '/import/preview', {});
  assert.deepEqual(upgrade.counts, { create: 0, unchanged: 38, conflict: 43, invalid: 0 });
  assert.ok(upgrade.rows.filter((r) => r.status === 'conflict').every((r) => r.workforce === 'employee'));
  await call('admin', '/import/confirm', { token: upgrade.token }, 400);
  const result = await call('admin', '/import/confirm', {
    token: upgrade.token,
    reason: 'Reviewed updated employee scope and estimates',
  });
  const after = await detail();
  for (const key of [
    'id',
    'owner_id',
    'reviewer_id',
    'due_on',
    'actual',
    'open_hours',
    'next_step',
    'stage',
    'depends_on',
  ])
    assert.deepEqual(after[key], before[key], key);
  assert.equal(after.stage, 'in_progress');
  assert.equal(after.actual, 3);
  assert.equal(after.open_hours, 7);
  assert.deepEqual([after.hours_low, after.hours_high], [12, 20]);
  assert.deepEqual(await call('intern', '/' + intern.id), internBefore);
  assert.equal((await call('admin', '/import/preview', {})).counts.unchanged, 81);
  await call('admin', '/import/rollback', { batch: result.batch, reason: 'Verify upgrade recovery' });
  assert.equal((await detail()).hours_low, null);
  assert.equal((await detail()).owner_id, users.employee);
  assert.equal((await detail()).actual, 3);
  assert.deepEqual((await call('admin', '/import/preview', {})).counts, upgrade.counts);
});
