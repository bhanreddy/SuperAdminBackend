const { createHmac } = require('node:crypto');

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function sandboxFinanceConfig(env = process.env) {
  const secret = env.NEX_COINS_FINANCE_SIGNING_SECRET;
  const clusterId = env.NEX_COINS_FINANCE_SANDBOX_CLUSTER_ID;
  if (env.NEX_COINS_FINANCE_SANDBOX_ENABLED !== 'true' || !secret || Buffer.byteLength(secret) < 32
      || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(clusterId ?? '')) return null;
  const operatorIds = new Set((env.NEX_COINS_FINANCE_SANDBOX_OPERATORS ?? '').split(',').map((id) => id.trim()).filter(Boolean));
  if (operatorIds.size === 0 || [...operatorIds].some((id) => !uuid.test(id))) return null;
  try {
    const origin = new URL(env.NEX_COINS_FINANCE_SANDBOX_API_ORIGIN);
    if (origin.protocol !== 'https:' || origin.origin !== env.NEX_COINS_FINANCE_SANDBOX_API_ORIGIN) return null;
    return { secret, clusterId, operatorIds, origin: origin.origin };
  } catch {
    return null;
  }
}

function signFinanceCommand(config, actorId, schoolId, action, fields, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({
    ...fields, iss: 'nexsyrus-superadmin-sandbox', aud: 'schoolims-nex-coins-refunds-sandbox',
    action, actorId, schoolId, clusterId: config.clusterId, iat: now, exp: now + 30_000,
  })).toString('base64url');
  return `${body}.${createHmac('sha256', config.secret).update(`nex-coins-finance-v1:${body}`).digest('base64url')}`;
}

async function callSandboxFinance(config, actorId, schoolId, action, fields, fetcher = fetch) {
  const token = signFinanceCommand(config, actorId, schoolId, action, fields);
  return fetcher(new URL('/api/v1/internal/nex-coins/finance', config.origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: `NexFinance ${token}`, Accept: 'application/json' },
  });
}

module.exports = { sandboxFinanceConfig, signFinanceCommand, callSandboxFinance };
