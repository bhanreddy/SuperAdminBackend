const express = require('express');
const sql = require('../../config/db');
const { sendResponse } = require('../../utils/apiResponse');
const { authenticateUser, requirePermission, requireAnyPermission } = require('../../middleware/rbac');
const { PERMISSIONS, ROLES, canManageRole } = require('../../config/rbac');
const { logAudit } = require('../../services/auditLogger');

const router = express.Router();
router.use(authenticateUser);

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const priorities = ['low', 'medium', 'high', 'critical'];
const statuses = ['open', 'in_progress', 'waiting_on_client', 'escalated', 'reopened', 'resolved', 'closed'];

router.param('id', (req, res, next, id) => {
  if (!uuidPattern.test(id)) return res.status(400).json({ error: 'Invalid ticket id' });
  next();
});

const has = (user, permission) => user.isFounder || user.permissions.includes(permission);
const assignedSchool = (user, id) => user.assignedSchoolIds.includes(Number(id));
const canReadAll = (user) => has(user, PERMISSIONS.COMPLAINTS_READ_ALL);
const canReadSchool = (user, id) =>
  canReadAll(user) || has(user, PERMISSIONS.SCHOOLS_READ_ALL) || assignedSchool(user, id);
const canWriteSchool = (user, id) => user.isFounder || assignedSchool(user, id);

