const { allow, check, uuid } = require('./common');

async function bindSuperAdmin(q, actor) {
  const [bound] = await q(
    "SELECT id,role,enabled FROM rev_users WHERE superadmin_user_id=$1 AND role='admin'",
    actor.id
  );
  if (bound) {
    allow(bound.enabled);
    return { id: bound.id, role: bound.role, handle: actor.fullName || 'Super Admin' };
  }

  // Serialize the initial binding. A shadow owner records authorship in the CRM.
  await q('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', 'revenue-superadmin/' + actor.id);
  const [existing] = await q(
    "SELECT id,role,enabled FROM rev_users WHERE superadmin_user_id=$1 AND role='admin'",
    actor.id
  );
  if (existing) {
    allow(existing.enabled);
    return { id: existing.id, role: existing.role, handle: actor.fullName || 'Super Admin' };
  }
  const id = uuid();
  const name = actor.fullName || 'Super Admin';
  await q('INSERT INTO founders(id,full_name) VALUES($1,$2)', id, name);
  await q(
    "INSERT INTO rev_users(id,handle,role,superadmin_user_id) VALUES($1,$2,'admin',$3)",
    id,
    'superadmin/' + actor.id,
    actor.id
  );
  return { id, role: 'admin', handle: name };
}

async function assertJobIdentity(ctx, actor) {
  if (actor.superadmin_user_id) {
    check(
      ctx.isActiveSuperAdmin && (await ctx.isActiveSuperAdmin(actor.superadmin_user_id)),
      'The requesting user no longer has SuperAdmin access',
      403
    );
  }
}

module.exports = { bindSuperAdmin, assertJobIdentity };
