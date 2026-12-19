-- Apply to the same control-plane database as 05_billing.sql before deploying
-- the collections API. Legacy unit-only rows need no backfill. Tenant IDs are
-- local to a cluster and vertical, so retain all three keys with the snapshot.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.collections
  ADD COLUMN IF NOT EXISTS client_kind text CHECK (client_kind IN ('school', 'medical')),
  ADD COLUMN IF NOT EXISTS client_cluster_id text,
  ADD COLUMN IF NOT EXISTS client_id text,
  ADD COLUMN IF NOT EXISTS client_name text,
  ADD COLUMN IF NOT EXISTS client_code text;
CREATE INDEX IF NOT EXISTS collections_client_history_idx ON public.collections
  (client_kind, client_cluster_id, client_id, created_at DESC, id DESC)
  WHERE client_id IS NOT NULL;
COMMIT;
