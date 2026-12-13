// @ts-check
const fs = require('node:fs'),
  path = require('node:path');
const { hash, check, uuid } = require('./common');
const { orderedCrmMigrations } = require('../src/db/crmMigrationManifest');
const base = path.join(__dirname, '../.revenue-local');
async function migrate(db) {
  await db.exec(`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; END IF; END $$;
 CREATE TABLE IF NOT EXISTS crm_schema_migrations(id text PRIMARY KEY,checksum text,applied_at timestamptz DEFAULT now())`);
  for (const m of orderedCrmMigrations()) {
    const sql = fs.readFileSync(path.join(__dirname, '../src/db/migrations', m.file), 'utf8');
    const [old] = (await db.query('SELECT checksum FROM crm_schema_migrations WHERE id=$1', [m.id])).rows;
    if (old) {
      check(old.checksum === hash(sql), 'Migration changed ' + m.id);
      continue;
    }
    await db.transaction(async (tx) => {
      await tx.exec(sql.replaceAll('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''));
      await tx.query('INSERT INTO crm_schema_migrations(id,checksum) VALUES($1,$2)', [m.id, hash(sql)]);
    });
  }
}
async function open({ mode = 'demo', root = base, url = undefined } = {}) {
  check(['demo', 'local', 'crm'].includes(mode), 'Unknown revenue mode');
  const dir = path.join(root, mode);
  let close, tx;
  if (mode === 'crm') {
    check(url && url !== process.env.SCHOOL_DATABASE_URL, 'Explicit revenue CRM URL required');
    const sql = require('postgres')(url, {
      ssl: ['localhost', '127.0.0.1'].includes(new URL(url).hostname) ? false : { rejectUnauthorized: true },
      max: 4,
      prepare: false,
    });
    close = () => sql.end();
    tx = (fn) => sql.begin((t) => fn((s, ...p) => t.unsafe(s, p)));
  } else {
    check(process.env.NODE_ENV !== 'production', 'Local workspaces are disabled in production');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { PGlite } = require('@electric-sql/pglite');
    const lock = path.join(dir, 'service.pid');
    if (fs.existsSync(lock)) {
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      let active = true;
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (e.code === 'ESRCH') active = false;
      }
      check(!active, 'This workspace is already open. Use its running server.');
      fs.unlinkSync(lock);
    }
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    const db = await PGlite.create(path.join(dir, 'pg'));
    close = async () => {
      await db.close();
      fs.unlinkSync(lock);
    };
    tx = (fn) => db.transaction((t) => fn(async (s, ...p) => (await t.query(s, p)).rows));
    await migrate(db);
  }
  const ctx = { mode, dir, close, tx };
  await tx(async (q) => {
    await q(
      "INSERT INTO rev_workspace(id,mode) VALUES('NexSyrus/SchoolIMS',$1) ON CONFLICT DO NOTHING",
      mode
    );
    const [w] = await q('SELECT * FROM rev_workspace');
    check(w.mode === mode, 'Workspace mode mismatch');
    if (mode === 'crm') return;
    for (const role of ['admin', 'manager', 'sales', 'viewer', 'agent']) {
      const file = path.join(dir, role + '.key');
      if (!fs.existsSync(file)) fs.writeFileSync(file, uuid() + uuid(), { flag: 'wx', mode: 0o600 });
      const token = fs.readFileSync(file, 'utf8').trim();
      if ((await q('SELECT 1 FROM rev_users WHERE handle=$1', role)).length) continue;
      const id = uuid();
      await q('INSERT INTO founders(id,full_name) VALUES($1,$2)', id, role);
      await q(
        'INSERT INTO rev_users(id,handle,role,token_hash,manager) VALUES($1,$2,$2,$3,(SELECT id FROM rev_users WHERE handle=$4))',
        id,
        role,
        hash(token),
        role === 'sales' ? 'manager' : ''
      );
    }
  });
  return ctx;
}
module.exports = { base, open, migrate };
