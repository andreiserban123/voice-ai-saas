import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import type { ElevenLabs } from "@elevenlabs/elevenlabs-js";
import { readElevenLabsConfig, elevenSettingsSchema } from "../src/modules/elevenlabs/config";
import { browserIdentity, equalToken, scopedToken, verifyPostCallSignature } from "../src/modules/elevenlabs/security";
import { readJson, sameOrigin } from "../src/modules/elevenlabs/http";
import { phoneToolInputSchema, phoneToolInvocationId } from "../src/modules/elevenlabs/tools";
import { verifyBrowserConversation } from "../src/modules/elevenlabs/service";
import { ElevenLabsError, ElevenLabsModelUnavailableError, ElevenLabsVoice } from "../src/providers/voice/elevenlabs";
import type { ReceptionContext, StoredCall } from "../src/modules/calls/repository";

const secret = "test-secret-".repeat(4);
const browserEnv = { ELEVENLABS_API_KEY: "fake-key", AUTH_SECRET: secret };
test("browser needs no OpenAI, Twilio or public webhook; phone requires complete integration", () => {
  const config = readElevenLabsConfig(browserEnv);
  assert.ok(config.browser); assert.equal(config.phone, null);
  assert.ok(config.phoneMissing.includes("ELEVENLABS_WEBHOOK_SECRET"));
  const phone = { ...browserEnv, TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "fake", TWILIO_PHONE_NUMBER: "+40722123456",
    VOICE_PUBLIC_URL: "https://pam.example.test", ELEVENLABS_WEBHOOK_SECRET: "whsec_fake" };
  assert.ok(readElevenLabsConfig(phone).phone);
  for (const url of ["http://pam.example.test", "https://pam.example.test/path", "https://user:pass@pam.example.test", "https://pam.example.test?x=1"]) {
    assert.equal(readElevenLabsConfig({ ...phone, VOICE_PUBLIC_URL: url }).phone, null);
  }
});
test("missing, empty or malformed public origin does not block the browser demo", () => {
  const env = { ...browserEnv, TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "fake",
    TWILIO_PHONE_NUMBER: "+40722123456", ELEVENLABS_WEBHOOK_SECRET: "whsec_fake" };
  for (const origin of [undefined, "", " ", "not-a-url", "https://", "https://[invalid"]) {
    const config = readElevenLabsConfig({ ...env, VOICE_PUBLIC_URL: origin });
    assert.ok(config.browser);
    assert.equal(config.phone, null);
    assert.deepEqual(config.phoneMissing, ["VOICE_PUBLIC_URL"]);
  }
});
test("post-call HMAC accepts authentic Romanian JSON, rejects tampering, old and future signatures", () => {
  const body = JSON.stringify({ type: "post_call_transcription", text: "Bună ziua, Ștefan!" });
  const now = 1_800_000_000_000, timestamp = now / 1000;
  const sign = (time: number) => `t=${time},v0=${createHmac("sha256", secret).update(`${time}.${body}`).digest("hex")}`;
  assert.ok(verifyPostCallSignature(body, sign(timestamp), secret, now));
  assert.ok(verifyPostCallSignature(body, `${sign(timestamp)},v0=${"0".repeat(64)}`, secret, now));
  assert.equal(verifyPostCallSignature(`${body} `, sign(timestamp), secret, now), false);
  assert.equal(verifyPostCallSignature(body, sign(timestamp - 301), secret, now), false);
  assert.equal(verifyPostCallSignature(body, sign(timestamp + 301), secret, now), false);
  assert.equal(verifyPostCallSignature(body, `${sign(timestamp)},t=${timestamp}`, secret, now), false);
  assert.equal(verifyPostCallSignature(body, null, secret, now), false);
  assert.equal(verifyPostCallSignature(body, sign(timestamp), "wrong-secret", now), false);
});
test("conversation binding rejects another company, call, agent, and a second session", () => {
  const companyId = randomUUID(), callId = randomUUID();
  const call = { id: callId, companyId, providerAccountId: "agent_test", voiceSessionId: null } as StoredCall;
  const conversation = { conversationId: "conv_test", agentId: "agent_test", userId: browserIdentity(secret, companyId, callId) } as ElevenLabs.GetConversationResponseModel;
  assert.ok(verifyBrowserConversation(call, conversation, secret));
  for (const altered of [ { userId: browserIdentity(secret, randomUUID(), callId) }, { userId: browserIdentity(secret, companyId, randomUUID()) },
    { agentId: "agent_other" }, { userId: callId } ]) assert.equal(verifyBrowserConversation(call, { ...conversation, ...altered }, secret), false);
  assert.equal(verifyBrowserConversation({ ...call, voiceSessionId: "conv_other" }, conversation, secret), false);
  assert.ok(verifyBrowserConversation({ ...call, voiceSessionId: "conv_test" }, conversation, secret));
  assert.equal(equalToken(scopedToken(secret, `phone:${companyId}`), scopedToken(secret, `phone:${randomUUID()}`)), false);
  assert.equal(equalToken("", scopedToken(secret, companyId)), false);
});
test("authenticated actions require configured origin; request body is bounded including chunked input", async () => {
  const previous = process.env.AUTH_URL; process.env.AUTH_URL = "http://localhost:3000";
  try {
    assert.ok(sameOrigin(new Request("http://localhost:3000/api", { headers: { origin: "http://localhost:3000" } })));
    assert.equal(sameOrigin(new Request("http://localhost:3000/api", { headers: { origin: "https://evil.test" } })), false);
    assert.equal(sameOrigin(new Request("http://localhost:3000/api")), false);
    assert.deepEqual(await readJson(new Request("http://localhost/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"ok":true}' })), { ok: true });
    await assert.rejects(readJson(new Request("http://localhost/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"long":"aaaaaaaa"}' }), 8), /body_too_large/);
    await assert.rejects(readJson(new Request("http://localhost/api", { method: "POST", body: "bad" })), /invalid_json/);
  } finally { if (previous === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = previous; }
});
const context = { company: { id: randomUUID(), name: "Cabinet Ștefan", timezone: "Europe/Bucharest" },
  agent: { greeting: "Bună ziua!", instructions: "Preia solicitările." }, hours: [], questions: [], services: [] } as unknown as ReceptionContext;
test("model catalogue comes from the authenticated provider API and accepts newly introduced IDs", async () => {
  const previousFetch = globalThis.fetch;
  let configuredModel: string | undefined;
  globalThis.fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get("xi-api-key"), "fake-key");
    if (String(url) === "https://api.elevenlabs.io/v1/convai/llm/list") {
      assert.equal(init?.method, "GET"); assert.equal(init?.cache, "no-store"); assert.equal(init?.body, undefined);
      return Response.json({ llms: [
        { llm: "future-provider-model-123", new_capability: true },
        { llm: "legacy-model", deprecation_info: { is_deprecated: true, replacement_model: "future-provider-model-123" } },
      ] });
    }
    configuredModel = JSON.parse(String(init?.body)).conversation_config.agent.prompt.llm;
    return Response.json({ agent_id: "agent_test" });
  };
  try {
    const provider = new ElevenLabsVoice("fake-key");
    assert.deepEqual(await provider.models(), [
      { id: "future-provider-model-123", deprecated: false, replacementModel: null },
      { id: "legacy-model", deprecated: true, replacementModel: "future-provider-model-123" },
    ]);
    const settings = elevenSettingsSchema.parse({ voiceId: "voice_test_id", llm: "future-provider-model-123" });
    assert.equal(elevenSettingsSchema.safeParse({ voiceId: "voice_test_id", llm: "" }).success, false);
    assert.equal(elevenSettingsSchema.safeParse({ voiceId: "voice_test_id" }).success, false);
    await provider.configure({ context, ...settings, maxCalls: 3, maxSeconds: 600 });
    assert.equal(configuredModel, "future-provider-model-123");
  } finally { globalThis.fetch = previousFetch; }
});
test("unlisted models and catalogue failures cannot configure an agent or use a static fallback", async () => {
  const previousFetch = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method !== "GET") writes++;
    assert.ok(String(url).endsWith("/llm/list"));
    return Response.json({ llms: [{ llm: "available-model" }] });
  };
  const settings = { context, voiceId: "voice_test_id", llm: "unavailable-model", maxCalls: 3, maxSeconds: 600 };
  try {
    const provider = new ElevenLabsVoice("fake-key");
    await assert.rejects(provider.configure(settings), ElevenLabsModelUnavailableError);
    globalThis.fetch = async () => Response.json({ llms: [] });
    assert.deepEqual(await provider.models(), []);
    await assert.rejects(provider.configure(settings), ElevenLabsModelUnavailableError);
    globalThis.fetch = async () => new Response("private-provider-error", { status: 503 });
    await assert.rejects(provider.configure(settings), ElevenLabsError);
    globalThis.fetch = async () => Response.json({ unexpected: "payload" });
    await assert.rejects(provider.models(), (error: unknown) => error instanceof ElevenLabsError && error.status === 502);
    assert.equal(writes, 0);
  } finally { globalThis.fetch = previousFetch; }
});
test("provider config uses private Romanian agents and phone tools bind the conversation outside the LLM", async () => {
  const previousFetch = globalThis.fetch;
  const requests: { url: string; method?: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get("xi-api-key"), "fake-key");
    if (String(url).endsWith("/llm/list")) return Response.json({ llms: [{ llm: "gemini-2.5-flash" }] });
    requests.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
    return Response.json({ agent_id: "agent_test" });
  };
  try {
    const provider = new ElevenLabsVoice("fake-key"), settings = { context, voiceId: "voice_test_id", llm: "gemini-2.5-flash", maxCalls: 3, maxSeconds: 600 };
    await provider.configure(settings);
    await provider.configure({ ...settings, id: "agent_test", phone: { origin: "https://pam.example.test", token: "private-company-token" } });
    assert.equal(requests[0]?.method, "POST"); assert.equal(requests[1]?.method, "PATCH");
    const browser = requests[0]!.body as { conversation_config: { agent: { language: string; first_message: string; prompt: { tools: { type: string; expects_response: boolean }[] } } }; platform_settings: { auth: { enable_auth: boolean } } };
    assert.equal(browser.conversation_config.agent.language, "ro");
    assert.match(browser.conversation_config.agent.first_message, /asistent virtual AI/);
    assert.equal(browser.platform_settings.auth.enable_auth, true);
    assert.ok(browser.conversation_config.agent.prompt.tools.every((tool) => tool.type === "client" && tool.expects_response));
    const phone = requests[1]!.body as { conversation_config: { agent: { prompt: { tools: { type: string; api_schema: { url: string; request_headers: Record<string, string>; request_body_schema: { required: string[]; properties: { conversation_id: { dynamic_variable: string }; agent_turn: { dynamic_variable: string } } } } }[] } } } };
    for (const tool of phone.conversation_config.agent.prompt.tools) {
      assert.equal(tool.type, "webhook"); assert.ok(tool.api_schema.url.includes(context.company.id));
      assert.equal(tool.api_schema.request_headers["X-Pam-Token"], "private-company-token");
      assert.equal(tool.api_schema.request_body_schema.properties.conversation_id.dynamic_variable, "system__conversation_id");
      assert.equal(tool.api_schema.request_body_schema.properties.agent_turn.dynamic_variable, "system__agent_turns");
      assert.ok(tool.api_schema.request_body_schema.required.includes("agent_turn"));
    }
    globalThis.fetch = async () => new Response("private-prompt fake-key", { status: 401 });
    await assert.rejects(provider.configure(settings), (error: unknown) => error instanceof ElevenLabsError && error.status === 401 && !error.message.includes("fake-key"));
  } finally { globalThis.fetch = previousFetch; }
});

test("phone tool keys distinguish later confirmations and retain identity across retries", () => {
  const args = { name: "Ana", phone: "+40722123456", issue: "Consultație", confirmedByCaller: true };
  const first = phoneToolInvocationId("conv_test", 5, "save_caller_intake", args);
  assert.notEqual(first, phoneToolInvocationId("conv_test", 9, "save_caller_intake", args));
  assert.equal(first, phoneToolInvocationId("conv_test", 5, "save_caller_intake", { ...args }));
  assert.equal(first, phoneToolInvocationId("conv_test", 5, "save_caller_intake", Object.fromEntries(Object.entries(args).reverse())));
  for (const agent_turn of [5, "5"]) assert.equal(phoneToolInputSchema.parse({ conversation_id: "conv_test", agent_turn, arguments: args }).agent_turn, 5);
  for (const agent_turn of [undefined, null, "", true, -1, 1.5, "NaN"])
    assert.equal(phoneToolInputSchema.safeParse({ conversation_id: "conv_test", agent_turn, arguments: args }).success, false);
});

test("phone provisioning selects the configured number, retires the old number and safely retries", async () => {
  const previousFetch = globalThis.fetch;
  type NumberRecord = { provider: string; phone_number: string; phone_number_id: string; label: string; assigned_agent?: { agent_id: string; agent_name: string } };
  const numbers: NumberRecord[] = [{ provider: "twilio", phone_number: "+40722111111", phone_number_id: "old_number", label: "Pam",
    assigned_agent: { agent_id: "agent_test", agent_name: "Pam" } }];
  const writes: { id: string; agent: unknown }[] = [];
  let imports = 0, rejectDisconnect = false;
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path.endsWith("/phone-numbers") && init?.method === "GET") return Response.json(numbers);
    if (path.endsWith("/phone-numbers") && init?.method === "POST") {
      imports++;
      numbers.push({ provider: "twilio", phone_number: body.phone_number, phone_number_id: "new_number", label: "Pam",
        assigned_agent: { agent_id: body.agent_id, agent_name: "Pam" } });
      return Response.json({ phone_number_id: "new_number" });
    }
    const phone = numbers.find((number) => path.endsWith(`/${number.phone_number_id}`));
    assert.ok(phone, `Unexpected request: ${path}`);
    if (init?.method === "GET") return Response.json(phone);
    assert.equal(init?.method, "PATCH");
    if (rejectDisconnect && body.agent_id === null) return new Response("unavailable", { status: 503 });
    writes.push({ id: phone.phone_number_id, agent: body.agent_id });
    phone.assigned_agent = body.agent_id === null ? undefined : { agent_id: body.agent_id, agent_name: "Pam" };
    return Response.json(phone);
  };
  try {
    const provider = new ElevenLabsVoice("fake-key");
    const input = { existingId: "old_number", phoneNumber: "+40722222222", sid: "fake-sid", token: "fake-token", agentId: "agent_test" };
    rejectDisconnect = true;
    await assert.rejects(provider.connectNumber(input));
    assert.equal(imports, 1);
    rejectDisconnect = false;
    assert.equal(await provider.connectNumber(input), "new_number");
    assert.equal(imports, 1, "Retry reuses the newly imported number even while the database still holds the old ID");
    assert.equal(numbers[0]!.assigned_agent, undefined);
    assert.equal(numbers[1]!.assigned_agent?.agent_id, "agent_test");
    assert.equal(writes.some((write) => write.id === "old_number" && write.agent === "agent_test"), false);
    await provider.disconnectNumber("new_number", "agent_test");
    assert.equal(numbers[1]!.assigned_agent, undefined);
    const count = writes.length;
    await provider.disconnectNumber("new_number", "agent_test");
    assert.equal(writes.length, count, "Disconnect retries are idempotent");
    assert.equal(await provider.connectNumber({ ...input, existingId: "new_number" }), "new_number");
    assert.equal(imports, 1, "Reactivation does not import a second number");
    numbers[1]!.assigned_agent = { agent_id: "agent_other", agent_name: "Other" };
    const beforeConflict = writes.length;
    await assert.rejects(provider.connectNumber({ ...input, existingId: "new_number" }), /altui agent/);
    await assert.rejects(provider.disconnectNumber("new_number", "agent_test"), /altui agent/);
    assert.equal(writes.length, beforeConflict, "A saved ID must not bypass ownership checks");
  } finally { globalThis.fetch = previousFetch; }
});

