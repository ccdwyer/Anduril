/**
 * Fable Q9 (2026-12-06 06:20 UTC), the scoring prerequisite: two principals injected at the
 * `SteeringIdentity` lookup, run through the real steering RPC handlers. Person A is the
 * request's PM and the pilot lead, person B holds no role, and a third principal owns the project.
 */
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  type FactoryEvent,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import {
  type FACTORY_STEERING_WS_METHODS,
  SteeringSendRequest,
} from "@t3tools/contracts/factorySteeringRpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import {
  escalationRecipients,
  renderEscalationRecipientLines,
} from "../../../../../scripts/factory/b1/qualification/abandoned.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as ClaudeSteerObserver from "./ClaudeSteerObserver.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as SteeringCoordinatorAdapter from "./SteeringCoordinatorAdapter.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import * as SteeringResolution from "./SteeringResolution.ts";
import * as SteeringRpc from "./SteeringRpc.ts";
import * as SteeringRuntime from "./SteeringRuntime.ts";

const requestId = FactoryRequestId.make("request:two-principals");
const rootThread = "thread-root";
const childThread = "thread-child";
const childAttempt = FactoryAttemptId.make("attempt:child");
const stepOf = (thread: string) => FactoryStepId.make(`step:${thread}`);
const childStep = stepOf(childThread);

const operate = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
type Session = SteeringRpc.SteeringRpcSession;
const sessionA: Session = { subject: "person-a-device", scopes: operate };
const sessionB: Session = { subject: "person-b-device", scopes: operate };
const sessionOwner: Session = { subject: "owner-device", scopes: operate };

const personA = SteeringAuthorId.make("person:a");
const personB = SteeringAuthorId.make("person:b");
const owner = SteeringAuthorId.make("person:owner");

/** The project owner, changed by a test between sweeps; null is a project with no owner. */
interface OwnerOf {
  current: SteeringAuthorId | null;
}
/** What the identity answers for any other request, so a lookup of the wrong one shows (Sol S2). */
const wrongRequestOwner = SteeringAuthorId.make("person:wrong-request");

const principals = (ownerOf: OwnerOf = { current: owner }) =>
  Layer.succeed(
    SteeringIdentity.SteeringIdentity,
    SteeringIdentity.SteeringIdentity.of({
      actorOf: (session) =>
        ({ "person-a-device": personA, "person-b-device": personB, "owner-device": owner })[
          session.subject
        ] ?? null,
      projectOwner: (id) => (id === requestId ? ownerOf.current : wrongRequestOwner),
      requestPm: () => personA,
      controlRoleOf: (actor) => (actor === owner ? "owner" : actor === personA ? "lead" : null),
    }),
  );

const makeLayer = (identity = principals()) => {
  const dispatched: Array<unknown> = [];
  const interrupted: Array<unknown> = [];
  const upstream = Layer.merge(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: (threadId) =>
        Effect.succeed({
          runs: [
            threadId === rootThread
              ? { id: "run-root", providerInstanceId: "codex", modelSelection: {} }
              : { id: "run-child", providerInstanceId: "codex", modelSelection: {} },
          ],
        } as never),
      getThreadShell: () => Effect.succeed({ projectId: ProjectId.make("project") } as never),
      dispatch: (command) =>
        Effect.sync(() => void dispatched.push(command)).pipe(Effect.as({} as never)),
      interruptThread: (input) =>
        Effect.sync(() => void interrupted.push(input)).pipe(Effect.as({} as never)),
    }),
    Layer.mock(ProviderInstanceRegistry)({
      getInstance: (id) =>
        Effect.succeed({
          driverKind: id === ProviderInstanceId.make("claude") ? "claudeAgent" : "codex",
        } as never),
    }),
  );
  const layer = SteeringRuntime.layerRpc.pipe(
    Layer.merge(ClaudeSteerObserver.layerSessions),
    Layer.merge(SteeringRuntime.layerStopHolds),
    Layer.merge(SteeringRuntime.layerTurnHooks),
    // Classification, to await a verdict: it is idempotent, so the test's call settles the one
    // the Send started in the background, on the same layer values the runtime uses inside.
    Layer.merge(SteeringClassification.layer),
    // § 3.7 abandoned hold: the escalation sweep as the runtime builds it, on its default deadlines.
    Layer.merge(SteeringResolution.layer.pipe(Layer.provide(SteeringClassification.layer))),
    Layer.provide(SteeringClassifierModel.layerUnconfigured),
    Layer.provide(FactoryDrainControl.layer),
    Layer.provideMerge(SteeringCoordinatorAdapter.layer),
    Layer.provideMerge(FactoryCoordinator.layer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(Layer.mergeAll(identity, upstream)),
    Layer.provide(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
      ),
    ),
  );
  return { dispatched, interrupted, layer };
};

