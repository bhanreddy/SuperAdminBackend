const fs = require('node:fs');
async function migrate(db, down = false) {
  return db.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(74131043)`;
    await tx`CREATE TABLE IF NOT EXISTS work_schema_migrations(version int PRIMARY KEY,applied_at timestamptz DEFAULT now())`;
    const [existing] = await tx`SELECT version FROM work_schema_migrations WHERE version=43`;
    if (Boolean(existing) !== down) return false;
    if (!down) {
      const [ready] =
        await tx`SELECT to_regclass('public.superadmin_notification_events') IS NOT NULL AND to_regclass('public.collaboration_organization_members') IS NOT NULL AND to_regclass('public.employees') IS NOT NULL AS ok`;
      if (!ready.ok) throw Error('Requires control-plane RBAC, payroll, Connect and notification migrations');
    }
    await tx.unsafe(
      fs.readFileSync(__dirname + '/migrations/43_work_tracker' + (down ? '.down' : '') + '.sql', 'utf8')
    );
    if (down) await tx`DELETE FROM work_schema_migrations WHERE version=43`;
    else await tx`INSERT INTO work_schema_migrations(version) VALUES(43)`;
    return true;
  });
}
if (require.main === module) {
  if (!process.argv.includes('--apply'))
    console.log(
      'Review 43_work_tracker.sql. Pass --apply for a local control-plane database, add --down for an empty tracker.'
    );
  else {
    const url = new URL(process.env.SCHOOL_DATABASE_URL);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || process.env.NODE_ENV === 'production')
      throw Error('Local development databases only');
    const db = require('postgres')(url.href, { max: 1, ssl: false });
    migrate(db, process.argv.includes('--down'))
      .then((changed) => console.log(changed ? 'Migration complete' : 'Already at requested version'))
      .catch((e) => {
        console.error(e.message);
        process.exitCode = 1;
      })
      .finally(() => db.end());
  }
}
module.exports = { migrate };
