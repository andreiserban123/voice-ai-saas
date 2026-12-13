import "server-only";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import type { ReceptionContext } from "@/modules/calls/repository";
import { buildInstructions, receptionistTools } from "@/modules/receptionist/conversation";
import { parseElevenModels } from "@/modules/elevenlabs/models";

export class ElevenLabsError extends Error {
  constructor(public readonly status: number) { super("Serviciul ElevenLabs nu este disponibil. Verifică accesul și creditul contului."); }
}
export class ElevenLabsModelUnavailableError extends Error {
  constructor() { super("Modelul ales nu mai este disponibil în ElevenLabs. Actualizează lista și alege un model disponibil."); }
}

// API errors deliberately omit response bodies: these can contain private prompts and credentials.
export class ElevenLabsVoice {
  readonly sdk: ElevenLabsClient;
  constructor(private readonly apiKey: string) { this.sdk = new ElevenLabsClient({ apiKey }); }
  private async request(path: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(`https://api.elevenlabs.io/v1/convai/${path}`, {
      method, headers: { "xi-api-key": this.apiKey, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000), cache: "no-store",
    });
    if (!response.ok) throw new ElevenLabsError(response.status);
    return await response.json();
  }
  async models() {
    const result = await this.request("llm/list", "GET");
    try { return parseElevenModels(result); }
    catch { throw new ElevenLabsError(502); }
  }
  async voices() {
    const [romanian, available] = await Promise.all([
      this.sdk.voices.search({ pageSize: 100, language: ["ro", "romanian"] }, { timeoutInSeconds: 20, maxRetries: 0 }),
      this.sdk.voices.search({ pageSize: 100 }, { timeoutInSeconds: 20, maxRetries: 0 }),
    ]);
    const voices = [...new Map([...romanian.voices, ...available.voices].map((voice) => [voice.voiceId, voice])).values()];
    return voices.map((voice) => ({ id: voice.voiceId, name: voice.name ?? voice.voiceId,
      language: voice.verifiedLanguages?.some((language) => language.language === "ro") ? "ro" : voice.labels?.language ?? "multilingv" })).sort((a, b) => {
      const romanian = (value: string) => ["ro", "romanian", "română"].includes(value.toLowerCase());
      return Number(romanian(b.language)) - Number(romanian(a.language));
    });
  }
  async configure(input: { id?: string | null; context: ReceptionContext; voiceId: string; llm: string;
    maxSeconds: number; maxCalls: number; phone?: { origin: string; token: string } }) {
    const models = await this.models();
    if (!models.some((model) => model.id === input.llm)) throw new ElevenLabsModelUnavailableError();
    const tools = receptionistTools.map((tool) => {
      const parameters: { type: string; properties: Record<string, unknown>; required: string[] } = { type: "object", properties: { ...tool.parameters.properties },
        required: ("required" in tool.parameters ? tool.parameters.required : []) ?? [] };
      // ElevenLabs JSON schema supports string enums only; require explicit confirmation in the backend.
      if (tool.name === "save_caller_intake") parameters.properties = {
        name: { type: "string", description: "Numele confirmat al apelantului" },
        phone: { type: "string", description: "Telefon confirmat în format internațional E.164" },
        issue: { type: "string", description: "Motivul apelului confirmat de apelant" },
        confirmedByCaller: { type: "boolean", description: "True numai după confirmarea explicită a datelor de către apelant" },
      };
      if (!input.phone) return { type: "client", name: tool.name, description: tool.description, parameters, expects_response: true };
      return { type: "webhook", name: tool.name, description: tool.description, response_timeout_secs: 20,
        api_schema: { url: `${input.phone.origin}/api/voice/elevenlabs/tools/${input.context.company.id}/${tool.name}`,
          method: "POST", request_headers: { "X-Pam-Token": input.phone.token },
          request_body_schema: { type: "object", required: ["conversation_id", "agent_turn", "arguments"], properties: {
            conversation_id: { type: "string", dynamic_variable: "system__conversation_id" },
            agent_turn: { type: "integer", dynamic_variable: "system__agent_turns" }, arguments: parameters,
          } } } };
    });
    const body = { name: `Pam · ${input.context.company.name} · ${input.phone ? "telefon" : "browser"}`,
      conversation_config: {
        agent: { language: "ro", first_message: `${input.context.agent.greeting.replace(/Sunt Pam\.\s*$/i, "").trim()} Sunt Pam, un asistent virtual AI. Discuția se transcrie pentru firmă. Cu ce vă pot ajuta?`,
          prompt: { prompt: buildInstructions(input.context), llm: input.llm, temperature: 0.3, timezone: input.context.company.timezone, tools } },
        tts: { voice_id: input.voiceId, model_id: "eleven_flash_v2_5" },
        conversation: { max_duration_seconds: input.maxSeconds, client_events: ["audio", "interruption", "user_transcript", "agent_response", "client_tool_call"] },
      }, platform_settings: { auth: { enable_auth: true }, summary_language: "ro",
        call_limits: { agent_concurrency_limit: input.maxCalls, bursting_enabled: false },
        privacy: { record_voice: false } },
    };
    const result = input.id ? await this.request(`agents/${encodeURIComponent(input.id)}`, "PATCH", body)
      : await this.request("agents/create", "POST", body);
    if (typeof result.agent_id !== "string") throw new Error("ElevenLabs nu a returnat identificatorul agentului.");
    return result.agent_id;
  }
  token(agentId: string) { return this.sdk.conversationalAi.conversations.getWebrtcToken({ agentId }, { timeoutInSeconds: 20, maxRetries: 0 }); }
  conversation(id: string) { return this.sdk.conversationalAi.conversations.get(id, {}, { timeoutInSeconds: 20, maxRetries: 0 }); }
  async connectNumber(input: { phoneNumber: string; sid: string; token: string; agentId: string; existingId?: string | null }) {
    // Resolve by number even when a saved ID exists: the configured Twilio number may have changed.
    // This also recovers an import whose response was lost before the database commit.
    const numbers = await this.sdk.conversationalAi.phoneNumbers.list({}, { timeoutInSeconds: 20, maxRetries: 0 });
    const existing = numbers.find((number) => number.phoneNumber === input.phoneNumber);
    let phoneNumberId: string;
    if (existing) {
      if (existing.provider !== "twilio") throw new Error("Numărul nu folosește integrarea Twilio.");
      if (existing.assignedAgent?.agentId && existing.assignedAgent?.agentId !== input.agentId) throw new Error("Numărul este deja atribuit altui agent ElevenLabs.");
      await this.sdk.conversationalAi.phoneNumbers.update(existing.phoneNumberId, { agentId: input.agentId }, { timeoutInSeconds: 20, maxRetries: 0 });
      phoneNumberId = existing.phoneNumberId;
    } else {
      const result = await this.sdk.conversationalAi.phoneNumbers.create({ provider: "twilio", label: "Pam", phoneNumber: input.phoneNumber,
        sid: input.sid, token: input.token, agentId: input.agentId, enableSms: false }, { timeoutInSeconds: 20, maxRetries: 0 });
      phoneNumberId = result.phoneNumberId;
    }
    const previous = numbers.find((number) => number.phoneNumberId === input.existingId);
    if (previous && previous.phoneNumberId !== phoneNumberId && previous.assignedAgent?.agentId === input.agentId)
      await this.disconnectNumber(previous.phoneNumberId, input.agentId);
    return phoneNumberId;
  }
  async disconnectNumber(phoneNumberId: string, agentId: string) {
    const phone = await this.sdk.conversationalAi.phoneNumbers.get(phoneNumberId, { timeoutInSeconds: 20, maxRetries: 0 });
    if (!phone.assignedAgent) return; // A previous attempt may have already removed the assignment.
    if (phone.assignedAgent.agentId !== agentId) throw new Error("Numărul este deja atribuit altui agent ElevenLabs.");
    // The API accepts null to clear the assignment; the SDK's input type omits null.
    const updated = await this.request(`phone-numbers/${encodeURIComponent(phoneNumberId)}`, "PATCH", { agent_id: null });
    if (updated.assigned_agent) throw new Error("Recepția telefonică nu a putut fi dezactivată.");
  }
}
