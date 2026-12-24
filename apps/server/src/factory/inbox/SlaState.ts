import type { FactorySlaReading } from "@t3tools/contracts/factoryInbox";
import * as Effect from "effect/Effect";

import { readEscalationDeadlines } from "../steering/SteeringResolution.ts";

/** Measured from when the request started waiting, as the steering escalation sweep does. */
export interface SlaPolicy {
  readonly dueSoonMs: number;
  readonly overdueMs: number;
}

export type SlaReading = FactorySlaReading;

/**
 * Register D8 already names who must act and when: the author's deadline passing makes a wait
 * due soon, the project owner's makes it overdue. Invalid deadlines give no policy.
 */
export const readSlaPolicy = readEscalationDeadlines.pipe(
  Effect.map(({ authorMs, ownerMs }): SlaPolicy | null => ({
    dueSoonMs: authorMs,
    overdueMs: ownerMs,
  })),
  Effect.orElseSucceed(() => null),
);

const unknown: SlaReading = { state: "unknown", ageMs: null, dueAtMs: null, changesAtMs: null };

/** A deadline reached exactly counts as passed, matching the sweep's `created_at <= cutoff`. */
export function slaState(input: {
  readonly sinceMs: number | null;
  readonly nowMs: number;
  readonly policy: SlaPolicy | null;
}): SlaReading {
  const { sinceMs, nowMs, policy } = input;
  if (sinceMs === null || !Number.isSafeInteger(sinceMs) || sinceMs < 0) return unknown;
  if (!policy) return { ...unknown, ageMs: sinceMs > nowMs ? null : nowMs - sinceMs };
  const dueSoonAtMs = sinceMs + policy.dueSoonMs;
  const dueAtMs = sinceMs + policy.overdueMs;
  if (!Number.isSafeInteger(dueAtMs) || !Number.isSafeInteger(dueSoonAtMs)) return unknown;
  // The server's clock moved back: an age read now would understate how long they waited.
  if (sinceMs > nowMs) return { ...unknown, dueAtMs, changesAtMs: sinceMs };
  const ageMs = nowMs - sinceMs;
  if (nowMs >= dueAtMs) return { state: "overdue", ageMs, dueAtMs, changesAtMs: null };
  if (nowMs >= dueSoonAtMs) return { state: "due_soon", ageMs, dueAtMs, changesAtMs: dueAtMs };
  return { state: "on_track", ageMs, dueAtMs, changesAtMs: dueSoonAtMs };
}
