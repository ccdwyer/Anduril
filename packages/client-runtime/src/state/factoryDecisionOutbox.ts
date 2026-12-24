import { needsUpdate } from "@t3tools/shared/factoryInboxCount";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type DecisionRecordView,
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
} from "@t3tools/contracts/factoryDecisionsRpc";
import {
  SteeringDecisionAction,
  SteeringDecisionBinding,
  SteeringDecisionId,
} from "@t3tools/contracts/factorySteering";
import { SteeringCommandId } from "@t3tools/contracts/factorySteeringRpc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { shouldRetryThreadOutboxDelivery, threadOutboxRetryDelayMs } from "./threadOutbox.ts";

/**
 * A decision the user tapped, frozen as shown: the server settles a command id once and replays an
 * identical one as a duplicate, so the outbox keeps the id and payload until the server answers.
 */
const DecisionOutcome = Schema.Union([
  /** The card changed since it was shown, or the build is not verified; the user must look again. */
  Schema.TaggedStruct("NeedsReview", { message: Schema.String }),
  Schema.TaggedStruct("NotPermitted", { message: Schema.String }),
  /**
   * The card closed without this device's command: the server holds another decision, or one
   * this device cannot prove was its own.
   */
  Schema.TaggedStruct("DecidedElsewhere", {
    message: Schema.String,
    action: Schema.optionalKey(Schema.Literals(["approve", "reject", "superseded"])),
    /** Who settled it, when the server says. */
    decidedBy: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("Refused", { message: Schema.String }),
]);
export type FactoryDecisionOutcome = typeof DecisionOutcome.Type;

export const QueuedFactoryDecision = Schema.Struct({
  environmentId: EnvironmentId,
  decisionId: SteeringDecisionId,
  commandId: SteeringCommandId,
  action: SteeringDecisionAction,
  seenBinding: SteeringDecisionBinding,
  rationale: Schema.String,
  alternativesConsidered: Schema.Array(Schema.String),
  queuedAtMs: Schema.Number,
  /** The session and person that tapped it: it is never sent under any other. */
  sessionId: Schema.String,
  actorId: Schema.String,
  /** The server's final refusal; absent while the decision is still being sent. */
  outcome: Schema.optionalKey(DecisionOutcome),
});
export type QueuedFactoryDecision = typeof QueuedFactoryDecision.Type;

const SavedFile = Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(Schema.Unknown) }));
const decodeFile = Schema.decodeUnknownOption(SavedFile);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(QueuedFactoryDecision) })),
);
const decodeEntry = Schema.decodeUnknownOption(QueuedFactoryDecision);
const isDecisionError = Schema.is(FactoryDecisionError);
const isAuthorizationError = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "EnvironmentAuthorizationError";

export type RpcAttempt<A> =
  | { readonly _tag: "Success"; readonly value: A }
  | { readonly _tag: "Failure"; readonly error: unknown; readonly interrupted: boolean };

/** This device's session with an environment, as it stands now. */
export type SessionBinding =
  | { readonly _tag: "Current"; readonly sessionId: string }
  /** Not answered yet, e.g. still connecting. */
  | { readonly _tag: "Unknown" }
  /** Signed out, revoked, or no longer allowed to operate the environment. */
  | { readonly _tag: "Ended" };

/** A tap that cannot be tied to a session yet, so it is not queued. */
export class FactoryDecisionUnboundError extends Schema.TaggedError<FactoryDecisionUnboundError>()(
  "FactoryDecisionUnboundError",
  { message: Schema.String },
) {}