test("unconfirmed or invalid caller details never reach the database", async () => {
  const { executeReceptionistTool } = await import("../src/modules/receptionist/conversation");
  const blockedDb = new Proxy({}, { get() { throw new Error("Unexpected database access"); } }) as Parameters<typeof executeReceptionistTool>[0];
  const call = { companyId: context.company.id } as StoredCall;
  for (const args of [
    { name: "Ana", phone: "+40722123456", issue: "Consultație", confirmedByCaller: false },
    { name: "Ana", phone: "+40722123456", issue: "Consultație" },
    { name: "Ana", phone: "0722123456", issue: "Consultație", confirmedByCaller: true },
    { name: "Ana", phone: "+40722123456", issue: "Consultație", confirmedByCaller: true, companyId: randomUUID() },
  ]) assert.equal((await executeReceptionistTool(blockedDb, call, context, { name: "save_caller_intake", invocationId: randomUUID(), arguments: args })).ok, false);
  const info = await executeReceptionistTool(blockedDb, call, context, { name: "business_information", invocationId: randomUUID(), arguments: {} });
  assert.equal(info.ok, true); assert.ok("information" in info); assert.equal(info.information?.name, "Cabinet Ștefan");
});
test("public routes reject forged browser actions and webhook calls before accessing tenants", async () => {
  const { POST: browserPost } = await import("../src/app/api/companies/[companyId]/elevenlabs/route");
  const { POST: webhookPost } = await import("../src/app/api/voice/elevenlabs/post-call/route");
  const response = await browserPost(new Request("http://localhost/api", { method: "POST", body: '{"action":"start"}' }), { params: Promise.resolve({ companyId: randomUUID() }) });
  assert.equal(response.status, 403);
  const previous = process.env.ELEVENLABS_WEBHOOK_SECRET; process.env.ELEVENLABS_WEBHOOK_SECRET = secret;
  try {
    const unsigned = await webhookPost(new Request("http://localhost/api", { method: "POST", body: '{"type":"post_call_transcription","data":{"conversation_id":"conv_test"}}' }));
    assert.equal(unsigned.status, 401);
  } finally { if (previous === undefined) delete process.env.ELEVENLABS_WEBHOOK_SECRET; else process.env.ELEVENLABS_WEBHOOK_SECRET = previous; }
});
