// oxlint-disable effecttsgo/node-builtin-import -- Deterministic turn ids use Node's crypto.randomUUID.
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeCrypto from "node:crypto";

import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Run,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";

import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerSettingsService } from "../../serverSettings.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { makeClaudeReviewTransport } from "./ClaudeReviewTransport.ts";
import * as Clock from "effect/Clock";

import * as DateTime from "effect/DateTime";

import * as Duration from "effect/Duration";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as Option from "effect/Option";

import * as Schema from "effect/Schema";

import * as SqlClient from "effect/sql/SqlClient";

import { QueueClient } from "../distributed/QueueClient.ts";

import { routeReviews } from "../distributed/ReviewRouting.ts";

import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorV2,
} from "../../orchestration-v2/Orchestrator.ts";

import {
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  ProjectionStoreThreadNotFoundError,
} from "../../orchestration-v2/ProjectionStore.ts";

import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  neverStarted,
} from "../../orchestration-v2/RestartBackgroundNote.ts";

import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";

import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";

import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";

import { isFactoryContinuationOf } from "../steering/SteeringMessageIds.ts";

import { readRequestName } from "../intake/core/RequestName.ts";
import { dispatchHash } from "./DispatchIdentity.ts";

import {
  awaitsFirstCheck,
  explainNoProvider,
  builderEffortDescriptor,
  reviewerConfig,
  selectLocalProvider,
  memberProviderPins,
  readMemberProviderPins,
  matchLocalProvider,
  resolveMemberProvider,
  matchesMemberThread,
  matchesMeteredModel,
  matchesRestartContinuation,
} from "./MemberProviders.ts";

import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";

import {
  BUILDER_QUESTION_LOST,
  BUILDER_THREAD_DELETED,
  RESTART_LIMIT,
} from "./FactoryThreadGuards.ts";
import { readBuildsPin } from "./BuildsSwitch.ts";
import { TURN_TIME_LIMIT } from "./TurnTimeLimit.ts";

// The dispatcher ends the turn: only it leaves out the time spent waiting for an answer.
const UNTIL_ENDED_MS = Number.MAX_SAFE_INTEGER;
const CARRIED_SEND_WAIT_MS = 10 * 60_000;
const CARRIED_SEND_POLL = Duration.seconds(1);
const UNENDED_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/**
 * Fail-closed `AgentTurnTransportPort` used when `T3CODE_FACTORY_EXECUTION_ENABLED !== "1"`.
 */
const makeFailClosedAgentTurnTransport = (
  detail?: string,
): ProviderMeteredDispatcher.AgentTurnTransportPort["Service"] => {
  const reject = Effect.fn("ExecutionRuntime.FailClosedAgentTurnTransport.reject")(
    (request: ProviderMeteredDispatcher.AgentTurnDispatchRequest) =>
      Effect.fail(
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "provider_error",
          message:
            detail ??
            `Live agent turn execution is disabled (unimplemented) for provider "${request.providerFamily}" model "${request.model}". Set ${APP_ENV_PREFIX}FACTORY_EXECUTION_ENABLED=1 to enable live execution.`,
        }),
      ),
  );
  return ProviderMeteredDispatcher.AgentTurnTransportPort.of({
    preflight: reject,
    dispatchTurn: reject,
  });
};

const isCommandRefusal = Schema.is(
  Schema.Union([
    OrchestratorCommandRejectedError,
    OrchestratorCommandPreviouslyRejectedError,
    OrchestratorRuntimeModeAboveCeilingError,
  ]),
);

/**
 * Production `AgentTurnTransportPort` across `claude | codex | grok | gemini`;
 * fails closed (`unimplemented`) when the server setting turns builds off.
 */
const isOrchestratorProjectionError = Schema.is(OrchestratorProjectionError);
const isProjectionThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);
// The thread service reports a thread that was never projected as a load failure, not as missing.
const threadNeverCreated = (
  err:
    | ThreadManagement.ThreadManagementThreadNotFoundError
    | ThreadManagement.ThreadManagementProjectionLoadError,
) =>
  err._tag === "ThreadManagementThreadNotFoundError" ||
  (isOrchestratorProjectionError(err.cause) && isProjectionThreadNotFound(err.cause.cause));

