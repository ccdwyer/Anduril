import {
  FactoryAttemptId,
  type FactoryEmitterEpoch,
  type FactoryEmitterId,
  type FactoryEventId,
  type FactoryEventInput,
  type FactoryEventKind,
  FactoryRequestId,
  FactorySteeringPayload,
} from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  type SteeringBlindSource,
  SteeringEventPayload,
  type SteeringNotAppliedCause,
} from "@t3tools/contracts/factorySteering";
import { FACTORY_COORDINATOR_EMITTER_PREFIX } from "@t3tools/shared/factoryActivity";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import {
  SteeringCoordinatorError,
  SteeringCoordinatorPort,
  SteeringStaleRevision,
} from "./SteeringCoordinatorPort.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";

// Through JSON, so the envelope gets the plain bounded payload the coordinator stores.
const encodeSteering = Schema.encodeEffect(Schema.fromJsonString(SteeringEventPayload));
const decodeEnvelopePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FactorySteeringPayload),
);

/** Waits a person resolves are not tool waits: a steer goes in while you are being asked. */
const PERSON_WAIT_CLASSES: ReadonlySet<string> = new Set(["approval", "user_input"]);

/** The envelope's label bound; a long `reason` must not fail the append and its control change. */
const MAX_LABEL = 160;
const bounded = (label: string) =>
  label.length <= MAX_LABEL ? label : `${label.slice(0, MAX_LABEL - 1)}…`;

const kindOf = (type: SteeringEventPayload["type"]): FactoryEventKind =>
  type.startsWith("effect.") ? "effect" : type.startsWith("decision.") ? "decision" : "steer";

/** Each cause says what the factory saw, not more (Composer, agreed with Steering). */
const undeterminedLabel = (source: SteeringBlindSource | undefined): string => {
  switch (source) {
    // Fable, 22:50 UTC: never bound, so nothing the agent did could be judged against it.
    case "unclassified":
      return "Correction outcome not determined: the correction was never classified";
    case "start":
    case "prune":
    case "deletion":
    case undefined:
      return "Correction outcome not determined: the factory could not see part of the run";
  }
};

const notAppliedLabel = (
  cause: SteeringNotAppliedCause,
  source: SteeringBlindSource | undefined,
): string => {
  switch (cause) {
    case "ignored":
      return "Correction not acted on: no action after it reached the agent named it";
    case "speculative":
      return "Correction not confirmed: the agent's action did not show it had the changed plan";
    case "contradicted":
      return "Correction not followed: the agent's action broke one of its rules";
    case "not_determined":
      return undeterminedLabel(source);
    case "revision_not_delivered":
      // Fable 22:19 and 22:24 UTC: only a delivered hand-off gets a verdict, so it did reach the agent.
      return "Correction not confirmed: it reached the agent, which may have acted on it, but the changed plan did not reach it. Check its work before resending.";
  }
};

