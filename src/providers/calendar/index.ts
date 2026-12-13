import { eq } from "drizzle-orm";
import { calendarConnections, companies } from "@/db/schema";
import type { TenantContext } from "@/lib/validation";
import type { CallDatabase } from "@/modules/calls/repository";
import { InternalCalendar } from "./internal";
import type { CalendarProvider, CalendarScope } from "./port";

export type CalendarFactory = (db: CallDatabase, scope: CalendarScope) => CalendarProvider;
const factories = new Map<string, CalendarFactory>([
  ["internal", (db, scope) => new InternalCalendar(db, scope)],
]);

// Only a server-side membership or a verified call can supply the tenant.
export async function calendarFor(db: CallDatabase, tenant: TenantContext): Promise<CalendarProvider | null> {
  const [config] = await db.select({ timezone: companies.timezone, id: calendarConnections.id,
    provider: calendarConnections.provider }).from(companies)
    .leftJoin(calendarConnections, eq(calendarConnections.companyId, companies.id))
    .where(eq(companies.id, tenant.companyId));
  if (!config) return null;
  const factory = factories.get(config.provider ?? "internal");
  return factory?.(db, { tenant, timezone: config.timezone, connectionId: config.id ?? undefined }) ?? null;
}
