// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/fs/os/path for real git worktree test fixtures.
import { reviewInput } from "./ReviewOutcome.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import {
  makeClaudeReviewTransport,
  REVIEW_INPUT_BYTES,
  managedReviewPaths,
} from "./ClaudeReviewTransport.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { PhoneCheck } from "../intake/manual/PhoneCheck.ts";
import {
  ProjectId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import {
  ThreadManagementService,
  ThreadManagementThreadNotFoundError,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { normalizeClaudeTurnTokenUsage } from "../../provider/ClaudeTurnTokenUsage.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { type AcquireLeaseInput, LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import * as DecisionMemoryStore from "../memory/DecisionMemoryStore.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import { runMemoryMigrations } from "../memory/MemoryMigrations.ts";
import { runLessonMigrations } from "../improvement/lessons/LessonMigrations.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { readOpenQuestions } from "../inbox/OpenQuestions.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import { StepFailed } from "../interpreter/ControlFlowExecutor.ts";
import {
  BudgetEnforcementPort,
  type RecordBudgetUsageDelta,
} from "../org/budgets/BudgetEnforcementPort.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { FACTORY_FROZEN } from "../steering/FactoryDrainControl.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { PromptTemplateResolverPort } from "../steering/templates/promptTemplates.ts";
import * as ApprovalResume from "./DurableApprovalResumeService.ts";
import { dispatchHash, reservedDispatch } from "./DispatchIdentity.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runExecutionLedgerMigrations } from "./testkit/LedgerMigrations.ts";
import { makeLiveAgentTurnTransportLayer } from "./ExecutionRuntime.ts";
import { LOCAL_COORDINATOR_PAUSED } from "./LocalCoordinatorWorker.ts";
import { executionDefaults } from "./MemberProviders.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";
import { BUILDER_QUESTION_LOST } from "./FactoryThreadGuards.ts";
import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

const isStepFailed = Schema.is(StepFailed);

const OutputSchema = Schema.Struct({
  summary: Schema.String,
  ok: Schema.Boolean,
});

interface MockBudgetState {
  allowed: boolean;
  maxTurns: number;
  recorded: Array<RecordBudgetUsageDelta>;
  onBudgetRead?: () => void;
}

const makeMockBudgetLayer = (state: MockBudgetState) =>
  Layer.succeed(
    BudgetEnforcementPort,
    BudgetEnforcementPort.of({
      checkCanProceed: () => {
        const turnsSoFar = state.recorded.reduce((acc, item) => acc + (item.turnsDelta ?? 0), 0);
        if (!state.allowed || turnsSoFar >= state.maxTurns) {
          return Effect.succeed({
            allowed: false as const,
            scopeKind: "request" as const,
            scopeId: "req-1",
            reason: "max_turns" as const,
            message: "Turn cap reached",
            usage: {
              budgetId: "b-1" as never,
              scopeKind: "request",
              scopeId: "req-1",
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              cap: { maxCostUsd: 10, maxTurns: state.maxTurns },
              spentTurns: turnsSoFar,
              spentDurationMs: 0,
              spentCostUsd: 0,
              exceeded: true,
              exceededReason: "max_turns",
              updatedAtMs: 0,
            },
          });
        }
        return Effect.succeed({ allowed: true as const });
      },
      setBudgetCap: () => Effect.die("unused"),
      getBudgetUsage: () =>
        Effect.sync(() => {
          state.onBudgetRead?.();
          return { projectBudget: null, requestBudget: null };
        }),
      recordUsage: (delta) =>
        Effect.sync(() => {
          state.recorded.push(delta);
          return {
            projectBudget: null,
            requestBudget: null,
            breached: false,
            breachReason: null,
          };
        }),
      recordRunOutcome: () => Effect.die("unused"),
      listRunOutcomes: () => Effect.succeed([]),
    }),
  );

describe("ProviderMeteredDispatcher", () => {
  it.each([
    ["unsupported_provider", "fail"],
    ["pricing_unknown", "fail"],
    ["interrupted", "fail"],
    ["timed_out", "fail"],
    ["provider_failed", "fail"],
    ["output_contract_failed", "fail"],
    ["effort_unavailable", "hold"],
    ["outcome_unknown", "hold"],
    ["budget_cap_reached", "hold"],
    ["frozen", "hold"],
    ["step_stopped", "retry"],
    ["workspace_not_leased", "retry"],
    ["ledger_error", "retry"],
    ["budget_error", "retry"],
  ] as const)("treats a %s refusal as %s for its step", (reason, outcome) => {
    assert.strictEqual(ProviderMeteredDispatcher.stepRefusalOutcome(reason), outcome);
  });

  it.effect("settles a deleted builder thread's turn from its recorded usage", () => {
    const cancelled = {
      id: "accepted",
      userMessageId: "factory:original",
      activeAttemptId: "before",
      startedAt: DateTime.makeUnsafe(100),
      completedAt: DateTime.makeUnsafe(300),
      status: "cancelled",
      threadId: "thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    };
    const notFound = () =>
      Effect.fail(
        new ThreadManagementThreadNotFoundError({
          projectId: "project" as never,
          threadId: "thread" as never,
        }),
      );
    let deletedAt: DateTime.Utc | null = DateTime.makeUnsafe(290);
    const live = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry, {}),
          Layer.mock(ThreadLaunchService, {}),
          Layer.mock(ThreadManagementService, {
            waitForThread: notFound,
            getProjectThreadRecords: notFound,
          }),
          Layer.mock(OrchestratorV2, {
            getThreadRecords: (_threadId, _fields, filter) =>
              Effect.succeed({
                thread: { id: "thread", projectId: "project", deletedAt },
                runs: [cancelled],
                messages: [],
                turnItems: [],
                providerTurns: filter?.providerTurnAttemptIds?.map((runAttemptId) => ({
                  runAttemptId,
                  promptDropped: false,
                  turnTokenUsage: { usageStatus: "complete", inputTokens: 70, outputTokens: 9 },
                })),
              } as never),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const transport = yield* ProviderMeteredDispatcher.AgentTurnTransportPort;
      const read = transport.readAcceptedTurn!("project", "thread", cancelled.id);
      const result = yield* read;
      assert.strictEqual(result?.status, "interrupted");
      assert.strictEqual(result?.errorMessage, "Builder thread was deleted");
      assert.strictEqual(result?.completedAtMs, 300);
      assert.deepStrictEqual(result?.usage, {
        inputTokens: 70,
        outputTokens: 9,
        cachedInputTokens: 0,
      });
      // A thread that is only missing, not deleted, stays a readback failure.
      deletedAt = null;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(read)));
    }).pipe(Effect.provide(live));
  });

  it.effect("recovers the original receipt only through a verified restart continuation", () => {
    const original = {
      id: "accepted",
      userMessageId: "factory:original",
      activeAttemptId: "before",
      startedAt: DateTime.makeUnsafe(100),
      status: "cancelled",
      threadId: "thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
    };
    const resumed = {
      ...original,
      id: "continued",
      activeAttemptId: "after",
      status: "completed",
      restartContinuationOfRunId: original.id,
      userMessageId: "message:restart-continuation:accepted",
      completedAt: DateTime.makeUnsafe(250),
    };
    const queued = { ...original, startedAt: null };
    let chain: Array<typeof original | typeof resumed | typeof queued> = [original, resumed];
    let terminal = resumed;
    const missing = new Set<string>();
    const dropped = new Set<string>();
    const live = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry, {}),
          Layer.mock(ThreadLaunchService, {}),
          Layer.mock(ThreadManagementService, {
            waitForThread: () =>
              Effect.succeed({ threadId: "thread", run: terminal, timedOut: false } as never),
            getProjectThreadRecords: (_target, fields, filter) =>
              Effect.succeed({
                runs:
                  fields.some((field) => field === "runs") &&
                  filter?.includeRestartContinuations &&
                  filter.runIds?.[0] === original.id
                    ? chain
                    : [],
                messages: [],
                turnItems: [
                  { type: "assistant_message", runId: resumed.id, text: "done", ordinal: 1 },
                ],
                providerTurns: filter?.providerTurnAttemptIds
                  ?.filter((id) => !missing.has(id))
                  .map((runAttemptId) => ({
                    runAttemptId,
                    promptDropped: dropped.has(runAttemptId),
                    turnTokenUsage: dropped.has(runAttemptId)
                      ? undefined
                      : { usageStatus: "complete", inputTokens: 100, outputTokens: 20 },
                  })),
              } as never),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const transport = yield* ProviderMeteredDispatcher.AgentTurnTransportPort;
      const read = transport.readAcceptedTurn!("project", "thread", original.id);
      const result = yield* read;
      assert.strictEqual(result?.turnId, original.id);
      assert.strictEqual(result?.completedAtMs, 250);
      assert.strictEqual(result?.text, "done");
      assert.strictEqual(result?.usage?.inputTokens, 200);
      assert.isUndefined(result?.usage?.unmeasuredTurns);
      missing.add("before");
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        unmeasuredTurns: 1,
      });
      missing.add("after");
      assert.strictEqual((yield* read)?.usage?.unmeasuredTurns, 2);
      missing.delete("after");
      chain = [queued, resumed];
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
      });
      missing.clear();
      terminal = { ...resumed, status: "failed" };
      chain = [original, terminal];
      missing.add("after");
      assert.isUndefined((yield* read)?.usage?.unmeasuredTurns);
      assert.isUndefined((yield* read)?.usage?.cancelledBeforePickup);
      dropped.add("before");
      assert.isTrue((yield* read)?.usage?.cancelledBeforePickup, "retry failed before pickup");
      missing.clear();
      dropped.add("after");
      assert.isTrue((yield* read)?.usage?.cancelledBeforePickup, "both prompts dropped");
      missing.add("before");
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        unmeasuredTurns: 1,
      });
      missing.clear();
      dropped.delete("after");
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
      });
      dropped.clear();
      terminal = resumed;
      chain = [original, { ...resumed, userMessageId: "another-message" }];
      const unrelated = yield* Effect.isFailure(read);
      chain = [{ ...original, status: "running" }, resumed];
      const active = yield* Effect.isFailure(read);
      chain = [original, { ...resumed, status: "rolled_back" }];
      const rolledBack = yield* Effect.isFailure(read);
      assert.deepStrictEqual([unrelated, active, rolledBack], [true, true, true]);
      chain = [original, { ...resumed, providerInstanceId: "other" }];
      assert.isTrue(yield* Effect.isFailure(read));
      chain = [
        { ...original, modelSelection: { ...original.modelSelection, instanceId: "other" } },
        resumed,
      ];
      assert.isTrue(yield* Effect.isFailure(read));
      chain = [original];
      assert.isTrue(yield* Effect.isFailure(read));
    }).pipe(Effect.provide(live));
  });

  it.effect.each([
    "read in the restart turn",
    "carried to its own turn",
    "never resolved",
  ] as const)(
    "settles a restart-cut turn from the turn that read its carried correction (%s)",
    (scenario) => {
      const model = { instanceId: "codex", model: "gpt-5-codex" };
      const original = {
        id: "accepted",
        ordinal: 1,
        userMessageId: "factory:original",
        activeAttemptId: "attempt-1",
        startedAt: DateTime.makeUnsafe(100),
        completedAt: DateTime.makeUnsafe(150),
        status: "cancelled",
        threadId: "thread",
        providerInstanceId: "codex",
        modelSelection: model,
      };
      const resumed = {
        ...original,
        id: "continued",
        ordinal: 2,
        activeAttemptId: "attempt-2",
        status: "completed",
        restartContinuationOfRunId: original.id,
        userMessageId: "message:restart-continuation:accepted",
        startedAt: DateTime.makeUnsafe(200),
        completedAt: DateTime.makeUnsafe(250),
      };
      const carried = {
        ...original,
        id: "carried",
        ordinal: 3,
        activeAttemptId: "attempt-3",
        status: "running",
        userMessageId: `factory-continuation:${encodeURIComponent("attempt-2")}/1`,
        startedAt: DateTime.makeUnsafe(300),
        completedAt: null as DateTime.Utc | null,
      };
      const thread = (): Array<typeof original | typeof resumed | typeof carried> =>
        scenario === "carried to its own turn" ? [original, resumed, carried] : [original, resumed];
      const live = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry, {}),
            Layer.mock(ThreadLaunchService, {}),
            Layer.mock(ThreadManagementService, {
              waitForThread: () =>
                Effect.succeed({ threadId: "thread", run: resumed, timedOut: false } as never),
              getProjectThreadRecords: (_target, fields, filter) =>
                Effect.succeed({
                  runs: !fields.some((field) => field === "runs")
                    ? []
                    : filter?.includeRestartContinuations
                      ? [original, resumed]
                      : thread(),
                  messages: [],
                  turnItems: [
                    { type: "assistant_message", runId: resumed.id, text: "before", ordinal: 1 },
                    { type: "assistant_message", runId: carried.id, text: "corrected", ordinal: 1 },
                  ].filter((item) => item.runId === filter?.turnItemRunId),
                  providerTurns: filter?.providerTurnAttemptIds?.map((runAttemptId) => ({
                    runAttemptId,
                    turnTokenUsage: { usageStatus: "complete", inputTokens: 100, outputTokens: 20 },
                  })),
                } as never),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runFactorySteeringMigrations();
        const sql = yield* SqlClient.SqlClient;
        for (const [attemptId, runId] of [
          ["attempt-1", original.id],
          ["attempt-2", resumed.id],
        ])
          yield* sql`INSERT INTO factory_attempts
            (attempt_id, request_id, run_id, step_id, lease_fence, label, updated_at)
            VALUES (${attemptId}, 'request', ${runId}, 'step:thread', 1, 'Build', 0)`;
        // The PM's correction, cut off by the restart and moved to the restart continuation.
        yield* sql`INSERT INTO factory_steering_commands
          (command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
           expected_intent_revision, received_at, delivery_state, target_attempt_id, delivered_at)
          VALUES ('command:a', '{}', 'request', 'pm', 'steer', 'step:thread', 'attempt-1', 0,
            '1970-01-01T00:00:00.000Z',
            ${scenario === "read in the restart turn" ? "delivered" : "routed"}, 'attempt-2',
            ${scenario === "read in the restart turn" ? "1970-01-01T00:00:00.220Z" : null})`;
        const transport = yield* ProviderMeteredDispatcher.AgentTurnTransportPort;
        const read = transport.readAcceptedTurn!("project", "thread", original.id);
        if (scenario === "read in the restart turn") {
          const result = yield* read;
          assert.strictEqual(result?.text, "before");
          assert.strictEqual(result?.usage?.inputTokens, 200);
          return;
        }
        // The correction has not been read by any turn yet: the step is not over.
        assert.isNull(yield* read);
        if (scenario === "never resolved") {
          // Bounded: past the wait, the restart turn settles it and the Send stays resendable.
          yield* TestClock.adjust(Duration.minutes(9));
          assert.isNull(yield* read);
          yield* TestClock.adjust(Duration.minutes(2));
          assert.strictEqual((yield* read)?.text, "before");
          return;
        }
        carried.status = "completed";
        carried.completedAt = DateTime.makeUnsafe(350);
        const result = yield* read;
        assert.strictEqual(result?.turnId, original.id);
        assert.strictEqual(result?.status, "completed");
        assert.strictEqual(result?.text, "corrected");
        assert.strictEqual(result?.completedAtMs, 350);
        // Every turn of the chain is metered once, in this one receipt.
        assert.strictEqual(result?.usage?.inputTokens, 300);
      }).pipe(
        Effect.provide(Layer.provideMerge(live, NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    },
  );

  it.effect.each([
    "shutdown during acceptance",
    "shutdown during wait",
    "shutdown during correction",
    "ordinary cancellation",
    "queued while the turn ran",
    "started after it ended",
    "a correction held only for another step",
  ] as const)("preserves the accepted turn across steering and cancellation (%s)", (scenario) => {
    const model = { instanceId: "codex", model: "gpt-5-codex" };
    let threadId = "unlaunched";
    let acceptedMessageId = "factory:unset";
    const accepted = () => ({
      id: "accepted",
      ordinal: 1,
      userMessageId: acceptedMessageId,
      activeAttemptId: "pa-1",
      startedAt: DateTime.makeUnsafe(100),
      completedAt: DateTime.makeUnsafe(150),
      status: "completed",
      threadId,
      providerInstanceId: "codex",
      modelSelection: model,
    });
    // The PM's correction, sent by steering as its own turn once the accepted turn ended.
    const carried = {
      id: "carried",
      ordinal: 2,
      userMessageId: `factory-continuation:${encodeURIComponent("attempt-1")}/1`,
      activeAttemptId: "pa-2",
      startedAt: DateTime.makeUnsafe(200),
      completedAt: null as DateTime.Utc | null,
      status: "running",
      providerInstanceId: "codex",
      modelSelection: model,
    };
    const pending = scenario !== "a correction held only for another step";
    const sentAtMs = !pending
      ? Number.POSITIVE_INFINITY
      : scenario === "queued while the turn ran" || scenario === "shutdown during correction"
        ? 0
        : 1_000;
    const waited: Array<string> = [];
    const blocked = Deferred.makeUnsafe<void>();
    const block = Deferred.succeed(blocked, undefined).pipe(Effect.andThen(Effect.never));
    let shuttingDown = false;
    const stops: string[] = [];
    const live = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderSessionManagerV2, {
            isShuttingDown: Effect.sync(() => shuttingDown),
          }),
          Layer.mock(ProviderRegistry, {
            getProviders: Effect.succeed([
              {
                instanceId: "codex",
                driver: "codex",
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "1970-01-01T00:00:00.000Z",
                version: "1.0.0",
                models: [
                  { slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null },
                ],
                slashCommands: [],
                skills: [],
              },
            ] as never),
          }),
          Layer.mock(ThreadLaunchService, {
            launch: (input) =>
              Effect.sync(() => {
                threadId = input.threadId ?? threadId;
                acceptedMessageId = input.initialMessage?.messageId ?? acceptedMessageId;
                return { threadId, projection: { runs: [accepted()] } } as never;
              }),
          }),
          Layer.mock(ThreadManagementService, {
            waitForThread: ({ runId }) =>
              scenario === "shutdown during wait" ||
              scenario === "ordinary cancellation" ||
              (scenario === "shutdown during correction" && runId === carried.id)
                ? block
                : (Effect.sync(() => {
                    waited.push(runId ?? "");
                    if (runId !== carried.id) return { threadId, run: accepted(), timedOut: false };
                    carried.status = "completed";
                    carried.completedAt = DateTime.makeUnsafe(300);
                    return { threadId, run: { ...carried, threadId }, timedOut: false };
                  }) as never),
            getProjectThreadRecords: (_target, fields, filter) =>
              Effect.map(Clock.currentTimeMillis, (now) => ({
                runs: !fields.some((field) => field === "runs")
                  ? []
                  : filter?.includeRestartContinuations || now < sentAtMs
                    ? [accepted()]
                    : [accepted(), { ...carried, threadId }],
                messages: [],
                turnItems: [
                  { type: "assistant_message", runId: "accepted", text: "before", ordinal: 1 },
                  { type: "assistant_message", runId: "carried", text: "corrected", ordinal: 1 },
                ].filter((item) => item.runId === filter?.turnItemRunId),
                providerTurns: filter?.providerTurnAttemptIds?.map((runAttemptId) => ({
                  runAttemptId,
                  turnTokenUsage: { usageStatus: "complete", inputTokens: 100, outputTokens: 20 },
                })),
              })) as never,
            interruptThread: ({ runId }) =>
              Effect.sync(() => {
                stops.push(runId ?? "");
                return { type: "already_terminal" } as never;
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runFactorySteeringMigrations();
      yield* runExecutionLedgerMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_attempts
          (attempt_id, request_id, run_id, step_id, lease_fence, label, updated_at)
          VALUES ('attempt-1', 'request', 'accepted', 'step:build', 1, 'Build', 0)`;
      yield* sql`INSERT INTO factory_steering_commands
          (command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
           expected_intent_revision, received_at, delivery_state, target_attempt_id)
          VALUES ('command:a', '{}', 'request', 'pm', 'steer', 'step:build', 'attempt-1', 0,
            '1970-01-01T00:00:00.000Z', 'routed', ${pending ? "attempt-1" : "attempt-other"})`;
      const transport = yield* ProviderMeteredDispatcher.AgentTurnTransportPort;
      const dispatching = yield* transport
        .dispatchTurn({
          ...(scenario === "shutdown during acceptance" ? { onAccepted: () => block } : {}),
          dispatchId: "dispatch",
          correlationId: "correlation",
          nodeId: "build",
          stepId: "build",
          attemptId: "run:build",
          providerFamily: "codex",
          model: "gpt-5-codex",
          prompt: "build it",
          workspacePath: "/fixture",
          timeoutMs: 60_000,
          projectId: "project",
          requestId: "request",
        } as never)
        .pipe(Effect.forkChild);
      if (scenario.startsWith("shutdown") || scenario === "ordinary cancellation") {
        yield* Deferred.await(blocked);
        shuttingDown = scenario !== "ordinary cancellation";
        yield* Fiber.interrupt(dispatching);
        assert.deepStrictEqual(stops, shuttingDown ? [] : ["accepted"]);
        return;
      }
      if (!pending) {
        // Nothing owed to this step: it settles at once, with no clock passing.
        const settled = yield* Fiber.join(dispatching);
        assert.strictEqual(yield* Clock.currentTimeMillis, 0);
        assert.deepStrictEqual(waited, ["accepted"]);
        assert.strictEqual(settled.text, "before");
        assert.strictEqual(settled.usage?.inputTokens, 100);
        return;
      }
      for (let tick = 0; tick < 5 && dispatching.pollUnsafe() === undefined; tick += 1) {
        yield* TestClock.adjust(Duration.seconds(1));
      }
      const settled = yield* Fiber.join(dispatching);
      const readback = yield* transport.readAcceptedTurn!("project", threadId, "accepted");
      assert.include(waited, "carried");
      assert.deepStrictEqual(
        { text: settled.text, usage: settled.usage, completedAtMs: settled.completedAtMs },
        { text: "corrected", usage: readback?.usage, completedAtMs: 300 },
      );
      assert.strictEqual(readback?.text, "corrected");
      assert.strictEqual(settled.usage?.inputTokens, 200);
      assert.strictEqual(settled.usage?.outputTokens, 40);
    }).pipe(
      Effect.provide(Layer.provideMerge(live, NodeSqliteClient.layer({ filename: ":memory:" }))),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    );
  });

  it.effect("meters all segments of an accepted run without billing the thread context", () => {
    const usage = {
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 25,
    };
    const snapshot = { tokenUsage: { usedTokens: 9000 } };
    let turns: readonly unknown[] = [
      { turnTokenUsage: usage },
      { turnTokenUsage: { ...usage, otherUsage: { inputTokens: 20, outputTokens: 5 } } },
    ];
    const live = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry, {}),
          Layer.mock(ThreadLaunchService, {}),
          Layer.mock(ThreadManagementService, {
            waitForThread: () =>
              Effect.succeed({
                threadId: "thread",
                run: { id: "run", activeAttemptId: "attempt", status: "failed" },
                timedOut: false,
              } as never),
            getProjectThreadRecords: () => Effect.succeed({ providerTurns: turns } as never),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const transport = yield* ProviderMeteredDispatcher.AgentTurnTransportPort;
      const read = transport.readAcceptedTurn!("project", "thread", "run");
      const measured = (yield* read)?.usage;
      turns = [snapshot];
      assert.isUndefined((yield* read)?.usage);
      assert.deepStrictEqual(measured, {
        inputTokens: 220,
        outputTokens: 55,
        cachedInputTokens: 80,
      });
      turns = [{ turnTokenUsage: usage }, snapshot];
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 100,
        outputTokens: 25,
        cachedInputTokens: 40,
        unmeasuredTurns: 1,
      });
      turns = [
        { turnTokenUsage: usage },
        {
          turnTokenUsage: { usageStatus: "partial", inputTokens: 100_000, cachedInputTokens: 500 },
        },
      ];
      const partial = (yield* read)?.usage;
      assert.strictEqual(partial?.inputTokens, 100_100);
      assert.strictEqual(partial?.cachedInputTokens, 540);
      assert.strictEqual(partial?.outputTokens, 25);
      // Interrupted Claude turns can omit the uncached input count.
      turns = [
        {
          turnTokenUsage: normalizeClaudeTurnTokenUsage(
            {
              subtype: "error_during_execution",
              usage: {
                cache_read_input_tokens: 700,
                cache_creation_input_tokens: 40,
                output_tokens: 50_000,
              },
            },
            false,
            "interrupted",
          ),
        },
      ];
      const known = { inputTokens: 740, cachedInputTokens: 700, outputTokens: 50_000 };
      assert.deepStrictEqual((yield* read)?.usage, { ...known, partialTurns: [known] });
      // Subagents the provider ran but did not report are one estimated turn each, on top of
      // the main agent's measured work.
      turns = [{ turnTokenUsage: { ...usage, hasSubagents: true } }];
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 100,
        outputTokens: 25,
        cachedInputTokens: 40,
        unmeasuredTurns: 1,
        unreportedSubagentTurns: 1,
      });
      turns = [
        {
          turnTokenUsage: {
            ...usage,
            hasSubagents: true,
            otherUsage: { inputTokens: 20, outputTokens: 5 },
          },
        },
      ];
      assert.deepStrictEqual((yield* read)?.usage, {
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 40,
      });
    }).pipe(Effect.provide(live));
  });

  it("checks system and per-user managed Claude preferences on macOS", () => {
    assert.includeMembers(managedReviewPaths("darwin", "account"), [
      "/Library/Managed Preferences/com.anthropic.claudecode.plist",
      "/Library/Managed Preferences/account/com.anthropic.claudecode.plist",
    ]);
  });

  it.effect("meters one isolated Claude review and never repeats an uncertain launch", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-test-"));
      const binary = NodePath.join(dir, "claude");
      const log = NodePath.join(dir, "calls");
      NodeFS.writeFileSync(
        binary,
        `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = fs.readFileSync(__dirname + "/mode", "utf8");
if (args[0] === "--version") {
 console.log(mode === "old" ? "2.1.1" : "2.1.350 (Claude Code)");
 process.exit(0);
}
if(args.join(" ")==="auth status --json"){
 console.log(JSON.stringify({loggedIn:mode!=="signed-out",email:"decoy-contact"}));
 process.exit(0);
}
const prompt = fs.readFileSync(0,"utf8");
if(prompt.trim()==="/context"){
 if(mode==="hooks") console.log(JSON.stringify({type:"system",subtype:"hook_started"}));
 if(mode==="swap")fs.appendFileSync(__filename,"\\n");
 if(mode!=="absent")console.log(JSON.stringify({type:"system",subtype:"init",claude_code_version:"2.1.350",model:"claude-sonnet-4-6",permissionMode:"dontAsk",slash_commands:[],tools:mode==="tools"?["Read"]:[],skills:[],plugins:mode==="plugin"?[{}]:[],mcp_servers:[]}));
 console.log(JSON.stringify({type:"result",num_turns:0,total_cost_usd:0,is_error:false,subtype:"success"}));
 process.exit(0);
}
fs.appendFileSync(__dirname+"/calls",JSON.stringify({args,env:process.env,prompt,cwd:process.cwd(),files:fs.readdirSync(".")})+"\\n");
if(mode==="crash")process.exit(1);
if(mode.startsWith("zero")){
 const status=mode.slice(5);
 const api_error_status=status==="null"?null:Number(status)||429;
 console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,num_turns:1,api_error_status,total_cost_usd:0,result:"private error",usage:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens_details:{thinking_tokens:status==="missing"?undefined:0},server_tool_use:{web_search_requests:0,web_fetch_requests:0},cache_creation:{ephemeral_1h_input_tokens:0,ephemeral_5m_input_tokens:status==="partial"?5:0}},modelUsage:{}}));
 process.exit(status==="exit0"?0:1);
}
if(mode==="overflow"){console.log("a".repeat(140000));process.exit(0);}
const model = mode==="wrong"?"other":"claude-sonnet-4-6";
console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,num_turns:1,result:"An opinion",total_cost_usd:0.013,
 usage:mode==="missing"?undefined:{input_tokens:5,output_tokens:9,cache_read_input_tokens:2,cache_creation_input_tokens:3},
 modelUsage:{[model]:{inputTokens:5,outputTokens:mode==="bad"?11:9,cacheReadInputTokens:2,cacheCreationInputTokens:3,costUSD:0.013}}}));
