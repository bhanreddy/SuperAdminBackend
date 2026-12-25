// Run with a matching loopback Expo export. The web client uses the next port.
const path = require('node:path'),
  fs = require('node:fs'),
  assert = require('node:assert/strict');
const { setup } = require('./fixture');
const { chromium } = require('playwright');
const express = require('express');
const output = path.resolve(__dirname, '../../docs/tasks/evidence');
const dist = path.resolve(process.argv[2] || '/tmp/nexsyrus-task-web');
const port = Number(process.env.TASK_DEMO_PORT || 9138);
const webUrl = 'http://127.0.0.1:' + (port + 1);
const origins = [webUrl, 'http://127.0.0.1:' + port];
async function verify() {
  const f = await setup(port);
  const server = f.app.listen(port, '127.0.0.1');
  const web = express();
  web.use(express.static(dist));
  web.get('*', (_, res) => res.sendFile(path.join(dist, 'index.html')));
  const client = web.listen(port + 1, '127.0.0.1');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    fs.mkdirSync(output, { recursive: true });
    await f.seed();
    const errors = [];
    const screen = async (name, width = 1512, height = 1050) => {
      const { session } = await f.login(name);
      const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(7500);
      page.on('pageerror', (e) => {
        errors.push(e.message);
        console.log('UI error', e.message.slice(0, 260));
      });
      await page.route('**/*', (route) =>
        origins.some((origin) => route.request().url().startsWith(origin + '/')) ? route.continue() : route.abort()
      );
      await page.addInitScript((s) => {
        globalThis.localStorage.setItem('nexsyrus_cluster_a_access_token', s.access_token);
        globalThis.localStorage.setItem('nexsyrus_cluster_a_refresh_token', s.refresh_token);
        globalThis.localStorage.setItem('superadmin-theme', 'light');
      }, session);
      await page.goto(webUrl + '/tasks');
      await page.waitForTimeout(1100);
      console.log('Opened', page.url());
      assert.ok(page.url().endsWith('/tasks'), 'Cold link should survive session restoration');
      return page;
    };
    const snap = async (p, name) => {
      await p.waitForTimeout(390);
      await p.screenshot({ path: path.join(output, name + '.png') });
    };
    const p = await screen('admin');
    await p.waitForTimeout(400);
    console.log('Handoff check', await p.url());
    await snap(p, 'overview');
    await p.getByText('Full backlog', { exact: true }).click();
    await p.getByText('81 top-level tasks', { exact: true }).waitFor();
    await p.getByText('Interns', { exact: true }).click();
    await p.getByText('38 top-level tasks', { exact: true }).waitFor();
    await p.getByText('Import', { exact: true }).click();
    await p.getByText('Preview import', { exact: true }).click();
    await p.getByText(/Unchanged 81/).waitFor();
    await snap(p, 'import');
    await p.getByLabel('Close panel').click();
    await p.getByText('Ready to assign · P0').waitFor();
    const narrow = await screen('admin', 390, 844);
    await narrow.getByText('Ready to assign · P0').waitFor();
    await narrow.waitForTimeout(1100);
    await snap(narrow, 'phone');
    await narrow.getByText('All tasks', { exact: true }).click();
    await narrow.getByLabel('Search tasks').fill('Prepare pharmacy catalogue');
    await narrow.getByText('1 task', { exact: true }).waitFor();
    await narrow.getByText('Prepare pharmacy catalogue and stock test data', { exact: true }).click();
    await narrow.getByText('Acceptance check', { exact: true }).waitFor();
    await snap(narrow, 'phone-brief');
    await narrow.close();
    await p.getByRole('checkbox', { name: 'Select MP02' }).click();
    await p.getByText('Assign 1', { exact: true }).click();
    await p.locator('select').nth(0).selectOption(f.users.intern);
    await p.locator('select').nth(1).selectOption(f.users.reviewer);
    await p.getByText('Preview assignments', { exact: true }).click();
    const confirm = p.getByText('Confirm assignment', { exact: true });
    await confirm.waitFor();
    await confirm.scrollIntoViewIfNeeded();
    await snap(p, 'assignment');
    await confirm.click();
    await p.getByText('Assigned MP02 → Test intern').waitFor();
    await p.getByText('Team workload', { exact: true }).click();
    await p.getByText('Capacity by owner').waitFor();
    await snap(p, 'workload');
    await p.getByText('All tasks', { exact: true }).click();
    await p.getByLabel('Search tasks').fill('MP02');
    await p.getByText('2 tasks', { exact: true }).waitFor();
    await p.getByRole('button', { name: /Open MP02/ }).click();
    await p.getByText('Acceptance check', { exact: true }).waitFor();
    await snap(p, 'brief');
    const link = p.url();
    await p.reload();
    await p.waitForTimeout(1400);
    assert.equal(p.url(), link);
    await p.getByText('Acceptance check', { exact: true }).waitFor();
    const intern = await screen('intern');
    const title = 'Prepare pharmacy catalogue and stock test data';
    await intern.getByText(title, { exact: true }).click();
    const button = (page, name) => page.getByRole('button', { name, exact: true }).last();
    await button(intern, 'Start work').click();
    await button(intern, 'Submit for review').click();
    await intern.getByLabel('What changed?').fill('Synthetic stock fixture and reset instructions');
    await intern.getByLabel('Documented test result').fill('Sample lots reconciled in the disposable database');
    await button(intern, 'Submit for review').click();
    await intern.getByText('Latest submission', { exact: false }).first().waitFor();
    const reviewer = await screen('reviewer');
    await reviewer.getByText('Review queue', { exact: true }).click();
    await reviewer.getByText(title, { exact: true }).click();
    await reviewer.getByText('Acceptance check', { exact: true }).waitFor();
    await snap(reviewer, 'review');
    await button(reviewer, 'Accept').click();
    await reviewer.getByLabel('Decision notes (optional)').fill('Reviewed synthetic evidence');
    await button(reviewer, 'Accept').click();
    await reviewer.getByText(/Accepted by Test reviewer/).waitFor();
    const verified = await f.call('admin', '?workforce=intern&metric=ready&size=100');
    for (const id of ['MP08', 'MP09', 'MP11']) assert.ok(verified.rows.some((t) => t.external_id === id));
    console.log('Browser assignment, cold links, submission and review passed');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    client.close();
    server.close();
    await f.close();
  }
}
verify().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
