const router = require('express').Router();
const db = require('../../config/crmDb');
const directory = require('../../config/db');
const config = require('../../config/env');
const { authenticateUser } = require('../../middleware/rbac');
const { sendCrmError, CrmError } = require('../../services/crm/errors');
const { salesAccess } = require('../../services/crm/salesAccess');
const { callbacks, editCallback } = require('../../services/crm/salesFollowups');
const { list, detail } = require('../../services/crm/salesWorkspace');
const { runCommand, capture } = require('../../services/crm/salesCommands');
const { targets, performance } = require('../../services/crm/salesPerformance');
const { buildIntelligence, ensureSchoolIntakeSchema } = require('../../services/schoolIntake');
const { provisionerFor } = require('./crmSalesRoutes');
router.use(authenticateUser);
const guard = (fn) => async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!config.crmFeatures.salesWorkspace)
      throw new CrmError(404, 'Sales workspace is disabled', 'FEATURE_DISABLED');
    const a = await salesAccess(db, directory, req.user, req.superAdmin);
    const data = await fn(req, a);
    res.json(data);
  } catch (error) {
    let err = error;
    if (err.code === '23505')
      err = new CrmError(
        409,
        'A duplicate or pending record already exists. Refresh and check the existing record.',
        'DUPLICATE'
      );
    if (['22P02', '22007', '22008', '22003', '22001', '23514'].includes(err.code))
      err = new CrmError(422, 'Check the selected record, dates and amounts.', 'INVALID_INPUT');
    sendCrmError(res, err, { path: req.path });
  }
};
router.get(
  '/followups',
  guard((req, a) => callbacks(db, a, req.query.offset))
);
router.post(
  '/followups/:id',
  guard((req, a) => editCallback(db, a, req.params.id, req.body || {}))
);
router.get(
  '/opportunities',
  guard((req, a) => list(db, a, req.query))
);
router.post(
  '/opportunities',
  guard((req, a) => capture(db, directory, a, req.body || {}))
);
router.get(
  '/opportunities/:id',
  guard((req, a) => detail(db, a, req.params.id))
);
router.post(
  '/opportunities/:id/actions',
  guard((req, a) =>
    runCommand(db, directory, a, req.params.id, req.body || {}, {
      inspect: async (dossier) => {
        await ensureSchoolIntakeSchema();
        return buildIntelligence(dossier);
      },
      provisioner: provisionerFor(req),
    })
  )
);
router.get(
  '/performance',
  guard((req, a) => performance(db, a, req.query.period || 'month'))
);
router.put(
  '/targets',
  guard((req, a) => targets(db, a, req.body || {}))
);
module.exports = router;
