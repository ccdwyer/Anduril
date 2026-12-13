import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../../serverActivation.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { FactoryAdmission, FactoryAdmissionError } from "../FactoryAdmission.ts";
import { FactoryTurnHookError, FactoryTurnHooks } from "../FactoryTurnHooks.ts";
import * as ClaudeSteerObserver from "./ClaudeSteerObserver.ts";
import * as FactoryAgentSendGate from "./FactoryAgentSendGate.ts";
import * as FactoryControlLift from "./FactoryControlLift.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as FactoryPublishFixture from "./FactoryPublishFixture.ts";
import * as FactoryUnheldSends from "./FactoryUnheldSends.ts";
import * as OutboundDispatcher from "./OutboundDispatcher.ts";
import * as OutboundEffectSender from "./OutboundEffectSender.ts";
import * as SteeringActionScan from "./SteeringActionScan.ts";
import * as SteeringApplication from "./SteeringApplication.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as SteeringConstraintChecker from "./SteeringConstraintChecker.ts";
import * as SteeringCoordinatorAdapter from "./SteeringCoordinatorAdapter.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringEscalations from "./SteeringEscalations.ts";
import * as SteeringResolution from "./SteeringResolution.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as SteeringRpc from "./SteeringRpc.ts";
import * as SteeringSignals from "./SteeringSignals.ts";
import * as SteeringStopHolds from "./SteeringStopHolds.ts";
import * as SteeringStops from "./SteeringStops.ts";
import * as SteeringUpstreamDelivery from "./SteeringUpstreamDelivery.ts";
import * as SteeringUpstreamTurnControl from "./SteeringUpstreamTurnControl.ts";

/**
 * Routing on the real coordinator and harnesses. One reference, so every user shares it. With a
 * classifier configured, a continuation waits for its Sends' verdicts (Fable 22:16 UTC Option A);
 * without one it starts at once, as before (condition 6).
 */
const layerRouting = Layer.unwrap(
  SteeringClassifierModel.classifierSelectionConfig.pipe(
    Effect.orElseSucceed(() => Option.none()),
    Effect.map((selection) =>
      SteeringRouting.layerWith({
        toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
        classificationWaitMs: Option.isSome(selection)
          ? SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS
          : 0,
        offerHoldBoundMs: Option.isSome(selection) ? SteeringRouting.OFFER_HOLD_BOUND_MS : 0,
      }),
    ),
  ),
).pipe(
  Layer.provideMerge(SteeringUpstreamDelivery.layer),
  // The Claude runner's own session state (one reference, so both sides share it).
  Layer.provideMerge(ClaudeSteerObserver.layerSessions),
  Layer.provideMerge(FactoryDrainControl.layer),
  Layer.provideMerge(SteeringCoordinatorAdapter.layer),
);

/** Q4: the Applied observer and the scan that feeds it, on routing's coordinator. */
const layerActionScan = SteeringActionScan.layer.pipe(
  Layer.provide(SteeringActionScan.layerHarness),
  Layer.provide(SteeringApplication.layer),
  Layer.provide(SteeringConstraintChecker.layerUncheckable),
  Layer.provide(layerRouting),
);

/**
 * B1-14: LP's ingestor calls this inside its transaction, right after the turn's end. That turn's
 * receipts seen before the end go first, so a steer the agent got is not blocked as unanswered.
 * Q4: the turn's Applied window then closes, once the action scan has read through this step,
 * before routing continues a steer into the next turn.
 */
