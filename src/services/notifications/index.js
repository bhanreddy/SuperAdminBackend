const sql = require("../../config/db");
const { createProviders } = require("./providers");
const { createNotificationService } = require("./service");
const { createNotificationWorker } = require("./worker");
const providers = createProviders();
const config = require("../../config/env");
const crmSql = config.crmDatabaseUrl ? require("../../config/crmDb") : null;
const { createCrmNotificationBridge, createVisitReminderBridge, createSalesReminderBridge } = require("./crmBridge");
const copyEvents = crmSql && createCrmNotificationBridge(sql, crmSql);
const copyReminders = crmSql && createVisitReminderBridge(sql, crmSql);
const copySales = crmSql && config.crmFeatures.salesWorkspace && createSalesReminderBridge(sql, crmSql);
const bridge = crmSql ? async () => {
  const results = await Promise.allSettled([copyEvents(), copyReminders(), ...(copySales ? [copySales()] : [])]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
} : null;
module.exports = {
  service: createNotificationService(sql, providers.capabilities),
  worker: createNotificationWorker(sql, providers, bridge),
};
