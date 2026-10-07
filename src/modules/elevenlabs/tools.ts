import { z } from "zod";
import { scopedToken } from "./security";

export const phoneToolInputSchema = z.object({
  conversation_id: z.string().regex(/^[A-Za-z0-9_-]{5,150}$/),
  agent_turn: z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().nonnegative()),
  arguments: z.unknown(),
}).strict();

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]),
  );
  return value;
}

// The provider supplies the turn outside the LLM's arguments. A confirmed correction in a
// later turn gets a new key, while retries of the same turn keep their original key.
export function phoneToolInvocationId(conversationId: string, agentTurn: number, name: string, args: unknown) {
  return scopedToken("intake-idempotency:v2", JSON.stringify([conversationId, agentTurn, name, canonical(args)]));
}
