import "server-only";
import { randomUUID } from "node:crypto";
import { and, count, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { ElevenLabs } from "@elevenlabs/elevenlabs-js";
import { agentConfigurations, calls, elevenlabsAgents, phoneConfigurations } from "@/db/schema";
import type { TenantContext } from "@/lib/validation";
import { appendTranscript, finishCall, receptionContext, type CallDatabase, type StoredCall } from "@/modules/calls/repository";
import { executeReceptionistTool } from "@/modules/receptionist/conversation";
import { ElevenLabsVoice } from "@/providers/voice/elevenlabs";
import { elevenSettingsSchema, readElevenLabsConfig } from "./config";
import { browserIdentity, scopedToken } from "./security";
import { phoneToolInvocationId } from "./tools";

export class ElevenSetupError extends Error {}
function configured() {
  const config = readElevenLabsConfig();
  if (!config.browser) throw new ElevenSetupError("Configurează cheia ElevenLabs pe server pentru testul vocal.");
  return { ...config, browser: config.browser, provider: new ElevenLabsVoice(config.browser.ELEVENLABS_API_KEY) };
}
export async function getElevenAgent(db: CallDatabase, tenant: TenantContext) {
  const [agent] = await db.select().from(elevenlabsAgents).where(eq(elevenlabsAgents.companyId, tenant.companyId));
  return agent ?? null;
}
export async function configureElevenAgent(db: CallDatabase, tenant: TenantContext, input: unknown) {
  const settings = elevenSettingsSchema.parse(input), { provider, browser, phone } = configured();
  const context = await receptionContext(db, tenant, true);
  if (!context) throw new ElevenSetupError("Salvează mai întâi informațiile firmei de mai jos.");
  // Serializes provisioning so double-clicks cannot create two company agents.
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`eleven-agent:${tenant.companyId}`}))`);
    const [existing] = await tx.select().from(elevenlabsAgents).where(eq(elevenlabsAgents.companyId, tenant.companyId));
    const browserAgentId = await provider.configure({ id: existing?.browserAgentId, context, ...settings,
      maxSeconds: browser.VOICE_MAX_SECONDS, maxCalls: browser.VOICE_MAX_CALLS });
    if (existing?.phoneAgentId && phone) await provider.configure({ id: existing.phoneAgentId, context, ...settings,
      maxSeconds: browser.VOICE_MAX_SECONDS, maxCalls: browser.VOICE_MAX_CALLS,
      phone: { origin: new URL(phone.VOICE_PUBLIC_URL).origin, token: scopedToken(phone.AUTH_SECRET, `phone:${tenant.companyId}`) } });
    await tx.insert(elevenlabsAgents).values({ companyId: tenant.companyId, ...settings, browserAgentId })
      .onConflictDoUpdate({ target: elevenlabsAgents.companyId, set: { ...settings, browserAgentId, updatedAt: new Date() } });
    return browserAgentId;
  });
}
export async function connectElevenPhone(db: CallDatabase, tenant: TenantContext) {
  const { phone, provider } = configured();
  if (!phone) throw new ElevenSetupError("Configurează Twilio, adresa publică HTTPS și webhookul ElevenLabs înainte de conectarea telefonului.");
  const context = await receptionContext(db, tenant, true);
  if (!context) throw new ElevenSetupError("Salvează mai întâi informațiile firmei.");
  // Commit the agent identity before importing the number; retrying an uncertain import must reuse it.
  const phoneAgentId = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`eleven-agent:${tenant.companyId}`}))`);
    const [existing] = await tx.select().from(elevenlabsAgents).where(eq(elevenlabsAgents.companyId, tenant.companyId));
    if (!existing?.browserAgentId) throw new ElevenSetupError("Configurează mai întâi agentul ElevenLabs.");
    const id = await provider.configure({ id: existing.phoneAgentId, context, voiceId: existing.voiceId, llm: existing.llm,
      maxSeconds: phone.VOICE_MAX_SECONDS, maxCalls: phone.VOICE_MAX_CALLS,
      phone: { origin: new URL(phone.VOICE_PUBLIC_URL).origin, token: scopedToken(phone.AUTH_SECRET, `phone:${tenant.companyId}`) } });
    await tx.update(elevenlabsAgents).set({ phoneAgentId: id, updatedAt: new Date() }).where(eq(elevenlabsAgents.companyId, tenant.companyId));
    return id;
  });
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('pam-phone-settings'))`);
    const [existing] = await tx.select().from(elevenlabsAgents).where(eq(elevenlabsAgents.companyId, tenant.companyId));
    const [assigned] = await tx.select().from(phoneConfigurations).where(eq(phoneConfigurations.phoneNumber, phone.TWILIO_PHONE_NUMBER));
    if (assigned && assigned.companyId !== tenant.companyId) throw new ElevenSetupError("Numărul de test este deja asociat altei firme.");
    const phoneNumberId = await provider.connectNumber({ existingId: existing?.phoneNumberId, agentId: phoneAgentId,
      phoneNumber: phone.TWILIO_PHONE_NUMBER, sid: phone.TWILIO_ACCOUNT_SID, token: phone.TWILIO_AUTH_TOKEN });
    await tx.update(phoneConfigurations).set({ enabled: false, updatedAt: new Date() }).where(eq(phoneConfigurations.companyId, tenant.companyId));
    await tx.insert(phoneConfigurations).values({ companyId: tenant.companyId, provider: "elevenlabs",
      providerAccountId: phoneAgentId, phoneNumber: phone.TWILIO_PHONE_NUMBER, credentialReference: "env:ELEVENLABS_API_KEY", enabled: true })
      .onConflictDoUpdate({ target: phoneConfigurations.phoneNumber, set: { provider: "elevenlabs", providerAccountId: phoneAgentId,
        credentialReference: "env:ELEVENLABS_API_KEY", enabled: true, updatedAt: new Date() } });
    await tx.update(elevenlabsAgents).set({ phoneNumberId, updatedAt: new Date() }).where(eq(elevenlabsAgents.companyId, tenant.companyId));
    await tx.update(agentConfigurations).set({ voiceProvider: "elevenlabs", enabled: true, updatedAt: new Date() })
      .where(eq(agentConfigurations.companyId, tenant.companyId));
    return phone.TWILIO_PHONE_NUMBER;
  });
}

export async function disconnectElevenPhone(db: CallDatabase, tenant: TenantContext) {
  const { provider } = configured();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('pam-phone-settings'))`);
    const [agent] = await tx.select().from(elevenlabsAgents).where(eq(elevenlabsAgents.companyId, tenant.companyId));
    if (!agent?.phoneAgentId || !agent.phoneNumberId) throw new ElevenSetupError("Firma nu are un număr ElevenLabs conectat.");
    // Only report success locally after the provider has stopped routing new calls to Pam.
    await provider.disconnectNumber(agent.phoneNumberId, agent.phoneAgentId);
    await tx.update(phoneConfigurations).set({ enabled: false, updatedAt: new Date() }).where(and(
      eq(phoneConfigurations.companyId, tenant.companyId), eq(phoneConfigurations.provider, "elevenlabs"),
    ));
    await tx.update(agentConfigurations).set({ enabled: false, updatedAt: new Date() }).where(and(
      eq(agentConfigurations.companyId, tenant.companyId), eq(agentConfigurations.voiceProvider, "elevenlabs"),
    ));
    // Retain provider IDs so reconnects and final webhooks for existing calls still work.
  });
}

