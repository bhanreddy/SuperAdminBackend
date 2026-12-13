const crm = require('../../config/crmDb');
const directory = require('../../config/db');
const config = require('../../config/env');
const { tick, work } = require('../../../revenue/jobs');
const { check } = require('../../../revenue/common');
const { topics } = require('../../../revenue/studio');

function createRevenueContext(db, schoolDirectory) {
  return {
    mode: 'crm',
    tx: (fn) => db.begin((tx) => fn((query, ...parameters) => tx.unsafe(query, parameters))),
    async isActiveSuperAdmin(id) {
      const [user] = await schoolDirectory`
        SELECT role,status FROM internal_users WHERE id=${id} OR auth_user_id=${id} LIMIT 1
      `.catch((error) => {
        if (error.code === '42P01') return [];
        throw error;
      });
      if (user) return user.status === 'ACTIVE' && ['SUPER_ADMIN', 'FOUNDER'].includes(user.role);
      const [legacy] = await schoolDirectory`SELECT id FROM super_admins WHERE id=${id} AND is_active`;
      return Boolean(legacy);
    },
  };
}

async function initializeRevenueWorkspace(ctx) {
  await ctx.tx(async (q) => {
    const [created] = await q(
      "INSERT INTO rev_workspace(id,mode) VALUES('NexSyrus/SchoolIMS','crm') ON CONFLICT DO NOTHING RETURNING id"
    );
    if (created) {
      await q(
        "INSERT INTO rev_facts(topic,value,source,version) SELECT unnest($1::text[]),'Unknown','Awaiting owner','1'",
        topics
      );
    }
    const [workspace] = await q('SELECT mode FROM rev_workspace');
    check(workspace?.mode === 'crm', 'The CRM connection must point to the central workspace', 503);
  });
}

const context = createRevenueContext(crm, directory);

function startRevenueWorker() {
  // CRM jobs need the same primary directory as the SuperAdmin login.
  if (config.clusterId !== 'cluster_a' || !(process.env.CRM_DATABASE_URL || config.crmDatabaseUrl)) {
    return () => {};
  }
  let running = false;
  let initialized = false;
  let lastFailure;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (!initialized) {
        await initializeRevenueWorkspace(context);
        initialized = true;
      }
      await tick(context);
      for (let i = 0; i < 5; i++) {
        if (!(await work(context))) break;
      }
      lastFailure = undefined;
    } catch (error) {
      const cause = error.code || error.status || 'unknown';
      if (lastFailure !== cause) console.warn('[revenue] Worker unavailable:', cause);
      lastFailure = cause;
      initialized = false;
    } finally {
      running = false;
    }
  }, 4000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { context, createRevenueContext, initializeRevenueWorkspace, startRevenueWorker };
