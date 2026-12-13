import { createHmac } from "node:crypto";
import type { Appointment, Result } from "@/providers/calendar/port";

export function changeCode(item: Appointment) {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("Missing authentication secret");
  const mac = createHmac("sha256", secret).update(JSON.stringify(["booking", item.id, item.startsAt, item.phone])).digest();
  return String(mac.readUIntBE(0, 6) % 10_000_000_000).padStart(10, "0");
}

export async function notifyBooking(result: Result, company: string, operation: "create" | "move" | "cancel") {
  if (!result.ok || result.replay || !result.appointment.email) return false;
  const item = result.appointment;
  const label = { create: "confirmată", move: "reprogramată", cancel: "anulată" }[operation];
  try {
    const { sendEmail } = await import("@/runtime/mail");
    await sendEmail({ to: result.appointment.email, subject: `Programare ${label}`,
      text: `${company}\nProgramare ${label} pentru ${item.day}, ora locală ${item.time}.` +
        (operation === "cancel" ? "" : `\nCod pentru modificare sau anulare: ${changeCode(item)}`) });
    return true;
  } catch {
    // A mail failure must never trigger a second booking.
    return false;
  }
}
