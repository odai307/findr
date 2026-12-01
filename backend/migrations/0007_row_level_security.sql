-- Database-level isolation for search (design fix S5). Search queries run as the restricted
-- role findr_search inside a transaction that sets findr.workspace_id and findr.principals;
-- these policies then hide every chunk/document outside that workspace or that the user
-- can't see, even if the application's own WHERE clause had a bug. The table owner (the
-- app's normal role) is not affected, so ingestion and admin code work as before.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'findr_search') THEN
    CREATE ROLE findr_search NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
GRANT findr_search TO CURRENT_USER;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO findr_search;
--> statement-breakpoint
GRANT SELECT ON chunks, documents TO findr_search;
--> statement-breakpoint
ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chunks_search_isolation ON chunks FOR SELECT TO findr_search
  USING (
    workspace_id = nullif(current_setting('findr.workspace_id', true), '')::uuid
    AND acl && coalesce(nullif(current_setting('findr.principals', true), '')::text[], '{}'::text[])
  );
--> statement-breakpoint
CREATE POLICY documents_search_isolation ON documents FOR SELECT TO findr_search
  USING (workspace_id = nullif(current_setting('findr.workspace_id', true), '')::uuid);
