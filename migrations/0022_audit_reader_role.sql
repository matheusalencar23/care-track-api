DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'care_track_auditor') THEN
    CREATE ROLE care_track_auditor NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO care_track_auditor;
--> statement-breakpoint
GRANT SELECT ON audit_logs TO care_track_auditor;
--> statement-breakpoint
GRANT SELECT (id, name, coren, coren_state) ON users TO care_track_auditor;
