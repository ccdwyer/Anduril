import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Factory identity and the durable event envelope (engineering plan 3.1 and 3.2, frozen in the
 * A-11 register). The request is the PM's thread; it owns the intent revision. Steering payloads
 * live in factorySteering.ts, which imports from here and never the other way.
 */

const factoryId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const FactoryQueueProblem = Schema.Literals(["unreachable", "restart"]);
export type FactoryQueueProblem = typeof FactoryQueueProblem.Type;

/** The PM's thread. */
export const FactoryRequestId = ThreadId;
export type FactoryRequestId = typeof FactoryRequestId.Type;
export const FactoryRunId = factoryId("FactoryRunId");
export type FactoryRunId = typeof FactoryRunId.Type;
/** A logical step. Survives retries and reassignment; a subagent child is a nested step. */
export const FactoryStepId = factoryId("FactoryStepId");
export type FactoryStepId = typeof FactoryStepId.Type;
/** One assignment of a step to a runner. Changes on retry or reassignment. */
export const FactoryAttemptId = factoryId("FactoryAttemptId");
export type FactoryAttemptId = typeof FactoryAttemptId.Type;
/** A runner process, or the coordinator itself. */
export const FactoryEmitterId = factoryId("FactoryEmitterId");
export type FactoryEmitterId = typeof FactoryEmitterId.Type;
export const FactoryEventId = factoryId("FactoryEventId");
export type FactoryEventId = typeof FactoryEventId.Type;
export const FactoryWaitId = factoryId("FactoryWaitId");
export type FactoryWaitId = typeof FactoryWaitId.Type;

/** New on every runner start or re-lease. */
export const FactoryEmitterEpoch = PositiveInt.pipe(Schema.brand("FactoryEmitterEpoch"));
export type FactoryEmitterEpoch = typeof FactoryEmitterEpoch.Type;
/** One harness turn inside an attempt. A checkpointed continuation is a new epoch. */
export const FactoryTurnEpoch = PositiveInt.pipe(Schema.brand("FactoryTurnEpoch"));
export type FactoryTurnEpoch = typeof FactoryTurnEpoch.Type;
/** The lease's fencing number (plan 3.1); increases on every reassignment. */
export const FactoryLeaseFence = PositiveInt.pipe(Schema.brand("FactoryLeaseFence"));
export type FactoryLeaseFence = typeof FactoryLeaseFence.Type;
/** Only increases. Advanced only by a material steering command. */
export const FactoryIntentRevision = NonNegativeInt.pipe(Schema.brand("FactoryIntentRevision"));
export type FactoryIntentRevision = typeof FactoryIntentRevision.Type;
/** Coordinator order per request, gapless from 1. The client cursor. */
export const FactorySeq = PositiveInt.pipe(Schema.brand("FactorySeq"));
export type FactorySeq = typeof FactorySeq.Type;

export const FactoryEventKind = Schema.Literals([
  "action",
  "wait_opened",
  "wait_closed",
  "liveness",
  "effect",
  "decision",
  "steer",
  "evidence",
  "unknown",
]);
export type FactoryEventKind = typeof FactoryEventKind.Type;

/** Wait classes with frozen cold-start thresholds (A-11 3.3), plus the person-facing waits. */
export const FactoryWaitClass = Schema.Literals([
  "build_link",
  "test_run",
  "lint",
  "dependency_install",
  "tool",
  "approval",
  "user_input",
  "scheduler_slot",
  "path_overlap",
  "unclassified",
]);
export type FactoryWaitClass = typeof FactoryWaitClass.Type;

/** "unknown": the probe could not see the work; it never counts as no progress (Fable, B1-4). */
export const FactoryProbeResult = Schema.Literals(["progress", "no_progress", "unknown"]);
export type FactoryProbeResult = typeof FactoryProbeResult.Type;

/** What a probe can measure: output growth, or CPU time across the process tree. */
export const FactoryProbeSignal = Schema.Literals(["output", "cpu"]);
export type FactoryProbeSignal = typeof FactoryProbeSignal.Type;

/** Bounded so an envelope never carries a transcript; labels are sanitized summaries. */
const FACTORY_LABEL_MAX_CHARS = 160;
const FACTORY_PAYLOAD_MAX_BYTES = 2_048;

const FactoryLabel = Schema.String.check(Schema.isMaxLength(FACTORY_LABEL_MAX_CHARS));