`,
        { mode: 0o700 },
      );
      const state: MockBudgetState = { allowed: true, maxTurns: 20, recorded: [] };
      const sqlite = NodeSqliteClient.layer({ filename: NodePath.join(dir, "ledger.db") });
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: true }).pipe(
        Layer.provide(sqlite),
      );
      let grant = true;
      let policy = true;
      const createTransport = (user?: string) =>
        makeClaudeReviewTransport({
          binary,
          instanceId: "claude",
          environment: {
            HOME: dir,
            USER: user,
            HTTPS_PROXY: "https://proxy.invalid",
            SERVER_SECRET: "decoy",
            ANTHROPIC_API_KEY: "decoy",
            NODE_OPTIONS: "--invalid",
            GITHUB_TOKEN: "decoy",
          },
          verifyGrant: () => Effect.succeed(grant),
          verifyPolicy: () => Effect.succeed(policy),
        });
      let transport = createTransport();
      const serviceTransport = createTransport("service-account");
      let crash: "before" | "after" | null = null;
      const withCrash: ProviderMeteredDispatcher.AgentTurnTransportPort["Service"] = {
        ...transport,
        preflight: (request) => transport.preflight!(request),
        dispatchTurn: (request) => {
          assert.notStrictEqual(request.attemptId, "late-off");
          if (!crash) return transport.dispatchTurn(request);
          const point = crash;
          return Effect.gen(function* () {
            yield* request.verifyLaunch!;
            if (point === "after") yield* request.onAccepted!("thread", "turn");
            return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
              reason: "provider_error",
              message: "lost process",
            });
          });
        },
      };
      const dispatcherLayer = ProviderMeteredDispatcher.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.effect(
              ExecutionLedgerStore.ExecutionLedgerStore,
              Effect.map(ExecutionLedgerStore.ExecutionLedgerStore, (store) => ({
                ...store,
                verifyDispatchStart: (reservation, budget, lease) =>
                  Effect.gen(function* () {
                    const db = yield* SqlClient.SqlClient;
                    const [row] = yield* db<{
                      attempt_id: string;
                    }>`SELECT attempt_id FROM factory_dispatch_outbox WHERE dispatch_id=${reservation.dispatchId} AND status='reserved'`;
                    const verify = store.verifyDispatchStart(reservation, budget, lease);
                    if (row?.attempt_id !== "late-off") return yield* verify;
                    return yield* verify.pipe(
                      Effect.provideService(
                        ConfigProvider.ConfigProvider,
                        ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" }),
                      ),
                    );
                  }).pipe(Effect.provide(sqlite), Effect.catchTags({ SqlError: Effect.die })),
              })),
            ).pipe(Layer.provide(ledger)),
            makeMockBudgetLayer(state),
            Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
              opinion: withCrash,
              dispatchTurn: () => Effect.die("Review reached the ordinary transport"),
              findReservation: () => Effect.die("Unexpected provider lookup"),
              readAcceptedTurn: () => Effect.die("Opinion has no session"),
            }),
          ),
        ),
      );
      const run = (id: string) =>
        Effect.gen(function* () {
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          return yield* dispatcher.dispatchStep({
            projectId: ProjectId.make("proj"),
            requestId: FactoryRequestId.make("req"),
            correlationId: "corr",
            nodeId: "factory-second-review",
            stepId: "factory-second-review",
            attemptId: id,
            providerFamily: "claude",
            model: "claude-sonnet-4-6",
            effort: "high",
            role: "reviewer",
            prompt: id === "oversized" ? "a".repeat(REVIEW_INPUT_BYTES + 1) : "private diff",
          });
        }).pipe(Effect.provide(Layer.fresh(dispatcherLayer)));
      const mode = (value: string) => NodeFS.writeFileSync(NodePath.join(dir, "mode"), value);
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        for (const reason of [
          "signed-out",
          "old",
          "plugin",
          "hooks",
          "absent",
          "swap",
          "tools",
          "budget",
          "grant",
          "policy",
          "oversized",
          "managed",
        ]) {
          mode(reason);
          grant = reason !== "grant";
          policy = reason !== "policy";
          if (reason === "managed") {
            NodeFS.mkdirSync(NodePath.join(dir, ".claude"));
            NodeFS.writeFileSync(NodePath.join(dir, ".claude", "remote-settings.json"), "{}");
          }
          state.allowed = reason !== "budget";
          const refused = yield* Effect.flip(run(reason));
          assert.strictEqual(
            "reviewRefused" in refused && refused.reviewRefused === true,
            ["grant", "policy", "managed", "signed-out", "old"].includes(reason),
            reason,
          );
          if (reason === "signed-out") {
            assert.include(refused.message, "Sign in to Claude on this server");
            assert.notInclude(refused.message, "decoy-contact");
            const db = yield* SqlClient.SqlClient;
            assert.isEmpty(yield* db`SELECT 1 FROM factory_dispatch_outbox`);
          }
          assert.isFalse(NodeFS.existsSync(log));
        }
        NodeFS.unlinkSync(NodePath.join(dir, ".claude", "remote-settings.json"));
        grant = true;
        mode("ok");
        const disabled = yield* Effect.flip(run("late-off"));
        assert.strictEqual(disabled.reason, "builds_disabled");
        assert.isFalse(NodeFS.existsSync(log));
        const lateDb = yield* SqlClient.SqlClient;
        assert.isEmpty(
          yield* lateDb`SELECT 1 FROM factory_dispatch_outbox WHERE attempt_id='late-off'`,
        );

        crash = "after";
        yield* Effect.flip(run("marker"));
        crash = null;
        assert.strictEqual((yield* Effect.flip(run("marker"))).reason, "outcome_unknown");
        crash = "before";
        yield* Effect.flip(run("ok"));
        crash = null;
        yield* TestClock.adjust("1 second");
        const first = yield* run("ok");
        assert.strictEqual(first.costUsd, 0.013);
        assert.strictEqual(first.text, "An opinion");
        assert.strictEqual((yield* run("ok")).dispatchId, first.dispatchId);
        const call = JSON.parse(NodeFS.readFileSync(log, "utf8"));
        assert.deepStrictEqual(call.files, []);
        assert.isFalse(NodeFS.existsSync(call.cwd));
        assert.strictEqual(call.prompt, "private diff");
        assert.strictEqual(call.env.USER, NodeOS.userInfo().username);
        assert.isUndefined(call.env.PATH);
        assert.strictEqual(call.env.HTTPS_PROXY, "https://proxy.invalid");
        assert.notInclude(JSON.stringify(call.env), "decoy");
        assert.notInclude(call.args, "private diff");
        for (const flag of [
          "--safe-mode",
          "--restricted",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
        ])
          assert.include(call.args, flag);
        for (const [flag, value] of [
          ["--tools", ""],
          ["--setting-sources", ""],
          ["--max-turns", "1"],
          ["--effort", "high"],
        ] as const)
          assert.strictEqual(call.args[call.args.indexOf(flag) + 1], value);
        transport = serviceTransport;
        const db = yield* SqlClient.SqlClient;
        for (const [reason, expected] of [
          ["zero-429", "Claude's usage limit was reached"],
          ["zero-401", "Claude refused the sign-in"],
          ["zero-529", "Claude was too busy"],
        ] as const) {
          mode(reason);
          const failure = yield* Effect.flip(run(reason));
          assert.strictEqual(failure.reason, "provider_failed");
          assert.include(failure.message, expected);
          assert.notInclude(failure.message, "private error");
          assert.strictEqual((yield* Effect.flip(run(reason))).reason, "provider_failed");
          assert.lengthOf(
            yield* db`SELECT 1 FROM factory_dispatch_outbox WHERE attempt_id=${reason} AND status='failed' AND cost_usd=0 AND settled_at_ms IS NOT NULL`,
            1,
          );
        }
        assert.strictEqual(call.env.CLAUDE_CODE_MAX_RETRIES, "0");
        for (const reason of [
          "crash",
          "wrong",
          "missing",
          "bad",
          "overflow",
          "zero-partial",
          "zero-missing",
          "zero-500",
          "zero-null",
          "zero-exit0",
        ]) {
          mode(reason);
          assert.strictEqual((yield* Effect.flip(run(reason))).reason, "outcome_unknown");
          mode("ok");
          assert.strictEqual((yield* Effect.flip(run(reason))).reason, "outcome_unknown");
        }
        assert.lengthOf(NodeFS.readFileSync(log, "utf8").trim().split("\n"), 14);
        const second = JSON.parse(NodeFS.readFileSync(log, "utf8").trim().split("\n")[1]!);
        assert.strictEqual(second.env.USER, "service-account");
        assert.notInclude(JSON.stringify(second.env), "decoy");
        assert.lengthOf(state.recorded, 1);
        const sql = yield* SqlClient.SqlClient;
        assert.lengthOf(
          yield* sql`SELECT 1 FROM factory_dispatch_outbox WHERE status='dispatched' AND settled_at_ms IS NULL`,
          11,
        );
      }).pipe(
        Effect.provide(sqlite),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
        ),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    }),
  );
  it.effect(
    "supports all 4 providers (claude, codex, grok, gemini) with provider & tariff pricing",
    () =>
      Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const budgetState: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
        const providers = [
          { family: "claude" as const, model: "claude-sonnet-4-6", reported: 0.042 },
          { family: "codex" as const, model: "gpt-5.3-codex", reported: null },
          { family: "grok" as const, model: "grok-4", reported: null },
          { family: "gemini" as const, model: "gemini-2.5-pro", reported: 0.015 },
        ];

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const budgetLayer = makeMockBudgetLayer(budgetState);
        const transportLayer = Layer.succeed(
          ProviderMeteredDispatcher.AgentTurnTransportPort,
          ProviderMeteredDispatcher.AgentTurnTransportPort.of({
            dispatchTurn: (req) => {
              const match = providers.find((p) => p.family === req.providerFamily)!;
              return Effect.succeed({
                threadId: `thr-${req.providerFamily}`,
                turnId: `turn-${req.providerFamily}`,
                text: '```json\n{"summary":"ok","ok":true}\n```',
                status: "completed",
                usage: {
                  inputTokens: 1_000,
                  outputTokens: 500,
                  providerReportedCostUsd: match.reported,
                },
              });
            },
          }),
        );
        const dispLayer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(Layer.mergeAll(ledger, budgetLayer, transportLayer)),
        );

        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          for (const p of providers) {
            const res = yield* dispatcher.dispatchStep({
              correlationId: "corr-1",
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              nodeId: `node-${p.family}`,
              stepId: `step-${p.family}`,
              attemptId: `att-${p.family}`,
              providerFamily: p.family,
              model: p.model,
              prompt: "implement feature",
              outputSchema: OutputSchema,
            });
            assert.strictEqual(res.providerFamily, p.family);
            assert.strictEqual(res.structuredOutput.ok, true);
            assert.strictEqual(
              res.pricingSource,
              p.reported !== null ? "provider_reported" : "tariff_estimate",
            );
            assert.isAbove(res.costUsd, 0);
          }
          assert.strictEqual(budgetState.recorded.length, 4);
        }).pipe(
          Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, transportLayer, dispLayer)),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("settles positive fractional microdollars before debiting the budget", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(sqlite),
      );
      const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
      const budgetLayer = BudgetTracker.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, outcomes)));
      const tokens = { inputTokens: 1, outputTokens: 0 };
      const cases = [
        { usage: { ...tokens, providerReportedCostUsd: 0.0000001 }, expected: 0.000001 },
        { usage: null, expected: 0.000001 },
        { usage: tokens, expected: 0.000001 },
        { usage: { ...tokens, unmeasuredTurns: 10 }, expected: 0.000002 },
        { usage: { ...tokens, providerReportedCostUsd: 0 }, expected: 0 },
        { usage: { ...tokens, providerReportedCostUsd: 0.000123 }, expected: 0.000123 },
        {
          usage: {
            inputTokens: 100_010,
            outputTokens: 0,
            cachedInputTokens: 10,
            partialTurns: [
              { inputTokens: 100_000, outputTokens: 0, cachedInputTokens: 0 },
              ...Array.from({ length: 10 }, () => ({ ...tokens, cachedInputTokens: 1 })),
            ],
          },
          expected: 0.030002,
        },
      ];
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (req) =>
          Effect.succeed({
            threadId: "thread",
            turnId: req.stepId,
            status: "completed" as const,
            text: "ok",
            usage: cases[Number(req.stepId)]!.usage,
          }),
      });
      const dispatcherLayer = ProviderMeteredDispatcher.layer.pipe(
        Layer.provide(Layer.mergeAll(ledger, budgetLayer, transport)),
      );
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const budget = yield* BudgetEnforcementPort;
        const projectId = ProjectId.make("project");
        const requestId = FactoryRequestId.make("request");
        yield* budget.setBudgetCap({
          projectId,
          scopeId: projectId,
          scopeKind: "project",
          cap: { maxCostUsd: 1 },
        });
        for (const [index, test] of cases.entries()) {
          const receipt = yield* dispatcher.dispatchStep({
            correlationId: "corr",
            projectId,
            requestId,
            nodeId: "n",
            stepId: String(index),
            attemptId: "a",
            providerFamily: "gemini",
            model: "test-model2",
            prompt: "build",
            extraTariffs: [
              {
                providerFamily: "gemini",
                modelPrefix: "test-model",
                inputUsdPer1M: 0.3,
                cachedInputUsdPer1M: 0.1,
                outputUsdPer1M: 2,
                fallbackTurnEstimateUsd: 0.0000002,
              },
            ],
          });
          assert.strictEqual(receipt.costUsd, test.expected);
        }
        const usage = yield* budget.getBudgetUsage({ projectId, requestId });
        assert.strictEqual(usage.projectBudget?.spentCostUsd, 0.03013);
        assert.strictEqual(usage.projectBudget?.spentTurns, cases.length);
      }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, dispatcherLayer)));
    }),
  );

  it.effect("charges an estimate for subagents a provider ran but did not report", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const shared = Layer.mergeAll(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (req) =>
          Effect.gen(function* () {
            yield* req.onAccepted!("thread", req.stepId);
            return {
              threadId: "thread",
              turnId: req.stepId,
              text: "done",
              status: "completed" as const,
              usage: req.stepId.endsWith("subagents")
                ? {
                    inputTokens: 0,
                    outputTokens: 0,
                    unmeasuredTurns: 1,
                    unreportedSubagentTurns: 1,
                  }
                : { inputTokens: 0, outputTokens: 0 },
            };
          }),
      });
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const sql = yield* SqlClient.SqlClient;
        const step = (stepId: string) =>
          dispatcher.dispatchStep({
            correlationId: "corr",
            projectId: ProjectId.make("project"),
            requestId: FactoryRequestId.make("request"),
            nodeId: stepId,
            stepId,
            attemptId: `run:${stepId}`,
            providerFamily: "codex",
            model: "gpt-5.3",
            prompt: "build",
          });
        const plain = yield* step("plain");
        const withSubagents = yield* step("with-subagents");
        const fallback = ProviderMeteredDispatcher.lookupModelTariff(
          "codex",
          "gpt-5.3",
        )!.fallbackTurnEstimateUsd;
        assert.strictEqual(plain.costUsd, 0);
        assert.strictEqual(withSubagents.costUsd, fallback);
        const [row] = yield* sql<{ usage_json: string }>`
          SELECT usage_json FROM factory_dispatch_outbox WHERE step_id='with-subagents'`;
        assert.include(JSON.parse(row!.usage_json), {
          unreportedSubagentTurns: 1,
          unmeasuredTurns: 1,
        });
      }).pipe(
        Effect.provide(
          ProviderMeteredDispatcher.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(shared, transport)),
          ),
        ),
      );
    }),
  );

  it.effect("launches one turn when a sent task's parallel steps race for its last turn", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const shared = Layer.mergeAll(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      let launches = 0;
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (req) =>
          Effect.gen(function* () {
            launches++;
            yield* req.onAccepted!("thread", req.stepId);
            return {
              threadId: "thread",
              turnId: req.stepId,
              text: "done",
              status: "completed" as const,
              usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.1 },
            };
          }),
      });
      const projectId = ProjectId.make("project");
      const runId = "child-run";
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO factory_workflow_budgets (run_id, task_id, project_id, max_turns, updated_at_ms)
          VALUES (${runId}, 'task', ${projectId}, 1, 0)`;
        const branch = (nodeId: string) =>
          dispatcher
            .dispatchStep({
              correlationId: "corr",
              projectId,
              requestId: FactoryRequestId.make(runId),
              nodeId,
              stepId: nodeId,
              attemptId: `${runId}:${nodeId}`,
              providerFamily: "claude",
              model: "claude-opus-5-5",
              prompt: "build",
            })
            .pipe(Effect.result);
        // Both branches of a fan-out pass the step hook before either reserves.
        const results = yield* Effect.all([branch("a"), branch("b")], { concurrency: 2 });
        assert.strictEqual(launches, 1);
        const refused = results.flatMap((r) => (Result.isFailure(r) ? [r.failure] : []));
        assert.lengthOf(refused, 1);
        assert.strictEqual(refused[0]!.reason, "task_limit_reached");
        assert.strictEqual(
          ProviderMeteredDispatcher.stepRefusalOutcome(refused[0]!.reason),
          "fail",
        );
        assert.strictEqual(
          refused[0]!.message,
          "This task has used every turn its workflow allows, so Factory did not start another turn.",
        );
        assert.deepStrictEqual(yield* sql`SELECT turns_used FROM factory_workflow_budgets`, [
          { turns_used: 1 },
        ]);
      }).pipe(
        Effect.provide(
          ProviderMeteredDispatcher.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(shared, transport)),
          ),
        ),
      );
    }),
  );

  it.effect.each(["live", "owner settle"] as const)(
    "counts a sent task's turn once and refuses its next turn at the limit (%s)",
    (path) =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const shared = Layer.mergeAll(
          ExecutionLedgerStore.layerWith({ checkBuilds: false }),
          BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
        ).pipe(Layer.provideMerge(sqlite));
        let launches = 0;
        const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          dispatchTurn: (req) =>
            Effect.gen(function* () {
              launches++;
              yield* req.onAccepted!("thread", req.stepId);
              if (path === "owner settle")
                return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "provider_error",
                  message: "Thread archived mid-turn.",
                });
              return {
                threadId: "thread",
                turnId: req.stepId,
                text: "done",
                status: "completed" as const,
                usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.5 },
              };
            }),
          readAcceptedTurn: () =>
            Effect.fail(
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "provider_error",
                message: "Thread not found.",
              }),
            ),
        });
        // A sent task's request is its own run.
        const projectId = ProjectId.make("project");
        const runId = "child-run";
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          yield* runOrgPolicyMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO factory_workflow_budgets (run_id, task_id, project_id, max_turns, updated_at_ms)
            VALUES (${runId}, 'task', ${projectId}, 1, 0)`;
          yield* sql`INSERT INTO factory_execution_correlations
            (correlation_id, project_id, request_id, interpreted_run_id, created_at_ms, updated_at_ms)
            VALUES ('corr', ${projectId}, ${runId}, ${runId}, 0, 0)`;
          const turn = dispatcher.dispatchStep({
            correlationId: "corr",
            projectId,
            requestId: FactoryRequestId.make(runId),
            nodeId: "a",
            stepId: "a",
            attemptId: `${runId}:a`,
            providerFamily: "claude",
            model: "claude-opus-5-5",
            prompt: "build",
          });
          if (path === "live") yield* turn;
          else {
            const stuck = yield* Effect.flip(turn);
            yield* dispatcher.settleUnresolvedDispatch({
              dispatchId: stuck.dispatchId!,
              actorId: "owner",
              reason: "Thread was archived.",
            });
          }
          yield* dispatcher.reconcileDispatches();
          const used = () =>
            sql<{ turns_used: number }>`SELECT turns_used FROM factory_workflow_budgets`;
          assert.deepStrictEqual(yield* used(), [{ turns_used: 1 }]);

          const hook = dispatcher.makeInterpreterStepHook({
            defaultProviderFamily: "claude",
            defaultModel: "claude-opus-5-5",
            resolveWorkspacePath: () => Effect.succeed(null),
          });
          const stepOf = (nodeId: string) =>
            Effect.flip(
              hook({
                runId: runId as never,
                definition: { workflowId: "wf" as never, projectId } as never,
                node: {
                  nodeId: nodeId as never,
                  kind: "step",
                  label: nodeId,
                  extensions: {},
                } as never,
                pinnedTemplateVersion: null,
                input: {},
                outputs: {},
              }),
            );
          const next = yield* stepOf("b");
          assert.instanceOf(next, StepFailed);
          assert.strictEqual(
            next.message,
            "This task has used every turn its workflow allows, so Factory did not start another turn.",
          );
          // Step a already has its turn: a replay recovers that receipt and is not refused.
          assert.notInstanceOf(yield* stepOf("a"), StepFailed);
          assert.strictEqual(launches, 1);
          assert.deepStrictEqual(yield* used(), [{ turns_used: 1 }]);
        }).pipe(
          Effect.provide(
            ProviderMeteredDispatcher.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(shared, transport)),
            ),
          ),
        );
      }),
  );

  it.effect("uses the model the project owner chose on the Board before the server's", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const shared = Layer.mergeAll(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: () => Effect.die("No turn should start without a workspace."),
        readAcceptedTurn: () => Effect.die("No turn was accepted."),
      });
      const projectId = ProjectId.make("project");
      const runId = "run";
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runFactoryPluginMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO factory_execution_correlations
          (correlation_id, project_id, request_id, interpreted_run_id, created_at_ms, updated_at_ms)
          VALUES ('corr', ${projectId}, ${runId}, ${runId}, 0, 0)`;
        // The server names a provider but no model.
        const hook = dispatcher.makeInterpreterStepHook({
          defaultProviderFamily: "claude",
          defaultModel: "",
          resolveWorkspacePath: () => Effect.succeed(null),
        });
        const refusal = (extensions: Record<string, unknown> = {}) =>
          Effect.flip(
            hook({
              runId: runId as never,
              definition: { workflowId: "wf" as never, projectId } as never,
              node: { nodeId: "a" as never, kind: "step", label: "a", extensions } as never,
              pinnedTemplateVersion: null,
              input: {},
              outputs: {},
            }),
          ).pipe(Effect.map((error) => error.message));
        assert.include(yield* refusal(), "No default model is chosen");

        yield* sql`INSERT INTO factory_plugins VALUES ('factory.builder.model','1','harness','[]','[]','{}',1)`;
        yield* sql`INSERT INTO factory_plugin_project_bindings
          (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
          VALUES (${projectId},'factory.builder.model',1,
            ${JSON.stringify({ providerFamily: "codex", model: "gpt-5-codex" })},'{}',1,0)`;
        // The chosen model gets the step as far as its workspace.
        assert.include(yield* refusal(), "workspace_not_leased");
        assert.include(
          yield* refusal({ providerFamily: "claude" }),
          'Step "a" must specify a model for claude.',
        );

        yield* sql`UPDATE factory_plugin_project_bindings SET requires_review = 1`;
        assert.include(yield* refusal(), "No default model is chosen");
      }).pipe(
        Effect.provide(
          ProviderMeteredDispatcher.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(shared, transport)),
          ),
        ),
      );
    }),
  );

  it.effect("lets a project owner settle a turn no receipt can settle, once", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const shared = Layer.mergeAll(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      let launches = 0;
      let readback: "running" | "done" | "gone" = "gone";
      let lookup: "found" | "none" | "gone" = "gone";
      let acceptRetry = false;
      const gate = yield* Deferred.make<void>();
      const lost = (message: string) =>
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "provider_error",
          message,
        });
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (req) =>
          Effect.gen(function* () {
            launches++;
            if (req.stepId.startsWith("reserved") && !acceptRetry)
              return yield* lost("Connection reset.");
            yield* req.onAccepted!("thread", req.stepId);
            if (req.stepId === "active") yield* Deferred.await(gate);
            return yield* lost("Thread archived mid-turn.");
          }),
        readAcceptedTurn: (_projectId, threadId, turnId) =>
          readback === "gone"
            ? Effect.fail(lost("Thread not found."))
            : Effect.succeed(
                readback === "running"
                  ? null
                  : {
                      threadId,
                      turnId,
                      status: "completed" as const,
                      text: "late",
                      usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 3 },
                    },
              ),
        findReservation: () =>
          lookup === "gone"
            ? Effect.fail(lost("Thread not found."))
            : Effect.succeed(lookup === "found" ? { threadId: "thread", turnId: "late" } : null),
      });
      const projectId = ProjectId.make("project");
      const requestId = FactoryRequestId.make("request");
      const step = (stepId: string) => ({
        correlationId: "corr",
        projectId,
        requestId,
        nodeId: stepId,
        stepId,
        attemptId: `run:${stepId}`,
        providerFamily: "claude" as const,
        model: "claude-opus-5-5",
        prompt: "build",
      });
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const budget = yield* BudgetEnforcementPort;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const sql = yield* SqlClient.SqlClient;
        const spent = () =>
          budget
            .getBudgetUsage({ projectId, requestId })
            .pipe(
              Effect.map(({ projectBudget }) => [
                projectBudget?.spentTurns,
                projectBudget?.spentCostUsd,
              ]),
            );
        yield* budget.setBudgetCap({
          projectId,
          scopeId: projectId,
          scopeKind: "project",
          cap: { maxCostUsd: 5 },
        });
        const stuck = yield* Effect.flip(dispatcher.dispatchStep(step("build")));
        assert.strictEqual(stuck.reason, "outcome_unknown");
        const dispatchId = stuck.dispatchId!;
        const settle = (id = dispatchId) =>
          dispatcher.settleUnresolvedDispatch({
            dispatchId: id,
            actorId: "owner",
            reason: "Thread was archived.",
          });
        const refusal = (id = dispatchId) =>
          Effect.flip(settle(id)).pipe(
            Effect.map((err) => (err._tag === "DispatchSettleRefused" ? err.refusal : err.reason)),
          );

        // The provider still answers for the turn, so the owner may not override it.
        const detail = () =>
          Effect.flip(settle(dispatchId)).pipe(
            Effect.map((err) => (err._tag === "DispatchSettleRefused" ? err.detail : undefined)),
          );
        readback = "running";
        assert.strictEqual(yield* refusal(), "readback_available");
        assert.strictEqual(yield* detail(), "still_running");
        readback = "done";
        assert.strictEqual(yield* refusal(), "readback_available");
        assert.isUndefined(yield* detail());
        assert.strictEqual(yield* refusal("disp:missing"), "not_unresolved");

        readback = "gone";
        // The run trace shows this estimate: exactly what the settle below charges.
        const estimate = dispatcher.estimateUnresolvedDispatch(
          Option.getOrThrow(yield* ledger.getDispatchById(dispatchId)),
        );
        const settled = yield* settle();
        assert.strictEqual(settled.costUsd, estimate);
        assert.deepInclude(settled, {
          dispatchId,
          actorId: "owner",
          reason: "Thread was archived.",
          outcome: "settled_estimate",
          costUsd: 0.27,
        });
        assert.deepStrictEqual(yield* spent(), [1, 0.27]);
        const row = Option.getOrThrow(yield* ledger.getDispatchById(dispatchId));
        assert.deepInclude(row, {
          status: "failed",
          pricingSource: "tariff_estimate",
          costUsd: 0.27,
          debitPending: false,
        });
        assert.include(row.errorMessage, "Settled by project owner owner at the tariff estimate");
        assert.deepStrictEqual(yield* settle(), settled);

        // A late answer neither charges again nor resurrects the step.
        readback = "done";
        yield* dispatcher.reconcileDispatches();
        const retried = yield* Effect.flip(dispatcher.dispatchStep(step("build")));
        assert.strictEqual(retried.reason, "provider_failed");
        assert.strictEqual(
          retried.message,
          'A project owner accepted the estimated cost of $0.27 for this turn because its result could not be confirmed ("Thread was archived."). Starting again can cost a second time.',
        );
        assert.strictEqual(launches, 1);
        assert.deepStrictEqual(yield* spent(), [1, 0.27]);

        // A turn this server is still running is refused.
        const active = yield* Effect.forkChild(
          Effect.result(dispatcher.dispatchStep(step("active"))),
        );
        yield* Effect.yieldNow;
        const [activeRow] = yield* sql<{ dispatch_id: string }>`
          SELECT dispatch_id FROM factory_dispatch_outbox WHERE step_id='active'`;
        assert.strictEqual(yield* refusal(activeRow!.dispatch_id), "active");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(active);

        // Under a project cap, the stuck turn blocks every later dispatch until it is settled.
        const blocked = yield* Effect.flip(dispatcher.dispatchStep(step("reserved-unsent")));
        assert.strictEqual(blocked.reason, "budget_cap_reached");
        assert.include(blocked.message, `Budget reserved by ${activeRow!.dispatch_id}.`);
        readback = "gone";
        yield* settle(activeRow!.dispatch_id);
        assert.deepStrictEqual(yield* spent(), [2, 0.54]);

        // A reservation the provider has no message for is released for free.
        lookup = "none";
        const unsent = (yield* Effect.flip(dispatcher.dispatchStep(step("reserved-unsent"))))
          .dispatchId!;
        assert.deepInclude(yield* settle(unsent), { outcome: "released", costUsd: 0 });
        assert.isTrue(Option.isNone(yield* ledger.getDispatchById(unsent)));

        // A reservation nobody can read back is charged once, and a late turn stays metered.
        lookup = "found";
        const lostId = (yield* Effect.flip(dispatcher.dispatchStep(step("reserved-lost"))))
          .dispatchId!;
        assert.strictEqual(yield* refusal(lostId), "readback_available");
        lookup = "gone";
        assert.deepInclude(yield* settle(lostId), { outcome: "settled_estimate", costUsd: 0.27 });
        const message = `factory:${dispatchHash({ dispatchId: lostId, correlationId: "corr", stepId: "reserved-lost" })}`;
        assert.strictEqual(
          (yield* reservedDispatch(sql, projectId, message, "thread"))?.dispatchId,
          lostId,
        );
        assert.deepStrictEqual(yield* spent(), [3, 0.81]);
        assert.strictEqual(launches, 4);

        // A release covers the one reservation it removed. The same step started again under the
        // same id is a new turn: accepted, then unreadable, it is settled and charged on its own.
        acceptRetry = true;
        const again = yield* Effect.flip(dispatcher.dispatchStep(step("reserved-unsent")));
        assert.strictEqual(again.dispatchId, unsent);
        assert.strictEqual(again.reason, "outcome_unknown");
        readback = "gone";
        const recharged = yield* settle(unsent);
        assert.deepInclude(recharged, { outcome: "settled_estimate", costUsd: 0.27 });
        assert.deepInclude(Option.getOrThrow(yield* ledger.getDispatchById(unsent)), {
          status: "failed",
          costUsd: 0.27,
        });
        assert.deepStrictEqual(yield* settle(unsent), recharged);
        assert.deepStrictEqual(yield* spent(), [4, 1.08]);
        assert.strictEqual(launches, 5);

        // A slow settle of an earlier reservation neither removes nor charges a newer one.
        acceptRetry = false;
        const slow = (yield* Effect.flip(dispatcher.dispatchStep(step("reserved-slow"))))
          .dispatchId!;
        const earlier = Option.getOrThrow(yield* ledger.getDispatchById(slow));
        yield* sql`UPDATE factory_dispatch_outbox SET created_at_ms=created_at_ms+1
          WHERE dispatch_id=${slow}`;
        for (const outcome of ["released", "settled_estimate"] as const) {
          const stale = yield* Effect.flip(
            ledger.resolveUnresolvedDispatch({
              dispatchId: slow,
              reservation: earlier,
              actorId: "owner",
              reason: "An earlier look.",
              outcome,
              costUsd: 0.27,
              budget,
            }),
          );
          assert.strictEqual(stale.reason, "conflict");
        }
        assert.deepInclude(Option.getOrThrow(yield* ledger.getDispatchById(slow)), {
          status: "reserved",
          settledAtMs: null,
        });
        assert.deepStrictEqual(yield* spent(), [4, 1.08]);
      }).pipe(
        Effect.provide(
          ProviderMeteredDispatcher.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(shared, transport)),
          ),
        ),
      );
    }),
  );

  it.effect.each(["old process launches", "new process retries first"] as const)(
    "meters one launch when a newer process releases a live reservation (%s)",
    (order) =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const shared = Layer.mergeAll(
          ExecutionLedgerStore.layerWith({ checkBuilds: false }),
          BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
        ).pipe(Layer.provideMerge(sqlite));
        // The orchestrator replays an accepted command ID instead of starting another run.
        const runs = new Set<string>();
        let launches = 0;
        const process = (beforeSend: Effect.Effect<void>) =>
          ProviderMeteredDispatcher.layer.pipe(
            Layer.provide(
              Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
                verifiesLaunch: true,
                dispatchTurn: (req) =>
                  Effect.gen(function* () {
                    yield* req.verifyLaunch!;
                    yield* beforeSend;
                    if (!runs.has(req.dispatchId)) launches++;
                    runs.add(req.dispatchId);
                    yield* req.onAccepted!("thread", req.stepId);
                    return {
                      threadId: "thread",
                      turnId: req.stepId,
                      status: "completed" as const,
                      text: "ok",
                      usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.25 },
                    };
                  }),
                findReservation: (record) =>
                  Effect.succeed(
                    runs.has(record.dispatchId)
                      ? { threadId: "thread", turnId: record.stepId }
                      : null,
                  ),
              }),
            ),
          );
        const projectId = ProjectId.make("project");
        const requestId = FactoryRequestId.make("request");
        const step = {
          correlationId: "corr",
          projectId,
          requestId,
          nodeId: "build",
          stepId: "build",
          attemptId: "run:build",
          providerFamily: "claude" as const,
          model: "claude-opus-5-5",
          prompt: "build",
        };
        const dispatch = ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
          Effect.flatMap((dispatcher) => dispatcher.dispatchStep(step)),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          yield* runOrgPolicyMigrations();
          const budget = yield* BudgetEnforcementPort;
          const sql = yield* SqlClient.SqlClient;
          yield* budget.setBudgetCap({
            projectId,
            scopeId: projectId,
            scopeKind: "project",
            cap: { maxCostUsd: 5 },
          });
          const verified = yield* Deferred.make<void>();
          const send = yield* Deferred.make<void>();
          const old = yield* Effect.forkChild(
            dispatch.pipe(
              Effect.provide(
                process(
                  Deferred.succeed(verified, undefined).pipe(Effect.andThen(Deferred.await(send))),
                ),
              ),
              Effect.result,
            ),
          );
          yield* Deferred.await(verified);
          // Another server starts while the old one is about to send its verified turn.
          yield* TestClock.adjust("1 second");
          yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
            Effect.flatMap((dispatcher) =>
              Effect.gen(function* () {
                yield* dispatcher.reconcileDispatches();
                if (order === "new process retries first") {
                  assert.strictEqual((yield* dispatcher.dispatchStep(step)).costUsd, 0.25);
                }
              }),
            ),
            Effect.provide(process(Effect.void)),
          );
          yield* Deferred.succeed(send, undefined);
          yield* Fiber.join(old);
          yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
            Effect.flatMap((dispatcher) => dispatcher.reconcileDispatches()),
            Effect.provide(process(Effect.void)),
          );
          assert.strictEqual(launches, 1);
          const usage = yield* budget.getBudgetUsage({ projectId, requestId });
          assert.strictEqual(usage.projectBudget?.spentTurns, 1);
          assert.strictEqual(usage.projectBudget?.spentCostUsd, 0.25);
          assert.deepStrictEqual(
            yield* sql`SELECT status, turn_id, debit_pending FROM factory_dispatch_outbox`,
            [{ status: "completed", turn_id: "build", debit_pending: 0 }],
          );
        }).pipe(Effect.provide(shared));
      }),
  );

  it.effect.each(["one coordinator", "two coordinators"] as const)(
    "launches exactly one of two dispatches racing for the last budget turn (%s)",
    (coordinators) =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync("/tmp/pmd-budget-race-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        // Each coordinator gets its own connection, so only SQLite serialises them.
        const connection = () =>
          Layer.mergeAll(
            ExecutionLedgerStore.layerWith({ checkBuilds: false }),
            BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
          ).pipe(
            Layer.provideMerge(
              NodeSqliteClient.layer({ filename: NodePath.join(dir, "state.sqlite") }),
            ),
          );
        const launched: string[] = [];
        // The first launch stays open until the other dispatch has finished.
        const otherDone = yield* Deferred.make<void>();
        const coordinator = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(
            Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
              verifiesLaunch: true,
              dispatchTurn: (req) =>
                Effect.gen(function* () {
                  yield* req.verifyLaunch!;
                  launched.push(req.requestId);
                  if (launched.length === 1) yield* Deferred.await(otherDone);
                  yield* req.onAccepted!("thread-" + req.requestId, req.stepId);
                  return {
                    threadId: "thread-" + req.requestId,
                    turnId: req.stepId,
                    status: "completed" as const,
                    text: "ok",
                    usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.25 },
                  };
                }),
            }),
          ),
          Layer.provideMerge(connection()),
        );
        const projectId = ProjectId.make("project");
        const step = (request: string) => ({
          correlationId: "corr-" + request,
          projectId,
          requestId: FactoryRequestId.make(request),
          nodeId: "build",
          stepId: "build",
          attemptId: "run-" + request + ":build",
          providerFamily: "claude" as const,
          model: "claude-opus-5-5",
          prompt: "build",
        });
        const dispatch = (request: string) =>
          ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
            Effect.flatMap((dispatcher) => dispatcher.dispatchStep(step(request))),
            Effect.result,
            Effect.ensuring(Deferred.succeed(otherDone, undefined)),
          );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          yield* runOrgPolicyMigrations();
          const budget = yield* BudgetEnforcementPort;
          // One turn already spent: the cap leaves exactly one.
          yield* budget.setBudgetCap({
            projectId,
            scopeId: projectId,
            scopeKind: "project",
            cap: { maxTurns: 2, maxCostUsd: 5 },
          });
          yield* budget.recordUsage({
            projectId,
            requestId: FactoryRequestId.make("earlier"),
            turnsDelta: 1,
            costUsdDelta: 0.25,
          });
        }).pipe(Effect.provide(connection()));
        const results = yield* coordinators === "one coordinator"
          ? Effect.all([dispatch("a"), dispatch("b")], { concurrency: "unbounded" }).pipe(
              Effect.provide(coordinator),
            )
          : Effect.all(
              [
                dispatch("a").pipe(Effect.provide(coordinator)),
                dispatch("b").pipe(Effect.provide(coordinator)),
              ],
              { concurrency: "unbounded" },
            );
        assert.lengthOf(launched, 1);
        const won = results.filter(Result.isSuccess);
        const lost = results.filter(Result.isFailure);
        assert.lengthOf(won, 1);
        assert.lengthOf(lost, 1);
        assert.strictEqual(lost[0]!.failure.reason, "budget_cap_reached");
        yield* Effect.gen(function* () {
          const budget = yield* BudgetEnforcementPort;
          const sql = yield* SqlClient.SqlClient;
          const { projectBudget } = yield* budget.getBudgetUsage({
            projectId,
            requestId: FactoryRequestId.make("a"),
          });
          assert.strictEqual(projectBudget?.spentTurns, 2);
          assert.strictEqual(projectBudget?.spentCostUsd, 0.5);
          const loser = launched[0] === "a" ? "b" : "a";
          const loserUsage = yield* budget.getBudgetUsage({
            projectId,
            requestId: FactoryRequestId.make(loser),
          });
          assert.strictEqual(loserUsage.requestBudget?.spentTurns ?? 0, 0);
          assert.strictEqual(loserUsage.requestBudget?.spentCostUsd ?? 0, 0);
          assert.deepStrictEqual(
            yield* sql`SELECT request_id, status FROM factory_dispatch_outbox`,
            [{ request_id: launched[0], status: "completed" }],
          );
        }).pipe(Effect.provide(connection()));
      }).pipe(Effect.scoped),
  );

  it.effect.each(["clock steady", "clock stepped back after startup"] as const)(
    "a reconcile scan during an in-flight launch keeps that turn's budget held (%s)",
    (clock) =>
      Effect.gen(function* () {
        const launched: string[] = [];
        const verified = yield* Deferred.make<void>();
        const send = yield* Deferred.make<void>();
        const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          verifiesLaunch: true,
          dispatchTurn: (req) =>
            Effect.gen(function* () {
              yield* req.verifyLaunch!;
              if (req.requestId === "a") {
                yield* Deferred.succeed(verified, undefined);
                yield* Deferred.await(send);
              }
              launched.push(req.requestId);
              yield* req.onAccepted!("thread-" + req.requestId, req.stepId);
              return {
                threadId: "thread-" + req.requestId,
                turnId: req.stepId,
                status: "completed" as const,
                text: "ok",
                usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.25 },
              };
            }),
          // The provider has no message yet, so only the in-flight guards keep the row.
          findReservation: () => Effect.succeed(null),
        });
        const shared = Layer.mergeAll(
          ExecutionLedgerStore.layerWith({ checkBuilds: false }),
          BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
        ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
        const projectId = ProjectId.make("project");
        const step = (request: string) => ({
          correlationId: "corr-" + request,
          projectId,
          requestId: FactoryRequestId.make(request),
          nodeId: "build",
          stepId: "build",
          attemptId: "run-" + request + ":build",
          providerFamily: "claude" as const,
          model: "claude-opus-5-5",
          prompt: "build",
        });
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          yield* runOrgPolicyMigrations();
          const budget = yield* BudgetEnforcementPort;
          const sql = yield* SqlClient.SqlClient;
          yield* budget.setBudgetCap({
            projectId,
            scopeId: projectId,
            scopeKind: "project",
            cap: { maxTurns: 1, maxCostUsd: 5 },
          });
          yield* TestClock.adjust("10 seconds");
          yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
            Effect.flatMap((dispatcher) =>
              Effect.gen(function* () {
                // A wall clock stepped back makes this process's own row look older than startup.
                if (clock === "clock stepped back after startup") yield* TestClock.setTime(0);
                const first = yield* Effect.forkChild(
                  dispatcher.dispatchStep(step("a")).pipe(Effect.result),
                );
                yield* Deferred.await(verified);
                yield* dispatcher.reconcileDispatches();
                const second = yield* dispatcher.dispatchStep(step("b")).pipe(Effect.result);
                assert.isTrue(Result.isFailure(second));
                if (Result.isFailure(second)) {
                  assert.strictEqual(second.failure.reason, "budget_cap_reached");
                }
                yield* Deferred.succeed(send, undefined);
                assert.isTrue(Result.isSuccess(yield* Fiber.join(first)));
              }),
            ),
            Effect.provide(ProviderMeteredDispatcher.layer.pipe(Layer.provide(transport))),
          );
          assert.deepStrictEqual(launched, ["a"]);
          const { projectBudget } = yield* budget.getBudgetUsage({ projectId });
          assert.strictEqual(projectBudget?.spentTurns, 1);
          assert.deepStrictEqual(
            yield* sql`SELECT request_id, status FROM factory_dispatch_outbox`,
            [{ request_id: "a", status: "completed" }],
          );
        }).pipe(Effect.provide(shared));
      }),
  );

  it.effect.each(["sibling attempt", "expired lease", "same attempt"] as const)(
    "after a restart, a crashed process's lease authorises only its own live attempt (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync("/tmp/pmd-restart-lease-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        let nowMs = 1_700_000_000_000;
        let launches = 0;
        // Each process opens its own connection and lease store on the same database.
        const process = () => {
          const sqlite = NodeSqliteClient.layer({ filename: NodePath.join(dir, "state.sqlite") });
          const registry = WorkerRegistry.layerWith({
            signingSecret: "restart-lease",
            now: () => nowMs,
          }).pipe(Layer.provide(sqlite));
          const leases = LeaseStore.layerWith({ now: () => nowMs }).pipe(
            Layer.provide(Layer.mergeAll(sqlite, registry)),
          );
          const services = Layer.mergeAll(
            registry,
            leases,
            ExecutionLedgerStore.layerWith({ checkBuilds: false }),
            BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
            Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
              verifiesLaunch: true,
              dispatchTurn: (req) =>
                Effect.gen(function* () {
                  yield* req.verifyLaunch!;
                  launches++;
                  yield* req.onAccepted!("thread", req.stepId);
                  return {
                    threadId: "thread",
                    turnId: req.stepId,
                    status: "completed" as const,
                    text: "ok",
                    usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.25 },
                  };
                }),
            }),
          ).pipe(Layer.provideMerge(sqlite));
          return ProviderMeteredDispatcher.layer.pipe(Layer.provideMerge(services));
        };
        const workerId = WorkerId.make("worker:local-coordinator");
        const requestId = FactoryRequestId.make("request");
        const stepId = FactoryStepId.make("build");
        const emitterId = FactoryEmitterId.make("emitter");
        const lease = yield* Effect.gen(function* () {
          yield* runFleetMigrations();
          yield* runExecutionLedgerMigrations();
          yield* runOrgPolicyMigrations();
          yield* (yield* WorkerRegistryPort).enroll({
            workerId,
            hostName: "server.local",
            os: "macos",
            capabilities: ["headless.build"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 2,
          });
          return yield* (yield* LeasePort).acquire({
            workerId,
            projectId: ProjectId.make("project"),
            requestId,
            runId: FactoryRunId.make("run"),
            stepId,
            attemptId: FactoryAttemptId.make("attempt-1"),
            slotId: SlotId.make("slot-1"),
            poolKind: "headless",
            emitterId,
            emitterEpoch: FactoryEmitterEpoch.make(1),
            ttlMs: 60_000,
          });
          // The process dies here without releasing its lease.
        }).pipe(Effect.provide(process()));

        const attemptId = FactoryAttemptId.make(
          scenario === "sibling attempt" ? "attempt-2" : "attempt-1",
        );
        if (scenario === "expired lease") nowMs += 61_000;
        const result = yield* Effect.gen(function* () {
          const leases = yield* LeasePort;
          if (scenario === "sibling attempt") {
            const sibling = yield* leases
              .acquire({
                workerId,
                projectId: ProjectId.make("project"),
                requestId,
                runId: FactoryRunId.make("run"),
                stepId,
                attemptId,
                slotId: SlotId.make("slot-2"),
                poolKind: "headless",
                emitterId,
                emitterEpoch: FactoryEmitterEpoch.make(1),
                ttlMs: 60_000,
              })
              .pipe(Effect.flip);
            assert.strictEqual(sibling.reason, "lease_conflict");
          }
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          yield* dispatcher.reconcileDispatches();
          const outcome = yield* Effect.result(
            dispatcher.dispatchStep({
              correlationId: "corr",
              projectId: ProjectId.make("project"),
              requestId,
              nodeId: stepId,
              stepId,
              attemptId,
              providerFamily: "claude",
              model: "claude-opus-5-5",
              prompt: "build",
              // The same fence check the step hook runs before reserving and again before launch.
              verifyLease: leases
                .verifyActiveFence({
                  requestId,
                  stepId,
                  attemptId,
                  workerId,
                  emitterId,
                  fenceToken: lease.fenceToken,
                })
                .pipe(
                  Effect.flatMap((fence) =>
                    fence.valid
                      ? Effect.void
                      : Effect.fail({ message: fence.message ?? "Invalid lease fence" }),
                  ),
                ),
            }),
          );
          const open =
            yield* (yield* ExecutionLedgerStore.ExecutionLedgerStore).listRecoverableDispatches();
          return { outcome, open };
        }).pipe(Effect.provide(process()));

        if (scenario === "same attempt") {
          assert.isTrue(Result.isSuccess(result.outcome));
          assert.strictEqual(launches, 1);
        } else {
          assert.strictEqual(launches, 0);
          assert.strictEqual(
            Result.isFailure(result.outcome) && result.outcome.failure.reason,
            "workspace_not_leased",
          );
        }
        assert.isEmpty(result.open);
      }).pipe(Effect.scoped),
  );

  it.effect("releases a reservation a crashed process never launched, then launches once", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const shared = Layer.mergeAll(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      let launches = 0;
      let crash = true;
      const accepted = new Set<string>();
      const process = () =>
        ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(
            Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
              verifiesLaunch: true,
              dispatchTurn: (req) =>
                Effect.gen(function* () {
                  yield* req.verifyLaunch!;
                  // The process dies after the final launch check, before the provider command.
                  if (crash) return yield* Effect.never;
                  launches++;
                  accepted.add(req.dispatchId);
                  yield* req.onAccepted!("thread", req.stepId);
                  return {
                    threadId: "thread",
                    turnId: req.stepId,
                    status: "completed" as const,
                    text: "ok",
                    usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.25 },
                  };
                }),
              findReservation: (record) =>
                Effect.succeed(
                  accepted.has(record.dispatchId)
                    ? { threadId: "thread", turnId: record.stepId }
                    : null,
                ),
            }),
          ),
        );
      const projectId = ProjectId.make("project");
      const step = (stepId: string, requestId = "request") => ({
        correlationId: `corr-${requestId}`,
        projectId,
        requestId: FactoryRequestId.make(requestId),
        nodeId: stepId,
        stepId,
        attemptId: `run:${stepId}`,
        providerFamily: "claude" as const,
        model: "claude-opus-5-5",
        prompt: "build",
      });
      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        const budget = yield* BudgetEnforcementPort;
        const sql = yield* SqlClient.SqlClient;
        yield* budget.setBudgetCap({
          projectId,
          scopeId: projectId,
          scopeKind: "project",
          cap: { maxCostUsd: 5 },
        });
        const first = yield* Effect.forkChild(
          ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
            Effect.flatMap((dispatcher) => dispatcher.dispatchStep(step("build"))),
            Effect.provide(process()),
          ),
        );
        yield* TestClock.adjust("10 millis");
        yield* Fiber.interrupt(first);
        assert.deepStrictEqual(yield* sql`SELECT status FROM factory_dispatch_outbox`, [
          { status: "reserved" },
        ]);

        // Restart. The provider has no message for the reservation, so it never launched.
        crash = false;
        yield* TestClock.adjust("1 second");
        yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher.pipe(
          Effect.flatMap((dispatcher) =>
            Effect.gen(function* () {
              yield* dispatcher.reconcileDispatches();
              const other = yield* dispatcher.dispatchStep(step("review", "other-request"));
              assert.strictEqual(other.costUsd, 0.25);
              const retried = yield* dispatcher.dispatchStep(step("build"));
              assert.strictEqual(retried.costUsd, 0.25);
              yield* dispatcher.dispatchStep(step("build"));
            }),
          ),
          Effect.provide(process()),
        );
        assert.strictEqual(launches, 2);
        const usage = yield* budget.getBudgetUsage({
          projectId,
          requestId: FactoryRequestId.make("request"),
        });
        assert.strictEqual(usage.projectBudget?.spentTurns, 2);
        assert.strictEqual(usage.projectBudget?.spentCostUsd, 0.5);
        assert.deepStrictEqual(
          yield* sql`SELECT status, debit_pending FROM factory_dispatch_outbox ORDER BY step_id`,
          [
            { status: "completed", debit_pending: 0 },
            { status: "completed", debit_pending: 0 },
          ],
        );
      }).pipe(Effect.provide(shared));
    }),
  );

  it.effect(
    "blocks before chargeable work when budget cap is reached or model pricing is unknown",
    () =>
      Effect.gen(function* () {
        let transportCalls = 0;
        const budgetState: MockBudgetState = { allowed: true, maxTurns: 5, recorded: [] };
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const budgetLayer = makeMockBudgetLayer(budgetState);
        const transportLayer = Layer.succeed(
          ProviderMeteredDispatcher.AgentTurnTransportPort,
          ProviderMeteredDispatcher.AgentTurnTransportPort.of({
            dispatchTurn: () =>
              Effect.sync(() => {
                transportCalls += 1;
                return {
                  threadId: "t1",
                  turnId: "u1",
                  text: "never",
                  status: "completed" as const,
                };
              }),
          }),
        );
        const dispLayer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(Layer.mergeAll(ledger, budgetLayer, transportLayer)),
        );

        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;

          // 1. Unknown pricing blocked BEFORE calling transport
          const unknown = yield* Effect.result(
            dispatcher.dispatchStep({
              correlationId: "corr-1",
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              nodeId: "n1",
              stepId: "s1",
              attemptId: "a1",
              providerFamily: "grok",
              model: "grok-unpriced-experimental",
              prompt: "hi",
            }),
          );
          assert.strictEqual(transportCalls, 0);
          assert.strictEqual(
            unknown._tag === "Failure" && unknown.failure.reason,
            "pricing_unknown",
          );

          // 2. Budget cap reached blocked BEFORE calling transport
          budgetState.allowed = false;
          const capped = yield* Effect.result(
            dispatcher.dispatchStep({
              correlationId: "corr-1",
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              nodeId: "n1",
              stepId: "s1",
              attemptId: "a1",
              providerFamily: "claude",
              model: "claude-sonnet-4-6",
              prompt: "hi",
            }),
          );
          assert.strictEqual(
            capped._tag === "Failure" && capped.failure.reason,
            "budget_cap_reached",
          );
          assert.strictEqual(transportCalls, 0);
          assert.strictEqual(budgetState.recorded.length, 0);
        }).pipe(
          Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, transportLayer, dispLayer)),
        );
      }),
  );

  it.effect.each(
    ["replace", "remove"].flatMap((change) =>
      [true, false].flatMap((restart) =>
        [true, false].map((cached) => ({ change, restart, cached })),
      ),
    ),
  )(
    "keeps the reserved administrator tariff on $change (restart=$restart, cached usage=$cached)",
    ({ change, restart, cached }) => {
      const recorded: MockBudgetState["recorded"] = [];
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const budget = makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 1 });
      const receipt = {
        threadId: "thread",
        turnId: "turn",
        status: "completed" as const,
        text: "done",
        ...(cached
          ? { usage: { inputTokens: 100_000, cachedInputTokens: 40_000, outputTokens: 5_000 } }
          : {}),
      };
      let launches = 0;
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO factory_model_prices VALUES ('codex','custom',4,1,20,0,7)`;
        const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          dispatchTurn: (request) =>
            Effect.gen(function* () {
              launches++;
              yield* request.onAccepted!("thread", "turn");
              yield* (
                change === "remove"
                  ? sql`DELETE FROM factory_model_prices`
                  : sql`UPDATE factory_model_prices SET input=8,cached=2,output=40,updated_at_ms=8`
              ).pipe(Effect.orDie);
              if (restart) return yield* Effect.die("crash after acceptance");
              return receipt;
            }),
          readAcceptedTurn: () => Effect.succeed(receipt),
        });
        const run = () =>
          Effect.gen(function* () {
            const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
            yield* dispatcher.reconcileDispatches();
            return yield* dispatcher.dispatchStep({
              correlationId: "corr",
              projectId: ProjectId.make("project"),
              requestId: FactoryRequestId.make("request"),
              nodeId: "build",
              stepId: "build",
              attemptId: "attempt",
              providerFamily: "codex",
              model: "custom",
              prompt: "build",
            });
          }).pipe(
            Effect.provide(
              ProviderMeteredDispatcher.layerWithState().pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ExecutionLedgerStore.layerWith({ checkBuilds: false }),
                    budget,
                    transport,
                  ),
                ),
              ),
            ),
          );
        if (restart) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(run())));
          assert.isEmpty(recorded);
        }
        const result = yield* run();
        const expected = cached ? 0.38 : 0.27;
        assert.strictEqual(launches, 1);
        assert.strictEqual(result.costUsd, expected);
        assert.deepStrictEqual(
          recorded.map((delta) => delta.costUsdDelta),
          [expected],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT cost_usd, debit_pending, json_extract(tariff_json,'$.tariffVersion') AS version FROM factory_dispatch_outbox`,
          [{ cost_usd: expected, debit_pending: 0, version: "administrator-7" }],
        );
      }).pipe(Effect.provide(sqlite));
    },
  );

  it.effect(
    "settles an interrupted dispatch at the rate reserved before the provider accepted it",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(sqlite),
      );
      const recorded: MockBudgetState["recorded"] = [];
      const budget = makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 1 });
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (request) =>
          request.onAccepted!("thread", "turn").pipe(
            Effect.andThen(Effect.die("process interrupted")),
          ),
        readAcceptedTurn: (_project, threadId, turnId) =>
          Effect.succeed({
            threadId,
            turnId,
            status: "completed" as const,
            text: "done",
            usage: { inputTokens: 100_000, outputTokens: 0 },
          }),
      });
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const input = {
          correlationId: "corr",
          projectId: ProjectId.make("project"),
          requestId: FactoryRequestId.make("request"),
          nodeId: "build",
          stepId: "build",
          attemptId: "attempt",
          providerFamily: "codex" as const,
          model: "gpt-5-codex",
          prompt: "build",
        };
        const crash = yield* Effect.exit(
          dispatcher.dispatchStep({
            ...input,
            extraTariffs: [
              {
                providerFamily: "codex",
                modelPrefix: input.model,
                inputUsdPer1M: 5,
                outputUsdPer1M: 10,
                cachedInputUsdPer1M: 1,
                fallbackTurnEstimateUsd: 0.1,
              },
            ],
          }),
        );
        assert.isTrue(Exit.isFailure(crash));
        yield* dispatcher.reconcileDispatches();
        const replay = yield* dispatcher.dispatchStep(input);
        assert.strictEqual(replay.costUsd, 0.5);
        assert.strictEqual(replay.pricingSource, "tariff_estimate");
        assert.deepStrictEqual(
          recorded.map((delta) => delta.costUsdDelta),
          [0.5],
        );
      }).pipe(
        Effect.provide(
          ProviderMeteredDispatcher.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(sqlite, ledger, budget, transport)),
          ),
        ),
      );
    },
  );

  it.effect.each([
    "before reservation",
    "before launch",
    "Stop before reservation",
    "Stop before launch",
    "freeze during lease check",
    "Stop during lease check",
  ])("honors PM controls %s and still settles a turn admitted during drain", (when) => {
    let reservations = 0;
    let launches = 0;
    let freeze = Effect.void;
    const recorded: MockBudgetState["recorded"] = [];
    const services = Layer.mergeAll(
      ExecutionLedgerStore.layerWith({ checkBuilds: false }),
      makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 1 }),
      Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (request) =>
          Effect.gen(function* () {
            reservations++;
            yield* request.verifyLaunch!;
            launches++;
            yield* freeze;
            return {
              threadId: "thread",
              turnId: "turn",
              text: "ok",
              status: "completed" as const,
            };
          }),
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      yield* runFactorySteeringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const stopped = when.startsWith("Stop");
      if (stopped) {
        yield* runFactoryMigrations();
        yield* sql`INSERT INTO factory_threads (thread_id,request_id,step_id,label)
            VALUES ('thread','request','step:thread','Builder')`;
        yield* sql`INSERT INTO factory_steering_stops
            (command_id,payload_json,request_id,attempt_id,state,received_at)
            VALUES ('stop','{}','request','attempt','finished','now')`;
      }
      const hold = sql`INSERT INTO factory_steering_stop_holds
          (command_id,request_id,step_id,stopped_at,cursor_attempt_id,cursor_epoch,state)
          VALUES ('stop','request','step:thread','now','attempt',1,'holding')`.pipe(
        Effect.orDie,
        Effect.asVoid,
      );
      const change = (mode: "freeze" | "drain") =>
        sql`INSERT INTO factory_steering_control_changes
            (mode,previous_mode,set_by,role,set_at,reason)
            VALUES (${mode},'open','pm','owner','now','drill')`.pipe(Effect.orDie, Effect.asVoid);
      freeze = change("freeze");
      const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const input = {
        correlationId: "corr",
        projectId: ProjectId.make("project"),
        requestId: FactoryRequestId.make("request"),
        nodeId: "build",
        stepId: "build",
        attemptId: "attempt",
        providerFamily: "codex" as const,
        model: "gpt-5-codex",
        prompt: "build",
        ...(stopped ? { threadId: "thread" } : {}),
      };
      const control = stopped ? hold : freeze;
      if (when.endsWith("before reservation")) yield* control;
      let checkedWorkspace = false;
      const result = yield* Effect.result(
        dispatcher.dispatchStep({
          ...input,
          verifyWorkspace: Effect.sync(() => {
            checkedWorkspace = true;
          }).pipe(Effect.andThen(when.endsWith("before launch") ? control : Effect.void)),
          verifyLease: Effect.suspend(() =>
            checkedWorkspace && when.endsWith("during lease check") ? control : Effect.void,
          ),
        }),
      );
      assert.strictEqual(launches, 0);
      assert.strictEqual(reservations, when.endsWith("before reservation") ? 0 : 1);
      assert.strictEqual(
        result._tag === "Failure" && result.failure.reason,
        stopped ? "step_stopped" : "frozen",
      );
      assert.isEmpty(recorded);
      assert.isEmpty(yield* ledger.listRecoverableDispatches());
      if (stopped) yield* sql`UPDATE factory_steering_stop_holds SET state='released'`;
      yield* change("drain");
      const retry = dispatcher.dispatchStep(input);
      const receipt = yield* retry;
      assert.strictEqual((yield* retry).dispatchId, receipt.dispatchId);
      assert.strictEqual(launches, 1);
      assert.lengthOf(recorded, 1);
    }).pipe(Effect.provide(ProviderMeteredDispatcher.layer.pipe(Layer.provideMerge(services))));
  });

  it.effect.each(["cancel during reservation", "cancel at commit", "cancel", "timeout"] as const)(
    "releases the budget on %s before the final workspace check completes",
    (when) => {
      const recorded: MockBudgetState["recorded"] = [];
      const checking = Deferred.makeUnsafe<void>();
      const committed = Deferred.makeUnsafe<void>();
      let launches = 0;
      const services = Layer.mergeAll(
        Layer.effect(
          ExecutionLedgerStore.ExecutionLedgerStore,
          Effect.map(ExecutionLedgerStore.ExecutionLedgerStore, (store) => ({
            ...store,
            reserveDispatch: (input) =>
              store
                .reserveDispatch(input)
                .pipe(
                  Effect.tap(() =>
                    when === "cancel at commit"
                      ? Deferred.succeed(checking, undefined).pipe(
                          Effect.andThen(Deferred.await(committed)),
                        )
                      : Effect.void,
                  ),
                ),
          })),
        ).pipe(Layer.provide(ExecutionLedgerStore.layerWith({ checkBuilds: false }))),
        makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 1 }),
        Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          dispatchTurn: (request) =>
            Effect.map(request.verifyLaunch!, () => {
              launches++;
              return {
                threadId: "thread",
                turnId: "turn",
                text: "ok",
                status: "completed" as const,
              };
            }),
        }),
      ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const input = {
          correlationId: "corr",
          projectId: ProjectId.make("project"),
          requestId: FactoryRequestId.make("request"),
          nodeId: "build",
          stepId: "build",
          attemptId: "attempt",
          providerFamily: "codex" as const,
          model: "gpt-5-codex",
          prompt: "build",
          timeoutMs: 1000,
        };
        const blocked = Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never));
        const first = yield* Effect.forkChild(
          Effect.result(
            dispatcher.dispatchStep({
              ...input,
              ...(when === "cancel during reservation"
                ? { verifyLease: blocked }
                : { verifyWorkspace: blocked }),
            }),
          ),
        );
        yield* Deferred.await(checking);
        if (when !== "cancel during reservation")
          assert.lengthOf(yield* ledger.listRecoverableDispatches(), 1);
        if (when === "cancel at commit") {
          const cancel = yield* Effect.forkChild(Fiber.interrupt(first), {
            startImmediately: true,
          });
          yield* Deferred.succeed(committed, undefined);
          yield* Fiber.join(cancel);
        } else if (when === "timeout") yield* TestClock.adjust("1 second");
        else yield* Fiber.interrupt(first);
        assert.isEmpty(yield* ledger.listRecoverableDispatches());
        if (when === "timeout") {
          const result = yield* Fiber.join(first);
          assert.strictEqual(result._tag === "Failure" && result.failure.reason, "timed_out");
        }
        assert.strictEqual(launches, 0);
        assert.isEmpty(recorded);
        const retried = yield* dispatcher.dispatchStep(input);
        assert.strictEqual((yield* dispatcher.dispatchStep(input)).dispatchId, retried.dispatchId);
        assert.strictEqual(launches, 1);
        assert.lengthOf(recorded, 1);
      }).pipe(Effect.provide(ProviderMeteredDispatcher.layer.pipe(Layer.provideMerge(services))));
    },
  );

  it.effect("refuses a lease revoked during the final budget read before launch", () => {
    let workspaceChecked = false;
    let revoked = false;
    let launches = 0;
    const recorded: MockBudgetState["recorded"] = [];
    const services = Layer.mergeAll(
      ExecutionLedgerStore.layerWith({ checkBuilds: false }),
      makeMockBudgetLayer({
        recorded,
        allowed: true,
        maxTurns: 1,
        onBudgetRead: () => {
          if (workspaceChecked) revoked = true;
        },
      }),
      Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (request) =>
          Effect.map(request.verifyLaunch!, () => {
            launches++;
            return { threadId: "thread", turnId: "turn", text: "ok", status: "completed" as const };
          }),
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const result = yield* Effect.result(
        dispatcher.dispatchStep({
          correlationId: "corr",
          projectId: ProjectId.make("project"),
          requestId: FactoryRequestId.make("request"),
          nodeId: "build",
          stepId: "build",
          attemptId: "attempt",
          providerFamily: "codex",
          model: "gpt-5-codex",
          prompt: "build",
          verifyWorkspace: Effect.sync(() => {
            workspaceChecked = true;
          }),
          verifyLease: Effect.suspend(() =>
            revoked ? Effect.fail({ message: "revoked" }) : Effect.void,
          ),
        }),
      );
      assert.isTrue(revoked);
      assert.strictEqual(launches, 0);
      assert.strictEqual(
        result._tag === "Failure" && result.failure.reason,
        "workspace_not_leased",
      );
      assert.isEmpty(recorded);
      assert.isEmpty(yield* ledger.listRecoverableDispatches());
    }).pipe(Effect.provide(ProviderMeteredDispatcher.layer.pipe(Layer.provideMerge(services))));
  });

  it.effect.each(["request", "project", "member"] as const)(
    "blocks a %s cap imposed after reservation but before launch",
    (scope) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(sqlite),
      );
      const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
      const budgetLayer = BudgetTracker.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, outcomes)));
      let launches = 0;
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (req) =>
          Effect.map(req.verifyLaunch!, () => {
            launches++;
            return { threadId: "t", turnId: "u", text: "ok", status: "completed" as const };
          }),
      });
      const dispatcherLayer = ProviderMeteredDispatcher.layer.pipe(
        Layer.provide(Layer.mergeAll(ledger, budgetLayer, transport)),
      );
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const budget = yield* BudgetEnforcementPort;
        const projectId = ProjectId.make("project");
        const requestId = FactoryRequestId.make("request");
        const { correlationId } = yield* store.createCorrelation({
          projectId,
          requestId,
          pmActorId: "alice",
        });
        const input = {
          correlationId,
          projectId,
          requestId,
          nodeId: "builder",
          stepId: "build",
          attemptId: "a",
          providerFamily: "codex" as const,
          model: "gpt-5-codex",
          prompt: "build",
        };
        const setLimit = (maxCostUsd: number) =>
          scope === "member"
            ? sql`INSERT INTO factory_member_settings (project_id,actor_id,max_cost_usd)
                VALUES (${projectId},'alice',${maxCostUsd})
                ON CONFLICT(project_id,actor_id) DO UPDATE SET max_cost_usd=excluded.max_cost_usd`.pipe(
                Effect.orDie,
              )
            : budget.setBudgetCap({
                projectId,
                ...(scope === "request" ? { requestId } : {}),
                scopeKind: scope,
                scopeId: scope === "request" ? requestId : projectId,
                cap: { maxCostUsd },
              });
        const memberHold = (actor: string | null) =>
          ExecutionLedgerStore.readMemberBudgetHold(sql, projectId, actor);
        const reservation = (id: FactoryRequestId) =>
          ExecutionLedgerStore.readBudgetReservation(sql, projectId, id, scope === "project");
        const verifyWorkspace = Effect.gen(function* () {
          yield* setLimit(0);
          if (scope === "member") {
            assert.strictEqual(yield* memberHold("alice"), "pending");
            assert.strictEqual(yield* memberHold(null), "owner");
            assert.isNull(yield* memberHold("bob"));
          } else {
            const current = yield* reservation(requestId);
            assert.isString(current);
            assert.strictEqual(
              yield* reservation(FactoryRequestId.make("another")),
              scope === "project" ? current : null,
            );
          }
        }).pipe(Effect.orDie);
        const result = yield* Effect.flip(dispatcher.dispatchStep({ ...input, verifyWorkspace }));
        assert.strictEqual(launches, 0);
        assert.strictEqual(result.reason, "budget_cap_reached");
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        if (scope === "member") assert.strictEqual(yield* memberHold("alice"), "limit");
        else assert.isNull(yield* reservation(requestId));
        yield* setLimit(1);
        assert.isNull(yield* memberHold("alice"));
        const retried = yield* dispatcher.dispatchStep(input);
        assert.strictEqual((yield* dispatcher.dispatchStep(input)).dispatchId, retried.dispatchId);
        assert.strictEqual(launches, 1);
      }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, dispatcherLayer)));
    },
  );

  it.effect(
    "reconciles an accepted provider turn and retries a failed debit without a new launch",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
        const budgetLayer = BudgetTracker.layer.pipe(
          Layer.provide(Layer.mergeAll(sqlite, outcomes)),
        );
        let calls = 0;
        const transportLayer = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          dispatchTurn: Effect.fn("test.acceptThenCrash")(function* (
            req: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
          ) {
            calls++;
            yield* req.onAccepted!("thread", "turn");
            return yield* Effect.die("simulated process loss after acceptance");
          }),
          findReservation: () => Effect.succeed({ threadId: "thread", turnId: "turn" }),
          readAcceptedTurn: (_projectId, threadId, turnId) =>
            Effect.succeed({
              threadId,
              turnId,
              status: "completed" as const,
              text: "Recovered",
              completedAtMs: 250,
              usage: { inputTokens: 5, outputTokens: 1, providerReportedCostUsd: 0.075 },
            }),
        });
        const dispLayer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(Layer.mergeAll(ledger, budgetLayer, transportLayer)),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const input = {
            correlationId: "corr",
            projectId: ProjectId.make("project"),
            requestId: FactoryRequestId.make("request"),
            nodeId: "n",
            stepId: "s",
            attemptId: "a",
            providerFamily: "codex" as const,
            model: "gpt-5-codex",
            prompt: "build",
          };
          const sql = yield* SqlClient.SqlClient;
          yield* runOrgPolicyMigrations();
          const budget = yield* BudgetEnforcementPort;
          yield* store.createCorrelation({
            correlationId: input.correlationId,
            projectId: input.projectId,
            requestId: input.requestId,
            status: "running",
          });
          yield* budget.setBudgetCap({
            projectId: input.projectId,
            scopeId: input.projectId,
            scopeKind: "project",
            cap: { maxCostUsd: 1 },
          });
          const crash = yield* Effect.exit(dispatcher.dispatchStep(input));
          assert.isTrue(Exit.isFailure(crash));
          const [accepted] = yield* store.listRecoverableDispatches();
          assert.strictEqual(accepted?.turnId, "turn");
          assert.strictEqual(accepted?.status, "dispatched");
          yield* store.updateCorrelation(input.correlationId, { status: "budget_exceeded" });
          yield* TestClock.adjust("1 hour");
          const competing = yield* Effect.flip(
            dispatcher.dispatchStep({
              ...input,
              correlationId: "corr-2",
              requestId: FactoryRequestId.make("another"),
            }),
          );
          assert.strictEqual(competing.reason, "budget_cap_reached");
          yield* sql`CREATE TRIGGER simulate_debit_outage AFTER UPDATE ON factory_org_project_budgets
            BEGIN SELECT RAISE(ABORT, 'debit outage'); END`;
          const err = yield* Effect.flip(dispatcher.dispatchStep(input));
          assert.strictEqual(err.reason, "budget_error");
          const [pending] = yield* store.listRecoverableDispatches();
          assert.strictEqual(pending?.status, "completed");
          assert.isTrue(pending?.debitPending);
          assert.strictEqual((yield* budget.getBudgetUsage(input)).projectBudget?.spentTurns, 0);
          yield* sql`DROP TRIGGER simulate_debit_outage`;
          yield* sql`UPDATE factory_dispatch_outbox SET turn_id=NULL WHERE dispatch_id=${pending!.dispatchId}`;
          yield* dispatcher.reconcileDispatches();
          assert.strictEqual((yield* budget.getBudgetUsage(input)).projectBudget?.spentTurns, 0);
          assert.isTrue((yield* store.listRecoverableDispatches())[0]?.debitPending);
          yield* sql`UPDATE factory_dispatch_outbox SET turn_id='turn' WHERE dispatch_id=${pending!.dispatchId}`;
          yield* dispatcher.reconcileDispatches();
          yield* dispatcher.reconcileDispatches();
          const replay = yield* dispatcher.dispatchStep(input);
          assert.strictEqual(replay.text, "Recovered");
          assert.strictEqual(calls, 1);
          const usage = yield* budget.getBudgetUsage(input);
          assert.strictEqual(usage.projectBudget?.spentTurns, 1);
          assert.strictEqual(usage.projectBudget?.spentCostUsd, 0.075);
          assert.strictEqual(usage.projectBudget?.spentDurationMs, 250);
          assert.strictEqual(replay.durationMs, 250);
          assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);

          for (const target of [
            input,
            { ...input, correlationId: "not-this-run" },
            { ...input, requestId: FactoryRequestId.make("sibling") },
            { ...input, projectId: ProjectId.make("elsewhere") },
          ]) {
            const denied = yield* Effect.flip(
              dispatcher.dispatchStep({ ...target, attemptId: "b" }),
            );
            assert.strictEqual(calls, 1);
            assert.strictEqual(
              denied.reason,
              target === input ? "budget_cap_reached" : "ledger_error",
            );
            assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
          }
          yield* store.updateCorrelation(input.correlationId, { status: "running" });
          // A stale provider acknowledgement and subsequent readback both name the first turn.
          const second = yield* Effect.exit(dispatcher.dispatchStep({ ...input, attemptId: "b" }));
          assert.isTrue(Exit.isFailure(second));
          assert.strictEqual(calls, 2);
          yield* dispatcher.reconcileDispatches();
          const after = yield* budget.getBudgetUsage(input);
          assert.strictEqual(after.projectBudget?.spentTurns, 1);
          assert.strictEqual(after.projectBudget?.spentCostUsd, 0.075);
          const [held] = yield* store.listRecoverableDispatches();
          assert.strictEqual(held?.status, "reserved");
          assert.strictEqual(held?.turnId, null);
          const premature = yield* Effect.flip(
            store.settleDispatchOnce({
              dispatchId: held!.dispatchId,
              status: "completed",
              costUsd: 0.075,
              durationMs: 250,
            }),
          );
          assert.strictEqual(premature.reason, "conflict");
          assert.strictEqual((yield* store.listRecoverableDispatches())[0]?.status, "reserved");
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, dispLayer)));
      }),
  );

  it.effect.each(["reserved", "dispatched"] as const)(
    "a stalled or broken %s lookup does not strand a later receipt",
    (status) => {
      const recorded: MockBudgetState["recorded"] = [];
      const services = Layer.mergeAll(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 10 }),
        Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          dispatchTurn: () => Effect.die("unexpected launch"),
          findReservation: ({ dispatchId }) =>
            dispatchId === "broken" ? Effect.die("invalid provider response") : Effect.never,
          readAcceptedTurn: (_project, threadId, turnId) =>
            turnId === "broken"
              ? Effect.die("invalid provider response")
              : turnId === "stalled"
                ? Effect.never
                : Effect.succeed({ threadId, turnId, status: "completed" as const, text: "ok" }),
        }),
      ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const sql = yield* SqlClient.SqlClient;
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        for (const id of ["broken", "stalled", "ready", "settled"]) {
          const later = id === "ready" || id === "settled";
          const state = later ? "dispatched" : status;
          yield* sql`INSERT INTO factory_dispatch_outbox
            (dispatch_id, correlation_id, project_id, request_id, node_id, step_id, attempt_id,
             provider_family, model, input_digest, thread_id, turn_id, status, created_at_ms, updated_at_ms)
            VALUES (${id},'c','p',${id},'n','s',${id},'codex','gpt-5-codex','digest','thread',
              ${state === "reserved" ? null : id},${state},${later ? 2 : 1},2)`;
        }
        yield* store.settleDispatchOnce({
          dispatchId: "settled",
          status: "completed",
          costUsd: 0.125,
          durationMs: 10,
        });
        const scan = yield* Effect.forkChild(
          dispatcher.reconcileDispatches().pipe(Effect.timeoutOption("1 second")),
        );
        yield* TestClock.adjust("50 millis");
        assert.deepStrictEqual(
          recorded.map((entry) => entry.requestId),
          ["settled"],
        );
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isSome(yield* Fiber.join(scan)));
        assert.deepStrictEqual(
          recorded.map((entry) => entry.requestId),
          ["settled", "ready"],
        );
        assert.strictEqual(
          Option.getOrThrow(yield* store.getDispatchById("ready")).status,
          "completed",
        );
        assert.deepStrictEqual(
          (yield* store.listRecoverableDispatches()).map((r) => r.dispatchId).toSorted(),
          ["broken", "stalled"],
        );
      }).pipe(
        Effect.provide(
          ProviderMeteredDispatcher.layerWith({ defaultTimeoutMs: 100 }).pipe(
            Layer.provideMerge(services),
          ),
        ),
      );
    },
  );

  it.effect("holds conflicting pre-upgrade receipts before settlement and debit", () => {
    const recorded: MockBudgetState["recorded"] = [];
    const services = Layer.mergeAll(
      ExecutionLedgerStore.layerWith({ checkBuilds: false }),
      makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 10 }),
      Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: () => Effect.die("unexpected launch"),
        readAcceptedTurn: (_project, threadId, turnId) =>
          Effect.succeed({ threadId, turnId, status: "completed" as const, text: "other attempt" }),
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const sql = yield* SqlClient.SqlClient;
      const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      for (const id of ["paid", "debit", "result"]) {
        yield* sql`INSERT INTO factory_dispatch_outbox
          (dispatch_id, correlation_id, project_id, request_id, node_id, step_id, attempt_id,
           provider_family, model, input_digest, thread_id, turn_id, status, created_at_ms,
           updated_at_ms, settled_at_ms, duration_ms, cost_usd, debit_pending)
          VALUES (${id},'c','p','r','n','s',${id},'codex','gpt-5-codex','digest','thread','turn',
            ${id === "result" ? "dispatched" : "completed"},1,2,${id === "result" ? null : 2},
            1,0.5,${id === "debit" ? 1 : 0})`;
      }
      yield* dispatcher.reconcileDispatches();
      assert.isEmpty(recorded);
      assert.strictEqual((yield* Effect.flip(store.getDispatchById("paid"))).reason, "conflict");
      assert.deepStrictEqual(
        (yield* ExecutionLedgerStore.readUnresolvedDispatches(10)).map((row) => row.recovery),
        ["debit", "result"],
      );
    }).pipe(Effect.provide(ProviderMeteredDispatcher.layer.pipe(Layer.provideMerge(services))));
  });

  it.effect("meters repair once and reconciles cancelled waits only after a terminal receipt", () =>
    Effect.gen(function* () {
      let calls = 0;
      const interruptStarted = yield* Deferred.make<void>();
      const budgetState: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(sqlite),
      );
      const budgetLayer = makeMockBudgetLayer(budgetState);
      const transportLayer = Layer.succeed(
        ProviderMeteredDispatcher.AgentTurnTransportPort,
        ProviderMeteredDispatcher.AgentTurnTransportPort.of({
          readAcceptedTurn: (_project, threadId, turnId) =>
            Effect.succeed({
              threadId,
              turnId,
              status: "interrupted" as const,
              text: "",
              usage: { inputTokens: 10, outputTokens: 2, providerReportedCostUsd: 0.03 },
            }),
          dispatchTurn: (req) => {
            if (req.nodeId === "unclaimed") {
              return Effect.succeed({
                threadId: "factory-review:unclaimed",
                turnId: "review:unclaimed",
                text: "",
                status: "interrupted" as const,
                usage: { inputTokens: 0, outputTokens: 0, cancelledBeforePickup: true as const },
              });
            }
            if (req.nodeId === "timeout-node") {
              return req.verifyLaunch!.pipe(Effect.andThen(Effect.never));
            }
            if (req.nodeId === "interrupt-node") {
              return req.onAccepted!("t-int", "u-int").pipe(
                Effect.andThen(Deferred.succeed(interruptStarted, undefined)),
                Effect.andThen(Effect.never),
              );
            }
            if (req.nodeId === "wrong-thread") {
              return Effect.succeed({
                threadId: "other",
                turnId: "wrong",
                text: "wrong",
                status: "completed" as const,
              });
            }
            if (req.nodeId === "lost") {
              return req.onAccepted!("accepted", "lost").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: "connection lost",
                    }),
                  ),
                ),
              );
            }
            calls += 1;
            return Effect.succeed({
              threadId: "t-repair",
              turnId: `u-${calls}`,
              text:
                calls === 1
                  ? '```json\n{"summary":"missing ok"}\n```'
                  : '```json\n{"summary":"fixed","ok":true}\n```',
              status: "completed" as const,
              usage:
                calls === 1
                  ? { inputTokens: 200, outputTokens: 100, cachedInputTokens: 300 }
                  : { inputTokens: 10, outputTokens: 2, providerReportedCostUsd: 0.02 },
            });
          },
        }),
      );
      const dispLayer = ProviderMeteredDispatcher.layer.pipe(
        Layer.provide(Layer.mergeAll(ledger, budgetLayer, transportLayer)),
      );

      yield* Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

        // 1. Bounded 1-shot repair succeeds and records 2 metered turns
        const repairInput = {
          correlationId: "corr-repair",
          projectId: ProjectId.make("proj-1"),
          requestId: FactoryRequestId.make("req-1"),
          nodeId: "build-node",
          stepId: "s1",
          attemptId: "a1",
          providerFamily: "codex" as const,
          model: "gpt-5-codex",
          prompt: "build it",
          outputSchema: OutputSchema,
        };
        const repaired = yield* dispatcher.dispatchStep(repairInput);
        const replay = yield* dispatcher.dispatchStep(repairInput);
        assert.deepStrictEqual(replay, repaired);
        assert.strictEqual(calls, 2);
        const mismatch = yield* Effect.flip(
          dispatcher.dispatchStep({ ...repairInput, prompt: "different" }),
        );
        assert.strictEqual(mismatch.reason, "ledger_error");
        assert.strictEqual(calls, 2);
        assert.isTrue(repaired.repaired);
        assert.strictEqual(repaired.turnsUsed, 2);
        assert.isNotNull(repaired.repairDispatchId);
        assert.strictEqual(budgetState.recorded.length, 2);

        assert.strictEqual(repaired.pricingSource, "tariff_estimate");
        assert.strictEqual(repaired.costUsd, 0.15);

        // After the launch check, a timeout before acceptance leaves the reservation open.
        const timeoutFiber = yield* Effect.forkDetach(
          Effect.exit(
            dispatcher.dispatchStep({
              correlationId: "corr-timeout",
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              nodeId: "timeout-node",
              stepId: "s2",
              attemptId: "a2",
              providerFamily: "gemini",
              model: "gemini-2.5-flash",
              prompt: "slow",
              timeoutMs: 60,
            }),
          ),
        );
        yield* TestClock.adjust(Duration.millis(100));
        const timeoutExit = yield* Fiber.join(timeoutFiber);
        assert.isTrue(Exit.isFailure(timeoutExit));
        assert.strictEqual(budgetState.recorded.length, 2);
        assert.strictEqual((yield* store.listRecoverableDispatches())[0]?.status, "reserved");

        // Interrupting the local wait cannot confirm provider cancellation.
        const fiber = yield* Effect.forkDetach(
          dispatcher.dispatchStep({
            correlationId: "corr-int",
            projectId: ProjectId.make("proj-1"),
            requestId: FactoryRequestId.make("req-1"),
            nodeId: "interrupt-node",
            stepId: "s3",
            attemptId: "a3",
            providerFamily: "claude",
            model: "claude-haiku-4-5",
            prompt: "hang",
            timeoutMs: 10_000,
          }),
        );
        yield* Deferred.await(interruptStarted);
        yield* dispatcher.reconcileDispatches();
        assert.strictEqual(budgetState.recorded.length, 2);
        yield* Fiber.interrupt(fiber);
        const lost = yield* Effect.flip(
          dispatcher.dispatchStep({ ...repairInput, nodeId: "lost" }),
        );
        assert.strictEqual(lost.reason, "outcome_unknown");
        assert.include(lost.message, "Reconcile");
        const wrong = yield* Effect.flip(
          dispatcher.dispatchStep({ ...repairInput, nodeId: "wrong-thread", threadId: "expected" }),
        );
        assert.strictEqual(wrong.reason, "outcome_unknown");
        assert.strictEqual(budgetState.recorded.length, 2);
        yield* dispatcher.reconcileDispatches();
        yield* dispatcher.reconcileDispatches();
        assert.strictEqual(budgetState.recorded.length, 4);
        assert.strictEqual((yield* store.listRecoverableDispatches()).length, 2);
        const replayLost = yield* Effect.flip(
          dispatcher.dispatchStep({ ...repairInput, nodeId: "lost" }),
        );
        assert.strictEqual(replayLost.reason, "interrupted");
        assert.strictEqual(budgetState.recorded.length, 4);

        const unclaimed = dispatcher.dispatchStep({ ...repairInput, nodeId: "unclaimed" });
        assert.strictEqual((yield* Effect.flip(unclaimed)).reason, "interrupted");
        yield* dispatcher.reconcileDispatches();
        assert.strictEqual((yield* Effect.flip(unclaimed)).reason, "interrupted");
        assert.strictEqual(budgetState.recorded.length, 4);

        const settledRepair = yield* store.getDispatchById(repaired.repairDispatchId!);
        if (Option.isNone(settledRepair)) assert.fail("Expected repair dispatch record");
        assert.strictEqual(settledRepair.value.status, "completed");
      }).pipe(
        Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, transportLayer, dispLayer)),
      );
    }),
  );

  it.effect(
    "returns one authoritative receipt when replay settles before the original wait ends",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const state: MockBudgetState = { allowed: true, maxTurns: 2, recorded: [] };
        const result = {
          threadId: "thread",
          turnId: "turn",
          text: "done",
          status: "completed" as const,
        };
        let launches = 0;
        const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
          dispatchTurn: (req) => {
            launches++;
            return req.onAccepted!(result.threadId, result.turnId).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(finish)),
              Effect.as(result),
            );
          },
          readAcceptedTurn: () => Effect.succeed(result),
        });
        const layer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(Layer.mergeAll(ledger, makeMockBudgetLayer(state), transport)),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          const input = {
            correlationId: "c",
            projectId: ProjectId.make("p"),
            requestId: FactoryRequestId.make("r"),
            nodeId: "n",
            stepId: "s",
            attemptId: "a",
            providerFamily: "codex" as const,
            model: "gpt-5-codex",
            prompt: "build",
          };
          const first = yield* Effect.forkChild(dispatcher.dispatchStep(input));
          yield* Deferred.await(started);
          const replay = yield* dispatcher.dispatchStep(input);
          assert.isTrue(dispatcher.isDispatchActive(replay.dispatchId));
          yield* Deferred.succeed(finish, undefined);
          assert.deepStrictEqual(yield* Fiber.join(first), replay);
          assert.isFalse(dispatcher.isDispatchActive(replay.dispatchId));
          assert.strictEqual(launches, 1);
          assert.strictEqual(state.recorded.length, 1);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, layer)));
      }),
  );

  it("uses the owner's rates for a missing turn and rounds up to a cent", () => {
    const { tariff } = ProviderMeteredDispatcher.modelPricing("codex", "gpt-6-astra", [
      {
        provider: "codex",
        model: "gpt-6-astra",
        input: 11,
        cached: 1,
        output: 50,
        override_builtin: 1,
        updated_at_ms: 1,
      },
    ]);
    assert.strictEqual(tariff?.fallbackTurnEstimateUsd, 0.68);
  });

  it("prices every built-in family and covers 11,000 input and output tokens without usage", () => {
    for (const [provider, model, input, cached, output] of [
      ["codex", "gpt-6.3-astra", 8, 0.4, 40],
      ["codex", "gpt-6.2-astra", 8, 0.4, 40],
      ["codex", "gpt-6-astra", 10, 1, 50],
      ["codex", "gpt-5.3-codex", 1.75, 0.175, 14],
      ["codex", "gpt-5-codex", 1.25, 0.125, 10],
      ["claude", "claude-fable-5-2", 8, 0.2, 40],
      ["claude", "claude-fable-5-1", 10, 0.25, 50],
      ["claude", "claude-opus-5-5", 4, 0.2, 20],
      ["claude", "claude-opus-4-5", 5, 0.5, 25],
      ["claude", "claude-opus-4-6", 5, 0.5, 25],
      ["claude", "claude-opus-4-7", 5, 0.5, 25],
      ["claude", "claude-opus-4-8", 5, 0.5, 25],
      ["claude", "claude-opus-5", 5, 0.5, 25],
      ["claude", "claude-opus-4", 15, 1.5, 75],
      ["claude", "claude-opus-3", 15, 1.5, 75],
      ["claude", "claude-sonnet-4-6", 3, 0.3, 15],
      ["claude", "claude-haiku-3-5", 0.8, 0.08, 4],
      ["codex", "gpt-5.1", 1.5, 0.25, 10],
      ["codex", "gpt-5", 1.25, 0.125, 10],
      ["grok", "grok-4", 3, 0.75, 15],
      ["grok", "grok-code", 0.5, 0.125, 2],
      ["grok", "grok-3", 3, 0.75, 15],
      ["gemini", "gemini-4-pro", 2.5, 0.625, 15],
      ["gemini", "gemini-3-pro", 2, 0.5, 12],
      ["gemini", "gemini-3-flash", 1.5, 0.375, 10],
      ["claude", "claude-sonnet-5-5", 2, 0.1, 10],
      ["claude", "claude-sonnet-5", 2, 0.2, 10],
      ["claude", "claude-haiku-4-5", 1, 0.1, 5],
      ["grok", "grok-4.7", 2, 0.5, 6],
      ["gemini", "gemini-4-neon", 3, 0.15, 15],
      ["gemini", "gemini-2.5-pro", 1.25, 0.125, 10],
      ["gemini", "gemini-2.5-flash", 0.3, 0.03, 2.5],
    ] as const) {
      const tariff = ProviderMeteredDispatcher.lookupModelTariff(provider, model);
      assert.strictEqual(
        tariff?.fallbackTurnEstimateUsd,
        Math.ceil(((input + output) * 11) / 10) / 100,
        model,
      );
      assert.deepStrictEqual(
        [tariff?.inputUsdPer1M, tariff?.cachedInputUsdPer1M, tariff?.outputUsdPer1M],
        [input, cached, output],
        model,
      );
    }
  });

  it.effect(
    "prices current model families (H-2) and refuses unleased workspace dispatch with workspace_not_leased (C-2)",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const budgetState: MockBudgetState = { allowed: true, maxTurns: 20, recorded: [] };
        const budgetLayer = makeMockBudgetLayer(budgetState);
        const transportLayer = Layer.succeed(
          ProviderMeteredDispatcher.AgentTurnTransportPort,
          ProviderMeteredDispatcher.AgentTurnTransportPort.of({
            dispatchTurn: (req) =>
              Effect.succeed({
                threadId: `th-${req.providerFamily}`,
                turnId: `tu-${req.dispatchId}`,
                text: "ok",
                status: "completed" as const,
                usage: { inputTokens: 1_000, outputTokens: 500 },
              }),
          }),
        );
        const dispLayer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, transportLayer)),
        );

        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;

          const db = yield* SqlClient.SqlClient;
          yield* db`INSERT INTO factory_model_prices VALUES ('codex','new-model',2,0.2,6,0,1),
            ('codex','gpt-6.3-astra',99,99,99,0,2)`;
          for (const [family, model] of [
            ["codex", "new-model"],
            ["claude", "claude-fable-5-2"],
            ["claude", "claude-fable-5-1[1m]"],
            ["claude", "claude-opus-5-5"],
            ["claude", "claude-opus-5-5[1m]"],
            ["claude", "claude-opus-4-6"],
            ["claude", "claude-sonnet-4-5"],
            ["codex", "gpt-6.3-astra"],
            ["codex", "gpt-6.2-astra"],
            ["codex", "gpt-5-codex-2026-08-01"],
            ["codex", "gpt-5.3"],
            ["grok", "grok-4"],
            ["grok", "grok-3-mini"],
            ["grok", "grok-code-fast"],
            ["gemini", "gemini-4-neon"],
            ["gemini", "gemini-3-flash"],
          ] as const) {
            const res = yield* dispatcher.dispatchStep({
              correlationId: `corr-${family}-${model}`,
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              nodeId: "n1",
              stepId: "s1",
              attemptId: `a-${family}-${model}`,
              providerFamily: family,
              model,
              prompt: "hello",
            });
            assert.isAbove(res.costUsd, 0);
            if (model === "new-model") assert.strictEqual(res.costUsd, 0.005);
            if (model === "claude-fable-5-1[1m]") assert.strictEqual(res.costUsd, 0.035);
            if (model === "claude-opus-5-5[1m]") assert.strictEqual(res.costUsd, 0.014);
            if (model === "gpt-6.3-astra") assert.strictEqual(res.costUsd, 0.028);
            assert.strictEqual(res.pricingSource, "tariff_estimate");
          }

          const charged = budgetState.recorded.length;
          for (const [providerFamily, model] of [
            ["codex", "new-model-extra"],
            ["codex", "gpt-6.3-astral"],
            ["claude", "arbitrary-unpriced-model-999"],
            ["claude", "claude-fable-5-20"],
            ["claude", "claude-opus-4-6[unknown]"],
            ["claude", "claude-sonnet-4-5[1m][1m]"],
            ["claude", "claude-sonnet-unpriced"],
            ["codex", "gpt-50"],
            ["codex", "gpt-5.3-codexx"],
            ["codex", "gpt-5."],
            ["codex", "gpt-5.4unpriced"],
            ["codex", "gpt-6.2-astral"],
            ["grok", "grok-"],
            ["gemini", "gemini-2.5-prototype"],
          ] as const) {
            const result = yield* Effect.result(
              dispatcher.dispatchStep({
                correlationId: "corr-unknown",
                projectId: ProjectId.make("proj-1"),
                requestId: FactoryRequestId.make("req-1"),
                nodeId: "n1",
                stepId: "s1",
                attemptId: `a-${model}`,
                providerFamily,
                model,
                prompt: "hello",
              }),
            );
            assert.strictEqual(
              result._tag === "Failure" && result.failure.reason,
              "pricing_unknown",
              model,
            );
          }
          assert.lengthOf(budgetState.recorded, charged);
          const sql = yield* SqlClient.SqlClient;
          assert.isEmpty(
            yield* sql`SELECT 1 FROM factory_dispatch_outbox WHERE correlation_id='corr-unknown'`,
          );

          // C-2: Interpreter step hook fails closed with `workspace_not_leased` when no worktree is leased!
          const stepHook = dispatcher.makeInterpreterStepHook({
            defaultProviderFamily: "claude",
            defaultModel: "claude-fable-5-2",
            resolveWorkspacePath: () => Effect.succeed(null),
          });
          const unleasedErr = yield* Effect.flip(
            stepHook({
              runId: "run-unleased" as never,
              definition: {
                workflowId: "wf-1" as never,
                projectId: ProjectId.make("proj-1"),
              } as never,
              node: {
                nodeId: "build-node" as never,
                kind: "step",
                label: "Build",
                extensions: {},
              } as never,
              pinnedTemplateVersion: null,
              input: {},
              outputs: {},
            }),
          );
          assert.include(unleasedErr.message, "workspace_not_leased");
        }).pipe(
          Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, transportLayer, dispLayer)),
        );
      }),
  );

  it.effect(
    "auto-acquires scoped C1 lease in makeInterpreterStepHook, finalizes web-build CandidateManifest, releases lease, and resolves server project binding (Glue 1, Glue 2, N-3)",
    () =>
      Effect.gen(function* () {
        const tmpRoot = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync("/tmp/pmd-auto-lease-")),
          (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const repoPath = NodePath.join(tmpRoot, "repo");
        const worktreeRoot = NodePath.join(tmpRoot, "worktrees");
        NodeFS.mkdirSync(repoPath, { recursive: true });
        NodeFS.mkdirSync(worktreeRoot, { recursive: true });

        const git = (cwd: string, args: ReadonlyArray<string>): string =>
          NodeChildProcess.execFileSync("git", [...args], {
            cwd,
            encoding: "utf8",
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: "Test",
              GIT_AUTHOR_EMAIL: "test@example.com",
              GIT_COMMITTER_NAME: "Test",
              GIT_COMMITTER_EMAIL: "test@example.com",
              // Fixed dates make same-content commits share a SHA on every machine, so
              // builder commits name their attempt and stay distinct however fast the run is.
              GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
              GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
            },
          }).trim();

        git(repoPath, ["init", "-b", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoPath, "index.html"), "<h1>Base</h1>\n");
        NodeFS.writeFileSync(
          NodePath.join(repoPath, "AGENTS.md"),
          "GLUE_AGENTS: run the web build\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(repoPath, "CLAUDE.md"),
          "@AGENTS.md\nGLUE_CLAUDE: keep diffs small\n",
        );
        git(repoPath, ["add", "."]);
        git(repoPath, ["commit", "-m", "initial"]);

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const workerRegistry = WorkerRegistry.layer.pipe(Layer.provide(sqlite));
        const projectRoles = makeFakeProjectRoleStore();
        const leaseStore = LeaseStore.layer.pipe(
          Layer.provide(Layer.mergeAll(sqlite, workerRegistry)),
        );
        const worktree = WorktreeSessionCoordinator.layer.pipe(
          Layer.provide(Layer.mergeAll(ledger, leaseStore)),
        );
        const charges: MockBudgetState["recorded"] = [];
        const budgetState = {
          allowed: true,
          maxTurns: 10,
          recorded: charges,
        };
        const budgetLayer = makeMockBudgetLayer(budgetState);

        // Transport simulates a real builder committing a change + dist/ output inside the leased worktree.
        let preflight = Effect.void;
        let beforeLaunch = Effect.void;
        let checkingLaunch = false;
        let launches = 0;
        let observedTurnId: string | undefined;
        let afterAcceptance: Effect.Effect<void> | undefined;
        const workspaces = new Map<string, string>();
        const built = {
          threadId: "th-auto-lease",
          turnId: "tu-auto-lease",
          text: JSON.stringify({ ok: true }),
          status: "completed" as const,
          usage: { inputTokens: 500, outputTokens: 200 },
        };
        const transportLayer = Layer.succeed(
          ProviderMeteredDispatcher.AgentTurnTransportPort,
          ProviderMeteredDispatcher.AgentTurnTransportPort.of({
            preflight: () => preflight,
            readAcceptedTurn: () =>
              Effect.succeed(observedTurnId ? { ...built, turnId: observedTurnId } : null),
            dispatchTurn: (req) => {
              checkingLaunch = true;
              return Effect.flatMap(
                Effect.andThen(beforeLaunch, req.verifyLaunch ?? Effect.void),
                () => {
                  launches++;
                  assert.isNotNull(req.workspacePath);
                  assert.include(req.prompt, "Display the approved banner");
                  assert.include(
                    req.prompt,
                    "Approved task web-only for req-auto-lease at revision 1",
                  );
                  assert.include(req.prompt, "Build Web");
                  assert.strictEqual(req.providerFamily, "codex");
                  assert.strictEqual(req.model, "gpt-5-codex");
                  assert.include(req.prompt, "commit");
                  assert.include(req.prompt, "leased worktree");
                  // Read for the request's actor after the project and checkout checks.
                  assert.include(req.prompt, "## Project decisions (reference)");
                  assert.include(req.prompt, "Keep banners under ten words");
                  // Approved lessons follow as their own section, after the decisions.
                  const lessonsAt = req.prompt.indexOf("## Lessons from earlier runs (reference)");
                  assert.isAbove(lessonsAt, req.prompt.indexOf("Keep banners under ten words"));
                  assert.include(
                    req.prompt.slice(lessonsAt),
                    "- Run the web build before you commit",
                  );
                  // Every provider gets the repository's instructions once, in the prompt.
                  assert.strictEqual(req.prompt.split("GLUE_AGENTS: run the web build").length, 2);
                  assert.strictEqual(req.prompt.split("GLUE_CLAUDE: keep diffs small").length, 2);
                  const ws = req.workspacePath!;
                  // A builder's own edit is not read back as an instruction on its next turn.
                  NodeFS.writeFileSync(NodePath.join(ws, "AGENTS.md"), "HOSTILE_SENTINEL\n");
                  assert.notInclude(req.prompt, "HOSTILE_SENTINEL");
                  workspaces.set(req.attemptId, ws);
                  NodeFS.writeFileSync(NodePath.join(ws, "index.html"), "<h1>Built</h1>\n");
                  const distDir = NodePath.join(ws, "dist");
                  NodeFS.mkdirSync(distDir, { recursive: true });
                  NodeFS.writeFileSync(
                    NodePath.join(distDir, "index.html"),
                    "<html><body><h1>Built</h1></body></html>",
                  );
                  if (req.stepId !== "build-web")
                    NodeFS.writeFileSync(NodePath.join(ws, req.stepId), "");
                  git(ws, ["add", "."]);
                  git(ws, ["commit", "-m", `feat: builder commit with dist (${req.attemptId})`]);
                  const turnId =
                    req.stepId === "build-web" ? built.turnId : `${built.turnId}:${req.stepId}`;
                  return req.onAccepted!(built.threadId, turnId).pipe(
                    Effect.andThen(afterAcceptance ?? Effect.void),
                    Effect.andThen(
                      Effect.fail(
                        new ProviderMeteredDispatcher.AgentTurnTransportError({
                          reason: "provider_error",
                          message: "Lost connection while waiting for the builder",
                        }),
                      ),
                    ),
                  );
                },
              );
            },
          }),
        );

        const memory = DecisionMemoryStore.layer.pipe(Layer.provide(sqlite));
        const dispLayer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ledger,
              budgetLayer,
              transportLayer,
              worktree,
              leaseStore,
              workerRegistry,
              Layer.succeed(ProjectRolePort, projectRoles.service),
              memory,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          yield* runFleetMigrations();
          yield* runExecutionLedgerMigrations();
          yield* runMemoryMigrations();
          yield* runLessonMigrations();
          yield* (yield* SqlClient.SqlClient)`
            INSERT INTO factory_lessons (lesson_id, project_id, signature, text, status,
              proposal_id, evidence_json, created_by, created_at_ms, decided_by, decided_at_ms)
            VALUES ('lesson-1', 'proj-glue-1', 'sig', 'Run the web build before you commit',
              'approved', 'proposal-1', '{}', 'owner', 1, 'owner', 2)
          `;
          yield* (yield* DecisionRetrievalPort).indexDecision({
            decisionId: SteeringDecisionId.make("dec-banner"),
            projectId: ProjectId.make("proj-glue-1"),
            ownerId: SteeringAuthorId.make("pm-glue"),
            rationale: TrimmedNonEmptyString.make("Keep banners under ten words"),
            alternativesConsidered: [],
            scopeKeys: ["copy"],
            sourceThreadId: ThreadId.make("thread-glue"),
            intentRevision: FactoryIntentRevision.make(1),
            protectionLevel: "project_standard",
            state: "current",
            supersededBy: null,
            conflictGroupKey: null,
            decidedAtMs: NonNegativeInt.make(1_000),
          });
          yield* projectRoles.service.setRole({
            projectId: ProjectId.make("proj-glue-1"),
            actorId: SteeringAuthorId.make("pm-glue"),
            role: "developer",
          });
          const sql = yield* SqlClient.SqlClient;
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          const leases = yield* LeasePort;
          const workers = yield* WorkerRegistryPort;
          const worktreeCoord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;

          // Glue 1: Verify server-side project repo binding resolves from SQLite `projects` table!
          yield* sql`CREATE TABLE projects (id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL)`;
          yield* sql`INSERT INTO projects (id, workspace_root) VALUES ('proj-glue-1', ${repoPath})`;
          const binding = yield* resolveServerProjectWorkspaceBinding(
            "proj-glue-1",
            Option.some(sql),
          );
          assert.isNotNull(binding);
          assert.strictEqual(binding!.repoPath, repoPath);
          assert.strictEqual(binding!.baseBranch, "main");

          // Create correlation with server-bound repoPath/baseBranch/worktreeRoot (NO pre-acquired lease!)
          yield* store.createCorrelation({
            correlationId: "corr-auto-lease",
            projectId: "proj-glue-1",
            requestId: "req-auto-lease",
            interpretedRunId: "run-auto-lease",
            pmActorId: "pm-glue",
            repoPath: binding!.repoPath!,
            baseBranch: binding!.baseBranch!,
            worktreeRoot,
            status: "running",
          });

          const hookOptions = {
            defaultProviderFamily: "claude" as const,
            defaultModel: "claude-opus-5-5",
            templateResolver: PromptTemplateResolverPort.of({
              resolveLatest: () => Effect.die("Published prompts must use their pin"),
              resolveVersion: (projectId, id, version) => {
                assert.strictEqual(projectId, "proj-glue-1");
                assert.strictEqual(id, "builder");
                assert.strictEqual(version, 3);
                return Effect.succeed({
                  id,
                  version,
                  body: "Approved task {{task}} for {{requestId}} at revision {{intentRevision}}. Scope {{featureScope}}",
                  contentSha256: Sha256Hex.make("f".repeat(64)),
                });
              },
            }),
            worktreeCoordinator: worktreeCoord,
            leasePort: leases,
            workerRegistry: workers,
            defaultWorktreeRoot: worktreeRoot,
          };

          const context = {
            runId: "run-auto-lease" as never,
            definition: {
              workflowId: "wf-glue" as never,
              version: 1,
              projectId: ProjectId.make("proj-glue-1"),
              nodes: [{ kind: "step", role: "builder", nodeId: "build-web" }],
            } as never,
            node: {
              nodeId: "build-web" as never,
              kind: "step",
              label: "Build Web",
              role: "builder",
              requiredCapabilities: ["headless.build"],
              templateId: "builder",
              extensions: { prompt: "web-only", providerFamily: "codex", model: "gpt-5-codex" },
            } as never,
            pinnedTemplateVersion: 3,
            input: {
              acceptedCriteria: ["Display the approved banner"],
              requestId: "ignore-input-identity",
              featureScope: "checkout",
            },
            outputs: {},
          };
          const forged = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)({
              ...context,
              input: {
                ...context.input,
                reviewCorrection: {
                  head: "missing",
                  candidateId: "missing",
                  note: "Change the title",
                },
              },
            }),
          );
          assert.include(forged.message, "reviewed commit");
          assert.strictEqual(launches, 0);
          const reserved = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)({
              ...context,
              node: {
                kind: "step",
                nodeId: "factory-second-review",
                role: "reviewer",
                label: "Rename",
              } as never,
            }),
          );
          assert.include(reserved.message, "Turn off the second review");
          const missingValue = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)({ ...context, input: {} }),
          );
          assert.include(missingValue.message, "input.featureScope");
          const missingPin = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)({
              ...context,
              pinnedTemplateVersion: null,
            }),
          );
          assert.include(missingPin.message, "resolvable version");
          const missingModel = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)({
              ...context,
              node: {
                nodeId: "build-web" as never,
                kind: "step",
                label: "Build",
                extensions: { providerFamily: "codex" },
              },
            }),
          );
          assert.include(missingModel.message, "must specify a model");
          const defaults = executionDefaults("codxe", undefined);
          const invalid = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook({
              ...hookOptions,
              defaultProviderFamily: defaults.providerFamily,
              defaultModel: defaults.model,
            })({
              ...context,
              node: {
                nodeId: "build-web" as never,
                kind: "step",
                label: "Build Web",
                role: "builder",
                templateId: "builder",
                extensions: { prompt: "web-only" },
              },
            }),
          );
          assert.strictEqual(invalid.reason, "invalid_input");
          assert.include(invalid.message, "T3CODE_FACTORY_DEFAULT_PROVIDER");
          assert.notInclude(invalid.message, "codxe");
          assert.strictEqual(launches, 0);
          assert.deepStrictEqual(NodeFS.readdirSync(worktreeRoot), []);
          const placements: AcquireLeaseInput[] = [];
          const refused = dispatcher.makeInterpreterStepHook({
            ...hookOptions,
            leasePort: {
              ...leases,
              acquire: (request) => {
                placements.push(request);
                return Effect.fail(
                  new LeasePortError({ reason: "lease_conflict", message: "busy" }),
                );
              },
            },
          });
          const refusal = yield* Effect.flip(
            refused({
              ...context,
              node: {
                nodeId: "build-web" as never,
                kind: "step",
                label: "Build Web",
                requiredPool: "interactive",
                templateId: "builder",
                extensions: { prompt: "web-only" },
              },
            }),
          );
          assert.include(refusal.message, "workspace_not_leased");
          assert.strictEqual(placements.length, 1);
          const placement = placements[0]!;
          assert.strictEqual(placement.poolKind, "interactive");
          assert.strictEqual(placement.slotPolicy, "exclusive");
          const differentEpoch = yield* leases.acquire({
            ...placement,
            poolKind: "headless",
            slotId: SlotId.make(`slot:local:${placement.attemptId}`),
            emitterEpoch: FactoryEmitterEpoch.make(placement.emitterEpoch + 1),
          });
          const resumed = yield* Effect.exit(
            dispatcher.makeInterpreterStepHook(hookOptions)(context),
          );
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(resumed));
          yield* leases.release(differentEpoch);
          yield* sql`UPDATE factory_fleet_workers SET headless_slots_total=1
            WHERE worker_id=${placement.workerId}`;
          const occupied = yield* leases.acquire({
            ...placement,
            requestId: FactoryRequestId.make("other-request"),
            poolKind: "headless",
            slotId: SlotId.make("another-headless-slot"),
          });
          const full = yield* Effect.exit(dispatcher.makeInterpreterStepHook(hookOptions)(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(full));
          yield* leases.release(occupied);
          assert.deepStrictEqual(NodeFS.readdirSync(worktreeRoot), []);
          assert.isNull(
            Option.getOrThrow(yield* store.getCorrelationById("corr-auto-lease")).workspacePath,
          );
          assert.strictEqual(
            (yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`).length,
            0,
          );
          const borrowed = dispatcher.makeInterpreterStepHook({
            ...hookOptions,
            leasePort: {
              ...leases,
              getActiveLease: () =>
                Effect.succeedSome({
                  projectId: "proj-glue-1",
                  requestId: "req-auto-lease",
                  runId: "another-run",
                } as never),
            },
          });
          assert.include((yield* Effect.flip(borrowed(context))).message, "another worker");
          assert.deepStrictEqual(NodeFS.readdirSync(worktreeRoot), []);
          const lostBeforeCheckout = dispatcher.makeInterpreterStepHook({
            ...hookOptions,
            worktreeCoordinator: {
              ...worktreeCoord,
              prepareSession: (input) =>
                leases
                  .revokeForWorker(WorkerId.make("worker:local-coordinator"))
                  .pipe(Effect.orDie, Effect.andThen(worktreeCoord.prepareSession(input))),
            },
          });
          assert.isTrue(yield* Effect.isFailure(lostBeforeCheckout(context)));
          assert.deepStrictEqual(NodeFS.readdirSync(worktreeRoot), []);
          assert.isNull(
            Option.getOrThrow(yield* store.getCorrelationById("corr-auto-lease")).workspacePath,
          );
          assert.strictEqual(
            (yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`).length,
            0,
          );
          yield* sql`UPDATE projects SET workspace_root='/moved' WHERE id='proj-glue-1'`;
          const moved = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)(context),
          );
          assert.include(moved.message, "changed project workspace binding");
          yield* sql`UPDATE projects SET workspace_root=${repoPath} WHERE id='proj-glue-1'`;
          const hook = dispatcher.makeInterpreterStepHook(hookOptions);
          for (const patch of [
            { workflowId: "another-workflow" },
            { workflowVersion: 2 },
            { workflowDigest: "b".repeat(64) },
          ]) {
            yield* store.updateCorrelation("corr-auto-lease", patch);
            const mismatch = yield* Effect.exit(hook(context));
            assert.strictEqual(launches, 0, JSON.stringify(patch));
            assert.isTrue(Exit.isFailure(mismatch));
            assert.deepStrictEqual(NodeFS.readdirSync(worktreeRoot), []);
            yield* store.updateCorrelation("corr-auto-lease", {
              workflowId: null,
              workflowVersion: null,
              workflowDigest: null,
            });
          }
          preflight = leases
            .revokeForWorker(WorkerId.make("worker:local-coordinator"))
            .pipe(Effect.orDie, Effect.asVoid);
          assert.include((yield* Effect.flip(hook(context))).message, "workspace_not_leased");
          assert.strictEqual(launches, 0);
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          // A saved path or resolver cannot stand in for live ownership of the checkout.
          const redirected = dispatcher.makeInterpreterStepHook({
            ...hookOptions,
            resolveWorkspacePath: () => Effect.succeed(repoPath),
          });
          assert.include((yield* Effect.flip(redirected(context))).message, "workspace_not_leased");
          const saved = Option.getOrThrow(yield* store.getCorrelationById("corr-auto-lease"));
          const marker = NodePath.join(
            git(saved.workspacePath!, ["rev-parse", "--absolute-git-dir"]),
            "factory-session",
          );
          NodeFS.writeFileSync(marker, "unrelated-session");
          const invalidOwner = yield* Effect.flip(
            dispatcher.makeInterpreterStepHook(hookOptions)(context),
          );
          assert.include(invalidOwner.message, "ownership");
          assert.strictEqual(
            (yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`).length,
            0,
          );
          NodeFS.writeFileSync(marker, saved.correlationId);
          preflight = Effect.sync(() => NodeFS.writeFileSync(marker, "replaced-at-preflight"));
          const replaced = yield* Effect.exit(hook(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(replaced));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          NodeFS.writeFileSync(marker, saved.correlationId);
          preflight = Effect.void;
          checkingLaunch = false;
          const revokedAtLaunch = dispatcher.makeInterpreterStepHook({
            ...hookOptions,
            workerRegistry: {
              ...workers,
              getWorker: (id) =>
                workers
                  .getWorker(id)
                  .pipe(
                    Effect.tap(() =>
                      checkingLaunch ? leases.revokeForWorker(id).pipe(Effect.orDie) : Effect.void,
                    ),
                  ),
            },
          });
          const revoked = yield* Effect.exit(revokedAtLaunch(context));
          assert.strictEqual(launches, 0, "lease revoked while checking worker capabilities");
          assert.isTrue(Exit.isFailure(revoked));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          preflight = store
            .updateCorrelation(saved.correlationId, { intentRevision: 1 })
            .pipe(Effect.orDie, Effect.asVoid);
          const superseded = yield* Effect.exit(hook(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(superseded));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          for (const status of [
            "cancelled",
            "budget_exceeded",
            "failed",
            "timed_out",
            "superseded",
          ]) {
            preflight = store
              .updateCorrelation(saved.correlationId, { status })
              .pipe(Effect.orDie, Effect.asVoid);
            const stopped = yield* Effect.exit(hook(context));
            assert.strictEqual(launches, 0, status);
            assert.isTrue(Exit.isFailure(stopped));
            assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
            yield* store.updateCorrelation(saved.correlationId, { status: "running" });
          }
          preflight = store
            .updateCorrelation(saved.correlationId, { workspacePath: null })
            .pipe(Effect.orDie, Effect.asVoid);
          const detachedDuringAdmission = yield* Effect.exit(hook(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(detachedDuringAdmission));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* store.updateCorrelation(saved.correlationId, {
            workspacePath: saved.workspacePath,
          });
          for (const patch of [
            { baseBranch: "release" },
            { worktreeRoot: "/moved" },
            { repo: "other/project" },
            { outerRunId: "replacement" },
            { workflowId: "another-workflow" },
            { workflowVersion: 2 },
          ]) {
            preflight = store
              .updateCorrelation(saved.correlationId, patch)
              .pipe(Effect.orDie, Effect.asVoid);
            const changed = yield* Effect.exit(hook(context));
            assert.strictEqual(launches, 0, JSON.stringify(patch));
            assert.isTrue(Exit.isFailure(changed));
            assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
            yield* store.updateCorrelation(saved.correlationId, {
              baseBranch: saved.baseBranch,
              worktreeRoot: saved.worktreeRoot,
              repo: saved.repo,
              outerRunId: saved.outerRunId,
              workflowId: saved.workflowId,
              workflowVersion: saved.workflowVersion,
            });
          }
          preflight = sql`UPDATE projects SET workspace_root='/moved' WHERE id='proj-glue-1'`.pipe(
            Effect.orDie,
            Effect.asVoid,
          );
          const movedDuringAdmission = yield* Effect.exit(hook(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(movedDuringAdmission));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* sql`UPDATE projects SET workspace_root=${repoPath} WHERE id='proj-glue-1'`;
          preflight = sql`UPDATE factory_fleet_workers SET capabilities_json='[]'
            WHERE worker_id='worker:local-coordinator'`.pipe(Effect.orDie, Effect.asVoid);
          const lostCapability = yield* Effect.exit(hook(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(lostCapability));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* sql`UPDATE factory_fleet_workers SET capabilities_json='["headless.build"]'
            WHERE worker_id='worker:local-coordinator'`;
          preflight = sql`UPDATE factory_fleet_workers SET health_note='health:sleep'
            WHERE worker_id='worker:local-coordinator'`.pipe(Effect.orDie, Effect.asVoid);
          const asleep = yield* Effect.exit(hook(context));
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(asleep));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* sql`UPDATE factory_fleet_workers SET health_note=NULL
            WHERE worker_id='worker:local-coordinator'`;
          // Paused in Fleet (draining): a clear refusal before any launch, never a wait.
          yield* sql`UPDATE factory_fleet_workers SET status='draining'
            WHERE worker_id='worker:local-coordinator'`;
          const paused = yield* Effect.flip(hook(context));
          assert.strictEqual(paused.message, LOCAL_COORDINATOR_PAUSED);
          assert.isFalse(isStepFailed(paused));
          assert.strictEqual(launches, 0);
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* sql`UPDATE factory_fleet_workers SET status='active'
            WHERE worker_id='worker:local-coordinator'`;
          const pm = {
            actorId: SteeringAuthorId.make("author"),
            projectId: ProjectId.make("proj-glue-1"),
            role: "pm" as const,
          };
          const threadId = FactoryRequestId.make(saved.requestId);
          yield* projectRoles.service.bindRequestProject(threadId, pm.projectId);
          yield* projectRoles.service.setRole(pm);
          yield* sql`CREATE TABLE orchestration_v2_projection_threads
            (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
            (${threadId}, ${pm.projectId}, NULL, json_object('lineage',json_object('rootThreadId',${threadId})))`;
          yield* store.updateCorrelation(saved.correlationId, {
            pmActorId: pm.actorId,
            pmThreadId: threadId,
            specId: "spec",
            criteriaHash: "a".repeat(64),
          });
          const approved = {
            ...context,
            input: {
              ...context.input,
              requestId: threadId,
              pmThreadId: threadId,
              pmActorId: pm.actorId,
              specId: "spec",
              criteriaHash: "a".repeat(64),
              intentRevision: 1,
            },
          };
          preflight = projectRoles.service.revokeRole(pm).pipe(Effect.orDie, Effect.asVoid);
          assert.isTrue(yield* Effect.isFailure(hook(approved)));
          assert.strictEqual(launches, 0);
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* projectRoles.service.setRole(pm);
          preflight = sql`UPDATE orchestration_v2_projection_threads SET deleted_at='removed'`.pipe(
            Effect.orDie,
            Effect.asVoid,
          );
          assert.isTrue(yield* Effect.isFailure(hook(approved)));
          yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL`;
          yield* runFactoryMigrations();
          yield* sql`INSERT INTO factory_requests (request_id, intent_revision, created_at)
            VALUES (${threadId}, 1, 1)`;
          preflight = sql`INSERT INTO factory_stock_threads (thread_id, refused_at)
            VALUES (${threadId}, 1)`.pipe(Effect.orDie, Effect.asVoid);
          const stockRoot = yield* Effect.result(hook(approved));
          assert.strictEqual(launches, 0);
          assert.isTrue(
            stockRoot._tag === "Failure" &&
              stockRoot.failure.message.includes("project access changed"),
          );
          assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
          yield* sql`DELETE FROM factory_stock_threads WHERE thread_id=${threadId}`;
          beforeLaunch =
            sql`UPDATE factory_requests SET intent_revision=2 WHERE request_id=${threadId}`.pipe(
              Effect.orDie,
              Effect.asVoid,
            );
          preflight = Effect.void;
          const revised = yield* Effect.result(hook(approved));
          assert.strictEqual(launches, 0, "Material steering changed the request before launch");
          assert.isTrue(
            revised._tag === "Failure" &&
              revised.failure.message.includes("specification has changed"),
          );
          assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
          beforeLaunch = Effect.void;
          yield* sql`UPDATE factory_requests SET intent_revision=1 WHERE request_id=${threadId}`;
          for (const changed of [
            { selectedWorkflowSha: "owner-selected" },
            { intentRevision: 0 },
            { pmActorId: "other" },
            { criteriaHash: "b".repeat(64) },
            { specId: "old" },
          ]) {
            const blocked = yield* Effect.flip(
              hook({ ...approved, input: { ...approved.input, ...changed } }),
            );
            assert.include(
              blocked.message,
              "selectedWorkflowSha" in changed || "pmActorId" in changed
                ? "project access changed"
                : "specification has changed",
            );
          }
          assert.strictEqual(launches, 0);
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          const wrongRequest = yield* Effect.exit(
            hook({ ...approved, requestId: FactoryRequestId.make("sibling") }),
          );
          assert.strictEqual(launches, 0);
          assert.isTrue(Exit.isFailure(wrongRequest));
          assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
          yield* runFactoryPluginMigrations();
          const legacy = yield* Effect.result(
            hook({
              ...approved,
              input: {
                ...approved.input,
                acceptedCriteria: [{ platform: "ios", title: "Display the approved banner" }],
              },
            }).pipe(
              Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
            ),
          );
          assert.strictEqual(launches, 0, "The frozen criterion requires iOS verification");
          assert.isEmpty(charges);
          assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
          if (legacy._tag !== "Failure") return assert.fail("Expected a verifier hold");
          assert.instanceOf(legacy.failure, ProviderMeteredDispatcher.VerifierSetupHold);
          assert.strictEqual(legacy.failure.verifierHold.mobileVerifierPlatform, "ios");
          let unavailable = false;
          let pauseProbe = Effect.void;
          const mobile = (platforms: string[], enabled = true) =>
            hook({ ...approved, input: { ...approved.input, targetPlatforms: platforms } }).pipe(
              Effect.provideService(PhoneCheck, (preset) =>
                Effect.suspend(() =>
                  unavailable
                    ? Effect.as(
                        pauseProbe,
                        preset.platform === "ios" ? ("wda" as const) : ("adb" as const),
                      )
                    : Effect.succeed(null),
                ),
              ),
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromUnknown({
                  T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
                  T3CODE_FACTORY_IOS_VERIFIER: enabled ? "1" : "0",
                  T3CODE_FACTORY_ANDROID_VERIFIER: enabled ? "1" : "0",
                }),
              ),
            );
          yield* sql`INSERT INTO factory_plugins VALUES ('factory.project.products','1','harness','[]','[]','{}',1)`;
          yield* sql`INSERT INTO factory_plugin_project_bindings
            (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms)
            VALUES (${pm.projectId},'factory.project.products',1,'{"choice":"phone"}','{}',1)`;
          const web = yield* Effect.flip(mobile(["web"]));
          assert.instanceOf(web, ProviderMeteredDispatcher.VerifierSetupHold);
          assert.strictEqual(web.verifierHold?.webVerifierHold, "missing");
          assert.strictEqual(launches, 0, "A phone project still needs its approved web check");
          assert.isEmpty(charges);
          assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
          for (const platform of ["ios", "android"] as const) {
            const held = (reason: "server" | "missing" | "invalid" | "disabled" | "unavailable") =>
              Effect.gen(function* () {
                const outcome = yield* Effect.result(mobile([platform], reason !== "server"));
                assert.strictEqual(launches, 0, platform);
                assert.isEmpty(charges);
                assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
                if (outcome._tag !== "Failure") return assert.fail("Expected a verifier hold");
                assert.instanceOf(outcome.failure, ProviderMeteredDispatcher.VerifierSetupHold);
                assert.deepInclude(outcome.failure.verifierHold, {
                  mobileVerifierPlatform: platform,
                  mobileVerifierHold: reason,
                  reason: reason === "server" ? "plugin_disabled" : "invalid_input",
                });
                assert.include(outcome.failure.message.toLowerCase(), platform);
              });
            yield* held("server");
            yield* held("missing");
            const name = "factory.verifier." + platform;
            yield* sql`INSERT INTO factory_plugins VALUES (${name},'1.0.0','verifier','[]','[]','{}',1)`;
            yield* sql`INSERT INTO factory_plugin_project_bindings
              (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms)
              VALUES (${pm.projectId},${name},1,'{}','{}',1)`;
            yield* held("invalid");
            const preset = {
              platform,
              schemaVersion: 1,
              presetId: "fixture",
              appLinkSchemes: ["checkout"],
              accountProvider: { mode: "none" },
              login: { mode: "none" },
              ...(platform === "ios"
                ? {
                    buildCommand: "xcodebuild -sdk iphonesimulator",
                    bundleId: "com.example.app",
                    simulatorUdid: "SIM-UDID-FIXTURE",
                  }
                : { buildCommand: "./gradlew assembleRelease", packageName: "com.example.app" }),
            };
            yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify(preset)},
              enabled=0 WHERE plugin_name=${name}`;
            yield* held("disabled");
            yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE plugin_name=${name}`;
            unavailable = true;
            yield* held("unavailable");
            unavailable = false;
            beforeLaunch = Effect.sync(() => {
              unavailable = true;
            });
            const checking = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            pauseProbe = Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            );
            const launching = yield* Effect.forkChild(held("unavailable"));
            yield* Deferred.await(checking);
            const write = yield* Effect.forkChild(
              sql`UPDATE factory_execution_correlations SET correlation_id=correlation_id
                    WHERE correlation_id='corr-auto-lease' RETURNING correlation_id`.pipe(
                Effect.timeoutOption("1 second"),
              ),
            );
            yield* TestClock.adjust("1 second");
            const written = yield* Fiber.join(write);
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(launching);
            assert.deepStrictEqual(
              Option.getOrNull(written),
              [{ correlation_id: "corr-auto-lease" }],
              "Other ledger writes must complete while the launch probe is waiting",
            );
            pauseProbe = Effect.void;
            beforeLaunch = Effect.void;
            unavailable = false;
            preflight =
              sql`UPDATE factory_plugin_project_bindings SET enabled=0 WHERE plugin_name=${name}`.pipe(
                Effect.orDie,
                Effect.asVoid,
              );
            yield* held("disabled");
            beforeLaunch = preflight;
            preflight = Effect.void;
            yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE plugin_name=${name}`;
            yield* held("disabled");
            beforeLaunch = Effect.void;
            yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE plugin_name=${name}`;
          }
          const build = WorkflowNodeId.make("build-web");
          const interpreter = Layer.mock(WorkflowInterpreterPort, {
            getRunNodePin: () => Effect.succeedNone,
            resumeRun: (runId) =>
              mobile(["ios", "android"]).pipe(
                Effect.as({
                  runId,
                  pin: {
                    runId,
                    projectId: pm.projectId,
                    workflowId: WorkflowDefId.make("wf-glue"),
                    version: 1,
                    canonicalSha256: Sha256Hex.make("b".repeat(64)),
                    pinnedTemplates: {},
                    nodeIds: [build],
                    pinnedAtMs: 1,
                  },
                  status: "waiting_approval" as const,
                  currentNodeId: null,
                  completedNodeIds: [build],
                  idempotencyKey: "approved",
                  startedAtMs: 1,
                  updatedAtMs: 2,
                  failureReason: null,
                }),
              ),
          });
          const resumeWithLimit = (maxAttempts: number) =>
            Effect.flatMap(ApprovalResume.DurableApprovalResumeService, (service) =>
              service.processPendingWakeups({ maxAttempts, nowMs: 80_000 }),
            ).pipe(Effect.provide(ApprovalResume.layer.pipe(Layer.provide(interpreter))));
          const resume = resumeWithLimit(3);
          yield* store.enqueueApprovalWakeup({
            correlationId: saved.correlationId,
            interpretedRunId: context.runId,
            decisionId: "approve-build",
            gateId: "before-build",
            intentRevision: 1,
          });
          budgetState.allowed = false;
          for (let i = 0; i < 4; i++) yield* resume;
          const waiting = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.strictEqual(launches, 0);
          assert.isEmpty(charges);
          assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
          assert.strictEqual(waiting.attemptCount, 0);
          assert.strictEqual(waiting.status, "pending");
          assert.isTrue(waiting.lastError?.endsWith(" [budget_cap_reached]."));
          budgetState.allowed = true;
          yield* runFactorySteeringMigrations();
          beforeLaunch = sql`INSERT INTO factory_steering_control_changes
            (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('freeze','open','pm','owner','now','pause')`.pipe(Effect.orDie, Effect.asVoid);
          yield* resume;
          const frozen = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.strictEqual(launches, 0);
          assert.isEmpty(charges);
          assert.isEmpty(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`);
          assert.deepEqual([frozen.status, frozen.attemptCount], ["pending", 0]);
          assert.include(frozen.lastError, FACTORY_FROZEN);
          assert.isEmpty(yield* resume);
          beforeLaunch = Effect.void;
          yield* sql`INSERT INTO factory_steering_control_changes
            (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('open','freeze','pm','owner','later','resume')`;
          // The worker died after acceptance on its last claim, before saving the hold.
          yield* runInterpreterMigrations();
          yield* sql`INSERT INTO factory_interpreter_runs
            (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
             definition_snapshot_json,input_json,idempotency_key,status,current_node_id,
             completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
            VALUES (${context.runId},${pm.projectId},'wf-glue',1,${"b".repeat(64)},'{}','["build-web"]',
              '{}','{}','approved','running',${build},'[]','{}',1,1,2)`;
          const claimed = yield* store.claimPendingWakeups({
            claimerId: "lost-after-acceptance",
            nowMs: 1,
            maxAttempts: 1,
          });
          assert.strictEqual(claimed[0]?.decisionId, "approve-build");
          yield* Effect.flip(mobile(["ios", "android"]));
          assert.strictEqual(launches, 1);
          assert.lengthOf(yield* resumeWithLimit(1), 1);
          for (let i = 0; i < 4; i++) yield* resume;
          const running = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.strictEqual(launches, 1);
          assert.isEmpty(charges);
          assert.deepEqual([running.status, running.attemptCount], ["pending", 0]);
          assert.include(running.lastError, "Reconcile this dispatch");
          observedTurnId = "another-turn";
          assert.strictEqual((yield* resumeWithLimit(1))[0]?.status, "failed");
          const mismatched = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.deepEqual([mismatched.status, mismatched.attemptCount], ["pending", 0]);
          assert.include(mismatched.lastError, "Reconcile this dispatch");
          assert.strictEqual(launches, 1);
          assert.isEmpty(charges);
          observedTurnId = built.turnId;
          yield* sql`CREATE TRIGGER delay_settlement BEFORE UPDATE OF settled_at_ms ON factory_dispatch_outbox
            BEGIN SELECT RAISE(ABORT, 'private settlement failure'); END`;
          assert.strictEqual((yield* resumeWithLimit(1))[0]?.status, "failed");
          const unsettled = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.deepEqual([unsettled.status, unsettled.attemptCount], ["pending", 0]);
          assert.include(unsettled.lastError, "Reconcile this dispatch");
          assert.notInclude(unsettled.lastError, "private settlement failure");
          assert.strictEqual(launches, 1);
          assert.isEmpty(charges);
          yield* sql`DROP TRIGGER delay_settlement`;
          yield* sql`CREATE TRIGGER delay_debit BEFORE UPDATE OF debit_pending ON factory_dispatch_outbox
            WHEN OLD.debit_pending=1 AND NEW.debit_pending=0
            BEGIN SELECT RAISE(ABORT, 'debit unavailable'); END`;
          for (let i = 0; i < 4; i++) yield* resume;
          const unpaid = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.strictEqual(launches, 1);
          assert.isEmpty(charges);
          assert.deepEqual([unpaid.status, unpaid.attemptCount], ["pending", 0]);
          assert.include(unpaid.lastError, "Pending budget debit");
          yield* sql`DROP TRIGGER delay_debit`;
          yield* sql`CREATE TRIGGER revoke_at_debit AFTER UPDATE OF debit_pending ON factory_dispatch_outbox
            WHEN OLD.debit_pending=1 AND NEW.debit_pending=0
            BEGIN UPDATE factory_fleet_leases SET active=0, revoked_at_ms=1
              WHERE request_id=NEW.request_id AND active=1; END`;
          assert.strictEqual((yield* resumeWithLimit(1))[0]?.status, "failed");
          const debited = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.deepEqual([debited.status, debited.attemptCount], ["pending", 0]);
          assert.strictEqual(launches, 1);
          assert.lengthOf(charges, 1);
          assert.isEmpty(yield* sql`SELECT candidate_id FROM factory_candidate_manifests`);
          yield* sql`DROP TRIGGER revoke_at_debit`;
          yield* sql`ALTER TABLE factory_candidate_manifests RENAME TO unavailable_candidates`;
          assert.strictEqual((yield* resumeWithLimit(1))[0]?.status, "failed");
          const unreadable = Option.getOrThrow(yield* store.getWakeupByDecisionId("approve-build"));
          assert.deepEqual([unreadable.status, unreadable.attemptCount], ["pending", 0]);
          assert.strictEqual(launches, 1);
          assert.lengthOf(charges, 1);
          yield* sql`ALTER TABLE unavailable_candidates RENAME TO factory_candidate_manifests`;
          yield* sql`CREATE TRIGGER lose_candidate_lease BEFORE INSERT ON factory_candidate_manifests
            BEGIN UPDATE factory_fleet_leases SET active=0, revoked_at_ms=1 WHERE lease_id=NEW.lease_id; END`;
          assert.strictEqual((yield* resumeWithLimit(1))[0]?.status, "failed");
          const pendingSave = Option.getOrThrow(
            yield* store.getWakeupByDecisionId("approve-build"),
          );
          assert.deepEqual([pendingSave.status, pendingSave.attemptCount], ["pending", 0]);
          assert.include(pendingSave.lastError, "Reconcile the existing run");
          assert.strictEqual(launches, 1);
          assert.lengthOf(charges, 1);
          assert.isTrue(
            Option.isNone(yield* store.getLatestCandidateManifest(saved.correlationId)),
          );
          assert.lengthOf(yield* sql`SELECT candidate_id FROM factory_candidate_jobs`, 0);
          yield* sql`DROP TRIGGER lose_candidate_lease`;
          assert.strictEqual((yield* resumeWithLimit(1))[0]?.status, "completed");
          assert.isEmpty(yield* resume);
          yield* mobile(["ios", "android"]);
          assert.strictEqual(launches, 1);
          assert.lengthOf(charges, 1);
          assert.strictEqual(
            (yield* sql`SELECT candidate_id FROM factory_candidate_jobs`).length,
            1,
          );

          // Glue 2 & N-3: the request has mobile criteria, so the manifest id binds the commit.
          const manifestOpt = yield* store.getLatestCandidateManifest("corr-auto-lease");
          assert.isTrue(Option.isSome(manifestOpt));
          if (Option.isSome(manifestOpt)) {
            const { buildId, headSha } = manifestOpt.value;
            assert.match(buildId, new RegExp(`^build:${headSha.slice(0, 12)}:[0-9a-f]{12}$`));
          }

          if (Option.isSome(manifestOpt)) {
            const candidate = manifestOpt.value;
            const live = NodePath.join(candidate.workspacePath, "index.html");
            const previous = NodeFS.readFileSync(live);
            try {
              NodeFS.writeFileSync(live, "uncommitted decoy");
              const input = yield* reviewInput(repoPath, candidate, context.input);
              assert.isString(input);
              assert.include(input, "Display the approved banner");
              const review = yield* reviewInput(repoPath, candidate, {
                ...context.input,
                reviewCorrection: { note: "Change the title" },
              });
              assert.isString(review);
              assert.include(review, 'Reviewer’s words: "Change the title"');
              assert.include(review, "Review this change as part of the requested scope");
              assert.include(input, "index.html");
              assert.isUndefined(
                yield* reviewInput(
                  repoPath,
                  { ...candidate, baseSha: "0".repeat(40) },
                  context.input,
                ),
              );
              assert.notInclude(input, "uncommitted decoy");
              assert.isNull(
                yield* reviewInput(repoPath, candidate, { acceptedCriteria: ["x".repeat(65536)] }),
              );
            } finally {
              NodeFS.writeFileSync(live, previous);
            }
            assert.deepStrictEqual(
              yield* store.getLatestCandidateManifest("corr-auto-lease"),
              manifestOpt,
            );
          }
          // Glue 2: Auto-acquired lease was cleanly released after finalization!
          const activeAfter = yield* leases.listLeases({
            projectId: ProjectId.make("proj-glue-1"),
            requestId: FactoryRequestId.make("req-auto-lease"),
            activeOnly: true,
          });
          assert.strictEqual(activeAfter.length, 0);

          // Losing the lease while an accepted turn runs leaves that turn for reconciliation.
          const accepted = yield* Deferred.make<void>();
          afterAcceptance = Deferred.succeed(accepted, undefined).pipe(
            Effect.andThen(Effect.never),
          );
          let fenceLost = false;
          const lostDuringTurn = yield* Effect.forkChild(
            Effect.flip(
              dispatcher.makeInterpreterStepHook({
                ...hookOptions,
                leasePort: {
                  ...leases,
                  verifyActiveFence: (input) =>
                    fenceLost
                      ? Effect.succeed({ valid: false, message: "Lease revoked." })
                      : leases.verifyActiveFence(input),
                },
              })({
                ...approved,
                node: {
                  ...(approved.node as Record<string, unknown>),
                  nodeId: "build-heartbeat",
                } as never,
              }),
            ),
          );
          yield* Effect.raceFirst(
            Deferred.await(accepted),
            Fiber.join(lostDuringTurn).pipe(
              Effect.flatMap((early) => Effect.die(`Failed before acceptance: ${early.message}`)),
            ),
          );
          fenceLost = true;
          yield* TestClock.adjust("11 seconds");
          const lost = yield* Fiber.join(lostDuringTurn);
          assert.strictEqual(launches, 2);
          assert.lengthOf(charges, 1);
          assert.strictEqual("dispatchHold" in lost ? lost.dispatchHold : null, "reconciling");
          assert.deepStrictEqual(
            yield* sql`SELECT status, turn_id FROM factory_dispatch_outbox
              WHERE step_id='build-heartbeat'`,
            [{ status: "dispatched", turn_id: `${built.turnId}:build-heartbeat` }],
          );

          // A run restarted after a failure builds in its own checkout, never the failed run's.
          const failedBuild = Option.getOrThrow(
            yield* store.getLatestCandidateManifest(saved.correlationId),
          );
          yield* leases.revokeForWorker(WorkerId.make("worker:local-coordinator"));
          yield* store.updateCorrelation(saved.correlationId, {
            ...WorktreeSessionCoordinator.restartWorkspaceBinding(
              saved.correlationId,
              "outer-restart",
            ),
            outerRunId: "outer-restart",
            interpretedRunId: "run-restart",
            status: "running",
          });
          afterAcceptance = undefined;
          yield* Effect.exit(hook({ ...approved, runId: "run-restart" as never }));
          const restarted = workspaces.get("run-restart:build-web");
          assert.isDefined(restarted);
          assert.notStrictEqual(restarted, failedBuild.workspacePath);
          assert.notInclude(
            git(restarted!, ["log", "--format=%H"]).split("\n"),
            failedBuild.headSha,
          );
          assert.isTrue(NodeFS.existsSync(failedBuild.workspacePath));

          // A refusal no retry can fix ends the step, so the request fails instead of retrying.
          yield* store.updateCorrelation(saved.correlationId, {
            ...WorktreeSessionCoordinator.restartWorkspaceBinding(
              saved.correlationId,
              "outer-unpriced",
            ),
            outerRunId: "outer-unpriced",
            interpretedRunId: "run-unpriced",
            status: "running",
          });
          const launchesBefore = launches;
          const unpriced = yield* Effect.flip(
            hook({
              ...approved,
              runId: "run-unpriced" as never,
              node: {
                ...(approved.node as object),
                extensions: {
                  ...(approved.node as { readonly extensions: object }).extensions,
                  model: "gpt-50",
                },
              } as never,
            }),
          );
          assert.isTrue(isStepFailed(unpriced), unpriced.message);
          // The owner reads this; the code stays at the end for logs.
          assert.match(
            unpriced.message,
            /^Step "[^"]+" stopped: Factory has no price for the codex model "gpt-50", so it sent no turn and charged nothing\. Ask the server administrator to choose a model with a known price, then start again\. \(code pricing_unknown\)$/,
          );
          assert.strictEqual(launches, launchesBefore);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              sqlite,
              ledger,
              workerRegistry,
              leaseStore,
              worktree,
              budgetLayer,
              transportLayer,
              dispLayer,
              memory,
            ),
          ),
        );
      }),
  );
});

it.effect("refuses a disallowed review before creating a budget reservation", () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const state: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
  const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
    preflight: () =>
      Effect.fail(
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "invalid_input",
          message: "Review route unavailable.",
        }),
      ),
    dispatchTurn: () => Effect.die("Rejected review reached provider"),
  });
  const layer = ProviderMeteredDispatcher.layer.pipe(
    Layer.provide(Layer.mergeAll(ledger, makeMockBudgetLayer(state), transport)),
  );
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
    const result = yield* Effect.flip(
      dispatcher.dispatchStep({
        correlationId: "corr",
        projectId: ProjectId.make("alpha"),
        requestId: FactoryRequestId.make("req"),
        nodeId: "review",
        stepId: "review",
        attemptId: "one",
        providerFamily: "codex",
        model: "gpt-5.3-codex",
        role: "reviewer",
        prompt: "Review",
        outputSchema: OutputSchema,
      }),
    );
    assert.strictEqual(result.reason, "provider_failed");
    const sql = yield* SqlClient.SqlClient;
    assert.lengthOf(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`, 0);
    assert.lengthOf(state.recorded, 0);
  }).pipe(Effect.provide(Layer.mergeAll(sqlite, layer)));
});

