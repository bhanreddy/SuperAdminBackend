-- Only the SuperAdmin control plane. Membership is always checked at request time.
CREATE TABLE work_settings (
 org uuid PRIMARY KEY REFERENCES collaboration_organizations(id),
 timezone text NOT NULL DEFAULT 'Asia/Kolkata', hours_per_day numeric NOT NULL DEFAULT 6 CHECK(hours_per_day>0 AND hours_per_day<=24)
);
INSERT INTO work_settings(org) SELECT id FROM collaboration_organizations WHERE code='nexsyrus';
CREATE TABLE work_access (
 org uuid REFERENCES work_settings(org), user_id uuid REFERENCES internal_users(id),
 workforce text CHECK(workforce IN ('employee','intern')), employee uuid REFERENCES employees(id),
 team text NOT NULL DEFAULT '', products text[] NOT NULL DEFAULT '{}', teams text[] NOT NULL DEFAULT '{}',
 PRIMARY KEY(org,user_id), UNIQUE(org,employee)
);
CREATE TABLE work_capacity (
 org uuid REFERENCES work_settings(org), user_id uuid REFERENCES internal_users(id),
 start_on date NOT NULL,end_on date NOT NULL,hours numeric NOT NULL CHECK(hours>=0),
 PRIMARY KEY(org,user_id,start_on,end_on),CHECK(end_on>=start_on)
);
CREATE TABLE work_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org uuid REFERENCES work_settings(org) NOT NULL,
 backlog text NOT NULL, actor uuid REFERENCES internal_users(id) NOT NULL, changes jsonb NOT NULL,
 imported_at timestamptz NOT NULL DEFAULT now(), rolled_back timestamptz
);
CREATE TABLE work_tasks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org uuid NOT NULL REFERENCES work_settings(org),
 backlog text NOT NULL, external_id text NOT NULL, plan jsonb NOT NULL, original jsonb,
 parent_id uuid, volumes text[] NOT NULL DEFAULT '{}',
 owner_id uuid REFERENCES internal_users(id), reviewer_id uuid REFERENCES internal_users(id),
 due_on date, stage text NOT NULL CHECK(stage IN ('queued','in_progress','blocked','in_review','changes_requested','done','parked')),
 archived boolean NOT NULL DEFAULT false, revalidate boolean NOT NULL DEFAULT false,
 reopened boolean NOT NULL DEFAULT false, blocker jsonb, remaining numeric CHECK(remaining>=0),
 approver uuid REFERENCES internal_users(id), completed_at timestamptz, submitted_at timestamptz,
 version integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(org,backlog,external_id), UNIQUE(org,backlog,id),
 FOREIGN KEY(org,backlog,parent_id) REFERENCES work_tasks(org,backlog,id),
 CHECK(owner_id IS DISTINCT FROM reviewer_id OR owner_id IS NULL),
 CHECK((stage='done')=(completed_at IS NOT NULL AND approver IS NOT NULL))
);
CREATE INDEX work_queue ON work_tasks(org,stage,due_on) WHERE NOT archived;
CREATE INDEX work_owner ON work_tasks(org,owner_id);
CREATE INDEX work_review ON work_tasks(org,reviewer_id);
CREATE INDEX work_parent ON work_tasks(parent_id);
CREATE TABLE work_dependencies (
 org uuid NOT NULL, backlog text NOT NULL, task uuid NOT NULL, prerequisite uuid NOT NULL,
 PRIMARY KEY(task,prerequisite), CHECK(task<>prerequisite),
 FOREIGN KEY(org,backlog,task) REFERENCES work_tasks(org,backlog,id) ON DELETE CASCADE,
 FOREIGN KEY(org,backlog,prerequisite) REFERENCES work_tasks(org,backlog,id)
);
CREATE INDEX work_reverse ON work_dependencies(prerequisite);
CREATE TABLE work_people (
 task uuid REFERENCES work_tasks(id) ON DELETE CASCADE, member uuid REFERENCES internal_users(id),
 collaborator boolean NOT NULL DEFAULT false, contributed boolean NOT NULL DEFAULT false,
 PRIMARY KEY(task,member)
);
CREATE TABLE work_checklist (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),task uuid NOT NULL REFERENCES work_tasks(id), label text NOT NULL, checked boolean NOT NULL DEFAULT false
);
CREATE TABLE work_evidence (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task uuid NOT NULL REFERENCES work_tasks(id),
 actor uuid NOT NULL REFERENCES internal_users(id), filename text, mime text, storage_path text UNIQUE,
 link text, created_at timestamptz NOT NULL DEFAULT now(), CHECK((link IS NULL)<>(storage_path IS NULL))
);
-- Work logs, comments and immutable review/submission snapshots share one ordered timeline.
-- The task identifier deliberately survives reversal of an untouched import.
CREATE TABLE work_history (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,org uuid NOT NULL REFERENCES work_settings(org),
 task uuid, actor uuid NOT NULL REFERENCES internal_users(id), kind text NOT NULL,
 details jsonb NOT NULL, effort numeric NOT NULL DEFAULT 0 CHECK(effort>=0),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX work_history_task ON work_history(org,task,seq);
CREATE INDEX work_evidence_task ON work_evidence(task);
CREATE INDEX work_checklist_task ON work_checklist(task);
CREATE FUNCTION work_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Work history is append-only'; END $$;
CREATE TRIGGER work_history_guard BEFORE UPDATE OR DELETE OR TRUNCATE ON work_history FOR EACH STATEMENT EXECUTE FUNCTION work_immutable();
CREATE TABLE work_receipts (
 org uuid REFERENCES work_settings(org),actor uuid REFERENCES internal_users(id),
 token text NOT NULL, result jsonb NOT NULL,PRIMARY KEY(org,actor,token)
);
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['work_settings','work_access','work_capacity','work_imports','work_tasks','work_dependencies','work_people','work_checklist','work_evidence','work_history','work_receipts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
 EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',tab);
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN EXECUTE format('REVOKE ALL ON %I FROM anon',tab); END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE format('REVOKE ALL ON %I FROM authenticated',tab); END IF;
 END LOOP;
END $$;
