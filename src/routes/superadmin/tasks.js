const { createRouter } = require('../../services/tasks/router');
const { authenticateUser } = require('../../middleware/rbac');
const { supabaseConnectStorage } = require('../../services/connect/files');
const { schoolSupabaseAdmin } = require('../../config/supabase');
module.exports = createRouter({
  db: require('../../config/db'),
  authenticate: authenticateUser,
  storage: supabaseConnectStorage(schoolSupabaseAdmin),
});