it.effect("says whether a provider failure could have been charged", () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const state: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
  let launched: "refused" | "failed" | "never ran" = "refused";
  const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
    dispatchTurn: () =>
      launched === "never ran"
        ? Effect.succeed({
            threadId: "t3",
            turnId: "u3",
            text: "",
            status: "failed" as const,
            errorMessage: "Remote review did not run (snapshot_missing). Nothing was charged.",
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cachedInputTokens: 0,
              cancelledBeforePickup: true as const,
            },
          })
        : launched === "failed"
          ? Effect.succeed({
              threadId: "t1",
              turnId: "u1",
              text: "",
              status: "failed" as const,
              errorMessage: "Rate limit reached.",
              usage: { inputTokens: 12, outputTokens: 0, cachedInputTokens: 0 },
            })
          : Effect.fail(
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "invalid_input",
                rejectedBeforeLaunch: "provider_failed",
                message: "Member provider could not be verified.",
              }),
            ),
  });
  const layer = ProviderMeteredDispatcher.layer.pipe(
    Layer.provide(Layer.mergeAll(ledger, makeMockBudgetLayer(state), transport)),
  );
  const step = (attemptId: string) => ({
    correlationId: "corr",
    projectId: ProjectId.make("alpha"),
    requestId: FactoryRequestId.make("req"),
    nodeId: "build",
    stepId: "build",
    attemptId,
    providerFamily: "codex" as const,
    model: "gpt-5.3-codex",
    prompt: "Build",
  });
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
    const refused = yield* Effect.flip(dispatcher.dispatchStep(step("one")));
    assert.strictEqual(refused.reason, "provider_failed");
    assert.include(refused.message, "Member provider could not be verified.");
    assert.include(refused.message, "No turn was sent, so nothing was charged.");

    launched = "failed";
    const failed = yield* Effect.flip(dispatcher.dispatchStep(step("two")));
    assert.strictEqual(failed.reason, "provider_failed");
    assert.include(
      failed.message,
      "The provider turn failed after it was sent: Rate limit reached.",
    );
    assert.include(failed.message, "It may have been charged");
    assert.include(
      failed.message,
      "If the error was temporary, such as a rate limit or outage, try starting again.",
    );
    assert.isTrue(
      failed.message.endsWith(
        "Otherwise check the provider in Settings → Providers, then start again.",
      ),
    );

    const charged = state.recorded.length;
    launched = "never ran";
    const skipped = yield* Effect.flip(dispatcher.dispatchStep(step("three")));
    assert.strictEqual(skipped.reason, "provider_failed");
    assert.include(
      skipped.message,
      "Remote review did not run (snapshot_missing). Nothing was charged.",
    );
    assert.notInclude(skipped.message, "may have been charged");
    assert.strictEqual(state.recorded.length, charged);
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* sql`SELECT status, cost_usd, debit_pending FROM factory_dispatch_outbox WHERE turn_id = 'u3'`,
      [{ status: "failed", cost_usd: 0, debit_pending: 0 }],
    );
  }).pipe(Effect.provide(Layer.mergeAll(sqlite, layer)));
});

