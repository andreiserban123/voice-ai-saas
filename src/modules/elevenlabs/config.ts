import { z } from "zod";
import { elevenModelIdSchema } from "./models";

const publicOrigin = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
});
const browserSchema = z.object({
  ELEVENLABS_API_KEY: z.string().min(1), AUTH_SECRET: z.string().min(32),
  VOICE_MAX_CALLS: z.coerce.number().int().min(1).max(20).default(3),
  VOICE_MAX_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),
});
const phoneSchema = browserSchema.extend({
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-fA-F]{32}$/), TWILIO_AUTH_TOKEN: z.string().min(1),
  TWILIO_PHONE_NUMBER: z.string().regex(/^\+[1-9]\d{7,14}$/), VOICE_PUBLIC_URL: publicOrigin,
  ELEVENLABS_WEBHOOK_SECRET: z.string().min(1),
});
export function readElevenLabsConfig(env: Record<string, string | undefined> = process.env) {
  const browser = browserSchema.safeParse(env), phone = phoneSchema.safeParse(env);
  return { browser: browser.success ? browser.data : null, phone: phone.success ? phone.data : null,
    phoneMissing: phone.success ? [] : [...new Set(phone.error.issues.map((issue) => String(issue.path[0])))] };
}
export const elevenSettingsSchema = z.object({
  voiceId: z.string().trim().regex(/^[A-Za-z0-9_-]{10,100}$/),
  llm: elevenModelIdSchema,
});
