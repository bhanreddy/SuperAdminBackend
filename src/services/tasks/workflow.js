const {
  check,
  text,
  number,
  external,
  date,
  plan,
  deps,
  graph,
  key,
  visible,
  can,
  manages,
  eligible,
  contributor,
  independent,
} = require('./model');
const { edges, graphFor } = require('./store');
const exportsRequired = ['single-sided', 'mirrored', 'cutting proof', 'digital'];
function ready(c, t) {
  check(t.active && !t.waiting_on.length, 'Resolve prerequisites before continuing', 409);
  if (t.parent_id) {
    const parent = c.byId.get(t.parent_id);
    check(parent.active && !parent.waiting_on.length, 'Parent is unavailable', 409);
  }
  check(eligible(c.people.get(t.owner_id), t, 'contribute'), 'Active eligible owner required');
}
function editor(c, t) {
  check(
    t.active && ['in_progress', 'changes_requested', 'blocked'].includes(t.stage),
    'Start or resume work first',
    409
  );
  check(contributor(c.me, t) && eligible(c.me, t, 'contribute'), 'Assigned contributors only', 403);
}
async function mark(c, t) {
  const { tx, me } = c;
  await tx`INSERT INTO work_people(task,member,contributed) VALUES(${t.id},${me.id},true) ON CONFLICT(task,member) DO UPDATE SET contributed=true`;
}
function checkEdges(c, t, links) {
  const g = graphFor(c, t.backlog);
  for (const k of links) {
    const d = c.byKey.get(t.backlog + ':' + k);
    check(
      d && !d.parent_id && (t.depends_on?.includes(k) || manages(c.me, d)),
      'Missing or inaccessible prerequisite ' + k
    );
  }
  g.set(t.external_id, links);
  graph(g);
}
async function create(c, b) {
  const { tx, me, org } = c;
  const parent = b.parent_id ? c.find(b.parent_id) : null;
  const backlog = parent?.backlog || external(b.backlog || 'nexsyrus-technical');
  const id = external(b.external_id);
  check(!c.byKey.has(backlog + ':' + id), 'Duplicate task ID', 409);
  let p,
    links,
    volumes = [];
  if (parent) {
    check(
      manages(me, parent) &&
        !parent.parent_id &&
        ['NM10', 'NM12'].includes(parent.external_id) &&
        parent.active &&
        !parent.valid &&
        parent.stage !== 'in_review',
      'Invalid batch parent',
      403
    );
    check(parent.version === b.version, 'Refresh the parent first', 409);
    check(Array.isArray(b.volumes) && b.volumes.length > 0, 'Approved volume references required');
    volumes = b.volumes.map((v) => text(v, 'Approved volume reference', 100));
    const prior = parent.children.flatMap((ch) => ch.volumes);
    check(
      new Set([...prior, ...volumes]).size === prior.length + volumes.length &&
        prior.length + volumes.length <= 96,
      'Duplicate or excess volumes'
    );
    check(
      prior.length ? parent.children.some((ch) => ch.valid && ch.volumes.length === 1) : volumes.length === 1,
      'Approve a one-volume pilot first'
    );
    const low = parent.external_id === 'NM10' ? volumes.length * 4 : volumes.length + (prior.length ? 0 : 8);
    p = plan({
      ...parent.plan,
      title: parent.external_id + ' · ' + text(b.title, 'Batch label', 120),
      hours_low: low,
      hours_high: low * 2,
      scope: volumes.join(', '),
    });
    links = parent.depends_on;
    await c.bump(parent, {}, 'batch_added', {
      child: id,
      volumes,
      approval: text(b.approval, 'Approval reference'),
    });
  } else {
    p = plan(b);
    links = deps(b.depends_on || []);
    checkEdges(c, { external_id: id, backlog }, links);
  }
  check(manages(me, p), 'Management scope required', 403);
  const [row] = await tx`INSERT INTO work_tasks(org,backlog,external_id,plan,stage,parent_id,volumes)
 VALUES(${org},${backlog},${id},${tx.json(p)},'queued',${parent?.id || null},${tx.array(
    volumes
  )}) RETURNING id,version`;
  await edges(c, { ...row, backlog }, links);
  await c.history(row, 'created', { external_id: id });
  return row;
}
async function edit(c, t, b) {
  const { tx, me } = c;
  check(manages(me, t) && !t.archived && !t.parent_id, 'Only an authorised lead can edit this plan', 403);
  check(!['done', 'in_review'].includes(t.stage), 'Return or reopen before changing scope', 409);
  const next = plan({ ...t.plan, ...b.plan });
  check(manages(me, next), 'New scope is outside your access', 403);
  const links = deps(b.depends_on ?? t.depends_on);
  checkEdges(c, t, links);
  if (['NM10', 'NM12'].includes(t.external_id)) {
    check(next.hours_low === t.hours_low && next.hours_high === t.hours_high, 'Preserve the parent budget');
    if (t.children.length)
      check(
        next.product === t.product &&
          next.team === t.team &&
          JSON.stringify(links) === JSON.stringify(t.depends_on),
        'Reconcile batches before changing scope'
      );
  }
  for (const id of [t.owner_id, ...t.collaborators])
    if (id) check(eligible(c.people.get(id), next, 'contribute'), 'Reassign contributors before changing scope');
  if (t.reviewer_id)
    check(eligible(c.people.get(t.reviewer_id), next, 'review'), 'Change reviewer before changing scope');
  const reason = text(b.reason, 'Scope change reason');
  await edges(c, t, links);
  const out = await c.bump(t, { plan: tx.json(next) }, 'edited', {
    reason,
    fields: Object.keys(next).filter((k) => next[k] !== t[k]),
    dependencies_changed: String(links) !== String(t.depends_on),
  });
  await c.invalidate(t, 'Prerequisite scope changed');
  await c.notify(t, 'edited');
  return out;
}
function checkBook(c, t, b, review = false) {
  const parent = t.parent_id ? c.byId.get(t.parent_id) : t;
  if (!['NM10', 'NM12'].includes(parent.external_id)) return;
  if (!t.parent_id) {
    check(
      t.children.flatMap((ch) => ch.volumes).length === 96 && t.children.every((ch) => ch.valid),
      'All 96 approved volumes must pass review'
    );
    return;
  }
  if (parent.external_id === 'NM10' && review) text(b.recheck, 'Independent correction check');
  if (parent.external_id === 'NM12' && !review)
    check(
      Array.isArray(b.exports) && exportsRequired.every((v) => b.exports?.includes(v)),
      'Verify all four exports for every volume'
    );
}
async function action(c, t, b) {
  const { me, tx } = c,
    kind = b.action;
  const manager = manages(me, t);
  let patch = {},
    data = {},
    effort = 0;
  if (['archive', 'restore', 'park', 'reactivate', 'reopen'].includes(kind)) {
    check(manager, 'Manager required', 403);
    data.reason = text(b.reason, 'Reason');
    if (kind === 'restore') {
      check(t.archived, 'Already active');
      patch.archived = false;
    } else if (kind === 'archive') {
      check(!t.archived, 'Already archived');
      patch.archived = true;
    } else {
      check(!t.archived, 'Restore archived task first');
      if (kind === 'reopen') {
        check(t.stage === 'done', 'Only accepted tasks can reopen');
        patch = {
          stage: 'changes_requested',
          reopened: true,
          revalidate: false,
          completed_at: null,
          approver: null,
          submitted_at: null,
        };
      } else if (kind === 'reactivate') {
        check(t.stage === 'parked', 'Task is not parked');
        patch.stage = 'queued';
      } else {
        check(!['done', 'in_review', 'parked'].includes(t.stage), 'Cannot park in this state');
        patch = { stage: 'parked', blocker: null };
      }
    }
    if (kind === 'reopen' || kind === 'park' || (kind === 'archive' && !t.valid))
      await c.invalidate(t, 'Prerequisite ' + kind);
  } else if (['accept', 'return'].includes(kind)) {
    check(t.active && t.stage === 'in_review', 'No pending review', 409);
    check(eligible(me, t, 'review') && independent(me.id, t), 'Independent reviewer required', 403);
    if (me.id !== t.reviewer_id) {
      check(manager && can(me, 'review.override'), 'Assigned reviewer required', 403);
      data.override = text(b.override, 'Override reason');
    }
    data.comment = kind === 'return' ? text(b.comment, 'Changes required') : b.comment ? text(b.comment) : '';
    if (kind === 'accept') {
      ready(c, t);
      check(!t.revalidate, 'Request a fresh submission before approval', 409);
      check(eligible(c.people.get(t.reviewer_id), t, 'review'), 'Eligible reviewer required');
      checkBook(c, t, b, true);
      if (t.parent_id && c.byId.get(t.parent_id).external_id === 'NM10') data.recheck = text(b.recheck);
      patch = { stage: 'done', approver: me.id, completed_at: new Date(), reopened: false, revalidate: false };
    } else patch = { stage: 'changes_requested', revalidate: false };
  } else {
    check(t.active && eligible(me, t, 'contribute') && contributor(me, t), 'Assigned contributors only', 403);
    if (kind === 'start') {
      ready(c, t);
      check(
        ['queued', 'blocked', 'changes_requested'].includes(t.stage) || (t.stage === 'done' && t.revalidate),
        'Cannot start in current state',
        409
      );
      patch = { stage: 'in_progress', blocker: null, completed_at: null, approver: null };
    } else {
      editor(c, t);
      switch (kind) {
        case 'block': {
          const reason = text(b.reason, 'Blocker'),
            responsible = c.people.get(b.responsible);
          check(
            responsible?.active &&
              [t.owner_id, t.reviewer_id, ...t.collaborators].includes(responsible.id) &&
              visible(responsible, t),
            'Choose an active participant'
          );
          data = { reason, responsible: responsible.id, name: responsible.name, check_on: date(b.check_on) };
          patch = { stage: 'blocked', blocker: tx.json(data) };
          break;
        }
        case 'progress':
          data = {
            completed: text(b.completed, 'Completed work'),
            next: text(b.next, 'Next step'),
            remaining: b.remaining == null ? null : number(b.remaining),
          };
          effort = number(b.effort ?? 0);
          if (b.remaining != null) patch.remaining = data.remaining;
          break;
        case 'comment':
          data.comment = text(b.comment, 'Comment');
          break;
        case 'check': {
          if (b.item) {
            const [item] =
              await tx`UPDATE work_checklist SET checked=NOT checked WHERE task=${t.id} AND id=${b.item} RETURNING label,checked`;
            check(item, 'Unknown checklist item');
            data = item;
          } else {
            data.label = text(b.label, 'Checklist item');
            await tx`INSERT INTO work_checklist(task,label) VALUES(${t.id},${data.label})`;
          }
          break;
        }
        case 'link': {
          const link = text(b.link, 'Evidence URL', 2000);
          let url;
          try {
            url = new URL(link);
          } catch {
            check(false, 'Invalid link');
          }
          check(
            url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
            'Use a permanent HTTPS link without credentials or query tokens'
          );
          await tx`INSERT INTO work_evidence(task,actor,link) VALUES(${t.id},${me.id},${link})`;
          data.link = link;
          break;
        }
        case 'submit': {
          ready(c, t);
          check(t.stage !== 'blocked', 'Resolve the blocker first');
          check(
            eligible(c.people.get(t.reviewer_id), t, 'review') && independent(t.reviewer_id, t),
            'Assign an independent reviewer'
          );
          const evidence = await tx`SELECT id FROM work_evidence WHERE task=${t.id} ORDER BY id`;
          const unchecked = await tx`SELECT id FROM work_checklist WHERE task=${t.id} AND NOT checked`;
          check(!unchecked.length, 'Finish the outstanding checklist');
          check(evidence.length || b.result?.trim(), 'Evidence or test result required');
          checkBook(c, t, b);
          data = {
            output: text(b.output, 'Submission summary'),
            result: b.result ? text(b.result) : '',
            evidence: evidence.map((e) => e.id),
            outcome: b.outcome || 'delivered',
          };
          check(['delivered', 'passed', 'failed'].includes(data.outcome), 'Invalid verification outcome');
          if (data.outcome === 'failed') {
            const other = c.byKey.get(t.backlog + ':' + external(b.follow_up));
            check(
              other && other.id !== t.id && visible(me, other) && other.active && !other.valid,
              'Link an open, accessible follow-up'
            );
            check(['low', 'medium', 'high', 'critical'].includes(b.severity), 'Specify severity');
            Object.assign(data, {
              follow_up: other.external_id,
              severity: b.severity,
              reproduction: text(b.reproduction, 'Reproduction steps'),
            });
          }
          if (t.parent_id && c.byId.get(t.parent_id).external_id === 'NM12') data.exports = exportsRequired;
          const [prior] =
            await tx`SELECT details FROM work_history WHERE org=${c.org} AND task=${t.id} AND kind='submit' ORDER BY seq DESC LIMIT 1`;
          data.changed = Object.keys(data).filter(
            (k) => JSON.stringify(prior?.details[k]) !== JSON.stringify(data[k])
          );
          patch = { stage: 'in_review', submitted_at: new Date(), revalidate: false };
          break;
        }
        default:
          check(false, 'Unknown action');
      }
    }
    await mark(c, t);
  }
  const out = await c.bump(t, patch, kind, data, effort);
  await c.notify(t, kind);
  return out;
}
module.exports = { action, create, edit, editor, mark };
