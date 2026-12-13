const express = require('express');
const crmSql = require('../../config/crmDb');
const schoolSql = require('../../config/db');
const { sendResponse } = require('../../utils/apiResponse');
const { authenticateUser } = require('../../middleware/rbac');
const { CrmError, sendCrmError } = require('../../services/crm/errors');
const field = require('../../services/crm/fieldVisits');
const { territoryScope, schoolFor, uuid } = require('../../services/crm/territory');

const ALLOWED = new Set(['SALES_EXECUTIVE', 'SALES_MANAGER', 'FOUNDER', 'SUPER_ADMIN']);

function fieldScope(user) {
  if (!user?.id) throw new CrmError(401, 'Authentication required', 'UNAUTHENTICATED');
  if (!ALLOWED.has(user.role) && !user.isFounder) {
    throw new CrmError(403, 'Field sales access denied', 'SCOPE_DENIED');
  }
  const platform = Boolean(user.isFounder);
  return {
    kind: platform ? 'platform' : 'owner',
    founderId: user.id,
    canWrite: true,
    actor: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      managerId: user.managerId || null,
    },
  };
}

async function teamIdsFor(user) {
  if (user.isFounder) return null;
  const rows = await schoolSql`
    SELECT id FROM internal_users
    WHERE status = 'ACTIVE' AND (id = ${user.id} OR manager_id = ${user.id})
  `;
  return rows.map((row) => row.id);
}

const router = express.Router();
router.use(authenticateUser);

async function writesTerritoryActivity(req, territory) {
  if (req.method === 'GET') return false;
  if (/^\/day\//.test(req.path) || req.path === '/visits/check-in') {
    const checkIn = req.path === '/visits/check-in';
    const accountId = checkIn && req.body?.school_account_id ? uuid(req.body.school_account_id) : null;
    const leadId = checkIn && req.body?.lead_id ? uuid(req.body.lead_id) : null;
    const [result] = await crmSql`
      SELECT EXISTS(SELECT 1 FROM sales_field_days WHERE executive_id=${territory.executiveId}
        AND date=${field.kolkataDate()}::date AND territory_activity IS NOT NULL)
        OR EXISTS(SELECT 1 FROM crm_territory_schools WHERE account_id=${accountId}::uuid
          OR account_id=(SELECT account_id FROM enquiries WHERE id=${leadId}::uuid)) AS territory_activity`;
    return result.territory_activity;
  }
  const match = /^\/visits\/([\da-f-]{36})(?:\/|$)/i.exec(req.path);
  if (!match) return false;
  const [visit] = await crmSql`
    SELECT (d.territory_activity IS NOT NULL OR t.account_id IS NOT NULL) AS territory_visit
    FROM sales_visits v JOIN sales_field_days d ON d.id=v.field_day_id
    LEFT JOIN crm_territory_schools t ON t.account_id=v.school_account_id WHERE v.id=${uuid(match[1])}`;
  return Boolean(visit?.territory_visit);
}

const guard = (handler) => async (req, res) => {
  try {
    if(req.user.isFounder && !req.superAdmin?.isSuperAdmin && req.superAdmin?.founderRole==='APPROVER') {
      throw new CrmError(403,'An active sales assignment is required','SCOPE_DENIED');
    }
    let scope;
    const scopedRole = req.user.role === 'TERRITORY_SUPER_ADMIN';
    const territory = scopedRole || req.user.isFounder
      ? await territoryScope(crmSql, req.user, req.superAdmin) : null;
    if (territory?.ownerId) {
      const planning = req.method === 'GET' && ['/plan', '/schools/search'].includes(req.path) ||
        req.method === 'POST' && req.path === '/plan/stops' ||
        req.method === 'DELETE' && /^\/plan\/stops\/[^/]+$/.test(req.path);
      if (planning) {
        scope = { kind: 'owner', actor: territory.actor, founderId: territory.executiveId, territory };
      } else {
        if (scopedRole || await writesTerritoryActivity(req, territory)) {
          throw new CrmError(403, 'Open My Territory to record field activity', 'USE_TERRITORY_WORKSPACE');
        }
        scope = fieldScope(req.user);
      }
    } else {
      scope = fieldScope(req.user);
    }
    if (!scope.territory && scope.kind==='owner') {
      scope.salesOwner=scope.founderId;
      if(req.path==='/schools' && req.method==='POST') {
        const [binding]=await require('../../services/crm/salesAccess').bindReps(crmSql,[{
          id:req.user.id,role:req.user.role,email:req.user.email,full_name:req.user.fullName,auth_user_id:req.user.authUserId,
        }]);
        if(!binding) throw new CrmError(403,'No sales owner mapping','SCOPE_REQUIRED');
      }
      const accountId=req.body?.school_account_id || /^\/schools\/([a-f0-9-]{36})\//i.exec(req.path)?.[1];
      if(accountId){
        const [school]=await crmSql`SELECT id FROM crm_accounts WHERE id=${uuid(accountId)} AND vertical='SCHOOL'
          AND archived_at IS NULL AND (owner_founder_id IS NULL OR owner_founder_id=${scope.salesOwner})
          AND NOT EXISTS(SELECT 1 FROM crm_territory_schools ts WHERE ts.account_id=crm_accounts.id)`;
        if(!school) throw new CrmError(404,'School not found','NOT_FOUND');
      }
    }
    await handler(req, res, scope);
  } catch (err) {
    return sendCrmError(res, err, { path: req.path });
  }
};

