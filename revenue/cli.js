#!/usr/bin/env node
// @ts-check
const fs = require('node:fs'),
  path = require('node:path');
const { randomUUID } = require('node:crypto');
async function main() {
  const [op = 'brief', arg] = process.argv.slice(2);
  const mode = process.env.REVENUE_MODE || 'demo';
  const origin =
    process.env.REVENUE_ORIGIN ||
    'http://127.0.0.1:' + (process.env.REVENUE_PORT || (mode === 'demo' ? 4317 : 4318));
  if (
    new URL(origin).origin !== origin ||
    !(origin.startsWith('https://') || new URL(origin).hostname === '127.0.0.1')
  )
    throw Error('Use loopback or HTTPS');
  if (!['local', 'demo', 'crm'].includes(mode)) throw Error('Choose a revenue workspace');
  const body = arg ? JSON.parse(arg === '-' ? fs.readFileSync(0, 'utf8') : arg) : {};
  if (!['brief', 'state', 'draft', 'propose', 'run', 'scenario'].includes(op))
    throw Error('Use brief, state, draft, propose, run or scenario');
  const token =
    process.env.REVENUE_AGENT_KEY ||
    (mode !== 'crm' &&
      fs.readFileSync(path.join(__dirname, '../.revenue-local', mode, 'agent.key'), 'utf8').trim());
  if (!token) throw Error('Configure the scoped agent credential');
  const r = await fetch(origin + '/api', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: randomUUID(), ...body, op }),
  });
  const result = await r.json();
  if (!r.ok) throw Error(result.error);
  console.log(JSON.stringify({ workspace: mode, result }, null, 2));
}
main().catch((e) => {
  console.error(e instanceof SyntaxError ? 'Invalid input JSON' : e.message);
  process.exitCode = 1;
});
