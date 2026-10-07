import { z } from "zod";
import { getDb } from "@/db/client";
import { verifyPostCallSignature } from "@/modules/elevenlabs/security";
import { importPostCall } from "@/modules/elevenlabs/service";
export const runtime = "nodejs";
export async function POST(request: Request) {
  const secret = process.env.ELEVENLABS_WEBHOOK_SECRET;
  if (!secret) return Response.json({ error: "unavailable" }, { status: 503 });
  // Preserve bytes for HMAC verification, with a hard cap even on chunked requests.
  const reader = request.body?.getReader();
  if (!reader) return Response.json({ error: "invalid_body" }, { status: 400 });
  const chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > 2 * 1024 * 1024) { await reader.cancel(); return Response.json({ error: "too_large" }, { status: 413 }); }
    chunks.push(value);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (!verifyPostCallSignature(body, request.headers.get("elevenlabs-signature"), secret)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const event = z.object({ type: z.string(), data: z.object({ conversation_id: z.string().regex(/^[A-Za-z0-9_-]{5,150}$/) }) })
    .safeParse((() => { try { return JSON.parse(body); } catch { return null; } })());
  if (!event.success) return Response.json({ error: "invalid_event" }, { status: 400 });
  if (event.data.type !== "post_call_transcription") return Response.json({ ok: true });
  try {
    const complete = await importPostCall(getDb(), event.data.data.conversation_id);
    return Response.json({ ok: complete }, { status: complete ? 200 : 503 });
  } catch { return Response.json({ error: "retry_later" }, { status: 503 }); }
}
