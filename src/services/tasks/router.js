const express = require('express');
const multer = require('multer');
const { randomUUID } = require('node:crypto');
const { validateFile, MAX_BYTES } = require('../connect/files');
const { check, visible, can, filters, summary, products, states, text } = require('./model');
const { context, detail } = require('./store');
const imports = require('./imports'),
  assignment = require('./assign'),
  workflow = require('./workflow');
function listing(c, q, download = false) {
  const mine = q.mine === '1',
    reviews = q.reviews === '1';
  const all = c.tasks.filter((t) => visible(c.me, t));
  let rows = filters(
    all.filter((t) => !t.parent_id || mine || reviews || q.children === '1'),
    { ...q, mine, reviews },
    c.me
  );
  const totals = summary(rows.filter((t) => !t.parent_id));
  if (q.metric) rows = rows.filter((t) => Object.hasOwn(t.metrics, q.metric) && t.metrics[q.metric]);
  const sort = [
    'external_id',
    'title',
    'priority',
    'product',
    'due_on',
    'status',
    'hours_low',
    'owner',
    'reviewer',
    'submitted_at',
    'suggested_role',
  ].includes(q.sort)
    ? q.sort
    : 'external_id';
  const order = q.desc === '1' ? -1 : 1;
  const read = (t) =>
    sort === 'submitted_at'
      ? new Date(t.submitted_at).getTime()
      : sort === 'owner'
      ? c.person(t.owner_id)
      : sort === 'reviewer'
      ? c.person(t.reviewer_id)
      : t[sort];
  rows.sort((a, b) => order * String(read(a) ?? '').localeCompare(String(read(b) ?? ''), 'en', { numeric: true }));
  if (download) {
    check(can(c.me, 'export'), 'Export access required', 403);
    const fields = [
      'external_id',
      'title',
      'product',
      'team',
      'priority',
      'workforce',
      'suggested_role',
      'owner',
      'reviewer',
      'depends_on',
      'hours_low',
      'hours_high',
      'actual',
      'open_hours',
      'due_on',
      'status',
    ];
    const csv = (v) => {
      const s = String(v ?? '');
      return '"' + (/^\s*[=+@-]|^[\t\r\n]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
    };
    return [
      fields.join(','),
      ...rows.map((t) => {
        const row = c.present(t);
        return fields.map((k) => csv(row[k])).join(',');
      }),
    ].join('\r\n');
  }
  const size = Math.min(100, Math.max(1, parseInt(q.size) || 25)),
    page = Math.max(1, parseInt(q.page) || 1);
  return {
    totals,
    count: rows.length,
    page,
    size,
    rows: rows.slice((page - 1) * size, page * size).map((t) => ({
      ...c.present(t),
      available_owner_ids: assignment.ownerOptions(c, t),
    })),
    settings: c.settings,
    me: c.me.id,
    products,
    states,
    teams: [...new Set(all.map((t) => t.team).filter(Boolean))],
  };
}
function version(t, b) {
  check(Number(b.version) === t.version, 'Stale task. Refresh and retry.', 409);
}
function createRouter({ db, authenticate, storage }) {
  const router = express.Router();
  router.use(authenticate);
  function route(method, path, fn, write = method !== 'get') {
    router[method](path, async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      const cleanup = [];
      try {
        const data = await db.begin(async (tx) => {
          const c = await context(tx, req.user, write);
          return fn(c, req.body || {}, req, cleanup);
        });
        if (data?.bytes)
          return res
            .set({
              'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(data.filename),
              'X-Content-Type-Options': 'nosniff',
              'Content-Type': data.mime,
            })
            .send(data.bytes);
        res.json(data);
      } catch (e) {
        for (const key of cleanup)
          try {
            await storage.remove(key);
          } catch {
            console.error('Task attachment cleanup required');
          }
        const status = e.status || { 23505: 409, '22P02': 400, 23503: 409, '42P01': 503 }[e.code] || 500;
        if (status >= 500) console.error('Work tracker request failed', e.code || status);
        res
          .status(status)
          .json({
            error: e.status
              ? e.message
              : status === 409
              ? 'Record conflict'
              : status === 400
              ? 'Invalid value'
              : status === 503
              ? 'Tracker setup unavailable'
              : 'Unable to process task',
            details: e.extra,
          });
      }
    });
  }
  route('get', '/', (c, b, r) => listing(c, r.query));
  route('get', '/intern-options/:id', (c, b, r) => assignment.briefOptions(c, r.params.id, 'intern'));
  route('get', '/employee-options/:id', (c, b, r) => assignment.briefOptions(c, r.params.id, 'employee'));
  route('get', '/export', (c, b, r) => ({
    bytes: Buffer.from(listing(c, r.query, true)),
    mime: 'text/csv; charset=utf-8',
    filename: 'tasks.csv',
  }));
  route('get', '/workload', (c, b, r) => {
    check(can(c.me, 'manage') || can(c.me, 'admin'), 'Management permission required', 403);
    return assignment.workload(c, r.query);
  });
  route('post', '/access', assignment.access);
  route('post', '/assign/preview', assignment.preview, false);
  route('post', '/assign/confirm', assignment.assign);
  route('post', '/import/preview', (c, b) => imports.preview(c, b.document).public, false);
  route('post', '/import/confirm', imports.apply);
  route('post', '/import/rollback', imports.rollback);
  route('post', '/reminders', async (c) => {
    const tomorrow = new Date(Date.parse(c.today) + 86400000).toISOString().slice(0, 10);
    for (const t of c.tasks)
      if (
        t.owner_id === c.me.id &&
        visible(c.me, t) &&
        t.active &&
        !t.valid &&
        [c.today, tomorrow].includes(t.due_on)
      )
        await c.notify(t, 'due', [c.me.id], t.owner_id + ':' + t.due_on);
    return { ok: true };
  });
  route('post', '/', workflow.create);
  route('get', '/:id', (c, b, r) => detail(c, c.find(r.params.id)));
  route('patch', '/:id', (c, b, r) => {
    const t = c.find(r.params.id);
    version(t, b);
    return workflow.edit(c, t, b);
  });
  route('post', '/:id/action', (c, b, r) => {
    const t = c.find(r.params.id);
    version(t, b);
    return workflow.action(c, t, b);
  });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BYTES, files: 1, fields: 1 },
  }).single('file');
  router.post('/:id/files', (req, res, next) =>
    upload(req, res, (e) => (e ? res.status(400).json({ error: 'Invalid file or size exceeds 8 MB' }) : next()))
  );
  route('post', '/:id/files', async (c, b, r, cleanup) => {
    const t = c.find(r.params.id),
      { tx, me } = c;
    version(t, b);
    workflow.editor(c, t);
    check(r.file, 'File required');
    const file = validateFile(r.file);
    text(file.filename, 'Filename');
    let bytes = r.file.buffer;
    if (file.mime.startsWith('image/')) {
      try {
        const image = require('sharp')(bytes, { limitInputPixels: 16000000, failOn: 'warning' }).rotate();
        bytes = await (file.mime === 'image/png' ? image.png() : image.jpeg()).toBuffer();
        check(bytes.length <= MAX_BYTES, 'Image too large');
      } catch {
        check(false, 'Invalid image or image too large');
      }
    }
    const path = 'work/' + c.org + '/' + t.id + '/' + randomUUID() + '.' + file.extension;
    await storage.put(path, bytes, file.mime);
    cleanup.push(path);
    await tx`INSERT INTO work_evidence(task,actor,filename,mime,storage_path) VALUES(${t.id},${me.id},${file.filename},${file.mime},${path})`;
    await workflow.mark(c, t);
    return c.bump(t, {}, 'file', { filename: file.filename });
  });
  route('get', '/:id/files/:file', async (c, b, r) => {
    const t = c.find(r.params.id);
    const [file] =
      await c.tx`SELECT * FROM work_evidence WHERE task=${t.id} AND id=${r.params.file} AND storage_path IS NOT NULL`;
    check(file, 'Attachment not found', 404);
    return { bytes: await storage.get(file.storage_path), filename: file.filename, mime: file.mime };
  });
  return router;
}
module.exports = { createRouter, listing };
