const { check, denied, missing, mayDecide } = require('./salesAccess');
const { dateOnly, today } = require('./salesQuotes');
const sales = require('./salesCrm');
const { startOnboarding, retryOnboarding } = require('./onboarding');
const { writeAudit } = require('./contactService');
const { randomBytes } = require('crypto');

async function submit(tx, access, lead, body, inspect) {
  check(['WON', 'LOST', 'DISQUALIFIED'].includes(body.outcome), 'Choose an outcome');
  const evidence = String(body.evidence || '')
    .trim()
    .slice(0, 2000);
  check(evidence.length >= 3, 'Document the decision and the customer contact');
  let quote, dossier, intelligence;
  if (body.outcome === 'WON') {
    [quote] =
      await tx`SELECT v.id,v.status,q.approval FROM crm_proposal_versions v JOIN crm_proposals p ON p.id=v.proposal_id
      LEFT JOIN crm_sales_quotes q ON q.version_id=v.id WHERE p.enquiry_id=${lead.id} ORDER BY v.created_at DESC,v.version_no DESC LIMIT 1`;
    check(
      quote?.status === 'ACCEPTED' && (!quote.approval || ['STANDARD', 'APPROVED'].includes(quote.approval)),
      'The latest quote must be accepted before requesting onboarding',
      'ACCEPTANCE_REQUIRED',
      409
    );
    ({ dossier, intelligence } = await inspect({ ...body.dossier, name: lead.organization || lead.name }));
    check(intelligence.grade !== 'BLOCKED', intelligence.blockers?.[0]?.message || 'Fix the dossier first');
    dossier.admin_dob = dateOnly(body.dossier?.admin_dob);
    dossier.admin_gender_id = Number(body.dossier?.admin_gender_id);
    check(
      dossier.admin_dob && dossier.admin_dob < today() && [1, 2, 3].includes(dossier.admin_gender_id),
      'Complete first admin details'
    );
    check(
      dossier.admin_first_name && dossier.admin_last_name && dossier.admin_email,
      'First admin name and email are required'
    );
  } else {
    const [reason] = await tx`SELECT code FROM crm_outcome_reasons WHERE outcome=${body.outcome}
      AND code=${body.reason_code || null} AND archived_at IS NULL`;
    check(reason, 'Select an active reason for this outcome');
  }
  const [review] =
    await tx`INSERT INTO crm_sales_reviews(enquiry_id,version_id,outcome,reason_code,evidence,dossier,intelligence,submitted_by)
    VALUES (${lead.id},${quote?.id || null},${body.outcome},${body.reason_code || null},${evidence},
      ${dossier ? tx.json(dossier) : null},${intelligence ? tx.json(intelligence) : null},${
      access.actor.id
    }) RETURNING id`;
  await sales.saveLead(tx, lead, {});
  await writeAudit(tx, access.actor, 'sales_review', 'SUBMITTED', review.id, { enquiry_id: lead.id });
}

