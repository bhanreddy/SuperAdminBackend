const express = require('express');
const multer = require('multer');
const crmSql = require('../../config/crmDb');
const schoolSql = require('../../config/db');
const { schoolSupabaseAdmin } = require('../../config/supabase');
const { authenticateUser } = require('../../middleware/rbac');
const { sendResponse } = require('../../utils/apiResponse');
const { CrmError, sendCrmError } = require('../../services/crm/errors');
const territory = require('../../services/crm/territory');
const trips = require('../../services/crm/territoryTrips');
const reporting = require('../../services/crm/territoryReporting');
const assets = require('../../services/crm/territoryAssets');
const imports = require('../../services/crm/territoryImport');
const maps = require('../../services/crm/territoryMaps');
const { readSources, SOURCE_FIELDS } = require('../../services/crm/territorySource');
const { kolkataDate } = require('../../services/crm/fieldVisits');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 6, fields: 5, fieldSize: 4096 } });
const uploadSources = upload.fields(SOURCE_FIELDS.map((name) => ({ name, maxCount: 1 })));
const uploadAsset = upload.single('file');

async function serveBrochure(req, res) {
  try {
    const link = await assets.assetLink(crmSql, schoolSupabaseAdmin.storage, req.params.id, { download: req.query.download === '1' });
    res.set('Cache-Control', 'no-store').redirect(302, link);
  } catch (error) {
    sendCrmError(res, error, { area: 'public_brochure' });
  }
}

router.get('/brochures/:id', serveBrochure);
router.use(authenticateUser);
router.use(async (req,res,next) => {
  try {
    req.territory = await territory.territoryScope(crmSql, req.user, req.superAdmin);
    res.set('Cache-Control', 'private, no-store');
    return next();
  } catch (error) { return sendCrmError(res, error, { area: 'territory_access' }); }
});

function guard(handler, manage = false) {
  return async (req,res) => {
    try {
      if (manage) territory.managerOnly(req.territory);
      return sendResponse(res, 200, await handler(req, req.territory));
    } catch (error) { return sendCrmError(res, error, { path: req.path }); }
  };
}

function receive(middleware, manage = false) {
  return (req,res,next) => {
    if (manage && !req.territory.manager) return res.status(403).json({ error: 'Territory management permission required' });
    return middleware(req,res,(error) => {
      if (error) return sendCrmError(res, new CrmError(422, 'Upload the required files (up to 5 MB each)', 'TERRITORY_UPLOAD'), { path: req.path });
      return next();
    });
  };
}

router.get('/today', guard((req,s) => territory.today(crmSql,s,req.query)));
router.get('/schools', guard((req,s) => territory.listSchools(crmSql,s,req.query)));
router.get('/schools/districts', guard((req,s) => territory.listSchoolDistricts(crmSql,s)));
router.get('/schools/mandals', guard((req,s) => territory.listSchoolMandals(crmSql,s,req.query)));
router.get('/schools/:id', guard((req,s) => territory.getSchool(crmSql,s,req.params.id)));
router.post('/schools/:id/events', guard((req,s) => territory.schoolEvent(crmSql,s,req.params.id,req.body || {})));
router.put('/schools/:id/pin', guard((req,s) => territory.setPin(crmSql,s,req.params.id,req.body || {})));
router.post('/schools/:id/visits', guard((req,s) => territory.logVisit(crmSql,s,req.params.id,req.body || {})));
router.post('/schools/:id/demos', guard((req,s) => territory.bookDemo(crmSql,s,req.params.id,req.body || {})));
router.post('/schools/:id/contacts', guard((req,s) => territory.addContact(crmSql,s,req.params.id,req.body || {})));
router.put('/schools/:id/followups/:followupId', guard((req,s) => territory.completeFollowup(crmSql,s,req.params.id,req.params.followupId)));
router.post('/schools/:id/transfer', guard((req,s) => territory.transfer(crmSql,schoolSql,s,req.params.id,req.body || {}), true));

