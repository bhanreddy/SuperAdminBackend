function createCrmNotificationBridge(schoolSql, crmSql) {
  return async function copy() {
    // Bounded batch. Multiple instances may race, but the target source key is
    // unique and the source is acknowledged only after the target commits.
    const events =
      await crmSql`SELECT * FROM crm_notification_outbox WHERE copied_at IS NULL ORDER BY created_at,id LIMIT 100`;
    for (const event of events) {
      const recipients =
        await schoolSql`SELECT DISTINCT u.id FROM internal_users u
        WHERE u.id=ANY(${schoolSql.array(event.user_ids)}::uuid[]) OR u.auth_user_id=ANY(${schoolSql.array(event.user_ids)}::uuid[])
        OR EXISTS(SELECT 1 FROM founders f WHERE f.id=ANY(${schoolSql.array(event.founder_ids)}::uuid[]) AND (f.user_id=u.id OR f.user_id=u.auth_user_id))`;
      // All payloads are generic signals. CRM authorization and owner scope are
      // checked by its existing API when opening the record, never widened here.
      await schoolSql`INSERT INTO superadmin_notification_events(source_key,channel,kind,title,priority,audience,created_at)
        VALUES(${`crm:${event.id}`},${event.channel},${event.kind},${event.title},${event.priority},
          ${schoolSql.json({ mode: "direct", user_ids: recipients.map((r) => r.id), include_founders: true })},${event.created_at})
        ON CONFLICT(source_key) DO NOTHING`;
      await crmSql`UPDATE crm_notification_outbox SET copied_at=now() WHERE id=${event.id}`;
    }
    return events.length;
  };
}

