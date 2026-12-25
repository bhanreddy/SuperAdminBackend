const express = require('express');
const sql = require('../../config/db');
const { schoolSupabase } = require('../../config/supabase');
const { sendResponse } = require('../../utils/apiResponse');
const { authenticateUser } = require('../../middleware/rbac');
const { ROLES, TASK_WORKSPACE_ROLES, getEffectivePermissions } = require('../../config/rbac');
const { verifyPassword, hashPassword } = require('../../utils/passwords');
const { logAudit } = require('../../services/auditLogger');
const {
  createSession,
  rotateSession,
  revokeSession,
  revokeAllUserSessions,
} = require('../../services/sessionService');
const { allocateFounderEmployeeId } = require('../../services/founderSync');
const { isSchoolAuthIdentity } = require('../../services/directoryAuth');
const { getProfilePhoto, saveProfilePhoto } = require('./profilePhoto');

const router = express.Router();
const caRoles = [ROLES.CA, ROLES.CA_LEAD];

router.get('/me/photo', authenticateUser, getProfilePhoto);
router.put('/me/photo', authenticateUser, saveProfilePhoto);

function normalizeInput(val) {
  if (!val || typeof val !== 'string') return '';
  return val.trim();
}

// POST /api/super-admin/auth/login
router.post(['/login','/ca/login'], async (req, res) => {
  const caOnly=req.path==='/ca/login';
  try {
    const rawIdentifier = req.body.identifier || req.body.email;
    const password = req.body.password;

    if (typeof rawIdentifier !== 'string' || !rawIdentifier.trim() || typeof password !== 'string' || !password || password.length > 256) {
      return res.status(400).json({ error: 'Email, phone, or employee ID and password are required' });
    }

    const identifier = normalizeInput(rawIdentifier);
    const identifierLower = identifier.toLowerCase();
    const identifierUpper = identifier.toUpperCase();

    // 1. Look up user in internal_users
    const [internalUser] = await sql`
      SELECT id, auth_user_id, employee_id, full_name, email, phone, password_hash,
             role, manager_id, territory, status, token_version,
             COALESCE((to_jsonb(internal_users)->>'must_change_password')::boolean,false) AS must_change_password
      FROM internal_users
      WHERE LOWER(TRIM(email)) = ${identifierLower}
         OR phone = ${identifier}
         OR UPPER(TRIM(employee_id)) = ${identifierUpper}
      LIMIT 1
    `;

    if(caOnly&&![ROLES.CA,ROLES.CA_LEAD].includes(internalUser?.role))return res.status(401).json({error:'Invalid CA credentials'});
    let user = internalUser;
    let verifiedAuthUserId = internalUser?.auth_user_id || null;

    // 2. Fallback to super_admins or founders if not yet in internal_users
    if (!user) {
      const [sa] = await sql`
        SELECT id, email, full_name, is_active FROM super_admins
        WHERE LOWER(TRIM(email)) = ${identifierLower}
        LIMIT 1
      `;
      const [founder] = sa ? [] : await sql`
        SELECT user_id AS id, email, full_name, is_active
        FROM founders
        WHERE LOWER(TRIM(email)) = ${identifierLower}
        LIMIT 1
      `;
      const legacyFounder = sa || founder;
      if (legacyFounder) {
        const founderEmpId = await allocateFounderEmployeeId(legacyFounder.email);
        user = {
          id: legacyFounder.id,
          auth_user_id: legacyFounder.id,
          employee_id: founderEmpId,
          full_name: legacyFounder.full_name || 'Super Admin',
          email: legacyFounder.email,
          role: ROLES.FOUNDER,
          status: legacyFounder.is_active ? 'ACTIVE' : 'INACTIVE',
          password_hash: null,
          manager_id: null,
          territory: 'Global',
          token_version: 0,
        };
      }
    }

    if (!user) {
      await logAudit({
        action: 'FAILED_LOGIN',
        entity: 'AUTH',
        details: { identifier, reason: 'User not found' },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Status check: deactivated accounts lose access immediately
    if (user.status !== 'ACTIVE') {
      await logAudit({
        userId: user.id,
        action: 'FAILED_LOGIN',
        entity: 'AUTH',
        details: { identifier, reason: `Account status is ${user.status}` },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      return res.status(403).json({
        error: `Access denied. Account is ${user.status.toLowerCase()}. Please contact administrator.`,
      });
    }

    // Verify credentials
    let passwordValid = false;

    // Check hashed password in database if present
    if (user.password_hash) {
      passwordValid = verifyPassword(password, user.password_hash);
    }

    // A dedicated legacy identity can bootstrap the local password once.
    if (!passwordValid && !user.password_hash && user.email && user.auth_user_id &&
        !caRoles.includes(user.role) && !await isSchoolAuthIdentity(sql, user.auth_user_id)) {
      try {
        const { data: sbData, error: sbErr } = await schoolSupabase.auth.signInWithPassword({
          email: user.email,
          password,
        });
        if (!sbErr && sbData?.user?.id === user.auth_user_id) {
          passwordValid = true;
          verifiedAuthUserId = sbData.user.id;
          // Update password hash locally for offline resilience
          const newHash = hashPassword(password);
          if (internalUser) {
            const [updated] = await sql`
              UPDATE internal_users
              SET password_hash = ${newHash}, auth_user_id = ${sbData.user.id}
              WHERE id = ${user.id}
                AND token_version = ${user.token_version}
                AND password_hash IS NOT DISTINCT FROM ${user.password_hash}
              RETURNING id
            `;
            if (!updated) return res.status(401).json({ error: 'Credentials changed. Please sign in again.' });
          }
        }
      } catch {
        // Supabase check failed
      }
    }

    if (!passwordValid) {
      await logAudit({
        userId: user.id,
        action: 'FAILED_LOGIN',
        entity: 'AUTH',
        details: { identifier, reason: 'Incorrect password' },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Promote a verified legacy founder into the unified internal directory so
    // all subsequent sessions use the same RBAC and revocation architecture.
    if (!internalUser) {
      const localHash = hashPassword(password);
      const targetEmpId = user.employee_id || (await allocateFounderEmployeeId(user.email));
      [user] = await sql`
        INSERT INTO internal_users (
          id, auth_user_id, employee_id, full_name, email, password_hash,
          role, territory, status
        ) VALUES (
          ${user.id}, ${verifiedAuthUserId || user.id}, ${targetEmpId}, ${user.full_name},
          ${String(user.email).toLowerCase()}, ${localHash}, 'FOUNDER', 'Global', 'ACTIVE'
        )
        ON CONFLICT (email) DO NOTHING
        RETURNING id, auth_user_id, employee_id, full_name, email, phone,
                  role, manager_id, territory, status, token_version
      `;
      if (!user) return res.status(401).json({ error: 'Credentials changed. Please sign in again.' });
    }

    // Fetch assigned schools
    const schoolRows = TASK_WORKSPACE_ROLES.has(user.role) ? [] : await sql`
      WITH RECURSIVE reports AS (
        SELECT id FROM internal_users WHERE id = ${user.id}
        UNION ALL
        SELECT u.id FROM internal_users u JOIN reports r ON u.manager_id = r.id
        WHERE u.status = 'ACTIVE'
      )
      SELECT DISTINCT school_id FROM internal_user_schools
      WHERE user_id IN (SELECT id FROM reports)
    `;
    const assignedSchoolIds = schoolRows.map((r) => Number(r.school_id));

    const sessionContext = {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    };
    const session = await sql.begin(async (tx) => {
      const [activeUser] = await tx`
        UPDATE internal_users SET last_login = NOW()
        WHERE id = ${user.id} AND status = 'ACTIVE' AND token_version = ${user.token_version}
        RETURNING id
      `;
      return activeUser ? createSession(user, sessionContext, tx) : null;
    });
    if (!session) return res.status(401).json({ error: 'Credentials changed. Please sign in again.' });

    // Record login audit log
    await logAudit({
      userId: user.id,
      action: 'LOGIN',
      entity: 'AUTH',
      entityId: user.id,
      details: {
        role: user.role,
        employeeId: user.employee_id,
        assignedSchools: assignedSchoolIds,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    const isFounder = user.role === ROLES.FOUNDER || user.role === ROLES.SUPER_ADMIN;
    const overrides = await sql`
      SELECT permission, effect FROM internal_user_permission_overrides WHERE user_id = ${user.id}
    `;
    const permissions = getEffectivePermissions(user.role, overrides);

    return sendResponse(res, 200, {
      user: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        fullName: user.full_name,
        employee_id: user.employee_id,
        employeeId: user.employee_id,
        phone: user.phone,
        role: user.role,
        status: user.status,
        manager_id: user.manager_id,
        territory: user.territory,
        mustChangePassword:Boolean(user.must_change_password),
      },
      session,
      role: user.role,
      permissions,
      assignedSchools: assignedSchoolIds,
      isSuperAdmin: isFounder,
      admin: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        is_active: true,
      },
      founder: isFounder ? {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        is_active: true,
      } : null,
    });
  } catch (err) {
    console.error('[login] Error:', err);
    return res.status(500).json({ error: 'Internal server error during login' });
  }
});

// GET /api/super-admin/auth/me
router.get('/me', authenticateUser, async (req, res) => {
  try {
    if (req.user.legacyDirectory) {
      const actor = req.superAdmin;
      return sendResponse(res, 200, {
        user: req.user,
        role: req.user.role,
        permissions: req.user.permissions,
        assignedSchools: req.user.assignedSchoolIds,
        isSuperAdmin: actor.isSuperAdmin,
        admin: actor.isSuperAdmin ? {
          id: actor.id, email: actor.email, full_name: actor.fullName, is_active: true,
        } : null,
        founder: actor.founderId ? {
          id: actor.founderId, user_id: actor.id, email: actor.email,
          full_name: actor.fullName, role: actor.founderRole, is_active: true,
        } : null,
      });
    }
    return sendResponse(res, 200, {
      user: req.user,
      role: req.user.role,
      permissions: req.user.permissions,
      assignedSchools: req.user.assignedSchoolIds,
      isSuperAdmin: req.user.isFounder,
      admin: {
        id: req.user.id,
        email: req.user.email,
        full_name: req.user.fullName,
        role: req.user.role,
        is_active: true,
      },
      founder: req.user.isFounder ? {
        id: req.user.id,
        email: req.user.email,
        full_name: req.user.fullName,
        role: req.user.role,
        is_active: true,
      } : null,
    });
  } catch (err) {
    console.error('Error in /auth/me:', err);
    return res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// POST /api/super-admin/auth/logout
router.post('/logout', authenticateUser, async (req, res) => {
  try {
    await revokeSession(req.user.sessionId, req.user.id);
    await logAudit({
      userId: req.user.id,
      action: 'LOGOUT',
      entity: 'AUTH',
      entityId: req.user.id,
      details: { role: req.user.role, employeeId: req.user.employeeId },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return sendResponse(res, 200, { success: true, message: 'Logged out successfully' });
  } catch (err) {
    console.error('Error in /auth/logout:', err);
    return res.status(500).json({ error: 'Logout failed' });
  }
});

// POST /api/super-admin/auth/change-password
router.post('/change-password', authenticateUser, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    const { user } = req;
    const isCA = caRoles.includes(user.role);
    const minLength = isCA ? 12 : 8;
    if (typeof newPassword !== 'string' || newPassword.length < minLength || newPassword.length > 256) {
      return res.status(400).json({ error: `Use a new password of ${minLength}–256 characters.` });
    }

    if (user.legacyDirectory) {
      return res.status(409).json({ error: 'Sign in through the SuperAdmin login page before changing your password.' });
    }
    const checkPassword = async (tx, account) => {
      const authUserId = isCA || account.password_hash ? null : account.auth_user_id;
      if (!(isCA && account.must_change_password)) {
        // Older consoles omit the current password. Accept a recent sign-in
        // from the server's session record, never a client-supplied timestamp.
        if (currentPassword === undefined && user.sessionId) {
          const [recent] = await tx`
            SELECT id FROM internal_user_sessions
            WHERE id = ${user.sessionId} AND user_id = ${user.id}
              AND revoked_at IS NULL AND expires_at > now()
              AND created_at >= now() - interval '5 minutes'
          `;
          if (recent) {
            return verifyPassword(newPassword, account.password_hash)
              ? { status: 400, error: 'Choose a password different from your current one.' }
              : null;
          }
          return { status: 400, error: 'Enter your current password, or sign out and sign in again before changing it.' };
        }
        if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 256) {
          return { status: 400, error: 'Enter your current password.' };
        }
        let valid = verifyPassword(currentPassword, account.password_hash);
        if (!valid && authUserId && !await isSchoolAuthIdentity(tx, authUserId)) {
          const { data, error } = await schoolSupabase.auth.signInWithPassword({ email: user.email, password: currentPassword });
          if (error?.status >= 500) return { status: 502, error: 'Password verification is temporarily unavailable.' };
          valid = !error && data?.user?.id === authUserId;
        }
        if (!valid) return { status: 403, error: 'Current password is incorrect.' };
      }

      if (currentPassword === newPassword || verifyPassword(newPassword, account.password_hash)) {
        return { status: 400, error: 'Choose a password different from your current one.' };
      }
      return null;
    };

    const failure = await sql.begin(async (tx) => {
        const [account] = await tx`
          SELECT auth_user_id, password_hash, token_version, role, status,
                 COALESCE((to_jsonb(internal_users)->>'must_change_password')::boolean, false) AS must_change_password
          FROM internal_users WHERE id = ${user.id} FOR UPDATE
        `;
        if (!account || account.status !== 'ACTIVE' || account.role.toUpperCase() !== user.role ||
            account.token_version !== req.authenticatedTokenVersion) {
          return { status: 401, error: 'Session was invalidated. Please sign in again.' };
        }
        const error = await checkPassword(tx, account);
        if (error) return error;

        const newHash = hashPassword(newPassword);
        await tx`
          UPDATE internal_users SET password_hash = ${newHash}, token_version = token_version + 1, updated_at = NOW()
          WHERE id = ${user.id}
        `;
        if (isCA && account.must_change_password) {
          await tx`UPDATE internal_users SET must_change_password = false WHERE id = ${user.id}`;
        }
        await revokeAllUserSessions(user.id, tx);
        return null;
      });
    if (failure) return res.status(failure.status).json({ error: failure.error });

    await logAudit({
      userId: user.id,
      action: 'PASSWORD_RESET',
      entity: 'USER',
      entityId: user.id,
      details: { selfReset: true },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return sendResponse(res, 200, { success: true, message: 'Password changed successfully' });
  } catch (err) {
    console.error('Error changing password:', err.code || err.name);
    return res.status(500).json({ error: 'Failed to change password' });
  }
});

// POST /api/super-admin/auth/refresh
router.post('/refresh', async (req, res) => {
  try {
    const { refresh_token } = req.body;
    if (!refresh_token) {
      return res.status(400).json({ error: 'refresh_token is required' });
    }

    const session = await rotateSession(refresh_token, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    if (!session) return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    return sendResponse(res, 200, session);
  } catch (err) {
    console.error('Error refreshing session:', err);
    return res.status(500).json({ error: 'Failed to refresh session' });
  }
});

module.exports = router;
