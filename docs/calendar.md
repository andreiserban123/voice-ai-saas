# Appointment providers

The dashboard and voice tools resolve the same tenant-scoped CalendarProvider through
`calendarFor(db, tenant)`. The verified session or call supplies the tenant.
A company without a connection uses the internal calendar. The first successful
reservation creates the connection. An unknown configured provider disables booking
until its connector is available. There is one connection per company.

## Add a connector

1. Implement `CalendarProvider` from `src/providers/calendar/port.ts`. Put the adapter
   beside `internal.ts`. Bind the tenant and timezone at construction. Resolve credentials
   server-side using the connection ID and company ID together.
2. Register a factory under the exact value stored in `calendar_connections.provider`
   in `src/providers/calendar/index.ts`. Connection setup and credential authorization
   are specific to the vendor. Never pass secrets to the dashboard or the model.
3. Return opaque stable IDs, local dates (YYYY-MM-DD) and local times (HH:MM).
   Return Date instants for appointment boundaries. An empty staff list means the
   service has no staff selector. Keep provider-specific pagination and time conversion
   inside the adapter. Expose only slots that can be uniquely identified by local time.
4. The provider owns availability, duration and conflict checks. Revalidate at write
   time. Use the create idempotency key for retries and reconcile ambiguous timeouts
   with the vendor before issuing a second write. Check expectedStart on updates.
   Return unsupported for operations the vendor cannot perform. Map only committed
   changes to success. Do not copy raw vendor errors into tool responses.
5. Exercise the cases in `scripts/calendar.test.ts` with isolated vendor fixtures.
   Include concurrent creation, repeat delivery, cross-company IDs, unavailable times,
   stale rescheduling and cancellation. The local suite runs with `npm run calendar:test`
   after migrations and uses local Mailpit on port 1025.

## Internal calendar

The company has one simultaneous slot across services. Slots start at opening time
and advance by the service duration. Times crossing an offset change are excluded.
All writers use the same PostgreSQL transaction lock. Direct SQL writes bypass it.
An owner can create, move or cancel appointments from the daily agenda. Members
can view the agenda. A browser voice test can write real bookings.

The receptionist checks the catalogue and availability before asking for confirmation.
Email is optional. A confirmed booking or reschedule with email includes a change code.
Voice changes require the original date, phone and code. Without email, contact the
owner to make changes. Local messages go to Mailpit. SMTP failure does not roll back
a reservation. There is no SMS delivery, external calendar synchronization or automatic
migration of appointments when changing providers.