export const layerTurnHooksOnRouting = Layer.effect(
  FactoryTurnHooks,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const routing = yield* SteeringRouting.SteeringRouting;
    const acknowledgePending = yield* SteeringSignals.pendingAcknowledger;
    const actions = yield* SteeringActionScan.SteeringActionScan;
    return {
      turnEnded: Effect.fn("SteeringRuntime.turnEnded")(
        function* ({ attemptId, turnEpoch }) {
          const [turn] = yield* sql<{ readonly native_turn_ref: string }>`
            SELECT native_turn_ref FROM factory_turns
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
          `;
          if (turn !== undefined) {
            yield* acknowledgePending(turn.native_turn_ref, { attemptId, turnEpoch });
            yield* actions.requestClose({
              attemptId,
              turnEpoch,
              nativeTurnRef: turn.native_turn_ref,
            });
          }
          yield* routing.turnEnded({ attemptId, turnEpoch });
        },
        Effect.mapError((cause) => new FactoryTurnHookError({ hook: "turnEnded", cause })),
      ),
      turnStarted: Effect.fn("SteeringRuntime.turnStarted")(
        (input) => routing.turnStarted(input),
        Effect.mapError((cause) => new FactoryTurnHookError({ hook: "turnStarted", cause })),
      ),
      attemptEnded: Effect.fn("SteeringRuntime.attemptEnded")(
        (input) => routing.attemptEnded(input),
        Effect.mapError((cause) => new FactoryTurnHookError({ hook: "attemptEnded", cause })),
      ),
      attemptRegistered: Effect.fn("SteeringRuntime.attemptRegistered")(
        (input) => routing.attemptRegistered(input),
        Effect.mapError((cause) => new FactoryTurnHookError({ hook: "attemptRegistered", cause })),
      ),
    };
  }),
);

export const layerTurnHooks = layerTurnHooksOnRouting.pipe(
  Layer.provide(Layer.mergeAll(layerRouting, SteeringSignals.layerReceipts, layerActionScan)),
);

/** B1-18: a failed read is an error to retry, never a refusal (which would keep a thread stock). */
export const layerAdmission = Layer.effect(
  FactoryAdmission,
  Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    return {
      admitsNewRequest: control.admitsNewRequest.pipe(
        Effect.mapError((cause) => new FactoryAdmissionError({ cause })),
      ),
    };
  }),
).pipe(Layer.provide(layerRouting));

/** The Stop-hold guard's sweep, on routing's coordinator and the upstream interrupt. */
export const layerStopHolds = SteeringStopHolds.layer.pipe(
  Layer.provide(SteeringUpstreamTurnControl.layer),
  Layer.provide(layerRouting),
);

/**
 * The classifier T3CODE_FACTORY_STEERING_CLASSIFIER names, or none. One value, so every user shares
 * one instance (layers memoize by reference). It runs the server's own `claude`, so it brings the
 * Node file system and process spawner with it rather than asking each runtime for them.
 */
const layerClassifierModel = SteeringClassifierModel.layer.pipe(Layer.provide(NodeServices.layer));

/** The abandoned-hold escalation's sweep, on routing's coordinator. */
const layerResolution = SteeringResolution.layer.pipe(
  Layer.provide(SteeringClassification.layer),
  Layer.provide(layerClassifierModel),
  Layer.provide(layerRouting),
);

/**
 * § 3.7 fixture (off by default): a dispatcher whose only remote is the fixture's local target.
 * Interrupted sends are marked ambiguous when it is built, before anything can dispatch.
 */
const layerFixtureDispatcher = Layer.effect(
  OutboundDispatcher.OutboundDispatcher,
  Effect.tap(OutboundDispatcher.OutboundDispatcher, (dispatcher) =>
    Effect.orDie(dispatcher.markInterruptedAmbiguous()),
  ),
).pipe(
  Layer.provide(
    OutboundDispatcher.layerWith({ sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS }),
  ),
  Layer.provide(FactoryPublishFixture.layerSender),
  Layer.provide(FactoryPublishFixture.layerTarget),
  Layer.provide(layerRouting),
);

/**
 * Publication: registers into the shared composite sender registry & OutboundDispatcher when
 * provided (S1-12 so B1 + B2 + C2 share freeze-lift and interrupted-ambiguity recovery), or falls
 * back to the standalone fixture dispatcher in B1-only environments.
 */
