CREATE TABLE "org_documents" (
	"org_id" text NOT NULL,
	"key" text NOT NULL,
	"version" bigint NOT NULL,
	"value" json,
	"updated_at" text NOT NULL,
	CONSTRAINT "org_documents_org_id_key_pk" PRIMARY KEY("org_id","key")
);
--> statement-breakpoint
CREATE TABLE "org_leases" (
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"holder" text NOT NULL,
	"token" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "org_leases_org_id_name_pk" PRIMARY KEY("org_id","name")
);

--> statement-breakpoint
-- What an organisation has that is not a row of its own table (its installed packs and agents, its pins, its git home,
-- its Studio packs), for servers that share no disk, and the leases that let one server at a time change it. Tenant data
-- under forced row-level security like every tenant table.
ALTER TABLE "org_documents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_documents" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_documents_org_isolation" ON "org_documents" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
--> statement-breakpoint
ALTER TABLE "org_leases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_leases" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "org_leases_org_isolation" ON "org_leases" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