/** What the PM reads in the activity rows; ids and states only, never the instruction text. */
const labelOf = (payload: SteeringEventPayload, handOffUnknown = false): string => {
  switch (payload.type) {
    case "steer.received":
      return "Correction received";
    case "steer.needs_confirmation":
      return "Correction needs your confirmation: the plan changed since you wrote it";
    case "steer.confirmed":
      return "Correction confirmed";
    case "steer.withdrawn":
      // Fable 23:40 UTC (R3-4): after delivery it reads delivered, never withdrawn. A failed
      // hand-off may have reached the agent (Fable 01:00 UTC).
      if (payload.tooLate !== true) return "Correction withdrawn";
      return handOffUnknown
        ? "Correction withdrawn: it may already have reached the agent. Check its work before resending."
        : "Correction withdrawn too late: the agent had already received it";
    case "steer.escalated":
      // It only records and shows; nothing is resent (B1-13).
      return payload.reason === "stop_not_holding"
        ? "Stop that is not holding escalated to the project owner"
        : `Blocked correction escalated to the project owner: ${payload.reason.replaceAll("_", " ")}`;
    case "steer.retargeted":
      return "Correction moved to the step's current attempt";
    case "steer.undeliverable":
      return `Correction not delivered: ${payload.reason.replaceAll("_", " ")}`;
    case "steer.routed":
      // Routing only; "reached the agent" waits for the provider's own receipt.
      return "Sending the correction to the agent";
    case "steer.waiting_on_tool":
      return "Correction waits for the running tool";
    case "steer.blocked":
      // Not a failed delivery: the agent was never sent it (Fable, S11 ruling).
      return payload.reason === "adapter_cannot_deliver"
        ? "Correction not sent: this agent can't take corrections during a run yet"
        : payload.reason === "no_open_turn"
          ? "Correction not sent: the agent had no turn open to take it"
          : payload.reason === "no_next_turn"
            ? "Correction not sent: agents can't carry a correction into their next turn yet"
            : payload.reason === "step_stopped"
              ? "Correction not sent: the step is stopped and this message did not let it run again"
              : `Correction blocked: ${payload.reason.replaceAll("_", " ")}`;
    case "steer.delivered":
      return payload.withdrawnTooLate === true
        ? "Correction reached the agent; its withdrawal came too late"
        : "Correction reached the agent";
    case "steer.continued":
      return "Correction carried into the next turn";
    case "steer.continuation_dispatched":
      // Change B: work already waiting on the thread runs first.
      return payload.queuedAheadRunIds.length === 0
        ? "Correction sent as the step's next run"
        : "Correction sent as the step's next run, after work already waiting on this thread";
    case "steer.continuation_unconfirmed":
      // Fable 23:40 UTC (R3-1): neither delivered nor refused while it is asked again.
      return "Correction waiting: the factory could not confirm its next run was sent and keeps checking";
    case "steer.continuation_linked":
      // Fable 15:39 UTC: never a retry, reassignment or failure.
      return "Step continues in a new run with the correction (not a retry)";
    case "steer.applied":
      // The agent named it: an acknowledgement, not proof the work was done (Fable Q4).
      return "Correction acknowledged by the agent (not proof the work was done)";
    case "steer.not_applied":
      return notAppliedLabel(payload.cause, payload.blindSource);
    case "steer.verified":
      return payload.passed ? "Check passed" : `Check failed: ${payload.checkRef}`;
    case "stop.received":
      return "Stop requested";
    case "stop.delivered":
      // Fable 04:05 UTC: an accepted interrupt request is not a stopped run.
      return payload.settledBy === "interrupt_requested"
        ? "Stop sent: the factory asked the run to stop"
        : "Stopped";
    case "stop.run_ended":
      return "Stopped";
    case "stop.failed":
      // Fable 03:51 UTC: plain to the person, with Stop available again.
      return payload.settledBy === "startup"
        ? "Stop did not take: the server restarted before it reached the run. The step may continue; stop it again if needed"
        : "Stop failed";
    case "stop.reapplied":
      // Stop-hold guard (Fable 20:42 UTC): nobody let the step run again.
      return payload.inferredInFlight
        ? "Stop sent again: a message already sent before the Stop likely restarted the step"
        : "Stop sent again: a run restarted on the stopped step";
    case "stop.not_holding":
      return "Stop is not holding: the run restarted, or kept running, after the factory asked it to stop";
    case "schedule.refused":
      return payload.reason === "step_stopped"
        ? "Scheduled task not sent: a person stopped this step"
        : "Scheduled task not sent: the factory request is running";
    case "stop.failure_cleared":
      return payload.cause === "newer_stop"
        ? "Failed Stop closed: a newer Stop was sent"
        : "Failed Stop closed: the step is no longer running";
    case "stop.released":
      // Sol R1 S6: a newer Stop releases the older hold too.
      return "Stop hold released";
    case "hold.ambiguous":
      return "Publication held: the classifier is unsure";
    case "hold.escalated":
      // Fable 03:16 UTC: each escalation shows at its level, also where only the label shows.
      // Fable 19:59 UTC: one nobody could receive says so, never that it reached someone.
      if (payload.recipientMissingReason === "no_project_owner") {
        return "Publication held: needs your decision (escalated with no project owner to receive it)";
      }
      if (payload.recipientMissingReason === "no_author") {
        return "Publication held: needs your decision (escalated with no author to receive it)";
      }
      return payload.level === "owner"
        ? "Publication held: needs your decision (escalated to the project owner)"
        : "Publication held: needs your decision";
    case "hold.released":
      return "Publication released";
    case "hold.withdrawn":
      return "Publication hold withdrawn";
    case "hold.reopened":
      return "Re-checking a held publication against the new plan";
    case "hold.frozen":
      return "Held: the factory is frozen";
    case "decision.opened":
      return "Decision needed";
    case "decision.closed":
      return "Decision made";
    case "effect.claimed":
      return "Publishing";
    case "effect.confirmed":
      return "Published";
    case "effect.reconciled":
      return `Publication checked: ${payload.outcome.replaceAll("_", " ")}`;
    case "effect.ambiguous":
      return "Publication outcome unknown: needs a check";
    case "effect.blocked":
      return `Publication refused: ${payload.reason.replaceAll("_", " ")}`;
    // Fable 18:08 UTC: the mode and its reason; who set it is not shown in B1. The wording
    // matches Live Progress's mode line.
    case "control.changed":
      return payload.mode === "open"
        ? `Factory reopened (${payload.reason})`
        : payload.mode === "freeze"
          ? `Factory frozen: no new work starts (${payload.reason})`
          : `Factory draining: no new requests start (${payload.reason})`;
  }
};

