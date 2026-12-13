import { phoneNumberSchema } from "@/lib/validation";
import { z } from "zod";
import { callerIntakeSchema } from "@/modules/calls/schemas";

// Tool input excludes tenant/call IDs. The authenticated session supplies those.
// End time is calculated server-side from the configured service duration.
export const bookingInputSchema = z.object({
  serviceId: z.uuid(),
  startsAt: z.iso.datetime({ offset: true }),
  caller: callerIntakeSchema,
  confirmedByCaller: z.literal(true),
});

export type BookingInput = z.infer<typeof bookingInputSchema>;

const id = z.string().min(1).max(256);
export const date = z.iso.date().refine(value => !value.startsWith("0000"));
export const clock = z.iso.time({ precision: -1 });
export const slot = z.object({ serviceId: id, staffId: id.optional(), day: date }).strict();
export const createSchema = slot.extend({ time: clock, name: z.string().trim().min(1).max(200),
  phone: phoneNumberSchema, email: z.email().max(254).optional() });
