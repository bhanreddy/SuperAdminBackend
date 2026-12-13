// @ts-check
const { check, manager, date, day, instant, str, json, money, email, hash } = require('./common');
async function task(q, u, d, title, due, type = 'FOLLOW_UP', metadata = {}) {
  const [t] = await q(
    'INSERT INTO crm_tasks(title,owner_founder_id,enquiry_id,account_id,due_at,task_type,created_by,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    str(title, 'Next step', 180),
    d.assigned_to,
    d.id,
    d.account_id,
    instant(due),
    type,
    u.id,
    json(metadata)
  );
  return t.id;
}
async function cash(q, u, d, kind, b) {
  manager(u);
  const amount = money(b.amount),
    ref = str(b.ref, 'Document or receipt ID'),
    evidence = str(b.evidence, 'Verified evidence reference');
  const parent =
    kind === 'payment'
      ? d.ledger.find((l) => l.kind === 'invoice' && l.id === b.parent)
      : d.ledger.find((l) => l.kind === 'contract');
  if (kind !== 'contract') check(parent, 'Select a valid parent contract or invoice');
  if (['payment', 'invoice'].includes(kind)) {
    const paid = d.ledger
      .filter((l) => l.kind === kind && l.parent === parent.id)
      .reduce((n, x) => n + Math.round(+x.amount * 100), 0);
    const left = Math.round(+parent.amount * 100) - paid - Math.round(amount * 100);
    check(left >= 0, 'Amount exceeds the outstanding balance');
    if (kind === 'payment' && !left)
      await q(
        "UPDATE crm_tasks SET status='COMPLETED',completed_at=now() WHERE enquiry_id=$1 AND metadata->>'ledger'=$2 AND task_type='COLLECTION'",
        d.id,
        parent.id
      );
  }
  const due = kind === 'payment' ? null : date(b.dueDate);
  const annual =
    kind === 'contract' && b.recurring !== '' && b.recurring != null ? money(b.recurring, true) : null;
  check(annual == null || annual <= amount, 'Recurring value exceeds contract');
  const [row] = await q(
    'INSERT INTO rev_ledger(deal,kind,ref,amount,currency,evidence,recurring,due,parent,actor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
    d.id,
    kind,
    ref,
    amount,
    d.currency,
    evidence,
    annual,
    due,
    parent?.id || null,
    u.id
  );
  if (due) {
    if (kind === 'renewal')
      await q(
        "UPDATE crm_tasks SET status='COMPLETED',completed_at=now() WHERE enquiry_id=$1 AND metadata->>'renewal'='yes' AND status='OPEN'",
        d.id
      );
    const when = new Date(due + 'T10:00:00+05:30');
    if (kind !== 'invoice') when.setUTCDate(when.getUTCDate() - 30);
    await task(
      q,
      u,
      d,
      (kind === 'invoice' ? 'Check collection · ' : 'Review renewal · ') + ref,
      when.toISOString(),
      kind === 'invoice' ? 'COLLECTION' : 'OTHER',
      { ledger: row.id, renewal: kind === 'invoice' ? 'no' : 'yes' }
    );
  }
  return kind + ' recorded · ' + ref;
}
async function contacts(q, u, d, b) {
  const c = d.contacts.find((c) => c.id === b.contact);
  if (b.op === 'contact') {
    const address = email(b.email),
      role = str(b.role, 'Adult role');
    check(b.adult === true && !/student|pupil|minor|child/i.test(role), 'Verify an adult business contact');
    check(!d.contacts.some((c) => c.email === address), 'Contact already exists');
    const source = str(b.source, 'Public source URL');
    check(/^https?:\/\/[^\s]+$/.test(source) && date(b.verified) <= day(), 'Verify source and date');
    const [r] = await q(
      'INSERT INTO crm_contacts(account_id,full_name,email,role_title,metadata,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      d.account_id,
      str(b.name),
      address,
      role,
      json({ source, verified: b.verified, permission: 'unknown' }),
      u.id
    );
    await q(
      "INSERT INTO crm_contact_methods(contact_id,method_type,display_value,normalized_value,source_type) VALUES($1,'EMAIL',$2,$2,'revenue')",
      r.id,
      address
    );
    return 'Adult contact added · ' + r.id;
  }
  check(c, 'Unknown contact');
  const reason = str(b.evidence, 'Evidence');
  if (b.op === 'consent') {
    manager(u);
    check(!c.suppressed && b.channel === 'email', 'Suppressed or unsupported channel');
    await q(
      'UPDATE crm_contacts SET metadata=metadata||$2::jsonb,preference_at=now(),preference_source=$3 WHERE id=$1',
      c.id,
      json({ permission: 'email', audience: str(b.audience) }),
      reason
    );
  } else {
    const remove = b.op === 'erase',
      correct = b.op === 'correct';
    if (remove || correct) manager(u);
    const address = remove ? 'redacted-' + c.id + '@example.invalid' : correct ? email(b.email) : c.email;
    if (remove || correct) {
      await q(
        'UPDATE enquiries SET email=$2 WHERE account_id=$1 AND email=$3',
        d.account_id,
        address,
        c.email
      );
      await q('UPDATE crm_accounts SET email=$2 WHERE id=$1 AND email=$3', d.account_id, address, c.email);
      await q(
        'UPDATE crm_school_profiles SET organization_email_normalized=$2 WHERE account_id=$1 AND organization_email_normalized=$3',
        d.account_id,
        address,
        c.email
      );
      await q('DELETE FROM crm_contact_methods WHERE contact_id=$1', c.id);
      if (correct)
        await q(
          "INSERT INTO crm_contact_methods(contact_id,method_type,display_value,normalized_value,source_type) VALUES($1,'EMAIL',$2,$2,'revenue')",
          c.id,
          address
        );
    }
    if (remove)
      await q(
        "UPDATE crm_contacts SET email=null,full_name=null,name_status='UNKNOWN',archived_at=now(),metadata='{}',role_title=null,preference_source=null WHERE id=$1",
        c.id
      );
    else if (correct)
      await q(
        'UPDATE crm_contacts SET email=$2,full_name=$3,role_title=$4,metadata=metadata||$5::jsonb WHERE id=$1',
        c.id,
        address,
        str(b.name),
        str(b.role),
        json({ permission: 'unknown', verified: day(), source: reason })
      );
    if (!correct)
      await q(
        'UPDATE crm_contacts SET do_not_contact=true,preference_at=now(),preference_source=$2 WHERE id=$1 OR lower(email)=lower($3)',
        c.id,
        remove ? 'erasure' : reason,
        c.email
      );
    await q(
      `UPDATE rev_jobs SET state='cancelled',error='Recipient changed or opted out',updated=now() WHERE state IN ('queued','proposed','authorized') AND (payload->>'contact'=$1 OR payload->>'recipientHash'=$2)`,
      c.id,
      hash(c.email || '')
    );
  }
  return b.op + ' · contact ' + c.id;
}
module.exports = { task, cash, contacts };