export const makeLiveAgentTurnTransportLayer = (options?: {
  readonly forceEnabled?: boolean;
}): Layer.Layer<ProviderMeteredDispatcher.AgentTurnTransportPort> =>
  Layer.effect(
    ProviderMeteredDispatcher.AgentTurnTransportPort,
    Effect.gen(function* () {
      const pin = options?.forceEnabled ? "on" : yield* readBuildsPin;
      const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
      const queue = Option.getOrUndefined(yield* Effect.serviceOption(QueueClient)) ?? sql;
      // A server setting that is off (or unreadable) disables new launches after routing, while both
      // transports keep readback for outstanding receipts. Otherwise every route awaits the ledger's
      // launch check, which refuses a project whose builds are off.
      const route = (transport: ProviderMeteredDispatcher.AgentTurnTransportPort["Service"]) =>
        routeReviews(transport, queue, sql).pipe(
          Effect.map((routed) =>
            pin === "off" || pin === "unreadable"
              ? { ...routed, ...makeFailClosedAgentTurnTransport() }
              : { ...routed, verifiesLaunch: true },
          ),
        );
      const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
      const unavailable = makeFailClosedAgentTurnTransport(
        "Live agent turn transport requires ThreadLaunchService, ThreadManagementService, and ProviderRegistry (unimplemented in standalone runtime).",
      );
      if (Option.isNone(threadsOpt)) return yield* route(unavailable);

      const threads = threadsOpt.value;
      const shuttingDown =
        Option.getOrUndefined(yield* Effect.serviceOption(ProviderSessionManagerV2))
          ?.isShuttingDown ?? Effect.succeed(false);
      const launches = Option.getOrUndefined(
        yield* Effect.serviceOption(ThreadLaunch.ThreadLaunchService),
      );
      const providers = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
      );
      const orchestrator = yield* Effect.serviceOption(OrchestratorV2);
      const interruptTurn = Effect.fn("ExecutionRuntime.interruptTurn")(function* (
        target: Pick<
          Parameters<typeof threads.interruptThread>[0],
          "projectId" | "threadId" | "runId" | "reason"
        >,
        key: string,
        timeoutMs = 5_000,
      ) {
        // A durable interrupt would veto restart recovery as if the owner had pressed Stop.
        if (yield* shuttingDown) return;
        yield* threads
          .interruptThread({
            ...target,
            commandId: CommandId.make(`factory-int:${key}`),
            followRestart: true,
          })
          .pipe(Effect.interruptible, Effect.timeout(Duration.millis(timeoutMs)), Effect.ignore);
      });
      const stopRequest = (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        runId: RunId,
      ) =>
        turnRecords(target, ["turnItems"], {
          turnItemRunId: runId,
          turnItemTypes: ["run_interrupt_request"],
        }).pipe(
          Effect.map(({ turnItems }) =>
            turnItems.find((item) => item.type === "run_interrupt_request" && item.runId === runId),
          ),
          Effect.interruptible,
          Effect.timeout("5 seconds"),
          Effect.catchCause(() => Effect.undefined),
        );
      // A deleted builder thread keeps its projection, so its turn still settles from what it recorded.
      const turnRecords = <K extends ProjectionRecordField>(
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        fields: ReadonlyArray<K>,
        filter?: ProjectionRecordFilter,
      ) =>
        threads.getProjectThreadRecords(target, fields, filter).pipe(
          Effect.catchTags({
            ThreadManagementThreadNotFoundError: (notFound) =>
              Option.isNone(orchestrator)
                ? Effect.fail(notFound)
                : orchestrator.value.getThreadRecords(target.threadId, fields, filter).pipe(
                    Effect.mapError(() => notFound),
                    Effect.filterOrFail(
                      (records) =>
                        records.thread.projectId === target.projectId &&
                        records.thread.deletedAt !== null,
                      () => notFound,
                    ),
                  ),
          }),
        );

      type ProviderPin = Pick<
        ExecutionLedgerStore.DispatchOutboxRecord,
        "model" | "providerInstanceId"
      >;
      const matchesProvider = (run: OrchestrationV2Run, threadId: ThreadId, pin: ProviderPin) =>
        run.threadId === threadId &&
        run.modelSelection.instanceId === run.providerInstanceId &&
        run.modelSelection.model === pin.model &&
        (pin.providerInstanceId === undefined || run.providerInstanceId === pin.providerInstanceId);
      const matchingTurn = (
        runs: readonly OrchestrationV2Run[],
        messageId: string,
        threadId: ThreadId,
        pin: ProviderPin,
      ) => {
        const matches = runs.filter((run) => run.userMessageId === messageId);
        const match = matches.length === 1 ? matches[0] : undefined;
        return match && matchesProvider(match, threadId, pin) ? match : undefined;
      };

      // F1: a correction a restart cut off goes on in the restart continuation, or else in
      // steering's carry-on run. The step's result is the turn that read it.
      const carriedTurn = Effect.fn("ExecutionRuntime.carriedTurn")(function* (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        acceptedId: RunId,
        finalRun: OrchestrationV2Run,
        readError: (cause: unknown) => ProviderMeteredDispatcher.AgentTurnTransportError,
      ) {
        if (!sql) return undefined;
        const { runs } = yield* turnRecords(target, ["runs"]).pipe(Effect.mapError(readError));
        const chainIds: Array<string> = [acceptedId];
        for (const _ of runs) {
          const next = runs.find((run) => run.restartContinuationOfRunId === chainIds.at(-1));
          if (next === undefined) break;
          chainIds.push(next.id);
        }
        const attempts = (yield* sql<{ readonly attempt_id: string }>`
          SELECT attempt_id FROM factory_attempts WHERE run_id IN ${sql.in(chainIds)}
        `.pipe(Effect.orElseSucceed(() => []))).map((row) => row.attempt_id);
        if (attempts.length === 0) return undefined;
        const carried = runs.filter(
          (run) =>
            run.ordinal > finalRun.ordinal &&
            attempts.some((attemptId) => isFactoryContinuationOf(run.userMessageId, attemptId)),
        );
        if (carried.length > 1) return yield* readError("Conflicting provider receipts.");
        const [carry] = carried;
        if (carry) return carry;
        const owed = yield* sql`
          SELECT 1 FROM factory_steering_commands
          WHERE target_attempt_id IN ${sql.in(attempts)} AND delivered_at IS NULL
            AND delivery_state IN ('received', 'routed')
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        if (owed.length === 0) return undefined;
        // Bounded, so a Send that never resolves cannot hold the step: it stays resendable.
        const endedAtMs =
          finalRun.completedAt == null ? 0 : DateTime.toEpochMillis(finalRun.completedAt);
        return (yield* Clock.currentTimeMillis) - endedAtMs < CARRIED_SEND_WAIT_MS
          ? ("wait" as const)
          : undefined;
      });

      const optionalReason = (reason: string | undefined) =>
        reason === undefined ? {} : { errorMessage: reason };
      // Why a started turn ended, from the provider's error when it left one; the receipt adds what to do.
      const endedReason = Effect.fn("ExecutionRuntime.endedReason")(function* (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        lastRun: OrchestrationV2Run,
        continued: boolean,
      ) {
        if (sql && lastRun.status === "cancelled") {
          const skipped = yield* sql`
            SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE effect_id=${"effect:restart-continuation:" + lastRun.id} AND thread_id=${target.threadId}
              AND effect_type='provider-runtime.continue' AND status='succeeded' AND last_error='restart-limit'
          `.pipe(Effect.orElseSucceed(() => []));
          if (skipped.length) return RESTART_LIMIT;
        }
        const failure = yield* turnRecords(target, ["turnItems"], {
          turnItemRunId: lastRun.id,
          turnItemTypes: ["error"],
        }).pipe(
          Effect.map(({ turnItems }) => {
            const item = turnItems.findLast(
              (candidate) => candidate.type === "error" && candidate.runId === lastRun.id,
            );
            return item?.type === "error" ? item.failure : undefined;
          }),
          // A reason that cannot be read must never hold the turn's settlement.
          Effect.catchCause(() => Effect.undefined),
        );
        const quoted = failure ? ` ("${failure.message.replace(/\.$/, "")}")` : "";
        if (lastRun.status !== "failed") {
          const stop = yield* stopRequest(target, lastRun.id);
          const limitedAt =
            stop?.type === "run_interrupt_request" &&
            stop.message === TURN_TIME_LIMIT &&
            stop.startedAt !== null
              ? DateTime.formatIso(stop.startedAt)
              : null;
          const stoppedByPerson =
            stop?.type === "run_interrupt_request" && stop.message === RUN_STOPPED_BY_USER_REASON;
          // A dismissed or answered question left a record; one that lapsed with the turn did not.
          const unanswered =
            sql && !stoppedByPerson
              ? yield* sql<{ readonly reason: string | null }>`
                SELECT q.payload_json->>'$.responseCapability.reason' AS reason
                FROM orchestration_v2_projection_runtime_requests q
                JOIN orchestration_v2_projection_provider_turns t
                  ON t.provider_turn_id=q.provider_turn_id AND t.thread_id=q.thread_id
                WHERE q.thread_id=${target.threadId} AND t.run_attempt_id=${lastRun.activeAttemptId}
                  AND q.kind='user_input' AND q.status IN ('cancelled','expired')
                  ${limitedAt ? sql`AND q.resolved_at>=${limitedAt}` : sql``}
                  AND NOT EXISTS (SELECT 1 FROM factory_steering_answers a
                    WHERE a.thread_id=q.thread_id AND a.runtime_request_id=q.runtime_request_id)
              `.pipe(Effect.orElseSucceed(() => []))
              : [];
          // A stop sent before the server went down already had its own reason.
          if (!stop && unanswered.some(({ reason }) => reason === BUILDER_QUESTION_LOST))
            return BUILDER_QUESTION_LOST;
          if (unanswered.length) return "the builder asked a question that was not answered";
          if (limitedAt) return TURN_TIME_LIMIT;
          return continued
            ? "the server restarted during this turn, and its continuation was stopped"
            : undefined;
        }
        if (continued) {
          return `the server restarted during this turn, and the provider could not continue it${quoted}`;
        }
        if (failure?.class === "usage_limit")
          return `the provider's usage limit was reached${quoted}`;
        return failure?.message;
      });

      const readResult = Effect.fn("ExecutionRuntime.readResult")(function* (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        acceptedId: RunId,
        finalRun: OrchestrationV2Run,
        expected?: ProviderPin & { readonly messageId: string },
        carry?: OrchestrationV2Run,
      ) {
        const { threadId } = target;
        const readError = (cause: unknown) =>
          new ProviderMeteredDispatcher.AgentTurnTransportError({
            reason: "provider_error",
            message: `Failed reading agent turn reply for ${finalRun.id}: ${String(cause)}`,
            threadId,
            turnId: acceptedId,
          });
        if (expected && !matchesProvider(finalRun, threadId, expected))
          return yield* readError("Conflicting provider receipts.");
        // waitForThread follows restart continuations. Keep the accepted identity
        // and attribute usage only along the same thread, account and model.
        let chain: readonly OrchestrationV2Run[] = [finalRun];
        if (finalRun.id !== acceptedId) {
          const { runs } = yield* turnRecords(target, ["runs"], {
            runIds: [acceptedId],
            includeRestartContinuations: true,
          }).pipe(Effect.mapError(readError));
          if (
            runs[0]?.id !== acceptedId ||
            runs.at(-1)?.id !== finalRun.id ||
            runs.at(-1)?.status !== finalRun.status ||
            runs.at(-1)?.activeAttemptId !== finalRun.activeAttemptId ||
            runs.some(
              (run, index) =>
                !matchesProvider(run, threadId, {
                  providerInstanceId: finalRun.providerInstanceId,
                  model: finalRun.modelSelection.model,
                }) ||
                (index > 0 && !matchesRestartContinuation(runs[index - 1], run)),
            )
          )
            return yield* readError("Conflicting provider receipts.");
          chain = runs;
        }
        if (expected && chain[0]?.userMessageId !== expected.messageId)
          return yield* readError("Conflicting provider receipts.");
        if (carry) {
          if (
            !matchesProvider(carry, threadId, {
              providerInstanceId: finalRun.providerInstanceId,
              model: finalRun.modelSelection.model,
            })
          )
            return yield* readError("Conflicting provider receipts.");
          chain = [...chain, carry];
        }
        const lastRun = carry ?? finalRun;
        const records = yield* turnRecords(target, ["messages", "turnItems", "providerTurns"], {
          messageRoles: ["assistant"],
          messageRunIds: [lastRun.id],
          turnItemRunId: lastRun.id,
          turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
          providerTurnAttemptIds: chain.flatMap((run) => run.activeAttemptId ?? []),
        }).pipe(Effect.mapError(readError));

        // tokenUsage describes the thread's context window. Only turnTokenUsage
        // is attributable to individual segments of this attempt.
        let inputTokens = 0;
        let outputTokens = 0;
        let cachedInputTokens = 0;
        let unmeasuredTurns = 0;
        // Charged as one estimated turn each, on top of the main agent's measured work.
        let unreportedSubagentTurns = 0;
        let droppedTurns = 0;
        const partialTurns = [];
        for (const { model, promptDropped, turnTokenUsage: usage } of records.providerTurns) {
          // A native start can be acknowledged before the provider accepts its prompt.
          if (
            promptDropped &&
            !usage?.inputTokens &&
            !usage?.outputTokens &&
            !usage?.cachedInputTokens &&
            !usage?.cacheCreationTokens &&
            !usage?.reasoningTokens &&
            !usage?.otherUsage?.inputTokens &&
            !usage?.otherUsage?.outputTokens
          ) {
            droppedTurns++;
            continue;
          }
          if (usage?.localCommand) continue;
          if (usage?.hasSubagents && usage.otherUsage === undefined) unreportedSubagentTurns++;
          // A provider can reroute a segment without changing the run's selection.
          // A dated snapshot of the requested model still uses its reserved rate.
          for (const observed of [model, ...(usage?.models ?? [])]) {
            if (expected && observed && !matchesMeteredModel(expected.model, observed))
              return yield* readError("Conflicting provider receipts.");
          }
          if (
            !usage ||
            usage.usageStatus === "unavailable" ||
            (usage.inputTokens !== undefined && (usage.cachedInputTokens ?? 0) > usage.inputTokens)
          ) {
            unmeasuredTurns++;
            continue;
          }
          // Cache reads and writes are included in a reported input total. They
          // still establish a lower bound when a partial turn omits that total.
          const knownInput =
            usage.inputTokens ?? (usage.cachedInputTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
          const segment = {
            inputTokens: knownInput + (usage.otherUsage?.inputTokens ?? 0),
            outputTokens: (usage.outputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0),
            cachedInputTokens: usage.cachedInputTokens ?? 0,
          };
          if (usage.usageStatus === "partial") partialTurns.push(segment);
          inputTokens += segment.inputTokens;
          outputTokens += segment.outputTokens;
          cachedInputTokens += segment.cachedInputTokens;
        }
        let unclaimed =
          droppedTurns === records.providerTurns.length &&
          chain.every(
            (run) =>
              run.status === "cancelled" || run.status === "interrupted" || run.status === "failed",
          );
        // A restart can leave a started segment without a native turn row. Keep the
        // measured work on its siblings and estimate only the missing segments.
        if (chain.length > 1) {
          const observed = new Set(records.providerTurns.map((turn) => turn.runAttemptId));
          for (const run of chain) {
            if (
              observed.has(run.activeAttemptId) ||
              continuationFailedBeforePrompt(run, records.providerTurns) ||
              (cancelledBeforeStart(run) && run.workStartedAt === undefined)
            )
              continue;
            unclaimed = false;
            if (run.startedAt != null) unmeasuredTurns++;
          }
        } else if (records.providerTurns.length === 0) {
          // A launch can also fail, not only be cancelled, before the provider starts a turn.
          unclaimed =
            (cancelledBeforeStart(lastRun) ||
              (lastRun.status === "failed" && neverStarted(lastRun))) &&
            lastRun.workStartedAt === undefined;
        }
        const extractedUsage =
          unreportedSubagentTurns === 0 &&
          ((!unclaimed && records.providerTurns.length === 0 && unmeasuredTurns <= 1) ||
            (chain.length === 1 && records.providerTurns.length === 1 && unmeasuredTurns === 1))
            ? undefined
            : {
                inputTokens,
                outputTokens,
                cachedInputTokens,
                ...(unclaimed ? { cancelledBeforePickup: true as const } : {}),
                ...(partialTurns.length ? { partialTurns } : {}),
                ...(unmeasuredTurns + unreportedSubagentTurns
                  ? { unmeasuredTurns: unmeasuredTurns + unreportedSubagentTurns }
                  : {}),
                ...(unreportedSubagentTurns ? { unreportedSubagentTurns } : {}),
              };

        const receipt = {
          threadId,
          turnId: acceptedId,
          ...(lastRun.completedAt == null
            ? {}
            : { completedAtMs: DateTime.toEpochMillis(lastRun.completedAt) }),
          ...(extractedUsage !== undefined ? { usage: extractedUsage } : {}),
        };
        if (lastRun.status !== "completed") {
          const status =
            lastRun.status === "failed" ? ("failed" as const) : ("interrupted" as const);
          const reason = unclaimed
            ? undefined
            : yield* endedReason(target, lastRun, chain.length > 1);
          if (reason === TURN_TIME_LIMIT)
            return { ...receipt, text: "", status: "timed_out" as const };
          return {
            ...receipt,
            text: "",
            status,
            ...(!unclaimed
              ? optionalReason(reason)
              : {
                  errorMessage:
                    status === "failed"
                      ? "The provider failed before it started the turn. No turn was sent, so nothing was charged. Try starting again; if it keeps failing, check the provider in Settings."
                      : "The turn was stopped before the provider started it, for example by a server restart. No turn was sent, so nothing was charged. Try starting again.",
                }),
          };
        }

        const replyText = subagentResultForRun(records, lastRun).text;
        return {
          ...receipt,
          text: replyText,
          status: "completed" as const,
        };
      });

      const denied = (
        message = "Factory could not confirm that this step continues a turn of the same run, member and provider, so it sent nothing. Start the request again from the board.",
      ) =>
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "invalid_input",
          rejectedBeforeLaunch: "provider_failed",
          message,
        });
      const effortUnavailable = (waiting: boolean) =>
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "invalid_input",
          rejectedBeforeLaunch: "effort_unavailable",
          message: waiting
            ? "The provider is still loading its models. Try again when the check finishes."
            : "This model no longer offers the selected effort. Choose another effort under Board → Project setup → Default model, then retry this build.",
        });
      // Names what blocks the provider, so the owner knows what to fix and where.
      const noProvider = Effect.fn("ExecutionRuntime.noProvider")(function* (
        request: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
        catalog: Parameters<typeof explainNoProvider>[3],
      ) {
        const pins = yield* memberProviderPins;
        const [owner] =
          pins === undefined || !sql
            ? []
            : yield* sql<{ pm_actor_id: string | null }>`
                SELECT pm_actor_id FROM factory_execution_correlations
                WHERE correlation_id=${request.correlationId} AND project_id=${request.projectId}
                  AND request_id=${request.requestId}
              `.pipe(Effect.orElseSucceed(() => []));
        if (request.effort) {
          const checking = providers?.awaitingFirstCheck ? yield* providers.awaitingFirstCheck : [];
          const empty = catalog
            .filter((item) => item.enabled && item.installed && !item.models.length)
            .map((item) => item.instanceId);
          if (
            !catalog.length ||
            awaitsFirstCheck(pins, owner?.pm_actor_id, request, catalog, [...checking, ...empty])
          )
            return effortUnavailable(true);
        }
        return denied(explainNoProvider(pins, owner?.pm_actor_id, request, catalog) ?? undefined);
      });
      const effortOptions = Effect.fn("ExecutionRuntime.effortOptions")(function* (
        request: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
        catalog: Parameters<typeof explainNoProvider>[3],
        instanceId: string,
      ) {
        if (!request.effort) return {};
        const provider = catalog.find((item) => item.instanceId === instanceId);
        const checking = providers?.awaitingFirstCheck ? yield* providers.awaitingFirstCheck : [];
        if (!provider || checking.includes(provider.instanceId) || !provider.models.length)
          return yield* effortUnavailable(true);
        const model =
          provider?.models.find((item) => item.slug === request.model) ??
          provider?.models.find((item) => item.aliases?.includes(request.model));
        const descriptor = model && builderEffortDescriptor(model);
        if (!descriptor?.options.some((option) => option.id === request.effort))
          return yield* effortUnavailable(false);
        return { options: [{ id: descriptor.id, value: request.effort }] };
      });
      const local = ProviderMeteredDispatcher.AgentTurnTransportPort.of({
        preflight: Effect.fn("ExecutionRuntime.preflight")(function* (request) {
          if (!providers || !launches) return yield* unavailable.preflight!(request);
          if (!request.workspacePath?.trim()) {
            return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
              reason: "invalid_input",
              message: `workspace_not_leased: Refusing live agent launch for ${request.providerFamily}/${request.model} without an isolated worktree workspacePath.`,
            });
          }
          const catalog = yield* providers.getProviders;
          const instanceId = yield* selectLocalProvider(
            yield* memberProviderPins,
            sql,
            request,
            catalog,
          ).pipe(Effect.mapError(() => denied()));
          if (!instanceId) return yield* Effect.flip(noProvider(request, catalog));
          yield* effortOptions(request, catalog, instanceId);
          return { providerInstanceId: instanceId };
        }),
        findReservation: Effect.fn("ExecutionRuntime.findReservation")(function* (
          record: ExecutionLedgerStore.DispatchOutboxRecord,
        ) {
          if (!record.projectId) return null;
          const id = `factory:${dispatchHash(record)}`;
          const threadId = ThreadId.make(record.threadId ?? id);
          const { runs } = yield* threads
            .getProjectThreadRecords(
              {
                projectId: ProjectId.make(record.projectId),
                threadId,
              },
              ["runs"],
            )
            .pipe(
              // A launch sends its first message only after creating the new thread.
              Effect.catchIf(
                (err) => record.threadId === null && threadNeverCreated(err),
                () => Effect.succeed({ runs: [] }),
              ),
              Effect.mapError(
                (err) =>
                  new ProviderMeteredDispatcher.AgentTurnTransportError({
                    reason: "provider_error",
                    threadId,
                    message: `Could not reconcile ${record.dispatchId}: ${String(err)}`,
                  }),
              ),
            );
          const match = matchingTurn(runs, id, threadId, record);
          return match ? { threadId, turnId: match.id } : null;
        }),
        readAcceptedTurn: Effect.fn("ExecutionRuntime.readAcceptedTurn")(
          function* (project, thread, turn, expected) {
            const threadId = ThreadId.make(thread);
            const target = { projectId: ProjectId.make(project), threadId };
            let deleted = false;
            const waited = yield* threads
              .waitForThread({
                projectId: ProjectId.make(project),
                threadId,
                runId: RunId.make(turn),
                timeoutMs: 1,
              })
              .pipe(
                Effect.catchTags({
                  ThreadManagementThreadNotFoundError: (notFound) =>
                    turnRecords(target, ["runs"], {
                      runIds: [RunId.make(turn)],
                      includeRestartContinuations: true,
                    }).pipe(
                      Effect.map(({ runs }) => {
                        deleted = true;
                        const run = runs.at(-1) ?? null;
                        return {
                          timedOut: false,
                          run: run && !UNENDED_RUN_STATUSES.has(run.status) ? run : null,
                        };
                      }),
                      Effect.mapError(() => notFound),
                    ),
                }),
                Effect.mapError(
                  (err) =>
                    new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Readback failed for ${turn}: ${String(err)}`,
                      threadId,
                      turnId: turn,
                    }),
                ),
              );
            if (waited.timedOut || waited.run === null) return null;
            const carry = yield* carriedTurn(
              target,
              RunId.make(turn),
              waited.run,
              (cause) =>
                new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "provider_error",
                  message: `Readback failed for ${turn}: ${String(cause)}`,
                  threadId,
                  turnId: turn,
                }),
            );
            if (carry === "wait" || (carry && UNENDED_RUN_STATUSES.has(carry.status))) return null;
            const result = yield* readResult(
              target,
              RunId.make(turn),
              waited.run,
              expected && { ...expected, messageId: `factory:${dispatchHash(expected)}` },
              carry,
            );
            return deleted && result.status !== "completed"
              ? { ...result, errorMessage: BUILDER_THREAD_DELETED }
              : result;
          },
        ),
        stopAcceptedTurn: Effect.fn("ExecutionRuntime.stopAcceptedTurn")(function* (
          { dispatchId, projectId, threadId, turnId },
          key,
          timeLimit,
        ) {
          const target = {
            projectId: ProjectId.make(projectId),
            threadId: ThreadId.make(threadId),
          };
          const runId = RunId.make(turnId);
          const records = yield* turnRecords(target, ["runs"], {
            runIds: [runId],
            includeRestartContinuations: true,
          }).pipe(Effect.option);
          // The next pass tries again, so the saved reason is never a guess.
          if (Option.isNone(records)) return;
          const earlier = yield* stopRequest(target, records.value.runs.at(-1)?.id ?? runId);
          // The later request replaces the earlier one, so keep a person's stop a stop.
          const limited =
            timeLimit &&
            (earlier?.type !== "run_interrupt_request" || earlier.message === TURN_TIME_LIMIT);
          yield* interruptTurn(
            {
              ...target,
              runId,
              reason: limited
                ? TURN_TIME_LIMIT
                : `Factory dispatch ${dispatchId} interrupted before completion.`,
            },
            `${dispatchId}:${key}`,
          );
        }),
        dispatchTurn: Effect.fn("ExecutionRuntime.AgentTurnTransport.dispatchTurn")(
          function* (request) {
            if (!providers || !launches) return yield* unavailable.dispatchTurn(request);
            const hash = dispatchHash(request);
            const deterministicId = `factory:${hash}`;
            const commandId = CommandId.make(deterministicId);
            const messageId = MessageId.make(deterministicId);
            const projectId = ProjectId.make(request.projectId);

            const pins = yield* memberProviderPins;
            let catalog: Parameters<typeof explainNoProvider>[3] = [];
            const pinned =
              pins === undefined && request.threadId == null
                ? undefined
                : yield* resolveMemberProvider(
                    pins,
                    sql,
                    request,
                    (catalog = yield* providers.getProviders),
                  ).pipe(Effect.mapError(() => denied()));
            if (pinned === null) return yield* Effect.flip(noProvider(request, catalog));
            const instanceId =
              pinned?.instanceId ??
              (yield* selectLocalProvider(
                undefined,
                sql,
                request,
                (catalog = yield* providers.getProviders),
              ).pipe(Effect.mapError(() => denied())));
            if (!instanceId) return yield* Effect.flip(noProvider(request, catalog));
            const options = yield* effortOptions(request, catalog, instanceId);
            const expected = request.providerInstanceId;
            if (expected !== undefined && expected !== instanceId)
              return yield* denied(
                "The provider for this step changed after Factory reserved the turn, so it sent nothing. Start again.",
              );
            const pin = { providerInstanceId: instanceId, model: request.model, messageId };
            const refusedBeforeLaunch = (message: string) =>
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "invalid_input",
                rejectedBeforeLaunch: "provider_failed",
                message,
                threadId,
              });
            const commandRefusal = (cause: unknown) => {
              if (!isCommandRefusal(cause) || cause.commandId !== commandId) return null;
              if (cause._tag === "OrchestratorRuntimeModeAboveCeilingError")
                return cause.threadId === threadId ? refusedBeforeLaunch(cause.message) : null;
              if (
                cause.commandType !== "message.dispatch" &&
                (request.threadId != null || cause.commandType !== "thread.create")
              )
                return null;
              return refusedBeforeLaunch(
                cause._tag === "OrchestratorCommandRejectedError"
                  ? cause.message
                  : "No new turn was sent.",
              );
            };
            const conflictingReceipt = () =>
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "provider_error",
                message: "Conflicting provider receipts.",
              });
            let threadId: ThreadId;
            let runId: RunId;

            if (request.threadId !== undefined && request.threadId !== null) {
              threadId = ThreadId.make(request.threadId);
              const workspace = request.workspacePath?.trim();
              if (!pinned || !workspace) return yield* denied();
              const verifyThread = Effect.gen(function* () {
                const projection = yield* threads
                  .getProjectThreadRecords({ projectId, threadId }, ["runs"])
                  .pipe(Effect.mapError(() => denied()));
                if (
                  projection.thread.worktreePath !== workspace ||
                  !matchesMemberThread(pinned, projection)
                )
                  return yield* denied();
              });
              yield* request.verifyContinuation
                ? request.verifyContinuation(verifyThread)
                : Effect.andThen(request.verifyLaunch ?? Effect.void, verifyThread);
              const sent = yield* threads
                .sendToThread({
                  projectId,
                  commandId,
                  threadId,
                  messageId,
                  text: request.prompt,
                  attachments: [],
                  modelSelection: { instanceId, model: request.model, ...options },
                  mode: "queue",
                  createdBy: "system",
                  creationSource: "server",
                })
                .pipe(
                  Effect.mapError((cause) => {
                    const refused = commandRefusal(cause);
                    if (refused) return refused;
                    // These checks precede message.dispatch. A projection error can follow it.
                    if (
                      cause._tag === "ThreadManagementThreadArchivedError" ||
                      cause._tag === "ThreadManagementProviderInstanceDisabledError"
                    )
                      return refusedBeforeLaunch(cause.message);
                    if (cause._tag === "ThreadManagementWorktreeRestoreError")
                      return new ProviderMeteredDispatcher.AgentTurnTransportError({
                        reason: "invalid_input",
                        rejectedBeforeLaunch: "workspace_not_leased",
                        message: "Missing or changed project workspace binding.",
                        threadId,
                      });
                    return new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed continuing agent thread ${threadId}: ${String(cause)}`,
                      threadId,
                    });
                  }),
                );
              const sentRuns = yield* threads
                .getProjectThreadRecords({ projectId, threadId }, ["runs"])
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderMeteredDispatcher.AgentTurnTransportError({
                        reason: "provider_error",
                        message: `Failed reading agent thread ${threadId} after continuing it: ${String(cause)}`,
                        threadId,
                      }),
                  ),
                );
              const match = matchingTurn(sentRuns.runs, messageId, threadId, pin);
              if (!match || match.id !== sent.run.id) return yield* conflictingReceipt();
              runId = match.id;
            } else {
              threadId = ThreadId.make(deterministicId);
              // C-2: NEVER launch a live builder agent in the unleased project root (`{ type: "root" }`).
              if (
                request.workspacePath === undefined ||
                request.workspacePath === null ||
                request.workspacePath.trim().length === 0
              ) {
                return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "invalid_input",
                  message: `workspace_not_leased: Refusing live agent launch for ${request.providerFamily}/${request.model} without an isolated worktree workspacePath.`,
                  threadId,
                });
              }
              const workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy = {
                type: "existing_worktree",
                worktreePath: request.workspacePath.trim(),
              };

              const name =
                request.role === "builder" && sql !== undefined
                  ? yield* readRequestName(sql, projectId, request.requestId).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Could not name a builder chat", {
                          threadId,
                          cause,
                        }).pipe(Effect.as(null)),
                      ),
                    )
                  : null;
              if (request.verifyLaunch) yield* request.verifyLaunch;
              const launched = yield* launches
                .launch({
                  commandId,
                  threadId,
                  projectId,
                  title:
                    name === null ? `Factory ${request.role ?? request.stepId}` : `Build: ${name}`,
                  titleRenamed: true,
                  modelSelection: {
                    instanceId,
                    model: request.model,
                    ...options,
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  workspaceStrategy,
                  initialMessage: {
                    messageId,
                    text: request.prompt,
                    attachments: [],
                  },
                  createdBy: "system",
                  creationSource: "server",
                })
                .pipe(
                  // Project resolution runs again after the claim, then with the claimed thread ID.
                  Effect.mapError((cause) => {
                    if (
                      cause._tag === "ThreadManagementProviderInstanceDisabledError" ||
                      (cause.operation === "resolve-project" && cause.threadId === undefined)
                    )
                      return refusedBeforeLaunch(cause.message);
                    if (
                      cause.operation === "create-thread" &&
                      cause.commandId === commandId &&
                      cause.threadId === threadId
                    ) {
                      const refused = commandRefusal(cause.cause);
                      if (refused) return refused;
                    }
                    return new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed launching agent thread for ${request.providerFamily}/${request.model}: ${String(cause)}`,
                      threadId,
                    });
                  }),
                );
              const match = matchingTurn(launched.projection.runs, messageId, threadId, pin);
              if (!match || launched.threadId !== threadId) return yield* conflictingReceipt();
              runId = match.id;
            }

            const interruptActiveTurn = Effect.fn("ExecutionRuntime.interruptActiveTurn")(
              function* (reason: string, activeRunId: RunId = runId) {
                // The later request replaces the earlier one, so keep a person's stop a stop.
                const limited =
                  request.timeLimitReached?.() === true &&
                  (yield* stopRequest({ projectId, threadId }, activeRunId)) === undefined;
                yield* interruptTurn(
                  {
                    projectId,
                    threadId,
                    runId: activeRunId,
                    reason: limited ? TURN_TIME_LIMIT : reason,
                  },
                  `${hash.slice(0, 24)}:${NodeCrypto.randomUUID().slice(0, 8)}`,
                  Math.min(request.timeoutMs, 5_000),
                );
              },
            );

            if (request.onAccepted) {
              yield* request
                .onAccepted(threadId, runId)
                .pipe(
                  Effect.onError(() =>
                    interruptActiveTurn("Factory could not persist the provider receipt."),
                  ),
                );
            }

            const waited = yield* threads
              .waitForThread({
                projectId,
                threadId,
                runId,
                timeoutMs: UNTIL_ENDED_MS,
              })
              .pipe(
                Effect.onError(() =>
                  interruptActiveTurn(
                    `Factory dispatch ${request.dispatchId} interrupted before completion.`,
                  ),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed waiting for agent turn ${runId}: ${String(cause)}`,
                      threadId,
                      turnId: runId,
                    }),
                ),
              );

            if (yield* shuttingDown) return yield* Effect.interrupt;
            if (waited.timedOut || waited.run === null) {
              // H-2: Actively stop the timed-out provider turn so it cannot keep running and spending!
              yield* interruptActiveTurn(
                `Agent turn ${runId} timed out after ${request.timeoutMs}ms.`,
              );
              return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "interrupted",
                message: `Agent turn ${runId} timed out after ${request.timeoutMs}ms.`,
                threadId,
                turnId: runId,
              });
            }

            const carryError = (cause: unknown) =>
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "provider_error",
                message: `Failed reading agent turn reply for ${runId}: ${String(cause)}`,
                threadId,
                turnId: runId,
              });
            // A correction steering carried to its own turn belongs to this step, as on readback.
            let carry = yield* carriedTurn({ projectId, threadId }, runId, waited.run, carryError);
            while (
              carry === "wait" ||
              (carry !== undefined && UNENDED_RUN_STATUSES.has(carry.status))
            ) {
              if (carry === "wait") {
                // Steering starts that turn after this one ends, and no event marks it.
                yield* Effect.sleep(CARRIED_SEND_POLL);
              } else {
                const carriedRunId = carry.id;
                const next = yield* threads
                  .waitForThread({
                    projectId,
                    threadId,
                    runId: carriedRunId,
                    timeoutMs: UNTIL_ENDED_MS,
                  })
                  .pipe(
                    Effect.onError(() =>
                      interruptActiveTurn(
                        `Factory dispatch ${request.dispatchId} interrupted before completion.`,
                        carriedRunId,
                      ),
                    ),
                    Effect.mapError(carryError),
                  );
                if (yield* shuttingDown) return yield* Effect.interrupt;
                if (next.timedOut || next.run === null) {
                  const message = `Agent turn ${carriedRunId} timed out after ${request.timeoutMs}ms.`;
                  yield* interruptActiveTurn(message, carriedRunId);
                  return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                    reason: "interrupted",
                    message,
                    threadId,
                    turnId: runId,
                  });
                }
              }
              carry = yield* carriedTurn({ projectId, threadId }, runId, waited.run, carryError);
            }
            return yield* readResult({ projectId, threadId }, runId, waited.run, pin, carry);
          },
        ),
      });
      const routed = yield* route(local);
      const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
      if (!settings || !providers || pin === "unreadable") return routed;
      if (pin === "off") return { ...routed, opinionDisabled: true as const };
      const prepared = new WeakMap<object, ProviderMeteredDispatcher.AgentTransport>();
      const refusal = () =>
        denied(
          "Check the Claude model, sign-in and permissions for the second review in Project setup.",
        );
      const refused = () =>
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "invalid_input",
          rejectedBeforeLaunch: "provider_failed",
          reviewRefused: true,
          message: refusal().message,
        });
      const select = Effect.fn("ExecutionRuntime.selectReviewer")(function* (
        request: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
      ) {
        const catalog = yield* providers.getProviders;
        const pins = yield* readMemberProviderPins.pipe(Effect.mapError(refusal));
        if (pins === null || !catalog.length || (pins && !sql)) return yield* refusal();
        const [owner] =
          pins && sql
            ? yield* sql<{
                pm_actor_id: string | null;
              }>`SELECT pm_actor_id FROM factory_execution_correlations WHERE correlation_id=${request.correlationId} AND project_id=${request.projectId} AND request_id=${request.requestId}`.pipe(
                Effect.mapError(refusal),
              )
            : [];
        if (pins && !owner) return yield* refusal();
        const actor = owner?.pm_actor_id;
        const checking = providers.awaitingFirstCheck ? yield* providers.awaitingFirstCheck : [];
        if (awaitsFirstCheck(pins, actor, request, catalog, checking)) return yield* refusal();
        const provider = matchLocalProvider(pins, actor, request, catalog);
        if (provider === "ambiguous") return yield* refusal();
        if (
          typeof provider === "string" ||
          provider.driver !== "claudeAgent" ||
          provider.auth.status === "unauthenticated"
        )
          return yield* refused();
        if (provider.auth.status !== "authenticated" || !provider.version) return yield* refusal();
        const model = provider.models.find((m) => !m.isCustom && m.slug === request.model);
        if (
          !model ||
          (request.effort &&
            !builderEffortDescriptor(model)?.options.some((option) => option.id === request.effort))
        )
          return yield* refused();
        return provider;
      });
      const policy = Effect.fn("ExecutionRuntime.reviewerPolicy")(function* (
        request: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
        provider: Effect.Success<ReturnType<typeof select>>,
      ) {
        const current = yield* settings.getSettings.pipe(Effect.mapError(refusal));
        const config = reviewerConfig(
          current,
          ProjectId.make(request.projectId),
          provider,
          request.model,
          settings.managedPolicy,
        );
        if (!config) return yield* refused();
        return config;
      });
      const opinion = ProviderMeteredDispatcher.AgentTurnTransportPort.of({
        verifiesLaunch: true,
        findReservation: Effect.fn("ExecutionRuntime.reviewReservation")(() =>
          Effect.succeed(null),
        ),
        preflight: Effect.fn("ExecutionRuntime.prepareReview")(function* (request) {
          if (!request.preparationKey) return yield* refusal();
          const provider = yield* select(request);
          const config = yield* policy(request, provider);
          const env = yield* withVendorCliInstallPath(yield* HostProcess.Environment);
          const binary = yield* resolveCommandPath(
            expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
            { env },
          );
          if (!binary) return yield* refused();
          const review = makeClaudeReviewTransport({
            binary,
            instanceId: provider.instanceId,
            environment: config.homePath.trim()
              ? { ...env, CLAUDE_CONFIG_DIR: yield* resolveClaudeHomePath(config, env) }
              : env,
            verifyGrant: (req) =>
              select(req).pipe(
                Effect.flatMap((next) =>
                  next.instanceId === provider.instanceId
                    ? Effect.succeed(true)
                    : Effect.fail(refusal()),
                ),
              ),
            verifyPolicy: (req) =>
              policy(req, provider).pipe(
                Effect.flatMap((next) =>
                  next.binaryPath === config.binaryPath && next.homePath === config.homePath
                    ? Effect.succeed(true)
                    : Effect.fail(refusal()),
                ),
              ),
          });
          const selected = yield* review.preflight!(request);
          prepared.set(request.preparationKey, review);
          return selected;
        }, Effect.provide(NodeServices.layer)),
        dispatchTurn: Effect.fn("ExecutionRuntime.launchReview")(function* (request) {
          const review = request.preparationKey && prepared.get(request.preparationKey);
          if (!review) return yield* refusal();
          return yield* review.dispatchTurn(request);
        }),
      });
      return { ...routed, opinion };
    }),
  );
