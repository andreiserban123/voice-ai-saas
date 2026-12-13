import Link from "next/link";
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb } from "@/db/client";
import { getAuth } from "@/modules/auth/server";
import { requireCompanyAccess } from "@/modules/auth/access";
import { calendarFor } from "@/providers/calendar";
import type { Result } from "@/providers/calendar/port";
import { createSchema, date, clock } from "@/modules/appointments/schemas";
import { notifyBooking } from "@/modules/appointments/notifications";

const messages = {
  saved: "Programarea a fost salvată.", sent: "Programarea a fost salvată și e-mailul trimis.",
  mail: "Programarea a fost salvată, dar e-mailul nu a putut fi trimis.",
  conflict: "Programarea s-a schimbat sau ora nu mai este liberă. Verifică din nou calendarul.",
  invalid: "Verifică datele și telefonul în format internațional.",
  offline: "Nu am putut verifica rezultatul. Verifică agenda înainte de a încerca din nou.",
};

function url(company: string, day: string, notice?: string) {
  return `/dashboard?${new URLSearchParams({ company, day, ...(notice ? { notice } : {}) })}#calendar`;
}

async function save(company: string, currentDay: string, data: FormData) {
  "use server";
  const db = getDb();
  const access = await requireCompanyAccess(getAuth(), db, await headers(), company, "owner");
  const calendar = await calendarFor(db, access.tenant);
  const fields = Object.fromEntries(data);
  const operation = z.enum(["create", "move", "cancel"]).parse(fields.operation);
  const day = date.parse(currentDay);
  if (!calendar) redirect(url(company, day, "offline"));
  let target = day;
  let notice: keyof typeof messages = "invalid";
  async function submit(): Promise<Result | null> {
    if (operation === "create") {
      const parsed = createSchema.safeParse({ day, time: fields.time, serviceId: fields.serviceId,
        name: fields.name, phone: fields.phone, email: fields.email || undefined, staffId: fields.staffId || undefined });
      if (!parsed.success || !(await calendar!.getServices()).some(s => s.id === parsed.data.serviceId)) return null;
      return calendar!.createAppointment({ ...parsed.data, idempotencyKey: "manual:" + z.uuid().parse(fields.key) });
    }
    const change = { id: z.string().min(1).parse(fields.id), expectedStart: new Date(z.iso.datetime().parse(fields.start)) };
    if (operation === "cancel") return calendar!.cancelAppointment(change);
    return calendar!.rescheduleAppointment({ ...change, day: date.parse(fields.day), time: clock.parse(fields.time) });
  }
  try {
    const result = await submit();
    if (result?.ok) {
      target = result.appointment.day;
      const sent = await notifyBooking(result, access.company.name, operation);
      notice = sent ? "sent" : result.appointment.email && !result.replay ? "mail" : "saved";
    } else if (result) notice = "conflict";
  } catch { notice = "offline"; }
  redirect(url(company, target, notice));
}

