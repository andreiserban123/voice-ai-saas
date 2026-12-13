import type { TenantContext } from "@/lib/validation";

export type CalendarScope = { tenant: TenantContext; timezone: string; connectionId?: string };
export type Service = { id: string; name: string; durationMinutes: number };
export type Staff = { id: string; name: string };
/** Day and time are wall-clock values in the tenant timezone. IDs are opaque. */
export type Slot = { serviceId: string; staffId?: string; day: string; time: string };
export type Contact = { name: string; phone: string; email?: string };
export type Appointment = Slot & Contact & {
  id: string; status: "confirmed" | "cancelled"; startsAt: Date; endsAt: Date;
};
export type Create = Slot & Contact & { idempotencyKey: string; callId?: string };
export type Change = { id: string; expectedStart: Date };
export type Result = { ok: true; appointment: Appointment; replay?: boolean }
  | { ok: false; error: "unavailable" | "not_found" | "conflict" | "unsupported" };

export interface CalendarProvider {
  readonly name: string;
  getServices(): Promise<Service[]>;
  getStaff(serviceId: string): Promise<Staff[]>;
  getAvailability(query: Omit<Slot, "time">): Promise<Slot[]>;
  listAppointments(day: string): Promise<Appointment[]>;
  findAppointment(id: string): Promise<Appointment | null>;
  /** Recheck availability atomically. Retries must return the original booking. */
  createAppointment(input: Create): Promise<Result>;
  rescheduleAppointment(input: Change & Pick<Slot, "day" | "time">): Promise<Result>;
  cancelAppointment(input: Change): Promise<Result>;
}