/** A root and a running Codex child with its turn open. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  for (const [thread, parent, label] of [
    [rootThread, null, "Root"],
    [childThread, stepOf(rootThread), "Icons"],
  ] as const) {
    yield* sql`
      INSERT INTO factory_threads (thread_id, request_id, step_id, parent_step_id, label)
      VALUES (${thread}, ${requestId}, ${stepOf(thread)}, ${parent}, ${label})
    `;
  }
  yield* coordinator.registerAttempt({
    requestId,
    runId: FactoryRunId.make("run-root"),
    stepId: stepOf(rootThread),
    parentStepId: null,
    attemptId: FactoryAttemptId.make("attempt:root"),
    label: rootThread,
  });
  yield* coordinator.registerAttempt({
    requestId,
    runId: FactoryRunId.make("run-child"),
    stepId: childStep,
    parentStepId: stepOf(rootThread),
    attemptId: childAttempt,
    label: childThread,
  });
  yield* coordinator.beginTurn(childAttempt, "provider-turn:child");
});

const decodeSendRequest = Schema.decodeEffect(SteeringSendRequest);
const sendTo = (
  commandId: string,
  kind: "steer" | "scope_change" = "steer",
  expectedIntentRevision = 0,
): SteeringSendRequest => ({
  commandId: CommandId.make(commandId),
  requestId,
  target: { stepId: childStep, seenAttemptId: childAttempt },
  expectedIntentRevision: FactoryIntentRevision.make(expectedIntentRevision),
  kind,
  content: "Use the new icon.",
});

const actors = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql<{
      readonly command_id: string;
      readonly action: string;
      readonly principal: string;
      readonly session_subject: string;
    }>`SELECT command_id, action, principal, session_subject FROM factory_steering_actors ORDER BY seq`,
);

type Write = (
  rpc: SteeringRpc.SteeringRpc["Service"],
  session: Session,
) => Effect.Effect<object, { readonly reason: string }>;

const aCommand = CommandId.make("command:a");
const aStop = CommandId.make("stop:a");

/**
 * Every steering write, each aimed at person A's command or Stop. Keyed by the method list, so a
 * new method cannot skip the check.
 */
const writesOnA = {
  getComposerState: null,
  send: null,
  confirm: (rpc, session) =>
    rpc.confirm(
      { commandId: aCommand, seenIntentRevision: FactoryIntentRevision.make(0) },
      session,
    ),
  withdraw: (rpc, session) => rpc.withdraw({ commandId: aCommand }, session),
  clarify: (rpc, session) =>
    rpc.clarify({ commandId: aCommand, classification: "immaterial" }, session),
  escalate: (rpc, session) => rpc.escalate({ commandId: aCommand }, session),
  stop: (rpc, session) =>
    rpc.stop({ commandId: CommandId.make("stop:b"), requestId, stepId: childStep }, session),
  releaseStop: (rpc, session) => rpc.releaseStop({ stopCommandId: aStop }, session),
  setControl: (rpc, session) =>
    rpc.setControl({ mode: "drain", reason: TrimmedNonEmptyString.make("drill") }, session),
  getControl: null,
} satisfies Record<keyof typeof FACTORY_STEERING_WS_METHODS, Write | null>;

