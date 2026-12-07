import type { SteeringOutboxEntry } from "./steeringCommandView";
import type { SteeringOutbox } from "./steeringOutbox";

/**
 * S4: Sends with no receipt yet, kept in the browser so they go again after a reload or reopen.
 * One item per Send, so tabs never overwrite each other's: a tab writes a Send when it starts
 * waiting and removes it once that tab sees the receipt or refusal. Anything else stays.
 */
const PREFIX = "t3code:factory-steering-send:v1:";

type SendStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

interface StoredSend {
  readonly outboxKey: string;
  readonly entry: SteeringOutboxEntry;
  /**
   * F3/F4 (Fable 05:00 UTC): it went out at least once, so the server may hold it although no
   * reply came. A copy written before this was kept is treated as sent.
   */
  readonly attempted?: boolean;
}

/**
 * Sol W7: a Send this session may not make is refused as not permitted, but the PM who wrote it
 * may still send it from another session in this browser, so its copy stays for them.
 */
const isPending = (entry: SteeringOutboxEntry) =>
  entry.record === null &&
  (entry.transport === "unsent" ||
    entry.transport === "sending" ||
    // Condition 7: a parked Send stays parked after a reload; it is not sent again on its own.
    entry.transport === "parked" ||
    (entry.transport === "rejected" && entry.rejection === "not_permitted"));

const itemKey = (entry: SteeringOutboxEntry) => PREFIX + entry.send.commandId;

const pendingById = (outboxes: Readonly<Record<string, SteeringOutbox>>) => {
  const pending = new Map<string, StoredSend>();
  for (const [outboxKey, outbox] of Object.entries(outboxes)) {
    for (const entry of outbox) {
      if (isPending(entry)) pending.set(itemKey(entry), { outboxKey, entry });
    }
  }
  return pending;
};

/** Storage that fails (private mode, quota) never stops a Send: it only loses the reload copy. */
const attempt = (write: () => void) => {
  try {
    write();
  } catch {
    // The Send still goes from memory; only its copy for a reload is missing.
  }
};

/** The Sends stored by any tab, each waiting to go again under its own command id. */
export const loadPendingSends = (storage: SendStorage | null): Record<string, SteeringOutbox> => {
  const outboxes: Record<string, Array<SteeringOutboxEntry>> = {};
  if (storage === null) return outboxes;
  attempt(() => {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key === null || !key.startsWith(PREFIX)) continue;
      const stored = JSON.parse(storage.getItem(key) ?? "null") as StoredSend | null;
      if (stored === null) continue;
      // A withdrawal under way died with the page that sent it (Sol S8).
      const { withdrawing: _, ...entry } = stored.entry;
      (outboxes[stored.outboxKey] ??= []).push({
        ...entry,
        transport: stored.entry.transport === "parked" ? "parked" : "unsent",
        rejection: null,
        attempt: stored.attempted === false ? 0 : 1,
      });
    }
  });
  for (const outbox of Object.values(outboxes)) {
    outbox.sort((left, right) => left.createdAt - right.createdAt);
  }
  return outboxes;
};

/** Writes Sends that started waiting and removes those this tab saw settle. */
export const syncPendingSends = (
  storage: SendStorage | null,
  previous: Readonly<Record<string, SteeringOutbox>>,
  next: Readonly<Record<string, SteeringOutbox>>,
): void => {
  if (storage === null || previous === next) return;
  const before = pendingById(previous);
  const after = pendingById(next);
  for (const [key, stored] of after) {
    const earlier = before.get(key)?.entry;
    // Parking and "Send it anyway" change what a reload must do with it, and the Send it names;
    // its first attempt changes how Withdraw it treats it after a reload (F3/F4).
    if (
      earlier !== undefined &&
      (earlier.transport === "parked") === (stored.entry.transport === "parked") &&
      earlier.send === stored.entry.send &&
      earlier.attempt > 0 === stored.entry.attempt > 0
    ) {
      continue;
    }
    const { outboxKey, entry } = stored;
    const transport = entry.transport === "parked" ? "parked" : "unsent";
    attempt(() =>
      storage.setItem(
        key,
        JSON.stringify({
          outboxKey,
          entry: { ...entry, transport, rejection: null, attempt: 0 },
          attempted: entry.attempt > 0,
        } satisfies StoredSend),
      ),
    );
  }
  for (const key of before.keys()) {
    if (!after.has(key)) attempt(() => storage.removeItem(key));
  }
};

export const browserSendStorage = (): SendStorage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};
