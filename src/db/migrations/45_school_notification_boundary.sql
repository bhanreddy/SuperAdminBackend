BEGIN;

CREATE OR REPLACE FUNCTION public.superadmin_expire_company_notification()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE superadmin_notification_events
  SET expires_at = LEAST(expires_at, now())
  WHERE source_key = 'public.notifications:' || OLD.id::text || ':insert';
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.superadmin_expire_company_notification() FROM PUBLIC;

-- Gate the AFTER triggers so school writes never enter the company inbox.
-- Row JSON also supports older installations without these columns.
DO $$
BEGIN
  IF to_regclass('public.notifications') IS NULL THEN RETURN; END IF;
  DROP TRIGGER IF EXISTS superadmin_notification_source_event ON public.notifications;
  DROP TRIGGER IF EXISTS superadmin_notification_read_mirror ON public.notifications;
  DROP TRIGGER IF EXISTS superadmin_company_notice_expired ON public.notifications;
  CREATE TRIGGER superadmin_notification_source_event
    AFTER INSERT ON public.notifications FOR EACH ROW
    WHEN (to_jsonb(NEW)->>'school_id' IS NULL AND to_jsonb(NEW)->>'deleted_at' IS NULL)
    EXECUTE FUNCTION public.superadmin_notification_capture('system', '', '', 'Notification');
  CREATE TRIGGER superadmin_notification_read_mirror
    AFTER UPDATE OF read_at ON public.notifications FOR EACH ROW
    WHEN (to_jsonb(NEW)->>'school_id' IS NULL AND to_jsonb(NEW)->>'deleted_at' IS NULL)
    EXECUTE FUNCTION public.superadmin_notification_mirror_source_read();
  CREATE TRIGGER superadmin_company_notice_expired
    AFTER DELETE ON public.notifications FOR EACH ROW
    WHEN (to_jsonb(OLD)->>'school_id' IS NULL)
    EXECUTE FUNCTION public.superadmin_expire_company_notification();

  -- Copies without a surviving company source include prior school backfills.
  UPDATE public.superadmin_notification_events e
  SET expires_at = LEAST(e.expires_at, now())
  WHERE e.source_key LIKE 'public.notifications:%:insert'
    AND NOT EXISTS (
      SELECT 1 FROM public.notifications n
      WHERE e.source_key = 'public.notifications:' || n.id::text || ':insert'
        AND to_jsonb(n)->>'school_id' IS NULL AND to_jsonb(n)->>'deleted_at' IS NULL
    );
END $$;

CREATE OR REPLACE FUNCTION public.superadmin_notification_mirror_inbox_read()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE source text; source_id uuid;
BEGIN
  IF NEW.read_at IS NOT DISTINCT FROM OLD.read_at THEN RETURN NEW; END IF;
  SELECT source_key INTO source FROM superadmin_notification_events
    WHERE id = NEW.event_id AND jsonb_array_length(audience->'user_ids') = 1;
  IF source LIKE 'public.collaboration_notifications:%:insert' THEN
    source_id := split_part(source, ':', 2)::uuid;
    UPDATE collaboration_notifications SET read_at = NEW.read_at
      WHERE id = source_id AND user_id = NEW.user_id;
  ELSIF source LIKE 'public.notifications:%:insert' THEN
    source_id := split_part(source, ':', 2)::uuid;
    UPDATE notifications n SET read_at = NEW.read_at
      WHERE n.id = source_id AND to_jsonb(n)->>'school_id' IS NULL AND to_jsonb(n)->>'deleted_at' IS NULL;
  ELSE
    RETURN NEW;
  END IF;
  IF FOUND THEN
    UPDATE superadmin_notification_events SET mirror_read_at = NEW.read_at WHERE id = NEW.event_id;
  END IF;
  RETURN NEW;
END $$;

COMMIT;