export interface FactoryDecisionOutboxDeps {
  readonly load: () => Promise<string | undefined>;
  readonly save: (raw: string) => Promise<void>;
  readonly decide: (
    environmentId: EnvironmentId,
    input: FactoryDecisionsDecideInput,
  ) => Promise<RpcAttempt<FactoryDecisionsDecideResult>>;
  readonly getDecision: (
    environmentId: EnvironmentId,
    decisionId: SteeringDecisionId,
  ) => Promise<RpcAttempt<DecisionRecordView | null>>;
  /** Who the environment says this session belongs to now. */
  readonly whoami: (environmentId: EnvironmentId) => Promise<RpcAttempt<{ actorId: string }>>;
  /** Connected, and this session may operate the environment. */
  readonly isReady: (environmentId: EnvironmentId) => boolean;
  readonly session: (environmentId: EnvironmentId) => SessionBinding;
  /** Shown on a decision dropped because its session or person is gone. */
  readonly notSentMessage: () => string;
  readonly mintCommandId: () => string;
  readonly now: () => number;
  readonly schedule: (run: () => void, delayMs: number) => void;
}

export interface SubmitFactoryDecision {
  readonly environmentId: EnvironmentId;
  /** The Factory principal the card was shown to. */
  readonly actorId: string;
  /** The card as the user saw it; its binding is what the decision approves. */
  readonly decision: DecisionRecordView;
  readonly action: SteeringDecisionAction;
  readonly rationale: string;
  readonly alternativesConsidered: ReadonlyArray<string>;
}

const keyOf = (entry: { environmentId: string; decisionId: string }) =>
  `${entry.environmentId}\u0000${entry.decisionId}`;

type Verdict =
  | { readonly _tag: "Delivered" }
  | { readonly _tag: "Retry" }
  | { readonly _tag: "Final"; readonly outcome: FactoryDecisionOutcome };

const errorText = (error: unknown) =>
  error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && "message" in error
      ? String(error.message)
      : String(error);

/** The environment refused this session or person, whichever Factory service answered. */
const isAccessRefusal = (error: unknown) =>
  isAuthorizationError(error) ||
  (typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    error._tag.startsWith("Factory") &&
    "reason" in error &&
    error.reason === "not_permitted");

function refusal(error: unknown, decision: DecisionRecordView | null): Verdict {
  const message = errorText(error);
  // Only a reply to this device's own command id proves delivery; a closed card is someone's.
  if (decision !== null && decision.state === "closed" && decision.action !== null) {
    return {
      _tag: "Final",
      outcome: isAccessRefusal(error)
        ? { _tag: "NotPermitted", message }
        : {
            _tag: "DecidedElsewhere",
            message,
            action: decision.action,
            ...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
          },
    };
  }
  if (!isDecisionError(error)) {
    return {
      _tag: "Final",
      outcome: isAccessRefusal(error)
        ? { _tag: "NotPermitted", message }
        : { _tag: "Refused", message },
    };
  }
  switch (error.reason) {
    case "stale_binding":
      return { _tag: "Final", outcome: { _tag: "NeedsReview", message } };
    case "not_permitted":
      return { _tag: "Final", outcome: { _tag: "NotPermitted", message } };
    case "not_open":
      return { _tag: "Final", outcome: { _tag: "DecidedElsewhere", message } };
    case "store":
      return { _tag: "Retry" };
    default:
      return { _tag: "Final", outcome: { _tag: "Refused", message } };
  }
}

