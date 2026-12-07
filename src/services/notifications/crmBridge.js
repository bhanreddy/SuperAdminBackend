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
module.exports = { createCrmNotificationBridge, createVisitReminderBridge };
