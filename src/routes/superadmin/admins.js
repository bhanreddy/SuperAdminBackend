const express = require('express');
const sql = require('../../config/db');
const { sendResponse } = require('../../utils/apiResponse');
const { verifySuperAdminMiddleware } = require('../../middleware/verifySuperAdmin');
const { allocateFounderEmployeeId } = require('../../services/founderSync');
const { normalizeEmail } = require('../../services/directoryAuth');
const { revokeAllUserSessions } = require('../../services/sessionService');
const { hashPassword } = require('../../utils/passwords');

const router = express.Router();
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
router.use(verifySuperAdminMiddleware);
router.param('id', (req, res, next, id) => {
  if (!uuidPattern.test(id)) return res.status(400).json({ error: 'Invalid admin id' });
  next();
});

function adminDirectory(db) {
  return db`
    SELECT sa.id, sa.email, sa.full_name,
           (sa.is_active AND COALESCE(w.status = 'ACTIVE', true)) AS is_active,
           sa.created_at, sa.last_login, sa.created_by, false AS is_founder,
           w.id AS internal_id, true AS legacy
    FROM super_admins sa
    LEFT JOIN LATERAL (
      SELECT i.id, i.status FROM internal_users i
      WHERE i.auth_user_id = sa.id OR i.id = sa.id
      ORDER BY (i.id = sa.id) DESC LIMIT 1
    ) w ON true
    UNION ALL
    SELECT i.id, i.email, i.full_name, i.status = 'ACTIVE',
           i.created_at, i.last_login, i.created_by, false, i.id, false
    FROM internal_users i
    WHERE i.role = 'SUPER_ADMIN' AND i.status <> 'SUSPENDED'
      AND NOT EXISTS (SELECT 1 FROM super_admins sa WHERE sa.id IN (i.id, i.auth_user_id))
      AND NOT EXISTS (SELECT 1 FROM founders f WHERE f.user_id IN (i.id, i.auth_user_id))
    UNION ALL
    SELECT f.user_id, COALESCE(NULLIF(TRIM(f.email), ''), ''), COALESCE(NULLIF(TRIM(f.full_name), ''), 'Founder'),
           f.is_active, f.created_at, NULL::timestamptz, NULL::uuid, true, NULL::uuid, true
    FROM founders f
    WHERE f.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM super_admins sa WHERE sa.id = f.user_id)
  `;
}

const displayFields = sql`id, email, full_name, is_active, created_at, last_login, created_by, is_founder`;

router.get('/', async (_req, res) => {
  try {
    const rows = await sql`SELECT ${displayFields} FROM (${adminDirectory(sql)}) admins ORDER BY created_at, id`;
    return sendResponse(res, 200, rows);
  } catch (error) {
    console.error('Error fetching super admins:', error.code || error.name);
    return res.status(500).json({ error: 'Failed to fetch super admins' });
  }
});

router.post('/', async (req, res) => {
  const { email, password, full_name } = req.body || {};
  const normalized = typeof email === 'string' ? normalizeEmail(email) : '';
  const fullName = typeof full_name === 'string' ? full_name.trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 254) {
    return res.status(400).json({ error: 'Valid email is required' });
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    return res.status(400).json({ error: 'Use a password of 8–256 characters' });
  }
  if (fullName.length < 2) return res.status(400).json({ error: 'Full name must be at least 2 characters' });

  try {
    const result = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('superadmin-admin-directory'))`;
      const [existing] = await tx`
        SELECT EXISTS(SELECT 1 FROM auth.users WHERE LOWER(TRIM(email)) = ${normalized}) AS shared,
               (EXISTS(SELECT 1 FROM super_admins WHERE LOWER(TRIM(email)) = ${normalized})
                 OR EXISTS(SELECT 1 FROM founders WHERE LOWER(TRIM(email)) = ${normalized})
                 OR EXISTS(SELECT 1 FROM internal_users WHERE LOWER(TRIM(email)) = ${normalized})) AS platform
      `;
      if (existing.platform) return { error: 'A platform account with this email already exists. Manage it in the directory.' };
      if (existing.shared) return { error: 'This email already belongs to the shared sign-in directory. Use a separate work email.' };
      const employeeId = await allocateFounderEmployeeId(normalized, tx);
      const [admin] = await tx`
        INSERT INTO internal_users (employee_id, full_name, email, password_hash, role, territory, status, created_by)
        VALUES (${employeeId}, ${fullName}, ${normalized}, ${hashPassword(password)}, 'SUPER_ADMIN', 'Global', 'ACTIVE', ${req.user.id})
        RETURNING id, email, full_name, true AS is_active, created_at, last_login, created_by, false AS is_founder
      `;
      return { admin };
    });
    return result.error ? res.status(409).json({ error: result.error }) : sendResponse(res, 201, result.admin);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'An account with these details already exists' });
    console.error('Error creating super admin:', error.code || error.name);
    return res.status(500).json({ error: 'Failed to save super admin record' });
  }
});

async function updateAccess(req, res, remove) {
  const { id } = req.params;
  const active = remove ? false : req.body?.is_active;
  if (typeof active !== 'boolean') return res.status(400).json({ error: 'is_active must be a boolean' });

  try {
    const result = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('superadmin-admin-directory'))`;
      const [target] = await tx`SELECT * FROM (${adminDirectory(tx)}) admins WHERE id = ${id}`;
      if (!target) return { status: 404, error: 'Super admin not found' };
      if (target.is_founder || (remove && await tx`SELECT id FROM founders WHERE user_id = ${id} AND is_active`.then((rows) => rows.length))) {
        return { status: 400, error: 'Manage this founder account from Founder Management' };
      }
      if (!active && [req.user.id, req.user.authUserId].some((actorId) => actorId === id || (target.internal_id && actorId === target.internal_id))) {
        return { status: 400, error: 'You cannot remove or deactivate your own access' };
      }
      if (!active && target.is_active) {
        const [remaining] = await tx`
          SELECT id FROM (${adminDirectory(tx)}) admins WHERE id <> ${id} AND is_active
          UNION
          SELECT id FROM internal_users
          WHERE role IN ('FOUNDER', 'SUPER_ADMIN') AND status = 'ACTIVE'
            AND id <> ${id} AND id IS DISTINCT FROM ${target.internal_id}
            AND auth_user_id IS DISTINCT FROM ${id}
          LIMIT 1
        `;
        if (!remaining) return { status: 400, error: 'At least one active platform administrator is required' };
      }

      if (target.legacy) {
        if (remove) await tx`DELETE FROM super_admins WHERE id = ${id}`;
        else await tx`UPDATE super_admins SET is_active = ${active} WHERE id = ${id}`;
      }
      if (target.internal_id) {
        const status = active ? 'ACTIVE' : remove ? 'SUSPENDED' : 'INACTIVE';
        await tx`
          UPDATE internal_users SET status = ${status}, token_version = token_version + 1, updated_at = NOW()
          WHERE id = ${target.internal_id}
        `;
        await revokeAllUserSessions(target.internal_id, tx);
      }
      if (remove) return { payload: { success: true } };
      const [payload] = await tx`SELECT ${displayFields} FROM (${adminDirectory(tx)}) admins WHERE id = ${id}`;
      return { payload };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    return sendResponse(res, 200, result.payload);
  } catch (error) {
    console.error('Error updating super admin access:', error.code || error.name);
    return res.status(500).json({ error: 'Failed to update super admin access' });
  }
}

router.patch('/:id', (req, res) => updateAccess(req, res, false));
router.delete('/:id', (req, res) => updateAccess(req, res, true));

module.exports = router;
