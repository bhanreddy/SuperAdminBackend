// @ts-check
// Deployment operator only. Link an existing founder identity to a scoped access key.
const { open } = require('./database');
const { hash, check } = require('./common');
async function enroll() {
  const [id, handle, role, manager] = process.argv.slice(2);
  const secret = process.env.REVENUE_ENROLL_KEY;
  check(
    process.env.REVENUE_MODE === 'crm' &&
      secret?.length >= 48 &&
      /^[a-z][a-z0-9_-]{2,40}$/.test(handle) &&
      ['admin', 'sales', 'manager', 'viewer', 'agent'].includes(role),
    'Set CRM mode, enrollment key and identity parameters'
  );
  const ctx = await open({ mode: 'crm', url: process.env.REVENUE_CRM_URL });
  try {
    await ctx.tx(async (q) => {
      const [f] = await q('SELECT id FROM founders WHERE id=$1 AND is_active', id);
      check(f, 'Active CRM owner required');
      if (manager)
        check(
          (await q("SELECT id FROM rev_users WHERE id=$1 AND role='manager' AND enabled", manager)).length,
          'Active revenue manager required'
        );
      await q(
        'INSERT INTO rev_users(id,handle,role,manager,token_hash) VALUES($1,$2,$3,$4,$5)',
        id,
        handle,
        role,
        manager || null,
        hash(secret)
      );
      await q(
        "INSERT INTO rev_events(op,target,data) VALUES('enrolled',$1,$2)",
        id,
        JSON.stringify({ handle, role, manager })
      );
    });
  } finally {
    await ctx.close();
  }
}
enroll()
  .then(() => console.log('Revenue identity linked'))
  .catch((e) => {
    console.error(e.status ? e.message : 'Enrollment failed. Verify migration, role and unique owner.');
    process.exitCode = 1;
  });
