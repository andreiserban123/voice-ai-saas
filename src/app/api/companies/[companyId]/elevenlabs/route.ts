import { z } from "zod";
import { toolNames } from "@/modules/receptionist/names";
import { getDb } from "@/db/client";
import { getAuth } from "@/modules/auth/server";
import { AccessError, requireCompanyAccess } from "@/modules/auth/access";
import { readElevenLabsConfig, elevenSettingsSchema } from "@/modules/elevenlabs/config";
import { readJson, sameOrigin } from "@/modules/elevenlabs/http";
import { browserCall, configureElevenAgent, connectElevenPhone, disconnectElevenPhone, ElevenSetupError, finishBrowserCall, runBrowserTool, startBrowserCall } from "@/modules/elevenlabs/service";
import { ElevenLabsError, ElevenLabsModelUnavailableError, ElevenLabsVoice } from "@/providers/voice/elevenlabs";

export const runtime = "nodejs";
const providerId = z.string().regex(/^[A-Za-z0-9_-]{5,150}$/);
const inputSchema = z.discriminatedUnion("action", [
  elevenSettingsSchema.extend({ action: z.literal("configure") }).strict(),
  z.object({ action: z.literal("connect") }).strict(),
  z.object({ action: z.literal("start"), settings: elevenSettingsSchema.strict().optional() }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
  z.object({ action: z.literal("finish"), callId: z.uuid(), conversationId: providerId.optional() }).strict(),
  z.object({ action: z.literal("tool"), callId: z.uuid(), conversationId: providerId,
    name: z.enum(toolNames), invocationId: z.uuid(), arguments: z.unknown() }).strict(),
  z.object({ action: z.literal("refresh"), callId: z.uuid() }).strict(),
]);
function failure(error: unknown) {
  if (error instanceof AccessError) return Response.json({ error: "Acces neautorizat." }, { status: error.status });
  if (error instanceof ElevenSetupError) return Response.json({ error: error.message }, { status: 409 });
  if (error instanceof ElevenLabsModelUnavailableError) return Response.json({ error: error.message }, { status: 409 });
  if (error instanceof ElevenLabsError) return Response.json({ error: error.message }, { status: 502 });
  return Response.json({ error: "Operația nu a reușit. Verifică conexiunea și accesul contului ElevenLabs." }, { status: 502 });
}
export async function GET(request: Request, { params }: { params: Promise<{ companyId: string }> }) {
  try {
    await requireCompanyAccess(getAuth(), getDb(), request.headers, (await params).companyId, "owner");
    const config = readElevenLabsConfig().browser;
    if (!config) throw new ElevenSetupError("Configurează cheia ElevenLabs pe server.");
    const resource = new URL(request.url).searchParams.get("resource") ?? "voices";
    if (!["models", "voices"].includes(resource)) return Response.json({ error: "Resursă invalidă." }, { status: 400 });
    const provider = new ElevenLabsVoice(config.ELEVENLABS_API_KEY);
    const result = resource === "models" ? { models: await provider.models() } : { voices: await provider.voices() };
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}
export async function POST(request: Request, { params }: { params: Promise<{ companyId: string }> }) {
  if (!sameOrigin(request)) return Response.json({ error: "Origine neautorizată." }, { status: 403 });
  try {
    const access = await requireCompanyAccess(getAuth(), getDb(), request.headers, (await params).companyId, "owner");
    const raw = await readJson(request).catch(() => null), parsed = inputSchema.safeParse(raw);
    if (!parsed.success) return Response.json({ error: "Date invalide." }, { status: 400 });
    const input = parsed.data, db = getDb();
    switch (input.action) {
      case "configure": await configureElevenAgent(db, access.tenant, { voiceId: input.voiceId, llm: input.llm }); return Response.json({ ok: true });
      case "connect": return Response.json({ ok: true, phoneNumber: await connectElevenPhone(db, access.tenant) });
      case "disconnect": await disconnectElevenPhone(db, access.tenant); return Response.json({ ok: true });
      case "start": return Response.json(await startBrowserCall(db, access.tenant, input.settings), { headers: { "Cache-Control": "no-store" } });
      case "tool": return Response.json(await runBrowserTool(db, access.tenant, input));
      case "finish": return Response.json({ complete: await finishBrowserCall(db, access.tenant, input.callId, input.conversationId) });
      case "refresh": {
        const call = await browserCall(db, access.tenant, input.callId);
        if (!call.voiceSessionId) return Response.json({ complete: false });
        return Response.json({ complete: await finishBrowserCall(db, access.tenant, call.id, call.voiceSessionId) });
      }
    }
  } catch (error) { return failure(error); }
}