export const FactoryActionPayload = Schema.Struct({
  type: Schema.Literal("action"),
  /** Tool call, file change, message, checkpoint: the upstream item kind. */
  itemKind: TrimmedNonEmptyString,
});

export const FactoryWaitOpenedPayload = Schema.Struct({
  type: Schema.Literal("wait_opened"),
  waitId: FactoryWaitId,
  waitClass: FactoryWaitClass,
  /** Who or what unblocks it, shown as "Waiting on (name)". */
  unblocker: FactoryLabel,
  warnMs: PositiveInt,
  /** Null: the class has no preregistered deadline, so it can never read "Appears stuck". */
  deadlineMs: Schema.NullOr(PositiveInt),
  /** A command's key: an HMAC of its trimmed text under the request's secret. Never shown. */
  commandKey: Schema.optional(TrimmedNonEmptyString),
});

export const FactoryWaitClosedPayload = Schema.Struct({
  type: Schema.Literal("wait_closed"),
  waitId: FactoryWaitId,
  outcome: Schema.Literals(["completed", "failed", "cancelled"]),
  /** A normalized failure signature; three equal ones in a row count as repeated (A-11 3.3). */
  failureSignature: Schema.optional(TrimmedNonEmptyString),
  /** As on the opening: repeated failures are counted per command key (Fable 15:55). */
  commandKey: Schema.optional(TrimmedNonEmptyString),
});

/** The epoch-opening handshake, a current-epoch check-in, or a probe of an open wait. */
export const FactoryLivenessPayload = Schema.Struct({
  type: Schema.Literals(["handshake", "check_in", "probe"]),
  /** Runner clock minus coordinator clock. Null when it could not be measured. */
  clockOffsetMs: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Half the measurement round trip. Over the 2 s tolerance counts as unmeasured. */
  clockUncertaintyMs: Schema.optional(Schema.Number),
  /** Probe only. */
  waitId: Schema.optional(FactoryWaitId),
  probe: Schema.optional(FactoryProbeResult),
  /** The signals this probe could see; output alone marks an "output-only probe" run. */
  measuredSignals: Schema.optional(Schema.Array(FactoryProbeSignal)),
  /** The measured signals that grew since the last probe. */
  grewSignals: Schema.optional(Schema.Array(FactoryProbeSignal)),
  /** Probe only, where the CPU signal applies: CPU used since the last sample; null if unknown. */
  cpuDeltaMs: Schema.optional(Schema.NullOr(NonNegativeInt)),
  /** Probe only, where the CPU signal applies and could not be measured: why (reported per harness). */
  cpuUnknownCause: Schema.optional(
    Schema.Literals([
      "harness_pid_unknown",
      "process_table_failed",
      "cpu_helper_unavailable",
      "no_baseline",
      "process_changed",
      "shared_harness_busy",
    ]),
  ),
});

export const FactoryEvidencePayload = Schema.Struct({
  type: Schema.Literal("evidence"),
  artifactRef: TrimmedNonEmptyString,
  store: Schema.optional(Schema.Literals(["ambient", "verification"])),
  snapshotId: Schema.optional(TrimmedNonEmptyString),
});

export const FactoryUnknownPayload = Schema.Struct({
  type: Schema.Literal("unknown"),
  upstreamType: FactoryLabel,
  /** Size of the dropped upstream payload. The payload itself is never stored. */
  droppedBytes: NonNegativeInt,
});

/**
 * Payload for `steer`, `decision` and `effect`, decoded by factorySteering.ts. Bounded JSON with
 * a sub-discriminator; the panel reads `type` and a few known fields.
 */
export const FactorySteeringPayload = Schema.Record(Schema.String, Schema.Json).check(
  Schema.makeFilter(
    (value) =>
      (typeof value["type"] === "string" &&
        new TextEncoder().encode(JSON.stringify(value)).byteLength <= FACTORY_PAYLOAD_MAX_BYTES) ||
      `a steering payload needs a string type and at most ${FACTORY_PAYLOAD_MAX_BYTES} bytes`,
  ),
);
export type FactorySteeringPayload = typeof FactorySteeringPayload.Type;

export const FactoryEventPayload = Schema.Union([
  FactoryActionPayload,
  FactoryWaitOpenedPayload,
  FactoryWaitClosedPayload,
  FactoryLivenessPayload,
  FactoryEvidencePayload,
  FactoryUnknownPayload,
  FactorySteeringPayload,
]);
export type FactoryEventPayload = typeof FactoryEventPayload.Type;