router.post('/day/start', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.startDay(crmSql, scope, req.body || {}));
}));

router.post('/day/end', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.endDay(crmSql, scope, req.body || {}));
}));

router.post('/day/reopen', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.reopenDay(crmSql, scope));
}));

router.get('/home-base', guard(async (req, res, scope) => {
  const id = scope.kind === 'platform' && req.query.executive_id ? req.query.executive_id : scope.founderId;
  const row = await field.getHomeBase(crmSql, id);
  const own = id === scope.founderId;
  return sendResponse(res, 200, field.publicHomeBase(row, { revealCoordinates: own }));
}));

router.put('/home-base', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.setHomeBase(crmSql, scope.founderId, req.body || {}));
}));

router.post('/visits/check-in', guard(async (req, res, scope) => {
  return sendResponse(res, 201, await field.checkIn(crmSql, scope, req.body || {}));
}));

router.get('/visits/:id', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.getVisit(crmSql, scope, req.params.id));
}));

router.patch('/visits/:id', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.updateVisit(crmSql, scope, req.params.id, req.body || {}));
}));

router.post('/visits/:id/complete', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.completeVisit(crmSql, scope, req.params.id, req.body || {}));
}));

router.get('/schools/search', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.searchSchoolsForPlan(crmSql, req.query.q, scope.territory?.ownerId, scope.salesOwner));
}));

router.get('/plan', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.getPlan(crmSql, scope, req.query.date));
}));

router.post('/plan/stops', guard(async (req, res, scope) => {
  const body = req.body || {};
  const addStop = await crmSql.begin(async (tx) => {
    if (scope.territory) await schoolFor(tx, scope.territory, uuid(body.school_account_id), true);
    return field.addPlanStop(tx, scope, body);
  });
  return sendResponse(res, 201, addStop);
}));

router.delete('/plan/stops/:id', guard(async (req, res, scope) => {
  const result = scope.territory
    ? await crmSql.begin(async (tx) => {
      const visitId = uuid(req.params.id);
      const [visit] = await tx`SELECT school_account_id FROM sales_visits WHERE id=${visitId} AND executive_id=${scope.founderId}`;
      if (!visit?.school_account_id) throw new CrmError(404, 'Planned stop not found', 'NOT_FOUND');
      await schoolFor(tx, scope.territory, visit.school_account_id, true);
      return field.removePlanStop(tx, scope, visitId);
    })
    : await field.removePlanStop(crmSql, scope, req.params.id);
  return sendResponse(res, 200, result);
}));

router.get('/today', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.todaySummary(crmSql, scope));
}));

router.post('/schools/duplicates', guard(async (req, res, scope) => {
  const results = await field.findDuplicateSchools(crmSql, req.body || {},scope.salesOwner);
  if(results.some(row=>!row.id)) throw new CrmError(409,'Ask a founder to review a possible match assigned to another rep.','POSSIBLE_DUPLICATE');
  return sendResponse(res, 200, results);
}));

router.post('/schools', guard(async (req, res, scope) => {
  return sendResponse(res, 201, await field.createUnplannedSchool(crmSql, scope, req.body || {}));
}));

router.put('/schools/:id/profile', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.upsertSalesProfile(crmSql, scope, req.params.id, req.body || {}));
}));

router.post('/schools/:id/contacts', guard(async (req, res, scope) => {
  return sendResponse(res, 201, await field.addDecisionMaker(crmSql, scope, req.params.id, req.body || {}));
}));

router.post('/visits/:id/demo', guard(async (req, res, scope) => {
  return sendResponse(res, 201, await field.recordDemo(crmSql, scope, req.params.id, req.body || {}));
}));

router.post('/visits/:id/skip', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.skipVisit(crmSql, scope, req.params.id, req.body || {}));
}));

router.get('/followups', guard(async (req, res, scope) => {
  return sendResponse(res, 200, await field.listFollowups(crmSql, scope));
}));

router.get('/team', guard(async (req, res, scope) => {
  const ids = await teamIdsFor(req.user);
  return sendResponse(res, 200, await field.teamBoard(crmSql, scope, ids));
}));

router.get('/visits/:id/timeline', guard(async (req, res, scope) => {
  const [visit] = await crmSql`SELECT executive_id FROM sales_visits WHERE id = ${req.params.id}`;
  if (!visit) throw new CrmError(404, 'Visit not found', 'NOT_FOUND');
  if (scope.kind !== 'platform' && visit.executive_id !== scope.founderId) {
    throw new CrmError(404, 'Visit not found', 'NOT_FOUND');
  }
  const rows = await crmSql`SELECT * FROM sales_visit_events WHERE visit_id = ${req.params.id} ORDER BY occurred_at`;
  return sendResponse(res, 200, rows);
}));

module.exports = router;
