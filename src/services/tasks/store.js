const { getEffectivePermissions } = require('../../config/rbac');
const { check, can, manages, eligible, independent, visible, compute } = require('./model');
async function context(tx, user, lock) {
  if (!lock) await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
  if (lock) await tx`SELECT pg_advisory_xact_lock(74131043)`;
  const [settings] = await tx`SELECT s.org,s.timezone,s.hours_per_day::float AS hours_per_day,
 (now() AT TIME ZONE s.timezone)::date::text AS today FROM work_settings s JOIN collaboration_organizations o ON o.id=s.org AND o.active
 JOIN collaboration_organization_members m ON m.organization_id=s.org WHERE m.user_id=${user.id} AND o.code='nexsyrus'`;
  check(settings, 'Active company membership required', 403);
  const { org, today } = settings;
  const directory = await tx`SELECT u.id,u.role,u.full_name AS name,u.employee_id AS code,
 coalesce(e.department,a.team,'') AS team,CASE WHEN e.id IS NULL THEN a.workforce WHEN e.employment_type='INTERN' THEN 'intern' ELSE 'employee' END AS workforce,
 a.employee,coalesce(a.products,'{}') AS products,coalesce(a.teams,'{}') AS teams,
 (e.id IS NULL OR (e.status='ACTIVE' AND e.joining_date<=${today} AND (e.exit_date IS NULL OR e.exit_date>=${today}))) AS active,
 (SELECT json_agg(json_build_object('permission',p.permission,'effect',p.effect) ORDER BY p.permission) FROM internal_user_permission_overrides p WHERE p.user_id=u.id) AS overrides
 FROM internal_users u JOIN collaboration_organization_members m ON m.user_id=u.id AND m.organization_id=${org}
 LEFT JOIN work_access a ON a.org=m.organization_id AND a.user_id=u.id LEFT JOIN employees e ON e.id=a.employee
 WHERE u.status='ACTIVE' AND u.role NOT IN ('CA','CA_LEAD','TERRITORY_SUPER_ADMIN') ORDER BY u.full_name,u.id`;
  for (const p of directory) {
    p.rights = getEffectivePermissions(p.role, p.overrides || []).filter((r) => r.startsWith('tasks.'));
    delete p.overrides;
  }
  const people = new Map(directory.map((p) => [p.id, p])),
    me = people.get(user.id);
  check(me?.active && can(me, 'read'), 'Task access required', 403);
  const rows = await tx`SELECT t.*,t.due_on::text AS target,t.remaining::float AS estimate,
 coalesce((SELECT array_agg(p.external_id ORDER BY p.external_id) FROM work_dependencies d JOIN work_tasks p ON p.id=d.prerequisite WHERE d.task=t.id),'{}') AS depends_on,
 coalesce((SELECT array_agg(member ORDER BY member) FROM work_people WHERE task=t.id AND collaborator),'{}') AS collaborators,
 coalesce((SELECT array_agg(member ORDER BY member) FROM work_people WHERE task=t.id AND contributed),'{}') AS contributors,
 coalesce((SELECT sum(effort) FROM work_history WHERE org=t.org AND task=t.id),0)::float AS actual,
 (SELECT json_build_object('output',details->>'output','changed',details->'changed','evidence_count',jsonb_array_length(details->'evidence'),'has_result',coalesce(details->>'result','')<>'') FROM work_history WHERE org=t.org AND task=t.id AND kind='submit' ORDER BY seq DESC LIMIT 1) AS latest_submission,
 (SELECT details->>'next' FROM work_history WHERE org=t.org AND task=t.id AND kind='progress' ORDER BY seq DESC LIMIT 1) AS next_step,
 (SELECT details->>'comment' FROM work_history WHERE org=t.org AND task=t.id AND kind='return' ORDER BY seq DESC LIMIT 1) AS feedback
 FROM work_tasks t WHERE t.org=${org} ORDER BY t.external_id`;
  const tasks = rows.map(({ plan, estimate, target, ...r }) => ({
    ...r,
    ...plan,
    plan,
    due_on: target,
    remaining: estimate,
  }));
  const byKey = compute(tasks, today),
    byId = new Map(tasks.map((t) => [t.id, t]));
  function find(id) {
    const t = byId.get(id);
    check(visible(me, t), 'Task not found', 404);
    return t;
  }
  function person(id) {
    return people.get(id)?.name || (id ? 'Unavailable member' : null);
  }
  function present(t, detail = false) {
    const { original, plan, contributors, children, org: omit, feedback, next_step, blocker, ...row } = t;
    const mask = (ids) => ids.map((k) => (visible(me, byKey.get(t.backlog + ':' + k)) ? k : 'Restricted'));
    const manager = manages(me, t);
    const review =
      eligible(me, t, 'review') &&
      independent(me.id, t) &&
      (t.reviewer_id === me.id || (manager && can(me, 'review.override')));
    return {
      ...row,
      parent_code: byId.get(t.parent_id)?.external_id,
      feedback,
      next_step,
      blocker,
      owner: person(t.owner_id),
      reviewer: person(t.reviewer_id),
      depends_on: mask(t.depends_on),
      waiting_on: mask(t.waiting_on),
      manage: manager,
      review,
      contribute: eligible(me, t, 'contribute') && (t.owner_id === me.id || t.collaborators.includes(me.id)),
      collaborator_names: t.collaborators.map(person),
      child_count: children.length,
      ...(detail
        ? {
            children: children.filter((c) => visible(me, c)).map((c) => present(c)),
            approver_name: person(t.approver),
          }
        : {}),
    };
  }
  async function history(t, kind, details = {}, effort = 0) {
    await tx`INSERT INTO work_history(org,actor,task,kind,details,effort) VALUES(${org},${me.id},${
      t?.id || null
    },${kind},${tx.json(details)},${effort})`;
  }
  async function bump(t, patch, kind, details = {}, effort = 0) {
    const [row] = await tx`UPDATE work_tasks SET ${tx({
      ...patch,
      version: t.version + 1,
    })},updated_at=now() WHERE id=${t.id} AND org=${org} AND version=${t.version} RETURNING version`;
    check(row, 'Task changed. Refresh and retry.', 409);
    await history(t, kind, details, effort);
    Object.assign(t, patch, row);
    return { id: t.id, version: t.version };
  }
  async function invalidate(root, reason) {
    const seen = new Set([root.id]),
      queue = [root];
    while (queue.length) {
      const t = queue.shift();
      for (const child of tasks) {
        if (
          seen.has(child.id) ||
          child.backlog !== t.backlog ||
          !(child.depends_on.includes(t.external_id) || t.parent_id === child.id)
        )
          continue;
        seen.add(child.id);
        queue.push(child);
        if (!child.revalidate && ['done', 'in_review', 'in_progress', 'blocked'].includes(child.stage)) {
          await bump(child, { revalidate: true }, 'revalidate', { reason });
          await notify(child, 'revalidate');
        }
      }
    }
  }
  // Materialize only the in-app inbox. No transport queue or provider is invoked.
  async function notify(
    t,
    kind,
    recipients = [t.owner_id, t.reviewer_id, ...t.collaborators],
    source = t.version
  ) {
    const ids = [...new Set(recipients)].filter(
      (id) => id && (id !== me.id || kind === 'due') && people.has(id) && visible(people.get(id), t)
    );
    if (!ids.length) return;
    const title =
      {
        assigned: 'Task assignment updated',
        submit: 'Output ready for review',
        return: 'Changes requested',
        accept: 'Work accepted',
        block: 'Blocker reported',
        due: 'Task deadline approaching',
        revalidate: 'Work needs revalidation',
      }[kind] || 'Task updated';
    const [event] =
      await tx`INSERT INTO superadmin_notification_events(source_key,channel,kind,title,body,action_path,required_permission,audience,processed_at)
 VALUES(${['task', t.id, kind, source].join(':')},'assignments',${
        'task.' + kind
      },${title},'Open Tasks & Progress for details.',${'/tasks/' + t.id},'tasks.read',${tx.json({
        mode: 'direct',
        user_ids: ids,
      })},now()) ON CONFLICT DO NOTHING RETURNING id`;
    if (event)
      await tx`INSERT INTO superadmin_notification_inbox(event_id,user_id,created_at)
 SELECT ${
   event.id
 },u.id,now() FROM internal_users u LEFT JOIN superadmin_notification_preferences p ON p.user_id=u.id AND p.channel='assignments'
 WHERE u.id IN ${tx(ids)} AND coalesce(p.inbox_enabled,true) ON CONFLICT DO NOTHING`;
  }
  return {
    tx,
    settings,
    org,
    today,
    me,
    people,
    directory,
    tasks,
    byKey,
    byId,
    find,
    present,
    person,
    history,
    bump,
    invalidate,
    notify,
  };
}
function graphFor(c, backlog) {
  return new Map(c.tasks.filter((t) => t.backlog === backlog).map((t) => [t.external_id, t.depends_on]));
}
async function edges(c, t, ids) {
  const { tx, org } = c;
  await tx`DELETE FROM work_dependencies WHERE task=${t.id}`;
  for (const k of ids) {
    const [edge] = await tx`INSERT INTO work_dependencies(org,backlog,task,prerequisite)
 SELECT org,backlog,${t.id},id FROM work_tasks WHERE org=${org} AND backlog=${t.backlog} AND external_id=${k} RETURNING task`;
    check(edge, 'Unknown prerequisite ' + k);
  }
}
async function detail(c, t) {
  const { tx, org } = c;
  const history =
    await tx`SELECT h.kind,h.details,h.created_at,h.effort::float AS effort,u.full_name AS actor FROM work_history h JOIN internal_users u ON u.id=h.actor WHERE h.org=${org} AND h.task=${t.id} ORDER BY h.seq DESC`;
  const checklist = await tx`SELECT id,label,checked FROM work_checklist WHERE task=${t.id} ORDER BY label`;
  const evidence =
    await tx`SELECT id,filename,mime,link,created_at FROM work_evidence WHERE task=${t.id} ORDER BY created_at DESC`;
  return { ...c.present(t, true), me: c.me.id, history, checklist, evidence };
}
module.exports = { context, graphFor, edges, detail };
