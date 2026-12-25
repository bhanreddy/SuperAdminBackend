const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setup } = require('./fixture');
let f;
test.before(async () => {
  f = await setup();
  await f.seed();
});
test.after(async () => f?.close());
async function team(method, suffix, body, status = 200, actor = 'admin') {
  const api = request(f.listener);
  const result = await api[method]('/api/super-admin/users' + suffix)
    .set('Authorization', 'Bearer ' + f.tokens[actor])
    .send(body);
  assert.equal(result.status, status, result.body.error);
  return result.body.data;
}
function create(name, role, manager, extra = {}, status = 201) {
  return team(
    'post',
    '',
    {
      full_name: 'Test ' + name,
      employee_id: 'TEST-' + name,
      email: name + '@example.invalid',
      role,
      manager_id: manager,
      password: f.pass,
      ...extra,
    },
    status
  );
}
test('technical onboarding, hierarchy, sign-in and scoped assignment work without school access', async () => {
  const lead = await create('tech', 'TECHNICAL_MANAGER', f.users.admin);
  const intern = await create('mobile', 'TECHNICAL_INTERN', lead.id, { job_title: 'Mobile Intern' });
  const dev = await create('backend', 'SOFTWARE_ENGINEER', lead.id, { job_title: 'Backend Engineer' });
  const tree = (await team('get', '/hierarchy')).hierarchy.find((t) => t.manager.id === lead.id);
  assert.deepEqual(tree.executives.map((u) => u.job_title).sort(), ['Backend Engineer', 'Mobile Intern']);
  assert.equal(dev.territory, null);
  assert.equal(intern.manager_id, lead.id);
  for (const account of ['tech', 'mobile', 'backend']) {
    const login = await f.login(account);
    assert.deepEqual(login.assignedSchools, []);
    assert.equal((await f.call(account)).count, 0);
    await team('get', '', undefined, 403, account);
  }
  const access = { workforce: 'intern', products: ['Medical POS'], team: 'Engineering', teams: [] };
  await f.call('tech', '/access', { ...access, user_id: intern.id }, 403);
  await f.call('admin', '/access', { ...access, user_id: intern.id });
  await f.call('admin', '/access', { ...access, user_id: lead.id, workforce: 'employee' });
  const scoped = await f.call('tech', '?size=100');
  assert.ok(scoped.rows.every((t) => t.product === 'Medical POS'));
  const mp02 = scoped.rows.find((t) => t.external_id === 'MP02');
  const rows = [{ id: mp02.id, version: mp02.version, owner_id: intern.id, reviewer_id: lead.id }];
  const preview = await f.call('tech', '/assign/preview', { rows });
  assert.deepEqual(preview.rows[0].errors, []);
  await f.call('tech', '/assign/confirm', { rows, token: preview.token });
  assert.equal((await f.call('mobile')).rows[0].external_id, 'MP02');
  assert.equal((await f.call('backend')).count, 0);
  await team('patch', '/' + lead.id, { role: 'SOFTWARE_ENGINEER' }, 400);
  await team('post', '/' + intern.id + '/schools', { school_ids: [1] }, 400);
});
test('technical reporting rejects sales managers, missing managers and stale territory', async () => {
  const sales = await create('salesboss', 'SALES_MANAGER', f.users.admin);
  await create('bad1', 'TECHNICAL_INTERN', sales.id, {}, 400);
  await create('bad2', 'SOFTWARE_ENGINEER', null, {}, 400);
  await create('bad3', 'TECHNICAL_MANAGER', f.users.admin, { territory: 'West' }, 400);
  const deployment = await create('release', 'DEPLOYMENT_MANAGER', f.users.admin);
  assert.equal((await create('qa', 'QA', deployment.id)).manager_id, deployment.id);
  const rep = await create('salesperson', 'SALES_EXECUTIVE', sales.id, { territory: 'West' });
  assert.equal(rep.territory, 'West');
  await team('patch', '/' + rep.id, { role: 'SOFTWARE_ENGINEER' }, 400);
  const edited = await team('patch', '/' + rep.id, {
    role: 'SOFTWARE_ENGINEER',
    manager_id: f.users.admin,
    job_title: 'Data Engineer',
  });
  assert.equal(edited.territory, null);
  assert.equal(edited.job_title, 'Data Engineer');
  await f.login('salesperson');
  assert.equal((await f.call('salesperson')).count, 0);
});

