import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIdeationSessionView } from "@t3tools/contracts/factoryIdeation";
import * as Schema from "effect/Schema";

const PREFIX = "t3code:factory-unsent-input:v1:";
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SAVE_DELAY_MS = 300;
/** Far above what the box accepts, so a too long paste comes back whole but never fills the storage. */
const MAX_STORED_TEXT = 100_000;

const Saved = Schema.Struct({
  projectId: Schema.String,
  input: Schema.Struct({ text: Schema.String, fromApproval: Schema.Boolean }),
  /** A first brief has no base version (null). Undefined means no edit is open. */
  editingVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  wording: Schema.optionalKey(Schema.String),
  platform: Schema.optionalKey(Schema.Literals(["web", "ios", "android"])),
  /** Unsent answers to one session revision's questions. */
  answers: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      values: Schema.Record(Schema.String, Schema.String),
    }),
  ),
  /** The session revision the text was typed against, so a later one still discards it. */
  base: Schema.NullOr(Schema.Struct({ sessionId: Schema.String, intentRevision: Schema.Finite })),
});
type Saved = typeof Saved.Type;

interface UnsentInput {
  readonly projectId: string;
  readonly input: Saved["input"];
  readonly editingVersion: string | null | undefined;
  readonly wording: string | undefined;
  readonly platform: Saved["platform"] | undefined;
  readonly answers: Saved["answers"] | undefined;
  readonly base: Saved["base"];
  /** Kept in this tab only: the session as it was last shown. */
  readonly previous: FactoryIdeationSessionView | null;
}

const decodeItem = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ savedAt: Schema.Finite, unsent: Saved })),
);
const decodeKey = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);

export const unsentKey = (environmentId: string, requestId: string, actorId: string) =>
  JSON.stringify([environmentId, requestId, actorId]);

const partsOf = (key: string) => {
  try {
    return decodeKey(key);
  } catch {
    return undefined;
  }
};

const contentOf = (unsent: Omit<UnsentInput, "previous">) =>
  JSON.stringify([
    unsent.projectId,
    unsent.input.text,
    unsent.input.fromApproval,
    // JSON has no undefined, and null means something else here.
    unsent.editingVersion === undefined ? [] : [unsent.editingVersion],
    unsent.wording,
    unsent.platform,
    unsent.answers && [unsent.answers.revision, unsent.answers.values],
    unsent.base && [unsent.base.sessionId, unsent.base.intentRevision],
  ]);

const memory = new Map<string, UnsentInput>();
/** What this tab last read from or wrote to storage. Anything else there is another tab's. */
const known = new Map<string, string>();
const pending = new Set<string>();
const panels = new Map<string, (unsent: UnsentInput | undefined) => boolean>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Blocked or full storage only loses the copy for a reload. The text stays in this tab. */
const attempt = <A>(run: (storage: Storage) => A): A | undefined => {
  try {
    return run(window.localStorage);
  } catch {
    return undefined;
  }
};

const load = (key: string) =>
  attempt((storage) => {
    const text = storage.getItem(PREFIX + key);
    if (text === null) return;
    try {
      const { savedAt, unsent } = decodeItem(text);
      if (Date.now() - savedAt <= MAX_AGE_MS) {
        const { editingVersion, wording, platform, answers } = unsent;
        const input: UnsentInput = {
          ...unsent,
          editingVersion,
          wording,
          platform,
          answers,
          previous: null,
        };
        return { content: contentOf(input), unsent: input };
      }
    } catch {
      // Unreadable text can never be shown again.
    }
    storage.removeItem(PREFIX + key);
    return;
  });

const storedKeys = () =>
  attempt((storage) =>
    Object.keys(storage).flatMap((key) =>
      key.startsWith(PREFIX) ? [key.slice(PREFIX.length)] : [],
    ),
  ) ?? [];

const take = (key: string, item: ReturnType<typeof load>) => {
  if (item) {
    memory.set(key, item.unsent);
    known.set(key, item.content);
  } else {
    memory.delete(key);
    known.delete(key);
  }
};

const flush = () => {
  clearTimeout(timer);
  timer = undefined;
  for (const key of pending) {
    const unsent = memory.get(key);
    if (!unsent) continue;
    if (unsent.input.text.length > MAX_STORED_TEXT) {
      // An older, shorter text would look current after a reload.
      attempt((storage) => storage.removeItem(PREFIX + key));
      known.delete(key);
      continue;
    }
    const { previous: _, ...saved } = unsent;
    attempt((storage) => {
      storage.setItem(PREFIX + key, JSON.stringify({ savedAt: Date.now(), unsent: saved }));
      known.set(key, contentOf(saved));
    });
  }
  pending.clear();
};

/** The last tab to type wins, so text saved by another tab replaces this tab's copy. */
export function readUnsentInput(key: string): UnsentInput | undefined {
  if (!pending.has(key)) {
    const item = load(key);
    if (item?.content !== known.get(key)) take(key, item);
  }
  return memory.get(key);
}

export function saveUnsentInput(key: string, unsent: UnsentInput | undefined): void {
  if (!unsent) {
    pending.delete(key);
    memory.delete(key);
    // Another tab may have saved newer text that this one has not shown.
    if (load(key)?.content === known.get(key))
      attempt((storage) => storage.removeItem(PREFIX + key));
    known.delete(key);
    return;
  }
  memory.set(key, unsent);
  if (contentOf(unsent) === known.get(key)) {
    pending.delete(key);
    return;
  }
  pending.add(key);
  clearTimeout(timer);
  timer = setTimeout(flush, SAVE_DELAY_MS);
}

/**
 * Follows another tab while this chat is open. `apply` gets the new text, or undefined once it was
 * sent, and returns false when it cannot show it.
 */
export function followUnsentInput(
  key: string,
  apply: (unsent: UnsentInput | undefined) => boolean,
): () => void {
  panels.set(key, apply);
  return () => {
    if (panels.get(key) === apply) panels.delete(key);
  };
}

/** The chat with a first brief that this person has not sent yet. */
export function findUnsentRequest(
  environmentId: string,
  projectId: string,
  actorId: string,
  isOpen: (requestId: string) => boolean,
): string | undefined {
  for (const key of new Set([...memory.keys(), ...storedKeys()])) {
    const [environment, requestId, actor] = partsOf(key) ?? [];
    if (!requestId || environment !== environmentId || actor !== actorId) continue;
    const unsent = readUnsentInput(key);
    if (
      unsent?.projectId === projectId &&
      unsent.base === null &&
      unsent.editingVersion === undefined &&
      unsent.input.text.trim() &&
      isOpen(requestId)
    )
      return requestId;
  }
  return undefined;
}

export function clearUnsentInputEnvironment(environmentId: EnvironmentId): void {
  for (const key of new Set([...memory.keys(), ...storedKeys()])) {
    if (partsOf(key)?.[0] !== environmentId) continue;
    pending.delete(key);
    take(key, undefined);
    attempt((storage) => storage.removeItem(PREFIX + key));
    panels.get(key)?.(undefined);
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener("storage", (event) => {
    if (!event.key?.startsWith(PREFIX)) return;
    const key = event.key.slice(PREFIX.length);
    const apply = panels.get(key);
    // Text typed here since is newer. It is saved in a moment.
    if (!apply || pending.has(key)) return;
    const item = load(key);
    if (item?.content !== known.get(key) && apply(item?.unsent)) take(key, item);
  });
  // Loading each saved text removes the expired ones.
  for (const key of storedKeys()) load(key);
}
