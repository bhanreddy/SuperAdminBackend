// Run against an Expo web export built for the matching loopback port.
const { setup } = require('./fixture');
const { chromium } = require('playwright');
const express = require('express');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const dist = path.resolve(process.argv[2] || '/tmp/nexsyrus-team-web');
const output = path.resolve(__dirname, '../../docs/tasks/evidence');
const port = Number(process.env.TASK_DEMO_PORT || 9148);
const url = 'http://127.0.0.1:' + port;
async function verify() {
  const f = await setup(port);
  f.app.use(express.static(dist));
  f.app.get(/^(?!\/api\/).*/, (_, res) => res.sendFile(path.join(dist, 'index.html')));
  const server = f.app.listen(port, '127.0.0.1');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  try {
    fs.mkdirSync(output, { recursive: true });
    await f.seed();
    const { session } = await f.login('admin');
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.setDefaultTimeout(6500);
    await p.route('**/*', (route) =>
      route
        .request()
        .url()
        .startsWith(url + '/')
        ? route.continue()
        : route.abort()
    );
    await p.addInitScript((s) => {
      globalThis.localStorage.setItem('nexsyrus_cluster_a_access_token', s.access_token);
      globalThis.localStorage.setItem('nexsyrus_cluster_a_refresh_token', s.refresh_token);
      globalThis.localStorage.setItem('superadmin-theme', 'light');
    }, session);
    const button = (name) => p.getByRole('button', { name, exact: true }).last();
    const field = (name) => p.getByLabel(name, { exact: true });
    const snap = async (name) => {
      await p.waitForTimeout(400);
      await p.screenshot({ path: path.join(output, name + '.png') });
    };
    await p.goto(url + '/users');
    await p.getByText('Test admin', { exact: true }).last().waitFor();
    await button('Add Employee').click();
    await button('Software Engineer').waitFor();
    assert.equal(await field('Territory').count(), 0);
    await button('Sales').click();
    await field('Territory').fill('Synthetic West');
    await button('Technical').click();
    assert.equal(await field('Territory').count(), 0);
    await button('Technical Intern').click();
    await button('Use title Mobile Intern').click();
    assert.equal(await field('Job title').inputValue(), 'Mobile Intern');
    await field('Full name *').fill('Demo Mobile Intern');
    await field('Corporate email *').fill('mobile@example.invalid');
    await field('Employee ID *').fill('TEST-MOBILE');
    await field('Reporting manager *').selectOption(f.users.admin);
    await snap('technical-account');
    await field('Initial password *').fill(f.pass);
    await button('Create Account').click();
    await field('Workforce').waitFor();
    assert.equal(await field('Workforce').inputValue(), 'intern');
    await field('Home team').fill('Engineering');
    await p.getByText(/Mobile suggestions/).waitFor();
    await button('SchoolIMS').click();
    await button('NexMaxx').click();
    await snap('technical-access');
    await button('Save access & choose tasks').click();
    await field('Workforce').waitFor({ state: 'detached' });
    const pick = (id) => p.getByRole('checkbox', { name: 'Select ' + id, exact: true });
    await pick('SI19').waitFor();
    assert.equal(await field('Specialization').inputValue(), 'Mobile');
    assert.equal(await p.getByRole('checkbox').count(), 3);
    assert.ok(await button('Review selection').isDisabled());
    await button('All 38 tasks').click();
    assert.equal(await p.getByRole('checkbox').count(), 38);
    assert.ok(await pick('MP02').isDisabled());
    assert.ok(await pick('SI23').isDisabled());
    await button('Mobile matches').click();
    await button('Ready only').click();
    assert.equal(await p.getByRole('checkbox').count(), 1);
    await button('Ready only').click();
    await pick('SI19').click();
    await snap('technical-selection');
    await pick('NM17').click();
    await button('Review selection').click();
    assert.equal(await field('Owner').count(), 0);
    await field('Reviewer').selectOption(f.users.reviewer);
    await button('Preview assignments').click();
    await p
      .getByText(/Waiting on prerequisites/)
      .first()
      .waitFor();
    assert.equal((await f.call('mobile')).count, 0);
    await button('Edit reviewer and dates').click();
    assert.equal(await field('Reviewer').inputValue(), f.users.reviewer);
    const target = (await f.call('admin', '/workload')).to;
    await field('Target date').fill(target);
    await button('Preview assignments').click();
    await button('Confirm 2 assignments').scrollIntoViewIfNeeded();
    await snap('technical-preview');
    await button('Confirm 2 assignments').click();
    await p.getByText('Assignment saved', { exact: true }).waitFor();
    assert.ok(
      (await f.call('mobile')).rows.every((t) => t.due_on === target && t.reviewer_id === f.users.reviewer)
    );
    assert.deepEqual((await f.call('mobile')).rows.map((t) => t.external_id).sort(), ['NM17', 'SI19']);
    await button('Done').click();
    await p.reload();
    await p.getByText('Demo Mobile Intern', { exact: true }).first().waitFor();
    await p.getByPlaceholder(/Search by name/).fill('TEST-MOBILE');
    await button('Task access').click();
    await field('Workforce').waitFor();
    assert.equal(await field('Home team').inputValue(), 'Engineering');
    assert.equal(
      (await f.call('admin', '/workload')).people.find((u) => u.code === 'TEST-MOBILE').products.join(','),
      'SchoolIMS,NexMaxx'
    );
    await field('Close dialog').click();
    await p.setViewportSize({ width: 390, height: 844 });
    await button('Assign tasks to Demo Mobile Intern').click();
    await pick('NM13').waitFor();
    await button('Search and filters').click();
    await field('Search briefs').fill('NM13');
    assert.equal(await p.getByRole('checkbox').count(), 1);
    await field('Search briefs').fill('');
    await button('Hide filters').click();
    assert.ok(await pick('SI19').isDisabled());
    await pick('NM13').click();
    await snap('technical-selection-phone');
    await button('Review selection').click();
    await field('Reviewer').waitFor();
    await field('Close dialog').click();
    await p.setViewportSize({ width: 1440, height: 1000 });
    await button('Edit').click();
    await field('Job title').waitFor();
    assert.equal(await field('Job title').inputValue(), 'Mobile Intern');
    assert.equal(await field('Reporting manager *').inputValue(), f.users.admin);
    await button('Use title Backend Intern').click();
    await button('Save Changes').click();
    await p
      .getByText(/TEST-MOBILE.*Backend Intern/)
      .first()
      .waitFor();
    await p.setViewportSize({ width: 390, height: 844 });
    await button('Add Employee').click();
    await button('Technical Lead').click();
    await button('Use title Backend Lead').click();
    await snap('technical-phone');
    assert.equal(await p.evaluate(() => globalThis.document.body.scrollWidth > globalThis.innerWidth), false);
    await field('Close dialog').click();
    await p.setViewportSize({ width: 1440, height: 1000 });
    await p.getByPlaceholder(/Search by name/).fill('');
    const onboard = async (role, title, code, manager, products) => {
      await button('Add Employee').click();
      await button(role).click();
      await button('Use title ' + title).click();
      await field('Full name *').fill('Demo ' + title);
      await field('Corporate email *').fill(code + '@example.invalid');
      await field('Employee ID *').fill('TEST-' + code);
      await field('Reporting manager *').selectOption(manager);
      if (code === 'dev') await snap('employee-account');
      await field('Initial password *').fill(f.pass);
      await button('Create Account').click();
      await field('Workforce').waitFor();
      assert.equal(await field('Workforce').inputValue(), 'employee');
      await field('Home team').fill('Engineering');
      for (const product of products) await button(product).click();
      await button('Save access & choose tasks').click();
      await button('All 43 tasks').waitFor();
    };
    await onboard('Technical Lead', 'Mobile Lead', 'moblead', f.users.admin, ['SchoolIMS']);
    assert.equal(await field('Specialization').inputValue(), 'Mobile');
    assert.equal(await p.getByRole('checkbox').count(), 5);
    await pick('SI01').click();
    await snap('lead-selection');
    await button('Review selection').click();
    const lead = (await f.call('admin', '/workload')).people.find((person) => person.code === 'TEST-MOBLEAD');
    assert.equal(
      await field('Reviewer')
        .locator('option[value="' + lead.id + '"]')
        .count(),
      0
    );
    await field('Reviewer').selectOption(f.users.reviewer);
    await button('Preview assignments').click();
    await button('Confirm assignment').click();
    await button('Done').click();
    assert.deepEqual(
      (await f.call('moblead', '?mine=1')).rows.map((t) => t.external_id),
      ['SI01']
    );
    await onboard('Software Engineer', 'Backend Engineer', 'dev', lead.id, ['SchoolIMS', 'NexSyrus']);
    assert.equal(await field('Specialization').inputValue(), 'Backend');
    assert.equal(await p.getByRole('checkbox').count(), 12);
    assert.ok(await pick('SI22').isDisabled());
    assert.ok(await pick('MP03').isDisabled());
    await button('All 43 tasks').click();
    assert.equal(await p.getByRole('checkbox').count(), 43);
    assert.equal(await pick('MP02').count(), 0);
    assert.ok(await pick('SI01').isDisabled());
    await button('Backend matches').click();
    await button('Ready only').click();
    await button('Show brief SI02').click();
    await p
      .getByText(/^Scope ·/)
      .first()
      .waitFor();
    await button('Hide brief SI02').click();
    await pick('SI02').click();
    await pick('NX08').click();
    await snap('employee-selection');
    await button('Review selection').click();
    await field('Reviewer').selectOption(f.users.reviewer);
    await field('Target date').fill(target);
    await button('Preview assignments').click();
    await button('Confirm 2 assignments').waitFor();
    await snap('employee-preview');
    await button('Confirm 2 assignments').click();
    await button('Done').click();
    assert.deepEqual((await f.call('dev')).rows.map((t) => t.external_id).sort(), ['NX08', 'SI02']);
    await p.reload();
    await p.setViewportSize({ width: 390, height: 844 });
    await button('Assign tasks to Demo Backend Engineer').click();
    await pick('SI06').waitFor();
    assert.ok(await pick('SI02').isDisabled());
    await pick('SI06').click();
    await snap('employee-phone');
    await button('Review selection').click();
    await field('Reviewer').selectOption(lead.id);
    await button('Preview assignments').click();
    await button('Confirm assignment').click();
    await button('Done').click();
    assert.equal((await f.call('dev')).rows.find((t) => t.external_id === 'SI06').reviewer_id, lead.id);
    assert.deepEqual(errors, []);
    console.log(
      'Team account, specialty matching, scoped access, bulk confirmation, reopening and mobile view passed.'
    );
  } catch (e) {
    console.log((await p.locator('body').innerText()).slice(-650));
    await p.screenshot({ path: '/tmp/nex-team-error.png' });
    throw e;
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await f.close();
  }
}
verify().catch((e) => {
  console.error(e);
  process.exit(1);
});
