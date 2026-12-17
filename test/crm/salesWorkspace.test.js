const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const postgres = require('postgres');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
async function database(t) {
  const db = new PGlite();
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 15 });
  await server.start();
  const url = `postgres://postgres:postgres@127.0.0.1:${server.server.address().port}/postgres`;
  const sql = postgres(url, { max: 1, ssl: false, onnotice: () => {} });
  t.after(async () => {
    await sql.end({ timeout: 2 });
    await server.stop();
    await db.close();
  });
  return { url, sql };
}
test('SchoolIMS rep, manager and founder work through one deal with one visit, approval and retry', async (t) => {
  const crm = await database(t),
    school = await database(t),
    db = crm.sql,
    dir = school.sql;
  Object.assign(process.env, {
    CRM_DATABASE_URL: crm.url,
    SCHOOL_DATABASE_URL: school.url,
    CRM_FEATURE_PILOT_WRITE: 'true',
    SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9',
    SCHOOL_SUPABASE_ANON_KEY: 'test',
    SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'test',
    SCHOOL_SUPABASE_JWT_SECRET: 'fake-sales-secret',
  });
  await db.unsafe('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;');
  await require('../../src/db/applyCrmMigrations').applyCrmMigrations(crm.url);
  const { salesAccess } = require('../../src/services/crm/salesAccess');
  const { list, detail } = require('../../src/services/crm/salesWorkspace');
  const { performance, targets } = require('../../src/services/crm/salesPerformance');
  const { runCommand, capture } = require('../../src/services/crm/salesCommands');
  const field = require('../../src/services/crm/fieldVisits');
  const { priceQuote } = require('../../src/services/crm/salesQuotes');
  const manager = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    founder = randomUUID();
  await dir.unsafe(`CREATE TABLE internal_users(id uuid PRIMARY KEY,full_name text,email text,role text,manager_id uuid,auth_user_id uuid,status text DEFAULT 'ACTIVE');
    CREATE TABLE superadmin_notification_events(source_key text PRIMARY KEY,channel text,kind text,title text,audience jsonb,action_path text);
    CREATE TABLE internal_user_schools(user_id uuid, school_id integer, assigned_by uuid,PRIMARY KEY(user_id,school_id));
    CREATE TABLE clusters(cluster_id text,status text); INSERT INTO clusters VALUES ('test','active');`);
  await db`INSERT INTO crm_directory_refreshes(cluster_id,status,last_success_at) VALUES ('test','OK',now())`;
  await dir`INSERT INTO internal_users(id,full_name,role,manager_id) VALUES
    (${manager},'Manager','SALES_MANAGER',null),(${a},'Rep A','SALES_EXECUTIVE',${manager}),(${b},'Rep B','SALES_EXECUTIVE',null)`;
  const access = (id, role) =>
    salesAccess(
      db,
      dir,
      { id, role, fullName: role, isFounder: id === founder },
      { id, isSuperAdmin: id === founder }
    );
  const rep = await access(a, 'SALES_EXECUTIVE'),
    other = await access(b, 'SALES_EXECUTIVE'),
    team = await access(manager, 'SALES_MANAGER');
  const boss = await access(founder, 'FOUNDER');
  const future = new Date(Date.now() + 86400000).toISOString();
  const input = {
    name: 'Cedar Grove Academy',
    phone: '9876543210',
    city: 'Hyderabad',
    due_at: future,
    title: 'Call',
  };
  const { id } = await capture(db, dir, rep, input);
  await assert.rejects(capture(db, dir, rep, input), { code: 'DUPLICATE_REVIEW' });
  assert.equal((await list(db, other, {})).total, 0);
  assert.equal((await list(db, team, {})).total, 1);
  await assert.rejects(detail(db, other, id), { code: 'NOT_FOUND' });
  const get = () => detail(db, rep, id);
  let schoolRow;
  let creates = 0;
  const services = {
    inspect: async (raw) => {
      const { normalizeDossier, evaluateDossier } = require('../../src/services/schoolIntakeIntelligence');
      const dossier = normalizeDossier(raw);
      return {
        dossier,
        intelligence: evaluateDossier({
          dossier,
          cluster: { cluster_id: 'test', label: 'Sandbox', school_count: 0, max_schools: 10 },
        }),
      };
    },
    provisioner: {
      reserveCapacity: async () => ({ cluster_id: 'test' }),
      findByCorrelation: async () => schoolRow,
      createSchool: async () => {
        creates++;
        schoolRow = { id: 81, cluster_id: 'test' };
        return schoolRow;
      },
      createFirstAdmin: async (c, s, admin) => ({ ok: Boolean(admin.password && admin.dob) }),
      seedDefaults: async () => ({ ok: false, error: 'retry' }),
    },
  };
  const act = async (action, body = {}, who = rep) =>
    runCommand(db, dir, who, id, { expected_version: (await get()).lead.version, action, ...body }, services);
  const before = await get();
  const remind = require('../../src/services/notifications/crmBridge').createSalesReminderBridge(dir, db);
  await db`UPDATE crm_tasks SET due_at=now()-interval '1 minute' WHERE id=${before.lead.next}`;
  assert.equal(await remind(), 1);
  assert.equal(await remind(), 0);
  const [notification] = await dir`SELECT * FROM superadmin_notification_events`;
  assert.deepEqual(notification.audience.user_ids, [a]);
  assert.equal(notification.action_path, '/sales/deal/' + id);
  assert.equal(notification.title.includes(input.name), false);
  const { callbacks, editCallback } = require('../../src/services/crm/salesFollowups');
  await db`INSERT INTO sales_followups(account_id,executive_id,action,due_at) VALUES (${before.lead.account_id},${a},'Original field call',now())`;
  assert.equal((await callbacks(db, other)).length, 0);
  const [callback] = await callbacks(db, rep);
  assert.equal(callback.candidate, id);
  await editCallback(db, rep, callback.id, { ...callback, action: 'LINK' });
  assert.equal((await callbacks(db, rep)).length, 0);
  await assert.rejects(editCallback(db, rep, callback.id, { ...callback, action: 'LINK' }));
  const original = (await get()).tasks.find((t) => t.title === 'Original field call');
  await act('complete', { task_id: original.id, task_version: original.row_version });
  const scope = { kind: 'owner', actor: { id: a }, founderId: a };
  const visit = await field.checkIn(db, scope, {
    school_account_id: before.lead.account_id,
    remote_reason: 'GPS denied',
    client_key: 'visit-replay-test',
  });
  const form = {
    visit_form: { outcome: 'DEMO', next_action: 'PROPOSAL', followup_date: field.kolkataDate(1) },
  };
  await field.completeVisit(db, scope, visit.id, form);
  await field.completeVisit(db, scope, visit.id, form);
  const saved = await get();
  assert.equal(saved.lead.stage, 'CONTACTED');
  assert.equal(saved.activities.filter((x) => x.activity_type === 'VISIT').length, 1);
  assert.equal(saved.demos[0].booked, false);
  assert.equal(saved.demos.filter((x) => x.status === 'COMPLETED').length, 1);
  const [follow] = await field.listFollowups(db, scope);
  assert.equal(follow.crm_task_id, saved.lead.next);
  await assert.rejects(act('stage', { expected_version: before.lead.version, stage: 'QUALIFIED' }), {
    code: 'VERSION_CONFLICT',
  });
  await act('complete', {
    task_id: follow.crm_task_id,
    task_version: 1,
    title: 'Book review',
    due_at: future,
  });
  assert.equal((await field.listFollowups(db, scope)).length, 0);
  await act('contact', {
    name: 'Example Principal',
    role: 'Principal',
    phone: '9888877777',
    decision_maker: true,
    channel: 'PHONE',
  });
  assert.equal(
    (await get()).contacts.some((c) => c.is_decision_maker),
    true
  );
  await act('activity', { type: 'CALL', result: 'NO_ANSWER', note: 'Try again tomorrow' });
  await act('coach', { note: 'Review migration options' }, team);
  await act('demo', { due_at: future, location: 'Conference room', note: 'School demo' });
  assert.equal((await list(db, rep, { view: 'demos' })).total, 1);
  const planned = (await get()).demos.find((d) => d.status === 'SCHEDULED');
  await act('reschedule_demo', {
    demo_id: planned.id,
    due_at: new Date(Date.now() + 172800000).toISOString(),
    note: 'Principal travelling',
  });
  await act('finish_demo', { demo_id: planned.id, status: 'NO_SHOW', note: 'No attendees' });
  assert.equal((await list(db, rep, { view: 'demos' })).total, 0);
  assert.equal((await get()).lead.stage, 'CONTACTED');
  await act('stage', { stage: 'QUALIFIED' });
  assert.equal((await get()).lead.stage, 'DEMO');
  assert.equal((await get()).history.filter((h) => h.to_code === 'DEMO').length, 1);
  await act('stage', { stage: 'DEMO' });
  await act('profile', {
    priority: 'HIGH',
    confidence: 'COMMIT',
    value: '126000',
    expected_close: field.kolkataDate(1),
  });
  const quote = {
    contact: 'rep@example.org',
    plan: 'Premium',
    plan_version: 2,
    students: 500,
    validity_date: field.kolkataDate(10),
  };
  assert.equal(priceQuote(quote).total, 126000);
  for (const [plan, rate] of [
    ['Core', 15],
    ['Premium', 21],
    ['Elite', 24],
  ]) {
    assert.equal(priceQuote({ ...quote, plan }).rate, rate);
  }
  assert.throws(() => priceQuote({ ...quote, plan: 'Standard' }));
  await act('quote', { ...quote, discount: 10, total: 1 });
  const v = (await get()).proposals[0];
  assert.equal(Number(v.amount), 113400);
  assert.equal(v.snapshot.plan, 'Premium');
  assert.equal(v.snapshot.plan_version, 2);
  await assert.rejects(
    db`UPDATE crm_sales_quotes SET snapshot='{}' WHERE version_id=${v.version_id}`,
    /new quote version/
  );
  const send = { version_id: v.version_id, status: 'SENT' };
  await assert.rejects(act('quote_status', send), { code: 'APPROVAL_REQUIRED' });
  await assert.rejects(act('review_quote', { ...send, decision: 'APPROVED' }, team), {
    code: 'SCOPE_DENIED',
  });
  assert.equal((await list(db, boss, { view: 'quotes' })).total, 1);
  await act('review_quote', { ...send, decision: 'APPROVED' }, boss);
  await act('quote_status', send);
  assert.equal((await get()).lead.stage, 'PROPOSAL');
  await act('stage', { stage: 'PROPOSAL' });
  assert.equal((await get()).history.filter((h) => h.to_code === 'PROPOSAL').length, 1);
  const pilot = async (transition) => {
    const pilot = (await get()).pilots[0];
    await act('pilot', {
      transition,
      pilot_id: pilot?.id,
      pilot_version: pilot?.row_version,
      key: 'demo-pilot-key-' + transition,
      start: future,
      end: new Date(Date.now() + 172800000).toISOString(),
      criteria: 'Review with bursar',
      objective: 'Staff training',
      note: 'Reviewed with staff',
    });
  };
  await pilot('PLAN');
  await pilot('START');
  assert.equal((await list(db, rep, { view: 'pilots' })).total, 1);
  await pilot('COMPLETE');
  await act('quote_status', { ...send, status: 'ACCEPTED', note: 'Principal signed' });
  await act('submit', {
    outcome: 'WON',
    evidence: 'Signed contract',
    dossier: {
      admin_first_name: 'Admin',
      admin_last_name: 'User',
      admin_email: 'admin@example.org',
      admin_gender_id: 1,
      admin_dob: '1993-03-01',
      code: 'CGA',
    },
  });
  assert.equal((await detail(db, team, id)).reviews[0].dossier, null);
  assert.equal((await detail(db, boss, id)).reviews[0].dossier.name, input.name);
  const request = { review_id: (await get()).reviews[0].id, decision: 'APPROVED' };
  await assert.rejects(
    require('../../src/services/crm/salesCrm').closeLead(
      db,
      { actor: boss.actor, kind: 'platform', canWrite: true },
      id,
      { expected_version: (await get()).lead.version, outcome: 'LOST', reason_code: 'BUDGET' }
    ),
    { code: 'IN_REVIEW' }
  );
  assert.equal((await detail(db, team, id)).reviews[0].can_decide, false);
  assert.equal((await list(db, team, { view: 'team_reviews' })).total, 0);
  await assert.rejects(act('review', request, team), { code: 'SCOPE_DENIED' });
  await assert.rejects(act('review', request), { code: 'SCOPE_DENIED' });
  assert.equal((await act('review', request, boss)).status, 'FAILED');
  assert.equal((await get()).lead.outcome, 'WON');
  assert.equal((await list(db, boss, {})).total, 0);
  assert.equal((await list(db, boss, { view: 'failed' })).total, 1);
  services.provisioner.seedDefaults = async () => ({ ok: true });
  const done = await act('retry', request, boss);
  assert.equal(done.status, 'ONBOARDED', JSON.stringify(done));
  assert.equal(creates, 1);
  assert.ok(done.temporary_password);
  const [handoff] = await db`SELECT * FROM crm_onboarding_operations WHERE enquiry_id=${id}`;
  assert.equal(JSON.stringify(handoff).includes(done.temporary_password), false);
  await assert.rejects(act('retry', request, boss), { code: 'RETRY_BLOCKED' });
  assert.equal((await dir`SELECT user_id FROM internal_user_schools`)[0].user_id, a);
  assert.equal((await db`SELECT id FROM crm_closures WHERE enquiry_id=${id}`).length, 1);
  await targets(db, team, { owner_id: a, period: 'week', goals: { wins: 3 } });
  await assert.rejects(targets(db, team, { owner_id: b, period: 'week', goals: { wins: 3 } }));
  const score = (await performance(db, team, 'week')).team.find((r) => r.id === a);
  assert.equal(score.actual.wins, 1);
  assert.equal(score.actual.value, 113400);
  assert.equal(score.goals.wins, 3);
  const second = await capture(db, dir, rep, { ...input, name: 'Maple Leaf School', phone: '9000999981' });
  const next = () => detail(db, rep, second.id);
  const command = async (action, data = {}, who = rep) =>
    runCommand(
      db,
      dir,
      who,
      second.id,
      { action, expected_version: (await next()).lead.version, ...data },
      services
    );
  const nextId = (await next()).lead.next;
  const call = { type: 'CALL', result: 'NO_ANSWER', note: 'Will try a second time' };
  await command('activity', { ...call, next_step: { mode: 'keep', task_id: nextId } });
  assert.equal((await next()).lead.stage, 'NEW');
  await assert.rejects(command('stage', { stage: 'CONTACTED' }));
  await assert.rejects(
    command('activity', {
      ...call,
      result: 'CONNECTED',
      next_step: {
        mode: 'plan',
        task_id: randomUUID(),
        title: 'Discuss quote',
        due_at: future,
      },
    }),
    { code: 'VERSION_CONFLICT' }
  );
  assert.equal((await next()).milestones.contacted, false);
  await command('activity', {
    ...call,
    result: 'CONNECTED',
    next_step: {
      mode: 'plan',
      task_id: nextId,
      title: 'Discuss quote',
      due_at: future,
    },
  });
  const contacted = await next();
  assert.equal(contacted.lead.stage, 'CONTACTED');
  assert.notEqual(contacted.lead.next, nextId);
  assert.equal(contacted.tasks.find((t) => t.id === nextId).status, 'CANCELLED');
  await command('activity', {
    ...call,
    next_step: { mode: 'pause', reason: 'School closed', task_id: contacted.lead.next, due_at: future },
  });
  assert.equal((await next()).park.reason, 'School closed');
  await assert.rejects(command('activity', { ...call, next_step: { mode: 'keep' } }), {
    code: 'NEXT_ACTION_REQUIRED',
  });
  await command('activity', {
    ...call,
    next_step: { mode: 'plan', title: 'Share proposal', due_at: future },
  });
  // An old rep client still submits the former top-tier name without a version.
  await command('quote', { ...quote, plan_version: undefined });
  const first = (await next()).proposals[0];
  assert.equal(first.approval, 'STANDARD');
  assert.equal(first.snapshot.plan, 'Elite');
  assert.equal(first.snapshot.rate, 24);
  await command('quote_status', { version_id: first.version_id, status: 'SENT' });
  assert.equal((await next()).lead.stage, 'CONTACTED');
  assert.equal((await next()).milestones.sent, true);
  await command('demo', {
    due_at: future,
    note: 'Early demo',
    next_step: { mode: 'keep', task_id: (await next()).lead.next },
  });
  assert.equal((await next()).lead.stage, 'CONTACTED');
  await command('stage', { stage: 'QUALIFIED' });
  assert.equal((await next()).lead.stage, 'PROPOSAL');
  await command('quote', { ...quote, students: 701, custom_terms: 'Extra training' });
  const [revision, previous] = (await next()).proposals;
  assert.equal(revision.version_no, 2);
  assert.equal(revision.snapshot.plan, 'Premium');
  assert.equal(revision.snapshot.rate, 19);
  assert.equal(revision.proposal_number, first.proposal_number);
  assert.equal(revision.approval, 'PENDING');
  assert.equal(previous.status, 'WITHDRAWN');
  assert.equal(previous.snapshot.students, 500);
  await assert.rejects(
    command('quote_status', { version_id: previous.version_id, status: 'ACCEPTED', note: 'Superseded' })
  );
  await command(
    'review_quote',
    { version_id: revision.version_id, decision: 'REJECTED', note: 'Discuss training' },
    boss
  );
  await assert.rejects(command('quote_status', { version_id: revision.version_id, status: 'SENT' }), {
    code: 'APPROVAL_REQUIRED',
  });
  await command('submit', { outcome: 'LOST', reason_code: 'BUDGET', evidence: 'Principal deferred budget' });
  assert.equal((await list(db, team, { view: 'team_reviews' })).team_reviews, 1);
  assert.equal((await list(db, team, { view: 'team_reviews' })).rows[0].id, second.id);
  assert.equal((await list(db, rep, { view: 'team_reviews' })).total, 0);
  assert.equal((await detail(db, team, second.id)).reviews[0].can_decide, true);
  assert.equal((await next()).reviews[0].can_decide, false);
  await dir`UPDATE internal_users SET manager_id=NULL WHERE id=${a}`;
  const formerManager = await access(manager, 'SALES_MANAGER');
  assert.equal((await list(db, formerManager, { view: 'team_reviews' })).total, 0);
  await assert.rejects(
    command('review', { review_id: (await next()).reviews[0].id, decision: 'APPROVED' }, formerManager),
    { code: 'NOT_FOUND' }
  );
  await dir`UPDATE internal_users SET manager_id=${manager} WHERE id=${a}`;
  await command(
    'review',
    { review_id: (await next()).reviews[0].id, decision: 'CHANGES_REQUESTED', note: 'Verify funding' },
    team
  );
  assert.equal((await next()).lead.outcome, 'OPEN');
  await command('submit', { outcome: 'LOST', reason_code: 'BUDGET', evidence: 'Confirmed next year' });
  await command('review', { review_id: (await next()).reviews[0].id, decision: 'APPROVED' }, team);
  assert.equal((await list(db, team, { view: 'lost' })).total, 1);
  await assert.rejects(command('reopen', { note: 'Funding approved', due_at: future }, team), {
    code: 'SCOPE_DENIED',
  });
  await command('reopen', { note: 'Funding approved', due_at: future, title: 'Check budget' }, boss);
  const reopened = await next();
  assert.equal(reopened.lead.outcome, 'OPEN');
  const nextTask = reopened.tasks.find((t) => t.id === reopened.lead.next);
  await command('complete', {
    task_id: nextTask.id,
    task_version: nextTask.row_version,
    park: true,
    note: 'Revisit in May',
    due_at: future,
  });
  assert.equal((await list(db, rep, { view: 'nurture' })).total, 1);
  await command('task', { due_at: future, title: 'Call principal' });
  assert.equal((await list(db, rep, { view: 'nurture' })).total, 0);
  const disqualify = (await next()).reasons.find((r) => r.outcome === 'DISQUALIFIED');
  await command(
    'submit',
    { outcome: 'DISQUALIFIED', reason_code: disqualify.code, evidence: 'Not a school' },
    team
  );
  const ownReview = (await detail(db, team, second.id)).reviews[0];
  assert.equal(ownReview.own_submission, true);
  assert.equal(ownReview.can_decide, false);
  assert.equal((await list(db, team, { view: 'team_reviews' })).total, 0);
  await assert.rejects(command('review', { review_id: ownReview.id, decision: 'APPROVED' }, team), {
    code: 'SCOPE_DENIED',
  });
  await command(
    'review',
    { review_id: ownReview.id, decision: 'REJECTED', note: 'School is eligible' },
    boss
  );
  await command('assign', { owner_id: b }, boss);
  await assert.rejects(next(), { code: 'NOT_FOUND' });
  assert.equal((await list(db, other, {})).total, 1);
  const repUser = randomUUID(),
    territoryOwner = randomUUID();
  await dir`INSERT INTO internal_users(id,full_name,role,manager_id) VALUES (${repUser},'Field rep','TERRITORY_SUPER_ADMIN',${manager})`;
  await assert.rejects(access(repUser, 'TERRITORY_SUPER_ADMIN'), { code: 'SCOPE_DENIED' });
  await db`INSERT INTO founders(id,full_name,is_active) VALUES (${territoryOwner},'Territory owner',true)`;
  await db`INSERT INTO crm_territory_reps(user_id,owner_id,source_label) VALUES (${repUser},${territoryOwner},'Test area')`;
  const territorial = await access(repUser, 'TERRITORY_SUPER_ADMIN');
  assert.equal(territorial.own, territoryOwner);
  const [regional] = await db`INSERT INTO crm_accounts(name,vertical,account_type,owner_founder_id)
    VALUES('Regional Academy','SCHOOL','PROSPECT',${territoryOwner}) RETURNING id`;
  const [regionalDeal] = await db`INSERT INTO enquiries(name,product_vertical,account_id,assigned_to,phone)
    VALUES('Regional Academy','SCHOOL',${regional.id},${territoryOwner},'9999999999') RETURNING id`;
  assert.equal((await list(db, territorial, {})).total, 0);
  await db`INSERT INTO crm_territory_schools(source_id,account_id,school_name,district,mandal,data) VALUES
    ('test',${regional.id},'Regional Academy','Local','Central','{}')`;
  assert.equal((await list(db, territorial, {})).total, 1);
  await db`INSERT INTO crm_territory_events(account_id,kind,details,actor_id)
    VALUES(${regional.id},'OUTREACH_RESULT','{"result":"OPTED_OUT","phone":"+919999999999"}',${repUser})`;
  assert.equal((await detail(db, territorial, regionalDeal.id)).lead.phone, null);
  await db`UPDATE crm_accounts SET owner_founder_id=${b} WHERE id=${regional.id}`;
  await assert.rejects(detail(db, territorial, regionalDeal.id), { code: 'NOT_FOUND' });
  await require('../../src/config/db').end({ timeout: 1 });
});
