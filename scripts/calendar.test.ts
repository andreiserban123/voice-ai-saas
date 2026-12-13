import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import * as schema from "../src/db/schema";
import { calendarFor } from "../src/providers/calendar";
import { calendarTool } from "../src/modules/appointments/voice";
import { changeCode, notifyBooking } from "../src/modules/appointments/notifications";
import type { ReceptionContext } from "../src/modules/calls/repository";

test("calendar contract, race, voice confirmation and company isolation", async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(["localhost","127.0.0.1"].includes(url.hostname) && url.pathname === "/voice_ai_saas");
  const pool = new Pool({ connectionString: url.href });
  const db = drizzle(pool, { schema });
  const companyId = randomUUID(), other = randomUUID();
  t.after(async () => {
    try {
      for (const table of [schema.appointments, schema.calendarConnections, schema.calls, schema.phoneConfigurations, schema.services, schema.businessHours])
        await db.delete(table).where(eq(table.companyId, companyId));
      for (const id of [companyId, other]) await db.delete(schema.companies).where(eq(schema.companies.id, id));
    } finally { await pool.end(); }
  });
  const [company] = await db.insert(schema.companies).values([companyId,other].map(id => ({ id, slug: id, name: "Test" }))).returning();
  const day = "2099-01-05";
  await db.insert(schema.businessHours).values({ companyId, weekday: new Date(day).getUTCDay() || 7, opensAt: "09:00", closesAt: "10:15" });
  await db.insert(schema.services).values({ companyId, name: "Test", durationMinutes: 30 });
  const calendar = await calendarFor(db,{ companyId }), isolated = await calendarFor(db,{ companyId: other });
  assert.ok(calendar && isolated);
  const serviceId = (await calendar.getServices())[0]!.id;
  const query = { serviceId, day };
  assert.deepEqual((await calendar.getAvailability(query)).map(s => s.time), ["09:00","09:30"]);
  assert.deepEqual(await isolated.getAvailability(query), []);
  const input = { ...query, name: "Test", phone: "+40700000000", time: "09:00", email: "example@example.test" };
  const race = await Promise.all(["a","b"].map(idempotencyKey => calendar.createAppointment({ ...input, idempotencyKey })));
  assert.equal(race.filter(r=>r.ok).length, 1);
  const index = race.findIndex(r=>r.ok);
  const result = race[index]!;
  assert.ok(result.ok);
  const item = result.appointment;
  assert.equal(item.startsAt.toISOString(), day+"T07:00:00.000Z");
  assert.equal(await isolated.findAppointment(item.id), null);
  const retry = await calendar.createAppointment({ ...input, idempotencyKey: index ? "b" : "a" });
  assert.ok(retry.ok && retry.replay && retry.appointment.id === item.id);
  const change = { id: item.id, expectedStart: item.startsAt };
  assert.equal((await isolated.cancelAppointment(change)).ok, false);
  assert.equal((await calendar.rescheduleAppointment({ ...change, day, time:"10:00" })).ok,false);
  const moved = await calendar.rescheduleAppointment({ ...change, day, time:"09:30" });
  assert.ok(moved.ok);
  assert.equal((await calendar.cancelAppointment(change)).ok,false);
  const [phone] = await db.insert(schema.phoneConfigurations).values({ companyId, provider:"browser", providerAccountId:companyId,
    phoneNumber:"browser:"+companyId, credentialReference:"test" }).returning();
  const [call] = await db.insert(schema.calls).values({ companyId, phoneConfigurationId:phone!.id, telephonyProvider:"browser",
    providerAccountId:companyId, providerCallId:randomUUID(), startedAt:new Date(), status:"active" }).returning();
  const invoke = (name:string, args:unknown) => calendarTool(db,call!,{ company } as ReceptionContext,
    { name, arguments:args, invocationId:randomUUID() });
  const cancel = { operation:"cancel", originalDay:day, phone:input.phone, confirmedByCaller:true };
  assert.equal((await invoke("calendar_change",{ ...cancel, code:changeCode(item) })).ok,false);
  if (["localhost","127.0.0.1"].includes(process.env.SMTP_HOST ?? "") && process.env.SMTP_PORT === "1025") {
    assert.equal(await notifyBooking(moved,"Test","move"),true);
    const response = await invoke("calendar_change",{ ...cancel, code:changeCode(moved.appointment) });
    assert.equal(response.ok,true);
    assert.equal((await calendar.findAppointment(item.id))?.status,"cancelled");
  } else {
    assert.equal((await calendar.cancelAppointment({ id:item.id, expectedStart:moved.appointment.startsAt })).ok,true);
  }
  const voice = { ...input, email:undefined };
  assert.equal((await invoke("calendar_create",{ ...voice, confirmedByCaller:false })).ok,false);
  assert.equal((await invoke("calendar_create",{ ...voice, confirmedByCaller:true, companyId:other })).ok,false);
  assert.equal((await invoke("calendar_create",{ ...voice, confirmedByCaller:true })).ok,true);
  const [stored] = await db.select().from(schema.calls).where(eq(schema.calls.id,call!.id));
  assert.equal(stored?.appointmentOutcome,"booked");
  assert.equal((await calendar.listAppointments(day)).length,2);
  await db.update(schema.calendarConnections).set({provider:"unknown"}).where(eq(schema.calendarConnections.companyId,companyId));
  assert.equal(await calendarFor(db,{companyId}),null);
});