it.effect("keeps a stored correction with its original author across an account switch", () => {
  const { layer, dispatched } = makeLayer();
  return Effect.gen(function* () {
    const rpc = yield* SteeringRpc.SteeringRpc;
    yield* seed;
    const pending = yield* decodeSendRequest({
      ...sendTo(aCommand),
      expectedAuthor: personA,
    });
    const refused = yield* Effect.flip(rpc.send(pending, sessionB));
    assert.equal(refused.reason, "not_permitted");
    assert.deepEqual(yield* actors, []);
    assert.deepEqual(dispatched, []);
    yield* rpc.send(pending, sessionA);
    const state = yield* rpc.getComposerState({ requestId }, sessionA);
    assert.deepEqual(
      state.receipts.map((record) => record.send.author),
      [personA],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("person B holds none of person A's powers, on every steering write", () => {
  const { layer, dispatched, interrupted } = makeLayer();
  return Effect.gen(function* () {
    const rpc = yield* SteeringRpc.SteeringRpc;
    const sql = yield* SqlClient.SqlClient;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* seed;
    yield* rpc.send(sendTo(aCommand), sessionA);
    // No classifier model is configured, so the hold stays ambiguous until its author clarifies it.
    assert.equal((yield* classification.classify(aCommand)).classification, "ambiguous");
    // Blocked, so escalate reaches its permission check.
    yield* sql`
      UPDATE factory_steering_commands
      SET delivery_state = 'blocked', blocked_reason = 'tool_wait_deadline'
      WHERE command_id = ${aCommand}
    `;
    yield* rpc.stop({ commandId: aStop, requestId, stepId: childStep }, sessionA);
    const before = { actors: (yield* actors).length, sent: dispatched.length };
    const stops = interrupted.length;

    for (const [method, call] of Object.entries(writesOnA)) {
      if (call === null) continue;
      const error = yield* Effect.flip((call as Write)(rpc, sessionB));
      assert.equal(error.reason, "not_permitted", method);
    }
    // A refusal writes nothing and reaches no agent.
    assert.equal((yield* actors).length, before.actors);
    assert.deepEqual([dispatched.length, interrupted.length], [before.sent, stops]);
    assert.equal((yield* rpc.getComposerState({ requestId }, sessionB)).controlMode, "open");

    // Person B may still Send, and resolve only what B wrote.
    const bCommand = CommandId.make("command:b");
    yield* rpc.send(sendTo(bCommand), sessionB);
    const bEntry = (yield* rpc.getComposerState({ requestId }, sessionB)).receipts.find(
      (receipt) => receipt.commandId === bCommand,
    );
    assert.equal(bEntry?.send.author, personB);
    assert.deepEqual(yield* rpc.withdraw({ commandId: bCommand }, sessionB), {
      alreadyDone: false,
    });
    // The author, or the project owner, acts on person A's command.
    assert.deepEqual(
      yield* rpc.clarify({ commandId: aCommand, classification: "immaterial" }, sessionA),
      { alreadyDone: false },
    );
    assert.deepInclude(yield* rpc.escalate({ commandId: aCommand }, sessionA), {
      by: personA,
      recipient: owner,
    });
    assert.deepEqual(yield* rpc.withdraw({ commandId: aCommand }, sessionOwner), {
      alreadyDone: false,
    });
    // The PM's Stop is lifted by the owner.
    assert.deepEqual(yield* rpc.releaseStop({ stopCommandId: aStop }, sessionOwner), {
      outcome: "released",
      heldBy: null,
    });
    // Fable Q5 (b): the lead tightens the control but never loosens it; only the owner does.
    assert.equal(
      (yield* rpc.setControl(
        { mode: "drain", reason: TrimmedNonEmptyString.make("drill") },
        sessionA,
      )).mode,
      "drain",
    );
    // The same mode again, and the lead's loosen, change nothing and record no actor (Sol S1).
    const afterDrain = (yield* actors).length;
    assert.deepInclude(
      yield* rpc.setControl(
        { mode: "drain", reason: TrimmedNonEmptyString.make("again") },
        sessionA,
      ),
      { changed: false, mode: "drain" },
    );
    const loosen = yield* Effect.flip(
      rpc.setControl({ mode: "open", reason: TrimmedNonEmptyString.make("drill over") }, sessionA),
    );
    assert.equal(loosen.reason, "loosen_needs_owner");
    assert.equal((yield* actors).length, afterDrain);
    assert.deepInclude(
      yield* rpc.setControl(
        { mode: "open", reason: TrimmedNonEmptyString.make("drill over") },
        sessionOwner,
      ),
      { changed: true, mode: "open", previousMode: "drain" },
    );

    // Each accepted command write (send, stop, clarify, escalate, withdraw, release_stop) names its
    // own principal and the session it came from; control changes are joined to theirs below.
    const recorded = (yield* actors).map((row) => [
      row.command_id,
      row.action,
      row.principal,
      row.session_subject,
    ]);
    for (const expected of [
      [aCommand, "send", personA, sessionA.subject],
      [aStop, "stop", personA, sessionA.subject],
      [bCommand, "send", personB, sessionB.subject],
      [bCommand, "withdraw", personB, sessionB.subject],
      [aCommand, "clarify", personA, sessionA.subject],
      [aCommand, "escalate", personA, sessionA.subject],
      [aCommand, "withdraw", owner, sessionOwner.subject],
      [aStop, "release_stop", owner, sessionOwner.subject],
    ])
      assert.deepInclude(recorded, expected);
    // Person B's session never wrote under another principal.
    assert.isTrue(
      recorded.every(
        ([, , principal, subject]) => (subject === sessionB.subject) === (principal === personB),
      ),
    );
    // Q9 (Steering `2794f70f41`): each accepted control change names its principal and session in
    // an actor row keyed `control:<seq>`. B's refusal, A's unchanged drain and A's refused loosen
    // record nothing.
    const changes = yield* sql<{
      readonly mode: string;
      readonly set_by: string;
      readonly role: string;
      readonly action: string;
      readonly principal: string;
      readonly session_subject: string;
    }>`
      SELECT c.mode, c.set_by, c.role, a.action, a.principal, a.session_subject
      FROM factory_steering_control_changes c
      JOIN factory_steering_actors a ON a.command_id = 'control:' || c.seq
      ORDER BY c.seq
    `;
    assert.deepEqual(changes, [
      {
        mode: "drain",
        set_by: personA,
        role: "lead",
        action: "set_control",
        principal: personA,
        session_subject: sessionA.subject,
      },
      {
        mode: "open",
        set_by: owner,
        role: "owner",
        action: "set_control",
        principal: owner,
        session_subject: sessionOwner.subject,
      },
    ]);
    assert.lengthOf(yield* sql`SELECT 1 FROM factory_steering_control_changes`, 2);
    assert.lengthOf(
      yield* sql`SELECT 1 FROM factory_steering_actors WHERE action = 'set_control'`,
      2,
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "two material commands from two principals: the second waits for its own author to confirm",
  () => {
    const { layer, dispatched } = makeLayer();
    return Effect.gen(function* () {
      const rpc = yield* SteeringRpc.SteeringRpc;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* seed;
      const first = CommandId.make("command:first");
      const second = CommandId.make("command:second");
      assert.equal(
        (yield* rpc.send(sendTo(first, "scope_change"), sessionA)).deliveryState,
        "routed",
      );
      // A scope change is material: its classification advances the revision.
      const classified = yield* classification.classify(first);
      assert.equal(classified.classification, "material");
      assert.equal(yield* coordinator.currentIntentRevision(requestId), 1);
      const sent = dispatched.length;

      // Person B's scope change still expects revision 0: held for B, never delivered.
      const held = yield* rpc.send(sendTo(second, "scope_change"), sessionB);
      assert.equal(held.deliveryState, "needs_confirmation");
      assert.equal(dispatched.length, sent);
      const entry = (yield* rpc.getComposerState({ requestId }, sessionB)).receipts.find(
        (receipt) => receipt.commandId === second,
      );
      assert.equal(entry?.send.author, personB);
      assert.deepEqual(
        entry?.confirmation?.changes.map((change) => [change.revision, change.author]),
        [[1, personA]],
      );

      // Person A, though the PM, cannot confirm, withdraw or clarify person B's Send.
      for (const refused of [
        rpc.confirm(
          { commandId: second, seenIntentRevision: FactoryIntentRevision.make(1) },
          sessionA,
        ),
        rpc.withdraw({ commandId: second }, sessionA),
        rpc.clarify({ commandId: second, classification: "material" }, sessionA),
      ]) {
        assert.equal((yield* Effect.flip(refused)).reason, "not_permitted");
      }
      assert.equal(dispatched.length, sent);

      // Person B confirms having seen person A's change; only then is the Send delivered.
      assert.deepEqual(
        yield* rpc.confirm(
          { commandId: second, seenIntentRevision: FactoryIntentRevision.make(1) },
          sessionB,
        ),
        { alreadyDone: false },
      );
      assert.equal(dispatched.length, sent + 1);
      const recorded = (yield* actors).filter((row) => row.command_id === second);
      assert.deepEqual(
        recorded.map((row) => [row.action, row.principal, row.session_subject]),
        [
          ["send", personB, sessionB.subject],
          ["confirm", personB, sessionB.subject],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

/** The owner before the owner deadline, and after it: neither may appear in the owner's event. */
const ownerEarlier = SteeringAuthorId.make("person:owner-earlier");
const ownerLater = SteeringAuthorId.make("person:owner-later");

/** Each `hold.escalated` as written when it fired: level, recipient, and why nobody. */
const written = (events: ReadonlyArray<FactoryEvent>) =>
  events.flatMap((event) => {
    if (event.payload.type !== "hold.escalated") return [];
    const { level, recipient, recipientMissingReason } = event.payload as Record<string, unknown>;
    return [
      {
        level,
        recipient,
        hasRecipient: Object.hasOwn(event.payload, "recipient"),
        ...(recipientMissingReason === undefined ? {} : { recipientMissingReason }),
      },
    ];
  });

/**
 * § 3.7 abandoned hold, run through the real RPC, coordinator and identity: person A's Send held
 * ambiguous and never clarified, swept by the runtime's own `escalateDue` on the default deadlines.
 * The owner changes before and after the owner deadline, so the event shows who it went to when it
 * fired (Sol S1). Returns what was written and shown at each deadline, and the request's full stream.
 */
const abandonedHold = (input: {
  readonly dispatched: ReadonlyArray<unknown>;
  readonly ownerOf: OwnerOf;
  readonly ownerAtDeadline: SteeringAuthorId | null;
  readonly setup?: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
}) =>
  Effect.gen(function* () {
    const rpc = yield* SteeringRpc.SteeringRpc;
    const sql = yield* SqlClient.SqlClient;
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const classification = yield* SteeringClassification.SteeringClassification;
    const resolution = yield* SteeringResolution.SteeringResolution;
    input.ownerOf.current = ownerEarlier;
    yield* seed;
    yield* rpc.send(sendTo(aCommand), sessionA);
    assert.equal((yield* classification.classify(aCommand)).classification, "ambiguous");
    if (input.setup !== undefined) yield* input.setup;
    // The Send reaches the agent as a steer with its revision pending; the hold is on the revision.
    const sent = input.dispatched.length;
    const stream = coordinator.readEvents({ requestId, afterSeq: 0 });
    const shown = Effect.map(rpc.getComposerState({ requestId }, sessionA), (state) => {
      const { escalation, escalationRecipient, escalationRecipientMissingReason } =
        state.receipts.find((receipt) => receipt.commandId === aCommand)!.status;
      return [escalation, escalationRecipient, escalationRecipientMissingReason];
    });
    const sweep = (by: Parameters<typeof TestClock.adjust>[0]) =>
      Effect.flatMap(TestClock.adjust(by), () => resolution.escalateDue);

    assert.equal(yield* sweep("9 minutes"), 0);
    assert.deepEqual(yield* shown, [null, null, null]);
    assert.deepEqual(written(yield* stream), []);
    assert.equal(yield* sweep("1 minute"), 1);
    const atAuthor = { written: written(yield* stream), shown: yield* shown };

    assert.equal(yield* sweep("19 minutes"), 0);
    // Sol R2 S1: changed after the last sweep before the deadline, so no earlier lookup could hold it.
    input.ownerOf.current = input.ownerAtDeadline;
    assert.equal(yield* sweep("1 minute"), 1);
    const atOwner = { written: written(yield* stream), shown: yield* shown };
    // A later owner rewrites neither the event nor what the composer shows.
    input.ownerOf.current = ownerLater;
    assert.deepEqual(written(yield* stream), atOwner.written);
    assert.deepEqual(yield* shown, atOwner.shown);

    // Time never releases it.
    assert.equal(yield* sweep("10 hours"), 0);
    const holds = yield* sql<{ readonly hold_id: string; readonly state: string }>`
      SELECT hold_id, state FROM factory_steering_holds WHERE command_id = ${aCommand}
    `;
    assert.deepEqual(
      holds.map((hold) => hold.state),
      ["held"],
    );
    // Sol S3: both escalations belong to this hold and this command.
    const events = yield* stream;
    const escalations = events.filter((event) => event.payload.type === "hold.escalated");
    assert.lengthOf(escalations, 2);
    for (const event of escalations)
      assert.deepInclude(event.payload, { holdId: holds[0]!.hold_id, commandId: aCommand });
    // An escalation only records and shows: nothing more reaches the agent, the revision stays.
    assert.equal(input.dispatched.length, sent);
    assert.equal(yield* coordinator.currentIntentRevision(requestId), 0);
    return { atAuthor, atOwner, events };
  });

it.effect(
  "an abandoned hold escalates to its author, then to a different principal, the project owner",
  () => {
    const ownerOf: OwnerOf = { current: owner };
    const { layer, dispatched } = makeLayer(principals(ownerOf));
    return Effect.gen(function* () {
      const { atAuthor, atOwner, events } = yield* abandonedHold({
        dispatched,
        ownerOf,
        ownerAtDeadline: owner,
      });
      // Fable 03:16 and 19:53 UTC: each addressed principal is written in the event as it fired.
      const toAuthor = { level: "author", recipient: personA, hasRecipient: true };
      assert.deepEqual(atAuthor.written, [toAuthor]);
      assert.deepEqual(atAuthor.shown, ["author", personA, null]);
      assert.deepEqual(atOwner.written, [
        toAuthor,
        { level: "owner", recipient: owner, hasRecipient: true },
      ]);
      assert.deepEqual(atOwner.shown, ["owner", owner, null]);
      // Live Progress's reader, on the request's whole stream, counts both as named.
      const read = escalationRecipients([
        { trialId: "drill-abandoned-t1", harness: "codex", events },
      ]);
      assert.deepEqual(
        read.map((each) => [each.level, each.recipient]),
        [
          ["author", "named"],
          ["owner", "named"],
        ],
      );
      assert.deepEqual(renderEscalationRecipientLines(read), [
        "- `hold.escalated`, claudeAgent: 0 with a named recipient; 0 with no recipient (an anomaly).",
        "- `hold.escalated`, codex: 2 with a named recipient; 0 with no recipient (an anomaly).",
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "with no project owner, the owner's escalation still fires: an explicit null with the reason, the hold held",
  () => {
    const ownerOf: OwnerOf = { current: owner };
    const { layer, dispatched } = makeLayer(principals(ownerOf));
    return Effect.gen(function* () {
      const { atAuthor, atOwner, events } = yield* abandonedHold({
        dispatched,
        ownerOf,
        ownerAtDeadline: null,
      });
      assert.deepEqual(atAuthor.shown, ["author", personA, null]);
      // Fable 19:59 UTC: null, never omitted or empty, with `no_project_owner`; an owner named
      // afterwards changes nothing.
      assert.deepEqual(atOwner.written, [
        { level: "author", recipient: personA, hasRecipient: true },
        {
          level: "owner",
          recipient: null,
          hasRecipient: true,
          recipientMissingReason: "no_project_owner",
        },
      ]);
      assert.deepEqual(atOwner.shown, ["owner", null, "no_project_owner"]);
      const read = escalationRecipients([
        { trialId: "drill-abandoned-t2", harness: "codex", events },
      ]);
      assert.deepEqual(renderEscalationRecipientLines(read), [
        "- `hold.escalated`, claudeAgent: 0 with a named recipient; 0 with no recipient (an anomaly).",
        "- `hold.escalated`, codex: 1 with a named recipient; 1 with no recipient (an anomaly).",
        "  - **Anomaly: `hold.escalated` with no recipient in trial drill-abandoned-t2** (codex, owner level): no_project_owner (Fable 19:59 UTC).",
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "an author that does not read as a principal: the author's escalation is null with `no_author`",
  () => {
    const ownerOf: OwnerOf = { current: owner };
    const { layer, dispatched } = makeLayer(principals(ownerOf));
    return Effect.gen(function* () {
      // A Send through the RPC always names its author, so this is a store written by hand.
      const setup = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql`UPDATE factory_steering_commands SET author = ' ' WHERE command_id = ${aCommand}`,
      ).pipe(Effect.asVoid);
      const { atAuthor, atOwner, events } = yield* abandonedHold({
        dispatched,
        ownerOf,
        ownerAtDeadline: owner,
        setup,
      });
      const toNobody = {
        level: "author",
        recipient: null,
        hasRecipient: true,
        recipientMissingReason: "no_author",
      };
      assert.deepEqual(atAuthor.written, [toNobody]);
      assert.deepEqual(atAuthor.shown, ["author", null, "no_author"]);
      assert.deepEqual(atOwner.written, [
        toNobody,
        { level: "owner", recipient: owner, hasRecipient: true },
      ]);
      const read = escalationRecipients([
        { trialId: "drill-abandoned-t3", harness: "codex", events },
      ]);
      assert.deepEqual(
        read.map((each) => [each.level, each.recipient, each.why]),
        [
          ["author", "none", "no_author"],
          ["owner", "named", undefined],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);
