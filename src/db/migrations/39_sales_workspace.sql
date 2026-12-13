-- SchoolIMS. Employee ids stay separate from CRM owners. Territory bindings take precedence.
CREATE TABLE crm_sales_reps (
  user_id uuid PRIMARY KEY, owner_id uuid UNIQUE NOT NULL REFERENCES founders(id),
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE crm_deal_profiles (
  enquiry_id uuid PRIMARY KEY REFERENCES enquiries(id) ON DELETE CASCADE,
  discovery jsonb NOT NULL DEFAULT '{}',
  expected_close date, renewal_date date,
  confidence text NOT NULL DEFAULT 'PIPELINE' CHECK (confidence IN ('PIPELINE','BEST_CASE','COMMIT')),
  priority text NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('HIGH','MEDIUM','LOW'))
);
CREATE TABLE crm_sales_targets (
  owner_id uuid REFERENCES founders(id), period text CHECK(period IN ('week','month')),
  start_date date, goals jsonb NOT NULL, updated_by uuid NOT NULL,
  PRIMARY KEY(owner_id,period,start_date)
);
CREATE TABLE crm_sales_quotes (
  version_id uuid PRIMARY KEY REFERENCES crm_proposal_versions(id),
  snapshot jsonb NOT NULL,
  approval text NOT NULL CHECK(approval IN ('STANDARD','PENDING','APPROVED','REJECTED')),
  reviewed_by uuid, reviewed_at timestamptz, review_note text, response_note text
);
CREATE TABLE crm_sales_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enquiry_id uuid NOT NULL REFERENCES enquiries(id),
  version_id uuid REFERENCES crm_proposal_versions(id),
  outcome text NOT NULL CHECK(outcome IN ('WON','LOST','DISQUALIFIED')),
  reason_code text, evidence text NOT NULL, dossier jsonb, intelligence jsonb,
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK(status IN ('SUBMITTED','CHANGES_REQUESTED','REJECTED','APPROVED','PROVISIONING','FAILED','ONBOARDED')),
  submitted_by uuid NOT NULL, submitted_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid, review_note text, reviewed_at timestamptz,
  provision_owner uuid, cluster_id text, updated_at timestamptz DEFAULT now(), failure_reason text
);
CREATE UNIQUE INDEX crm_sales_pending ON crm_sales_reviews(enquiry_id)
  WHERE status IN ('SUBMITTED','PROVISIONING','FAILED','ONBOARDED');
CREATE UNIQUE INDEX crm_sales_school_code ON crm_sales_reviews(upper(dossier->>'code'))
  WHERE outcome='WON' AND status IN ('SUBMITTED','PROVISIONING','FAILED','ONBOARDED');
CREATE INDEX crm_sales_reviews_history ON crm_sales_reviews(enquiry_id, submitted_at DESC);
CREATE INDEX crm_sales_open_by_account ON enquiries(account_id,assigned_to) WHERE outcome='OPEN';
CREATE INDEX crm_sales_unlinked_callbacks ON sales_followups(executive_id,due_at) WHERE crm_task_id IS NULL AND status IN ('OPEN','BREACHED');
CREATE UNIQUE INDEX crm_sales_followup_task ON sales_followups(crm_task_id) WHERE crm_task_id IS NOT NULL;
ALTER TABLE crm_demos ADD COLUMN booked boolean NOT NULL DEFAULT true;
ALTER TABLE crm_demos ADD COLUMN source_visit_id uuid UNIQUE REFERENCES sales_visits(id);
CREATE TABLE crm_sales_reminders (
  source_key text PRIMARY KEY, sent_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_due_reminders ON crm_tasks(due_at) WHERE status IN ('OPEN','IN_PROGRESS');

-- CRM tasks are authoritative. The old field and territory clients still read sales_followups.
CREATE FUNCTION sales_task_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE sales_followups SET status = CASE WHEN NEW.status='COMPLETED' THEN 'DONE'
    WHEN NEW.status='CANCELLED' THEN 'CANCELLED' ELSE 'OPEN' END,
    action=NEW.title, due_at=COALESCE(NEW.due_at,due_at),
    executive_id=COALESCE((SELECT user_id FROM crm_territory_reps WHERE owner_id=NEW.owner_founder_id),
      (SELECT user_id FROM crm_sales_reps WHERE owner_id=NEW.owner_founder_id),NEW.owner_founder_id,executive_id),
    updated_at=now() WHERE crm_task_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_task_update BEFORE UPDATE OF status,due_at,title,owner_founder_id ON crm_tasks
  FOR EACH ROW EXECUTE FUNCTION sales_task_projection();

CREATE FUNCTION sales_snapshot_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.snapshot IS DISTINCT FROM OLD.snapshot OR NEW.version_id IS DISTINCT FROM OLD.version_id
    OR (NEW.approval IS DISTINCT FROM OLD.approval AND
       (OLD.approval<>'PENDING' OR NEW.approval NOT IN ('APPROVED','REJECTED') OR NEW.reviewed_by IS NULL)) THEN
    RAISE EXCEPTION 'Create a new quote version to change saved terms';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_snapshot_update BEFORE UPDATE ON crm_sales_quotes
  FOR EACH ROW EXECUTE FUNCTION sales_snapshot_guard();

-- Lock the commercial terms even when a client uses the older proposal API.
CREATE FUNCTION sales_quote_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE approval_state text;
BEGIN
  SELECT approval INTO approval_state FROM crm_sales_quotes WHERE version_id=OLD.id;
  IF FOUND AND (NEW.amount IS DISTINCT FROM OLD.amount OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.validity_date IS DISTINCT FROM OLD.validity_date OR NEW.notes IS DISTINCT FROM OLD.notes
    OR (NEW.status IN ('SENT','ACCEPTED') AND approval_state NOT IN ('STANDARD','APPROVED'))) THEN
    RAISE EXCEPTION 'Quote needs an approved revision';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_quote_update BEFORE UPDATE ON crm_proposal_versions
  FOR EACH ROW EXECUTE FUNCTION sales_quote_guard();
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['crm_sales_reminders','crm_sales_reps','crm_deal_profiles','crm_sales_targets','crm_sales_quotes','crm_sales_reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',tab);
    IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN
      EXECUTE format('REVOKE ALL ON %I FROM anon',tab);
    END IF;
    IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN
      EXECUTE format('REVOKE ALL ON %I FROM authenticated',tab);
    END IF;
  END LOOP;
END $$;
