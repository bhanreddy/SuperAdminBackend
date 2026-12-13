// An independent release must not install pending, unrelated sales migrations.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { CRM_MIGRATIONS } = require('./crmMigrationManifest');

async function migrateWhatsapp(sql) {
  const migration = CRM_MIGRATIONS.find((m) => m.id === '40_whatsapp');
  const body = fs.readFileSync(path.join(__dirname, 'migrations', migration.file), 'utf8');
  const checksum = createHash('sha256').update(body).digest('hex');
  return sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SELECT pg_advisory_xact_lock(84215045)`;
    const rows = await tx`SELECT id, checksum FROM crm_schema_migrations`;
    if (!migration.dependsOn.every((id) => rows.some((m) => m.id === id)))
      throw new Error('CRM prerequisites missing');
    const done = rows.find((m) => m.id === migration.id);
    if (done && done.checksum !== checksum) throw new Error('WhatsApp migration checksum mismatch');
    if (!done) {
      await tx.unsafe(body);
      await tx`INSERT INTO crm_schema_migrations(id,checksum) VALUES (${migration.id},${checksum})`;
    }
    const [settings] =
      await tx`SELECT enabled, keywords, business_hours_start, business_hours_end FROM whatsapp_automation_settings WHERE singleton`;
    if (!settings) throw new Error('WhatsApp settings missing');
    return { applied: !done, settings };
  });
}
if (require.main === module) {
  const sql = require('../config/crmDb');
  migrateWhatsapp(sql)
    .then(console.log)
    .catch((error) => {
      console.error('WhatsApp migration failed:', error.code, error.message);
      process.exitCode = 1;
    })
    .finally(() => sql.end());
}
module.exports = { migrateWhatsapp };
