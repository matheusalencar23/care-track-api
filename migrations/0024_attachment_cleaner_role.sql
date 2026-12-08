DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'care_track_cleaner') THEN
    CREATE ROLE care_track_cleaner NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO care_track_cleaner;
--> statement-breakpoint
GRANT SELECT (id, record_id, storage_key, size, created_at) ON attachments TO care_track_cleaner;
--> statement-breakpoint
GRANT DELETE ON attachments TO care_track_cleaner;
--> statement-breakpoint

CREATE FUNCTION reject_linked_attachment_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.record_id IS NOT NULL THEN
    RAISE EXCEPTION 'An attachment linked to a record cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER attachments_protect_delete
BEFORE DELETE ON attachments
FOR EACH ROW EXECUTE FUNCTION reject_linked_attachment_delete();
--> statement-breakpoint

CREATE FUNCTION attachment_storage_keys_in_use(keys text[]) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT storage_key FROM public.attachments WHERE storage_key = ANY (keys)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION attachment_storage_keys_in_use(text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION attachment_storage_keys_in_use(text[]) TO care_track_cleaner;
