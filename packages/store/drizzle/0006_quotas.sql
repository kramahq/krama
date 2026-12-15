-- Quotas per organisation (ADR-0036): the limits an organisation has of its own, and the running totals the limits are
-- checked against (runs created today, sandbox time this month, bytes of artifacts). Both tables follow app.org_id under
-- forced row-level security like every tenant table. The storage total starts from what the artifacts already hold.
CREATE TABLE "org_counters" (
	"org_id" text NOT NULL,
	"key" text NOT NULL,
	"value" bigint NOT NULL,
	CONSTRAINT "org_counters_org_id_key_pk" PRIMARY KEY("org_id","key")
);
--> statement-breakpoint
CREATE TABLE "org_quotas" (
	"org_id" text PRIMARY KEY NOT NULL,
	"overrides" jsonb NOT NULL,
	"updated_at" text NOT NULL,
	"updated_by" text
);
--> statement-breakpoint
ALTER TABLE "org_quotas" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_quotas" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_quotas_org_isolation" ON "org_quotas" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "org_counters" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_counters" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_counters_org_isolation" ON "org_counters" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
INSERT INTO "org_counters" ("org_id", "key", "value") SELECT "org_id", 'storage.bytes', COALESCE(SUM(("data"->>'size')::bigint), 0) FROM "artifacts" GROUP BY "org_id";