const layerPublication = Layer.unwrap(
  Effect.gen(function* () {
    if (!(yield* FactoryPublishFixture.enabled)) return FactoryPublishFixture.layerDisabled;
    // Checked before the dispatcher recovers effects or the target listens (Sol R3 S7).
    yield* FactoryPublishFixture.checkDelays;
    const registryOpt = yield* Effect.serviceOption(OutboundSenderRegistryPort);
    const dispatcherOpt = yield* Effect.serviceOption(OutboundDispatcher.OutboundDispatcher);
    if (Option.isSome(registryOpt) && Option.isSome(dispatcherOpt)) {
      const layerRegisterFixtureSender = Layer.effectDiscard(
        Effect.gen(function* () {
          const fixtureSender = yield* OutboundEffectSender.OutboundEffectSender;
          yield* registryOpt.value.register({
            effectType: "fixture.publish",
            capabilities: { idempotent: true, readback: true },
            send: fixtureSender.send,
            readback: fixtureSender.readback,
          });
        }),
      ).pipe(
        Layer.provide(FactoryPublishFixture.layerSender),
        Layer.provide(FactoryPublishFixture.layerTarget),
      );
      return FactoryPublishFixture.layerOn.pipe(
        Layer.provide(layerRegisterFixtureSender),
        Layer.provideMerge(
          Layer.succeed(OutboundDispatcher.OutboundDispatcher, dispatcherOpt.value),
        ),
      );
    }
    return FactoryPublishFixture.layerOn.pipe(Layer.provideMerge(layerFixtureDispatcher));
  }),
);

/** B1-18: the lift on routing; it claims kept effects again only where a dispatcher is wired. */
const layerLift = FactoryControlLift.layer.pipe(
  Layer.provide(layerPublication),
  Layer.provide(SteeringClassification.layer),
  Layer.provide(layerClassifierModel),
  Layer.provide(layerRouting),
);

const TOOL_WAIT_SWEEP = "10 seconds";
/** Fable Q10 (15:52 UTC) needs no synchronous detection; the composer also scans on read. */
const UNHELD_SCAN = "5 seconds";
/** Applied is not time-critical: the receipt shows "delivered, not yet acted on" until then. */
const ACTION_SCAN = "5 seconds";
/** Stop-hold guard: a run that restarts on a stopped step is stopped within about a second. */
const STOP_HOLD_SWEEP = "1 second";
/** A step settles on an attempt within seconds; the author may Send again meanwhile. */
const KEPT_CHANGING_SWEEP = "10 seconds";
/** Q4 4b: a revision follow-up must land before the hand-off's turn ends. */
const REVISION_FOLLOW_UP_SWEEP = "1 second";
/** Abandoned holds (register D8): minutes-long deadlines, so a few seconds late is enough. */
const ESCALATION_SWEEP = "5 seconds";

