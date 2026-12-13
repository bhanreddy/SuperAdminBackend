-- Private to the control plane. No direct access from Supabase clients.
CREATE TABLE whatsapp_auth_state (
  session_id text NOT NULL DEFAULT 'default',
  key_id text NOT NULL,
  data text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, key_id)
);

-- Shared session coordination across AppSail workers, including rolling deployments.
CREATE TABLE whatsapp_runtime (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  owner_id uuid, lease_until timestamptz,
  status text NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected','connecting','qr_ready','connected','logged_out')),
  qr_data_url text, connected_phone text, last_connected_at timestamptz,
  logout_requested boolean NOT NULL DEFAULT false,
  followups_requested_at timestamptz, batch_until timestamptz
);
INSERT INTO whatsapp_runtime DEFAULT VALUES;

CREATE TABLE whatsapp_automation_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  keywords jsonb NOT NULL DEFAULT '["SchoolIMS","School ERP","ERP"]'
    CHECK (jsonb_typeof(keywords) = 'array' AND jsonb_array_length(keywords) BETWEEN 1 AND 30),
  welcome_message text NOT NULL DEFAULT 'Thanks for your interest in SchoolIMS! What is your school’s name, and which part of school management would you like help with?',
  followup_1_delay_hours integer NOT NULL DEFAULT 3 CHECK (followup_1_delay_hours BETWEEN 1 AND 8760),
  followup_1_message text NOT NULL DEFAULT 'Would a quick SchoolIMS demo help? Share a convenient time and we can walk you through the features your school needs.',
  followup_2_delay_hours integer NOT NULL DEFAULT 21 CHECK (followup_2_delay_hours BETWEEN 1 AND 8760),
  followup_2_message text NOT NULL DEFAULT 'If you still have questions about SchoolIMS, reply here and our team will help. This is our last reminder.',
  business_hours_start text NOT NULL DEFAULT '09:00' CHECK (business_hours_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  business_hours_end text NOT NULL DEFAULT '20:30' CHECK (business_hours_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  CHECK (business_hours_start < business_hours_end),
  brochure_file_url text
);
INSERT INTO whatsapp_automation_settings DEFAULT VALUES;

CREATE TABLE whatsapp_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id text UNIQUE NOT NULL,
  phone text, client_name text NOT NULL, keyword_matched text NOT NULL,
  crm_contact_id uuid REFERENCES crm_contacts(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','replied','qualified','completed','stopped')),
  followup_step integer NOT NULL DEFAULT 0 CHECK (followup_step BETWEEN 0 AND 2),
  automation_paused boolean NOT NULL DEFAULT false,
  last_inbound_at timestamptz NOT NULL DEFAULT now(),
  last_outbound_at timestamptz, next_followup_at timestamptz, welcome_due_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_due ON whatsapp_leads(next_followup_at) WHERE status='new' AND NOT automation_paused;
CREATE INDEX whatsapp_welcome ON whatsapp_leads(welcome_due_at) WHERE welcome_due_at IS NOT NULL;
CREATE INDEX whatsapp_phone ON whatsapp_leads(phone) WHERE phone IS NOT NULL;
CREATE INDEX whatsapp_recent ON whatsapp_leads(last_inbound_at DESC,id);

CREATE TABLE whatsapp_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL REFERENCES whatsapp_leads(id) ON DELETE CASCADE,
  wa_message_id text UNIQUE,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  sender_type text NOT NULL CHECK (sender_type IN ('client','bot','human')),
  message_type text NOT NULL DEFAULT 'text' CHECK (message_type IN ('text','document')),
  body text NOT NULL,
  delivery_state text NOT NULL DEFAULT 'recorded' CHECK (delivery_state IN ('recorded','pending','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_history ON whatsapp_messages(lead_id,created_at,id);

ALTER TABLE whatsapp_auth_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_runtime ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_automation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_auth_state, whatsapp_runtime, whatsapp_automation_settings, whatsapp_leads,
  whatsapp_messages FROM PUBLIC, anon, authenticated;