test('Team Management assigns original intern briefs only, with live access, load and retry checks', async () => {
  const person = await create('newintern', 'TECHNICAL_INTERN', f.users.admin, { job_title: 'Mobile Intern' });
  const id = person.id;
  const list = '/intern-options/' + id;
  const options = (actor = 'admin') => f.call(actor, list);
  await f.call('intern', list, undefined, 403);
  await f.call('admin', '/intern-options/' + f.users.employee, undefined, 404);
  const first = await options();
  const fixture = require('../../src/data/NexSyrus_SuperAdmin_Tasks.json');
  assert.deepEqual(
    first.rows.map((t) => t.external_id).sort(),
    fixture.tasks
      .filter((t) => t.workforce === 'intern')
      .map((t) => t.external_id)
      .sort()
  );
  assert.equal(first.rows.length, 38);
  assert.ok(first.rows.every((t) => t.unavailable));
  const access = {
    user_id: id,
    workforce: 'intern',
    products: ['SchoolIMS', 'NexMaxx'],
    teams: [],
    team: 'Mobile',
  };
  await f.call('admin', '/access', access);
  const { rows } = await options();
  const get = (code) => rows.find((t) => t.external_id === code);
  assert.match(get('MP01').unavailable, /Needs access/);
  assert.ok(get('SI23').unavailable);
  assert.equal(get('SI19').unavailable, null);
  assert.equal(get('NM17').status, 'waiting');
  assert.ok(get('SI19').reviewer_ids.includes(f.users.reviewer));
  assert.ok(!get('SI19').reviewer_ids.includes(id));
  await f.call('lead', list, undefined, 404);
  const input = (t) => ({ id: t.id, version: t.version, owner_id: id, reviewer_id: f.users.reviewer });
  const payload = { intern_id: id, rows: [input(get('SI19')), input(get('NM17'))] };
  const preview = (b, status = 200) => f.call('admin', '/assign/preview', b, status);
  await preview({ ...payload, rows: [{ ...input(get('SI19')), owner_id: f.users.intern }] }, 400);
  const employee = (await f.call('admin', '?workforce=employee')).rows[0];
  await preview({ ...payload, rows: [input(employee)] }, 400);
  for (const code of ['MP01', 'SI23']) {
    const invalid = await preview({ ...payload, rows: [input(get(code))] });
    assert.ok(invalid.rows[0].errors.length);
    await f.call(
      'admin',
      '/assign/confirm',
      { intern_id: id, rows: [input(get(code))], token: invalid.token },
      422
    );
  }
  const before = await preview(payload);
  assert.match(before.rows[1].warnings.join(','), /prerequisites/);
  assert.equal((await f.call('newintern')).count, 0);
  await f.call('admin', '/access', { ...access, products: ['SchoolIMS'] });
  await f.call('admin', '/assign/confirm', { ...payload, token: before.token }, 409);
  assert.equal((await f.call('newintern')).count, 0);
  await f.call('admin', '/access', access);
  const p = await preview(payload);
  const confirm = { ...payload, token: p.token };
  const saved = await f.call('admin', '/assign/confirm', confirm);
  assert.deepEqual(await f.call('admin', '/assign/confirm', confirm), saved);
  assert.deepEqual((await f.call('newintern')).rows.map((t) => t.external_id).sort(), ['NM17', 'SI19']);
  assert.equal((await f.call('unrelated')).count, 0);
  const current = (await options()).rows.find((t) => t.external_id === 'SI19');
  assert.match(current.unavailable, /Already assigned/);
  const other = await create('secondmobile', 'TECHNICAL_INTERN', f.users.admin);
  await f.call('admin', '/access', { ...access, user_id: other.id });
  const blocked = await preview({ intern_id: other.id, rows: [{ ...input(current), owner_id: other.id }] });
  assert.ok(blocked.rows[0].errors.includes('Already assigned'));
  const scoped = await options('admin');
  assert.ok(scoped.rows.every((t) => !t.parent_id && t.workforce === 'intern'));
  await f.call('admin', '/access', {
    ...access,
    user_id: f.users.lead,
    workforce: 'employee',
    products: ['SchoolIMS'],
  });
  const subset = await options('lead');
  assert.ok(subset.rows.length && subset.rows.every((t) => t.product === 'SchoolIMS'));
});

