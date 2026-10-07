export async function readJson(request: Request, limit = 64 * 1024): Promise<unknown> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new Error("invalid_json");
  if (Number(request.headers.get("content-length")) > limit) throw new Error("body_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("invalid_json");
  const chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error("body_too_large"); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export function sameOrigin(request: Request) {
  const expected = process.env.AUTH_URL;
  if (!expected) return false;
  try { return request.headers.get("origin") === new URL(expected).origin; } catch { return false; }
}
