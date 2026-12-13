# ElevenLabs reception

Pam supports Romanian ElevenAgents alongside the existing OpenAI SIP flow. The owner can configure the agent and start a microphone conversation at `/dashboard/settings?company=<company UUID>`. The browser agent is private; the API key remains on the server. The conversational model list loads automatically from ElevenLabs’ authenticated `GET /v1/convai/llm/list` endpoint, using the models available to the workspace. Model IDs are not restricted to a bundled SDK enum; new provider models appear without a code change. The saved selection is retained, models marked for deprecation are labelled, and a removed model must be replaced explicitly. Speech uses ElevenLabs Flash v2.5 with language `ro`. Load the account's voices to select one; Romanian voices appear first when available. Native Romanian voices may need to be added to the ElevenLabs account library first.

## Browser preview

Run `npm run elevenlabs:check` after configuring the local environment to check model and voice availability. This only reads the catalogues. Agent write access and microphone audio are tested separately in the dashboard.

1. Retain the existing authentication, SMTP and PostgreSQL configuration. Add `ELEVENLABS_API_KEY` to `.env.local` and restart the server. Never use a `NEXT_PUBLIC_` variable for this key.
2. Run `npm run db:migrate` to create `elevenlabs_agents`, then `npm run dev`.
3. Sign in as an owner and save the business greeting, hours, service and FAQs in reception settings.
4. Load voices, choose a voice and a conversational model from the automatically loaded ElevenLabs catalogue, configure the agent, then start the voice test. Use “Actualizează modelele” to refresh or retry a failed catalogue request. Permit microphone access. Use the exact `AUTH_URL` origin; browsers require HTTPS or localhost for microphone access.
5. Ask about the business and provide a name, international contact number and reason for calling. Pam recites the details and requests explicit confirmation before saving them.
6. End the conversation. The server fetches the final transcript from ElevenLabs and shows the call in the existing dashboard. Analysis can take a few seconds; use “Actualizează istoricul” if processing takes longer.

Preview calls use ElevenLabs credits. They do not require OpenAI credentials, Twilio credentials or a public callback. `VOICE_MAX_SECONDS` (default 600) and `VOICE_MAX_CALLS` (default 3) limit duration and concurrency. A tab closed before final transcript sync needs the post-call webhook for reliable completion; stale browser sessions are marked failed when a subsequent test starts. Recordings are disabled; transcripts are retained.

The server checks the selected model against a fresh ElevenLabs catalogue before creating or updating an agent. A catalogue error prevents configuration and offers retry; there is no static fallback list or silent model substitution.

Browser client tools execute through an owner-authenticated, same-origin server endpoint. A server-derived identity binds each provider conversation to its company and call. The server verifies the provider's agent and identity before storing any tool result or transcript. The browser's live captions are display-only.

## Native Twilio number

Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` and the public HTTPS origin `VOICE_PUBLIC_URL` in `.env.local`. Use a purchased Twilio number supporting incoming calls. In ElevenAgents workspace settings, enable a **post-call transcription** webhook at:

```text
https://your-public-host/api/voice/elevenlabs/post-call
```

Copy its signing secret into `ELEVENLABS_WEBHOOK_SECRET`, enable webhook retries, and restart the server. Do not enable audio webhook delivery for this endpoint. This workspace setup is manual because it affects all agents in the account.

Click “Conectează numărul Twilio” in reception settings. This imports/assigns the number to the company's phone agent and allows ElevenLabs to configure Twilio's inbound routing. The number switches to native ElevenLabs handling; the old OpenAI SIP callback is not used for this number. Provisioning checks the existing company assignment and rejects claiming another company's number. It reuses existing provider agents and imported numbers on retries.

If `TWILIO_PHONE_NUMBER` changes, “Actualizează conexiunea telefonică” resolves the new number by its actual phone number, connects it, and removes Pam's assignment from the old number. A saved provider ID never overrides the configured number or another agent's assignment. Final transcripts from calls on the old number can still arrive after the switch.

Use “Dezactivează recepția” to remove the number's agent assignment in ElevenLabs and disable the local reception. The number stays imported and the agent IDs are retained for reconnection and final transcripts. Browser previews remain available. Deactivation needs ElevenLabs access, but does not depend on loading the model catalogue or having a complete Twilio configuration. If ElevenLabs rejects deactivation, the UI reports an error and the local reception remains enabled. To reactivate, click “Conectează numărul Twilio”.

Browser and phone use separate agents: authenticated browser client tools work locally, while phone webhook tools require public HTTPS. Both use the same business data and selected voice/model. Saving business settings or updating the agent refreshes both agents. Missing ElevenLabs access after saving produces an explicit message that the local data saved but the remote agent did not update.

Phone tools authenticate using a company-scoped server token and verify conversation metadata via ElevenLabs. Tenant selection never comes from model-generated arguments. Active tools require incoming Twilio conversations matching the stored agent, current provider number ID and enabled business phone number. Each tool webhook includes `agent_turn`, populated by ElevenLabs' [system dynamic variable `system__agent_turns`](https://elevenlabs.io/docs/eleven-agents/customization/personalization/dynamic-variables). Deduplication includes that turn and normalized arguments, so a later confirmed correction can restore earlier values while retries keep their original identity. After deploying this change to an already provisioned phone agent, click “Actualizează agentul” to add the required webhook field before testing calls.

Post-call webhooks verify the raw-body HMAC with a five-minute timestamp tolerance and import transcripts idempotently. History accepts previously configured numbers belonging to the verified agent, including disabled numbers. Other workspace agents and outbound initiation-failure events are ignored. Incoming calls without any tool invocation are created when the post-call transcript arrives.

Bookings and human transfers remain unavailable; the agent offers to save a callback request. OpenAI SIP code and configuration remain available for existing OpenAI phone assignments.

## Verification

```sh
npm run elevenlabs:test
npm run elevenlabs:db:test
npm run intake:test
npm run typecheck
npm run lint
npm run build
```

The ElevenLabs tests use fake provider responses and require no external credentials, database or credits. They check dynamic catalogue loading, adoption of new provider model IDs, rejection of removed models and catalogue failures, company/call binding, raw HMAC verification, payload limits, private Romanian agent configuration, phone tool dynamic variables, caller confirmation and rejection before database access. `npm run voice:test`, `npm run auth:test` and `npm run db:test` additionally require accessible local PostgreSQL (the voice protocol tests also open loopback sockets).

`npm run elevenlabs:db:test` also requires the migrated local PostgreSQL database. It uses simulated ElevenLabs responses and rolls back all fixtures. It checks repeated confirmed corrections, delayed retries, deactivation failures, tenant isolation, reconnection to a different number, and final transcripts for retired numbers.

A successful build or fake-provider test does not verify live microphone audio, native Twilio routing, provider account permissions or credit. Validate those through the UI and a real incoming call after deployment. Apply the checked-in migration before opening reception settings.

Official references: [List LLMs](https://elevenlabs.io/docs/eleven-agents/api-reference/llm/list), [ElevenAgents overview](https://elevenlabs.io/docs/eleven-agents/overview), [native Twilio integration](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/native-integration), [webhook tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools), [post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks).
