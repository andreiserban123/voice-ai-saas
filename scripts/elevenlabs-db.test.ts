import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadEnvConfig } from "@next/env";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import type { ElevenLabs } from "@elevenlabs/elevenlabs-js";
import * as schema from "../src/db/schema";
import type { CallDatabase } from "../src/modules/calls/repository";
import { connectElevenPhone, disconnectElevenPhone, importPostCall, runPhoneTool } from "../src/modules/elevenlabs/service";
import { saveReceptionSettings } from "../src/modules/companies/reception";
import { ElevenLabsVoice } from "../src/providers/voice/elevenlabs";

loadEnvConfig(process.cwd(), true);

test("ElevenLabs phone lifecycle and confirmed corrections in PostgreSQL", async (t) => {
  const url = new URL(process.env.DATABASE_URL ?? "http://missing");
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname === "/voice_ai_saas",
  "elevenlabs:db:test requires the local voice_ai_saas database with migrations applied");
  const pool = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 5000 });
  const runId = randomUUID(), companyId = randomUUID(), otherCompanyId = randomUUID();
  const phoneAgentId = `agent_${runId}`, browserAgentId = `browser_${runId}`, oldNumberId = `old_${runId}`, newNumberId = `new_${runId}`;
  const oldNumber = `+40${BigInt(`0x${runId.replaceAll("-", "").slice(0, 10)}`).toString().padStart(13, "0")}`;
  const newNumber = `${oldNumber.slice(0, -1)}${(Number(oldNumber.at(-1)) + 1) % 10}`;
  const env = { ELEVENLABS_API_KEY: "test-only", AUTH_SECRET: "test-secret-".repeat(4), TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "test-only", TWILIO_PHONE_NUMBER: newNumber, VOICE_PUBLIC_URL: "https://pam.example.test",
    ELEVENLABS_WEBHOOK_SECRET: "test-only", VOICE_MAX_CALLS: "3", VOICE_MAX_SECONDS: "600" };
  const previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let disconnectFails = false, disconnects = 0;
  const conversation = { agentId: phoneAgentId, conversationId: `conv_${runId}`, status: "in-progress", transcript: [],
    metadata: { startTimeUnixSecs: Math.floor(Date.now() / 1000), callDurationSecs: 30,
      phoneCall: { type: "twilio", direction: "inbound", phoneNumberId: oldNumberId, agentNumber: oldNumber,
        externalNumber: "+40722123456", callSid: `CA${runId.replaceAll("-", "")}` } },
  } as unknown as ElevenLabs.GetConversationResponseModel;
  t.mock.method(ElevenLabsVoice.prototype, "conversation", async () => conversation);
  t.mock.method(ElevenLabsVoice.prototype, "configure", async () => phoneAgentId);
  t.mock.method(ElevenLabsVoice.prototype, "connectNumber", async (input: Parameters<ElevenLabsVoice["connectNumber"]>[0]) => {
    assert.equal(input.phoneNumber, newNumber);
    assert.equal(input.existingId, oldNumberId);
    return newNumberId;
  });
  t.mock.method(ElevenLabsVoice.prototype, "disconnectNumber", async (id: string, agentId: string) => {
    assert.ok([oldNumberId, newNumberId].includes(id)); assert.equal(agentId, phoneAgentId);
    if (disconnectFails) throw new Error("Simulated provider failure");
    disconnects++;
  });
  const rollback = new Error("Roll back test fixtures");
  try {
    await assert.rejects(drizzle(pool, { schema }).transaction(async (tx) => {
      const db = tx as unknown as CallDatabase;
      await tx.insert(schema.companies).values([
        { id: companyId, name: "Test ElevenLabs", slug: `eleven-${runId}` },
        { id: otherCompanyId, name: "Other", slug: `other-eleven-${runId}` },
      ]);
      await tx.insert(schema.agentConfigurations).values([companyId, otherCompanyId].map((id) => ({
        companyId: id, greeting: "Bună ziua", instructions: "Preia solicitări", model: "test", voice: "test", voiceProvider: "elevenlabs", enabled: true,
      })));
      await tx.insert(schema.elevenlabsAgents).values({ companyId, browserAgentId, phoneAgentId, phoneNumberId: oldNumberId, voiceId: "test_voice_id" });
      await tx.insert(schema.phoneConfigurations).values([
        { companyId, provider: "elevenlabs", providerAccountId: phoneAgentId, phoneNumber: oldNumber, credentialReference: "test-only", enabled: true },
        { companyId: otherCompanyId, provider: "elevenlabs", providerAccountId: `other_${runId}`, phoneNumber: `other:${runId}`, credentialReference: "test-only", enabled: true },
        { companyId, provider: "browser", providerAccountId: browserAgentId, phoneNumber: `browser:${companyId}`, credentialReference: "test-only" },
      ]);
      const agent = async () => (await tx.select().from(schema.agentConfigurations).where(eq(schema.agentConfigurations.companyId, companyId)))[0]!;
      const phones = () => tx.select().from(schema.phoneConfigurations).where(eq(schema.phoneConfigurations.companyId, companyId));
      const storedCall = async () => (await tx.select().from(schema.calls).where(eq(schema.calls.companyId, companyId)))[0]!;
      const args = (issue: string) => ({ name: "Ana", phone: "+40722123456", issue, confirmedByCaller: true });
      const tool = (turn: number, issue: string) => runPhoneTool(db, companyId, conversation.conversationId, "save_caller_intake", args(issue), turn);

      await t.test("A → B → A confirmations persist A, and delayed retries cannot overwrite it", async () => {
        assert.equal((await tool(5, "Consultație")).ok, true);
        assert.equal((await tool(8, "Control")).ok, true);
        assert.equal((await storedCall()).issue, "Control");
        assert.equal((await tool(11, "Consultație")).ok, true);
        assert.equal((await storedCall()).issue, "Consultație");
        assert.equal((await tool(8, "Control")).ok, true);
        assert.equal((await tool(11, "Consultație")).ok, true);
        assert.equal((await storedCall()).issue, "Consultație");
        assert.equal((await tx.select().from(schema.providerEvents).where(eq(schema.providerEvents.companyId, companyId))).length, 3);
      });
      await t.test("provider failure leaves the local reception enabled", async () => {
        disconnectFails = true;
        await assert.rejects(disconnectElevenPhone(db, { companyId }), /Simulated provider failure/);
        assert.equal((await agent()).enabled, true);
        assert.equal((await phones()).find((phone) => phone.provider === "elevenlabs")!.enabled, true);
        disconnectFails = false;
      });
      await t.test("disconnect stops phone tools, preserves browser and provider identities, and isolates tenants", async () => {
        await disconnectElevenPhone(db, { companyId });
        assert.equal(disconnects, 1);
        assert.equal((await agent()).enabled, false);
        assert.equal((await phones()).find((phone) => phone.provider === "elevenlabs")!.enabled, false);
        const [identities] = await tx.select().from(schema.elevenlabsAgents).where(eq(schema.elevenlabsAgents.companyId, companyId));
        assert.equal(identities!.browserAgentId, browserAgentId);
        assert.equal(identities!.phoneNumberId, oldNumberId);
        assert.equal((await tx.select().from(schema.agentConfigurations).where(eq(schema.agentConfigurations.companyId, otherCompanyId)))[0]!.enabled, true);
        assert.equal((await tx.select().from(schema.phoneConfigurations).where(eq(schema.phoneConfigurations.companyId, otherCompanyId)))[0]!.enabled, true);
        await assert.rejects(tool(12, "Control"), /Numărul telefonic nu aparține/);
      });
      await t.test("saving business settings does not reactivate a disconnected reception", async () => {
        await saveReceptionSettings(db, { companyId }, { greeting: "Salut", instructions: "Preia solicitări", opensAt: "09:00", closesAt: "17:00",
          weekdays: [1], serviceName: "Consultație", durationMinutes: 30, faqs: [{ question: "Program?", answer: "Luni" }], enabled: true });
        assert.equal((await agent()).enabled, false);
        assert.equal((await phones()).find((phone) => phone.provider === "elevenlabs")!.enabled, false);
      });
      await t.test("reconnect stores the new provider ID and enables only the new number", async () => {
        assert.equal(await connectElevenPhone(db, { companyId }), newNumber);
        assert.equal((await agent()).enabled, true);
        const currentPhones = await phones();
        assert.equal(currentPhones.find((phone) => phone.phoneNumber === oldNumber)!.enabled, false);
        assert.equal(currentPhones.find((phone) => phone.phoneNumber === newNumber)!.enabled, true);
        assert.equal((await tx.select().from(schema.elevenlabsAgents).where(eq(schema.elevenlabsAgents.companyId, companyId)))[0]!.phoneNumberId, newNumberId);
      });
      await t.test("a final webhook for the retired number still imports its transcript", async () => {
        conversation.status = "done";
        conversation.transcript = [{ role: "user", message: "Mulțumesc", timeInCallSecs: 25 }] as ElevenLabs.GetConversationResponseModel["transcript"];
        assert.equal(await importPostCall(db, conversation.conversationId), true);
        assert.equal((await storedCall()).status, "completed");
        assert.equal((await tx.select().from(schema.transcriptEntries).where(eq(schema.transcriptEntries.companyId, companyId)))[0]!.text, "Mulțumesc");
      });
      await t.test("disconnect remains available with missing Twilio setup", async () => {
        delete process.env.TWILIO_AUTH_TOKEN;
        await disconnectElevenPhone(db, { companyId });
        assert.equal((await agent()).enabled, false);
        assert.equal((await phones()).filter((phone) => phone.enabled).length, 0);
      });
      throw rollback;
    }), (error: unknown) => error === rollback);
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await pool.end();
  }
});
