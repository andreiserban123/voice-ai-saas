import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { appointments, calendarConnections, services } from "@/db/schema";
import type { CallDatabase } from "@/modules/calls/repository";
import type { Appointment, CalendarProvider, CalendarScope, Change, Create, Result, Slot } from "./port";

type Reader = Pick<CallDatabase, "execute">;
type Row = typeof appointments.$inferSelect;
const unavailable = { ok: false, error: "unavailable" } as const;

export function localDay(date: Date, timeZone: string) {
  return date.toLocaleDateString("sv-SE", { timeZone });
}

export class InternalCalendar implements CalendarProvider {
  readonly name = "internal";
  private readonly companyId: string;
  constructor(private db: CallDatabase, private scope: CalendarScope) {
    this.companyId = scope.tenant.companyId;
  }
  getServices() {
    return this.db.select({ id: services.id, name: services.name, durationMinutes: services.durationMinutes })
      .from(services).where(and(eq(services.companyId, this.companyId), eq(services.active, true)));
  }
  async getStaff() { return []; }

  private view(row: Row): Appointment {
    const timeZone = this.scope.timezone;
    return { id: row.id, serviceId: row.serviceId, name: row.callerName, phone: row.callerPhone,
      email: typeof row.details.email === "string" ? row.details.email : undefined,
      startsAt: row.startsAt, endsAt: row.endsAt, day: localDay(row.startsAt, timeZone),
      time: row.startsAt.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }),
      status: row.status === "cancelled" ? "cancelled" : "confirmed" };
  }
  private owned() {
    return and(eq(appointments.companyId, this.companyId),
      sql`${appointments.status} in ('confirmed','cancelled')`,
      sql`${appointments.calendarConnectionId} in (select id from calendar_connections where company_id = ${this.companyId} and provider = 'internal')`);
  }
  async listAppointments(day: string) {
    const rows = await this.db.select().from(appointments).where(and(this.owned(),
      sql`(${appointments.startsAt} at time zone ${this.scope.timezone})::date = ${day}::date`)).orderBy(appointments.startsAt);
    return rows.map(row => this.view(row));
  }
  async findAppointment(id: string) {
    const [row] = await this.db.select().from(appointments).where(and(this.owned(), eq(appointments.id, id)));
    return row ? this.view(row) : null;
  }

  private async slots(db: Reader, { day, serviceId, staffId }: Omit<Slot, "time">, ignore?: string) {
    if (staffId) return [];
    const zone = this.scope.timezone;
    const result = await db.execute<{ clock: string; start_at: string; end_at: string; name: string }>(sql`
      with windows as (
        select s.name, make_interval(mins => s.duration_minutes) as duration,
          ${day}::date + h.opens_at as opening, ${day}::date + h.closes_at as closing
        from services s join business_hours h on h.company_id = s.company_id
        where s.company_id = ${this.companyId} and s.id = ${serviceId} and s.active
        and h.weekday = extract(isodow from ${day}::date)
      ), slots as (
        select name, duration, t, t at time zone ${zone} as instant from windows
        cross join lateral generate_series(opening, closing-duration, duration) t
      )
      select distinct to_char(t,'HH24:MI') as clock, instant as start_at, instant+duration as end_at, name
      from slots where instant > clock_timestamp()
        and instant at time zone ${zone} = t and (instant+duration) at time zone ${zone} = t+duration
        and not exists (select 1 from appointments a where a.company_id = ${this.companyId}
          and a.status in ('pending','confirmed') and a.id is distinct from ${ignore ?? null}::uuid
          and a.starts_at < instant+duration and a.ends_at > instant)
      order by clock`);
    return result.rows;
  }
  async getAvailability(query: Omit<Slot, "time">) {
    return (await this.slots(this.db, query)).map(row => ({ ...query, time: row.clock }));
  }
  private async lock(tx: Reader) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"calendar:" + this.companyId},0))`);
  }
  async createAppointment(input: Create): Promise<Result> {
    return this.db.transaction(async tx => {
      await this.lock(tx);
      const [old] = await tx.select().from(appointments).where(and(this.owned(), eq(appointments.idempotencyKey, input.idempotencyKey)));
      if (old) return { ok: true, appointment: this.view(old), replay: true };
      const slot = (await this.slots(tx, input)).find(s => s.clock === input.time);
      if (!slot) return unavailable;
      await tx.insert(calendarConnections).values({ companyId: this.companyId, provider: this.name,
        externalCalendarId: this.companyId, credentialReference: "internal" }).onConflictDoNothing();
      const [connection] = await tx.select().from(calendarConnections)
        .where(and(eq(calendarConnections.companyId, this.companyId), eq(calendarConnections.provider, this.name))).for("update");
      if (!connection) return { ok: false, error: "unsupported" };
      const [row] = await tx.insert(appointments).values({ companyId: this.companyId, callId: input.callId,
        serviceId: input.serviceId, calendarConnectionId: connection.id, callerName: input.name, callerPhone: input.phone,
        issue: slot.name, details: input.email ? { email: input.email } : {}, status: "confirmed",
        startsAt: new Date(slot.start_at), endsAt: new Date(slot.end_at), externalEventId: randomUUID(),
        idempotencyKey: input.idempotencyKey }).returning();
      return { ok: true, appointment: this.view(row!) };
    });
  }
  rescheduleAppointment(input: Change & Pick<Slot, "day" | "time">) { return this.change(input, input); }
  cancelAppointment(input: Change) { return this.change(input); }
  private async change(input: Change, move?: Pick<Slot, "day" | "time">): Promise<Result> {
    return this.db.transaction(async tx => {
      await this.lock(tx);
      const where = and(this.owned(), eq(appointments.id, input.id));
      const [old] = await tx.select().from(appointments).where(where).for("update");
      if (!old) return { ok: false, error: "not_found" };
      if (old.status !== "confirmed" || old.startsAt <= new Date() || +old.startsAt !== +input.expectedStart)
        return { ok: false, error: "conflict" };
      const slot = move && (await this.slots(tx, { day: move.day, serviceId: old.serviceId }, old.id)).find(s => s.clock === move.time);
      if (move && !slot) return unavailable;
      const [row] = await tx.update(appointments).set({ updatedAt: new Date(), ...(slot ?
        { startsAt: new Date(slot.start_at), endsAt: new Date(slot.end_at) } : { status: "cancelled" as const }) })
        .where(where).returning();
      return { ok: true, appointment: this.view(row!) };
    });
  }
}