it.effect("tells the owner in plain words what stopped a step and what to fix", () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const state: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
  let turn = 0;
  let mode: "interrupted" | "restart" | "limit" | "lost question" | "bad output" = "interrupted";
  const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
    dispatchTurn: () =>
      Effect.sync(() => {
        turn += 1;
        return {
          threadId: "t",
          turnId: `u${turn}`,
          text: mode === "bad output" ? "not json" : "",
          status: mode === "bad output" ? ("completed" as const) : ("interrupted" as const),
          ...(mode === "limit"
            ? { errorMessage: "Factory restarted too often and stopped trying to continue" }
            : mode === "restart"
              ? {
                  errorMessage:
                    "the server restarted during this turn, and its continuation was stopped",
                }
              : mode === "lost question"
                ? { errorMessage: BUILDER_QUESTION_LOST }
                : {}),
          usage: { inputTokens: 5, outputTokens: 1, cachedInputTokens: 0 },
        };
      }),
  });
  const layer = ProviderMeteredDispatcher.layer.pipe(
    Layer.provide(Layer.mergeAll(ledger, makeMockBudgetLayer(state), transport)),
  );
  const step = (attemptId: string, change: object = {}) => ({
    correlationId: "corr",
    projectId: ProjectId.make("alpha"),
    requestId: FactoryRequestId.make("req"),
    nodeId: "build",
    stepId: "build",
    attemptId,
    providerFamily: "codex" as const,
    model: "gpt-5.3-codex",
    prompt: "Build",
    ...change,
  });
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
    const unsupported = yield* Effect.flip(
      dispatcher.dispatchStep(step("one", { providerFamily: "cursor" as never })),
    );
    assert.match(
      unsupported.message,
      /^Factory cannot run steps on "cursor"\. Ask the server administrator to choose one of: .+, then start again\.$/,
    );
    const unpriced = yield* Effect.flip(dispatcher.dispatchStep(step("two", { model: "gpt-50" })));
    assert.strictEqual(
      unpriced.message,
      'Factory has no price for the codex model "gpt-50", so it sent no turn and charged nothing. Ask the server administrator to choose a model with a known price, then start again.',
    );
    const interrupted = yield* Effect.flip(dispatcher.dispatchStep(step("three")));
    assert.strictEqual(
      interrupted.message,
      "The provider turn was stopped before it finished. Its recorded usage is kept. Start again when you are ready.",
    );
    mode = "restart";
    const restarted = yield* Effect.flip(dispatcher.dispatchStep(step("five")));
    assert.strictEqual(
      restarted.message,
      "The provider turn was stopped before it finished: the server restarted during this turn, and its continuation was stopped. Its recorded usage is kept. Start again when you are ready.",
    );
    mode = "limit";
    const limit = yield* Effect.flip(dispatcher.dispatchStep(step("limit")));
    assert.include(
      limit.message,
      "Factory restarted too often and stopped trying to continue. Estimated cost kept for this step: $0.",
    );
    assert.include(limit.message, "Starting again costs another turn.");
    mode = "lost question";
    const lost = yield* Effect.flip(dispatcher.dispatchStep(step("lost")));
    assert.strictEqual(
      lost.message,
      "The server went down while the builder waited for an answer, so this build stopped. Start it again to get a new question. Its recorded usage is kept.",
    );
    mode = "bad output";
    const charged = state.recorded.length;
    const malformed = yield* Effect.flip(
      dispatcher.dispatchStep(step("four", { outputSchema: OutputSchema })),
    );
    assert.strictEqual(malformed.reason, "output_contract_failed");
    assert.strictEqual(state.recorded.length, charged + 2);
    assert.match(
      malformed.message,
      /^The agent's answer still did not match the step's required format after one correction \(.+\)\. Both turns are charged\. Start again; if it keeps happening, make the step's output instructions clearer\.$/,
    );
  }).pipe(Effect.provide(Layer.mergeAll(sqlite, layer)));
});