export async function startBrowserCall(db: CallDatabase, tenant: TenantContext, settings?: { voiceId: string; llm: string }) {
  const { browser, provider } = configured();
  const agent = settings ?? await getElevenAgent(db, tenant);
  if (!agent) throw new ElevenSetupError("Alege o voce și un model conversațional.");
  // Refresh business information before every preview, including an existing phone agent.
  const browserAgentId = await configureElevenAgent(db, tenant, agent);
  const callId = randomUUID();
  const call = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('pam-eleven-browser-calls'))`);
    const now = new Date();
    await tx.update(calls).set({ status: "failed", endedAt: now, updatedAt: now, summary: "Test vocal întrerupt; sesiunea a expirat." })
      .where(and(eq(calls.telephonyProvider, "browser"), inArray(calls.status, ["ringing", "active"]),
        lt(calls.startedAt, new Date(now.getTime() - (browser.VOICE_MAX_SECONDS + 120) * 1000))));
    const [active] = await tx.select({ total: count() }).from(calls).where(and(eq(calls.telephonyProvider, "browser"), inArray(calls.status, ["ringing", "active"])));
    if (active && active.total >= browser.VOICE_MAX_CALLS) throw new ElevenSetupError("Sunt prea multe teste vocale active. Încheie un test și încearcă din nou.");
    const [phone] = await tx.insert(phoneConfigurations).values({ companyId: tenant.companyId, provider: "browser",
      providerAccountId: tenant.companyId, phoneNumber: `browser:${tenant.companyId}`, credentialReference: "env:ELEVENLABS_API_KEY" })
      .onConflictDoUpdate({ target: phoneConfigurations.phoneNumber, set: { updatedAt: now } }).returning();
    if (!phone) throw new Error("Browser configuration unavailable");
    const [created] = await tx.insert(calls).values({ id: callId, companyId: tenant.companyId, phoneConfigurationId: phone.id,
      telephonyProvider: "browser", providerAccountId: browserAgentId, providerCallId: callId,
      voiceProvider: "elevenlabs", status: "active", startedAt: now, answeredAt: now }).returning();
    if (!created) throw new Error("Browser call unavailable");
    return created;
  });
  try {
    const { token } = await provider.token(browserAgentId);
    return { callId, token, userId: browserIdentity(browser.AUTH_SECRET, tenant.companyId, callId), maxSeconds: browser.VOICE_MAX_SECONDS };
  } catch (error) { await finishCall(db, call, "failed"); throw error; }
}
export async function browserCall(db: CallDatabase, tenant: TenantContext, callId: string) {
  const [call] = await db.select().from(calls).where(and(eq(calls.companyId, tenant.companyId), eq(calls.id, callId),
    eq(calls.telephonyProvider, "browser"), eq(calls.voiceProvider, "elevenlabs")));
  if (!call) throw new ElevenSetupError("Conversația nu a fost găsită.");
  return call;
}
export function verifyBrowserConversation(call: StoredCall, conversation: ElevenLabs.GetConversationResponseModel, secret: string) {
  return conversation.agentId === call.providerAccountId && conversation.userId === browserIdentity(secret, call.companyId, call.id)
    && (!call.voiceSessionId || call.voiceSessionId === conversation.conversationId);
}
async function bindConversation(db: CallDatabase, call: StoredCall, conversationId: string) {
  const [updated] = await db.update(calls).set({ voiceSessionId: conversationId, updatedAt: new Date() }).where(and(
    eq(calls.companyId, call.companyId), eq(calls.id, call.id), or(sql`${calls.voiceSessionId} is null`, eq(calls.voiceSessionId, conversationId)),
  )).returning();
  if (!updated) throw new ElevenSetupError("Conversația nu corespunde testului vocal.");
  return updated;
}
export async function runBrowserTool(db: CallDatabase, tenant: TenantContext, input: {
  callId: string; conversationId: string; name: string; invocationId: string; arguments: unknown;
}) {
  const { browser, provider } = configured();
  let call = await browserCall(db, tenant, input.callId);
  if (call.status !== "active" || Date.now() - call.startedAt.getTime() > (browser.VOICE_MAX_SECONDS + 120) * 1000)
    return { ok: false, error: "call_not_active" };
  const conversation = await provider.conversation(input.conversationId);
  if (!["initiated", "in-progress"].includes(conversation.status)) return { ok: false, error: "call_not_active" };
  if (!verifyBrowserConversation(call, conversation, browser.AUTH_SECRET)) throw new ElevenSetupError("Conversația nu corespunde testului vocal.");
  call = await bindConversation(db, call, input.conversationId);
  const context = await receptionContext(db, tenant, true);
  if (!context) return { ok: false, error: "business_unavailable" };
  return executeReceptionistTool(db, call, context, { ...input, arguments: input.arguments });
}
async function storeTranscript(db: CallDatabase, call: StoredCall, conversation: ElevenLabs.GetConversationResponseModel) {
  // Only import provider transcripts once final, so interrupted/revised turns cannot become stale entries.
  if (!["done", "failed"].includes(conversation.status)) return false;
  for (const [index, turn] of conversation.transcript.entries()) {
    if (!turn.message || !["user", "agent"].includes(turn.role)) continue;
    await appendTranscript(db, call, { itemId: `${conversation.conversationId}:${index}`,
      speaker: turn.role === "user" ? "caller" : "agent", text: turn.message, offsetMs: Math.max(0, Math.round(turn.timeInCallSecs * 1000)) });
  }
  await finishCall(db, call, conversation.status === "failed" ? "failed" : "completed", Math.max(0, Math.round(conversation.metadata.callDurationSecs)));
  return true;
}
export async function finishBrowserCall(db: CallDatabase, tenant: TenantContext, callId: string, conversationId?: string) {
  const { browser, provider } = configured();
  let call = await browserCall(db, tenant, callId);
  if (!conversationId) {
    if (call.voiceSessionId) throw new ElevenSetupError("Conversația a început deja.");
    await finishCall(db, call, "failed"); return true;
  }
  const conversation = await provider.conversation(conversationId);
  if (!verifyBrowserConversation(call, conversation, browser.AUTH_SECRET)) throw new ElevenSetupError("Conversația nu corespunde testului vocal.");
  call = await bindConversation(db, call, conversationId);
  return storeTranscript(db, call, conversation);
}
async function phoneCall(db: CallDatabase, companyId: string, conversation: ElevenLabs.GetConversationResponseModel, requireEnabled = false) {
  const phone = conversation.metadata.phoneCall;
  if (!phone || phone.type !== "twilio" || phone.direction !== "inbound") throw new ElevenSetupError("Apel telefonic invalid.");
  const agent = await getElevenAgent(db, { companyId });
  if (agent?.phoneAgentId !== conversation.agentId) throw new ElevenSetupError("Apelul nu aparține firmei.");
  const [config] = await db.select().from(phoneConfigurations).where(and(eq(phoneConfigurations.companyId, companyId),
    eq(phoneConfigurations.provider, "elevenlabs"), eq(phoneConfigurations.phoneNumber, phone.agentNumber), eq(phoneConfigurations.providerAccountId, conversation.agentId)));
  // A retired number can still deliver a final webhook after switching to a new number.
  // Active tools must use the current, enabled assignment; history uses the verified agent and number.
  if (!config || (requireEnabled && (!config.enabled || agent.phoneNumberId !== phone.phoneNumberId)))
    throw new ElevenSetupError("Numărul telefonic nu aparține firmei.");
  const startedAt = new Date(conversation.metadata.startTimeUnixSecs * 1000);
  await db.insert(calls).values({ companyId, phoneConfigurationId: config.id, telephonyProvider: "elevenlabs",
    providerAccountId: conversation.agentId, providerCallId: phone.callSid, voiceProvider: "elevenlabs", voiceSessionId: conversation.conversationId,
    callerPhone: phone.externalNumber, status: "active", startedAt, answeredAt: startedAt }).onConflictDoNothing();
  const [call] = await db.select().from(calls).where(and(eq(calls.companyId, companyId), eq(calls.telephonyProvider, "elevenlabs"),
    eq(calls.providerAccountId, conversation.agentId), eq(calls.providerCallId, phone.callSid), eq(calls.voiceSessionId, conversation.conversationId)));
  if (!call) throw new ElevenSetupError("Apelul nu a putut fi asociat.");
  return call;
}
export async function runPhoneTool(db: CallDatabase, companyId: string, conversationId: string, name: string, args: unknown, agentTurn: number) {
  const { provider } = configured();
  const conversation = await provider.conversation(conversationId);
  if (!["initiated", "in-progress"].includes(conversation.status)) return { ok: false, error: "call_not_active" };
  const call = await phoneCall(db, companyId, conversation, true);
  const context = await receptionContext(db, { companyId }, true);
  if (!context) return { ok: false, error: "business_unavailable" };
  const invocationId = phoneToolInvocationId(conversationId, agentTurn, name, args);
  return executeReceptionistTool(db, call, context, { name, invocationId, arguments: args });
}
export async function importPostCall(db: CallDatabase, conversationId: string) {
  const { provider, browser } = configured();
  const conversation = await provider.conversation(conversationId);
  const [agent] = await db.select().from(elevenlabsAgents).where(or(eq(elevenlabsAgents.browserAgentId, conversation.agentId), eq(elevenlabsAgents.phoneAgentId, conversation.agentId)));
  // Workspace webhooks also deliver other applications' agents.
  if (!agent) return true;
  let call: StoredCall;
  if (conversation.agentId === agent.browserAgentId) {
    const callId = conversation.userId?.split(":")[0];
    if (!callId || !/^[0-9a-f-]{36}$/.test(callId)) throw new ElevenSetupError("Identificator de conversație invalid.");
    call = await browserCall(db, { companyId: agent.companyId }, callId);
    if (!verifyBrowserConversation(call, conversation, browser.AUTH_SECRET)) throw new ElevenSetupError("Conversație invalidă.");
    call = await bindConversation(db, call, conversationId);
  } else call = await phoneCall(db, agent.companyId, conversation);
  return storeTranscript(db, call, conversation);
}
