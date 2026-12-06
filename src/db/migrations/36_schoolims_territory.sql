CREATE TABLE crm_territory_reps (
  user_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL UNIQUE REFERENCES founders(id),
  source_label text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crm_territory_schools (
  source_id text PRIMARY KEY,
  account_id uuid UNIQUE REFERENCES crm_accounts(id),
  original_rep_id uuid REFERENCES crm_territory_reps(user_id),
  school_name text NOT NULL,
  district text NOT NULL,
  mandal text NOT NULL,
  locality text,
  cluster text,
  priority text CHECK (priority IN ('A','B','C')),
  score numeric,
  maps_url text,
  mobile text,
  data jsonb NOT NULL,
  pin_state text NOT NULL DEFAULT 'UNVERIFIED' CHECK (pin_state IN ('UNVERIFIED','CANDIDATE','VERIFIED')),
  lat double precision CHECK (lat BETWEEN -90 AND 90),
  lng double precision CHECK (lng BETWEEN -180 AND 180),
  pin_source text,
  pin_accuracy_m numeric,
  pin_captured_at timestamptz,
  pin_reviewed_by uuid,
  pin_reviewed_at timestamptz,
  CHECK ((lat IS NULL) = (lng IS NULL)),
  CHECK (pin_state = 'UNVERIFIED' OR lat IS NOT NULL)
);
CREATE INDEX crm_territory_school_filter ON crm_territory_schools(district, mandal, cluster, priority);

CREATE TABLE crm_territory_coverage (
  source_key text PRIMARY KEY,
  district text NOT NULL,
  mandal text NOT NULL,
  settlement text,
  level text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX crm_territory_coverage_district ON crm_territory_coverage(district, mandal);

CREATE TABLE crm_territory_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  result jsonb
);

CREATE TABLE crm_territory_schedule (
  source_label text NOT NULL REFERENCES crm_territory_reps(source_label),
  week smallint NOT NULL CHECK (week BETWEEN 1 AND 4),
  weekday smallint NOT NULL CHECK (weekday IN (0,1,3,4)),
  hub text NOT NULL,
  targets text[] NOT NULL,
  notes text,
  PRIMARY KEY (source_label, week, weekday)
);

CREATE TABLE crm_territory_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES crm_accounts(id),
  actor_id uuid NOT NULL,
  kind text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  client_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_id, client_key)
);
CREATE INDEX crm_territory_event_history ON crm_territory_events(account_id, id DESC);

ALTER TABLE sales_visits ADD COLUMN territory_confirmed_at timestamptz;
ALTER TABLE sales_visits ADD COLUMN territory_draft_source text;
ALTER TABLE sales_visits ADD COLUMN territory_checkin_key text;
CREATE UNIQUE INDEX sales_visits_territory_checkin_key ON sales_visits(executive_id, territory_checkin_key) WHERE territory_checkin_key IS NOT NULL;

CREATE TABLE crm_territory_base (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  source text NOT NULL,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crm_territory_months (
  month date PRIMARY KEY CHECK (extract(day from month) = 1),
  cap_type text CHECK (cap_type IN ('REP','TEAM')),
  cap numeric(12,2) CHECK (cap >= 0),
  reserve numeric(5,4) NOT NULL DEFAULT .10 CHECK (reserve BETWEEN 0 AND 1),
  fuel_rate numeric(8,2) NOT NULL DEFAULT 117.07 CHECK (fuel_rate > 0),
  fuel_rate_label text NOT NULL DEFAULT 'Narayanpet proxy · 6 December 2026',
  motorcycle_kmpl numeric(8,2) NOT NULL DEFAULT 40 CHECK (motorcycle_kmpl > 0),
  car_kmpl numeric(8,2) NOT NULL DEFAULT 15 CHECK (car_kmpl > 0),
  field_allowance numeric(10,2) CHECK (field_allowance >= 0),
  per_stop_allowance numeric(10,2) CHECK (per_stop_allowance >= 0),
  per_km_allowance numeric(10,2) CHECK (per_km_allowance >= 0),
  monthly_allowance numeric(10,2) CHECK (monthly_allowance >= 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crm_territory_trips (
  field_day_id uuid PRIMARY KEY REFERENCES sales_field_days(id),
  vehicle text NOT NULL CHECK (vehicle IN ('MOTORCYCLE','CAR')),
  signature text NOT NULL,
  legs jsonb NOT NULL,
  road_meters integer CHECK (road_meters >= 0),
  planned_fuel_rupees numeric(12,2) CHECK (planned_fuel_rupees >= 0),
  planned_total_rupees numeric(12,2) CHECK (planned_total_rupees >= 0),
  released_at timestamptz,
  odometer_start numeric(10,2) CHECK (odometer_start >= 0),
  odometer_end numeric(10,2) CHECK (odometer_end >= odometer_start),
  actual_spend numeric(12,2) CHECK (actual_spend >= 0),
  receipt_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crm_territory_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('BROCHURE','RECEIPT')),
  actor_id uuid NOT NULL,
  title text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  content_type text NOT NULL,
  published boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE crm_territory_trips ADD FOREIGN KEY (receipt_id) REFERENCES crm_territory_assets(id);

CREATE TABLE crm_territory_refills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  executive_id uuid NOT NULL REFERENCES crm_territory_reps(user_id),
  vehicle text NOT NULL CHECK (vehicle IN ('MOTORCYCLE','CAR')),
  vehicle_label text NOT NULL,
  filled_at timestamptz NOT NULL,
  odometer numeric(10,2) NOT NULL CHECK (odometer >= 0),
  liters numeric(8,3) NOT NULL CHECK (liters > 0),
  full_tank boolean NOT NULL,
  client_key text NOT NULL,
  UNIQUE (executive_id, client_key),
  UNIQUE (executive_id, vehicle, vehicle_label, filled_at)
);

ALTER TABLE crm_territory_reps ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_schools ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_coverage ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_base ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_territory_refills ENABLE ROW LEVEL SECURITY;

ALTER TABLE sales_field_days ADD COLUMN territory_activity text CHECK (territory_activity IN ('FIELD','OFFICE'));
ALTER TABLE sales_field_days ADD COLUMN territory_hub text;
ALTER TABLE sales_field_days ADD COLUMN territory_note text;
ALTER TABLE crm_territory_trips ADD COLUMN other_cost numeric(12,2) NOT NULL DEFAULT 0 CHECK (other_cost >= 0);
ALTER TABLE crm_territory_trips ADD COLUMN stop_odometers jsonb NOT NULL DEFAULT '{}';
