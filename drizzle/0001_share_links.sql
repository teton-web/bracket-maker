CREATE TABLE "shares" (
	"slug" text PRIMARY KEY NOT NULL,
	"tournament_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "shares" ADD CONSTRAINT "shares_tournament_fkey" FOREIGN KEY ("tournament_id","owner_id") REFERENCES "public"."tournaments"("id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shares_owner_tournament_idx" ON "shares" USING btree ("owner_id","tournament_id");