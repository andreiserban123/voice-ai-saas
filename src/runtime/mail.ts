import { z } from "zod";
import nodemailer from "nodemailer";

export const smtpSchema = z.object({
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  SMTP_SECURE: z.enum(["true", "false"]).default("false"),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.email(),
});

let transport: ReturnType<typeof nodemailer.createTransport> | undefined;

export async function sendEmail(message: { to: string; subject: string; text: string }) {
  const env = smtpSchema.parse(process.env);
  if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) throw new Error("Incomplete SMTP settings");
  transport ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE === "true",
    // Require STARTTLS for remote SMTP when implicit TLS isn't selected.
    requireTLS: !["localhost", "127.0.0.1", "::1"].includes(env.SMTP_HOST) && env.SMTP_SECURE !== "true",
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
    connectionTimeout: 10_000,
    socketTimeout: 15_000,
  });
  await transport.sendMail({ ...message, from: { name: "Pam.ai", address: env.SMTP_FROM } });
}
