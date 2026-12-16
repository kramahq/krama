CREATE TABLE "oauth_artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"model" text NOT NULL,
	"grant_id" text,
	"uid" text,
	"user_code" text,
	"sealed" text NOT NULL,
	"expires_at" bigint
);
--> statement-breakpoint
CREATE TABLE "oauth_signing_keys" (
	"kid" text PRIMARY KEY NOT NULL,
	"alg" text NOT NULL,
	"sealed" text NOT NULL,
	"created_at" bigint NOT NULL,
	"retire_at" bigint
);
--> statement-breakpoint
CREATE TABLE "runner_enrolments" (
	"org_id" text NOT NULL,
	"id" text PRIMARY KEY NOT NULL,
	"digest" text NOT NULL,
	"created_at" text NOT NULL,
	"expires_at" text NOT NULL,
	"used_at" text,
	"data" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_records" (
	"org_id" text NOT NULL,
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"status" text NOT NULL,
	"owner_id" text NOT NULL,
	"grant_id" text,
	"created_at" text NOT NULL,
	"data" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_settings" (
	"org_id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "oauth_artifacts_grant_idx" ON "oauth_artifacts" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "oauth_artifacts_uid_idx" ON "oauth_artifacts" USING btree ("uid");--> statement-breakpoint
CREATE INDEX "oauth_artifacts_user_code_idx" ON "oauth_artifacts" USING btree ("user_code");--> statement-breakpoint
CREATE INDEX "oauth_artifacts_expires_idx" ON "oauth_artifacts" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "runner_enrolments_digest_idx" ON "runner_enrolments" USING btree ("digest");--> statement-breakpoint
CREATE INDEX "runner_enrolments_org_idx" ON "runner_enrolments" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "runner_records_org_idx" ON "runner_records" USING btree ("org_id","created_at","seq");--> statement-breakpoint
CREATE INDEX "runner_records_owner_idx" ON "runner_records" USING btree ("org_id","owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runner_records_grant_idx" ON "runner_records" USING btree ("grant_id") WHERE "runner_records"."grant_id" is not null;
--> statement-breakpoint
-- Runner identity (ADR-0038): runners, enrolment tokens and settings are tenant data under forced row-level security,
-- like every tenant table. The authorization server finds a runner by the client id of a request before it knows the
-- organisation, so the one policy also shows the one row a transaction names, and nothing more.
ALTER TABLE "runner_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "runner_records" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "runner_records_org_isolation" ON "runner_records" USING ("org_id" = current_setting('app.org_id', true) OR "id" = current_setting('app.runner_id', true) OR "grant_id" = current_setting('app.runner_grant', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "runner_enrolments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "runner_enrolments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Exception: a token is spent by its digest before anything else is known. It can be seen and marked used that way; a
-- row is only ever written under the organisation's own setting or by that digest.
CREATE POLICY "runner_enrolments_org_isolation" ON "runner_enrolments" USING ("org_id" = current_setting('app.org_id', true) OR "digest" = current_setting('app.enrol_digest', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true) OR "digest" = current_setting('app.enrol_digest', true));
--> statement-breakpoint
ALTER TABLE "runner_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "runner_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "runner_settings_org_isolation" ON "runner_settings" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "oauth_artifacts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "oauth_artifacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The authorization server's artifacts belong to no organisation: each lookup names the one artifact (or grant, uid, user
-- code) it needs, and the sweep sees only what has expired by the time it names. Everything in them is sealed.
CREATE POLICY "oauth_artifacts_lookup" ON "oauth_artifacts" USING ("id" = current_setting('app.oauth_key', true) OR "grant_id" = current_setting('app.oauth_grant', true) OR "uid" = current_setting('app.oauth_uid', true) OR "user_code" = current_setting('app.oauth_user_code', true) OR "expires_at" <= NULLIF(current_setting('app.oauth_sweep', true), '')::bigint) WITH CHECK ("id" = current_setting('app.oauth_key', true));
--> statement-breakpoint
ALTER TABLE "oauth_signing_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "oauth_signing_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "oauth_signing_keys_lookup" ON "oauth_signing_keys" USING (current_setting('app.oauth_keys', true) = 'all') WITH CHECK (current_setting('app.oauth_keys', true) = 'all');
