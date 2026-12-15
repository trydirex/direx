-- What each Mailbox's mail met per UTC day, as counts only (Direx Cloud C-4 §4.3), and the Mailbox
-- each new unsubscribe token's email went from, so an unsubscribe counts against it.
CREATE TABLE "reputation_signals" (
	"workspace_id" uuid NOT NULL,
	"credential_id" uuid NOT NULL,
	"day" date NOT NULL,
	"sent" integer DEFAULT 0 NOT NULL,
	"hard_bounces" integer DEFAULT 0 NOT NULL,
	"unsubscribes" integer DEFAULT 0 NOT NULL,
	"optout_replies" integer DEFAULT 0 NOT NULL,
	"provider_limits" integer DEFAULT 0 NOT NULL,
	"provider_abuse" integer DEFAULT 0 NOT NULL,
	"pauses" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "reputation_signals_workspace_id_credential_id_day_pk" PRIMARY KEY("workspace_id","credential_id","day")
);
--> statement-breakpoint
ALTER TABLE "unsubscribe_tokens" ADD COLUMN "credential_id" uuid;--> statement-breakpoint
ALTER TABLE "reputation_signals" ADD CONSTRAINT "reputation_signals_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("workspace_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reputation_signals" ADD CONSTRAINT "reputation_signals_credential_fk" FOREIGN KEY ("workspace_id","credential_id") REFERENCES "public"."credentials"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- The retention sweep finds old days across every Workspace.
CREATE INDEX "reputation_signals_day_idx" ON "reputation_signals" USING btree ("day");--> statement-breakpoint
-- Forced RLS, same workspace policy as every Workspace table.
ALTER TABLE reputation_signals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE reputation_signals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY workspace_isolation ON reputation_signals
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
-- Only the sweep below and the owner-side purge delete a count.
REVOKE DELETE ON reputation_signals FROM direx_app;
--> statement-breakpoint
-- The retention sweep (ADR 0030 rule 002), as in 0144: at most `batch` days older than 13 months.
CREATE FUNCTION system.sweep_reputation_signals(batch integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  found integer;
BEGIN
  IF batch IS NULL OR batch NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'system.sweep_reputation_signals: batch must be 1 to 10000';
  END IF;
  DELETE FROM public.reputation_signals WHERE ctid = ANY (ARRAY(
    SELECT ctid FROM public.reputation_signals WHERE day < (now() - interval '13 months')::date LIMIT batch));
  GET DIAGNOSTICS found = ROW_COUNT;
  IF found > 0 THEN
    INSERT INTO system.system_audit (function_name, rows_returned) VALUES ('sweep_reputation_signals', found);
  END IF;
  RETURN found;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION system.sweep_reputation_signals(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION system.sweep_reputation_signals(integer) TO direx_app;
