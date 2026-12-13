import { z } from "zod";
import { toolNames } from "@/modules/receptionist/names";
import { getDb } from "@/db/client";
import { readElevenLabsConfig } from "@/modules/elevenlabs/config";
import { readJson } from "@/modules/elevenlabs/http";
import { equalToken, scopedToken } from "@/modules/elevenlabs/security";
import { runPhoneTool } from "@/modules/elevenlabs/service";
import { phoneToolInputSchema } from "@/modules/elevenlabs/tools";
export const runtime = "nodejs";
export async function POST(request: Request, { params }: { params: Promise<{ companyId: string; tool: string }> }) {
  const config = readElevenLabsConfig().phone, { companyId, tool } = await params;
  if (!config) return Response.json({ error: "unavailable" }, { status: 503 });
  if (!z.uuid().safeParse(companyId).success || !toolNames.some(name => name === tool) ||
    !equalToken(request.headers.get("x-pam-token") ?? "", scopedToken(config.AUTH_SECRET, `phone:${companyId}`)))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const input = phoneToolInputSchema.safeParse(await readJson(request).catch(() => null));
  if (!input.success) return Response.json({ error: "invalid_arguments" }, { status: 400 });
  try { return Response.json(await runPhoneTool(getDb(), companyId, input.data.conversation_id, tool, input.data.arguments, input.data.agent_turn)); }
  catch { return Response.json({ ok: false, error: "tool_unavailable", instruction: "Spune că solicitarea nu a fost salvată. Nu confirma salvarea." }, { status: 503 }); }
}
