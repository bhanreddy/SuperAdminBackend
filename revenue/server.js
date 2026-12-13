// @ts-check
const express = require('express');
const path = require('node:path');
const { open } = require('./database');
const { seed } = require('./seed');
const { command, lead } = require('./service');
const { work, tick } = require('./jobs');
const { check, hash, uuid } = require('./common');
function application(ctx, origin) {
  const app = express(),
    rates = new Map(),
    sessions = new Map();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    });
    if (origin && req.headers.host !== new URL(origin).host) return res.status(403).end();
    if (
      req.method === 'POST' &&
      (!req.is('application/json') || (req.headers.origin && req.headers.origin !== origin))
    )
      return res.status(403).end();
    next();
  });
  app.use(express.json({ limit: '3mb' }));
  app.get('/logo.png', (_, res) => res.sendFile(path.join(__dirname, '../src/assets/brand-logo.png')));
  app.use('/templates', express.static(path.join(__dirname, 'templates')));
  app.use(express.static(path.join(__dirname, 'web')));
  app.get('/lead', (_, res) => res.sendFile(path.join(__dirname, 'web/lead.html')));
  const cookie = 'rev' + new URL(origin || 'http://localhost').port;
  function throttle(req, type, max) {
    const key = type + req.ip,
      now = Date.now();
    const recent = (rates.get(key) || []).filter((t) => now - t < 60000);
    check(recent.length < max, 'Please wait one minute before retrying', 429);
    rates.set(key, [...recent, now]);
  }
  app.post('/api', async (req, res, next) => {
    try {
      const b = req.body;
      check(typeof b?.op === 'string', 'Choose an operation');
      if (b.op === 'lead') {
        throttle(req, 'lead', 6);
        return res.json(await lead(ctx, b));
      }
      const sid = req.headers.cookie
        ?.split('; ')
        .find((c) => c.startsWith(cookie + '='))
        ?.slice(cookie.length + 1);
      const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (b.op === 'logout') {
        sessions.delete(sid);
        res.clearCookie(cookie);
        return res.json({ ok: true });
      }
      if (b.op === 'login') {
        throttle(req, 'login', 15);
        const key = String(b.key || '').trim();
        const result = await command(ctx, key, { op: 'state' });
        const id = uuid() + uuid();
        for (const [k, v] of sessions) if (v.expiry < Date.now()) sessions.delete(k);
        sessions.set(id, { key, expiry: Date.now() + 8 * 3600000 });
        res.cookie(cookie, id, {
          httpOnly: true,
          sameSite: 'strict',
          secure: origin?.startsWith('https:'),
          maxAge: 8 * 3600000,
        });
        return res.json(result);
      }
      const session = sessions.get(sid);
      const token = bearer || (session?.expiry > Date.now() && session.key);
      check(token, 'Sign in to Revenue OS', 401);
      const result = await command(ctx, token, b);
      if (b.op === 'export')
        return res
          .attachment('schools.' + ({ contacts: 'json', xlsx: 'xlsx' }[b.format] || 'csv'))
          .send(result);
      res.json(result);
    } catch (e) {
      next(e);
    }
  });
  app.use((e, req, res, next) =>
    res
      .status(e.status || 500)
      .json({
        error:
          e.status && e.status !== 413 && e.type == null
            ? e.message
            : 'Request failed. Check file size, fields and service status.',
      })
  );
  return app;
}
async function start() {
  const mode = process.env.REVENUE_MODE || 'demo',
    port = Number(process.env.REVENUE_PORT || (mode === 'demo' ? 4317 : 4318));
  const origin = mode === 'crm' ? process.env.REVENUE_ORIGIN : 'http://127.0.0.1:' + port;
  check(origin && new URL(origin).origin === origin, 'Set the dashboard origin');
  const ctx = await open({ mode, url: process.env.REVENUE_CRM_URL });
  await seed(ctx);
  const app = application(ctx, origin);
  const server = app.listen(port, '127.0.0.1', () => console.log('Revenue OS · ' + mode + ' · ' + origin));
  let busy = false;
  const runner = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await tick(ctx);
      for (let i = 0; i < 5 && (await work(ctx)); i++);
    } catch (e) {
      console.error('Revenue worker error', e.code || e.status || 'unknown');
    } finally {
      busy = false;
    }
  }, 4000);
  const shutdown = () => {
    clearInterval(runner);
    server.close(async () => {
      while (busy) await new Promise((r) => setTimeout(r, 100));
      await ctx.close();
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
if (require.main === module)
  start().catch((e) => {
    console.error('Revenue startup failed', e.status ? e.message : e.code || 'check configuration');
    process.exit(1);
  });
module.exports = { application };