function schoolIdFrom(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function canSeeTicket(user, ticket) {
  return canReadSchool(user, ticket.school_id) && (
    canReadAll(user) || has(user, PERMISSIONS.SCHOOLS_READ_ALL) || has(user, PERMISSIONS.COMPLAINTS_MANAGE)
    || ticket.assigned_to === user.id || ticket.raised_by === user.id
  );
}

function ticketCapabilities(user, ticket) {
  const can_manage = canWriteSchool(user, ticket.school_id) && has(user, PERMISSIONS.COMPLAINTS_MANAGE);
  const can_update = can_manage || (canWriteSchool(user, ticket.school_id)
    && has(user, PERMISSIONS.COMPLAINTS_UPDATE_ASSIGNED) && ticket.assigned_to === user.id);
  const can_note = can_update || (canWriteSchool(user, ticket.school_id)
    && has(user, PERMISSIONS.COMPLAINTS_CREATE) && ticket.raised_by === user.id);
  return { ...ticket, can_manage, can_update, can_note };
}

function selectTickets(db) {
  return db`
    SELECT c.id, c.school_id, c.ticket_no, c.ticket_no AS ticket_number,
           c.title, c.description, c.category, UPPER(c.priority::text) AS priority,
           UPPER(c.status::text) AS status, c.resolution, c.resolved_at,
           c.created_at, c.updated_at, c.raised_by, c.assigned_to,
           s.name AS school_name, s.code AS school_code,
           COALESCE(creator.full_name, school_creator.display_name) AS created_by_name,
           COALESCE(assignee.full_name, school_assignee.display_name) AS assigned_to_name
    FROM complaints c
    JOIN schools s ON s.id = c.school_id
    LEFT JOIN internal_users creator ON creator.id = c.raised_by
    LEFT JOIN internal_users assignee ON assignee.id = c.assigned_to
    LEFT JOIN users school_raiser ON school_raiser.id = c.raised_by AND school_raiser.school_id = c.school_id
    LEFT JOIN persons school_creator ON school_creator.id = school_raiser.person_id AND school_creator.school_id = c.school_id
    LEFT JOIN users school_assigned ON school_assigned.id = c.assigned_to AND school_assigned.school_id = c.school_id
    LEFT JOIN persons school_assignee ON school_assignee.id = school_assigned.person_id AND school_assignee.school_id = c.school_id
  `;
}

async function getTicket(db, id, lock = false) {
  const [ticket] = await db`
    ${selectTickets(db)} WHERE c.id = ${id} AND c.deleted_at IS NULL
    ${lock ? db`FOR UPDATE OF c` : db``}
  `;
  return ticket;
}

async function validateAssignee(db, actor, assigneeId, schoolId) {
  if (!uuidPattern.test(String(assigneeId))) return 'Invalid assignee id';
  const [target] = await db`
    SELECT u.id, u.role, u.manager_id,
           EXISTS (SELECT 1 FROM internal_user_schools
                   WHERE user_id = u.id AND school_id = ${schoolId}) AS has_school_access
    FROM internal_users u
    WHERE u.id = ${assigneeId} AND u.status = 'ACTIVE'
  `;
  if (!target || ![ROLES.SUPPORT_EXECUTIVE, ROLES.TECHNICAL_SUPPORT].includes(target.role)) {
    return 'Assignee must be an active Support Executive or Technical Support user';
  }
  if (!target.has_school_access) return 'Assignee is not authorized for this school';
  if (target.id !== actor.id && !actor.isFounder &&
      (target.manager_id !== actor.id || !canManageRole(actor.role, target.role))) {
    return 'Assignee must be a support team member who reports to you';
  }
  return null;
}

router.get('/schools', requireAnyPermission(PERMISSIONS.COMPLAINTS_READ, PERMISSIONS.COMPLAINTS_CREATE), async (req, res) => {
  try {
    const user = req.user;
    const unrestricted = canReadAll(user) || has(user, PERMISSIONS.SCHOOLS_READ_ALL);
    const rows = await sql`
      SELECT id, name FROM schools
      WHERE ${unrestricted} OR id = ANY(${sql.array(user.assignedSchoolIds)}::int[])
      ORDER BY name, id
    `;
    return sendResponse(res, 200, { success: true, data: rows.map((row) => ({
      ...row, can_create: has(user, PERMISSIONS.COMPLAINTS_CREATE) && canWriteSchool(user, row.id),
    })) });
  } catch (err) {
    console.error('Error listing support schools:', err);
    return res.status(500).json({ error: 'Failed to list support schools' });
  }
});

router.get('/tickets', requirePermission(PERMISSIONS.COMPLAINTS_READ), async (req, res) => {
  try {
    const user = req.user;
    const { school_id, status, priority, category, assigned_to } = req.query;
    const defaultScope = !user.isFounder && has(user, PERMISSIONS.COMPLAINTS_MANAGE) ? 'assigned' : 'mine';
    const scope = req.query.scope ?? (school_id === undefined ? defaultScope : 'school');
    const schoolId = schoolIdFrom(school_id);
    if (!['mine', 'assigned', 'school', 'all'].includes(scope) ||
        (scope === 'school' ? !schoolId : school_id !== undefined)) {
      return res.status(400).json({ error: 'Choose a valid complaint scope and school' });
    }
    if ((scope === 'all' && !canReadAll(user)) ||
        (scope === 'school' && !canReadSchool(user, schoolId))) {
      return res.status(403).json({ error: 'Access denied to this complaint scope' });
    }
    if (assigned_to !== undefined && !uuidPattern.test(String(assigned_to))) {
      return res.status(400).json({ error: 'Invalid assignee id' });
    }

    const hasGlobalRead = canReadAll(user) || has(user, PERMISSIONS.SCHOOLS_READ_ALL);
    const mine = scope === 'mine' ||
      (!has(user, PERMISSIONS.COMPLAINTS_MANAGE) && (scope === 'assigned' || (scope === 'school' && !hasGlobalRead)));
    const needsAssignedSchool = scope === 'assigned' || (scope === 'mine' && !hasGlobalRead);
    const rows = await sql`
      ${selectTickets(sql)}
      WHERE c.deleted_at IS NULL
        ${scope === 'school' ? sql`AND c.school_id = ${schoolId}` : sql``}
        ${needsAssignedSchool ? sql`AND c.school_id = ANY(${sql.array(user.assignedSchoolIds)}::int[])` : sql``}
        ${mine ? sql`AND (c.assigned_to = ${user.id} OR c.raised_by = ${user.id})` : sql``}
        ${status ? sql`AND c.status::text = ${String(status).toLowerCase()}` : sql``}
        ${priority ? sql`AND c.priority::text = ${String(priority).toLowerCase()}` : sql``}
        ${category ? sql`AND c.category = ${String(category)}` : sql``}
        ${assigned_to ? sql`AND c.assigned_to = ${assigned_to}` : sql``}
      ORDER BY c.created_at DESC, c.id DESC LIMIT 200
    `;
    return sendResponse(res, 200, { success: true, data: rows.map((row) => ticketCapabilities(user, row)) });
  } catch (err) {
    console.error('Error fetching complaints:', err);
    return res.status(500).json({ error: 'Failed to fetch tickets' });
  }
});

async function getNotes(db, id) {
  return db`
    SELECT n.id, n.note, n.is_internal, n.created_at, n.author_name, u.role AS author_role
    FROM support_ticket_notes n LEFT JOIN internal_users u ON u.id = n.author_id
    WHERE n.ticket_id = ${id} ORDER BY n.created_at, n.id
  `;
}

for (const path of ['/tickets/:id', '/tickets/:id/notes']) {
  router.get(path, requirePermission(PERMISSIONS.COMPLAINTS_READ), async (req, res) => {
    try {
      const ticket = await getTicket(sql, req.params.id);
      if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
      if (!canSeeTicket(req.user, ticket)) return res.status(403).json({ error: 'Access denied to this ticket' });
      const notes = await getNotes(sql, ticket.id);
      return sendResponse(res, 200, {
        success: true,
        data: path.endsWith('/notes') ? notes : { ...ticketCapabilities(req.user, ticket), notes },
      });
    } catch (err) {
      console.error('Error fetching ticket:', err);
      return res.status(500).json({ error: 'Failed to fetch ticket' });
    }
  });
}

router.post('/tickets', requirePermission(PERMISSIONS.COMPLAINTS_CREATE), async (req, res) => {
  try {
    const { school_id, title, description, category = 'SOFTWARE_BUG', priority = 'MEDIUM', assigned_to } = req.body || {};
    const schoolId = schoolIdFrom(school_id);
    if (!schoolId) return res.status(400).json({ error: 'Valid school_id is required' });
    if (!canWriteSchool(req.user, schoolId)) return res.status(403).json({ error: 'Access denied to this school' });
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 200 ||
        typeof description !== 'string' || !description.trim()) {
      return res.status(400).json({ error: 'A title of up to 200 characters and a description are required' });
    }
    const level = String(priority).toLowerCase();
    if (!priorities.includes(level)) return res.status(400).json({ error: 'Invalid priority' });
    if (typeof category !== 'string' || !category.trim() || category.trim().length > 50) {
      return res.status(400).json({ error: 'Invalid category' });
    }
    const [school] = await sql`SELECT id FROM schools WHERE id = ${schoolId}`;
    if (!school) {
      return res.status(404).json({ error: 'School not found' });
    }

    let assignee = assigned_to || null;
    if ([ROLES.SUPPORT_EXECUTIVE, ROLES.TECHNICAL_SUPPORT].includes(req.user.role)) assignee = req.user.id;
    if (assignee && assignee !== req.user.id) {
      if (!has(req.user, PERMISSIONS.COMPLAINTS_MANAGE)) {
        return res.status(403).json({ error: 'Only complaint managers can assign another user' });
      }
      const error = await validateAssignee(sql, req.user, assignee, schoolId);
      if (error) return res.status(400).json({ error });
    }

    const [created] = await sql`
      INSERT INTO complaints (school_id, title, description, category, priority, status, raised_by, assigned_to)
      VALUES (${schoolId}, ${title.trim()}, ${description.trim()}, ${category.trim()}, ${level}, 'open', ${req.user.id}, ${assignee})
      RETURNING id
    `;
    const ticket = await getTicket(sql, created.id);
    await logAudit({
      userId: req.user.id, action: 'COMPLAINT_CREATED', entity: 'COMPLAINT', entityId: created.id,
      details: { schoolId, priority: level, category }, schoolId,
    });
    return sendResponse(res, 201, { success: true, data: ticketCapabilities(req.user, ticket) });
  } catch (err) {
    console.error('Error creating complaint:', err);
    return res.status(500).json({ error: 'Failed to create ticket' });
  }
});

