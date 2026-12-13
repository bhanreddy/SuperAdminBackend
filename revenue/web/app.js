// @ts-check
/* eslint-env browser */
const $ = (s) => document.querySelector(s),
  app = $('#app'),
  modal = $('#modal');
const host = window['RevenueHost'];
const hostedView = location.pathname.includes('/revenue-os/view/');
const icons = {
  today: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  school: 'M2 9l10-6 10 6M4 8v13h16V8M9 21v-6h6v6M12 9v2',
  ads: 'M3 9h5l12-5v16L8 15H3zM8 9v6l2 6H6l-2-6',
  revenue: 'M3 21V3M3 21h18M7 16v-4m6 4V8m6 8V4',
  drafts: 'M5 3h10l4 4v5M5 3v18h6m-3-13h6m-6 4h4m2 7 6-6 2 2-6 6h-2z',
  settings: 'M4 6h9m4 0h3M4 18h3m4 0h9M4 12h3m4 0h9M13 4h4v4h-4zM7 10h4v4H7zM7 16h4v4H7z',
  calendar: 'M3 6h18v15H3zM7 3v5m10-5v5M3 11h18m-14 5h2m3 0h2',
  arrow: 'M9 6l6 6-6 6',
  next: 'M4 12h16m-6 6 6-6-6-6',
  back: 'M20 12H4m6 6-6-6 6-6',
  add: 'M12 5v14M5 12h14',
  refresh: 'M20 11a8 8 0 1 0-1 6m1-12v6h-6',
  exit: 'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M6 6l12 12M6 18 18 6',
  check: 'M4 12l5 5L20 6',
  money: 'M6 5h12M6 10h12m-8-5a5 5 0 0 1 0 10H7l7 6',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  goal: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  inbox: 'M4 4h16l2 11v5H2v-5zM2 14h6l2 3h4l2-3h6',
  upload: 'M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6',
};
const ic = (k) =>
  icons[k]
    ? `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[k]}"/></svg>`
    : '';
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
const now = (n = 0) => new Date(Date.now() + n * 86400000 + 19800000).toISOString().slice(0, 16);
const fmt = (v, opts) =>
  v ? new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', ...opts }) : '—';
const date = (v) => fmt(v, { day: 'numeric', month: 'short' }),
  time = (v) => fmt(v, { hour: 'numeric', minute: '2-digit', hour12: true });
const stamp = (v) => (v ? date(v) + ' · ' + time(v) : '—');
const cash = (v) =>
  v == null ? 'Unavailable' : '₹' + Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const pill = (s, c = '') => `<span class="pill ${c}">${esc(s)}</span>`;
const code = (data) => `<pre>${esc(JSON.stringify(data, null, 2))}</pre>`;
const kv = (data) =>
  '<dl>' +
  Object.entries(data)
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? 'Unavailable')}</dd>`)
    .join('') +
  '</dl>';
const empty = (s, extra = '') => `<div class="empty">${ic('inbox')}<p>${esc(s)}</p>${extra}</div>`;
const stack = (...parts) => '<div class="stack">' + parts.join('') + '</div>';
const grid = (...parts) => '<div class="grid">' + parts.join('') + '</div>';
const actions = (...parts) => '<div class="actions">' + parts.join('') + '</div>';
const fold = (title, s, open = false) =>
  `<details ${open ? 'open' : ''}><summary>${esc(title)}</summary>${s}</details>`;
const card = (title, body, extra = '', cls = '') =>
  `<section class="card ${cls}"><header class="split"><h2>${esc(
    title
  )}</h2>${extra}</header>${body}</section>`;
const table = (heads, rows, msg = 'No records in this view.') =>
  rows.length
    ? `<div class="tablewrap"><table><thead><tr>${heads
        .map((h) => '<th scope="col">' + esc(h) + '</th>')
        .join('')}</tr></thead><tbody>${rows
        .map((row) => '<tr>' + row.map((c) => '<td>' + c + '</td>').join('') + '</tr>')
        .join('')}</tbody></table></div>`
    : empty(msg);
let state,
  range = {},
  handlers = [],
  timer,
  schoolFilters = {},
  page = 0;
const views = {
  today: ['Today', 'today'],
  schools: ['Schools & pipeline', 'school'],
  marketing: ['Marketing', 'ads'],
  revenue: ['Revenue', 'revenue'],
  drafts: ['Drafts & decisions', 'drafts'],
  settings: ['Connections & settings', 'settings'],
};
const route = () => location.hash.slice(1).split('/');
function go(view, id = '') {
  modal.close();
  location.hash = view + (id ? '/' + id : '');
}
function on(fn) {
  return `data-click="${handlers.push(fn) - 1}"`;
}
function btn(label, fn, cls = '', icon = '', aria = '') {
  return `<button type="button" class="${cls}" ${on(fn)} ${aria ? 'aria-label="' + esc(aria) + '"' : ''}>${ic(
    icon
  )}${esc(label)}</button>`;
}
const link = (label, view, id) => btn(label, () => go(view, id), 'link');
const line = (name, meta, fn, before = '', after = '') =>
  `<button type="button" class="line" ${on(fn)}>${before}<span class="grow"><strong>${esc(
    name
  )}</strong><small>${esc(meta)}</small></span>${after}${ic('arrow')}</button>`;
const admin = () => state.user.role === 'admin',
  manage = () => ['manager', 'admin'].includes(state.user.role),
  write = () => !['viewer', 'agent'].includes(state.user.role),
  local = () => state.workspace.mode !== 'crm';
const edit = () => local() && write();
const school = (id) => state.deals.find((d) => d.id === id);
const schoolBtn = (d) =>
  `<button class="school" ${on(() => go('schools', d.id))}><span class="icon">${ic(
    'school'
  )}</span><span>${esc(d.school)}<small>${esc(
    [d.branch, d.city].filter(Boolean).join(' · ')
  )}</small></span></button>`;
const stage = (d) =>
  pill(
    d.info.nurture ? 'Nurture' : state.workspace.labels[d.stage],
    ['', 'blue', 'green', 'blue', 'green', 'amber', 'rose', 'green', ''][d.stage]
  );
const header = (title, sub, ...buttons) =>
  `<div class="split heading"><div><h1>${esc(title)}</h1><p>${esc(sub)}</p></div>${actions(
    ...buttons
  )}</div>`;
function metric(title, value, note, icon, color, fn) {
  const tag = fn ? 'button' : 'div';
  return `<${tag} class="metric card" ${fn ? on(fn) : ''}><span class="split">${esc(
    title
  )}<span class="icon ${color}">${ic(icon)}</span></span><strong>${esc(value)}</strong><small>${esc(
    note
  )}</small></${tag}>`;
}
const metrics = (...items) => '<div class="metrics">' + items.join('') + '</div>';
function toast(s) {
  clearTimeout(timer);
  $('#toast').textContent = s;
  timer = setTimeout(() => ($('#toast').textContent = ''), 4000);
}
function error(e) {
  const spot = modal.open ? modal.querySelector('.error') : $('#app .error');
  if (spot) spot.textContent = e.message;
  else toast(e.message);
}
function eventId() {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, '0')
      ).join('');
}
async function api(body) {
  if (host) {
    try {
      return await host.request('command', { event: eventId(), ...body });
    } catch (cause) {
      if (cause.status === 401 || (cause.status === 403 && body.op === 'state')) {
        state = null;
        modal.close();
        modal.innerHTML = '';
        app.innerHTML = '<p class="loading">Open Revenue OS from an active SuperAdmin session.</p>';
      }
      throw cause;
    }
  }
  const r = await fetch('/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: eventId(), ...body }),
  });
  if (r.status === 401) {
    login();
    throw Error(body.op === 'login' ? 'Check the workspace key.' : 'Sign in to continue.');
  }
  if (body.op === 'export' && r.ok) return r.blob();
  const data = await r.json();
  if (!r.ok) throw Error(data.error);
  return data;
}
async function refresh() {
  state = await api({ op: 'state', range });
  render();
}
async function save(b, msg = 'Saved') {
  const result = await api(b);
  modal.close();
  await refresh();
  toast(msg);
  return result;
}
document.addEventListener('click', async (e) => {
  if (!(e.target instanceof Element)) return;
  const node = /** @type {HTMLButtonElement} */ (e.target.closest('[data-click]'));
  if (!node) {
    if (!e.target.closest('aside')) $('aside')?.classList.remove('open');
    return;
  }
  node.disabled = true;
  try {
    await handlers[node.dataset.click](node);
  } catch (err) {
    error(err);
  } finally {
    node.disabled = false;
  }
});
function show(title, body, submit, label = 'Save') {
  modal.innerHTML = `<header class="split"><h2 id="title">${esc(title)}</h2>${btn(
    '',
    () => modal.close(),
    'ghost',
    'close',
    'Close'
  )}</header>${
    submit
      ? '<form>' +
        body +
        '<p role="alert" class="error"></p><button class="primary">' +
        esc(label) +
        '</button></form>'
      : body + '<p role="alert" class="error"></p>'
  }`;
  modal.setAttribute('aria-labelledby', 'title');
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
  if (submit)
    modal.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target,
        button = f.querySelector('button.primary');
      const b = Object.fromEntries(new FormData(f));
      for (const el of f.elements) {
        if (el.type === 'checkbox') b[el.name] = el.checked;
        if (el.type === 'datetime-local' && el.value) b[el.name] = el.value + ':00+05:30';
      }
      button.disabled = true;
      try {
        await submit(b);
      } catch (err) {
        error(err);
      } finally {
        button.disabled = false;
      }
    };
}
/** @param {string | (string | string[])[]} type
 * @param {string | number | boolean} value */
function input(name, label, type = 'text', value = '', required = true) {
  const attr = `name="${esc(name)}" ${required ? 'required' : ''}`;
  if (type === 'check')
    return `<label class="check"><input type="checkbox" name="${name}" ${value ? 'checked' : ''}>${esc(
      label
    )}</label>`;
  const control = Array.isArray(type)
    ? `<select ${attr}>${type
        .map((pair) => {
          const [v, t] = Array.isArray(pair) ? pair : [pair, pair];
          return `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(t)}</option>`;
        })
        .join('')}</select>`
    : type === 'area'
    ? `<textarea ${attr}>${esc(value)}</textarea>`
    : `<input type="${type}" ${attr} ${type === 'number' ? 'step="0.01" min="0"' : ''} value="${esc(
        value
      )}">`;
  return `<label>${esc(label)}${control}</label>`;
}
const field = (k, title, v = '', required = true) => input(k, title, 'text', v, required);
const evidence = () => input('evidence', 'Evidence or reference', 'area');
const next = () => grid(field('next', 'Next action'), input('due', 'Due in IST', 'datetime-local', now(1)));
const owners = () => state.users.map((u) => [u.id, u.handle]);
const campaigns = () => state.campaigns.map((c) => [c.id, c.plan.name]);
const dateRange = () =>
  btn(
    date(state.report.from) + ' – ' + date(state.report.to),
    () =>
      show(
        'Enquiry cohort · IST',
        grid(input('from', 'From', 'date', state.report.from), input('to', 'To', 'date', state.report.to)),
        async (b) => {
          const prior = range;
          range = b;
          try {
            await refresh();
            modal.close();
          } catch (e) {
            range = prior;
            throw e;
          }
        },
        'Apply dates'
      ),
    '',
    'calendar'
  );