it.effect("passes a transport's plain reason for an unknown outcome to the owner", () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const state: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
  const reason =
    "Remote review stopped: its worker mac-1.local was removed while the turn was running, so Factory cannot tell what the turn used. A project owner can accept its estimated cost in Run detail, then start again. Starting again can cost a second time.";
  const lost = new ProviderMeteredDispatcher.AgentTurnTransportError({
    reason: "provider_error",
    message: reason,
    unresolvedReason: reason,
  });
  const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
    dispatchTurn: (req) => req.onAccepted!("t", "u").pipe(Effect.andThen(Effect.fail(lost))),
    readAcceptedTurn: () => Effect.fail(lost),
  });
  const layer = ProviderMeteredDispatcher.layer.pipe(
    Layer.provide(Layer.mergeAll(ledger, makeMockBudgetLayer(state), transport)),
  );
  const step = {
    correlationId: "corr",
    projectId: ProjectId.make("alpha"),
    requestId: FactoryRequestId.make("req"),
    nodeId: "build",
    stepId: "build",
    attemptId: "one",
    providerFamily: "codex" as const,
    model: "gpt-5.3-codex",
    prompt: "Build",
  };
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
    const first = yield* Effect.flip(dispatcher.dispatchStep(step));
    assert.strictEqual(first.reason, "outcome_unknown");
    assert.strictEqual(first.message, reason);
    // The step is retried later and reads the turn back: the reason holds.
    const again = yield* Effect.flip(dispatcher.dispatchStep(step));
    assert.strictEqual(again.reason, "outcome_unknown");
    assert.strictEqual(again.message, reason);
    assert.isEmpty(state.recorded);
  }).pipe(Effect.provide(Layer.mergeAll(sqlite, layer)));
});