export async function Calendar({ company, timezone, owner, query }: {
  company: string; timezone: string; owner: boolean; query: { day?: string; notice?: string };
}) {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: timezone });
  const day = date.safeParse(query.day).data ?? today;
  const midnight = new Date(day + "T00:00:00Z");
  const shift = (n: number) => new Date(+midnight + n * 86400000).toISOString().slice(0, 10);
  const calendar = await calendarFor(getDb(), { companyId: company });
  if (!calendar) return <p>Calendarul configurat nu este disponibil.</p>;
  const [services, items] = await Promise.all([calendar.getServices(), calendar.listAppointments(day)]);
  const choices = owner && day >= today ? await Promise.all(services.map(async service => {
    const staff = await calendar.getStaff(service.id);
    return Promise.all((staff.length ? staff : [undefined]).map(async person => ({
      service, person, slots: await calendar.getAvailability({ day, serviceId: service.id, staffId: person?.id }),
    })));
  })) : [];
  const action = save.bind(null, company, day);
  return <section id="calendar" className="card border border-base-300 bg-base-100 shadow-sm">
    <div className="card-body gap-4">
      <div className="flex items-center justify-between"><h2 className="card-title">Programări</h2>
        <Link className="btn btn-sm btn-ghost" href={url(company,today)}>Astăzi</Link></div>
      <form className="flex flex-wrap gap-2" action="/dashboard#calendar">
        <input type="hidden" name="company" value={company}/>
        <input aria-label="Ziua din calendar" className="input flex-1" key={day} type="date" name="day" defaultValue={day} required/>
        <button className="btn btn-outline">Vezi ziua</button>
      </form>
      <nav className="flex items-center justify-between" aria-label="Schimbă data">
        <Link className="btn btn-sm btn-ghost" aria-label="Ziua anterioară" href={url(company,shift(-1))}>←</Link>
        <strong>{midnight.toLocaleDateString("ro-RO", { timeZone: "UTC", dateStyle: "full" })}</strong>
        <Link className="btn btn-sm btn-ghost" aria-label="Ziua următoare" href={url(company,shift(1))}>→</Link>
      </nav>
      {query.notice && Object.hasOwn(messages,query.notice) && <p role="status" className="alert">{messages[query.notice as keyof typeof messages]}</p>}
      {!items.length && <p className="text-base-content/65">Nicio programare în această zi.</p>}
      {items.map(item => <article key={item.id} className="grid gap-2 border-t border-base-300 pt-3">
        <div><strong>{item.time} · {item.name}</strong> {item.status === "cancelled" && <span className="badge">Anulată</span>}</div>
        <span>{services.find(s => s.id === item.serviceId)?.name} · {item.phone}</span>
        {owner && item.status === "confirmed" && item.startsAt > new Date() && <details>
          <summary className="cursor-pointer text-primary">Modifică sau anulează</summary>
          <form action={action} className="mt-2 flex flex-wrap gap-2">
            <input type="hidden" name="id" value={item.id}/><input type="hidden" name="start" value={item.startsAt.toISOString()}/>
            <input className="input w-40" aria-label="Noua dată" name="day" type="date" min={today} defaultValue={day} required/>
            <input className="input w-32" aria-label="Noua oră" name="time" type="time" required/>
            <button className="btn" name="operation" value="move">Mută</button>
            <button className="btn btn-error btn-outline" name="operation" value="cancel" formNoValidate>Confirmă anularea</button>
          </form>
        </details>}
      </article>)}
      {choices.flat().map(({ service, person, slots }) => <details className="rounded-xl bg-base-200 p-3" key={service.id + ":" + person?.id}>
        <summary className="cursor-pointer font-medium">{service.name} {person?.name} · {service.durationMinutes} min · {slots.length} ore libere</summary>
        {!!slots.length && <form action={action} className="mt-3 grid gap-2">
          <input type="hidden" name="serviceId" value={service.id}/><input type="hidden" name="staffId" value={person?.id ?? ""}/>
          <input type="hidden" name="key" value={randomUUID()}/>
          <select className="select w-full" aria-label="Ora disponibilă" name="time">{slots.map(s => <option key={s.time}>{s.time}</option>)}</select>
          <input className="input w-full" aria-label="Nume" name="name" placeholder="Nume complet" required/>
          <input className="input w-full" aria-label="Telefon" name="phone" placeholder="Telefon +40…" pattern="[+][1-9][0-9]{7,14}" required/>
          <input className="input w-full" aria-label="E-mail" name="email" placeholder="E-mail pentru confirmare (opțional)" type="email"/>
          <button className="btn btn-primary" name="operation" value="create">Adaugă programarea</button>
        </form>}
      </details>)}
      {owner && !services.length && <Link href={`/dashboard/settings?company=${company}`}>Configurează serviciul și programul firmei</Link>}
      <span className="text-xs opacity-70">Ora locală · {timezone}</span>
    </div>
  </section>;
}