test('engineers and leads can receive only the original employee briefs in Team Management', async () => {
  const lead = await create('englead', 'TECHNICAL_MANAGER', f.users.admin, { job_title: 'Mobile Lead' });
  const engineer = await create('engdev', 'SOFTWARE_ENGINEER', lead.id, { job_title: 'Backend Engineer' });
  const intern = await create('engintern', 'TECHNICAL_INTERN', lead.id);
  const options = (id, actor = 'admin') => f.call(actor, '/employee-options/' + id);
  await f.call('admin', '/intern-options/' + engineer.id, undefined, 404);
  await f.call('admin', '/employee-options/' + intern.id, undefined, 404);
  await f.call('engdev', '/employee-options/' + engineer.id, undefined, 403);
  assert.ok((await options(lead.id)).rows.every((t) => t.unavailable));
  const access = async (id, products, workforce = 'employee') =>
    f.call('admin', '/access', { user_id: id, workforce, team: 'Engineering', teams: [], products });
  await access(lead.id, ['SchoolIMS']);
  await access(engineer.id, ['SchoolIMS', 'NexSyrus'], 'intern');
  assert.ok((await options(engineer.id)).rows.every((t) => t.unavailable));
  await access(engineer.id, ['SchoolIMS', 'NexSyrus']);
  const list = await options(engineer.id);
  const fixture = require('../../src/data/NexSyrus_SuperAdmin_Tasks.json');
  const expected = fixture.tasks.filter((t) => t.workforce === 'employee');
  assert.equal(list.rows.length, 43);
  assert.deepEqual(list.rows.map((t) => t.external_id).sort(), expected.map((t) => t.external_id).sort());
  const find = (key) => list.rows.find((t) => t.external_id === key);
  assert.match(find('MP03').unavailable, /Needs access/);
  assert.ok(find('SI22').unavailable);
  assert.ok(!find('SI02').unavailable);
  assert.ok(find('SI02').reviewer_ids.includes(lead.id));
  assert.ok(!find('NX08').reviewer_ids.includes(lead.id));
  assert.ok(!(await options(lead.id)).rows.some((t) => t.reviewer_ids.includes(lead.id)));
  const scoped = await options(engineer.id, 'englead');
  assert.ok(scoped.rows.length && scoped.rows.every((t) => t.product === 'SchoolIMS'));
  const input = (t, owner = engineer.id, reviewer = f.users.reviewer) => ({
    id: t.id,
    version: t.version,
    owner_id: owner,
    reviewer_id: reviewer,
  });
  const payload = { employee_id: engineer.id, rows: [input(find('SI02')), input(find('NX02'))] };
  const preview = (body, status = 200) => f.call('admin', '/assign/preview', body, status);
  await preview({ ...payload, intern_id: intern.id }, 400);
  await preview({ ...payload, employee_id: intern.id }, 404);
  await preview({ ...payload, employee_id: lead.id }, 400);
  const internTask = (await f.call('admin', '?workforce=intern')).rows[0];
  await preview({ ...payload, rows: [input(internTask)] }, 400);
  const invalid = await preview({ employee_id: lead.id, rows: [input(find('SI01'), lead.id, lead.id)] });
  assert.match(invalid.rows[0].errors.join(','), /independent/);
  const p = await preview(payload);
  assert.ok(p.rows.every((r) => !r.errors.length));
  assert.equal(p.rows[0].load.totalAfter, 38);
  assert.ok(p.rows[1].warnings.includes('Waiting on prerequisites'));
  await access(engineer.id, ['SchoolIMS']);
  await f.call('admin', '/assign/confirm', { ...payload, token: p.token }, 409);
  assert.equal((await f.call('engdev')).count, 0);
  await access(engineer.id, ['SchoolIMS', 'NexSyrus']);
  const confirmation = { ...payload, token: (await preview(payload)).token };
  const assigned = await f.call('admin', '/assign/confirm', confirmation);
  assert.deepEqual(await f.call('admin', '/assign/confirm', confirmation), assigned);
  assert.equal((await f.call('engdev')).count, 2);
  assert.match(
    (await options(lead.id)).rows.find((t) => t.external_id === 'SI02').unavailable,
    /Already assigned/
  );
  const toLead = { employee_id: lead.id, rows: [input(find('SI01'), lead.id)] };
  const check = await preview(toLead);
  await f.call('admin', '/assign/confirm', { ...toLead, token: check.token });
  assert.equal((await f.call('englead', '?mine=1')).rows[0].external_id, 'SI01');
  await f.call('engdev', '/' + find('SI01').id, undefined, 404);
});

test('QA, deployment and technical support can receive employee briefs within their product scope', async () => {
  const qa = await create('qa-automation', 'QA', f.users.admin);
  const deploy = await create('build-release', 'DEPLOYMENT_MANAGER', f.users.admin);
  const support = await create('application-support', 'TECHNICAL_SUPPORT', f.users.admin);
  const cases = [['qa-automation', qa], ['build-release', deploy], ['application-support', support]];
  for (const [name, account] of cases) {
    assert.equal((await f.call(name)).count, 0);
    await f.call('admin', '/access', {
      user_id: account.id, workforce: 'employee', products: ['SchoolIMS'], teams: [], team: 'Engineering',
    });
  }

  for (const [name, account] of cases) {
    const { rows } = await f.call('admin', '/employee-options/' + account.id);
    assert.ok(rows.some((task) => task.product !== 'SchoolIMS' && task.unavailable));
    const task = rows.find((row) => row.product === 'SchoolIMS' && !row.unavailable);
    assert.ok(task, name + ' can receive a SchoolIMS task');
    const reviewer = account.id === qa.id ? f.users.reviewer : qa.id;
    const input = {
      employee_id: account.id,
      rows: [{ id: task.id, version: task.version, owner_id: account.id, reviewer_id: reviewer }],
    };
    const preview = await f.call('admin', '/assign/preview', input);
    assert.deepEqual(preview.rows[0].errors, []);
    await f.call('admin', '/assign/confirm', { ...input, token: preview.token });
    const mine = await f.call(name, '?mine=1');
    assert.deepEqual(mine.rows.map((row) => row.id), [task.id]);
    await f.call(name, '/workload', undefined, 403);
    if (reviewer === qa.id) assert.equal((await f.call('qa-automation', '/' + task.id)).review, true);
  }
});
