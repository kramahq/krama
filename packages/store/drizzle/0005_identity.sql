-- Identity (ADR-0038): people, memberships, provider connections, sign-in sessions and attempts, kept in the database so
-- that a restart keeps everyone signed in and every replica of the server sees the same sessions. Credentials, ID tokens
-- and attempts are stored encrypted by the application, or (identity file) as a reference; sessions and attempts are keyed
-- by the digest of their cookie value. Every table is under forced row-level security. The organisation-owned tables
-- follow app.org_id like every tenant table; the lookups sign-in needs before an organisation is known are narrow,
-- named exceptions, each opened by a setting naming exactly what is looked up (see src/schema.ts).
CREATE TABLE "identity_connection_domains" (
	"domain" text NOT NULL,
	"org_id" text NOT NULL,
	"connection_id" text NOT NULL,
	CONSTRAINT "identity_connection_domains_domain_org_id_connection_id_pk" PRIMARY KEY("domain","org_id","connection_id")
);
--> statement-breakpoint
CREATE TABLE "identity_connections" (
	"org_id" text NOT NULL,
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"source" text NOT NULL,
	"enabled" boolean NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"data" jsonb NOT NULL,
	"credential_sealed" text,
	"credential_ref" jsonb
);
--> statement-breakpoint
CREATE TABLE "identity_memberships" (
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"roles" jsonb NOT NULL,
	"seq" bigserial NOT NULL,
	CONSTRAINT "identity_memberships_org_id_user_id_pk" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "identity_sessions" (
	"key" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"org_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"id_token_sealed" text,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"last_seen_at" bigint NOT NULL,
	"idle_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity_sign_in_attempts" (
	"key" text PRIMARY KEY NOT NULL,
	"sealed" text NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity_users" (
	"id" text PRIMARY KEY NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"created_at" text NOT NULL,
	"last_sign_in_at" text
);
--> statement-breakpoint
ALTER TABLE "identity_connection_domains" ADD CONSTRAINT "identity_connection_domains_connection_fk" FOREIGN KEY ("connection_id") REFERENCES "identity_connections"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "identity_connection_domains_connection_idx" ON "identity_connection_domains" USING btree ("connection_id");
--> statement-breakpoint
CREATE INDEX "identity_connections_org_idx" ON "identity_connections" USING btree ("org_id","created_at","seq");
--> statement-breakpoint
CREATE INDEX "identity_memberships_user_idx" ON "identity_memberships" USING btree ("user_id","seq");
--> statement-breakpoint
CREATE INDEX "identity_sessions_user_idx" ON "identity_sessions" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "identity_sessions_expires_idx" ON "identity_sessions" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "identity_sign_in_attempts_expires_idx" ON "identity_sign_in_attempts" USING btree ("expires_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_users_subject_idx" ON "identity_users" USING btree ("issuer","subject");
--> statement-breakpoint
ALTER TABLE "identity_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_connections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Exception: the server's identity file is synchronised at start, which removes the file's connections that it no longer
-- names, in whatever organisation they are. Only rows from the file, and only to read or delete.
CREATE POLICY "identity_connections_org_isolation" ON "identity_connections" USING ("org_id" = current_setting('app.org_id', true) OR ("source" = 'config' AND current_setting('app.identity_config', true) = 'prune')) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "identity_connection_domains" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_connection_domains" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Exception: sign-in finds the connections that take an email domain before it knows the organisation. It sees the
-- (organisation, connection) pairs of that one domain; '*' only answers whether any connection exists.
CREATE POLICY "identity_connection_domains_org_isolation" ON "identity_connection_domains" USING ("org_id" = current_setting('app.org_id', true) OR "domain" = current_setting('app.identity_domain', true) OR current_setting('app.identity_domain', true) = '*') WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "identity_memberships" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_memberships" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Exception: a signed-in person's own memberships, in every organisation, read to know what they may do.
CREATE POLICY "identity_memberships_org_isolation" ON "identity_memberships" USING ("org_id" = current_setting('app.org_id', true) OR "user_id" = current_setting('app.user_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "identity_users" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_users" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- People belong to no one organisation: a transaction sees the one person it names, by id or by issuer and subject.
CREATE POLICY "identity_users_lookup" ON "identity_users" USING ("id" = current_setting('app.user_id', true) OR ("issuer" = current_setting('app.user_issuer', true) AND "subject" = current_setting('app.user_subject', true))) WITH CHECK ("id" = current_setting('app.user_id', true) AND "issuer" = current_setting('app.user_issuer', true) AND "subject" = current_setting('app.user_subject', true));
--> statement-breakpoint
ALTER TABLE "identity_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A session is found by the digest of its cookie before anything else is known; a person's sessions are ended together;
-- the sweep sees only sessions that have ended by the time it names.
CREATE POLICY "identity_sessions_lookup" ON "identity_sessions" USING ("key" = current_setting('app.session_key', true) OR "user_id" = current_setting('app.user_id', true) OR "expires_at" <= NULLIF(current_setting('app.identity_sweep', true), '')::bigint OR "last_seen_at" + "idle_ms" <= NULLIF(current_setting('app.identity_sweep', true), '')::bigint) WITH CHECK ("key" = current_setting('app.session_key', true));
--> statement-breakpoint
ALTER TABLE "identity_sign_in_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_sign_in_attempts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- An attempt is found by the digest of its cookie; the sweep sees expired ones; counting open attempts (to bound them)
-- sees digests, encrypted blobs and times, nothing readable.
CREATE POLICY "identity_sign_in_attempts_lookup" ON "identity_sign_in_attempts" USING ("key" = current_setting('app.attempt_key', true) OR "expires_at" <= NULLIF(current_setting('app.identity_sweep', true), '')::bigint OR current_setting('app.identity_attempts', true) = 'count') WITH CHECK ("key" = current_setting('app.attempt_key', true));
