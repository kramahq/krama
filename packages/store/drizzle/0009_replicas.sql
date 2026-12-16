CREATE TABLE "replicas" (
	"id" text PRIMARY KEY NOT NULL,
	"started_at" text NOT NULL,
	"seen_at" text NOT NULL,
	"info" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_leases" (
	"org_id" text NOT NULL,
	"run_id" text NOT NULL,
	"replica_id" text NOT NULL,
	"token" bigint NOT NULL,
	"expires_at" text NOT NULL,
	"released" boolean DEFAULT false NOT NULL,
	CONSTRAINT "run_leases_org_id_run_id_pk" PRIMARY KEY("org_id","run_id")
);
--> statement-breakpoint
CREATE INDEX "run_leases_replica_idx" ON "run_leases" USING btree ("replica_id");--> statement-breakpoint
CREATE INDEX "run_leases_expiry_idx" ON "run_leases" USING btree ("expires_at");
--> statement-breakpoint
-- Run leases (M13.6b): tenant data under forced row-level security like every tenant table. The takeover scan looks for the
-- lapsed leases of every organisation in one statement; it alone sets app.all_orgs to 'run_leases', and only this table's
-- policy honours it, so it widens nothing else.
ALTER TABLE "run_leases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_leases" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "run_leases_org_isolation" ON "run_leases" USING ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'run_leases') WITH CHECK ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'run_leases');
