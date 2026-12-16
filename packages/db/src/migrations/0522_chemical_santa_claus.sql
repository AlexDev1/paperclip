CREATE TABLE "budget_run_attempts" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"project_id" uuid,
	"attempted_at" timestamp with time zone NOT NULL,
	"denied_reason" text
);
--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_run_attempts" ADD CONSTRAINT "budget_run_attempts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "budget_attempt_company_window_idx" ON "budget_run_attempts" USING btree ("company_id","attempted_at");--> statement-breakpoint
CREATE INDEX "budget_attempt_agent_window_idx" ON "budget_run_attempts" USING btree ("company_id","agent_id","attempted_at");--> statement-breakpoint
CREATE INDEX "budget_attempt_project_window_idx" ON "budget_run_attempts" USING btree ("company_id","project_id","attempted_at");