CREATE TABLE "elevenlabs_agents" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"browser_agent_id" text,
	"phone_agent_id" text,
	"phone_number_id" text,
	"voice_id" text NOT NULL,
	"llm" text DEFAULT 'gemini-2.5-flash' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "elevenlabs_agents_browser_agent_id_unique" UNIQUE("browser_agent_id"),
	CONSTRAINT "elevenlabs_agents_phone_agent_id_unique" UNIQUE("phone_agent_id"),
	CONSTRAINT "elevenlabs_agents_phone_number_id_unique" UNIQUE("phone_number_id")
);
--> statement-breakpoint
ALTER TABLE "elevenlabs_agents" ADD CONSTRAINT "elevenlabs_agents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;