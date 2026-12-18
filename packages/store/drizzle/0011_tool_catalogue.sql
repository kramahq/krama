CREATE TABLE "tool_catalogue" (
	"org_id" text NOT NULL,
	"id" text NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "tool_catalogue_org_id_id_pk" PRIMARY KEY("org_id","id")
);

--> statement-breakpoint
-- The tool catalogue: an organisation's decisions about tools and the tools it added. Tenant data under forced row-level
-- security like every tenant table, so one organisation never reads another's.
ALTER TABLE "tool_catalogue" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tool_catalogue" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tool_catalogue_org_isolation" ON "tool_catalogue" USING ("org_id" = current_setting('app.org_id', true)) WITH CHECK ("org_id" = current_setting('app.org_id', true));
