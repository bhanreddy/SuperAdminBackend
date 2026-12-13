// Disposable Chrome profile and synthetic database. No connection to a user's browser.
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { open } = require('../database'),
  { seed, key } = require('../seed'),
  { application } = require('../server');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revenue-browser-'));
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
async function main() {
  const ctx = await open({ root });
  await seed(ctx);
  const server = require('node:http').createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  server.on('request', application(ctx, url));
  const browser = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-extensions',
      '--user-data-dir=' + path.join(root, 'chrome'),
      '--remote-debugging-pipe',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
  );
  let id = 0,
    session,
    buf = '';
  const pending = new Map(),
    failures = [];
  browser.stdio[4].on('data', (b) => {
    buf += b;
    while (buf.includes('\0')) {
      const end = buf.indexOf('\0'),
        t = JSON.parse(buf.slice(0, end));
      buf = buf.slice(end + 1);
      if (t.id) {
        pending.get(t.id)?.(t);
        pending.delete(t.id);
      }
      if (t.method === 'Runtime.exceptionThrown')
        failures.push(t.params.exceptionDetails.exception.description);
    }
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => reject(Error(method + ' timed out')), 15000);
      pending.set(n, (m) => {
        clearTimeout(timer);
        if (m.error) reject(Error(m.error.message));
        else resolve(m.result);
      });
      browser.stdio[3].write(JSON.stringify({ method, id: n, params, sessionId: session }) + '\0');
    });
  const js = async (expression) => {
    const v = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (v.exceptionDetails) throw Error(v.exceptionDetails.exception.description);
    return v.result.value;
  };
  const until = async (expr) => {
    for (let i = 0; i < 80; i++) {
      if (await js(expr)) return;
      await wait(75);
    }
    throw Error('Missing ' + expr + ' ' + (await js('document.body.innerText.slice(-450)')));
  };
  const see = (s) => until('document.body.innerText.includes(' + JSON.stringify(s) + ')');
  const click = async (label) => {
    const el = `Array.from(document.querySelectorAll(document.querySelector('dialog[open]')?'dialog button,dialog summary':'button,a,summary')).find(e=>e.offsetWidth&&(e.innerText.trim().toLowerCase()===${JSON.stringify(
      label.toLowerCase()
    )}||e.getAttribute('aria-label')===${JSON.stringify(label)}))`;
    await until('!!' + el);
    await js(el + '.click()');
    await wait(110);
  };
  const fill = async (values) => {
    for (const [name, value] of Object.entries(values)) {
      const sel = `document.querySelector('dialog[open] [name="${name}"],#app form [name="${name}"],#lead [name="${name}"]')`;
      const expr = `${sel}.${value === true ? 'checked' : 'value'}=${JSON.stringify(value)}`;
      if (!(await js('Boolean(' + sel + ')'))) throw Error('Missing form field ' + name);
      await js(expr);
    }
  };
  const sign = async (role) => {
    await see('Workspace key');
    await fill({ key: key(ctx, role) });
    await click('Sign in');
    await until("!!document.querySelector('aside')");
  };
  const shot = async (name) => {
    const image = await call('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(__dirname, '../docs', name + '.png'), Buffer.from(image.data, 'base64'));
  };
  const viewport = (width, height) =>
    call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  try {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    session = (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await call('Runtime.enable');
    await call('Page.enable');
    await viewport(1440, 1000);
    await call('Page.navigate', { url });
    await sign('admin');
    await see('Top priorities');
    await shot('today');
    await viewport(390, 844);
    await wait(150);
    await shot('mobile');
    assert.equal(await js('document.documentElement.scrollWidth'), 390);
    await click('Open navigation');
    await click('Schools & pipeline');
    await see('Opportunities');
    await viewport(1440, 1000);
    await click('Add school');
    await fill({
      school: 'Browser Fixture School',
      branch: 'North',
      source_id: 'browser-fixture',
      source: 'Local test',
      email: 'test@example.invalid',
    });
    await click('Preview school');
    await click('Import 1 ready row');
    await see('Record contact');
    const record = async (name, values = {}) => {
      await click(name);
      await fill({ evidence: 'Training evidence', next: 'Verify evidence', ...values });
      await click('Record');
      await until("!document.querySelector('dialog[open]')");
    };
    await record('Record contact');
    await record('Qualify school', {
      need: 'Test process',
      fit: 'Training fixture',
      route: 'Office introduction',
      real: true,
    });
    await click('Book demo');
    await fill({ agenda: 'Review example', start: '2025-12-01T10:00', next: 'Record feedback' });
    await click('Record');
    await record('Complete demo');
    await click('Prepare proposal');
    await click('Prepare for review');
    await see('Independent review');
    await click('Sign out');
    await sign('manager');
    // First assign a school to a direct report before asking a manager to review.
    await see('Draft unavailable');
    await click('Sign out');
    await sign('admin');
    await click('Open school');
    await click('Reassign');
    await js(
      "const ownerSelect=document.querySelector('dialog select');ownerSelect.value=Array.from(ownerSelect.options).find(o=>o.innerText==='sales').value"
    );
    await click('Record');
    await js(
      "Array.from(document.querySelectorAll('.line strong')).find(e=>e.innerText.startsWith('Proposal ·')).click()"
    );
    await see('Independent review');
    await click('Sign out');
    await sign('manager');
    await click('Approve content');
    await fill({ feedback: 'Checked the synthetic pricing and terms' });
    await click('Save');
    await see('Decision recorded');
    await click('Open school');
    await record('Record delivery');
    await click('Sign out');
    await sign('admin');
    await click('Record win');
    await fill({ signed: true, evidence: 'Test signature', ref: 'BROWSER-SO', dueDate: '2030-12-01' });
    await click('Record');
    await click('+ invoice');
    await fill({ amount: '100000', evidence: 'Test invoice', ref: 'BROWSER-INV', dueDate: '2029-01-01' });
    await click('Record');
    await click('+ payment');
    await fill({ amount: '40000', evidence: 'Test receipt', ref: 'BROWSER-RCPT' });
    await click('Record');
    await see('BROWSER-RCPT');
    await shot('school');
    await click('Revenue');
    await see('₹80,000');
    await shot('revenue');
    await click('Marketing');
    await click('School office walkthrough');
    await see('Provider reports');
    await click('Connections & settings');
    await see('Standing policies');
    await click('New policy');
    await click('Close');
    await call('Page.navigate', { url: url + '/lead?campaign=DEMO-SEARCH' });
    await see('Request a walkthrough');
    await fill({
      school: 'Capture test',
      branch: 'East',
      email: 'demo@example.invalid',
      note: 'Training demo',
      permission: true,
      adult: true,
    });
    await click('Request a walkthrough');
    await see('Request recorded');
    assert.deepEqual(failures, []);
    console.log(
      'Chrome passed desktop, mobile, role scope, import, demo, review, contract, invoice, collection, campaigns, settings and lead capture.'
    );
  } catch (e) {
    console.error(failures);
    await shot('failure');
    throw e;
  } finally {
    browser.kill();
    server.closeAllConnections();
    server.close();
    await ctx.close();
    await wait(350);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
