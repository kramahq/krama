-- Organisations (ADR-0036). Every tenant-owned row gets the organisation it belongs to; what a database already holds
-- belongs to the built-in organisation of a local install, org_local. Then row-level security: a row is visible and
-- writable only in a transaction whose app.org_id setting names its organisation.
CREATE TABLE "organizations" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
INSERT INTO "organizations" ("id", "name", "created_at") VALUES ('org_local', 'Local', '1970-01-01T00:00:00.000Z') ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "steps" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "audit" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "usage_entries" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "memory_records" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "audit_records" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "audit_heads" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "org_id" text DEFAULT 'org_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "decisions" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "steps" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "artifacts" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "audit" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "usage_entries" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "memory_records" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "audit_records" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "audit_heads" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "schedules" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "org_id" DROP DEFAULT;
--> statement-breakpoint
DROP INDEX "artifacts_run_idx";
--> statement-breakpoint
DROP INDEX "artifacts_supersedes_idx";
--> statement-breakpoint
DROP INDEX "audit_action_idx";
--> statement-breakpoint
DROP INDEX "audit_actor_idx";
--> statement-breakpoint
DROP INDEX "audit_records_source_idx";
--> statement-breakpoint
DROP INDEX "audit_records_at_idx";
--> statement-breakpoint
DROP INDEX "audit_records_kind_idx";
--> statement-breakpoint
DROP INDEX "decisions_run_idx";
--> statement-breakpoint
DROP INDEX "decisions_status_idx";
--> statement-breakpoint
DROP INDEX "events_run_idx";
--> statement-breakpoint
DROP INDEX "events_type_idx";
--> statement-breakpoint
DROP INDEX "events_subject_idx";
--> statement-breakpoint
DROP INDEX "jobs_owner_idx";
--> statement-breakpoint
DROP INDEX "jobs_dedupe_idx";
--> statement-breakpoint
DROP INDEX "memory_scope_idx";
--> statement-breakpoint
DROP INDEX "memory_status_idx";
--> statement-breakpoint
DROP INDEX "runs_status_idx";
--> statement-breakpoint
DROP INDEX "runs_pack_idx";
--> statement-breakpoint
DROP INDEX "runs_project_idx";
--> statement-breakpoint
DROP INDEX "runs_created_idx";
--> statement-breakpoint
DROP INDEX "runs_idem_idx";
--> statement-breakpoint
DROP INDEX "schedules_status_idx";
--> statement-breakpoint
DROP INDEX "schedules_pack_idx";
--> statement-breakpoint
DROP INDEX "schedules_project_idx";
--> statement-breakpoint
DROP INDEX "steps_run_idx";
--> statement-breakpoint
DROP INDEX "usage_run_idx";
--> statement-breakpoint
ALTER TABLE "audit_records" DROP CONSTRAINT "audit_records_chain_seq_pk";
--> statement-breakpoint
ALTER TABLE "audit_heads" DROP CONSTRAINT "audit_heads_pkey";
--> statement-breakpoint
ALTER TABLE "artifacts" DROP CONSTRAINT "artifacts_pkey";
--> statement-breakpoint
ALTER TABLE "decisions" DROP CONSTRAINT "decisions_pkey";
--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_pkey";
--> statement-breakpoint
ALTER TABLE "memory_records" DROP CONSTRAINT "memory_records_pkey";
--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_pkey";
--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_pkey";
--> statement-breakpoint
ALTER TABLE "schedules" DROP CONSTRAINT "schedules_pkey";
--> statement-breakpoint
ALTER TABLE "steps" DROP CONSTRAINT "steps_pkey";
--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "audit_heads" ADD CONSTRAINT "audit_heads_org_id_chain_pk" PRIMARY KEY("org_id","chain");
--> statement-breakpoint
ALTER TABLE "audit_records" ADD CONSTRAINT "audit_records_org_id_chain_seq_pk" PRIMARY KEY("org_id","chain","seq");
--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "memory_records" ADD CONSTRAINT "memory_records_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_org_id_id_pk" PRIMARY KEY("org_id","id");
--> statement-breakpoint
CREATE INDEX "audit_org_idx" ON "audit" USING btree ("org_id","seq");
--> statement-breakpoint
CREATE INDEX "events_org_idx" ON "events" USING btree ("org_id","seq");
--> statement-breakpoint
CREATE INDEX "artifacts_run_idx" ON "artifacts" USING btree ("org_id","run_id");
--> statement-breakpoint
CREATE INDEX "artifacts_supersedes_idx" ON "artifacts" USING btree ("org_id","supersedes");
--> statement-breakpoint
CREATE INDEX "audit_action_idx" ON "audit" USING btree ("org_id","action");
--> statement-breakpoint
CREATE INDEX "audit_actor_idx" ON "audit" USING btree ("org_id","actor_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "audit_records_source_idx" ON "audit_records" USING btree ("org_id","chain","source_event_id");
--> statement-breakpoint
CREATE INDEX "audit_records_at_idx" ON "audit_records" USING btree ("org_id","chain","at");
--> statement-breakpoint
CREATE INDEX "audit_records_kind_idx" ON "audit_records" USING btree ("org_id","kind","at");
--> statement-breakpoint
CREATE INDEX "decisions_run_idx" ON "decisions" USING btree ("org_id","run_id");
--> statement-breakpoint
CREATE INDEX "decisions_status_idx" ON "decisions" USING btree ("org_id","status");
--> statement-breakpoint
CREATE INDEX "events_run_idx" ON "events" USING btree ("org_id","run_id","seq");
--> statement-breakpoint
CREATE INDEX "events_type_idx" ON "events" USING btree ("org_id","type","seq");
--> statement-breakpoint
CREATE INDEX "events_subject_idx" ON "events" USING btree ("org_id","subject_type","subject_id","seq");
--> statement-breakpoint
CREATE INDEX "jobs_owner_idx" ON "jobs" USING btree ("org_id","owner");
--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_idx" ON "jobs" USING btree ("org_id","dedupe_key") WHERE "jobs"."status" in ('pending', 'claimed');
--> statement-breakpoint
CREATE INDEX "memory_scope_idx" ON "memory_records" USING btree ("org_id","scope_type","scope_id");
--> statement-breakpoint
CREATE INDEX "memory_status_idx" ON "memory_records" USING btree ("org_id","status");
--> statement-breakpoint
CREATE INDEX "runs_status_idx" ON "runs" USING btree ("org_id","status");
--> statement-breakpoint
CREATE INDEX "runs_pack_idx" ON "runs" USING btree ("org_id","pack_id");
--> statement-breakpoint
CREATE INDEX "runs_project_idx" ON "runs" USING btree ("org_id","project_id");
--> statement-breakpoint
CREATE INDEX "runs_created_idx" ON "runs" USING btree ("org_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "runs_idem_idx" ON "runs" USING btree ("org_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX "schedules_status_idx" ON "schedules" USING btree ("org_id","status");
--> statement-breakpoint
CREATE INDEX "schedules_pack_idx" ON "schedules" USING btree ("org_id","pack_id");
--> statement-breakpoint
CREATE INDEX "schedules_project_idx" ON "schedules" USING btree ("org_id","project_id");
--> statement-breakpoint
CREATE INDEX "steps_run_idx" ON "steps" USING btree ("org_id","run_id");
--> statement-breakpoint
CREATE INDEX "usage_run_idx" ON "usage_entries" USING btree ("org_id","run_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION audit_heads_forward_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
	IF NEW.org_id <> OLD.org_id OR NEW.chain <> OLD.chain OR NEW.seq <= OLD.seq THEN
		RAISE EXCEPTION 'an audit head only moves forward' USING ERRCODE = '55000';
	END IF;
	RETURN NEW;
END
$fn$;
--> statement-breakpoint
ALTER TABLE "runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "runs_org_isolation" ON "runs" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "decisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "decisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "decisions_org_isolation" ON "decisions" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "steps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "steps" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "steps_org_isolation" ON "steps" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "projects" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "projects_org_isolation" ON "projects" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "artifacts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "artifacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "artifacts_org_isolation" ON "artifacts" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "audit" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "audit_org_isolation" ON "audit" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "usage_entries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "usage_entries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "usage_entries_org_isolation" ON "usage_entries" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "memory_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "memory_records" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "memory_records_org_isolation" ON "memory_records" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "events_org_isolation" ON "events" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "audit_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_records" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "audit_records_org_isolation" ON "audit_records" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "audit_heads" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_heads" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "audit_heads_org_isolation" ON "audit_heads" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "schedules" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "schedules" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "schedules_org_isolation" ON "schedules" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "jobs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The timer loop claims due jobs of every organisation in one statement; it alone sets app.all_orgs to 'jobs', and only
-- this table honours it. Each claimed job then runs in its own organisation.
CREATE POLICY "jobs_org_isolation" ON "jobs" USING ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'jobs') WITH CHECK ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'jobs');
