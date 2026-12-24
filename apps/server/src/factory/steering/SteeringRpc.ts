import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import {
  type FactoryControlMode,
  SteeringAuthorId,
  type SteeringReceipt,
  SteeringSend,
  SteeringStopSettledBy,
} from "@t3tools/contracts/factorySteering";
import {
  FactorySteeringResolutionRefused,
  FactorySteeringSendRefused,
  FactorySteeringStateError,
  FactorySteeringStopRefused,
  FactorySteeringEscalateRefused,
  FactorySteeringReleaseStopRefused,
  FactorySteeringSetControlRefused,
  type SteeringClarifyInput,
  type SteeringComposerReceipt,
  type SteeringComposerState,
  type SteeringComposerStateInput,
  type SteeringComposerTargetView,
  type SteeringConfirmation,
  type SteeringConfirmationChange,
  type SteeringConfirmInput,
  type SteeringEscalateInput,
  type SteeringReleaseStopInput,
  type SteeringReleaseStopResult,
  type SteeringSetControlInput,
  type SteeringSetControlResult,
  type SteeringGetControlResult,
  SteeringReceiptStatus,
  type SteeringSendRequest,
  type SteeringStopInput,
  type SteeringDetectionGap,
  type SteeringFailedStopView,
  type SteeringStopHoldView,
  type SteeringUnheldMessage,
  type SteeringWithdrawInput,
} from "@t3tools/contracts/factorySteeringRpc";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type AuthenticatedSession, MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as FactoryAgentSendGate from "./FactoryAgentSendGate.ts";
import * as FactoryControlLift from "./FactoryControlLift.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as FactoryUnheldSends from "./FactoryUnheldSends.ts";
import { SteeringSessionSubject } from "./SteeringAttribution.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringEscalations from "./SteeringEscalations.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringResolution from "./SteeringResolution.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as SteeringStops from "./SteeringStops.ts";
import * as SteeringUpstreamDelivery from "./SteeringUpstreamDelivery.ts";
import { stepRunLive } from "./SteeringStopHolds.ts";

export type SteeringRpcSession = Pick<AuthenticatedSession, "scopes" | "subject"> & {
  readonly sessionId?: AuthenticatedSession["sessionId"] | undefined;
};

type ResolveResult = { readonly alreadyDone: boolean };

/**
 * B1-12: the PM composer's calls. Every actor comes from the session through SteeringIdentity;
 * each committed transition records the principal and the session subject (Fable's identity ruling).
 */