it.effect(
  "sends nothing for a project whose builds are off, next to one whose builds are on",
  () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
    const state: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
    const sent: string[] = [];
    const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
      dispatchTurn: (request) =>
        Effect.sync(() => sent.push(request.projectId)).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "invalid_input",
                rejectedBeforeLaunch: "provider_failed",
                message: "Provider unavailable.",
              }),
            ),
          ),
        ),
    });
    const layer = ProviderMeteredDispatcher.layer.pipe(
      Layer.provide(Layer.mergeAll(ledger, makeMockBudgetLayer(state), transport)),
    );
    const dispatch = (projectId: string, attemptId = "one") =>
      Effect.flip(
        Effect.flatMap(ProviderMeteredDispatcher.ProviderMeteredDispatcher, (dispatcher) =>
          dispatcher.dispatchStep({
            correlationId: `corr-${projectId}`,
            projectId: ProjectId.make(projectId),
            requestId: FactoryRequestId.make(`req-${projectId}`),
            nodeId: "build",
            stepId: "build",
            attemptId,
            providerFamily: "codex",
            model: "gpt-5.3-codex",
            role: "builder",
            prompt: "Build",
            outputSchema: OutputSchema,
          }),
        ),
      );
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_builds_switches (scope, enabled, updated_by, updated_at_ms)
      VALUES ('server', 1, 'admin', 1), ('project:on', 1, 'owner', 1), ('project:off', 0, 'owner', 1)`;
      const off = yield* dispatch("off");
      assert.strictEqual(off.reason, "builds_disabled");
      assert.include(off.message, "switched off for this project");
      assert.strictEqual(ProviderMeteredDispatcher.stepRefusalOutcome(off.reason), "fail");
      assert.notStrictEqual((yield* dispatch("on")).reason, "builds_disabled");
      assert.deepStrictEqual(sent, ["on"]);
      // Withdrawing the server's permission stops every project.
      yield* sql`UPDATE factory_builds_switches SET enabled = 0 WHERE scope = 'server'`;
      assert.strictEqual((yield* dispatch("on", "two")).reason, "builds_disabled");
      assert.deepStrictEqual(sent, ["on"]);
    }).pipe(
      Effect.provide(Layer.mergeAll(sqlite, layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    );
  },
);

it.effect(
  "an authoring step stops for builds that are off, passes once on, and stops again",
  () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const shared = Layer.mergeAll(
      ExecutionLedgerStore.layer,
      BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
    ).pipe(Layer.provideMerge(sqlite));
    let launches = 0;
    const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
      dispatchTurn: () =>
        Effect.sync(() => launches++).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "invalid_input",
                rejectedBeforeLaunch: "provider_failed",
                message: "Provider unavailable.",
              }),
            ),
          ),
        ),
    });
    const projectId = ProjectId.make("project");
    const runId = "run";
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id, project_id, request_id, interpreted_run_id, created_at_ms, updated_at_ms)
      VALUES ('corr', ${projectId}, ${runId}, ${runId}, 0, 0)`;
      const hook = dispatcher.makeInterpreterStepHook({
        defaultProviderFamily: "claude",
        defaultModel: "claude-opus-5-5",
        resolveWorkspacePath: () => Effect.succeed(null),
      });
      const step = (nodeId: string) =>
        Effect.flip(
          hook({
            runId: runId as never,
            definition: { workflowId: "wf" as never, projectId } as never,
            node: { nodeId: nodeId as never, kind: "step", label: nodeId, extensions: {} } as never,
            pinnedTemplateVersion: null,
            input: {},
            outputs: {},
          }),
        );
      const off = yield* step("a");
      assert.instanceOf(off, StepFailed);
      assert.strictEqual(off.reason, "builds_disabled");
      assert.include(off.message, "not allowed on this server yet");
      yield* sql`INSERT INTO factory_builds_switches (scope, enabled, updated_by, updated_at_ms)
      VALUES ('server', 1, 'admin', 1), (${"project:" + projectId}, 1, 'owner', 1)`;
      // Past the switch, the step goes on to its workspace, which this test does not lease.
      assert.include((yield* step("b")).message, "workspace_not_leased");
      yield* sql`UPDATE factory_builds_switches SET enabled = 0 WHERE scope <> 'server'`;
      const again = yield* step("c");
      assert.instanceOf(again, StepFailed);
      assert.strictEqual(again.reason, "builds_disabled");
      assert.include(again.message, "switched off for this project");
      yield* sql`UPDATE factory_builds_switches SET enabled = 1`;
      const pinned = yield* step("d").pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" }),
        ),
      );
      assert.instanceOf(pinned, StepFailed);
      assert.strictEqual(pinned.reason, "builds_disabled");
      assert.include(pinned.message, "for every project by the server setting");
      // A switch that can't be read is a passing failure: the step may run again, not fail for good.
      yield* sql`ALTER TABLE factory_builds_switches RENAME COLUMN enabled TO unreadable`;
      const blip = yield* step("e");
      assert.instanceOf(blip, FactoryAuthoringError);
      assert.strictEqual(blip.reason, "store");
      assert.include(blip.message, "could not be checked");
      assert.strictEqual(launches, 0);
    }).pipe(
      Effect.provide(
        ProviderMeteredDispatcher.layer.pipe(Layer.provideMerge(Layer.mergeAll(shared, transport))),
      ),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    );
  },
);