router.patch('/tickets/:id', requireAnyPermission(PERMISSIONS.COMPLAINTS_MANAGE, PERMISSIONS.COMPLAINTS_UPDATE_ASSIGNED), async (req, res) => {
  try {
    const { status, priority, assigned_to, resolution } = req.body || {};
    const nextStatus = status === undefined ? null : String(status).toLowerCase();
    const nextPriority = priority === undefined ? null : String(priority).toLowerCase();
    if ((nextStatus !== null && !statuses.includes(nextStatus)) ||
        (nextPriority !== null && !priorities.includes(nextPriority)) ||
        (resolution !== undefined && resolution !== null && typeof resolution !== 'string')) {
      return res.status(400).json({ error: 'Invalid ticket status, priority, or resolution' });
    }

    const result = await sql.begin(async (tx) => {
      const existing = await getTicket(tx, req.params.id, true);
      if (!existing) return { status: 404, error: 'Ticket not found' };
      const caps = ticketCapabilities(req.user, existing);
      if (!caps.can_update) return { status: 403, error: 'Access denied to update this ticket' };
      if (!caps.can_manage && (priority !== undefined || assigned_to !== undefined)) {
        return { status: 403, error: 'Only complaint managers can change priority or assignment' };
      }
      const nextAssignee = assigned_to === undefined ? existing.assigned_to : assigned_to;
      if (assigned_to !== undefined && nextAssignee !== null && nextAssignee !== existing.assigned_to) {
        const error = await validateAssignee(tx, req.user, nextAssignee, existing.school_id);
        if (error) return { status: 400, error };
      }
      const statusChanged = nextStatus !== null && nextStatus !== existing.status.toLowerCase();
      const resolved = ['resolved', 'closed'].includes(nextStatus);
      await tx`
        UPDATE complaints
        SET status = COALESCE(${nextStatus}, status), priority = COALESCE(${nextPriority}, priority),
            assigned_to = ${nextAssignee},
            resolution = ${resolution === undefined ? existing.resolution : resolution?.trim() || null},
            resolved_by = CASE WHEN ${statusChanged} THEN ${resolved ? req.user.id : null} ELSE resolved_by END,
            resolved_at = CASE WHEN ${statusChanged} THEN ${resolved ? tx`NOW()` : tx`NULL`} ELSE resolved_at END,
            updated_at = NOW()
        WHERE id = ${existing.id} AND school_id = ${existing.school_id} AND deleted_at IS NULL
      `;
      return { existing, updated: await getTicket(tx, existing.id) };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    const { existing, updated } = result;
    await logAudit({
      userId: req.user.id, action: 'TICKET_UPDATED', entity: 'COMPLAINT', entityId: updated.id,
      details: { previousStatus: existing.status, newStatus: updated.status, priority: updated.priority, assignedTo: updated.assigned_to },
      schoolId: updated.school_id,
    });
    return sendResponse(res, 200, { success: true, data: ticketCapabilities(req.user, updated) });
  } catch (err) {
    console.error('Error updating ticket:', err);
    return res.status(500).json({ error: 'Failed to update ticket' });
  }
});

router.post('/tickets/:id/notes', requirePermission(PERMISSIONS.COMPLAINTS_READ), async (req, res) => {
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
    if (note.length < 2) return res.status(400).json({ error: 'Note cannot be empty' });
    const result = await sql.begin(async (tx) => {
      const ticket = await getTicket(tx, req.params.id, true);
      if (!ticket) return { status: 404, error: 'Ticket not found' };
      if (!ticketCapabilities(req.user, ticket).can_note) {
        return { status: 403, error: 'Access denied to add notes to this ticket' };
      }
      const [created] = await tx`
        INSERT INTO support_ticket_notes (ticket_id, author_id, author_name, note, is_internal)
        VALUES (${ticket.id}, ${req.user.id}, ${req.user.fullName}, ${note}, ${req.body.is_internal === true})
        RETURNING *
      `;
      return { created };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    return sendResponse(res, 201, { success: true, data: result.created });
  } catch (err) {
    console.error('Error adding ticket note:', err);
    return res.status(500).json({ error: 'Failed to add note' });
  }
});

module.exports = router;