/** Steering's port onto the Live Progress coordinator and its tables. */
export const layer = Layer.effect(
  SteeringCoordinatorPort,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const identity = yield* SteeringIdentity.SteeringIdentity;
    const roles = yield* Effect.serviceOption(ProjectRolePort);
    const fail = (operation: string) => (cause: unknown) =>
      new SteeringCoordinatorError({ operation, cause });
    const wrap =
      (operation: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.mapError(fail(operation)));

    return SteeringCoordinatorPort.of({
      currentIntentRevision: Effect.fn("SteeringCoordinatorAdapter.currentIntentRevision")(
        (requestId) => coordinator.currentIntentRevision(requestId),
        Effect.mapError(fail("currentIntentRevision")),
      ),
      stepTarget: Effect.fn("SteeringCoordinatorAdapter.stepTarget")(({ requestId, stepId }) =>
        sql<{ readonly attempt_id: string; readonly active: number }>`
          SELECT attempt_id, active FROM factory_attempts
          WHERE request_id = ${requestId} AND step_id = ${stepId}
          ORDER BY active DESC, lease_fence DESC LIMIT 1
        `.pipe(
          Effect.map(([row]) =>
            row === undefined
              ? ({ _tag: "Unknown" } as const)
              : row.active === 1
                ? ({
                    _tag: "Active",
                    currentAttemptId: FactoryAttemptId.make(row.attempt_id),
                  } as const)
                : ({
                    _tag: "Ended",
                    lastAttemptId: FactoryAttemptId.make(row.attempt_id),
                  } as const),
          ),
          wrap("stepTarget"),
        ),
      ),
      attemptOfRun: Effect.fn("SteeringCoordinatorAdapter.attemptOfRun")((runId) =>
        sql<{ readonly attempt_id: string }>`
          SELECT attempt_id FROM factory_attempts WHERE run_id = ${runId}
          ORDER BY lease_fence DESC LIMIT 1
        `.pipe(
          Effect.map(([row]) => (row === undefined ? null : FactoryAttemptId.make(row.attempt_id))),
          wrap("attemptOfRun"),
        ),
      ),
      projectOwner: Effect.fn("SteeringCoordinatorAdapter.projectOwner")((requestId) =>
        Effect.succeed(identity.projectOwner(requestId)),
      ),
      isProjectOwner: Effect.fn("SteeringCoordinatorAdapter.isProjectOwner")(function* (
        requestId,
        actor,
      ) {
        if (Option.isNone(roles) || !roles.value.principalByActorId)
          return identity.projectOwner(requestId) === actor;
        const project = yield* roles.value.getProjectForRequest(requestId);
        if (Option.isNone(project)) return false;
        const principal = yield* roles.value.principalByActorId(actor);
        return (
          Option.isSome(principal) &&
          principal.value.rolesByProject[project.value]?.includes("owner") === true
        );
      }, wrap("isProjectOwner")),
      requestPm: Effect.fn("SteeringCoordinatorAdapter.requestPm")(function* (requestId) {
        // Legacy steering can run without execution. A pinned submitter takes
        // precedence over the roster's default PM, even after revocation.
        const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table'
            AND name IN ('factory_execution_sql_migrations','factory_execution_correlations') LIMIT 1`;
        if (!installed) return identity.requestPm(requestId);
        const [row] = yield* sql<{ project_id: string; pm_actor_id: string | null }>`
            SELECT project_id, pm_actor_id FROM factory_execution_correlations WHERE request_id=${requestId}
          `;
        if (!row || row.pm_actor_id === null) return identity.requestPm(requestId);
        if (Option.isNone(roles))
          return identity.requestPm(requestId) === row.pm_actor_id
            ? SteeringAuthorId.make(row.pm_actor_id)
            : null;
        const project = yield* roles.value.getProjectForRequest(requestId);
        if (Option.getOrNull(project) !== row.project_id) return null;
        const actor = SteeringAuthorId.make(row.pm_actor_id);
        return (yield* roles.value.canAccessRequest(actor, requestId, "steer")) ? actor : null;
      }, wrap("requestPm")),
      latestTurnEpoch: Effect.fn("SteeringCoordinatorAdapter.latestTurnEpoch")((attemptId) =>
        sql<{ readonly turn_epoch: number | null }>`
          SELECT turn_epoch FROM factory_attempts WHERE attempt_id = ${attemptId}
        `.pipe(
          Effect.map(([row]) => row?.turn_epoch ?? null),
          wrap("latestTurnEpoch"),
        ),
      ),
      openTurnEpoch: Effect.fn("SteeringCoordinatorAdapter.openTurnEpoch")((attemptId) =>
        sql<{ readonly turn_epoch: number | null; readonly turn_open: number }>`
          SELECT turn_epoch, turn_open FROM factory_attempts
          WHERE attempt_id = ${attemptId} AND active = 1
        `.pipe(
          Effect.map(([row]) => (row?.turn_open === 1 ? row.turn_epoch : null)),
          wrap("openTurnEpoch"),
        ),
      ),
      // Agreed with Live Progress: the attempt's tool and command waits from the projection; of
      // several, the latest deadline (no frozen deadline counts as latest), so it waits for all.
      openToolWait: Effect.fn("SteeringCoordinatorAdapter.openToolWait")(
        function* (attemptId, waitId) {
          const [row] = yield* sql<{ readonly request_id: string }>`
            SELECT request_id FROM factory_attempts WHERE attempt_id = ${attemptId}
          `;
          if (row === undefined) return null;
          const projection = yield* coordinator.readProjection(
            FactoryRequestId.make(row.request_id),
          );
          const waits = Object.entries(projection.openWaits)
            .filter(
              ([id, wait]) =>
                (waitId === undefined || id === waitId) &&
                wait.attemptId === attemptId &&
                !PERSON_WAIT_CLASSES.has(wait.waitClass),
            )
            .map(([waitId, wait]) => ({
              waitId,
              waitClass: wait.waitClass,
              label: wait.label,
              deadlineAtMs: wait.deadlineMs === null ? null : wait.openedAt + wait.deadlineMs,
            }))
            .toSorted(
              (left, right) =>
                (right.deadlineAtMs ?? Infinity) - (left.deadlineAtMs ?? Infinity) ||
                left.waitId.localeCompare(right.waitId),
            );
          return waits[0] ?? null;
        },
        Effect.mapError(fail("openToolWait")),
      ),
      attemptBinding: Effect.fn("SteeringCoordinatorAdapter.attemptBinding")(
        (attemptId) => coordinator.attemptBinding(attemptId),
        Effect.mapError(fail("attemptBinding")),
      ),
      fenceCurrent: Effect.fn("SteeringCoordinatorAdapter.fenceCurrent")(
        (input) => coordinator.isCurrent(input),
        Effect.mapError(fail("fenceCurrent")),
      ),
      advanceIntentRevision: Effect.fn("SteeringCoordinatorAdapter.advanceIntentRevision")(
        (input) =>
          coordinator.advanceIntentRevision(input).pipe(
            Effect.catchTags({
              FactoryStaleRevision: () =>
                Effect.fail(new SteeringStaleRevision({ commandId: input.commandId })),
              FactoryCoordinatorError: (cause) => Effect.fail(fail("advanceIntentRevision")(cause)),
            }),
          ),
      ),
      activeRequests: Effect.fn("SteeringCoordinatorAdapter.activeRequests")(() =>
        sql<{ readonly request_id: string; readonly attempt_id: string }>`
          SELECT request_id, MIN(attempt_id) AS attempt_id FROM factory_attempts
          WHERE active = 1 GROUP BY request_id ORDER BY request_id
        `.pipe(
          Effect.map((rows) =>
            rows.map((entry) => ({
              requestId: FactoryRequestId.make(entry.request_id),
              attemptId: FactoryAttemptId.make(entry.attempt_id),
            })),
          ),
          wrap("activeRequests"),
        ),
      ),
      appendSteeringEvent: Effect.fn("SteeringCoordinatorAdapter.appendSteeringEvent")(
        function* ({ requestId, stepId, attemptId, sourceSeq, payload, handOffUnknown }) {
          const emitterId =
            `${FACTORY_COORDINATOR_EMITTER_PREFIX}steering:${requestId}` as FactoryEmitterId;
          yield* coordinator.appendEvent({
            eventId: `steering:${requestId}:${sourceSeq}` as FactoryEventId,
            requestId,
            runId: null,
            stepId,
            attemptId,
            turnEpoch: null,
            leaseFence: null,
            emitterId,
            emitterEpoch: 1 as FactoryEmitterEpoch,
            sourceSeq: sourceSeq as FactoryEventInput["sourceSeq"],
            observedAt: yield* coordinator.now,
            replayed: false,
            kind: kindOf(payload.type),
            label: bounded(labelOf(payload, handOffUnknown === true)),
            payload: yield* encodeSteering(payload).pipe(Effect.flatMap(decodeEnvelopePayload)),
          });
        },
        Effect.mapError(fail("appendSteeringEvent")),
      ),
    });
  }),
);
