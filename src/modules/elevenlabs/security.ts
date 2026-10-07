import { createHmac, timingSafeEqual } from "node:crypto";

export function scopedToken(secret: string, scope: string) {
  return createHmac("sha256", secret).update(`pam:elevenlabs:v1:${scope}`).digest("hex");
}
export function equalToken(actual: string, expected: string) {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function browserIdentity(secret: string, companyId: string, callId: string) {
  return `${callId}:${scopedToken(secret, `browser:${companyId}:${callId}`)}`;
}
export function verifyPostCallSignature(body: string, signature: string | null, secret: string, now = Date.now()) {
  if (!signature) return false;
  const parts = signature.split(",").map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith("t="));
  if (timestamps.length !== 1 || !timestamps[0] || !/^t=\d+$/.test(timestamps[0])) return false;
  const timestamp = timestamps[0].slice(2);
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return parts.some((part) => /^v0=[a-f0-9]{64}$/.test(part) && equalToken(part.slice(3), expected));
}