// Evaluate the stop at delivery time so removal or reassignment takes effect
// before any notification is addressed to a rep.
function createVisitReminderBridge(schoolSql, crmSql) {
  return async function copyReminders() {
    return crmSql.begin(async (tx) => {
      const due = await tx`
        SELECT v.id,v.executive_id,v.school_account_id,d.date::text AS visit_date,a.name AS school_name,
          EXISTS(SELECT 1 FROM crm_territory_schools t WHERE t.account_id=a.id) AS territory
        FROM sales_visits v JOIN sales_field_days d ON d.id=v.field_day_id
        JOIN crm_accounts a ON a.id=v.school_account_id
        WHERE v.status='PLANNED' AND v.revisit_reminded_at IS NULL AND v.revisit_reminder_at<=now()
          AND d.status<>'COMPLETED' AND d.date=(now() AT TIME ZONE 'Asia/Kolkata')::date
          AND a.archived_at IS NULL
        ORDER BY v.revisit_reminder_at,v.id LIMIT 25 FOR UPDATE OF v SKIP LOCKED`;
      for (const visit of due) {
        const [recipient] = await schoolSql`SELECT u.id FROM internal_users u WHERE u.status='ACTIVE'
          AND (u.id=${visit.executive_id} OR u.auth_user_id=${visit.executive_id}
            OR EXISTS(SELECT 1 FROM founders f WHERE f.id=${visit.executive_id} AND f.user_id IN (u.id,u.auth_user_id)))
          ORDER BY (u.id=${visit.executive_id}) DESC,u.id LIMIT 1`;
        if (!recipient) continue;
        const actionPath = visit.territory
          ? `/territory/school/${visit.school_account_id}?panel=visit`
          : `/field/visit/${visit.id}`;
        await schoolSql`INSERT INTO superadmin_notification_events
          (source_key,channel,kind,title,body,audience,action_path,expires_at)
          VALUES (${`school-visit-reminder:${visit.id}`},'sales','school_visit.reminder','School visit today',
            ${visit.school_name.slice(0, 200)},${schoolSql.json({ mode: 'direct', user_ids: [recipient.id] })},
            ${actionPath},${`${visit.visit_date}T23:59:59+05:30`})
          ON CONFLICT(source_key) DO NOTHING`;
        await tx`UPDATE sales_visits SET revisit_reminded_at=now() WHERE id=${visit.id}`;
      }
      return due.length;
    });
  };
}
// A receipt lives outside crm_tasks so sending an alert cannot invalidate a rep's form.
function createSalesReminderBridge(schoolSql, crmSql) {
  return async function copySalesReminders() {
    const due = await crmSql`WITH signals AS (
      SELECT t.enquiry_id, t.owner_founder_id AS owner, 'task:'||t.id AS source, t.due_at AS due,
        'Sales follow-up due' AS title FROM crm_tasks t
        WHERE t.status IN ('OPEN','IN_PROGRESS') AND t.due_at<=now()
      UNION ALL SELECT d.enquiry_id,d.host_founder_id,'demo:'||d.id,d.starts_at,'School demo starts soon'
        FROM crm_demos d WHERE d.status='SCHEDULED' AND d.starts_at BETWEEN now() AND now()+interval '30 min'
      UNION ALL SELECT e.id,e.assigned_to,'revival:'||x.id,x.expires_at,'Review a parked opportunity'
        FROM enquiries e JOIN LATERAL (SELECT id,expires_at FROM crm_next_action_exceptions
          WHERE enquiry_id=e.id ORDER BY created_at DESC LIMIT 1) x ON true
        WHERE e.next_action_task_id IS NULL AND x.expires_at<=now()
      UNION ALL SELECT e.id,e.assigned_to,'renewal:'||e.id,p.renewal_date::timestamp AT TIME ZONE 'Asia/Kolkata','School renewal due within 30 days'
        FROM enquiries e JOIN crm_deal_profiles p ON e.id=p.enquiry_id
        WHERE p.renewal_date BETWEEN (now() AT TIME ZONE 'Asia/Kolkata')::date AND (now() AT TIME ZONE 'Asia/Kolkata')::date+30
    ), recipients AS (
      SELECT 'sales:'||s.source||':'||s.owner||':'||extract(epoch FROM s.due) AS key, s.due,s.title,e.id,
        COALESCE(tr.user_id,sr.user_id,f.auth_user_id,f.id) AS recipient
      FROM signals s JOIN enquiries e ON e.id=s.enquiry_id JOIN founders f ON f.id=s.owner AND f.is_active
      LEFT JOIN crm_territory_reps tr ON tr.owner_id=f.id LEFT JOIN crm_sales_reps sr ON sr.owner_id=f.id AND sr.active
      WHERE e.assigned_to=s.owner AND crm_school_sales_class(e)='SCHOOL'
        AND e.outcome=CASE WHEN s.source LIKE 'renewal:%' THEN 'WON' ELSE 'OPEN' END
        AND (tr.user_id IS NULL OR EXISTS (SELECT 1 FROM crm_accounts a JOIN crm_territory_schools ts ON ts.account_id=a.id
          WHERE a.id=e.account_id AND a.archived_at IS NULL AND a.owner_founder_id=e.assigned_to))
    ) SELECT * FROM recipients r WHERE NOT EXISTS(SELECT 1 FROM crm_sales_reminders WHERE source_key=r.key)
      ORDER BY due,key LIMIT 50`;
    for (const signal of due) {
      const [user] = await schoolSql`SELECT id FROM internal_users WHERE status='ACTIVE'
        AND role IN ('FOUNDER','SUPER_ADMIN','SALES_EXECUTIVE','SALES_MANAGER','TERRITORY_SUPER_ADMIN')
        AND (id=${signal.recipient} OR auth_user_id=${signal.recipient}) ORDER BY (id=${signal.recipient}) DESC LIMIT 1`;
      if (user) {
        await schoolSql`INSERT INTO superadmin_notification_events(source_key,channel,kind,title,audience,action_path)
          VALUES(${signal.key},'sales','sales_task.reminder',${signal.title},
            ${schoolSql.json({mode:'direct',user_ids:[user.id]})},${'/sales/deal/'+signal.id})
          ON CONFLICT(source_key) DO NOTHING`;
      }
      await crmSql`INSERT INTO crm_sales_reminders(source_key) VALUES(${signal.key}) ON CONFLICT DO NOTHING`;
    }
    return due.length;
  };
}
module.exports = { createCrmNotificationBridge, createVisitReminderBridge, createSalesReminderBridge };