/** Off unless T3CODE_FACTORY=1, like the ingestor. */
export const layerWorkers = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    const routing = yield* SteeringRouting.SteeringRouting;
    const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
    const actions = yield* SteeringActionScan.SteeringActionScan;
    const stopHolds = yield* SteeringStopHolds.SteeringStopHolds;
    const resolution = yield* SteeringResolution.SteeringResolution;
    const lift = yield* FactoryControlLift.FactoryControlLift;
    const startedAt = yield* DateTime.now;
    yield* SteeringSignals.startAcknowledger;
    const logFailure = (task: string) =>
      Effect.catchCause((cause: unknown) =>
        Effect.logWarning("factory.steering.worker-failed", { task, cause }),
      );
    // Stops whose try ended with the last process (Fable 03:49 UTC).
    yield* forkParked(
      stopHolds.settleUnfinished(startedAt).pipe(logFailure("settleUnfinishedStops")),
    );
    // A lift from freeze the last process did not finish goes first, so held Sends keep their
    // place before any continuation; then continuations a crash left between claim and start.
    // A failed lift recovers none (Fable 06:08 UTC); a sweep retries it, after recovery is over.
    yield* forkParked(lift.recoverThenSweep);
    yield* forkParked(
      routing
        .expireToolWaits()
        .pipe(logFailure("expireToolWaits"), Effect.repeat(Schedule.spaced(TOOL_WAIT_SWEEP))),
    );
    yield* forkParked(
      routing
        .rerouteKeptChanging()
        .pipe(
          logFailure("rerouteKeptChanging"),
          Effect.repeat(Schedule.spaced(KEPT_CHANGING_SWEEP)),
        ),
    );
    yield* forkParked(
      routing
        .settleEndedContinuations()
        .pipe(
          logFailure("settleEndedContinuations"),
          Effect.repeat(Schedule.spaced(KEPT_CHANGING_SWEEP)),
        ),
    );
    // F1: a hand-off that waited for a restart continuation ending unregistered goes on. An owed
    // lift still starts first: the gate leaves continuations to it.
    yield* forkParked(
      routing
        .resumeContinuations()
        .pipe(
          logFailure("resumeContinuations"),
          Effect.repeat(Schedule.spaced(KEPT_CHANGING_SWEEP)),
          Effect.delay(KEPT_CHANGING_SWEEP),
        ),
    );
    // A hard crash skips each Claude session's end. Any tie from before this process started
    // belongs to a dead session; ending it lets the sweep carry its Send on (RUN-04).
    const processStartedAt = DateTime.makeUnsafe(Math.floor(performance.timeOrigin));
    yield* forkParked(
      routing
        .endDeadSessionTies(processStartedAt)
        .pipe(
          logFailure("endDeadSessionTies"),
          Effect.andThen(
            routing
              .carryReleased()
              .pipe(
                logFailure("carryReleased"),
                Effect.repeat(Schedule.spaced(KEPT_CHANGING_SWEEP)),
              ),
          ),
        ),
    );
    yield* forkParked(
      routing
        .followUpRevisions()
        .pipe(
          logFailure("followUpRevisions"),
          Effect.repeat(Schedule.spaced(REVISION_FOLLOW_UP_SWEEP)),
        ),
    );
    yield* forkParked(
      unheld.scan.pipe(logFailure("scanUnheldSends"), Effect.repeat(Schedule.spaced(UNHELD_SCAN))),
    );
    yield* forkParked(
      actions.scan.pipe(logFailure("scanActions"), Effect.repeat(Schedule.spaced(ACTION_SCAN))),
    );
    yield* forkParked(
      stopHolds.sweep.pipe(
        logFailure("sweepStopHolds"),
        Effect.repeat(Schedule.spaced(STOP_HOLD_SWEEP)),
      ),
    );
    yield* forkParked(
      resolution.escalateDue.pipe(
        logFailure("escalateDue"),
        Effect.repeat(Schedule.spaced(ESCALATION_SWEEP)),
      ),
    );
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerRouting,
      SteeringSignals.layerReceipts,
      FactoryUnheldSends.layer,
      layerActionScan,
      layerStopHolds,
      layerResolution,
      layerLift,
    ),
  ),
);

const forwardAmbientProjectRoles = Layer.unwrap(
  Effect.serviceOption(ProjectRolePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : Layer.empty,
    ),
  ),
);

/** B1-12: the composer's calls, on the same routing as delivery; with them, the § 3.7 fixture. */
export const layerRpc = Layer.merge(SteeringRpc.layer, layerPublication).pipe(
  Layer.provide(
    Layer.mergeAll(
      SteeringReceipts.layer,
      SteeringStops.layer,
      SteeringEscalations.layer,
      layerResolution,
      FactoryUnheldSends.layer,
      FactoryAgentSendGate.layer,
      FactoryControlLift.layer.pipe(Layer.provide(layerPublication)),
      forwardAmbientProjectRoles,
    ).pipe(
      Layer.provideMerge(SteeringClassification.layer),
      Layer.provideMerge(layerClassifierModel),
      Layer.provideMerge(SteeringUpstreamTurnControl.layer),
      Layer.provideMerge(ClaudeSteerObserver.layerSessions),
      Layer.provideMerge(layerRouting),
    ),
  ),
);
