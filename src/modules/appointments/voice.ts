import { createSchema, clock, slot, date } from "./schemas";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { calls } from "@/db/schema";
import { phoneNumberSchema } from "@/lib/validation";
import { calendarFor } from "@/providers/calendar";
import type { Result } from "@/providers/calendar/port";
import type { CallDatabase, ReceptionContext, StoredCall } from "@/modules/calls/repository";
import { changeCode, notifyBooking } from "./notifications";

const text = (description: string) => ({ type: "string", description });
const service = { serviceId: text("ID exact din calendar_services"), staffId: text("ID personal, numai dacă apare în catalog") };
const day = text("Data locală YYYY-MM-DD"), time = text("Ora locală HH:MM din calendar_slots");
const phone = text("Telefon confirmat în format internațional E.164");
const confirmedByCaller = { type: "boolean", description: "True numai după acord explicit pentru această operație" };
function tool(name: string, description: string, properties: Record<string, object>, optional: string[] = []) {
  return { name, description, parameters: { type: "object", properties, additionalProperties: false,
    required: Object.keys(properties).filter(key => !optional.includes(key)) } };
}
export const calendarTools = [
  tool("calendar_services", "Lista serviciilor și personalului disponibil pentru programări.", {}),
  tool("calendar_slots", "Ore libere pentru serviciul și data alese.", { ...service, day }, ["staffId"]),
  tool("calendar_create", "Rezervă doar după confirmarea explicită a datelor.",
    { ...service, day, time, name: text("Nume complet"), phone, email: text("Adresă opțională confirmată pentru mesaj"), confirmedByCaller }, ["staffId", "email"]),
  tool("calendar_change", "Anulează sau mută o programare verificată prin codul primit pe e-mail.",
    { operation: { type: "string", enum: ["move", "cancel"] }, phone, code: text("Codul de 10 cifre din e-mail"),
      originalDay: day, day, time, confirmedByCaller }, ["day", "time"]),
];

const changeSchema = z.object({ operation: z.enum(["move","cancel"]), phone: phoneNumberSchema,
  code: z.string().regex(/^\d{10}$/), originalDay: date, day: date.optional(), time: clock.optional(),
  confirmedByCaller: z.literal(true) }).strict();
const invalid = { ok: false, error: "invalid_or_unconfirmed" } as const;

export async function calendarTool(db: CallDatabase, call: StoredCall, context: ReceptionContext,
  request: { name: string; arguments: unknown; invocationId: string }) {
  const calendar = await calendarFor(db, { companyId: call.companyId });
  if (!calendar) return { ok: false, error: "calendar_unavailable" };
  const args = request.arguments;
  let result: Result;
  let operation: "create" | "move" | "cancel";
  if (request.name === "calendar_services") {
    const services = await calendar.getServices();
    return { ok: true, today: new Date().toLocaleDateString("sv-SE", { timeZone: context.company.timezone }),
      services: await Promise.all(services.map(async item => ({ ...item, staff: await calendar.getStaff(item.id) }))) };
  }
  if (request.name === "calendar_slots") {
    const input = slot.safeParse(args);
    if (!input.success || !(await calendar.getServices()).some(s => s.id === input.data.serviceId)) return invalid;
    return { ok: true, slots: await calendar.getAvailability(input.data) };
  }
  if (request.name === "calendar_create") {
    const input = createSchema.extend({ confirmedByCaller: z.literal(true) }).safeParse(args);
    if (!input.success || !(await calendar.getServices()).some(s => s.id === input.data.serviceId)) return invalid;
    operation = "create";
    result = await calendar.createAppointment({ ...input.data, callId: call.id, idempotencyKey: call.id + ":" + request.invocationId });
  } else {
    const input = changeSchema.safeParse(args);
    if (!input.success) return invalid;
    const data = input.data;
    const item = (await calendar.listAppointments(data.originalDay)).find(a =>
      a.status === "confirmed" && a.email && a.phone === data.phone && changeCode(a) === data.code);
    if (!item) return { ok: false, error: "verification_failed" };
    operation = data.operation;
    const current = { id: item.id, expectedStart: item.startsAt };
    if (operation === "cancel") result = await calendar.cancelAppointment(current);
    else if (data.day && data.time) result = await calendar.rescheduleAppointment({ ...current, day: data.day, time: data.time });
    else return invalid;
  }
  if (!result.ok) return result;
  if (operation === "create" && !result.replay) {
    const item = result.appointment;
    await db.update(calls).set({ callerName: item.name, callerPhone: item.phone, appointmentOutcome: "booked",
      issue: `Programare · ${item.day} ${item.time}`, updatedAt: new Date() })
      .where(and(eq(calls.companyId, call.companyId), eq(calls.id, call.id)));
  }
  const emailSent = await notifyBooking(result, context.company.name, operation);
  const { day, time, status } = result.appointment;
  return { ok: true, day, time, status, emailSent };
}