function login() {
  state = null;
  schoolFilters = {};
  page = 0;
  handlers = [];
  modal.close();
  modal.innerHTML = '';
  app.innerHTML = `<div class="center"><main class="intro card"><div class="brand"><img src="./logo.png" alt="">NexSyrus</div><h1>Revenue OS</h1><p>Sign in with your assigned SchoolIMS revenue workspace key.</p><form>${input(
    'key',
    'Workspace key',
    'password'
  )}<p class="error" role="alert"></p><button class="primary">Sign in ${ic(
    'next'
  )}</button></form><small>Local setup · use the key for your role from the active workspace folder.</small></main></div>`;
  $('form').onsubmit = async (e) => {
    e.preventDefault();
    const key = e.target.key.value;
    try {
      range = {};
      state = await api({ op: 'login', key });
      render();
    } catch (err) {
      error(err);
    }
  };
}
const drill = (k) => {
  schoolFilters = { cohort: k };
  page = 0;
  go('schools');
  if (route()[0] === 'schools') render();
};
const names = {
  enquiries: 'Enquiries',
  qualified: 'Qualified',
  booked: 'Demo booked',
  completed: 'Demo done',
  proposals: 'Proposals',
  wins: 'Won',
  paying: 'Paying',
  unattributed: 'Unattributed',
};
function funnel(r = state.report, cid) {
  return card(
    'Sales funnel',
    Object.keys(names)
      .slice(0, 6)
      .map(
        (k, i) =>
          `<button class="bar" ${on(() => {
            if (cid) {
              schoolFilters = { cohort: k, cid };
              go('schools');
            } else drill(k);
          })}><span>${names[k]}</span><span class="track" aria-hidden="true"><i style="width:${
            (100 * r.counts[k]) / (r.counts.enquiries || 1)
          }%;opacity:${1 - i * 0.09}"></i></span><b>${r.counts[k]}</b></button>`
      )
      .join(''),
    link('View pipeline', 'schools'),
    'funnel'
  );
}
function priority(p) {
  show(
    'Priority',
    stack(
      '<h2>' + esc(p.title) + '</h2>',
      kv({
        Evidence: p.evidence,
        Benefit: p.benefit,
        Uncertainty: p.uncertainty,
        Owner: p.owner,
        Deadline: p.deadline.length === 10 ? p.deadline : stamp(p.deadline),
        Success: p.success,
        Stop: p.stop,
      }),
      btn('Open record', () => go(p.view, p.id), 'primary', 'next')
    )
  );
}
function today() {
  const { brief: b, report: r } = state;
  const due = b.tasks.filter((x) => x.due_at && new Date(x.due_at) < new Date());
  const needs = b.tasks.filter((x) => new Date(x.due_at) < new Date(now().slice(0, 10) + 'T23:59:59+05:30'));
  const run = () =>
    show(
      'Founder brief',
      stack(
        kv({ Prepared: stamp(b.asOf), Cohort: r.from + ' to ' + r.to, Scope: state.workspace.id }),
        ...b.priorities.map((p) => line(p.title, p.evidence, () => priority(p))),
        fold('Changes today', code(b.changes)),
        fold('Report and source IDs', code(r)),
        write()
          ? btn(
              'Save a report run',
              () => save({ op: 'run', kind: 'Founder brief' }, 'Queued · see Drafts & decisions'),
              'primary'
            )
          : ''
      )
    );
  return stack(
    header(
      'Today',
      fmt(Date.now(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) +
        ' · Asia/Kolkata',
      btn('Founder brief', run, '', 'drafts'),
      edit() ? btn('Add school', () => addSchool(), 'primary', 'add') : ''
    ),
    metrics(
      metric('Follow-ups due', needs.length, due.length + ' overdue', 'clock', 'amber', () =>
        $('#follow').scrollIntoView()
      ),
      metric('Demos due', b.meetings.length, 'Open appointments', 'calendar', 'blue', () =>
        $('#agenda').scrollIntoView()
      ),
      metric(
        'Qualified',
        r.counts.qualified,
        'From ' + r.counts.enquiries + ' enquiries',
        'goal',
        'rose',
        () => drill('qualified')
      ),
      metric(
        'Collected',
        cash(r.collections),
        r.collections == null
          ? 'No receipts in cohort'
          : r.payingSchools + ' paying buyer' + (r.payingSchools === 1 ? '' : 's'),
        'money',
        'green',
        () => go('revenue')
      )
    ),
    '<div class="pair">' +
      card(
        'Top priorities',
        b.priorities
          .map((p, i) =>
            line(
              p.title,
              p.owner + ' · ' + (p.deadline.length === 10 ? date(p.deadline) : stamp(p.deadline)),
              () => priority(p),
              '<span class="rank">' + (i + 1) + '</span>',
              pill(
                new Date(p.deadline) < new Date() ? 'Due' : 'Review',
                new Date(p.deadline) < new Date() ? 'amber' : ''
              )
            )
          )
          .join('') || empty('No outstanding priorities.'),
        pill('Founder brief', 'rose'),
        'priority'
      ) +
      funnel() +
      '</div>',
    '<div id="follow">' +
      card(
        'Follow-up queue',
        table(
          ['School', 'Next action', 'Owner', 'Due in IST', 'Status'],
          b.tasks
            .slice(0, 7)
            .map((t) => [
              schoolBtn(school(t.enquiry_id)),
              esc(t.title),
              esc(t.owner),
              esc(stamp(t.due_at)),
              new Date(t.due_at) < new Date() ? pill('Overdue', 'amber') : pill('Scheduled', 'blue'),
            ]),
          'No tasks. Add a school to schedule a follow-up.'
        ),
        btn(
          'All tasks',
          () =>
            show(
              'Open tasks',
              b.tasks
                .map((t) =>
                  line(t.title, t.school + ' · ' + stamp(t.due_at), () => go('schools', t.enquiry_id))
                )
                .join('') || empty('No open tasks.')
            ),
          'link',
          'next'
        )
      ) +
      '</div>',
    '<div id="agenda">' +
      grid(
        card(
          'Meetings due',
          b.meetings
            .map((m) =>
              line(
                m.school,
                m.agenda,
                () => go('schools', m.enquiry_id),
                '<span class="time">' + stamp(m.starts_at) + '</span>'
              )
            )
            .join('') || empty('No open demos due.')
        ),
        card(
          'Campaign review',
          state.campaigns
            .map((c) => line(c.plan.name, c.report.coverage, () => go('marketing', c.id)))
            .join('') || empty('No campaigns planned.', link('Marketing', 'marketing'))
        )
      ) +
      '</div>',
    card(
      'What changed today',
      b.changes
        .slice(0, 10)
        .map((c) =>
          line(c.school, c.summary, () => go('schools', c.id), '<span class="time">' + time(c.at) + '</span>')
        )
        .join('') || empty('No activity logged today.'),
      btn(
        'Check stalled deals · ' + b.stalled.length,
        () => {
          schoolFilters = { stalled: true };
          go('schools');
        },
        'link'
      )
    )
  );
}
async function download(format) {
  const result = await api({ op: format === 'template' ? 'template' : 'export', format });
  if (host?.native) {
    toast('Export opened for sharing');
    return;
  }
  const blob = host ? new Blob([Uint8Array.from(atob(result.data), (c) => c.charCodeAt(0))]) : result;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = host ? result.name : 'schools.' + (format === 'contacts' ? 'json' : format);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function preview(data, manual = false) {
  return api({ ...data, op: 'preview' }).then((p) => {
    const rows = table(
      ['Row', 'School or report', 'Status'],
      p.result.map((r) => [r.row, esc(r.label || r.key), esc(r.reason || r.warning || r.status)])
    );
    const remap = manual
      ? ''
      : fold(
          'Map columns',
          p.headers
            .map((h, i) =>
              input(
                'map' + i,
                h,
                [['', 'Ignore'], ...p.fields],
                data.mapping?.[i] ?? h.toLowerCase().replaceAll(' ', '_'),
                false
              )
            )
            .join('') +
            btn('Refresh preview', () => {
              const mapping = p.headers.map((_, i) => modal.querySelector('[name=map' + i + ']').value);
              return preview({ ...data, mapping }, manual);
            })
        );
    const review = p.result.some((r) => r.status === 'review');
    const confirm = review
      ? btn('Confirm similar rows are separate campuses', () => preview({ ...data, distinct: true }, manual))
      : '';
    const commit = async () => {
      const result = await save({ ...data, op: 'import', preview: p.token }, 'Import recorded');
      const id = result.result.find((x) => x.id)?.id;
      if (manual && id) go('schools', id);
      else show('Import results', code(result.result));
    };
    const count = p.result.filter((r) => r.status === 'ready').length;
    show(
      'Review import',
      stack(
        '<p>Only ready rows are saved. Review any conflicts before continuing.</p>',
        remap,
        rows,
        confirm,
        count ? btn('Import ' + count + ' ready ' + (count === 1 ? 'row' : 'rows'), commit, 'primary') : ''
      )
    );
  });
}
function addSchool() {
  show(
    'Add school',
    grid(
      field('school', 'School name'),
      field('branch', 'Branch'),
      field('source_id', 'Stable source ID', crypto.randomUUID()),
      field('source', 'Source or public URL'),
      input('email', 'Office email', 'email'),
      field('city', 'City', '', false),
      field('group_id', 'Purchasing group ID', '', false),
      field('group_name', 'Group name', '', false),
      input(
        'campaign',
        'First campaign',
        [['', 'Unattributed'], ...state.campaigns.map((c) => [c.code, c.plan.name])],
        '',
        false
      ),
      input('due', 'Verify buying route by · IST', 'datetime-local', now(1))
    ) + '<p>Use adult office details only. Imported notes and tracking data cannot grant permission.</p>',
    (b) => {
      const { due, ...r } = b;
      return preview({ rows: [r], due }, true);
    },
    'Preview school'
  );
}
function upload(ads = false) {
  show(
    ads ? 'Import Google Ads report' : 'Import schools',
    `<p>CSV or XLSX · first sheet, up to 500 rows. ${
      ads
        ? 'Use account-local calendar days. Map campaign IDs to campaign codes.'
        : 'Use business office details only. Keep each branch ID stable.'
    }</p>` +
      (host
        ? btn('Download sample template', () => download('template'), 'link')
        : `<a href="/templates/${
            ads ? 'google-ads' : 'schools'
          }.csv" download>Download sample template</a>`) +
      input('file', 'Choose file', 'file') +
      input('delimiter', 'CSV delimiter', [
        [',', 'Comma'],
        [';', 'Semicolon'],
        ['\t', 'Tab'],
      ]),
    async (b) => {
      const file = b.file;
      if (file.size > 2000000) throw Error('Split into files under 2 MB.');
      const reader = new FileReader();
      reader.onload = () =>
        preview({ ...b, name: file.name, file: String(reader.result).split(',')[1], ads }).catch(error);
      reader.readAsDataURL(file);
    },
    'Preview and map'
  );
}
function schools() {
  const f = schoolFilters,
    r = f.cid ? state.campaigns.find((c) => c.id === f.cid)?.report : state.report;
  const ids = f.stalled ? state.brief.stalled : r?.ids[f.cohort];
  const list = state.deals.filter(
    (d) =>
      (!ids || ids.includes(d.id)) &&
      (!f.owner || f.owner === d.assigned_to) &&
      (!f.stage || f.stage === String(d.stage) || (f.stage === 'nurture' && d.info.nurture)) &&
      [d.school, d.branch, d.email, d.buyer_name, d.city, d.source_id]
        .join(' ')
        .toLowerCase()
        .includes((f.search || '').toLowerCase())
  );
  const rows = list
    .slice(page * 25, page * 25 + 25)
    .map((d) => [
      schoolBtn(d),
      stage(d),
      esc(d.owner),
      esc(d.next?.title || '—'),
      esc(stamp(d.next_follow_up_at)),
      cash(d.value_amount),
    ]);
  return stack(
    header(
      'Schools & pipeline',
      'One enquiry per opportunity · ' + list.length + ' in this view',
      btn('Export', () =>
        show(
          'Export visible scope',
          stack(
            '<p>Includes all records available to your role, across filters.</p>',
            ...['csv', 'xlsx', 'contacts'].map((k) =>
              btn(k === 'contacts' ? 'Adult contacts · JSON' : k.toUpperCase(), () => download(k))
            )
          )
        )
      ),
      edit() ? btn('Import', () => upload(), '', 'upload') : '',
      edit() ? btn('Add school', addSchool, 'primary', 'add') : ''
    ),
    card(
      ids ? (f.stalled ? 'Stalled deals' : names[f.cohort] + ' · ' + r.from + ' – ' + r.to) : 'Opportunities',
      `<div class="filters">${input(
        'search',
        'Find school, branch or buyer',
        'search',
        f.search,
        false
      )}${input(
        'stage',
        'Stage',
        [['', 'All stages'], ...state.workspace.labels.map((s, i) => [String(i), s]), ['nurture', 'Nurture']],
        f.stage,
        false
      )}${input('owner', 'Owner', [['', 'All owners'], ...owners()], f.owner, false)}</div>` +
        table(
          ['School', 'Stage', 'Owner', 'Next step', 'Due', 'Value'],
          rows,
          'No results. Clear filters or add a school.'
        ) +
        actions(
          page
            ? btn('Previous', () => {
                page--;
                render();
              })
            : '',
          list.length > (page + 1) * 25
            ? btn('Next', () => {
                page++;
                render();
              })
            : ''
        ),
      btn(
        'Clear filters',
        () => {
          schoolFilters = {};
          page = 0;
          render();
        },
        'link'
      )
    ),
    card(
      'Import history',
      state.imports.map((i) => fold(i.source + ' · ' + stamp(i.at), code(i.result))).join('') ||
        empty('No imported files in your scope.')
    )
  );
}
function dealAction(d, op, title, body = '', submit = 'Record') {
  show(title, body, (b) => save({ ...b, op, id: d.id, version: d.row_version }), submit);
}
function advance(d) {
  const offer = d.offers[0];
  const steps = [
    ['contacted', 'Record contact', evidence()],
    [
      'qualify',
      'Qualify school',
      input('real', 'School verified', 'check') +
        evidence() +
        field('need', 'Relevant need') +
        field('fit', 'Plausible fit') +
        field('route', 'Buyer or verified route'),
    ],
    [
      'book',
      'Book demo',
      input('start', 'Start in IST · 30 minutes', 'datetime-local', now(1)) + field('agenda', 'Agenda'),
    ],
    ['complete', 'Complete demo', evidence()],
    [
      'deliver',
      'Record delivery',
      input('offer', 'Version', offer ? [[offer.id, 'v' + offer.version + ' · ' + cash(offer.amount)]] : []) +
        evidence(),
    ],
    ['negotiate', 'Start negotiation', evidence()],
  ];
  if (d.info.nurture)
    return btn('Resume', () => dealAction(d, 'resume', 'Resume opportunity', evidence() + next()), 'primary');
  if (d.stage === 4 && !offer)
    return btn('Prepare proposal', () => newDraft(d, null, 'Proposal'), 'primary', 'drafts');
  const step = steps[d.stage];
  const win = () =>
    dealAction(
      d,
      'win',
      'Record signed acceptance',
      input(
        'offer',
        'Delivered version',
        offer ? [[offer.id, 'v' + offer.version + ' · ' + cash(offer.amount)]] : []
      ) +
        input('signed', 'I verified the signed agreement', 'check') +
        evidence() +
        field('ref', 'Contract reference') +
        input('recurring', 'Annual recurring INR, if verified', 'number', '', false) +
        input('dueDate', 'Renewal date', 'date') +
        '<p>Records historical acceptance only. No contract or tenant will be created outside this workspace.</p>'
    );
  return actions(
    step ? btn(step[1], () => dealAction(d, step[0], step[1], step[2] + next()), 'primary') : '',
    admin() && [5, 6].includes(d.stage) ? btn('Record win', win) : ''
  );
}
function contactCard(d, c) {
  const change = (op, title, body = '') => dealAction(d, op, title, body + evidence());
  return fold(
    (c.contact_kind === 'ORGANIZATION' ? 'Office' : 'Adult') + ' · ' + c.full_name,
    stack(
      kv({
        Role: c.role,
        Email: c.email,
        Permission: c.suppressed ? 'Do not contact' : c.metadata.permission || 'Unknown',
        Source: c.metadata.source,
        Verified: c.metadata.verified,
      }),
      edit()
        ? actions(
            !c.suppressed ? btn('Opt out', () => change('optout', 'Suppress this address')) : '',
            !c.suppressed && manage()
              ? btn('Permission', () =>
                  change(
                    'consent',
                    'Record documented permission',
                    input('channel', 'Channel', ['email']) + field('audience', 'Permitted audience')
                  )
                )
              : '',
            manage()
              ? btn('Correct', () =>
                  change(
                    'correct',
                    'Correct contact',
                    field('name', 'Name', c.full_name) +
                      field('role', 'Office role', c.role) +
                      input('email', 'Office email', 'email', c.email)
                  )
                )
              : '',
            manage()
              ? btn('Erase', () =>
                  change(
                    'erase',
                    'Erase contact details?',
                    '<p>Removes this directory entry and suppresses queued outreach. Historical notes require separate review.</p>'
                  )
                )
              : ''
          )
        : ''
    )
  );
}
function financial(d) {
  const add = (k) =>
    dealAction(
      d,
      k,
      'Record ' + k,
      field('ref', 'Unique document or receipt reference') +
        input('amount', 'Verified amount · ' + d.currency, 'number') +
        (k === 'payment'
          ? input(
              'parent',
              'Apply to invoice',
              d.ledger.filter((l) => l.kind === 'invoice').map((l) => [l.id, l.ref])
            )
          : input('dueDate', k === 'renewal' ? 'Next renewal' : 'Invoice due', 'date')) +
        evidence()
    );
  return card(
    'Commercial records',
    d.ledger
      .map((l) =>
        fold(
          l.kind + ' · ' + l.currency + ' ' + l.amount + ' · ' + l.ref,
          kv({ Evidence: l.evidence, Recorded: stamp(l.at), Due: l.due, Recurring: l.recurring })
        )
      )
      .join('') || empty('No accepted contract.'),
    manage() && edit() && d.stage === 7
      ? actions(...['invoice', 'payment', 'renewal'].map((k) => btn('+ ' + k, () => add(k))))
      : ''
  );
}
function detail(d) {
  if (!d) return empty('School unavailable in this scope.', link('Back', 'schools'));
  const act = (op, label, fields) => btn(label, () => dealAction(d, op, label, fields));
  const active = d.outcome === 'OPEN',
    open = d.tasks.filter((t) => t.status === 'OPEN');
  const schoolActions = edit()
    ? actions(
        act(
          'activity',
          'Log activity',
          evidence() +
            field('objection', 'Objection', '', false) +
            input('decision', 'Expected decision', 'date', '', false)
        ),
        active && !d.info.nurture
          ? act('nurture', 'Nurture', input('reactivate', 'Review date', 'date') + evidence())
          : '',
        active && manage()
          ? act('lose', 'Record loss', evidence() + input('reactivate', 'Revisit date', 'date', '', false))
          : '',
        d.stage === 7 ? act('implementation', 'Implementation', evidence()) : '',
        manage() ? act('assign', 'Reassign', input('owner', 'New owner', owners(), d.assigned_to)) : ''
      )
    : '';
  const addContact = () =>
    dealAction(
      d,
      'contact',
      'Adult business contact',
      field('name', 'Full name') +
        field('role', 'Buying role') +
        input('email', 'Work email', 'email') +
        input('source', 'Public source URL', 'url') +
        input('verified', 'Verified on', 'date') +
        input('adult', 'Verified adult business contact', 'check')
    );
  const others = state.deals.filter(
    (x) => x.buyer === d.buyer && x.id !== d.id && !d.campuses.some((c) => c.account === x.account_id)
  );
  const touchFields =
    input('campaign', 'Campaign', [['', 'Unattributed'], ...campaigns()], '', false) +
    field('source', 'Channel or source') +
    grid(
      ...['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'ad_id', 'click_id'].map(
        (k) => field(k, k, '', false)
      )
    );
  return stack(
    link('← Schools & pipeline', 'schools'),
    header(
      d.school,
      [d.branch, d.city, d.buyer_name].filter(Boolean).join(' · '),
      stage(d),
      edit()
        ? advance(d)
        : host
        ? btn('Open CRM deal', () => host.request('open-deal', d.id), 'primary', 'next')
        : ''
    ),
    grid(
      stack(
        card(
          'Next steps',
          open
            .map((t) =>
              line(
                t.title,
                d.owner + ' · ' + stamp(t.due_at),
                () =>
                  edit()
                    ? dealAction(
                        d,
                        'finish',
                        'Complete task',
                        input('task', 'Task', [[t.id, t.title]]) +
                          evidence() +
                          (d.next?.id === t.id ? next() : '')
                      )
                    : show('Task', code(t)),
                '',
                pill(t.id === d.next?.id ? 'Next' : t.task_type)
              )
            )
            .join('') + schoolActions,
          edit() && active ? btn('Request task', () => propose(d), 'link') : ''
        ),
        card(
          'Discovery',
          kv({
            Owner: d.owner,
            Last: stamp(d.last_activity_at),
            Decision: d.info.decision,
            Need: d.info.need,
            Fit: d.info.fit,
            Route: d.info.route,
            Objection: d.info.objection,
            Reason: d.closed_reason,
            Implementation: d.info.implementation,
            Campuses: d.campuses.map((c) => c.branch).join(', '),
            Notes: d.message,
          }) +
            fold('Attribution and source IDs', code({ source: d.source_id, touches: d.touches })) +
            actions(
              edit() ? act('touch', 'Add touchpoint', touchFields) : '',
              edit() && manage() && others.length
                ? act(
                    'campus',
                    'Include branch',
                    input(
                      'other',
                      'Branch',
                      others.map((x) => [x.id, x.branch])
                    )
                  )
                : ''
            )
        ),
        card(
          'Activity timeline',
          d.activities
            .map((a) =>
              fold(
                stamp(a.occurred_at) + ' · ' + a.summary,
                code({ actor: a.actor_id, id: a.id, changes: a.details })
              )
            )
            .join('') +
            fold('Stage history', code(d.history)) +
            fold('Meetings', code(d.demos))
        )
      ),
      stack(
        card(
          'Contacts',
          d.contacts.map((c) => contactCard(d, c)).join('') || empty('No office details.'),
          edit() ? btn('Add adult', addContact, 'link', 'add') : ''
        ),
        card(
          'Drafts & proposals',
          d.offers
            .map((o) =>
              line(
                'Proposal v' + o.version + ' · ' + cash(o.amount),
                o.status + ' · valid through ' + o.valid,
                () => (o.draft ? go('drafts', o.draft) : show('CRM proposal', code(o)))
              )
            )
            .join('') +
            state.drafts
              .filter((x) => x.deal === d.id)
              .map(draftRow)
              .join('') || empty('No drafts prepared.'),
          write() ? btn('Prepare draft', () => newDraft(d), 'link', 'drafts') : ''
        ),
        financial(d)
      )
    )
  );
}
function newDraft(d = null, c = null, kind = 'Follow-up', prior = null) {
  const choice = input(
    'kind',
    'Format',
    state.kinds.filter((k) => k !== 'Proposal' || (d?.stage === 4 && local())),
    kind
  );
  const fields =
    grid(choice, input('lang', 'Language', ['English', 'Telugu'], prior?.lang)) +
    grid(
      input('due', 'Calendar date', 'date', now(1).slice(0, 10), false),
      input('valid', 'Proposal valid through', 'date', now(14).slice(0, 10), false)
    ) +
    input('body', 'Optional copy · proposals always use approved terms', 'area', prior?.body, false) +
    (state.model ? input('ai', 'Use the configured model for non-proposal copy', 'check') : '') +
    '<p>Templates use approved evidence. A draft cannot send, publish or change spend.</p>';
  show(
    'Prepare draft',
    fields,
    async (b) => {
      const r = await save(
        { ...b, op: 'draft', id: d?.id, campaign: c?.id, prior: prior?.id },
        'Prepared for independent review'
      );
      go('drafts', r.id);
    },
    'Prepare for review'
  );
}
function draftRow(r) {
  return line(
    r.kind + ' · ' + r.lang,
    (school(r.deal)?.school || state.campaigns.find((c) => c.id === r.campaign)?.plan.name || 'Workspace') +
      ' · ' +
      date(r.due || r.at),
    () => go('drafts', r.id),
    '',
    pill(r.status, r.status === 'approved' ? 'green' : 'amber')
  );
}
function draftDetail(r) {
  if (!r) return empty('Draft unavailable.', link('Back', 'drafts'));
  const review = (approve) =>
    show(
      approve ? 'Approve content only' : 'Request corrections',
      input('feedback', 'Evidence checked, disagreement or correction', 'area'),
      (b) => save({ ...b, op: 'review', approve, id: r.id })
    );
  const c = state.campaigns.find((c) => c.id === r.campaign);
  return stack(
    link('← Drafts & decisions', 'drafts'),
    header(
      r.kind,
      r.lang + ' · ' + stamp(r.at),
      pill(r.status, 'rose'),
      write() ? btn('New version', () => newDraft(school(r.deal), c, r.kind, r)) : ''
    ),
    grid(
      card(
        'Exact content',
        stack(
          '<div class="copy">' + esc(r.body) + '</div>',
          r.evidence.missing.length
            ? '<p class="error">Missing approved inputs · ' + esc(r.evidence.missing.join(', ')) + '</p>'
            : '',
          r.kind === 'Creative brief' ? pill('Asset pending', 'amber') : '',
          r.feedback ? kv({ Review: r.feedback, Reviewer: r.reviewer }) : '',
          actions(
            r.deal ? link('Open school', 'schools', r.deal) : '',
            c ? link('Open campaign', 'marketing', c.id) : '',
            r.prior ? link('Prior version', 'drafts', r.prior) : ''
          )
        )
      ),
      card(
        'Independent review',
        stack(
          '<p>Verify claims, terms, format and evidence. Content approval grants no delivery or spending authority.</p>',
          code(r.evidence),
          manage() && r.author !== state.user.id && r.status === 'review'
            ? actions(
                btn('Request changes', () => review(false)),
                btn('Approve content', () => review(true), 'primary')
              )
            : pill(r.status === 'review' ? 'Another manager or admin must review' : 'Decision recorded')
        )
      )
    )
  );
}
function jobDetail(j) {
  const confirm = () =>
    show(
      'One-time approval',
      code(j.payload) + evidence(),
      (b) => save({ ...b, op: 'authorize', id: j.id, digest: j.digest }, 'Queued for execution'),
      'Authorize exact payload'
    );
  const reconcile = () =>
    show(
      'Reconcile provider result',
      input('confirmed', 'Provider finding', [
        ['yes', 'Confirmed executed'],
        ['no', 'Confirmed no execution'],
      ]) + evidence(),
      (b) => save({ ...b, confirmed: b.confirmed === 'yes', op: 'reconcile', id: j.id })
    );
  show(
    j.kind + ' · ' + j.state,
    stack(
      kv({ ID: j.id, Attempts: j.attempts, Expires: stamp(j.expires), Error: j.error || '—' }),
      code({
        payload: j.payload,
        authority: j.approval || state.policies.find((p) => p.id === j.policy) || null,
        hash: j.digest,
      }),
      j.receipt ? fold('Execution receipt', code(j.receipt), true) : '',
      admin()
        ? actions(
            j.state === 'proposed' ? btn('Review approval', confirm, 'primary') : '',
            ['proposed', 'queued', 'authorized'].includes(j.state)
              ? btn('Cancel request', () => save({ op: 'cancel', id: j.id }))
              : '',
            j.state === 'outcome-unknown' ? btn('Reconcile', reconcile) : ''
          )
        : ''
    )
  );
}
function drafts() {
  const rows = state.drafts;
  const runs = state.jobs
    .map((j) =>
      line(
        j.kind,
        stamp(j.updated) + (j.error ? ' · ' + j.error : ''),
        () => jobDetail(j),
        '',
        pill(j.state, j.state === 'succeeded' ? 'green' : 'amber')
      )
    )
    .join('');
  return stack(
    header(
      'Drafts & decisions',
      'Internal review · no publication or delivery',
      btn('Refresh', refresh, '', 'refresh'),
      write() ? btn('New draft', () => newDraft(), 'primary', 'add') : ''
    ),
    grid(
      stack(
        card(
          'Awaiting review',
          rows
            .filter((r) => r.status === 'review')
            .map(draftRow)
            .join('') || empty('Review queue is clear.')
        ),
        card(
          'Decisions',
          rows
            .filter((r) => r.status !== 'review')
            .map(draftRow)
            .join('') || empty('No decisions yet.')
        )
      ),
      stack(
        card(
          'Actions & report runs',
          runs || empty('No jobs recorded.'),
          write()
            ? btn(
                'Run report',
                () =>
                  show(
                    'Queue internal report',
                    input('kind', 'Report', ['Founder brief', 'Activity summary', 'Weekly review']),
                    (b) => save({ ...b, op: 'run' }, 'Report queued')
                  ),
                'link'
              )
            : ''
        ),
        card('Audit log', fold('Recent events', code(state.events)))
      )
    )
  );
}
function editCampaign(c) {
  const p = c?.plan || {};
  const keys = {
    name: 'Name',
    objective: 'Objective',
    audience: 'Adult audience',
    geography: 'Geography',
    offer: 'Offer',
    channel: 'Channel',
    cta: 'Call to action',
    assets: 'Assets or pending brief',
    landing: 'Landing page',
    tracking: 'Tracking plan',
    hypothesis: 'Hypothesis',
    rules: 'Success and stop rules',
  };
  show(
    c ? 'Edit campaign' : 'Plan a campaign',
    (c ? '' : field('code', 'Campaign code or Google campaign ID')) +
      grid(
        ...Object.entries(keys).map(([k, title]) => field(k, title, p[k])),
        input('start', 'Start', 'date', p.start || now().slice(0, 10)),
        input('end', 'End', 'date', p.end),
        input('budget', 'Proposed INR · optional', 'number', p.budget, false),
        input('owner', 'Owner', owners(), c?.owner || state.user.id)
      ) +
      '<p>A proposal does not authorize advertising. Only approved feature evidence is attached.</p>',
    async (b) => {
      const result = await save({ ...b, op: 'campaign', id: c?.id, revision: c?.revision });
      go('marketing', result.id);
    }
  );
}
function ratios(r) {
  return card(
    'Acquisition costs · INR',
    table(
      ['Per buyer milestone', 'Cost', 'Denominator'],
      [
        ['Qualified', 'perQualified'],
        ['Completed demo', 'perDemo'],
        ['Media acquisition', 'mediaCAC'],
        ['Blended acquisition', 'blendedCAC'],
      ].map(([label, k]) => [label, cash(r[k].value), r[k].denominator ?? esc(r[k].reason)])
    ) +
      '<p>' +
      esc(r.warning) +
      '</p>'
  );
}
function marketing(c) {
  if (!c)
    return stack(
      header(
        'Marketing & campaigns',
        'Plan experiments and connect spend to school outcomes.',
        manage() ? btn('Import Google Ads', () => upload(true), '', 'upload') : '',
        manage() ? btn('Plan campaign', () => editCampaign(), 'primary', 'add') : ''
      ),
      card(
        'Campaigns',
        table(
          ['Campaign', 'Channel', 'Spend', 'Qualified', 'Demos done', 'Paying buyers'],
          state.campaigns.map((c) => [
            link(c.plan.name, 'marketing', c.id),
            esc(c.plan.channel),
            cash(c.report.spend),
            c.report.counts.qualified,
            c.report.counts.completed,
            c.report.payingSchools,
          ]),
          'No campaigns yet. Confirm an audience and test offer first.'
        )
      ),
      grid(
        card(
          'Content calendar',
          state.drafts
            .filter((x) => x.campaign && x.due)
            .sort((a, b) => +new Date(a.due) - +new Date(b.due))
            .map(draftRow)
            .join('') || empty('No campaign drafts scheduled.')
        ),
        card(
          'Lead capture',
          local()
            ? '<p>Office email, permission, source and click tracking. Open a campaign for its tagged link.</p><a class="nav" href="/lead" target="_blank" rel="noopener">Preview local form ↗</a>'
            : empty('Website intake stays with the central CRM.')
        )
      )
    );
  const r = c.report,
    p = c.plan,
    costs = state.costs.filter((x) => x.campaign === c.id && x.kind === 'media');
  return stack(
    link('← Marketing', 'marketing'),
    header(
      p.name,
      c.code + ' · ' + c.ownerName + ' · ' + p.channel,
      manage() ? btn('Edit plan', () => editCampaign(c)) : '',
      write() ? btn('Prepare variation', () => newDraft(null, c, 'Ad copy'), 'primary', 'drafts') : ''
    ),
    metrics(
      metric('Reported media', cash(r.spend), r.from + ' to ' + r.to, 'money', 'rose'),
      metric('Proposed budget', cash(p.budget), 'No spending authority', 'ads', 'amber'),
      metric(
        'Platform conversions',
        r.platformConversions ?? 'Unavailable',
        'Provider-reported only',
        'goal',
        'blue'
      ),
      metric('CRM wins', r.counts.wins, r.counts.qualified + ' qualified', 'school', 'green')
    ),
    grid(funnel(r, c.id), ratios(r)),
    card(
      'Campaign pacing · full schedule',
      kv({
        'Reported days': c.pacing.coverage + ' of ' + c.pacing.days,
        'Observed media': cash(c.pacing.observed),
        'Linear proposal to date': cash(c.pacing.guide),
        Difference:
          c.pacing.gap == null ? 'Needs complete daily coverage and a proposal' : cash(c.pacing.gap),
      }) +
        '<p>Illustrative pacing only. Verify conversion lag, missing delivery and demo capacity before any decision.</p>'
    ),
    grid(
      card(
        'Experiment plan',
        kv({ ...p, claim: p.claim?.value || 'No approved feature' }) +
          (local()
            ? `<a class="nav" target="_blank" rel="noopener" href="/lead?campaign=${encodeURIComponent(
                c.code
              )}">Preview tagged form ↗</a>`
            : '')
      ),
      card(
        'Creative variations',
        state.drafts
          .filter((t) => t.campaign === c.id)
          .map(draftRow)
          .join('') || empty('Prepare a creative brief or copy.')
      )
    ),
    card(
      'Provider reports',
      table(
        [
          'Day',
          'Account',
          'Currency / zone',
          'Cost',
          'Platform budget',
          'Shared',
          'Clicks',
          'Creative / search term',
        ],
        costs.map((x) => [
          x.day,
          esc(x.account),
          esc(x.currency + ' · ' + x.zone),
          esc(x.amount),
          esc(x.detail.budget || 'Unknown'),
          esc(x.detail.shared || 'Unknown'),
          esc(x.detail.clicks || 'Unknown'),
          esc([x.detail.creative, x.detail.search_term].filter(Boolean).join(' / ')),
        ])
      ) +
        '<p>Historical rows · no provider write capability. An average daily setting does not guarantee a hard cap. Review lag, shared budgets and unreported delivery.</p>'
    ),
    card(
      'First-touch schools',
      state.deals
        .filter((d) => d.origin === c.id)
        .map((d) => line(d.school, d.owner, () => go('schools', d.id), '', stage(d)))
        .join('') || empty('No attributed schools.')
    )
  );
}
function scenario() {
  show(
    'Hypothetical acquisition costs',
    '<p>Enter your own INR assumptions for one nested cohort. Nothing is saved or allocated.</p>' +
      grid(
        input('media', 'Media cost', 'number'),
        input('other', 'Other acquisition costs', 'number'),
        input('qualified', 'Qualified buyers', 'number'),
        input('demos', 'Demo buyers', 'number'),
        input('paying', 'Paying buyers', 'number')
      ),
    async (b) => {
      const r = await api({ op: 'scenario', ...b });
      show(
        'Scenario only',
        stack(
          kv(r.assumptions),
          ratios({ ...r.costs, warning: 'Illustrative assumptions only. No change to historical results.' })
        )
      );
    },
    'Calculate scenario'
  );
}
function revenue() {
  const r = state.report;
  const record = () =>
    show(
      'Record expense',
      input('kind', 'Category', ['acquisition', 'AI', 'tools', 'hosting']) +
        input('campaign', 'Campaign · required for acquisition', [['', 'None'], ...campaigns()], '', false) +
        input('day', 'Expense day · IST', 'date', now().slice(0, 10)) +
        input('amount', 'Amount · INR', 'number') +
        field('account', 'Account') +
        field('ref', 'Stable reference') +
        evidence(),
      (b) => save({ ...b, op: 'cost' })
    );
  const cohort = state.deals.filter((d) => r.ids.enquiries.includes(d.id));
  return stack(
    header(
      'Revenue & renewals',
      'SchoolIMS · INR · outcomes to date for enquiries created in the selected period',
      btn('Scenario', scenario),
      admin() ? btn('Record expense', record, 'primary', 'add') : ''
    ),
    metrics(
      ...[
        ['Pipeline', 'pipeline', 'Open opportunity values', 'blue'],
        ['Contracted', 'contracted', 'Accepted commitments', 'rose'],
        ['Invoiced', 'invoiced', 'Invoices raised', 'amber'],
        ['Collected', 'collections', 'Verified receipts', 'green'],
      ].map(([title, k, n, c]) =>
        metric(title, cash(r[k]), r[k] == null ? 'No matching INR records' : n, 'money', c)
      )
    ),
    grid(funnel(), ratios(r)),
    grid(
      card(
        'Sales performance',
        kv({
          'Paying buyers': r.payingSchools,
          'Covered campuses': r.payingCampuses,
          'Demo events': r.completedEvents,
          'Average sales cycle': r.salesDays.value == null ? 'No dated wins' : r.salesDays.value + ' days',
          'Follow-up coverage':
            r.followUp.value == null
              ? 'No open enquiries'
              : Math.round(100 * r.followUp.value) + '% of ' + r.followUp.denominator + ' open',
          'Unattributed wins': r.unattributedWins,
          'Annual recurring': cash(r.recurring),
          Renewed: cash(r.renewed),
        }) + btn('Inspect unattributed', () => drill('unattributed'), 'link')
      ),
      card(
        'Sources & freshness',
        '<p>First recorded touch · ' +
          esc(r.coverage) +
          '. Outcomes include subsequent events through ' +
          stamp(r.asOf) +
          ' IST. Spend uses reported campaign days in the selected period. Missing INR records remain unavailable.</p>' +
          kv({
            'Media spend': cash(r.spend),
            'Other acquisition': cash(r.other),
            'Latest cost import': stamp(state.costs[0]?.synced),
          }) +
          fold('Expense ledger', code(state.costs))
      )
    ),
    card(
      'Commitments, invoices & receipts',
      table(
        ['School', 'Record', 'Reference', 'Amount', 'Due / renewal', 'Evidence'],
        cohort.flatMap((d) =>
          d.ledger.map((l) => [
            schoolBtn(d),
            esc(l.kind),
            esc(l.ref),
            esc(l.currency + ' ' + l.amount),
            esc(l.due || '—'),
            esc(l.evidence),
          ])
        ),
        'No commercial entries. Record verified acceptance on the school first.'
      )
    )
  );
}
const internal = {
  account: 'NexSyrus/SchoolIMS',
  action: 'task',
  channel: 'internal',
  audience: 'sales',
  campaign: 'SchoolIMS',
  currency: 'INR',
};
function propose(d) {
  show(
    'Request internal task',
    field('body', 'Task title') +
      input('due', 'Due · IST', 'datetime-local', now(1)) +
      input('expires', 'Authorization expires · IST', 'datetime-local', now(0.5)) +
      evidence() +
      code(internal),
    async (b) => {
      const result = await save(
        { ...b, ...internal, op: 'propose', id: d.id, cost: 0 },
        'Task request saved'
      );
      go('drafts');
      toast('Request ' + result.state);
    },
    'Submit for decision'
  );
}
function policy() {
  show(
    'Standing task policy',
    input('actor', 'Permitted user', [...owners(), ...state.agents.map((x) => [x.id, x.handle])]) +
      input('hours', 'Maximum evidence age in hours', 'number', 4) +
      input('expires', 'Expires · IST', 'datetime-local', now(7)) +
      code({ ...internal, limit: 0, total: 0 }) +
      '<p>Allows zero-cost internal tasks in this workspace. External writes stay disconnected.</p>',
    (b) => save({ ...b, op: 'policy', ...internal, limit: 0, total: 0 })
  );
}
function editFact(f) {
  show(
    'Update knowledge',
    field('topic', 'Topic', f?.topic) +
      input('value', 'Fact or assumption', 'area', f?.value === 'Unknown' ? '' : f?.value) +
      field('source', 'Source document or URL', f?.source) +
      field('revision', 'Source version') +
      input('verified', 'Verified on', 'date', '', false) +
      input('approved', 'I verified this version for use in drafts', 'check') +
      '<p>Price INR must be a numeric amount for one defined scope. Unapproved updates suspend use of prior evidence.</p>',
    (b) => save({ ...b, op: 'fact' })
  );
}
function settings(id) {
  const w = state.workspace;
  const connection = (x) =>
    fold(
      x.name + ' · ' + x.state,
      kv({
        Account: x.account || 'Unlinked',
        Operations: x.permissions,
        Coverage: x.coverage,
        Sync: stamp(x.sync),
        Health:
          x.error ||
          (x.sync && Date.now() - Date.parse(x.sync) > 86400000
            ? 'Stale · refresh required'
            : x.sync
            ? 'Recorded'
            : 'No successful sync'),
      }) +
        (admin() && x.canRead
          ? btn('Read Google Ads', () => save({ op: 'run', kind: 'Google Ads read' }, 'Read queued'))
          : ''),
      !!x.error
    );
  const config = (s) =>
    show(
      s.name,
      input('ist', 'Time · IST', 'time', s.ist) +
        input('enabled', 'Enable ' + (s.monday ? 'Monday' : 'daily') + ' job', 'check', s.enabled) +
        '<p>Runs while the service is active. Results stay in the dashboard.</p>',
      (b) => save({ ...b, op: 'schedule', kind: s.name })
    );
  const toggle = () =>
    show(
      w.stopped ? 'Resume authorized queue?' : 'Stop action queue?',
      '<p>Stopping cancels queued actions. In-flight and provider-hosted work must be confirmed separately. No live write providers are installed.</p>',
      () => save({ op: 'stop', stopped: !w.stopped }),
      w.stopped ? 'Resume internal queue' : 'Stop new actions'
    );
  const labels = () =>
    show(
      'Stage labels',
      w.labels.map((l, i) => field('s' + i, 'Stage ' + (i + 1), l)).join('') +
        '<p>Renaming stages preserves their evidence requirements.</p>',
      (b) => save({ op: 'labels', labels: Object.values(b) })
    );
  const focus = state.facts.find((f) => f.id === id);
  return stack(
    header(
      'Connections & settings',
      'NexSyrus · SchoolIMS · ' +
        state.facts.filter((f) => !f.approved).length +
        ' knowledge items to verify',
      admin() ? btn('Stage labels', labels) : '',
      admin() ? btn('Add knowledge', () => editFact(), 'primary', 'add') : ''
    ),
    grid(
      stack(
        card(
          'Connections',
          state.connections.map(connection).join('') +
            '<p>Draft model · ' +
            (state.model ? 'Configured, access checked per request' : 'Disconnected · templates available') +
            '</p>'
        ),
        card(
          'Report schedules',
          state.schedules
            .map((s) =>
              line(
                s.name,
                (s.monday ? 'Mondays' : 'Daily') + ' · ' + s.ist + ' IST',
                () => (admin() ? config(s) : show(s.name, code(s))),
                '',
                pill(s.enabled ? 'Enabled' : 'Off', s.enabled ? 'green' : '')
              )
            )
            .join('')
        )
      ),
      stack(
        card(
          'Action control',
          stack(
            '<p>Customer messages, campaign changes and spend are disabled. No external budget authority is configured.</p>',
            kv({
              Queue: w.stopped ? 'Stopped' : 'Internal actions enabled',
              'In flight or uncertain': state.operations?.pending ?? 'Admin view required',
              'Provider activity': 'Unverified · check provider before changes',
            }),
            link('Inspect requests', 'drafts')
          ),
          admin() ? btn(w.stopped ? 'Resume' : 'Stop queue', toggle) : ''
        ),
        card(
          'Standing policies',
          state.policies
            .map((p) =>
              fold(
                (p.revoked ? 'Revoked · ' : '') + p.terms.action + ' · ' + stamp(p.expires),
                code(p) + (admin() && !p.revoked ? btn('Revoke', () => save({ op: 'revoke', id: p.id })) : '')
              )
            )
            .join('') || empty('No standing grants. One-time approvals are bound to the reviewed payload.'),
          admin() ? btn('New policy', policy, 'link', 'add') : ''
        )
      )
    ),
    card(
      'Onboarding & assumptions',
      table(
        ['Topic', 'Value', 'Source / version', 'State'],
        [...(focus ? [focus] : []), ...state.facts.filter((f) => f !== focus)].map((f) => [
          btn(f.topic, () => (admin() ? editFact(f) : show(f.topic, code(f))), 'link'),
          esc(f.value),
          esc(f.source + ' · ' + f.version),
          pill(f.approved ? 'Approved' : 'Verify', f.approved ? 'green' : 'amber'),
        ])
      ) + fold('Knowledge history', code(state.versions || state.facts))
    ),
    card('Action history', fold('Last 100 events in your scope', code(state.events)))
  );
}
function render() {
  if (!state) return;
  handlers = [];
  const [view = 'today', id] = route(),
    v = Object.hasOwn(views, view) ? view : 'today';
  const user = state.user,
    mode = state.workspace.mode;
  const count = state.drafts.filter((d) => d.status === 'review').length;
  const nav = Object.entries(views).map(
    ([k, [label, icon]]) =>
      `<a class="nav ${k === v ? 'active' : ''}" href="#${k}" ${k === v ? 'aria-current="page"' : ''}>${ic(
        icon
      )}${label}${k === 'drafts' && count ? '<span class="count">' + count + '</span>' : ''}</a>`
  );
  const sidebar = `<aside><div class="split"><div class="brand"><img src="./logo.png" alt=""><span>NexSyrus<small>Revenue OS</small></span></div>${btn(
    '',
    () => $('aside').classList.remove('open'),
    'ghost mobile',
    'close',
    'Close menu'
  )}</div><div class="tag">Workspace</div><nav>${nav
    .slice(0, 5)
    .join('')}</nav><div class="tag">System</div><nav>${nav[5]}</nav><footer><div class="notice"><strong>${
    mode === 'demo' ? 'Synthetic workspace' : mode === 'local' ? 'Local workspace' : 'CRM workspace'
  }</strong><small>${
    mode === 'demo' ? 'Training data only. No live actions.' : 'External writes disabled.'
  }</small></div><div class="profile row"><span class="avatar">${esc(
    user.handle[0].toUpperCase()
  )}</span><div class="grow"><strong>${esc(user.handle)}</strong><small>${esc(
    user.role === 'admin' ? 'Administrator' : user.role
  )}</small></div>${
    !host
      ? btn(
          '',
          async () => {
            await api({ op: 'logout' });
            login();
          },
          'ghost',
          'exit',
          'Sign out'
        )
      : ''
  }</div></footer></aside>`;
  const top = `<div class="top"><div class="row">${btn(
    '',
    () => $('aside').classList.add('open'),
    'mobile ghost',
    'menu',
    'Open navigation'
  )}<strong>SchoolIMS</strong>${ic('arrow')}<span class="muted desktop">${
    views[v][0]
  }</span><span class="pill ${mode === 'demo' ? 'amber' : 'green'}"><i class="dot"></i>${
    mode === 'demo' ? 'Demo' : esc(mode)
  }</span></div><div class="actions"><span class="desktop">${
    ['today', 'revenue', 'marketing'].includes(v) ? dateRange() : ''
  }</span>${btn('', refresh, 'ghost', 'refresh', 'Refresh records')}</div></div>`;
  let content;
  if (v === 'today') content = today();
  if (v === 'schools') content = id ? detail(school(id)) : schools();
  if (v === 'marketing') content = marketing(state.campaigns.find((c) => c.id === id));
  if (v === 'revenue') content = revenue();
  if (v === 'drafts') content = id ? draftDetail(state.drafts.find((d) => d.id === id)) : drafts();
  if (v === 'settings') content = settings(id);
  app.innerHTML =
    sidebar +
    top +
    '<main class="workspace"><div class="stack container">' +
    (['today', 'revenue', 'marketing'].includes(v) ? '<div class="mobile">' + dateRange() + '</div>' : '') +
    content +
    '</div></main>';
  document.title = views[v][0] + ' · Revenue OS';
  if (v === 'schools' && !id) {
    for (const el of /** @type {NodeListOf<HTMLInputElement>} */ (
      document.querySelectorAll('.filters input,.filters select')
    ))
      el.oninput = () => {
        const pos = el.selectionStart;
        schoolFilters[el.name] = el.value;
        page = 0;
        render();
        const fresh = $('[name=' + el.name + ']');
        fresh.focus();
        if (pos != null) fresh.setSelectionRange(pos, pos);
      };
  }
}
window.addEventListener('hashchange', () => {
  modal.close();
  render();
  scrollTo(0, 0);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('aside')?.classList.remove('open');
});
if (hostedView && !host) {
  app.innerHTML = '<p class="loading">Open Revenue OS from the SuperAdmin sidebar.</p>';
} else
  refresh().catch((e) => {
    if (!$('#app form'))
      app.innerHTML =
        '<main class="intro card"><h1>Unable to load workspace</h1><p>' +
        esc(e.message) +
        '</p>' +
        btn('Retry', refresh) +
        '</main>';
  });