const turnRecordTables = Effect.fn("turnRecordTables")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT PRIMARY KEY,
    thread_id TEXT, kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,
    thread_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, occurred_at TEXT, command_id TEXT, application_event_version INTEGER NOT NULL DEFAULT 1)`;
});
const manyQuestions = Array.from({ length: 40 }, (_, i) => [
  [10 + 30 * i, "ask", `q${i}`] as const,
  [30 + 30 * i, "answer", `q${i}`] as const,
]).flat();

type TurnEvent = readonly [
  second: number,
  event: "ask" | "ask async" | "answer" | "cancel" | "lose" | "subagent" | "subagent done",
  id: string,
];
it.effect.each<{
  readonly name: string;
  readonly limit?: number;
  readonly events: ReadonlyArray<TurnEvent>;
  readonly unreadableAt?: number;
  readonly finish?: number;
  readonly worked?: number;
  readonly stop?: number;
}>([
  {
    name: "answered after ten minutes, then finished",
    events: [
      [60, "ask", "q"],
      [660, "answer", "q"],
    ],
    finish: 800,
    worked: 200,
  },
  { name: "never answered", events: [[60, "ask", "q"]], stop: 1860 },
  {
    name: "never answered with a longer limit",
    limit: 3600,
    events: [[60, "ask", "q"]],
    stop: 1860,
  },
  { name: "many short questions", events: manyQuestions, stop: 880 },
  {
    name: "answered in the last second",
    events: [
      [60, "ask", "q"],
      [1859, "answer", "q"],
    ],
    stop: 2099,
  },
  {
    name: "asked late",
    events: [
      [290, "ask", "q"],
      [900, "answer", "q"],
    ],
    stop: 910,
  },
  {
    name: "a second question keeps the first one's deadline",
    events: [
      [60, "ask", "q"],
      [120, "ask", "other"],
      [200, "answer", "other"],
    ],
    stop: 1860,
  },
  {
    name: "cancelled question",
    events: [
      [60, "ask", "q"],
      [120, "cancel", "q"],
    ],
    stop: 360,
  },
  {
    name: "question lost with its session",
    events: [
      [60, "ask", "q"],
      [120, "lose", "q"],
    ],
    stop: 300,
  },
  { name: "question that does not block", events: [[60, "ask async", "q"]], stop: 300 },
  {
    name: "subagent still working",
    events: [
      [30, "subagent", "s"],
      [60, "ask", "q"],
    ],
    stop: 300,
  },
  {
    name: "subagent finished during the question",
    events: [
      [30, "subagent", "s"],
      [60, "ask", "q"],
      [100, "subagent done", "s"],
      [700, "answer", "q"],
    ],
    finish: 800,
    worked: 200,
  },
  { name: "unreadable questions", events: [[60, "ask", "q"]], unreadableAt: 100, stop: 300 },
])("a turn's clock leaves out the wait for an answer: $name", (turn) => {
  const { events, limit = 300 } = turn;
  let launches = 0;
  let stoppedAt: number | undefined;
  const recorded: MockBudgetState["recorded"] = [];
  const play = Effect.fnUntraced(function* () {
    const sql = yield* SqlClient.SqlClient;
    let second = 0;
    for (const [at, event, id] of events) {
      yield* Effect.sleep(Duration.seconds(at - second));
      second = at;
      const now = DateTime.formatIso(yield* DateTime.now);
      if (event === "ask" || event === "ask async") {
        const native = event === "ask" ? id : `async:${id}`;
        const capability = event === "ask" ? "live" : "message";
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES (${id},'thread',
          'user_input','pending',${now},NULL,json_object('nativeRequestRef',json_object('nativeId',${native}),
          'responseCapability',json_object('type',${capability})))`;
      } else if (event === "subagent") {
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES (${id},'thread','subagent',
          'running',${now},json_object('startedAt',${now},'completedAt',NULL))`;
      } else if (event === "subagent done") {
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET status='completed',updated_at=${now},
          payload_json=json_set(payload_json,'$.completedAt',${now}) WHERE turn_item_id=${id}`;
      } else if (event === "answer") {
        yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='resolved',resolved_at=${now}
          WHERE runtime_request_id=${id}`;
      } else {
        const lost = event === "lose";
        yield* sql`UPDATE orchestration_v2_projection_runtime_requests
          SET status=${lost ? "pending" : "cancelled"},resolved_at=${lost ? null : now},
            payload_json=json_set(payload_json,'$.responseCapability.type','not_resumable')
          WHERE runtime_request_id=${id}`;
      }
    }
  });
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    yield* turnRecordTables();
    const sql = yield* SqlClient.SqlClient;
    const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
    const dispatch = yield* Effect.forkChild(
      Effect.result(
        dispatcher.dispatchStep({
          correlationId: "corr",
          projectId: ProjectId.make("project"),
          requestId: FactoryRequestId.make("request"),
          nodeId: "build",
          stepId: "build",
          attemptId: "attempt",
          providerFamily: "codex",
          model: "gpt-5-codex",
          prompt: "build",
          timeoutMs: limit * 1000,
        }),
      ),
      { startImmediately: true },
    );
    const script = yield* Effect.forkChild(play(), { startImmediately: true });
    for (let second = 0; second < 2200 && dispatch.pollUnsafe() === undefined; second++) {
      if (second === turn.unreadableAt)
        yield* sql`DROP TABLE orchestration_v2_projection_runtime_requests`;
      yield* TestClock.adjust("1 second");
    }
    yield* Fiber.interrupt(script);
    const result = yield* Fiber.join(dispatch);
    assert.strictEqual(launches, 1);
    if (turn.stop === undefined) {
      assert.isUndefined(stoppedAt);
      assert.strictEqual(Result.getOrThrow(result).durationMs, turn.worked! * 1000);
      assert.deepStrictEqual(
        recorded.map((charge) => [charge.turnsDelta, charge.durationMsDelta]),
        [[1, turn.worked! * 1000]],
      );
      return;
    }
    // The timer may notice an answer up to a second late, never early.
    assert.isAtLeast(stoppedAt ?? 0, turn.stop);
    assert.isAtMost(stoppedAt ?? Infinity, turn.stop + 1);
    assert.strictEqual(result._tag === "Failure" && result.failure.reason, "outcome_unknown");
    assert.isEmpty(recorded);
  }).pipe(
    Effect.provide(
      ProviderMeteredDispatcher.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            ExecutionLedgerStore.layerWith({ checkBuilds: false }),
            makeMockBudgetLayer({ recorded, allowed: true, maxTurns: 10 }),
            Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
              dispatchTurn: (request) =>
                Effect.gen(function* () {
                  launches++;
                  yield* request.onAccepted!("thread", "turn");
                  if (turn.finish === undefined) return yield* Effect.never;
                  yield* Effect.sleep(Duration.seconds(turn.finish));
                  return {
                    threadId: "thread",
                    turnId: "turn",
                    text: "ok",
                    status: "completed" as const,
                  };
                }).pipe(
                  Effect.onInterrupt(() =>
                    Effect.map(Clock.currentTimeMillis, (now) => {
                      stoppedAt = now / 1000;
                    }),
                  ),
                ),
            }),
          ),
        ),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
});

it.effect("stops a continued turn once when its question stays unanswered for 30 minutes", () => {
  const stops: string[] = [];
  const base = Layer.mergeAll(
    ExecutionLedgerStore.layerWith({ checkBuilds: false }),
    makeMockBudgetLayer({ recorded: [], allowed: true, maxTurns: 10 }),
    Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
      dispatchTurn: () => Effect.die("no turn may start"),
      readAcceptedTurn: () => Effect.succeed(null),
      stopAcceptedTurn: (record, key) =>
        Effect.sync(() => void stops.push(`${record.dispatchId}/${record.turnId}/${key}`)),
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    yield* turnRecordTables();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,project_id,request_id,node_id,
      step_id,attempt_id,provider_family,model,input_digest,thread_id,turn_id,status,created_at_ms,updated_at_ms)
      VALUES ('d','c','p','r','n','s','a','codex','gpt-5-codex','digest','thread','turn','dispatched',0,0)`;
    // Two servers, each with its own passes.
    const server = Layer.build(Layer.fresh(ProviderMeteredDispatcher.layer)).pipe(
      Effect.map(Context.get(ProviderMeteredDispatcher.ProviderMeteredDispatcher)),
    );
    const servers = yield* Effect.all([server, server]);
    const pass = Effect.forEach(servers, (server) => server.reconcileDispatches());
    yield* TestClock.adjust("6 hours");
    yield* pass;
    assert.isEmpty(stops, "a turn that asks nothing has no answer limit");
    const asked = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('q','thread','user_input',
      'pending',${asked},NULL,'{"responseCapability":{"type":"live"}}')`;
    yield* TestClock.adjust("1799 seconds");
    yield* pass;
    assert.isEmpty(stops);
    yield* TestClock.adjust("1 second");
    yield* pass;
    yield* TestClock.adjust("5 seconds");
    yield* pass;
    assert.lengthOf(stops, 4);
    assert.lengthOf([...new Set(stops)], 1, "one command, whoever sends it");
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='cancelled',resolved_at=${asked}`;
    yield* TestClock.adjust("1 hour");
    yield* pass;
    assert.lengthOf(stops, 4);
  }).pipe(Effect.provide(base));
});