export function createFactoryDecisionOutbox(deps: FactoryDecisionOutboxDeps) {
  let entries: ReadonlyArray<QueuedFactoryDecision> = [];
  const listeners = new Set<(entries: ReadonlyArray<QueuedFactoryDecision>) => void>();
  const inFlight = new Map<string, Promise<void>>();
  const backingOff = new Set<string>();
  /** Tapped but not yet on disk: never sent before it would survive the app being killed. */
  const unsaved = new Set<string>();
  const attempts = new Map<string, number>();
  let writes: Promise<void> = Promise.resolve();
  let started: Promise<void> | undefined;

  function commit(next: ReadonlyArray<QueuedFactoryDecision>): Promise<void> {
    entries = next;
    const raw = encodeFile({ entries: next });
    writes = writes.catch(() => undefined).then(() => deps.save(raw));
    for (const listener of listeners) listener(entries);
    return writes;
  }

  const find = (key: string) => entries.find((entry) => keyOf(entry) === key);

  function replace(key: string, change: QueuedFactoryDecision | null) {
    const next = entries.flatMap((entry) =>
      keyOf(entry) !== key ? [entry] : change === null ? [] : [change],
    );
    return commit(next);
  }

  function retryLater(key: string) {
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    backingOff.add(key);
    deps.schedule(() => {
      backingOff.delete(key);
      flush();
    }, threadOutboxRetryDelayMs(attempt));
  }

  async function verdictFor(
    entry: QueuedFactoryDecision,
    attempt: RpcAttempt<FactoryDecisionsDecideResult>,
  ): Promise<Verdict> {
    if (attempt._tag === "Success") return { _tag: "Delivered" };
    const { error } = attempt;
    if (attempt.interrupted) return { _tag: "Retry" };
    if (!isDecisionError(error) && shouldRetryThreadOutboxDelivery(error)) return { _tag: "Retry" };
    // The record says what the card holds now, so a refusal is not shown over a closed card.
    const read = await deps.getDecision(entry.environmentId, entry.decisionId);
    // A send whose reply was lost may have settled the card before a later check refused the
    // replay; the server's record of the settling command is the proof.
    if (
      read._tag === "Success" &&
      read.value?.state === "closed" &&
      read.value.commandId === entry.commandId
    )
      return { _tag: "Delivered" };
    if (read._tag === "Failure" && !isAccessRefusal(error)) {
      if (read.interrupted || shouldRetryThreadOutboxDelivery(read.error)) return { _tag: "Retry" };
    }
    return refusal(error, read._tag === "Success" ? read.value : null);
  }

  /** Whether the person the environment now puts behind this session is the one who tapped. */
  async function samePerson(entry: QueuedFactoryDecision): Promise<Verdict | null> {
    const who = await deps.whoami(entry.environmentId);
    if (who._tag === "Success")
      return !needsUpdate(who.value) && who.value.actorId === entry.actorId ? null : notSent();
    if (
      who.interrupted ||
      (!isAccessRefusal(who.error) && shouldRetryThreadOutboxDelivery(who.error))
    )
      return { _tag: "Retry" };
    return refusal(who.error, null);
  }

  const notSent = (): Verdict => ({
    _tag: "Final",
    outcome: { _tag: "NotPermitted", message: deps.notSentMessage() },
  });

  async function deliver(entry: QueuedFactoryDecision) {
    const key = keyOf(entry);
    const blocked = await samePerson(entry);
    if (blocked !== null) return settle(key, entry, blocked);
    const attempt = await deps.decide(entry.environmentId, {
      commandId: entry.commandId,
      decisionId: entry.decisionId,
      action: entry.action,
      seenBinding: entry.seenBinding,
      rationale: entry.rationale,
      alternativesConsidered: entry.alternativesConsidered,
    });
    return settle(key, entry, await verdictFor(entry, attempt));
  }

  async function settle(key: string, entry: QueuedFactoryDecision, verdict: Verdict) {
    if (find(key)?.commandId !== entry.commandId) return;
    switch (verdict._tag) {
      case "Delivered":
        attempts.delete(key);
        await replace(key, null);
        return;
      case "Retry":
        retryLater(key);
        return;
      case "Final":
        attempts.delete(key);
        await replace(key, { ...entry, outcome: verdict.outcome });
        return;
    }
  }

  /**
   * Sends every saved decision whose environment is ready and that is not already going, and
   * settles as not sent any whose session ended or was replaced by another.
   */
  function flush() {
    for (const entry of entries) {
      const key = keyOf(entry);
      if (entry.outcome !== undefined || unsaved.has(key)) continue;
      if (inFlight.has(key) || backingOff.has(key)) continue;
      const session = deps.session(entry.environmentId);
      if (session._tag === "Unknown") continue;
      if (session._tag === "Ended" || session.sessionId !== entry.sessionId) {
        attempts.delete(key);
        void replace(key, {
          ...entry,
          outcome: { _tag: "NotPermitted", message: deps.notSentMessage() },
        }).catch(() => undefined);
        continue;
      }
      if (!deps.isReady(entry.environmentId)) continue;
      const sending = deliver(entry)
        .catch(() => retryLater(key))
        .finally(() => {
          inFlight.delete(key);
          // A newer tap on the same card may have waited for this send to finish.
          if (find(key)?.commandId !== entry.commandId) flush();
        });
      inFlight.set(key, sending);
    }
  }

  /** Restores the saved decisions, dropping only unreadable ones, then sends what can go. */
  function start(): Promise<void> {
    started ??= deps
      .load()
      .catch(() => undefined)
      .then((raw) => {
        const saved = raw === undefined ? Option.none() : decodeFile(raw);
        const restored = Option.isSome(saved)
          ? saved.value.entries.flatMap((value) => Option.toArray(decodeEntry(value)))
          : [];
        entries = restored;
        for (const listener of listeners) listener(entries);
        flush();
      });
    return started;
  }

  return {
    entries: () => entries,
    subscribe(listener: (entries: ReadonlyArray<QueuedFactoryDecision>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    start,

    /**
     * Saves the decision, then sends it. A second tap on the same card while one is pending
     * returns the pending one, so its command id is never re-minted. Rejects, sending nothing,
     * when the decision could not be saved or this device's session is not known.
     */
    async submit(input: SubmitFactoryDecision): Promise<QueuedFactoryDecision> {
      await start();
      const session = deps.session(input.environmentId);
      if (session._tag !== "Current")
        throw new FactoryDecisionUnboundError({
          message: "This device's session with the environment is not known yet.",
        });
      const key = keyOf({
        environmentId: input.environmentId,
        decisionId: input.decision.decisionId,
      });
      const pending = find(key);
      if (pending !== undefined && pending.outcome === undefined) return pending;
      const entry: QueuedFactoryDecision = {
        environmentId: input.environmentId,
        decisionId: input.decision.decisionId,
        commandId: SteeringCommandId.make(deps.mintCommandId()),
        action: input.action,
        seenBinding: {
          intentRevision: input.decision.intentRevision,
          headRevision: input.decision.headRevision,
          build: input.decision.build,
        },
        rationale: input.rationale,
        alternativesConsidered: [...input.alternativesConsidered],
        queuedAtMs: deps.now(),
        sessionId: session.sessionId,
        actorId: input.actorId,
      };
      attempts.delete(key);
      unsaved.add(key);
      try {
        await (pending === undefined ? commit([...entries, entry]) : replace(key, entry));
      } catch (error) {
        if (find(key)?.commandId === entry.commandId)
          void replace(key, null).catch(() => undefined);
        throw error;
      } finally {
        unsaved.delete(key);
      }
      flush();
      return entry;
    },

    flush,

    /** Resolves once nothing is being sent. */
    async settled(): Promise<void> {
      while (inFlight.size > 0) await Promise.all(inFlight.values());
      await writes.catch(() => undefined);
    },

    /** Drops a refused decision the user has seen. */
    async dismiss(environmentId: EnvironmentId, decisionId: SteeringDecisionId): Promise<void> {
      await start();
      const key = keyOf({ environmentId, decisionId });
      const entry = find(key);
      if (entry === undefined || entry.outcome === undefined) return;
      await replace(key, null);
    },

    /** A removed environment: nothing queued for it may be sent later. */
    async forgetEnvironment(environmentId: EnvironmentId): Promise<void> {
      await start();
      if (!entries.some((entry) => entry.environmentId === environmentId)) return;
      await commit(entries.filter((entry) => entry.environmentId !== environmentId));
    },
  };
}

export type FactoryDecisionOutbox = ReturnType<typeof createFactoryDecisionOutbox>;