/** Everything an emitter supplies. The coordinator assigns the rest on append. */
export const FactoryEventInput = Schema.Struct({
  eventId: FactoryEventId,
  requestId: FactoryRequestId,
  runId: Schema.NullOr(FactoryRunId),
  stepId: Schema.NullOr(FactoryStepId),
  attemptId: Schema.NullOr(FactoryAttemptId),
  /** Null for events outside any turn (coordinator probes, request-level decisions). */
  turnEpoch: Schema.NullOr(FactoryTurnEpoch),
  leaseFence: Schema.NullOr(FactoryLeaseFence),
  emitterId: FactoryEmitterId,
  emitterEpoch: FactoryEmitterEpoch,
  /** Order inside one emitter epoch; with emitter id and epoch, the deduplication key. */
  sourceSeq: NonNegativeInt,
  /** Source time, emitter clock, epoch milliseconds. */
  observedAt: Schema.Number,
  /** Arrived from a buffer or replay rather than live. */
  replayed: Schema.Boolean,
  kind: FactoryEventKind,
  label: FactoryLabel,
  payload: FactoryEventPayload,
  /** The revision the emitter was working under; omitted, the coordinator stamps the current one. */
  intentRevision: Schema.optional(FactoryIntentRevision),
});
export type FactoryEventInput = typeof FactoryEventInput.Type;

/** The stored, sequenced envelope. */
export const FactoryEvent = Schema.Struct({
  ...FactoryEventInput.fields,
  seq: FactorySeq,
  /** Coordinator time at commit, epoch milliseconds. Contact uses this. */
  receivedAt: Schema.Number,
  /** The producer's revision, or the one current when the coordinator accepted it. */
  intentRevision: FactoryIntentRevision,
  /** Failed the fencing check (N2): kept for the developer trace, never advances state. */
  late: Schema.Boolean,
});
export type FactoryEvent = typeof FactoryEvent.Type;

/** What the PM sees (plan 3.3). The viewer's own "offline" state is the client's, never this. */
export const FactoryActivityState = Schema.Literals([
  "working",
  "waiting_on",
  "waiting_unknown",
  "longer_than_usual",
  "appears_stuck",
  "contact_lost",
  "needs_you",
  "blocked",
  "idle",
  /** B1-18: no open turn while the factory is frozen; freeze is the reason, not a stall. */
  "paused",
]);
export type FactoryActivityState = typeof FactoryActivityState.Type;

/**
 * Durable client projection (B1-6). Plain JSON: the server persists it per request and a client
 * with an expired cursor restores from it, then replays events after `cursor`.
 */
/** The latest item of one stream, with what is needed to order a buffered one against it. */
const FactoryStreamLast = Schema.NullOr(
  Schema.Struct({
    label: Schema.String,
    kind: FactoryEventKind,
    seq: FactorySeq,
    emitterId: FactoryEmitterId,
    emitterEpoch: FactoryEmitterEpoch,
    sourceSeq: NonNegativeInt,
    observedAt: Schema.Number,
    receivedAt: Schema.Number,
  }),
);