router.get('/days', guard((req,s) => trips.listDays(crmSql,s,req.query)));
router.post('/days/draft', guard((req,s) => trips.draftSchedule(crmSql,s,req.body?.monday), true));
router.get('/days/:id', guard((req,s) => trips.tripDetails(crmSql,s,req.params.id)));
router.put('/days/:id/stops/:visitId/appointment', guard((req,s) => trips.confirmAppointment(crmSql,s,req.params.id,req.params.visitId,req.body?.at)));
router.post('/days/:id/route', guard((req,s) => trips.calculateTrip(crmSql,s,req.params.id,req.body || {})));
router.put('/days/:id/status', guard((req,s) => trips.changeDayStatus(crmSql,s,req.params.id,req.body?.action)));
router.put('/days/:id/actual', guard((req,s) => trips.recordActual(crmSql,s,req.params.id,req.body || {})));
router.get('/mileage', guard((req,s) => trips.mileage(crmSql,s,req.query.vehicle,req.query.vehicle_label)));
router.post('/mileage', guard((req,s) => trips.addRefill(crmSql,s,req.body || {})));
router.get('/settings', guard((req) => trips.baseAndBudget(crmSql,req.query.month || kolkataDate()), true));
router.put('/settings/base', guard((req,s) => trips.setBase(crmSql,s,req.body || {}), true));
router.put('/settings/budget', guard((req,s) => trips.setBudget(crmSql,s,req.body || {}), true));

router.get('/assets', guard((req,s) => assets.listBrochures(crmSql,s,req.query.after)));
router.post('/assets', receive(uploadAsset), guard((req,s) => assets.uploadAsset(crmSql,schoolSupabaseAdmin.storage,s,req.file,req.body || {})));
router.put('/assets/:id/publication', guard((req,s) => assets.publish(crmSql,s,req.params.id,req.body?.published), true));
router.get('/assets/:id/link', guard(async (req,s) => ({
  url: await assets.assetLink(crmSql,schoolSupabaseAdmin.storage,req.params.id,{scope:s,download:req.query.download === '1'}),
})));

router.get('/management/report', guard((req,s) => reporting.report(crmSql,s), true));
router.get('/management/research', guard((req,s) => reporting.research(crmSql,s,req.query), true));
router.post('/management/map-candidates', receive(uploadAsset,true), guard((req,s) => maps.importCandidates(crmSql,s,req.file?.buffer), true));
router.get('/management/directory', guard(() => imports.directoryUsers(schoolSql), true));
router.get('/management/export', async (req,res) => {
  try {
    const csv = await reporting.exportSchools(crmSql, req.territory);
    res.attachment('schoolims-territories.csv').type('text/csv').send(csv);
  } catch (error) { return sendCrmError(res,error,{ path:req.path }); }
});
router.post('/management/imports', receive(uploadSources, true), guard(async (req,s) => {
  let selected;
  try { selected = JSON.parse(req.body?.bindings || 'null'); } catch { /* Binding validation reports a readable error. */ }
  const buffers = Object.fromEntries(SOURCE_FIELDS.map((name) => [name, req.files?.[name]?.[0]?.buffer]));
  let source;
  try { source = readSources(buffers); } catch (error) {
    if (error instanceof CrmError) throw error;
    throw new CrmError(422, 'The source workbook or CSV could not be read', 'INVALID_TERRITORY_SOURCE');
  }
  return imports.previewImport(crmSql,schoolSql,s,source,selected);
}, true));
router.post('/management/imports/:id/apply', guard((req,s) => {
  territory.required(req.body?.confirm === true, 'Confirm the account scope and import preview before applying');
  return imports.applyImport(crmSql,schoolSql,s,territory.uuid(req.params.id),req.body?.accept_unresolved === true);
}, true));

module.exports = router;