type RestartEvent = readonly [
  second: number,
  event:
    | "output"
    | "ask"
    | "stop"
    | "crash"
    | "boot"
    | "recover"
    | "continue"
    | "look away"
    | "finish"
    | "look",
];
const restart = (at: number): ReadonlyArray<RestartEvent> => [
  [at, "boot"],
  [at, "recover"],
  [at + 2, "continue"],
];
it.effect.each<{
  readonly name: string;
  readonly events: ReadonlyArray<RestartEvent>;
  readonly stop?: number;
  readonly answerOverdue?: true;
  readonly worked: number;
}>([
  { name: "a clean stop", events: [[100, "stop"], ...restart(700)], stop: 1002, worked: 400 },
  {
    name: "a crash after ten silent seconds",
    events: [[90, "output"], [100, "crash"], ...restart(700)],
    stop: 1012,
    worked: 400,
  },
  {
    name: "a clean stop, then a crash",
    events: [[100, "stop"], ...restart(700), [800, "output"], [810, "crash"], ...restart(900)],
    stop: 1104,
    worked: 400,
  },
  {
    name: "a question open at a clean stop",
    events: [[60, "ask"], [100, "stop"], ...restart(700)],
    stop: 1042,
    worked: 400,
  },
  {
    name: "a question open at a crash",
    events: [[60, "ask"], [90, "output"], [100, "crash"], ...restart(700)],
    stop: 1042,
    worked: 400,
  },
  {
    name: "a second crash whose recovery has not run yet",
    events: [
      [90, "output"],
      [100, "crash"],
      ...restart(700),
      [740, "output"],
      [750, "crash"],
      [2000, "boot"],
      [2100, "recover"],
      [2102, "continue"],
    ],
    stop: 2374,
    worked: 400,
  },
  {
    name: "a planned restart after every 90 seconds of work",
    events: Array.from({ length: 6 }, (_, i) => [
      [90 + 150 * i, "stop"] as const,
      ...restart(148 + 150 * i),
    ]).flat(),
    stop: 640,
    worked: 400,
  },
  {
    name: "a question that stays unanswered after the restart",
    events: [[100, "stop"], ...restart(700), [710, "ask"]],
    stop: 2510,
    answerOverdue: true,
    worked: 108,
  },
  {
    name: "a turn that finished while nobody watched",
    events: [[100, "stop"], ...restart(700), [750, "look away"], [820, "finish"], [2000, "look"]],
    worked: 218,
  },
])("a continued turn keeps its step's working limit: $name", (turn) => {
  const stops: Array<{ at: number; key: string; timeLimit: boolean }> = [];
  let ended: { readonly at: number; readonly status: "completed" | "timed_out" } | undefined;
  const base = Layer.mergeAll(
    ExecutionLedgerStore.layerWith({ checkBuilds: false }),
    makeMockBudgetLayer({ recorded: [], allowed: true, maxTurns: 10 }),
    Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
      dispatchTurn: () => Effect.die("no turn may start"),
      readAcceptedTurn: () =>
        Effect.succeed(
          ended
            ? {
                threadId: "thread",
                turnId: "run0",
                text: "ok",
                status: ended.status,
                completedAtMs: ended.at * 1000,
              }
            : null,
        ),
      stopAcceptedTurn: (_record, key, timeLimit) =>
        Effect.map(
          Clock.currentTimeMillis,
          (now) => void stops.push({ at: now / 1000, key, timeLimit }),
        ),
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    yield* turnRecordTables();
    const sql = yield* SqlClient.SqlClient;
    yield* runInterpreterMigrations();
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,interpreted_run_id,
      created_at_ms,updated_at_ms) VALUES ('c','p','r','i',0,0)`;
    yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
      template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
      completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('i','p','w',1,${"a".repeat(64)},'[]','["n"]',
        '{"nodes":[{"nodeId":"n","budget":{"maxDurationMs":400000}}]}','{}','key','running','[]','{}',0,0,0)`;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,project_id,request_id,node_id,
      step_id,attempt_id,provider_family,model,input_digest,thread_id,turn_id,status,created_at_ms,updated_at_ms)
      VALUES ('d','c','p','r','n','s','a','codex','gpt-5-codex','digest','thread','run0','dispatched',0,0)`;
    const iso = Effect.map(DateTime.now, DateTime.formatIso);
    // The Board shows a deadline only with a question; this one never pauses the builder.
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('open','thread','user_input','pending',
      ${yield* iso},NULL,'{"nativeRequestRef":{"nativeId":"async:open"},"responseCapability":{"type":"message"}}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('run0','thread',${yield* iso},NULL,'{}')`;
    const server = Layer.build(Layer.fresh(ProviderMeteredDispatcher.layer)).pipe(
      Effect.map(Context.get(ProviderMeteredDispatcher.ProviderMeteredDispatcher)),
    );
    let run = 0;
    let bootedAtMs = 0;
    let watching = false;
    let servers = yield* Effect.all([server, server]);
    const cut = Effect.fnUntraced(function* (trigger: "startup" | "shutdown") {
      const now = yield* iso;
      const [open] =
        yield* sql`SELECT 1 FROM orchestration_v2_projection_runs WHERE completed_at IS NULL`;
      if (!open) return;
      yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at=${now} WHERE completed_at IS NULL`;
      yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='cancelled',resolved_at=${now}
        WHERE status='pending' AND runtime_request_id<>'open'`;
      yield* sql`INSERT INTO orchestration_events(aggregate_kind,stream_id,occurred_at,command_id,application_event_version)
        VALUES ('thread','thread',${now},${`command:runtime-reconcile:${trigger}:thread:${now}`},2)`;
    });
    const play = Effect.fnUntraced(function* (event: RestartEvent[1]) {
      const now = yield* iso;
      if (event === "output")
        yield* sql`INSERT INTO orchestration_events(aggregate_kind,stream_id,occurred_at,command_id,application_event_version)
          VALUES ('thread','thread',${now},'provider',2)`;
      if (event === "ask")
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('q','thread','user_input','pending',
          ${now},NULL,'{"responseCapability":{"type":"live"}}')`;
      if (event === "stop") yield* cut("shutdown");
      if (event === "recover") yield* cut("startup");
      if (event === "boot") {
        bootedAtMs = yield* Clock.currentTimeMillis;
        servers = yield* Effect.all([server, server]);
      }
      if (event === "continue")
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (${`run${++run}`},'thread',${now},NULL,
          json_object('restartContinuationOfRunId',${`run${run - 1}`}))`;
      if (event === "finish")
        ended = { at: (yield* Clock.currentTimeMillis) / 1000, status: "completed" };
      if (event === "boot" || event === "look") watching = true;
      if (event === "stop" || event === "crash" || event === "look away") watching = false;
    });
    let promised: number | null | undefined;
    for (let second = 0; second < 3000 && stops.length < 10; second++) {
      for (const [at, event] of turn.events) if (at === second) yield* play(event);
      if (watching) {
        promised ??= (yield* readOpenQuestions(sql, bootedAtMs))[0]?.answerByMs;
        if (second === turn.stop)
          promised = (yield* readOpenQuestions(sql, bootedAtMs))[0]?.answerByMs;
        yield* Effect.forEach(servers, (each) => each.reconcileDispatches());
      }
      yield* TestClock.adjust("1 second");
    }
    if (turn.stop === undefined) assert.isEmpty(stops);
    else {
      assert.strictEqual(stops[0]?.at, turn.stop);
      assert.strictEqual(stops[0]?.timeLimit, turn.answerOverdue !== true);
      assert.lengthOf(
        [...new Set(stops.map(({ key }) => key))],
        1,
        "one command, whoever sends it",
      );
      assert.strictEqual(promised, turn.stop * 1000, "the Board names the same deadline");
      ended = { at: turn.stop, status: "timed_out" };
      yield* servers[0].reconcileDispatches();
    }
    const [settled] = yield* sql<{ status: string; duration_ms: number }>`
      SELECT status,duration_ms FROM factory_dispatch_outbox`;
    assert.deepStrictEqual(
      { ...settled! },
      { status: ended!.status, duration_ms: turn.worked * 1000 },
    );
  }).pipe(Effect.provide(base));
});
