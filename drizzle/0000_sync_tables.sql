CREATE TABLE "player_lists" (
	"id" text NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"data" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_lists_pkey" PRIMARY KEY("id","owner_id")
);
--> statement-breakpoint
CREATE TABLE "tournaments" (
	"id" text NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"data" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tournaments_pkey" PRIMARY KEY("id","owner_id")
);
--> statement-breakpoint
CREATE INDEX "player_lists_owner_id_idx" ON "player_lists" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "tournaments_owner_id_idx" ON "tournaments" USING btree ("owner_id");