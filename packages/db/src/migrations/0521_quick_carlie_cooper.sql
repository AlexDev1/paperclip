CREATE TABLE "communication_delivery_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"report_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"recipient_scope" text NOT NULL,
	"dedup_key" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"state" text DEFAULT 'pending' NOT NULL,
	"external_receipt" text,
	CONSTRAINT "communication_delivery_dedup_uq" UNIQUE("company_id","dedup_key"),
	CONSTRAINT "communication_delivery_state_check" CHECK ("communication_delivery_outbox"."state" in ('pending', 'leased', 'delivered', 'failed')),
	CONSTRAINT "communication_delivery_attempts_check" CHECK ("communication_delivery_outbox"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "communication_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"revision" integer NOT NULL,
	"mode" text NOT NULL,
	"settings" jsonb NOT NULL,
	"dictionary" jsonb NOT NULL,
	"instructions_hash" text NOT NULL,
	"created_by_agent_id" uuid,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "communication_policy_scope_revision_uq" UNIQUE("company_id","scope_type","scope_id","revision"),
	CONSTRAINT "communication_policy_scope_type_check" CHECK ("communication_policies"."scope_type" in ('company', 'project', 'role')),
	CONSTRAINT "communication_policy_scope_id_check" CHECK (length("communication_policies"."scope_id") > 0 and ("communication_policies"."scope_type" <> 'company' or "communication_policies"."scope_id" = "communication_policies"."company_id"::text)),
	CONSTRAINT "communication_policy_revision_check" CHECK ("communication_policies"."revision" > 0),
	CONSTRAINT "communication_policy_mode_check" CHECK ("communication_policies"."mode" in ('off', 'observe', 'enforce'))
);
--> statement-breakpoint
CREATE TABLE "communication_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"audience_hash" text NOT NULL,
	"logical_response_id" text NOT NULL,
	"revision" integer NOT NULL,
	"kind" text NOT NULL,
	"run_id" uuid,
	"contract_revision" integer,
	"template_version" integer NOT NULL,
	"input_chunks_json" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"html_asset_id" uuid,
	"fallback_markdown" text,
	"summary_text" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "communication_report_company_id_uq" UNIQUE("company_id","id"),
	CONSTRAINT "communication_report_response_revision_uq" UNIQUE("company_id","subject_kind","subject_id","logical_response_id","revision"),
	CONSTRAINT "communication_report_idempotency_uq" UNIQUE("company_id","subject_kind","subject_id","idempotency_key"),
	CONSTRAINT "communication_report_subject_kind_check" CHECK ("communication_reports"."subject_kind" in ('issue', 'conversation')),
	CONSTRAINT "communication_report_kind_check" CHECK ("communication_reports"."kind" in ('plan', 'progress', 'final')),
	CONSTRAINT "communication_report_state_check" CHECK ("communication_reports"."state" in ('queued', 'rendering', 'ready', 'published', 'retry_wait', 'failed', 'superseded')),
	CONSTRAINT "communication_report_revision_check" CHECK ("communication_reports"."revision" > 0 and "communication_reports"."template_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "work_contract_heads" (
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "work_contract_heads_company_id_issue_id_pk" PRIMARY KEY("company_id","issue_id")
);
--> statement-breakpoint
CREATE TABLE "work_contracts" (
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"source_revision" text NOT NULL,
	"policy_revision" integer NOT NULL,
	"plan_revision_id" uuid,
	"handoff_interaction_id" uuid,
	"body" jsonb NOT NULL,
	"decision" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"idempotency_key" text,
	"author_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_contracts_company_id_issue_id_revision_pk" PRIMARY KEY("company_id","issue_id","revision"),
	CONSTRAINT "work_contract_revision_check" CHECK ("work_contracts"."revision" > 0 and "work_contracts"."policy_revision" >= 0)
);
--> statement-breakpoint
ALTER TABLE "communication_delivery_outbox" ADD CONSTRAINT "communication_delivery_report_fk" FOREIGN KEY ("company_id","report_id") REFERENCES "public"."communication_reports"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communication_policies" ADD CONSTRAINT "communication_policies_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communication_reports" ADD CONSTRAINT "communication_reports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communication_reports" ADD CONSTRAINT "communication_reports_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "communication_reports" ADD CONSTRAINT "communication_reports_html_asset_id_assets_id_fk" FOREIGN KEY ("html_asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_contract_heads" ADD CONSTRAINT "work_contract_head_revision_fk" FOREIGN KEY ("company_id","issue_id","revision") REFERENCES "public"."work_contracts"("company_id","issue_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_contracts" ADD CONSTRAINT "work_contracts_plan_revision_id_document_revisions_id_fk" FOREIGN KEY ("plan_revision_id") REFERENCES "public"."document_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_contracts" ADD CONSTRAINT "work_contracts_handoff_interaction_id_issue_thread_interactions_id_fk" FOREIGN KEY ("handoff_interaction_id") REFERENCES "public"."issue_thread_interactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_contracts" ADD CONSTRAINT "work_contracts_author_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("author_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_contracts" ADD CONSTRAINT "work_contract_issue_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "communication_delivery_due_idx" ON "communication_delivery_outbox" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "communication_delivery_report_idx" ON "communication_delivery_outbox" USING btree ("company_id","report_id");--> statement-breakpoint
CREATE INDEX "communication_report_subject_created_idx" ON "communication_reports" USING btree ("company_id","subject_kind","subject_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "work_contract_issue_idempotency_uq" ON "work_contracts" USING btree ("company_id","issue_id","idempotency_key");