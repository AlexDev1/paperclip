ALTER TABLE "companies" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "stop_reason" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "stop_restores_active" boolean DEFAULT false NOT NULL;