export const FactoryActivityProjection = Schema.Struct({
  cursor: NonNegativeInt,
  /** Per runner emitter: the epoch its opening handshake set and its last current contact. */
  contact: Schema.Record(
    Schema.String,
    Schema.Struct({ emitterEpoch: FactoryEmitterEpoch, lastContactAt: Schema.Number }),
  ),
  contactGaps: Schema.Array(
    Schema.Struct({
      emitterId: FactoryEmitterId,
      lostAt: Schema.Number,
      restoredAt: Schema.Number,
    }),
  ),
  /** Builder work: the last current action or confirmed effect. */
  lastUseful: FactoryStreamLast,
  quietSince: Schema.NullOr(Schema.Number),
  /** Plan 3.2: evidence and decisions keep their own "last", so neither hides stale work. */
  lastEvidence: FactoryStreamLast,
  lastDecision: FactoryStreamLast,
  /** The last few useful events, newest last, so quiet work still shows what happened. */
  recentActions: Schema.Array(
    Schema.Struct({ label: Schema.String, seq: FactorySeq, receivedAt: Schema.Number }),
  ),
  /** `${emitterId}#${emitterEpoch}` to offset; null when unmeasured or out of tolerance. */
  clockOffsets: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
  /** Open turns keyed by attempt id, with the emitter whose contact they depend on. */
  activeTurns: Schema.Record(Schema.String, Schema.Struct({ emitterId: FactoryEmitterId })),
  openWaits: Schema.Record(
    Schema.String,
    Schema.Struct({
      waitClass: FactoryWaitClass,
      unblocker: Schema.String,
      /** What is being waited on, e.g. the command. */
      label: Schema.String,
      /** The command's key, when the wait is a command. Never shown. */
      commandKey: Schema.optional(Schema.String),
      emitterId: FactoryEmitterId,
      attemptId: Schema.NullOr(FactoryAttemptId),
      stepId: Schema.NullOr(FactoryStepId),
      openedAt: Schema.Number,
      warnMs: PositiveInt,
      deadlineMs: Schema.NullOr(PositiveInt),
      /** The latest three probes taken at or after the deadline, in sample order (coordinator clock). */
      probesAfterDeadline: Schema.Array(
        Schema.Struct({ takenAt: Schema.Number, probe: FactoryProbeResult }),
      ),
    }),
  ),
  closedWaits: Schema.Array(Schema.String),
  /**
   * Per step id and command, within the step's current attempt: consecutive equal failure
   * signatures at that command's tail (Fable 15:38, keyed by command key per 15:55; a wait with no
   * key falls back to its label). The value's label is the coarse one shown.
   */
  failureStreaks: Schema.Record(
    Schema.String,
    Schema.Struct({ label: Schema.String, signature: Schema.String, count: PositiveInt }),
  ),
  /**
   * Per step id: its current attempt and when the fold first saw it. The step deadline runs from
   * there; only a new attempt restarts it. Older projections decode as none.
   */
  stepAttempts: Schema.Record(
    Schema.String,
    Schema.Struct({ attemptId: Schema.String, startedAt: Schema.Number }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Open "needs you" items keyed by command, hold or decision id, with their label. */
  needsYou: Schema.Record(Schema.String, Schema.String),
  /** Open blocked items keyed by command id, with their label. */
  blocked: Schema.Record(Schema.String, Schema.String),
  /**
   * Corrections handed off but not yet decided, keyed by command id (Fable Q4 condition 3):
   * waiting behind a tool, or delivered and not yet acted on. Older projections decode as none.
   */
  corrections: Schema.Record(
    Schema.String,
    Schema.Struct({
      phase: Schema.Literals(["waiting_on_tool", "delivered"]),
      deliveryId: Schema.String,
      label: Schema.String,
      since: Schema.Number,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /**
   * Failed Stops, keyed by command id (Fable 04:19 UTC): a notice on the step, never Blocked, open
   * until Steering's `stop.failure_cleared`. Older projections decode as none.
   */
  stopFailures: Schema.Record(
    Schema.String,
    Schema.Struct({ label: Schema.String, since: Schema.Number }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** B1-18: the factory's mode as last announced to this request. Older projections are open. */
  controlMode: Schema.Literals(["open", "drain", "freeze"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("open" as const)),
  ),
  /**
   * B1-4: per run id, every signal any probe in that run could see, sorted. Output without CPU
   * marks an "output-only probe" run (Fable's B1-4 ruling). Older projections decode as none seen.
   */
  probeSignals: Schema.Record(Schema.String, Schema.Array(FactoryProbeSignal)).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  lateCount: NonNegativeInt,
  unknownCount: NonNegativeInt,
});
export type FactoryActivityProjection = typeof FactoryActivityProjection.Type;

/** B1 live progress RPC methods. */
export const FACTORY_WS_METHODS = {
  subscribeActivity: "factory.subscribeActivity",
} as const;

export const FactorySubscribeActivityInput = Schema.Struct({
  requestId: FactoryRequestId,
  /** The client's cursor. Omitted, or older than the replay window, gets a snapshot first. */
  afterSeq: Schema.optional(NonNegativeInt),
});
export type FactorySubscribeActivityInput = typeof FactorySubscribeActivityInput.Type;

export const FactoryActivityStreamItem = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    projection: FactoryActivityProjection,
    /** Coordinator time when sent, for the client's clock offset. */
    serverNow: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("events"),
    events: Schema.Array(FactoryEvent),
    serverNow: Schema.Number,
  }),
]);
export type FactoryActivityStreamItem = typeof FactoryActivityStreamItem.Type;

export class FactoryActivityError extends Schema.TaggedError<FactoryActivityError>()(
  "FactoryActivityError",
  { message: Schema.String },
) {}
