const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { sandboxFinanceConfig, callSandboxFinance } = require('../src/services/nexCoinsSandboxFinance');

const actorId = randomUUID();
const env = {
  NEX_COINS_FINANCE_SANDBOX_ENABLED: 'true',
  NEX_COINS_FINANCE_SANDBOX_API_ORIGIN: 'https://wallet-api.staging.test',
  NEX_COINS_FINANCE_SANDBOX_CLUSTER_ID: 'fixture',
  NEX_COINS_FINANCE_SANDBOX_OPERATORS: actorId,
  NEX_COINS_FINANCE_SIGNING_SECRET: 'sandbox-key-fixture-32-bytes-00000',
};

test('SuperAdmin refund integration is disabled unless explicitly configured for sandbox', () => {
  assert.equal(sandboxFinanceConfig({}), null);
  assert.equal(sandboxFinanceConfig({ ...env, NEX_COINS_FINANCE_SANDBOX_ENABLED: 'false' }), null);
  assert.equal(sandboxFinanceConfig({ ...env, NEX_COINS_FINANCE_SANDBOX_API_ORIGIN: 'http://wallet-api.staging.test' }), null);
  assert.equal(sandboxFinanceConfig({ ...env, NEX_COINS_FINANCE_SANDBOX_OPERATORS: '*' }), null);
  assert.ok(sandboxFinanceConfig(env).operatorIds.has(actorId));
});

test('SuperAdmin forwards signed commands only to the configured HTTPS sandbox endpoint', async () => {
  const config = sandboxFinanceConfig(env);
  const id = randomUUID();
  await callSandboxFinance(config, actorId, '17', 'approve', { id, reason: 'Synthetic account refund', actorId: randomUUID() }, async (url, options) => {
    assert.equal(url.href, 'https://wallet-api.staging.test/api/v1/internal/nex-coins/finance');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    const [body, signature] = options.headers.Authorization.replace(/^NexFinance /, '').split('.');
    assert.equal(signature, createHmac('sha256', config.secret).update(`nex-coins-finance-v1:${body}`).digest('base64url'));
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    assert.equal(claims.actorId, actorId);
    assert.equal(claims.schoolId, '17');
    assert.equal(claims.clusterId, 'fixture');
    assert.equal(claims.action, 'approve');
    assert.equal(claims.id, id);
    assert.equal(claims.exp - claims.iat, 30_000);
    return Response.json({ success: true });
  });
});
