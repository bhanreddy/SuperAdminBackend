// Loopback only, separate process, disposable database and storage. No production workers.
const { setup } = require('./fixture');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
(async () => {
  const port = Number(process.env.TASK_DEMO_PORT || 9138);
  const f = await setup(port);
  const url = 'http://127.0.0.1:' + port;
  const data = await f.seed();
  if (process.argv[2]) {
    const dist = path.resolve(process.argv[2]);
    const index = path.join(dist, 'index.html');
    if (!fs.existsSync(index)) throw Error('Build the loopback Expo web export first.');
    f.app.use(require('express').static(dist));
    f.app.get(/^(?!\/api\/).*/, (_, res) => res.sendFile(index));
  }
  const server = f.app.listen(port, '127.0.0.1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexsyrus-tasks-'));
    const file = path.join(dir, 'local-demo.txt');
    fs.writeFileSync(
      file,
      [
        'NexSyrus demo only · synthetic accounts',
        'Open ' + url + '/users',
        'Manager login   TEST-ADMIN',
        'Other roles     TEST-LEAD, TEST-INTERN, TEST-EMPLOYEE, TEST-REVIEWER',
        'Temporary password   ' + f.pass,
        'After signing in, choose Team Management or Tasks & Progress in the sidebar.',
        'These accounts and all progress disappear when the local demo stops.',
      ].join('\n'),
      { mode: 0o600 }
    );
    console.log('Disposable tracker at ' + url + '/tasks', data.counts);
    console.log('Temporary demo login file', file);
    process.once('exit', () => {
      fs.rmSync(file, { force: true });
      try {
        fs.rmdirSync(dir);
      } catch {
        /* preserve other files */
      }
    });
  });
  const close = () =>
    server.close(async () => {
      await f.close();
      process.exit(0);
    });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