async function decide(tx, access, scope, lead, body, inspect) {
  if (!access.canReview && (!access.manager || body.action !== 'review')) throw denied();
  const [review] =
    await tx`SELECT * FROM crm_sales_reviews WHERE id=${body.review_id} AND enquiry_id=${lead.id} FOR UPDATE`;
  if (!review) throw missing();
  if (body.action === 'retry') {
    check(
      lead.outcome === 'WON' &&
        (review.status === 'FAILED' ||
          (review.status === 'PROVISIONING' && Date.now() - new Date(review.updated_at).getTime() > 600000)),
      'This operation is not ready for retry',
      'RETRY_BLOCKED',
      409
    );
    await tx`UPDATE crm_sales_reviews SET status='PROVISIONING',updated_at=now(),failure_reason=NULL WHERE id=${review.id}`;
    return review.id;
  }
  if (!mayDecide(access, lead, review)) throw denied();
  check(review.status === 'SUBMITTED' && lead.outcome === 'OPEN', 'Review already handled', 'REVIEW_CLOSED', 409);
  const approve = body.decision === 'APPROVED';
  let status = body.decision;
  let cluster, owner;
  if (approve) {
    let quote;
    if (review.outcome === 'WON') {
      [quote] = await tx`SELECT v.* FROM crm_proposal_versions v JOIN crm_proposals p ON p.id=v.proposal_id
        WHERE p.enquiry_id=${lead.id} ORDER BY v.created_at DESC,v.version_no DESC LIMIT 1`;
      check(
        quote?.id === review.version_id && quote.status === 'ACCEPTED',
        'The accepted quotation changed. Return for review.'
      );
      const [linked] =
        await tx`SELECT id FROM crm_accounts WHERE id=${lead.account_id} AND external_client_id IS NOT NULL`;
      check(!linked, 'This account is already onboarded');
      const { intelligence } = await inspect(review.dossier);
      check(intelligence.grade !== 'BLOCKED', intelligence.blockers?.[0]?.message || 'Dossier needs changes');
      cluster = intelligence.cluster?.cluster_id;
      check(cluster, 'No cluster currently has capacity');
      owner = access.team.find((t) => t.owner_id === lead.assigned_to)?.id || null;
      status = 'PROVISIONING';
    }
    await sales.closeLead({ begin: (fn) => fn(tx) }, { ...scope, reviewId: review.id }, lead.id, {
      expected_version: lead.row_version,
      outcome: review.outcome,
      reason_code: review.reason_code,
      value_amount: quote?.amount,
      currency: quote?.currency,
      proposal_version_id: quote?.id,
      notes: review.evidence,
    });
  } else {
    check(
      ['CHANGES_REQUESTED', 'REJECTED'].includes(status) && body.note?.trim().length >= 4,
      'Add a reason for returning this request'
    );
    await sales.saveLead(tx, lead, {});
  }
  await tx`UPDATE crm_sales_reviews SET status=${status},reviewed_by=${access.actor.id},review_note=${
    body.note || null
  },
    reviewed_at=now(),updated_at=now(),cluster_id=${cluster || null},provision_owner=${owner || null} WHERE id=${
    review.id
  }`;
  await writeAudit(tx, access.actor, 'sales_review', status, review.id, { enquiry_id: lead.id });
  return status === 'PROVISIONING' ? review.id : null;
}

// The won closure and approval commit first. A failed downstream step remains recoverable.
async function provision(db, directory, scope, id, provisioner) {
  const [review] = await db`SELECT * FROM crm_sales_reviews WHERE id=${id} AND status='PROVISIONING'`;
  if (!review) throw missing();
  const d = review.dossier;
  const key = 'school-onboard-' + review.enquiry_id;
  const admin = {
    gender_id: d.admin_gender_id,
    dob: d.admin_dob,
    first_name: d.admin_first_name,
    last_name: d.admin_last_name,
    email: d.admin_email,
  };
  let password;
  const provider = {
    ...provisioner,
    async createFirstAdmin(cluster, school, input) {
      const secret = 'Nx!8' + randomBytes(18).toString('base64url');
      const result = await provisioner.createFirstAdmin(cluster, school, { ...input, password: secret });
      if (result?.ok) password = secret;
      return result;
    },
  };
  try {
    const [prior] =
      await db`SELECT * FROM crm_onboarding_operations WHERE enquiry_id=${review.enquiry_id} ORDER BY created_at LIMIT 1`;
    check(!prior || prior.idempotency_key === key, 'Resolve the existing provisioning operation first');
    const operation = prior
      ? await retryOnboarding(db, { ...scope, reviewId: id }, prior.id, { admin }, provider)
      : await startOnboarding(
          db,
          { ...scope, reviewId: id },
          {
            enquiry_id: review.enquiry_id,
            idempotency_key: key,
            cluster_id: review.cluster_id,
            name: d.name,
            code: d.code,
            address: [d.address, d.city, d.state, d.pincode].filter(Boolean).join(', ') || null,
            logo_url: d.logo_url,
            primary_color: d.primary_color,
            android_package: d.android_package,
            ios_bundle_id: d.ios_bundle_id,
            admin,
          },
          provider
        );
    check(operation.status === 'SUCCEEDED', operation.failure_reason || 'Provisioning incomplete');
    if (review.provision_owner)
      await directory`INSERT INTO internal_user_schools(user_id,school_id,assigned_by)
      VALUES (${review.provision_owner},${operation.target_school_id},(SELECT id FROM internal_users WHERE id=${scope.actor.id})) ON CONFLICT DO NOTHING`;
    await db`UPDATE crm_sales_reviews SET status='ONBOARDED',updated_at=now(),failure_reason=NULL WHERE id=${id}`;
    return { status: 'ONBOARDED', temporary_password: password };
  } catch (err) {
    const message = err.code && err.status ? err.message : 'Provisioning failed. Resume the saved operation.';
    await db`UPDATE crm_sales_reviews SET status='FAILED',updated_at=now(),failure_reason=${message} WHERE id=${id}`;
    return { status: 'FAILED', error: message, temporary_password: password };
  }
}
module.exports = { submit, decide, provision };
