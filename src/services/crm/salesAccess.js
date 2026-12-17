const { CrmError } = require('./errors');
const { resolveCrmScope } = require('./accessPolicy');

const salesRoles = ['SALES_MANAGER', 'SALES_EXECUTIVE', 'TERRITORY_SUPER_ADMIN'];
const denied = () => new CrmError(403, 'Sales access required', 'SCOPE_DENIED');
const missing = () => new CrmError(404, 'Opportunity not found', 'NOT_FOUND');
function check(condition, message, code = 'VALIDATION', status = 422) {
  if (!condition) throw new CrmError(status, message, code);
}

// A shadow owner is an assignment label, never a login or a founder permission.
async function bindReps(db, users) {
  if (!users.length) return [];
  const ids = users.map((u) => u.id);
  const mapping = await db.begin(async (tx) => {
    const territory =
      await tx`SELECT user_id,owner_id,true AS territory FROM crm_territory_reps WHERE user_id=ANY(${ids}::uuid[])`;
    const regular = users.filter(
      (u) => u.role !== 'TERRITORY_SUPER_ADMIN' && !territory.some((t) => t.user_id === u.id)
    );
    const existing =
      await tx`SELECT user_id,owner_id FROM crm_sales_reps WHERE user_id=ANY(${ids}::uuid[]) AND active`;
    for (const u of regular) {
      if (existing.some((r) => r.user_id === u.id)) continue;
      await tx`INSERT INTO founders(id,full_name,email,is_active) VALUES (${u.id},${u.full_name},${u.email},true)
        ON CONFLICT(id) DO NOTHING`;
      // Never reuse a founder or territory binding associated with a different login.
      const [row] = await tx`INSERT INTO crm_sales_reps(user_id,owner_id)
        SELECT ${u.id}::uuid,f.id FROM founders f WHERE f.id=${u.id} AND f.is_active
        AND (f.auth_user_id IS NULL OR f.auth_user_id IN (${u.id},${u.auth_user_id || null}))
        AND NOT EXISTS (SELECT 1 FROM crm_territory_reps t WHERE t.owner_id=f.id)
        ON CONFLICT(user_id) DO UPDATE SET active=true RETURNING user_id,owner_id`;
      if (row) existing.push(row);
    }
    return [...territory, ...existing.filter((r) => regular.some((u) => u.id === r.user_id))];
  });
  return users.flatMap((u) => {
    const rep = mapping.find((m) => m.user_id === u.id);
    return rep
      ? [
          {
            id: u.id,
            name: u.full_name,
            role: rep.territory ? 'TERRITORY_SUPER_ADMIN' : u.role,
            owner_id: rep.owner_id,
          },
        ]
      : [];
  });
}

async function salesAccess(db, directory, user, admin) {
  const founder = user.isFounder ? resolveCrmScope(admin) : null;
  if (!founder && !salesRoles.includes(user.role)) throw denied();
  const platform = founder?.kind === 'platform';
  const manager = user.role === 'SALES_MANAGER';
  const territoryFounders = platform
    ? (await db`SELECT user_id FROM crm_territory_reps`).map((r) => r.user_id)
    : [];
  const users =
    founder && !platform
      ? []
      : await directory`SELECT id,role,full_name,email,auth_user_id FROM internal_users
    WHERE status='ACTIVE' AND (role=ANY(${salesRoles}::text[]) OR (role IN ('FOUNDER','SUPER_ADMIN') AND id=ANY(${territoryFounders}::uuid[])))
    AND (${platform} OR id=${user.id} OR (${manager} AND manager_id=${user.id})) ORDER BY full_name`.catch(
          (err) => {
            if (platform && err.code === '42P01') return [];
            throw err;
          }
        );
  const team = await bindReps(db, users);
  const self = team.find((t) => t.id === user.id);
  if (!founder && !self) throw denied();
  const owners = platform ? null : founder ? [founder.founderId] : team.map((t) => t.owner_id);
  return {
    actor: { id: user.id, role: user.role, fullName: user.fullName },
    owners,
    team,
    platform,
    manager,
    canReview: Boolean(founder?.canWrite),
    canWrite: founder ? founder.canWrite : true,
    own: self?.owner_id || founder?.founderId || null,
    territory: !founder && self?.role === 'TERRITORY_SUPER_ADMIN',
    territoryOwners: team.filter((t) => t.role === 'TERRITORY_SUPER_ADMIN').map((t) => t.owner_id),
  };
}

// Used identically for summaries, list rows, nested resources and writes. Query alias is e.
function visible(tx, access) {
  return tx`crm_school_sales_class(e)='SCHOOL' AND (${access.platform} OR
    (e.assigned_to=ANY(${access.owners || []}::uuid[]) AND
    (NOT (e.assigned_to=ANY(${access.territoryOwners}::uuid[])) OR EXISTS (
      SELECT 1 FROM crm_territory_schools ts JOIN crm_accounts ta ON ta.id=ts.account_id
      WHERE ta.id=e.account_id AND ta.archived_at IS NULL AND ta.owner_founder_id=e.assigned_to))))`;
}

async function getScopedLead(tx, access, id, lock = false) {
  const [lead] = await tx`SELECT e.* FROM enquiries e WHERE e.id=${id} AND ${visible(tx, access)}
    ${lock ? tx`FOR UPDATE OF e` : tx``}`;
  if (!lead) throw missing();
  const scope = {
    kind: access.platform ? 'platform' : 'owner',
    actor: access.actor,
    founderId: lead.assigned_to,
    canWrite: access.canWrite,
  };
  return { lead, scope };
}

// The directory query includes the manager. Only active direct reports may
// delegate an unsuccessful outcome, and it must still be their own deal.
function delegatedReports(access) {
  return access.manager ? access.team.filter((r) =>
    r.id !== access.actor.id && ['SALES_EXECUTIVE', 'TERRITORY_SUPER_ADMIN'].includes(r.role)
  ) : [];
}

function mayDecide(access, lead, review) {
  if (!access.canWrite || review.status !== 'SUBMITTED' || review.submitted_by === access.actor.id) return false;
  return access.canReview || (['LOST', 'DISQUALIFIED'].includes(review.outcome) &&
    delegatedReports(access).some((r) => r.id === review.submitted_by && r.owner_id === lead.assigned_to));
}

module.exports = { delegatedReports, mayDecide, check, missing, denied, bindReps, salesAccess, visible, getScopedLead };
