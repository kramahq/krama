CREATE TABLE "org_idempotency_keys" (
	"org_id" text NOT NULL,
	"caller" text NOT NULL,
	"key" text NOT NULL,
	"claim" text NOT NULL,
	"fingerprint" text NOT NULL,
	"response" json,
	"alive_until" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "org_idempotency_keys_org_id_caller_key_pk" PRIMARY KEY("org_id","caller","key")
);
--> statement-breakpoint
CREATE TABLE "org_operations" (
	"org_id" text NOT NULL,
	"id" text NOT NULL,
	"owner" text NOT NULL,
	"open" boolean NOT NULL,
	"value" json NOT NULL,
	"alive_until" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "org_operations_org_id_id_pk" PRIMARY KEY("org_id","id")
);
--> statement-breakpoint
CREATE INDEX "org_idempotency_keys_expiry_idx" ON "org_idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "org_operations_alive_idx" ON "org_operations" USING btree ("open","alive_until");
--> statement-breakpoint
-- What the API has under way, for servers that share a database: long-running operations, and the Idempotency-Keys their
-- callers used. Tenant data under forced row-level security like every tenant table. The sweep that ends what a server
-- that is gone left open, and removes what is old, goes over every organisation in one statement: it sets app.all_orgs to
-- the name of the one table it means, and only that table's policy honours it.
ALTER TABLE "org_operations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_operations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_operations_org_isolation" ON "org_operations" USING ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'org_operations') WITH CHECK ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'org_operations');
--> statement-breakpoint
ALTER TABLE "org_idempotency_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_idempotency_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_idempotency_keys_org_isolation" ON "org_idempotency_keys" USING ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'org_idempotency_keys') WITH CHECK ("org_id" = current_setting('app.org_id', true) OR current_setting('app.all_orgs', true) = 'org_idempotency_keys');
