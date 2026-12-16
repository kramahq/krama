CREATE TABLE "org_secret_settings" (
	"org_id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"sealed_token" text
);
--> statement-breakpoint
CREATE TABLE "org_secrets" (
	"org_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"provider" text,
	"env" text,
	"location" text DEFAULT 'internal' NOT NULL,
	"sealed" text,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" text NOT NULL,
	"last_used_at" text,
	"last_used_run_id" text,
	CONSTRAINT "org_secrets_org_id_key_pk" PRIMARY KEY("org_id","key")
);
--> statement-breakpoint
-- Organisation secrets (ADR-0036): tenant data under forced row-level security like every tenant table. Values are sealed
-- (or held by an external manager); the policy is the backstop, the seal's binding to organisation and name the second.
ALTER TABLE "org_secrets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_secrets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_secrets_org_isolation" ON "org_secrets" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "org_secret_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_secret_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_secret_settings_org_isolation" ON "org_secret_settings" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
