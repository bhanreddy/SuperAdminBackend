-- One NexSyrus CRM database per environment. Enquiries and accounts stay canonical.
CREATE TABLE rev_workspace (
  id text PRIMARY KEY CHECK(id='NexSyrus/SchoolIMS'),
  mode text NOT NULL CHECK(mode IN ('demo','local','crm')),
  stopped boolean NOT NULL DEFAULT true,
  labels jsonb NOT NULL DEFAULT '["New","Contacted","Qualified","Demo booked","Demo completed","Proposal sent","Negotiation","Won","Lost"]'
);
CREATE TABLE rev_users (
  id uuid PRIMARY KEY REFERENCES founders(id),
  handle text UNIQUE NOT NULL, role text NOT NULL CHECK(role IN ('admin','manager','sales','viewer','agent')),
  manager uuid REFERENCES rev_users(id), token_hash text UNIQUE NOT NULL, enabled boolean DEFAULT true
);
CREATE TABLE rev_groups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ref text UNIQUE NOT NULL, name text NOT NULL);
CREATE TABLE rev_campuses (
  account uuid PRIMARY KEY REFERENCES crm_accounts(id), buyer uuid NOT NULL REFERENCES rev_groups(id),
  source_id text NOT NULL UNIQUE, branch text NOT NULL, source text NOT NULL, fingerprint text NOT NULL
);
CREATE TABLE rev_scope (
  deal uuid REFERENCES enquiries(id), account uuid REFERENCES rev_campuses(account), PRIMARY KEY(deal,account)
);
CREATE TABLE rev_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE NOT NULL, owner uuid REFERENCES rev_users(id),
  plan jsonb NOT NULL, updated timestamptz DEFAULT now(), revision int NOT NULL DEFAULT 1
);
CREATE TABLE rev_touches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), deal uuid NOT NULL REFERENCES enquiries(id),
  campaign uuid REFERENCES rev_campaigns(id), source text NOT NULL, tracking jsonb NOT NULL, initial boolean NOT NULL, at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX rev_initial ON rev_touches(deal) WHERE initial;
CREATE TABLE rev_costs (
  event text PRIMARY KEY, campaign uuid REFERENCES rev_campaigns(id), kind text NOT NULL,
  day date NOT NULL, account text NOT NULL, currency text NOT NULL, zone text NOT NULL,
  amount numeric(16,6) NOT NULL CHECK(amount>=0), detail jsonb NOT NULL, synced timestamptz DEFAULT now()
);
CREATE TABLE rev_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), topic text NOT NULL, value text NOT NULL,
  source text NOT NULL, version text NOT NULL, verified date, approved boolean NOT NULL DEFAULT false,
  actor uuid REFERENCES rev_users(id), at timestamptz DEFAULT now()
);
CREATE TABLE rev_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), deal uuid REFERENCES enquiries(id), campaign uuid REFERENCES rev_campaigns(id),
  kind text NOT NULL, lang text NOT NULL, body text NOT NULL, evidence jsonb NOT NULL, author uuid REFERENCES rev_users(id),
  prior uuid REFERENCES rev_drafts(id), due date, status text NOT NULL DEFAULT 'review',
  reviewer uuid REFERENCES rev_users(id), feedback text, at timestamptz DEFAULT now()
);
CREATE TABLE rev_offers (
  version uuid PRIMARY KEY REFERENCES crm_proposal_versions(id), draft uuid UNIQUE REFERENCES rev_drafts(id),
  digest text NOT NULL, delivery text, acceptance text
);
CREATE TABLE rev_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), deal uuid NOT NULL REFERENCES enquiries(id),
  kind text NOT NULL CHECK(kind IN ('contract','invoice','payment','renewal')),
  ref text NOT NULL, amount numeric(14,2) NOT NULL CHECK(amount>0), currency text NOT NULL,
  evidence text NOT NULL, recurring numeric(14,2), due date, parent uuid REFERENCES rev_ledger(id),
  actor uuid REFERENCES rev_users(id), at timestamptz DEFAULT now(), UNIQUE(kind,ref)
);
CREATE UNIQUE INDEX rev_contract ON rev_ledger(deal) WHERE kind='contract';
CREATE TABLE rev_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source text NOT NULL, digest text NOT NULL, actor uuid REFERENCES rev_users(id),
  result jsonb NOT NULL, at timestamptz DEFAULT now()
);
CREATE TABLE rev_schedules (
  name text PRIMARY KEY, ist text NOT NULL, monday boolean DEFAULT false, enabled boolean DEFAULT false,
  actor uuid REFERENCES rev_users(id)
);
INSERT INTO rev_schedules(name,ist,monday) VALUES ('Founder brief','09:00',false),('Activity summary','18:00',false),('Weekly review','09:30',true),('Google Ads read','08:30',false);
CREATE TABLE rev_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor uuid REFERENCES rev_users(id), terms jsonb NOT NULL,
  expires timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false, reserved numeric(14,2) DEFAULT 0, issuer uuid REFERENCES rev_users(id)
);
CREATE TABLE rev_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event text UNIQUE NOT NULL, kind text NOT NULL, actor uuid NOT NULL REFERENCES rev_users(id),
  payload jsonb NOT NULL, digest text NOT NULL, state text NOT NULL CHECK(state IN ('proposed','authorized','queued','executing','succeeded','failed','cancelled','outcome-unknown')),
  policy uuid REFERENCES rev_policies(id), approval jsonb, expires timestamptz,
  attempts int DEFAULT 0, available timestamptz DEFAULT now(), updated timestamptz DEFAULT now(),
  receipt jsonb, error text, created timestamptz DEFAULT now()
);
CREATE INDEX rev_ready ON rev_jobs(state,available);
CREATE TABLE rev_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor uuid REFERENCES rev_users(id), op text NOT NULL, target text, data jsonb NOT NULL,
  at timestamptz DEFAULT now()
);
CREATE TABLE rev_receipts (event text PRIMARY KEY, digest text NOT NULL, result jsonb NOT NULL);
CREATE TRIGGER rev_audit BEFORE UPDATE OR DELETE ON rev_events FOR EACH ROW EXECUTE FUNCTION crm_forbid_audit_mutation();
CREATE TRIGGER rev_cash BEFORE UPDATE OR DELETE ON rev_ledger FOR EACH ROW EXECUTE FUNCTION crm_forbid_audit_mutation();
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['rev_workspace','rev_users','rev_groups','rev_campuses','rev_scope','rev_campaigns','rev_touches','rev_costs','rev_facts','rev_drafts','rev_offers','rev_ledger','rev_imports','rev_schedules','rev_policies','rev_jobs','rev_events','rev_receipts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC,anon,authenticated',tab);
  END LOOP;
END $$;