export class SteeringRpc extends Context.Service<
  SteeringRpc,
  {
    readonly getComposerState: (
      input: typeof SteeringComposerStateInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringComposerState, FactorySteeringStateError>;
    readonly send: (
      input: SteeringSendRequest,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringReceipt, FactorySteeringSendRefused>;
    readonly confirm: (
      input: typeof SteeringConfirmInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<ResolveResult, FactorySteeringResolutionRefused>;
    readonly withdraw: (
      input: typeof SteeringWithdrawInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<ResolveResult, FactorySteeringResolutionRefused>;
    readonly clarify: (
      input: typeof SteeringClarifyInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<ResolveResult, FactorySteeringResolutionRefused>;
    readonly stop: (
      input: typeof SteeringStopInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringStops.StopResult, FactorySteeringStopRefused>;
    readonly escalate: (
      input: typeof SteeringEscalateInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringEscalations.EscalateResult, FactorySteeringEscalateRefused>;
    readonly releaseStop: (
      input: typeof SteeringReleaseStopInput.Type,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringReleaseStopResult, FactorySteeringReleaseStopRefused>;
    readonly setControl: (
      input: SteeringSetControlInput,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringSetControlResult, FactorySteeringSetControlRefused>;
    readonly getControl: (
      input: Record<string, never>,
      session: SteeringRpcSession,
    ) => Effect.Effect<SteeringGetControlResult, FactorySteeringStateError>;
  }
>()("t3/factory/steering/SteeringRpc") {}

const decodeSend = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringSend));
// Rows are written only by steering; a row that fails to decode is a defect.
const decodeStatus = Schema.decodeUnknownSync(SteeringReceiptStatus);
const decodeSettledBy = Schema.decodeUnknownSync(SteeringStopSettledBy);

interface TargetRow {
  readonly thread_id: string;
  readonly step_id: string;
  readonly parent_step_id: string | null;
  readonly label: string;
  readonly attempt_id: string | null;
}

interface CommandRow {
  readonly command_id: string;
  readonly payload_json: string;
  readonly delivery_state: string;
  readonly expected_intent_revision: number;
  readonly blocked_reason: string | null;
  readonly wait_class: string | null;
  readonly wait_deadline_ms: number | null;
  readonly wait_label: string | null;
  readonly delivery_level: string | null;
  readonly continued_from_epoch: number | null;
  readonly not_applied: string | null;
  readonly not_applied_source: string | null;
  readonly checks: number;
  readonly failed_checks: number;
  readonly escalation: number | null;
  readonly escalation_recipient: string | null;
  readonly escalation_recipient_missing: string | null;
  readonly escalated_reason: string | null;
  readonly escalated_by: string | null;
  readonly escalated_to: string | null;
  readonly escalated_at: string | null;
  readonly resend_of: string | null;
  readonly duplicate_at: string | null;
  readonly withdrawn_at: string | null;
  readonly stopped_by: string | null;
  readonly target_attempt_id: string | null;
  readonly delivered_at: string | null;
  readonly continuation: string | null;
  readonly hold_frozen: number;
}

const statusOf = (row: CommandRow): SteeringReceiptStatus =>
  decodeStatus({
    blockedReason: row.delivery_state === "blocked" ? row.blocked_reason : null,
    toolWait:
      // Blocked past its deadline still names the tool it waited for (Composer, 2026-12-06).
      (row.delivery_state === "waiting_on_tool" ||
        (row.delivery_state === "blocked" && row.blocked_reason === "tool_wait_deadline")) &&
      row.wait_deadline_ms !== null
        ? {
            // The tool's own label; the composer writes the sentence around it.
            label: row.wait_label ?? row.wait_class ?? "tool",
            waitClass: row.wait_class ?? "tool",
            deadlineAtMs: row.wait_deadline_ms,
          }
        : null,
    deliveryLevel: row.delivery_level,
    continued: row.continued_from_epoch !== null,
    notApplied: row.not_applied,
    ...(row.not_applied_source === null ? {} : { notAppliedBlindSource: row.not_applied_source }),
    verified: row.checks === 0 ? null : { passed: row.failed_checks === 0 },
    escalation: row.escalation === 2 ? "owner" : row.escalation === 1 ? "author" : null,
    escalationRecipient: row.escalation_recipient,
    escalationRecipientMissingReason: row.escalation_recipient_missing,
    blockedEscalation:
      row.escalated_by === null ||
      row.escalated_to === null ||
      row.escalated_reason === null ||
      row.escalated_at === null
        ? null
        : {
            by: row.escalated_by,
            recipient: row.escalated_to,
            reason: row.escalated_reason,
            atMs: epochMillis(row.escalated_at),
          },
    duplicateAtMs: row.duplicate_at === null ? null : epochMillis(row.duplicate_at),
    stoppedBy: row.stopped_by,
    withdrawnTooLate: row.withdrawn_at !== null && row.delivery_state !== "withdrawn",
  });

const epochMillis = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const unheldMessage = (
  threadId: string,
  messageId: string,
  committedAt: string,
): SteeringUnheldMessage => ({
  threadId: ThreadId.make(threadId),
  messageId: MessageId.make(messageId),
  atMs: epochMillis(committedAt),
});

const make = Effect.gen(function* () {
  const sends = yield* FiberSet.make();
  const sql = yield* SqlClient.SqlClient;
  const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const receipts = yield* SteeringReceipts.SteeringReceipts;
  const routing = yield* SteeringRouting.SteeringRouting;
  const classification = yield* SteeringClassification.SteeringClassification;
  const resolution = yield* SteeringResolution.SteeringResolution;
  const stops = yield* SteeringStops.SteeringStops;
  const escalations = yield* SteeringEscalations.SteeringEscalations;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const lift = yield* FactoryControlLift.FactoryControlLift;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const port = yield* SteeringUpstreamDelivery.makePort;
  const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
  const agentSends = yield* FactoryAgentSendGate.FactoryAgentSendGate;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  // With the factory off nobody acts, so no stray receipt is written for a request that is not.
  const actorOf = (session: SteeringRpcSession): SteeringAuthorId | null =>
    enabled ? identity.actorOf(session) : null;

  const canReadScope = (session: SteeringRpcSession): boolean =>
    session.scopes.includes(AuthOrchestrationReadScope) ||
    session.scopes.includes(AuthOrchestrationOperateScope);

  const canOperateScope = (session: SteeringRpcSession): boolean =>
    enabled &&
    session.subject !== MCP_CLIENT_SUBJECT &&
    session.scopes.includes(AuthOrchestrationOperateScope);

  const resolveRolePrincipal = Effect.fn("SteeringRpc.resolveRolePrincipal")(function* (
    projectRoles: ProjectRolePort["Service"],
    session: SteeringRpcSession,
  ): Effect.fn.Return<Option.Option<ProjectPrincipal>> {
    return yield* projectRoles
      .resolveActor(session)
      .pipe(Effect.orElseSucceed(() => Option.none<ProjectPrincipal>()));
  });

  const authorizeRequestAccess = Effect.fn("SteeringRpc.authorizeRequestAccess")(function* (
    projectRoles: ProjectRolePort["Service"],
    actorId: SteeringAuthorId,
    requestId: FactoryRequestId,
    action: "read_request" | "steer",
  ) {
    return yield* projectRoles
      .canAccessRequest(actorId, requestId, action)
      .pipe(Effect.orElseSucceed(() => false));
  });

  const lookupCommandRequestId = Effect.fn("SteeringRpc.lookupCommandRequestId")(function* (
    commandId: CommandId,
  ) {
    const [row] = yield* sql<{ readonly request_id: string }>`
      SELECT request_id FROM factory_steering_commands WHERE command_id = ${commandId} LIMIT 1
    `;
    return row === undefined ? null : FactoryRequestId.make(row.request_id);
  });

  const lookupStopRequestId = Effect.fn("SteeringRpc.lookupStopRequestId")(function* (
    commandId: CommandId,
  ) {
    const [row] = yield* sql<{ readonly request_id: string }>`
      SELECT request_id FROM factory_steering_stops WHERE command_id = ${commandId} LIMIT 1
    `;
    return row === undefined ? null : FactoryRequestId.make(row.request_id);
  });

  // The services record each transition with this session, inside the transition's transaction.
  const asSession =
    (session: SteeringRpcSession) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, SteeringSessionSubject, session.subject);

  // Delivery owns its own recovery: a failure leaves the command for a resend to route again.
  // Every route re-resolves the step first, so a confirm and a replayed Send agree on the attempt.
  const routeLogged = (commandId: CommandId) =>
    routing.routeToCurrent(commandId).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.steering.route-failed", { commandId, cause }),
      ),
    );

  const targetOf = Effect.fn("SteeringRpc.targetOf")(function* (
    row: TargetRow,
    requestId: FactoryRequestId,
  ) {
    const role = row.parent_step_id === null ? ("root" as const) : ("child" as const);
    const stepId = FactoryStepId.make(row.step_id);
    const upstream =
      row.attempt_id === null
        ? null
        : yield* port.target(FactoryAttemptId.make(row.attempt_id), { requestId, stepId });
    const harness = upstream === null ? null : yield* port.driverOf(upstream);
    if (harness === undefined) return null;
    // The live proof routing reads, so the composer offers what routing would deliver (Sol S6).
    const capabilities = SteeringUpstreamDelivery.capabilitiesOf(
      harness,
      upstream === null ? false : yield* port.claudeProven(upstream),
    );
    const sameTurn = capabilities?.sameTurn === true;
    const nextTurn = capabilities?.nextTurn === true;
    const label = row.label.trim();
    return {
      stepId,
      attemptId: row.attempt_id === null ? null : FactoryAttemptId.make(row.attempt_id),
      parentStepId: row.parent_step_id === null ? null : FactoryStepId.make(row.parent_step_id),
      label: TrimmedNonEmptyString.make(label === "" ? row.step_id : label),
      threadId: ThreadId.make(row.thread_id),
      role,
      harness,
      capabilities: { sameTurn, nextTurn },
      unavailable:
        row.attempt_id === null
          ? "not_running"
          : sameTurn || nextTurn
            ? null
            : "harness_cannot_take_corrections",
    } satisfies SteeringComposerTargetView;
  });

  const getComposerState: SteeringRpc["Service"]["getComposerState"] = Effect.fn(
    "SteeringRpc.getComposerState",
  )(
    function* ({ requestId: viewedId }, session) {
      let requestId = viewedId;
      if (viewedId.startsWith("factory:")) {
        const [builder] = yield* sql<{ request_key: string }>`
          SELECT request_key FROM factory_thread_roles
          WHERE thread_id=${viewedId} AND creation_path='server/root' AND role='builder'
        `;
        if (builder) requestId = FactoryRequestId.make(builder.request_key);
      }
      const projectRoles = yield* resolveProjectRoles();
      const readAccess = Effect.gen(function* () {
        if (Option.isNone(projectRoles)) return undefined;
        if (!canReadScope(session)) {
          return yield* new FactorySteeringStateError({
            message: "not_permitted: Authenticated session lacks orchestration read scope.",
          });
        }
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt)) {
          return yield* new FactorySteeringStateError({
            message:
              "not_permitted: Authenticated session is not mapped to a registered project principal.",
          });
        }
        const allowed = yield* authorizeRequestAccess(
          projectRoles.value,
          principalOpt.value.actorId,
          requestId,
          "read_request",
        );
        if (!allowed) {
          return yield* new FactorySteeringStateError({
            message: `not_permitted: Principal ${principalOpt.value.actorId} cannot read steering state for request ${viewedId}.`,
          });
        }
        return principalOpt.value.actorId;
      });
      const reader = yield* readAccess;
      yield* unheld.scan;
      // One read snapshot, so a receipt and its folded status always agree.
      const state = yield* sql.withTransaction(readState(requestId, session, reader));
      // The snapshot can outlive the reader's membership while provider targets load.
      if ((yield* readAccess) !== reader) {
        return yield* new FactorySteeringStateError({
          message: "not_permitted",
        });
      }
      return requestId === viewedId ? state : { ...state, requestId };
    },
    Effect.mapError((cause) =>
      cause._tag === "FactorySteeringStateError"
        ? cause
        : new FactorySteeringStateError({ message: `Steering state unavailable: ${cause._tag}` }),
    ),
  );

  const readState = Effect.fn("SteeringRpc.readState")(function* (
    requestId: FactoryRequestId,
    session: SteeringRpcSession,
    reader?: SteeringAuthorId,
  ) {
    // The root always; a child only while an attempt runs it.
    const targetRows = yield* sql<TargetRow>`
        SELECT t.thread_id, t.step_id, t.parent_step_id, t.label,
               (SELECT a.attempt_id FROM factory_attempts a
                WHERE a.request_id = t.request_id AND a.step_id = t.step_id AND a.active = 1
                ORDER BY a.lease_fence DESC LIMIT 1) AS attempt_id
        FROM factory_threads t
        WHERE t.request_id = ${requestId}
        ORDER BY t.parent_step_id IS NOT NULL, t.step_id
      `;
    const targets = yield* Effect.forEach(
      targetRows.filter((row) => row.parent_step_id === null || row.attempt_id !== null),
      (row) => targetOf(row, requestId),
    ).pipe(Effect.map((rows) => rows.filter((row) => row !== null)));
    const [activeRow] = yield* sql<{ readonly active: number }>`
        SELECT EXISTS (
          SELECT 1 FROM factory_attempts WHERE request_id = ${requestId} AND active = 1
        ) AS active
      `;
    const commandRows = yield* sql<CommandRow>`
        SELECT c.command_id, c.payload_json, c.delivery_state, c.expected_intent_revision,
               c.blocked_reason, c.wait_class,
               c.wait_deadline_ms, c.wait_label, c.delivery_level, c.continued_from_epoch, c.resend_of,
               c.duplicate_at, c.withdrawn_at, c.target_attempt_id, c.delivered_at,
               (SELECT te.continuation FROM factory_steering_turn_ends te
                WHERE te.attempt_id = c.target_attempt_id
                  AND te.turn_epoch = c.continued_from_epoch) AS continuation,
               EXISTS (
                 SELECT 1 FROM factory_steering_holds h
                 WHERE h.command_id = c.command_id AND h.state = 'held'
                   AND h.frozen_at IS NOT NULL
               ) AS hold_frozen,
               (SELECT a.cause FROM factory_steering_applications a
                WHERE a.command_id = c.command_id AND a.delivery_id = c.delivery_id
                  AND a.verdict = 'not_applied') AS not_applied,
               (SELECT a.blind_source FROM factory_steering_applications a
                WHERE a.command_id = c.command_id AND a.delivery_id = c.delivery_id
                  AND a.verdict = 'not_applied') AS not_applied_source,
               (SELECT COUNT(*) FROM factory_steering_verifications v
                WHERE v.command_id = c.command_id AND v.delivery_id = c.delivery_id) AS checks,
               (SELECT COUNT(*) FROM factory_steering_verifications v
                WHERE v.command_id = c.command_id AND v.delivery_id = c.delivery_id
                  AND v.passed = 0) AS failed_checks,
               (SELECT MAX(CASE h.escalation_level WHEN 'owner' THEN 2 WHEN 'author' THEN 1
                           ELSE 0 END)
                FROM factory_steering_holds h
                WHERE h.command_id = c.command_id AND h.state = 'held') AS escalation,
               (SELECT h.escalation_recipient FROM factory_steering_holds h
                WHERE h.command_id = c.command_id AND h.state = 'held'
                ORDER BY CASE h.escalation_level WHEN 'owner' THEN 2 WHEN 'author' THEN 1
                         ELSE 0 END DESC, h.created_at DESC, h.hold_id DESC
                LIMIT 1) AS escalation_recipient,
               (SELECT h.escalation_recipient_missing FROM factory_steering_holds h
                WHERE h.command_id = c.command_id AND h.state = 'held'
                ORDER BY CASE h.escalation_level WHEN 'owner' THEN 2 WHEN 'author' THEN 1
                         ELSE 0 END DESC, h.created_at DESC, h.hold_id DESC
                LIMIT 1) AS escalation_recipient_missing,
               e.blocked_reason AS escalated_reason, e.escalated_by, e.recipient AS escalated_to,
               e.escalated_at,
               (SELECT f.stop_command_id FROM factory_steering_stop_in_flight f
                JOIN factory_steering_stops s ON s.command_id = f.stop_command_id
                WHERE f.command_id = c.command_id
                ORDER BY s.received_at DESC, s.command_id DESC LIMIT 1) AS stopped_by
        FROM factory_steering_commands c
        LEFT JOIN factory_steering_blocked_escalations e ON e.command_id = c.command_id
        WHERE c.request_id = ${requestId}
        ORDER BY c.receipt_order
      `;
    const intentRevision = yield* coordinator.currentIntentRevision(requestId);
    // Read in getComposerState's one snapshot: a lift finishing meanwhile never shows half done.
    const [controlRow] = yield* sql<{
      readonly mode: FactoryControlMode;
      readonly reason: string;
      readonly set_at: string;
    }>`
        SELECT mode, reason, set_at FROM factory_steering_control_changes
        ORDER BY seq DESC LIMIT 1
      `;
    const [liftOwed] =
      controlRow?.mode === "freeze"
        ? []
        : yield* sql<{ readonly owed: 1 }>`
            SELECT 1 AS owed FROM factory_steering_control_changes
            WHERE previous_mode = 'freeze' AND mode <> 'freeze' AND lift_completed_at IS NULL
            LIMIT 1
          `;
    const liftIncomplete =
      liftOwed === undefined ? null : yield* FactoryControlLift.liftLeft(sql, requestId);
    const [unconfirmed] = yield* sql<{
      readonly continuations: number;
      readonly failed_checks: number | null;
    }>`
        SELECT COUNT(*) AS continuations, SUM(te.continuation_check_failures) AS failed_checks
        FROM factory_steering_turn_ends te
        JOIN factory_attempts a ON a.attempt_id = te.attempt_id
        WHERE a.request_id = ${requestId} AND te.continuation = 'starting'
          AND te.continuation_check_failures > 0
      `;
    const unconfirmedContinuations =
      unconfirmed === undefined || unconfirmed.continuations === 0
        ? null
        : {
            continuations: unconfirmed.continuations,
            failedChecks: unconfirmed.failed_checks ?? 0,
          };
    const frozenMode = controlRow?.mode === "freeze";
    // Under freeze a Send that needs a new turn stays held: not yet routed (routing would have
    // put a steer into an open turn), or carried to a continuation not yet authorized to start.
    const frozenSend = (row: CommandRow) =>
      frozenMode &&
      row.target_attempt_id !== null &&
      (row.delivery_state === "received" ||
        (row.delivery_state === "routed" &&
          row.delivered_at === null &&
          row.continued_from_epoch !== null &&
          row.continuation === "pending" &&
          // A Stop caught it in flight: the continuation will not carry it.
          row.stopped_by === null));
    // Fable Q1: the author sees each change made since the Send was written before confirming.
    const confirmationOf = Effect.fn("SteeringRpc.confirmationOf")(function* (row: CommandRow) {
      if (row.delivery_state !== "needs_confirmation") return null;
      const seenRevision = FactoryIntentRevision.make(row.expected_intent_revision);
      const changeRows = yield* sql<{
        readonly intent_revision: number;
        readonly created_at: string;
        readonly payload_json: string;
      }>`
        SELECT r.intent_revision, r.created_at, c.payload_json
        FROM factory_steering_revisions r
        JOIN factory_steering_commands c ON c.command_id = r.command_id
        WHERE r.request_id = ${requestId}
          AND r.intent_revision > ${seenRevision} AND r.intent_revision <= ${intentRevision}
        ORDER BY r.intent_revision
      `;
      const changes = changeRows.map((change): SteeringConfirmationChange => {
        const made = decodeSend(change.payload_json);
        return {
          revision: FactoryIntentRevision.make(change.intent_revision),
          summary: made.content,
          author: made.author,
          atMs: DateTime.toEpochMillis(DateTime.makeUnsafe(change.created_at)),
        };
      });
      return {
        seenRevision,
        currentRevision: intentRevision,
        changes,
        omittedCount: Math.max(0, intentRevision - seenRevision - changes.length),
      } satisfies SteeringConfirmation;
    });
    const entries = yield* Effect.forEach(commandRows, (row) =>
      Effect.gen(function* () {
        const receipt = yield* receipts.get(CommandId.make(row.command_id));
        if (Option.isNone(receipt)) return Option.none<SteeringComposerReceipt>();
        const confirmation = yield* confirmationOf(row);
        return Option.some<SteeringComposerReceipt>({
          ...receipt.value,
          // The receipt keeps the revision it was held at; Confirm checks the live one.
          ...(confirmation === null ? {} : { currentIntentRevision: confirmation.currentRevision }),
          status: statusOf(row),
          send: decodeSend(row.payload_json),
          resendOf: row.resend_of === null ? null : CommandId.make(row.resend_of),
          confirmation,
          frozen: frozenSend(row),
          holdFrozen: frozenMode && row.hold_frozen === 1,
        });
      }),
    );
    // Fable Q10: what reached the request's threads outside steering, for the PM to see.
    const threadIds = new Set(targetRows.map((row) => row.thread_id));
    const unheldSends = (yield* unheld.all).flatMap((row) =>
      threadIds.has(row.threadId)
        ? [unheldMessage(row.threadId, row.messageId, row.committedAt)]
        : [],
    );
    const unrecordedAgentMessages = (yield* agentSends.unrecordedAgentMessages).flatMap((row) =>
      threadIds.has(row.threadId)
        ? [unheldMessage(row.threadId, row.messageId, row.createdAt)]
        : [],
    );
    // Fable 17:17 condition 3. A factory-wide gap concerns this request only if it ends after the
    // request's first thread began; upstream keeps every thread's creation event.
    const [first] =
      threadIds.size === 0
        ? []
        : yield* sql<{ readonly sequence: number | null }>`
            SELECT MIN(sequence) AS sequence FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND event_type = 'thread.created'
              AND stream_id IN ${sql.in([...threadIds])}
          `;
    const startedAt = first?.sequence ?? null;
    const detectionGaps = (yield* unheld.gaps).flatMap((gap): Array<SteeringDetectionGap> => {
      const concerns =
        gap.requestId === null
          ? startedAt === null || gap.throughSequence >= startedAt
          : threadIds.has(gap.requestId) || (gap.threadId !== null && threadIds.has(gap.threadId));
      if (!concerns) return [];
      const endMs = epochMillis(gap.endAt);
      return [
        {
          cause: gap.cause,
          threadId:
            gap.requestId === null || gap.threadId === null ? null : ThreadId.make(gap.threadId),
          // Upstream stamps a message before it commits, so the two can cross by seconds.
          startMs: gap.startAt === null ? null : Math.min(epochMillis(gap.startAt), endMs),
          endMs,
          detectedAtMs: epochMillis(gap.detectedAt),
        },
      ];
    });
    // Stop-hold guard (Fable 20:42 UTC; 02:44 and 02:47 UTC): each stopped step's latest Stop.
    // Live from upstream's projection, which commits with each command, or the factory's ingest.
    const holdRows = yield* sql<{
      readonly command_id: string;
      readonly actor: string;
      readonly step_id: string;
      readonly label: string | null;
      readonly stopped_at: string;
      readonly settled_by: string;
      readonly state: "holding" | "not_holding" | "released";
      readonly inferred_attempt_id: string | null;
      readonly inferred_at: string | null;
      readonly reapplied_attempt_id: string | null;
      readonly reapplied_at: string | null;
      readonly not_holding_at: string | null;
      readonly released_by_command: string | null;
      readonly released_by_actor: string | null;
      readonly released_at: string | null;
      readonly escalated_by: string | null;
      readonly escalation_recipient: string | null;
      readonly escalated_at: string | null;
      readonly request_id: string;
    }>`
        SELECT h.command_id, h.step_id, h.stopped_at, h.state, h.inferred_attempt_id,
               h.inferred_at, h.reapplied_attempt_id, h.reapplied_at, h.not_holding_at,
               h.released_by_command, h.released_by_actor, h.released_at, h.escalated_by,
               h.escalation_recipient, h.escalated_at,
               -- Set in the transaction that inserts the hold (deliverStop).
               s.settled_by, json_extract(s.payload_json, '$.actor') AS actor,
               (SELECT t.label FROM factory_threads t
                WHERE t.request_id = h.request_id AND t.step_id = h.step_id
                ORDER BY t.thread_id LIMIT 1) AS label,
               h.request_id
        FROM factory_steering_stop_holds h
        JOIN factory_steering_stops s ON s.command_id = h.command_id
        WHERE h.request_id = ${requestId}
          -- A Stop a newer Stop replaced is not listed; one a person lifted is.
          AND (h.state <> 'released' OR h.released_by_actor IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_stop_holds later
            WHERE later.request_id = h.request_id AND later.step_id = h.step_id
              AND (later.state <> 'released' OR later.released_by_actor IS NOT NULL)
              AND (later.stopped_at > h.stopped_at
                OR (later.stopped_at = h.stopped_at AND later.command_id > h.command_id))
          )
        ORDER BY h.stopped_at, h.command_id
      `;
    // The same rule closes a failed Stop's notice (Fable 04:19 UTC).
    const runLive = yield* Effect.forEach(holdRows, (row) =>
      stepRunLive(sql, row.request_id, row.step_id),
    );
    const projectRoles = yield* resolveProjectRoles();
    const author =
      reader === undefined
        ? actorOf(session)
        : canOperateScope(session) &&
            Option.isSome(projectRoles) &&
            (yield* authorizeRequestAccess(projectRoles.value, reader, requestId, "steer"))
          ? reader
          : null;
    const canStop = author !== null && (yield* stops.mayStop(requestId, author));
    const hasRecipient =
      author !== null &&
      holdRows.some((row) => row.state === "not_holding" && row.escalated_by === null) &&
      (yield* coordinator.projectOwner(requestId)) !== null;
    const stopHolds = holdRows.map((row, index): SteeringStopHoldView => {
      const factoryStop = (
        attemptId: string | null,
        at: string | null,
        inferredInFlight: boolean,
      ) =>
        attemptId === null || at === null
          ? []
          : [
              {
                attemptId: FactoryAttemptId.make(attemptId),
                atMs: epochMillis(at),
                inferredInFlight,
              },
            ];
      const label = row.label?.trim() ?? "";
      return {
        commandId: CommandId.make(row.command_id),
        stepId: FactoryStepId.make(row.step_id),
        label: TrimmedNonEmptyString.make(label === "" ? row.step_id : label),
        stoppedAtMs: epochMillis(row.stopped_at),
        settledBy: decodeSettledBy(row.settled_by),
        state: row.state,
        canEscalate:
          hasRecipient &&
          row.state === "not_holding" &&
          row.escalated_by === null &&
          (canStop || row.actor === author),
        reapplied: [
          ...factoryStop(row.inferred_attempt_id, row.inferred_at, true),
          ...factoryStop(row.reapplied_attempt_id, row.reapplied_at, false),
        ],
        notHoldingAtMs: row.not_holding_at === null ? null : epochMillis(row.not_holding_at),
        runLive: runLive[index] === true,
        released:
          row.released_by_actor === null || row.released_at === null
            ? null
            : {
                by: SteeringAuthorId.make(row.released_by_actor),
                sendCommandId:
                  row.released_by_command === null ? null : CommandId.make(row.released_by_command),
                atMs: epochMillis(row.released_at),
              },
        escalation:
          row.escalated_by === null ||
          row.escalation_recipient === null ||
          row.escalated_at === null
            ? null
            : {
                by: SteeringAuthorId.make(row.escalated_by),
                recipient: SteeringAuthorId.make(row.escalation_recipient),
                atMs: epochMillis(row.escalated_at),
              },
      };
    });
    // Fable 04:19 UTC: a failed Stop shows until a newer Stop or no live run closes it.
    const failedRows = yield* sql<{
      readonly command_id: string;
      readonly step_id: string;
      readonly label: string | null;
      readonly failed_at: string;
      readonly failure_settled_by: string;
    }>`
        SELECT s.command_id, json_extract(s.payload_json, '$.stepId') AS step_id, s.failed_at,
               s.failure_settled_by,
               (SELECT t.label FROM factory_threads t
                WHERE t.request_id = s.request_id
                  AND t.step_id = json_extract(s.payload_json, '$.stepId')
                ORDER BY t.thread_id LIMIT 1) AS label
        FROM factory_steering_stops s
        WHERE s.request_id = ${requestId}
          AND s.failed_at IS NOT NULL AND s.failure_cleared_at IS NULL
        ORDER BY s.failed_at, s.command_id
      `;
    const failedStops = failedRows.map((row): SteeringFailedStopView => {
      const label = row.label?.trim() ?? "";
      return {
        commandId: CommandId.make(row.command_id),
        stepId: FactoryStepId.make(row.step_id),
        label: TrimmedNonEmptyString.make(label === "" ? row.step_id : label),
        failedAtMs: epochMillis(row.failed_at),
        settledBy: decodeSettledBy(row.failure_settled_by),
      };
    });
    return {
      // With the factory off its composer never shows: nobody could act in it.
      active: enabled && activeRow?.active === 1,
      author,
      canStop,
      intentRevision,
      controlMode: controlRow?.mode ?? "open",
      controlReason: controlRow?.reason ?? null,
      controlSetAtMs: controlRow === undefined ? null : epochMillis(controlRow.set_at),
      liftIncomplete,
      unconfirmedContinuations,
      targets,
      receipts: entries.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : [])),
      unheldSends,
      unrecordedAgentMessages,
      detectionGaps,
      stopHolds,
      failedStops,
    } satisfies SteeringComposerState;
  });

  const sendNow: SteeringRpc["Service"]["send"] = Effect.fn("SteeringRpc.sendNow")(
    function* (input, session) {
      const refuse = (reason: FactorySteeringSendRefused["reason"]) =>
        new FactorySteeringSendRefused({ commandId: input.commandId, reason });
      const projectRoles = yield* resolveProjectRoles();
      let author: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (!canOperateScope(session)) return yield* refuse("not_permitted");
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt)) return yield* refuse("not_permitted");
        const allowed = yield* authorizeRequestAccess(
          projectRoles.value,
          principalOpt.value.actorId,
          input.requestId,
          "steer",
        );
        if (!allowed) return yield* refuse("not_permitted");
        author = principalOpt.value.actorId;
      } else {
        author = actorOf(session);
        if (author === null) return yield* refuse("not_permitted");
      }
      const { expectedAuthor, ...request } = input;
      if (expectedAuthor !== undefined && expectedAuthor !== author) {
        return yield* refuse("not_permitted");
      }
      const { receipt } = yield* receipts.receive({ ...request, author }).pipe(
        asSession(session),
        Effect.catchTags({
          SteeringCommandIdReused: () => Effect.fail(refuse("command_id_reused")),
          SteeringFutureRevision: () => Effect.fail(refuse("future_revision")),
          SteeringResendRefused: (refused) =>
            Effect.fail(
              new FactorySteeringSendRefused({
                commandId: input.commandId,
                reason: refused.reason,
                ...(refused.resentAs === undefined ? {} : { resentAs: refused.resentAs }),
              }),
            ),
          SteeringReceiptStoreError: () => Effect.fail(refuse("store")),
          SteeringCoordinatorError: () => Effect.fail(refuse("store")),
        }),
      );
      // Delivery first; the publication track runs beside it, never before it (B1-10).
      yield* routeLogged(input.commandId);
      yield* classification.start(input.commandId);
      const latest = yield* receipts
        .get(input.commandId)
        .pipe(Effect.catchTags({ SteeringReceiptStoreError: () => Effect.succeedNone }));
      // What this Send did to a Stop is the receive's answer: a duplicate says so here only.
      return Option.match(latest, {
        onNone: () => receipt,
        onSome: (now) => ({ ...now, stopRelease: receipt.stopRelease }),
      });
    },
  );

  /**
   * A Send that reached the server is committed, routed and classified even if its connection
   * closes meanwhile: nothing retries a committed Send that was never routed (Live Progress S2).
   * It runs in a fiber the steering service owns, so a closed connection stops only the wait for
   * its answer, and a server shutdown still interrupts it (Sol S1).
   */
  const send: SteeringRpc["Service"]["send"] = Effect.fn("SteeringRpc.send")(
    function* (input, session) {
      const running = yield* FiberSet.run(sends, sendNow(input, session));
      return yield* Fiber.join(running);
    },
  );

  const resolve = <A extends { readonly commandId: CommandId }>(
    action: "confirm" | "withdraw" | "clarify",
    run: (
      input: A,
      actor: SteeringAuthorId,
    ) => Effect.Effect<
      ResolveResult,
      | SteeringResolution.SteeringResolutionRefused
      | SteeringResolution.SteeringResolutionStoreError
      | SteeringCoordinatorPort.SteeringCoordinatorError
    >,
  ) =>
    Effect.fn(`SteeringRpc.${action}`)(function* (input: A, session: SteeringRpcSession) {
      const refuse = (reason: FactorySteeringResolutionRefused["reason"]) =>
        new FactorySteeringResolutionRefused({ commandId: input.commandId, reason });
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (!canOperateScope(session)) return yield* refuse("not_permitted");
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt)) return yield* refuse("not_permitted");
        const requestId = yield* lookupCommandRequestId(input.commandId).pipe(
          Effect.mapError(() => refuse("store")),
        );
        if (requestId === null) return yield* refuse("not_found");
        const allowed = yield* authorizeRequestAccess(
          projectRoles.value,
          principalOpt.value.actorId,
          requestId,
          "steer",
        );
        if (!allowed) return yield* refuse("not_permitted");
        actor = principalOpt.value.actorId;
      } else {
        actor = actorOf(session);
        if (actor === null) return yield* refuse("not_permitted");
      }
      return yield* run(input, actor).pipe(
        asSession(session),
        Effect.catchTags({
          SteeringResolutionRefused: (error) => Effect.fail(refuse(error.reason)),
          SteeringResolutionStoreError: () => Effect.fail(refuse("store")),
          SteeringCoordinatorError: () => Effect.fail(refuse("store")),
        }),
      );
    });

  const confirm: SteeringRpc["Service"]["confirm"] = (input, session) =>
    resolve("confirm", (command: typeof input, actor) => resolution.confirm({ ...command, actor }))(
      input,
      session,
    ).pipe(
      // A confirmed Send is received again and goes back to delivery, to the step's current attempt.
      Effect.tap(() => routeLogged(input.commandId)),
    );

  const withdraw: SteeringRpc["Service"]["withdraw"] = resolve(
    "withdraw",
    (input: typeof SteeringWithdrawInput.Type, actor) => resolution.withdraw({ ...input, actor }),
  );

  const clarify: SteeringRpc["Service"]["clarify"] = resolve(
    "clarify",
    (input: typeof SteeringClarifyInput.Type, actor) => resolution.clarify({ ...input, actor }),
  );

  const stop: SteeringRpc["Service"]["stop"] = Effect.fn("SteeringRpc.stop")(
    function* (input, session) {
      const refuse = (reason: FactorySteeringStopRefused["reason"]) =>
        new FactorySteeringStopRefused({ commandId: input.commandId, reason });
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (!canOperateScope(session)) return yield* refuse("not_permitted");
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt)) return yield* refuse("not_permitted");
        const allowed = yield* authorizeRequestAccess(
          projectRoles.value,
          principalOpt.value.actorId,
          input.requestId,
          "steer",
        );
        if (!allowed) return yield* refuse("not_permitted");
        actor = principalOpt.value.actorId;
      } else {
        actor = actorOf(session);
        if (actor === null) return yield* refuse("not_permitted");
      }
      return yield* stops.stop({ ...input, actor }).pipe(
        asSession(session),
        Effect.catchTags({
          SteeringStopRefused: (error) => Effect.fail(refuse(error.reason)),
          SteeringStopStoreError: () => Effect.fail(refuse("store")),
          SteeringCoordinatorError: () => Effect.fail(refuse("store")),
        }),
      );
    },
  );

  // B1-13: records and shows only; it ignores drain and freeze (Fable, 06:16 UTC).
  const escalate: SteeringRpc["Service"]["escalate"] = Effect.fn("SteeringRpc.escalate")(
    function* (input, session) {
      const refuse = (reason: FactorySteeringEscalateRefused["reason"]) =>
        new FactorySteeringEscalateRefused({ commandId: input.commandId, reason });
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (!canOperateScope(session)) return yield* refuse("not_permitted");
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt)) return yield* refuse("not_permitted");
        const requestId = yield* Effect.gen(function* () {
          const fromCommand = yield* lookupCommandRequestId(input.commandId);
          if (fromCommand !== null) return fromCommand;
          return yield* lookupStopRequestId(input.commandId);
        }).pipe(Effect.mapError(() => refuse("store")));
        if (requestId === null) return yield* refuse("unknown_command");
        const allowed = yield* authorizeRequestAccess(
          projectRoles.value,
          principalOpt.value.actorId,
          requestId,
          "steer",
        );
        if (!allowed) return yield* refuse("not_permitted");
        actor = principalOpt.value.actorId;
      } else {
        actor = actorOf(session);
        if (actor === null) return yield* refuse("not_permitted");
      }
      return yield* escalations.escalate({ commandId: input.commandId, actor }).pipe(
        asSession(session),
        Effect.catchTags({
          SteeringEscalateRefused: (error) => Effect.fail(refuse(error.reason)),
          SteeringEscalateStoreError: () => Effect.fail(refuse("store")),
          SteeringCoordinatorError: () => Effect.fail(refuse("store")),
        }),
      );
    },
  );

  // Fable 02:47 UTC (Q1): a person's client only; an agent or MCP session has no actor.
  const releaseStop: SteeringRpc["Service"]["releaseStop"] = Effect.fn("SteeringRpc.releaseStop")(
    function* (input, session) {
      const refuse = (reason: FactorySteeringReleaseStopRefused["reason"]) =>
        new FactorySteeringReleaseStopRefused({ stopCommandId: input.stopCommandId, reason });
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (!canOperateScope(session)) return yield* refuse("not_permitted");
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt)) return yield* refuse("not_permitted");
        const requestId = yield* lookupStopRequestId(input.stopCommandId).pipe(
          Effect.mapError(() => refuse("store")),
        );
        if (requestId !== null) {
          const allowed = yield* authorizeRequestAccess(
            projectRoles.value,
            principalOpt.value.actorId,
            requestId,
            "steer",
          );
          if (!allowed) return yield* refuse("not_permitted");
        }
        actor = principalOpt.value.actorId;
      } else {
        actor = actorOf(session);
        if (actor === null) return yield* refuse("not_permitted");
      }
      return yield* stops.release({ stopCommandId: input.stopCommandId, actor }).pipe(
        asSession(session),
        Effect.catchTags({
          SteeringStopRefused: () => Effect.fail(refuse("not_permitted")),
          SteeringStopStoreError: () => Effect.fail(refuse("store")),
          SteeringCoordinatorError: () => Effect.fail(refuse("store")),
        }),
      );
    },
  );

  /**
   * B1-18 (Fable Q5 (b)): the role comes from the session's principal, never the client. The
   * change and its lift run in one fiber steering owns, as a Send does, so a closed connection
   * cannot split them. Any mode but freeze finishes a lift still owed, so a retry completes it; a
   * lift's failure is logged, and the next startup runs it again.
   */
  const setControl: SteeringRpc["Service"]["setControl"] = Effect.fn("SteeringRpc.setControl")(
    function* (input, session) {
      const refuse = (reason: FactorySteeringSetControlRefused["reason"]) =>
        new FactorySteeringSetControlRefused({ mode: input.mode, reason });
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      let role: FactoryDrainControl.FactoryControlRole | null;
      if (Option.isSome(projectRoles)) {
        if (!canOperateScope(session)) return yield* refuse("not_permitted");
        const principalOpt = yield* resolveRolePrincipal(projectRoles.value, session);
        if (Option.isNone(principalOpt) || !principalOpt.value.globalOperator) {
          return yield* refuse("not_permitted");
        }
        actor = principalOpt.value.actorId;
        role = "owner";
      } else {
        actor = actorOf(session);
        role = actor === null ? null : identity.controlRoleOf(actor);
        if (actor === null || role === null) return yield* refuse("not_permitted");
      }
      const setAndLift = Effect.gen(function* () {
        const result = yield* control
          .set({ mode: input.mode, setBy: actor, role, reason: input.reason })
          .pipe(asSession(session));
        if (input.mode !== "freeze") {
          yield* lift.liftPending.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("factory.steering.lift-failed", { cause }),
            ),
          );
        }
        return result;
      });
      const { changed, previousMode } = yield* Fiber.join(
        yield* FiberSet.run(sends, setAndLift),
      ).pipe(
        Effect.catchTags({
          FactoryDrainControlRefused: () => Effect.fail(refuse("loosen_needs_owner")),
          FactoryDrainControlError: () => Effect.fail(refuse("store")),
        }),
      );
      return { changed, mode: input.mode, previousMode };
    },
  );

  /** Anyone who can read Factory sees the control; only the roles setControl admits may change it. */
  const getControl: SteeringRpc["Service"]["getControl"] = Effect.fn("SteeringRpc.getControl")(
    function* (_input, session) {
      if (!canReadScope(session)) {
        return yield* new FactorySteeringStateError({ message: "not_permitted" });
      }
      const projectRoles = yield* resolveProjectRoles();
      let role: FactoryDrainControl.FactoryControlRole | null = null;
      if (Option.isSome(projectRoles)) {
        const principal = canOperateScope(session)
          ? yield* resolveRolePrincipal(projectRoles.value, session)
          : Option.none<ProjectPrincipal>();
        role = Option.isSome(principal) && principal.value.globalOperator ? "owner" : null;
      } else {
        const actor = canOperateScope(session) ? actorOf(session) : null;
        role = actor === null ? null : identity.controlRoleOf(actor);
      }
      const principals = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type='table' AND name='factory_project_principals'
      `;
      const [row] = yield* sql<{
        readonly mode: string;
        readonly setBy: string;
        readonly setAt: string;
        readonly reason: string;
        readonly setByName: string | null;
      }>`
        SELECT c.mode, c.set_by AS setBy, c.set_at AS setAt, c.reason,
          ${principals.length > 0 ? sql`(SELECT display_name FROM factory_project_principals p WHERE p.actor_id = c.set_by)` : sql`NULL`} AS setByName
        FROM factory_steering_control_changes c ORDER BY c.seq DESC LIMIT 1
      `;
      const mode =
        row === undefined
          ? "open"
          : row.mode === "open" || row.mode === "drain"
            ? row.mode
            : "freeze";
      const setAtMs = row ? Date.parse(row.setAt) : Number.NaN;
      return {
        mode,
        setBy: row ? SteeringAuthorId.make(row.setBy) : null,
        setByName: row?.setByName ?? null,
        setAtMs: Number.isFinite(setAtMs) ? setAtMs : null,
        reason: row?.reason ?? null,
        liftableBy: Option.isSome(projectRoles) ? "global_operator" : "environment_owner",
        canSet: role !== null,
        canLift: role === "owner",
      } satisfies SteeringGetControlResult;
    },
    Effect.catchTags({
      SqlError: () => Effect.fail(new FactorySteeringStateError({ message: "store" })),
    }),
  );

  return SteeringRpc.of({
    getControl,
    getComposerState,
    send,
    confirm,
    withdraw,
    clarify,
    stop,
    escalate,
    releaseStop,
    setControl,
  });
});

export const layer = Layer.effect(SteeringRpc, make);
