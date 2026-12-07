ALTER TABLE sales_visits
  ADD COLUMN IF NOT EXISTS visit_form jsonb,
  ADD COLUMN IF NOT EXISTS revisit_reminder_at timestamptz,
  ADD COLUMN IF NOT EXISTS revisit_reminded_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_sales_visits_due_revisit ON sales_visits(revisit_reminder_at)
  WHERE status = 'PLANNED' AND revisit_reminded_at IS NULL AND revisit_reminder_at IS NOT NULL;
