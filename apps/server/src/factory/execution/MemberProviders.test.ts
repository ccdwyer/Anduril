import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { RUN_STOPPED_BY_USER_REASON } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorRuntimeModeAboveCeilingError,
} from "../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError } from "../../orchestration-v2/ProjectionStore.ts";
import {
  ThreadLaunchService,
  ThreadLaunchError,
} from "../../orchestration-v2/ThreadLaunchService.ts";
import {
  ThreadManagementService,
  ThreadManagementProjectionLoadError,
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementThreadArchivedError,
  ThreadManagementThreadNotFoundError,
  ThreadManagementWorktreeRestoreError,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { distributedMigration } from "../distributed/Migration.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as Ledger from "./ExecutionLedgerStore.ts";
import { runExecutionLedgerMigrations } from "./testkit/LedgerMigrations.ts";
import { makeLiveAgentTurnTransportLayer } from "./ExecutionRuntime.ts";
import { BUILDER_QUESTION_LOST } from "./FactoryThreadGuards.ts";
import {
  allowsMemberProviderReservation,
  builderModelChoices,
  matchesMeteredModel,
  defaultModelProblem,
  explainNoProvider,
  selectLocalProvider,
  memberProviderPins,
  matchesMemberThread,
  resolveMemberProvider,
} from "./MemberProviders.ts";
import {
  AgentTurnTransportPort,
  ProviderMeteredDispatcher,
  layer as dispatcherLayer,
  type AgentTurnDispatchRequest,
} from "./ProviderMeteredDispatcher.ts";
import { TURN_TIME_LIMIT } from "./TurnTimeLimit.ts";

const projectId = ProjectId.make("project");
const requestId = FactoryRequestId.make("request");
const pin = { projectId, actorId: "alice", providerFamily: "codex", instanceId: "alice_codex" };
const other = { ...pin, actorId: "bob", instanceId: "bob_codex" };
const config = (raw?: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown(raw === undefined ? {} : { T3CODE_FACTORY_MEMBER_PROVIDERS: raw }),
  );
const configured = config(JSON.stringify([pin, other]));
const req: AgentTurnDispatchRequest = {
  dispatchId: "dispatch",
  correlationId: "correlation",
  projectId,
  requestId,
  nodeId: "build",
  stepId: "build",
  attemptId: "run:build",
  providerFamily: "codex",
  model: "gpt-5-codex",
  prompt: "test",
  workspacePath: "/fixture",
  timeoutMs: 2000,
};
const provider = (id: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "1970-01-01T00:00:00.000Z",
  version: "1.0.0",
  models: [{ slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const providers = [provider(other.instanceId), provider(pin.instanceId)];
const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const db = Ledger.layerWith({ checkBuilds: false }).pipe(
  Layer.provideMerge(sqlite),
  Layer.provideMerge(
    Layer.mock(BudgetEnforcementPort, {
      checkCanProceed: () => Effect.succeed({ allowed: true as const }),
      getBudgetUsage: () => Effect.succeed({ projectBudget: null, requestBudget: null }),
      recordUsage: () =>
        Effect.succeed({
          projectBudget: null,
          requestBudget: null,
          breached: false,
          breachReason: null,
        }),
    }),
  ),
);
const prepare = Effect.gen(function* () {
  yield* runExecutionLedgerMigrations();
  const store = yield* Ledger.ExecutionLedgerStore;
  const budget = yield* BudgetEnforcementPort;
  yield* store.createCorrelation({
    projectId,
    requestId,
    correlationId: req.correlationId,
    pmActorId: "alice",
    interpretedRunId: "run",
  });
  return (request: AgentTurnDispatchRequest) =>
    store.reserveDispatch({
      ...request,
      metering: {
        projectId,
        requestId,
        inputDigest: "digest",
        continuationThreadId: request.threadId ?? null,
        budget,
      },
    });
});

describe("member provider routing", () => {
  it.effect("prices the exact Claude choice even when the receipt omits [1m]", () => {
    const base = "claude-opus-5-5";
    const variant = base + "[1m]";
    const choices = builderModelChoices([
      {
        ...provider("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
        models: [base, variant].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
      },
    ]);
    const transport = Layer.succeed(AgentTurnTransportPort, {
      dispatchTurn: ({ model }) =>
        Effect.succeed({
          threadId: model,
          turnId: model,
          text: "done",
          status: "completed" as const,
          usage: { inputTokens: 1000, outputTokens: 0 },
        }),
    });
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_model_prices VALUES ('claude',${variant},9,1,30,1,1)`;
      const dispatcher = yield* ProviderMeteredDispatcher;
      assert.isTrue(matchesMeteredModel(variant, base));
      assert.deepStrictEqual(
        choices.map((choice) => choice.model),
        [base, variant],
      );
      for (const choice of choices) {
        const result = yield* dispatcher.dispatchStep({
          ...req,
          projectId,
          requestId,
          ...choice,
          attemptId: choice.model,
        });
        assert.strictEqual(result.costUsd, choice.model === variant ? 0.009 : 0.004);
      }
    }).pipe(Effect.provide(dispatcherLayer.pipe(Layer.provide(transport), Layer.provideMerge(db))));
  });

  it.effect.each([
    "timeout",
    "stalled",
    "projection failure",
    "other thread",
    "other account",
    "conflicting selection",
    "two matches",
  ])(
    "interrupts only an attributed turn and keeps ambiguous launches for readback (%s)",
    (scenario) => {
      const stalledInterrupt = scenario === "projection failure" || scenario === "stalled";
      const interrupts: Array<{ runId: string | undefined; followRestart: boolean | undefined }> =
        [];
      let returned: { instanceId: string; model: string } | undefined;
      let mismatchedMessage = false;
      let movedAfterWait = false;
      const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry, { getProviders: Effect.succeed([provider("codex")]) }),
            Layer.mock(ThreadLaunchService, {
              launch: (input) => {
                const threadId = scenario === "other thread" ? "foreign" : input.threadId;
                const run = {
                  id: "accepted",
                  threadId,
                  userMessageId: input.initialMessage?.messageId,
                  providerInstanceId:
                    scenario === "other account" ? "foreign" : input.modelSelection.instanceId,
                  modelSelection:
                    scenario === "conflicting selection"
                      ? { ...input.modelSelection, instanceId: "foreign" }
                      : input.modelSelection,
                };
                return Effect.succeed({
                  threadId,
                  projection: {
                    runs: scenario === "two matches" ? [run, { ...run, id: "duplicate" }] : [run],
                  },
                } as never);
              },
            }),
            Layer.mock(ThreadManagementService, {
              getProjectThreadRecords: ({ threadId, projectId: requestedProject }, fields) => {
                assert.strictEqual(requestedProject, projectId);
                if (movedAfterWait && fields.some((field) => field === "providerTurns"))
                  return Effect.fail(
                    new ThreadManagementThreadNotFoundError({ projectId, threadId }),
                  );
                return Effect.succeed({
                  providerTurns: [],
                  runs: [
                    {
                      id: "accepted",
                      threadId,
                      userMessageId: threadId,
                      providerInstanceId: returned?.instanceId,
                      modelSelection: returned,
                    },
                  ],
                } as never);
              },
              waitForThread: ({ threadId }) =>
                returned
                  ? Effect.succeed({
                      timedOut: false,
                      run: {
                        id: "accepted",
                        activeAttemptId: "attempt",
                        threadId,
                        userMessageId: mismatchedMessage ? "other-message" : threadId,
                        status: "failed",
                        providerInstanceId: returned.instanceId,
                        modelSelection: returned,
                      },
                    } as never)
                  : scenario === "projection failure"
                    ? Effect.fail(
                        new ThreadManagementProjectionLoadError({
                          projectId,
                          threadId,
                          cause: "read interrupted",
                        }),
                      )
                    : scenario === "stalled"
                      ? Effect.never
                      : Effect.succeed({
                          timedOut: true,
                          run: {
                            id: "resumed",
                            restartContinuationOfRunId: "accepted",
                            status: "running",
                          },
                        } as never),
              interruptThread: (input) =>
                Effect.suspend(() => {
                  interrupts.push({ runId: input.runId, followRestart: input.followRestart });
                  if (stalledInterrupt) {
                    return Effect.sleep("1 minute").pipe(
                      Effect.as({ type: "already_terminal" } as never),
                    );
                  }
                  return Effect.succeed({ type: "already_terminal" } as never);
                }),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        // A local provider receipt remains readable without the distributed queue.
        if (scenario === "timeout") yield* distributedMigration;
        const dispatcher = yield* ProviderMeteredDispatcher;
        const store = yield* Ledger.ExecutionLedgerStore;
        const dispatch = yield* Effect.forkChild(
          dispatcher.dispatchStep({ ...req, projectId, requestId }).pipe(Effect.flip, Effect.timed),
        );
        if (stalledInterrupt) yield* TestClock.adjust("2 minutes");
        const [elapsed, failure] = yield* Fiber.join(dispatch);
        assert.isAtMost(Duration.toMillis(elapsed), 2 * req.timeoutMs);
        assert.strictEqual(failure.reason, "outcome_unknown");
        const [receipt] = yield* store.listRecoverableDispatches();
        assert.isDefined(receipt);
        assert.strictEqual(receipt.providerInstanceId, "codex");
        if (scenario !== "timeout" && !stalledInterrupt) {
          assert.isEmpty(interrupts);
          assert.strictEqual(receipt.status, "reserved");
          assert.isNull(receipt.turnId);
          returned = { instanceId: "codex", model: req.model };
          yield* dispatcher.reconcileDispatches();
          assert.strictEqual(
            Option.getOrThrow(yield* store.getDispatchById(receipt.dispatchId)).status,
            "failed",
          );
          return;
        }
        assert.deepStrictEqual(interrupts, [{ runId: "accepted", followRestart: true }]);
        assert.strictEqual(receipt.turnId, "accepted");
        assert.strictEqual(receipt.status, "dispatched");
        assert.isFalse(yield* store.releaseUnlaunched(receipt));
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), [receipt]);
        returned = { instanceId: "codex", model: req.model };
        mismatchedMessage = true;
        yield* dispatcher.reconcileDispatches();
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), [receipt]);
        mismatchedMessage = false;
        movedAfterWait = true;
        yield* dispatcher.reconcileDispatches();
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), [receipt]);
        movedAfterWait = false;
        returned =
          scenario === "timeout"
            ? { instanceId: "other", model: req.model }
            : { instanceId: "codex", model: "other" };
        yield* dispatcher.reconcileDispatches();
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), [receipt]);
        // If the acceptance acknowledgement was lost, a conflicting projection
        // must not permanently claim this reservation either.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_dispatch_outbox SET thread_id=NULL,turn_id=NULL,status='reserved'
          WHERE dispatch_id=${receipt.dispatchId}`;
        yield* dispatcher.reconcileDispatches();
        const [reserved] = yield* store.listRecoverableDispatches();
        assert.deepStrictEqual([reserved?.status, reserved?.turnId], ["reserved", null]);
        returned = { instanceId: "codex", model: req.model };
        yield* dispatcher.reconcileDispatches();
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getDispatchById(receipt.dispatchId)).status,
          "failed",
        );
      }).pipe(
        Effect.provide(dispatcherLayer.pipe(Layer.provide(transport), Layer.provideMerge(db))),
        config(),
      );
    },
  );

  it.each([
    [
      "turned off",
      [{ ...provider("codex_a"), enabled: false }],
      undefined,
      "The codex_a provider is turned off on this server. Turn it on in Settings → Providers, then start again.",
    ],
    [
      "not installed",
      [{ ...provider("codex_a"), installed: false }],
      undefined,
      "The codex_a provider is not installed on this server. Install it and check it in Settings → Providers, then start again.",
    ],
    [
      "signed out",
      [{ ...provider("codex_a"), auth: { status: "unauthenticated" as const } }],
      undefined,
      "The codex_a provider is signed out. Sign in to it in Settings → Providers, then start again.",
    ],
    [
      "failing",
      [{ ...provider("codex_a"), status: "error" as const }],
      undefined,
      "The codex_a provider is not working right now. Settings → Providers shows why; fix it there, then start again.",
    ],
    [
      "missing model",
      [{ ...provider("codex_a"), models: [] }],
      undefined,
      'The codex_a provider does not offer the model "gpt-5-codex". Ask the server administrator to choose a model it offers, then start again.',
    ],
    [
      "none set up",
      [],
      undefined,
      "No codex provider is set up on this server. Add one in Settings → Providers, then start again.",
    ],
    [
      "two candidates",
      [provider("codex_a"), provider("codex_b")],
      undefined,
      "More than one codex provider could run this step, so Factory did not pick one. Ask the server administrator to assign one to this project, then start again.",
    ],
    [
      "unassigned member",
      [provider("codex_a")],
      [],
      "No codex provider is assigned to the person who started this request in this project. Ask the server administrator to assign one, then start again.",
    ],
    [
      "assigned provider removed",
      [provider("codex_a")],
      [{ ...pin, instanceId: "codex_gone" }],
      'The codex provider assigned to this project ("codex_gone") is no longer on this server. Ask the server administrator to assign another, then start again.',
    ],
    ["ready", [provider("codex_a")], undefined, null],
  ] as const)(
    "says in plain words why no provider can run the step (%s)",
    (_, catalog, pins, expected) => {
      assert.strictEqual(
        explainNoProvider(
          pins as never,
          pin.actorId,
          { ...req, projectId: pin.projectId as never },
          catalog as never,
        ),
        expected,
      );
    },
  );

  it.each([
    ["offered", [provider("codex_a")], undefined],
    [
      "not offered by a usable provider",
      [{ ...provider("codex_a"), models: [{ ...provider("x").models[0]!, slug: "other" }] }],
      { reason: "not_offered", model: "gpt-5-codex" },
    ],
    ["never refreshed", [{ ...provider("codex_a"), models: [] }], undefined],
    ["turned off", [{ ...provider("codex_a"), enabled: false, models: [] }], undefined],
    [
      "not installed",
      [
        {
          ...provider("codex_a"),
          installed: false,
          models: [{ ...provider("x").models[0]!, slug: "other" }],
        },
      ],
      undefined,
    ],
    ["no provider", [], undefined],
  ] as const)(
    "claims a default model is not offered only from a usable provider's list (%s)",
    (_, catalog, expected) => {
      assert.deepStrictEqual(
        defaultModelProblem(
          undefined,
          pin.actorId,
          { ...req, projectId: pin.projectId as never },
          catalog as never,
        ),
        expected,
      );
    },
  );

  it("refuses in plain words when no default model is set", () => {
    assert.strictEqual(
      explainNoProvider(
        undefined,
        pin.actorId,
        { ...req, projectId: pin.projectId as never, model: "" },
        [provider("codex_a")] as never,
      ),
      "No default model is chosen for Factory builds, so no turn was sent. A project owner can choose one under Board → Project setup → Default model (a codex model), then start again. A server administrator can also set ANDURIL_FACTORY_DEFAULT_MODEL.",
    );
  });

  it.effect(
    "passes advertised effort to Codex and distinguishes a cold catalog from a removed level",
    () => {
      const codex = provider("codex");
      let catalog: readonly ServerProvider[] = [{ ...codex, models: [] }];
      const turns: unknown[] = [];
      const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry, {
              getProviders: Effect.sync(() => catalog),
              awaitingFirstCheck: Effect.succeed([]),
            }),
            Layer.mock(ThreadManagementService, {}),
            Layer.mock(ThreadLaunchService, {
              launch: (input) => {
                turns.push(input.modelSelection.options);
                return Effect.fail(
                  new ThreadLaunchError({
                    operation: "create-thread",
                    projectId,
                    threadId: input.threadId!,
                    commandId: input.commandId,
                    cause: "fake turn",
                  }),
                );
              },
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher;
        const dispatch = dispatcher.dispatchStep({ ...req, projectId, requestId, effort: "high" });
        assert.include((yield* Effect.flip(dispatch)).message, "Try again");
        catalog = [codex];
        assert.include((yield* Effect.flip(dispatch)).message, "Default model");
        assert.deepStrictEqual(turns, []);
        catalog = [
          {
            ...codex,
            models: [
              {
                ...codex.models[0]!,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Effort",
                      type: "select",
                      options: [
                        { id: "medium", label: "Medium", isDefault: true },
                        { id: "high", label: "High" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ];
        assert.deepStrictEqual(builderModelChoices(catalog)[0]?.efforts, [
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ]);
        const claude = {
          ...provider("claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    type: "select" as const,
                    label: "Effort",
                    promptInjectedValues: ["ultrathink"],
                    currentValue: "ultrathink",
                    options: [
                      { id: "high", label: "High", isDefault: true },
                      { id: "ultrathink", label: "Ultrathink" },
                    ],
                  },
                ],
              },
            },
          ],
        };
        catalog = [...catalog, claude];
        assert.deepStrictEqual(builderModelChoices([claude])[0]?.efforts, [
          { id: "high", label: "High", isDefault: true },
        ]);
        const injected = yield* Effect.flip(
          dispatcher.dispatchStep({
            ...req,
            projectId,
            requestId,
            providerFamily: "claude",
            model: "claude-opus-5-5",
            effort: "ultrathink",
          }),
        );
        assert.strictEqual(injected.reason, "effort_unavailable");
        assert.deepStrictEqual(turns, []);
        yield* Effect.flip(dispatch);
        assert.deepStrictEqual(turns, [[{ id: "reasoningEffort", value: "high" }]]);
      }).pipe(
        Effect.provide(dispatcherLayer.pipe(Layer.provide(transport), Layer.provideMerge(db))),
        config(),
      );
    },
  );

  it.effect("only reserves a unique, available local driver advertising the requested model", () =>
    Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const store = yield* Ledger.ExecutionLedgerStore;
      const launches: string[] = [];
      const codex = provider("codex_a");
      const wrongDriver = { ...provider("codex_proxy"), driver: ProviderDriverKind.make("other") };
      const incompatible = { ...codex, models: [{ ...codex.models[0]!, slug: "other" }] };
      const alias = (slug: string) => ({
        ...codex,
        models: [{ ...codex.models[0]!, slug, aliases: [req.model] }],
      });
      const snapshot = alias(`${req.model}-2026-12-01`);
      assert.strictEqual(
        yield* selectLocalProvider(undefined, undefined, req, [snapshot]),
        snapshot.instanceId,
      );
      let catalog: readonly ServerProvider[] = [];
      let catalogReads = 0;
      let fault: "stall" | "catalog" | "sent" | undefined;
      let replacement: ServerProvider | undefined;
      let refusal: "disabled" | "missing project" | "after claim" | "create" | "rejected" | "mode" =
        "create";
      const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry, {
              getProviders: Effect.suspend(() => {
                catalogReads++;
                if (catalogReads > 1 && fault === "stall") return Effect.never;
                if (catalogReads > 1 && fault === "catalog") return Effect.die("catalog crashed");
                return Effect.succeed(catalogReads > 1 && replacement ? [replacement] : catalog);
              }),
            }),
            Layer.mock(ThreadManagementService, {}),
            Layer.mock(ThreadLaunchService, {
              launch: (input) => {
                if (refusal === "disabled")
                  return Effect.fail(
                    new ThreadManagementProviderInstanceDisabledError({
                      projectId,
                      instanceId: input.modelSelection.instanceId,
                    }),
                  );
                if (refusal === "rejected" || refusal === "mode")
                  return Effect.fail(
                    new ThreadLaunchError({
                      operation: "create-thread",
                      projectId,
                      threadId: input.threadId!,
                      commandId: input.commandId,
                      cause:
                        refusal === "mode"
                          ? new OrchestratorRuntimeModeAboveCeilingError({
                              commandId: input.commandId,
                              threadId: input.threadId!,
                              refused: "mode",
                              runtimeMode: "full-access",
                              maxRuntimeMode: "approval-required",
                              organization: "Example",
                            })
                          : new OrchestratorCommandRejectedError({
                              commandId: input.commandId,
                              commandType: "message.dispatch",
                              cause: "private provider detail",
                            }),
                    }),
                  );
                if (refusal !== "missing project") launches.push(input.modelSelection.instanceId);
                if (fault === "sent") return Effect.die("lost launch reply");
                return Effect.fail(
                  new ThreadLaunchError({
                    operation: refusal === "create" ? "create-thread" : "resolve-project",
                    ...(refusal !== "missing project" ? { threadId: input.threadId! } : {}),
                    projectId,
                    commandId: input.commandId,
                    cause: "test boundary",
                  }),
                );
              },
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const dispatcher = yield* ProviderMeteredDispatcher;
        const dispatch = dispatcher.dispatchStep({
          ...req,
          projectId,
          requestId,
          model: "gpt-5-codex",
        });
        for (catalog of [
          [wrongDriver],
          [{ ...codex, driver: ProviderDriverKind.make("openai") }],
          [incompatible],
          [alias("gpt-6.2-astra")],
          [{ ...codex, models: [...snapshot.models, ...alias("gpt-6.2-astra").models] }],
          [codex, provider("codex_b")],
          [],
          [{ ...codex, availability: "unavailable" as const }],
          [{ ...codex, installed: false }],
          [{ ...codex, auth: { status: "unauthenticated" as const } }],
          [{ ...codex, supportedRuntimeModes: ["approval-required" as const] }],
        ]) {
          const failure = yield* Effect.flip(dispatch);
          assert.deepStrictEqual(launches, []);
          assert.strictEqual(failure.reason, "provider_failed");
          // The owner reads what is wrong with the provider, not an ownership check.
          const why = explainNoProvider(undefined, undefined, { ...req, projectId }, catalog);
          assert.isNotNull(why);
          assert.include(failure.message, why!);
          assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        }
        catalog = [
          {
            ...provider("grok"),
            driver: ProviderDriverKind.make("grok"),
            models: [{ ...codex.models[0]!, slug: "grok-4", name: "Grok" }],
          },
        ];
        const unsupported = yield* Effect.flip(
          dispatcher.dispatchStep({
            ...req,
            projectId,
            requestId,
            providerFamily: "grok",
            model: "grok-4",
          }),
        );
        assert.deepStrictEqual(launches, []);
        assert.strictEqual(unsupported.reason, "provider_failed");
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        catalog = [wrongDriver, incompatible, provider("codex_b")];
        catalogReads = 0;
        fault = "stall";
        const checking = yield* Effect.forkChild(Effect.flip(dispatch));
        yield* TestClock.adjust("2 seconds");
        const timedOut = yield* Fiber.join(checking);
        assert.strictEqual(catalogReads, 2);
        assert.deepStrictEqual(launches, []);
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        assert.strictEqual(timedOut.reason, "timed_out");
        fault = "catalog";
        catalogReads = 0;
        assert.isTrue(Exit.hasDies(yield* Effect.exit(dispatch)));
        assert.strictEqual(catalogReads, 2);
        assert.deepStrictEqual(launches, []);
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        fault = undefined;
        catalogReads = 0;
        const stale = yield* Effect.flip(
          dispatcher.dispatchStep({
            ...req,
            projectId,
            requestId,
            verifyLease: Effect.suspend(() =>
              catalogReads > 1
                ? Effect.fail({ message: "lease revoked during provider lookup" })
                : Effect.void,
            ),
          }),
        );
        assert.deepStrictEqual(launches, []);
        assert.strictEqual(stale.reason, "workspace_not_leased");
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        catalogReads = 0;
        replacement = codex;
        const switched = yield* Effect.flip(dispatch);
        assert.deepStrictEqual(launches, []);
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        assert.strictEqual(switched.reason, "provider_failed");
        replacement = undefined;
        for (refusal of ["disabled", "missing project", "rejected", "mode"] as const) {
          const refused = yield* Effect.flip(dispatch);
          assert.notInclude(refused.message, "private provider detail");
          assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
          assert.strictEqual(refused.reason, "provider_failed");
        }
        refusal = "after claim";
        assert.strictEqual((yield* Effect.flip(dispatch)).reason, "outcome_unknown");
        assert.deepStrictEqual(launches, ["codex_b"]);
        assert.lengthOf(yield* store.listRecoverableDispatches(), 1);
        refusal = "create";
        const create = yield* Effect.flip(
          dispatcher.dispatchStep({ ...req, projectId, requestId, nodeId: "other" }),
        );
        assert.strictEqual(create.reason, "outcome_unknown");
        assert.lengthOf(yield* store.listRecoverableDispatches(), 2);
        fault = "sent";
        const lost = yield* Effect.exit(
          dispatcher.dispatchStep({ ...req, projectId, requestId, nodeId: "lost" }),
        );
        assert.isTrue(Exit.hasDies(lost));
        assert.lengthOf(launches, 3);
        assert.lengthOf(yield* store.listRecoverableDispatches(), 3);
      }).pipe(Effect.provide(dispatcherLayer.pipe(Layer.provide(transport))));
    }).pipe(Effect.provide(db), config()),
  );

  it.effect.each(["revoked", "stalled"] as const)(
    "releases an unsent repair when the final thread lookup is %s",
    (scenario) =>
      Effect.gen(function* () {
        const reserve = yield* prepare;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Ledger.ExecutionLedgerStore;
        yield* reserve(req);
        yield* sql`UPDATE factory_dispatch_outbox SET thread_id='thread',turn_id='first',
          status='completed',settled_at_ms=1 WHERE dispatch_id='dispatch'`;
        let checkingThread = false;
        let sends = 0;
        const modelSelection = { instanceId: pin.instanceId, model: req.model };
        const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry, {
                getProviders: Effect.succeed([provider(pin.instanceId)]),
              }),
              Layer.mock(ThreadLaunchService, {}),
              Layer.mock(ThreadManagementService, {
                getProjectThreadRecords: () => {
                  checkingThread = true;
                  if (scenario === "stalled") return Effect.never;
                  return Effect.succeed({
                    thread: { worktreePath: req.workspacePath, modelSelection },
                    runs: [
                      {
                        id: "first",
                        providerInstanceId: pin.instanceId,
                        modelSelection,
                        status: "completed",
                      },
                    ],
                  } as never);
                },
                sendToThread: () => {
                  sends++;
                  return Effect.never;
                },
              }),
            ),
          ),
        );
        const dispatch = Effect.flatMap(ProviderMeteredDispatcher, (dispatcher) =>
          dispatcher.dispatchStep({
            ...req,
            projectId,
            requestId,
            threadId: "thread",
            attemptId: "run:build:repair",
            verifyLease: Effect.suspend(() =>
              checkingThread
                ? Effect.fail({ message: "lease revoked during lookup" })
                : Effect.void,
            ),
          }),
        ).pipe(Effect.provide(dispatcherLayer.pipe(Layer.provide(transport))));
        const fiber = yield* Effect.forkChild(Effect.flip(dispatch));
        yield* TestClock.adjust("2 seconds");
        const refused = yield* Fiber.join(fiber);
        assert.isTrue(checkingThread);
        assert.strictEqual(sends, 0);
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        assert.strictEqual(
          refused.reason,
          scenario === "stalled" ? "timed_out" : "workspace_not_leased",
        );
      }).pipe(Effect.provide(db), config()),
  );

  it.effect("requires an owned repair thread and sends the metered model without member pins", () =>
    Effect.gen(function* () {
      const reserve = yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const repair = {
        ...req,
        dispatchId: "repair",
        threadId: "thread",
        attemptId: "run:build:repair",
      };
      yield* reserve(req);
      yield* reserve(repair);
      const sends: unknown[] = [];
      let worktreePath = repair.workspacePath;
      let instanceId = other.instanceId;
      let model = req.model;
      let resumedFrom: string | undefined;
      let resumedModel = req.model;
      let resumedInstanceId = pin.instanceId;
      let priorStatus = "running";
      let awaited = false;
      let unrelatedReply = false;
      let refusedByThread:
        | "archived"
        | "restore"
        | "disabled"
        | "rejected"
        | "previous"
        | "other"
        | undefined;
      const accepted: string[] = [];
      const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry, {
              getProviders: Effect.succeed([provider(pin.instanceId)]),
            }),
            Layer.mock(ThreadLaunchService, {}),
            Layer.mock(ThreadManagementService, {
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: { worktreePath, modelSelection: { instanceId, model: req.model } },
                  runs: [
                    {
                      id: "first",
                      providerInstanceId: instanceId,
                      modelSelection: { instanceId, model },
                      status: resumedFrom ? priorStatus : "completed",
                      restartCancelledBackgroundWork: [
                        { kind: "shell", label: "build", ...(awaited ? { awaited: true } : {}) },
                      ],
                    },
                    ...(resumedFrom
                      ? [
                          {
                            id: "resumed",
                            providerInstanceId: instanceId,
                            modelSelection: { model: resumedModel, instanceId: resumedInstanceId },
                            status: "completed",
                            restartContinuationOfRunId: resumedFrom,
                            userMessageId: `message:restart-continuation:${resumedFrom}`,
                          },
                        ]
                      : []),
                  ],
                } as never),
              sendToThread: (input) => {
                if (refusedByThread === "rejected" || refusedByThread === "other")
                  return Effect.fail(
                    new OrchestratorCommandRejectedError({
                      commandId:
                        refusedByThread === "other" ? CommandId.make("other") : input.commandId,
                      commandType: "message.dispatch",
                    }),
                  );
                if (refusedByThread === "previous")
                  return Effect.fail(
                    new OrchestratorCommandPreviouslyRejectedError({
                      commandId: input.commandId,
                      commandType: "message.dispatch",
                      detail: "private provider detail",
                    }),
                  );
                if (refusedByThread === "disabled")
                  return Effect.fail(
                    new ThreadManagementProviderInstanceDisabledError({
                      projectId,
                      instanceId: input.modelSelection!.instanceId,
                    }),
                  );
                if (refusedByThread === "archived")
                  return Effect.fail(
                    new ThreadManagementThreadArchivedError({ threadId: input.threadId }),
                  );
                if (refusedByThread === "restore")
                  return Effect.fail(
                    new ThreadManagementWorktreeRestoreError({
                      threadId: input.threadId,
                      cause: new Error("private workspace detail"),
                    }),
                  );
                sends.push(input.modelSelection);
                if (unrelatedReply) {
                  const run = {
                    id: "other-turn",
                    threadId: input.threadId,
                    providerInstanceId: instanceId,
                    modelSelection: input.modelSelection,
                    userMessageId: "other-message",
                  };
                  return Effect.succeed({ run, projection: { runs: [run] } } as never);
                }
                return Effect.fail(
                  new ThreadManagementThreadNotFoundError({ projectId, threadId: input.threadId }),
                );
              },
              waitForThread: () => Effect.succeed({ timedOut: true, run: null } as never),
              interruptThread: () => Effect.succeed({ type: "already_terminal" } as never),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const live = yield* AgentTurnTransportPort;
        const attempt = Effect.flip(live.dispatchTurn(repair));
        yield* attempt;
        yield* sql`UPDATE factory_dispatch_outbox SET thread_id='thread',turn_id='first',status='completed',settled_at_ms=1 WHERE dispatch_id='dispatch'`;
        yield* attempt;
        instanceId = pin.instanceId;
        yield* attempt;
        resumedFrom = "unrelated";
        assert.strictEqual((yield* attempt).reason, "invalid_input");
        resumedFrom = "first";
        resumedModel = "another-model";
        assert.strictEqual((yield* attempt).reason, "invalid_input");
        resumedModel = req.model;
        model = "another-model";
        assert.strictEqual((yield* attempt).reason, "invalid_input");
        model = req.model;
        assert.strictEqual((yield* attempt).reason, "invalid_input");
        priorStatus = "cancelled";
        const sendsBeforeConflict = sends.length;
        resumedInstanceId = other.instanceId;
        assert.strictEqual((yield* attempt).reason, "invalid_input");
        assert.strictEqual(sends.length, sendsBeforeConflict);
        resumedInstanceId = pin.instanceId;
        for (worktreePath of [null, "/another-checkout"]) {
          const refused = yield* attempt;
          assert.strictEqual(refused.rejectedBeforeLaunch, "provider_failed");
        }
        worktreePath = repair.workspacePath;
        const sentBeforeMove = sends.length;
        const moved = yield* Effect.flip(
          live.dispatchTurn({
            ...repair,
            verifyLaunch: Effect.sync(() => {
              worktreePath = "/another-checkout";
            }),
          }),
        );
        assert.strictEqual(sends.length, sentBeforeMove);
        assert.strictEqual(moved.rejectedBeforeLaunch, "provider_failed");
        worktreePath = repair.workspacePath;
        const missing = yield* Effect.flip(live.dispatchTurn({ ...repair, workspacePath: null }));
        assert.strictEqual(missing.rejectedBeforeLaunch, "provider_failed");
        for (const id of [req.dispatchId, repair.dispatchId]) {
          yield* sql`UPDATE factory_dispatch_outbox SET provider_instance_id=${other.instanceId}
            WHERE dispatch_id=${id}`;
          assert.strictEqual((yield* attempt).reason, "invalid_input");
          yield* sql`UPDATE factory_dispatch_outbox SET provider_instance_id=${pin.instanceId}
            WHERE dispatch_id=${id}`;
        }
        assert.strictEqual((yield* attempt).reason, "provider_error");
        for (priorStatus of ["completed", "waiting"]) {
          awaited = false;
          assert.strictEqual((yield* attempt).reason, "invalid_input");
          awaited = true;
          assert.strictEqual((yield* attempt).reason, "provider_error");
        }
        const expected = { instanceId: pin.instanceId, model: req.model };
        assert.deepStrictEqual(sends, [expected, expected, expected, expected]);
        for (refusedByThread of [
          "archived",
          "restore",
          "disabled",
          "rejected",
          "previous",
        ] as const) {
          const refusal = yield* attempt;
          assert.strictEqual(
            refusal.rejectedBeforeLaunch,
            refusedByThread === "restore" ? "workspace_not_leased" : "provider_failed",
          );
          assert.notInclude(refusal.message, "private workspace detail");
          assert.notInclude(refusal.message, "private provider detail");
        }
        refusedByThread = "other";
        assert.isUndefined((yield* attempt).rejectedBeforeLaunch);
        refusedByThread = undefined;
        assert.isUndefined(
          (yield* attempt).rejectedBeforeLaunch,
          "a projection read can fail after send",
        );
        unrelatedReply = true;
        yield* Effect.flip(
          live.dispatchTurn({
            ...repair,
            onAccepted: (_threadId, turnId) =>
              Effect.sync(() => {
                accepted.push(turnId);
              }),
          }),
        );
        assert.isEmpty(accepted);
      }).pipe(Effect.provide(transport));
    }).pipe(Effect.provide(db), config()),
  );

  it.effect.each([
    "queued",
    "started",
    "measured",
    "dropped",
    "mixed",
    "failed dropped",
    "failed zero",
    "failed measured",
    "failed unknown",
    "failed queued",
  ] as const)("only waives a local turn that never reached the provider (%s)", (state) => {
    const metering = Layer.mergeAll(
      Ledger.layerWith({ checkBuilds: false }),
      BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
    ).pipe(Layer.provideMerge(sqlite));
    const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: false }).pipe(
      Layer.provide(
        Layer.mock(ThreadManagementService, {
          waitForThread: ({ threadId, runId }) =>
            Effect.succeed({
              timedOut: false,
              run: {
                id: runId,
                threadId,
                userMessageId: `factory:${sha256Hex("factory-exec:dispatch:correlation:build")}`,
                status: state.startsWith("failed") ? "failed" : "cancelled",
                startedAt:
                  state === "queued" || state === "measured" || state === "failed queued"
                    ? null
                    : DateTime.makeUnsafe(1),
                activeAttemptId: "attempt",
                modelSelection: { model: req.model },
              },
            } as never),
          getProjectThreadRecords: () =>
            Effect.succeed({
              runs: [],
              providerTurns: [
                ...(state === "dropped" || state === "mixed" || state === "failed dropped"
                  ? [{ promptDropped: true, turnTokenUsage: { usageStatus: "unavailable" } }]
                  : []),
                ...(state === "measured" ||
                state === "mixed" ||
                state === "failed zero" ||
                state === "failed measured"
                  ? [
                      {
                        promptDropped: state.startsWith("failed"),
                        turnTokenUsage: {
                          usageStatus: "complete",
                          inputTokens: state === "failed zero" ? 0 : 100,
                          outputTokens: 0,
                        },
                      },
                    ]
                  : []),
              ],
            } as never),
        }),
      ),
    );
    return Effect.gen(function* () {
      const reserve = yield* prepare;
      yield* runOrgPolicyMigrations();
      const budget = yield* BudgetEnforcementPort;
      yield* budget.setBudgetCap({
        projectId,
        scopeKind: "project",
        scopeId: projectId,
        cap: { maxTurns: 1, maxCostUsd: 1 },
      });
      const dispatcher = yield* ProviderMeteredDispatcher;
      const store = yield* Ledger.ExecutionLedgerStore;
      yield* reserve(req);
      yield* store.markDispatched({
        dispatchId: req.dispatchId,
        threadId: "thread",
        turnId: "turn",
      });
      yield* dispatcher.reconcileDispatches();
      yield* dispatcher.reconcileDispatches();
      const settled = Option.getOrThrow(yield* store.getDispatchById(req.dispatchId));
      assert.strictEqual(settled.status, state.startsWith("failed") ? "failed" : "interrupted");
      const unclaimed = [
        "queued",
        "dropped",
        "failed dropped",
        "failed zero",
        "failed queued",
      ].includes(state);
      const estimate = state === "started" || state === "failed unknown";
      assert.strictEqual(settled.costUsd, unclaimed ? 0 : estimate ? 0.13 : 0.000125);
      if (unclaimed) {
        assert.strictEqual(settled.durationMs, 0);
        assert.include(settled.usage, { cancelledBeforePickup: true });
        assert.strictEqual(
          settled.errorMessage,
          state.startsWith("failed")
            ? "The provider failed before it started the turn. No turn was sent, so nothing was charged. Try starting again; if it keeps failing, check the provider in Settings."
            : "The turn was stopped before the provider started it, for example by a server restart. No turn was sent, so nothing was charged. Try starting again.",
        );
      }
      const { projectBudget } = yield* budget.getBudgetUsage({ projectId, requestId });
      assert.strictEqual(projectBudget?.spentTurns, unclaimed ? 0 : 1);
      assert.strictEqual(projectBudget?.spentCostUsd, settled.costUsd);
      assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
    }).pipe(
      Effect.provide(dispatcherLayer.pipe(Layer.provide(transport), Layer.provideMerge(metering))),
      config(),
    );
  });

  it.effect.each([
    {
      name: "failed",
      status: "failed",
      continued: false,
      failure: { class: "provider_error", message: "Codex exited unexpectedly." },
      message: "Codex exited unexpectedly.",
    },
    {
      name: "failed without a reason",
      status: "failed",
      continued: false,
      failure: undefined,
      message: null,
    },
    {
      name: "usage limit",
      status: "failed",
      continued: false,
      failure: { class: "usage_limit", message: "You have reached your usage limit." },
      message: 'the provider\'s usage limit was reached ("You have reached your usage limit")',
    },
    {
      name: "stopped",
      status: "cancelled",
      continued: false,
      failure: undefined,
      message: null,
    },
    {
      name: "question not answered",
      status: "interrupted",
      continued: false,
      failure: undefined,
      message: "the builder asked a question that was not answered",
    },
    {
      name: "question lost with the server",
      status: "cancelled",
      continued: false,
      failure: undefined,
      message:
        "The server went down while the builder waited for an answer, so this build stopped. Start it again to get a new question.",
    },
    {
      name: "question that ran out of time before the server went down",
      status: "cancelled",
      continued: false,
      failure: undefined,
      stop: "Factory dispatch dispatch interrupted before completion.",
      message: "the builder asked a question that was not answered",
    },
    {
      name: "question open when a person stopped it",
      status: "cancelled",
      continued: false,
      failure: undefined,
      stop: RUN_STOPPED_BY_USER_REASON,
      message: null,
    },
    {
      name: "question answered",
      status: "interrupted",
      continued: false,
      failure: undefined,
      message: null,
    },
    {
      name: "continuation failed",
      status: "failed",
      continued: true,
      failure: { class: "transport_error", message: "codex: command not found" },
      message:
        'the server restarted during this turn, and the provider could not continue it ("codex: command not found")',
    },
    {
      name: "restart limit",
      status: "cancelled",
      continued: true,
      failure: undefined,
      message: "Factory restarted too often and stopped trying to continue",
    },
    {
      name: "continuation stopped",
      status: "cancelled",
      continued: true,
      failure: undefined,
      message: "the server restarted during this turn, and its continuation was stopped",
    },
  ] as const)(
    "records in plain words why a started turn ended ($name)",
    ({ name, status, continued, failure, message, ...row }) => {
      const stop = "stop" in row ? row.stop : undefined;
      const metering = Layer.mergeAll(
        Ledger.layerWith({ checkBuilds: false }),
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      const base = {
        threadId: "thread",
        activeAttemptId: "attempt",
        modelSelection: { model: req.model },
        startedAt: DateTime.makeUnsafe(1),
      };
      const accepted = {
        ...base,
        id: "turn",
        ordinal: 1,
        userMessageId: `factory:${sha256Hex("factory-exec:dispatch:correlation:build")}`,
        status: continued ? "cancelled" : status,
      };
      const continuation = {
        ...base,
        id: "run-2",
        ordinal: 2,
        activeAttemptId: "attempt-2",
        restartContinuationOfRunId: "turn",
        userMessageId: "message:restart-continuation:turn",
        status,
      };
      const last = continued ? continuation : accepted;
      const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: false }).pipe(
        Layer.provide(
          Layer.mock(ThreadManagementService, {
            waitForThread: () => Effect.succeed({ timedOut: false, run: last } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                runs: continued ? [accepted, continuation] : [],
                providerTurns: [
                  {
                    runAttemptId: "attempt",
                    turnTokenUsage: { usageStatus: "complete", inputTokens: 100, outputTokens: 0 },
                  },
                ],
                turnItems: [
                  ...(failure
                    ? [{ type: "error", runId: last.id, threadId: "thread", failure }]
                    : []),
                  ...(stop
                    ? [
                        {
                          type: "run_interrupt_request",
                          runId: last.id,
                          message: stop,
                          startedAt: null,
                        },
                      ]
                    : []),
                ],
              } as never),
          }),
        ),
      );
      return Effect.gen(function* () {
        const reserve = yield* prepare;
        yield* runOrgPolicyMigrations();
        const dispatcher = yield* ProviderMeteredDispatcher;
        const store = yield* Ledger.ExecutionLedgerStore;
        yield* reserve(req);
        yield* store.markDispatched({
          dispatchId: req.dispatchId,
          threadId: "thread",
          turnId: "turn",
        });
        const sql = yield* SqlClient.SqlClient;
        if (name.startsWith("question")) {
          yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,run_attempt_id)`;
          yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id,thread_id,provider_turn_id,kind,status,payload_json)`;
          yield* sql`CREATE TABLE factory_steering_answers(thread_id,runtime_request_id)`;
          yield* sql`INSERT INTO orchestration_v2_projection_provider_turns VALUES
            ('native','thread','attempt'),('earlier','thread','attempt-0')`;
          yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES
            ('q','thread','native','user_input','cancelled',${JSON.stringify({
              responseCapability: {
                type: "not_resumable",
                reason: name.includes("server")
                  ? BUILDER_QUESTION_LOST
                  : "The run was interrupted.",
              },
            })}),('q0','thread','earlier','user_input','expired',NULL)`;
          if (name === "question answered")
            yield* sql`INSERT INTO factory_steering_answers VALUES ('thread','q')`;
        }
        if (name === "restart limit") {
          yield* sql`CREATE TABLE orchestration_v2_effect_outbox(effect_id,thread_id,effect_type,status,last_error)`;
          yield* sql`INSERT INTO orchestration_v2_effect_outbox VALUES
            ('effect:restart-continuation:run-2','thread','provider-runtime.continue','succeeded','restart-limit')`;
        }
        yield* dispatcher.reconcileDispatches();
        const settled = Option.getOrThrow(yield* store.getDispatchById(req.dispatchId));
        assert.strictEqual(settled.errorMessage, message);
      }).pipe(
        Effect.provide(
          dispatcherLayer.pipe(Layer.provide(transport), Layer.provideMerge(metering)),
        ),
        config(),
      );
    },
  );

  it.effect.each([
    { forceEnabled: false, reportedModel: undefined, models: undefined },
    { forceEnabled: true, reportedModel: "gpt-5-codex-2026-08-01", models: ["gpt-5-codex"] },
    { forceEnabled: true, reportedModel: "gpt-6.2-astra", models: undefined },
    { forceEnabled: true, reportedModel: "gpt-5-codex", models: ["gpt-5-codex", "gpt-6.2-astra"] },
    { forceEnabled: false, reportedModel: undefined, models: ["gpt-6.2-astra"] },
  ])(
    "reconciles past usage only for the reserved model without launching ($forceEnabled, $reportedModel, $models)",
    ({ forceEnabled, reportedModel, models }) =>
      Effect.gen(function* () {
        const reserve = yield* prepare;
        const dispatcher = yield* ProviderMeteredDispatcher;
        const store = yield* Ledger.ExecutionLedgerStore;
        const failure = yield* Effect.flip(
          dispatcher.dispatchStep({ ...req, projectId, requestId, model: "gpt-5-codex" }),
        );
        assert.deepStrictEqual(yield* store.listRecoverableDispatches(), []);
        assert.strictEqual(failure.reason, "provider_failed");
        assert.include(
          failure.message,
          forceEnabled ? "requires ThreadLaunchService" : "execution is disabled",
        );
        yield* reserve(req);
        yield* store.markDispatched({
          dispatchId: req.dispatchId,
          threadId: "thread",
          turnId: "turn",
        });
        yield* dispatcher.reconcileDispatches();
        const settled = Option.getOrThrow(yield* store.getDispatchById(req.dispatchId));
        if (reportedModel === "gpt-6.2-astra" || models?.includes("gpt-6.2-astra")) {
          assert.strictEqual(settled.status, "dispatched");
          assert.isNull(settled.costUsd);
          assert.deepStrictEqual(yield* store.listRecoverableDispatches(), [settled]);
          return;
        }
        assert.strictEqual(settled.status, "failed");
        assert.strictEqual(settled.costUsd, 0.00075);
        assert.isFalse(settled.debitPending);
      }).pipe(
        Effect.provide(
          dispatcherLayer.pipe(
            Layer.provide(
              makeLiveAgentTurnTransportLayer({ forceEnabled }).pipe(
                Layer.provide(
                  Layer.mock(ThreadManagementService, {
                    waitForThread: ({ threadId, runId }) =>
                      Effect.succeed({
                        timedOut: false,
                        run: {
                          id: runId,
                          threadId,
                          userMessageId: `factory:${sha256Hex("factory-exec:dispatch:correlation:build")}`,
                          status: "failed",
                          activeAttemptId: "attempt",
                          modelSelection: { model: req.model },
                        },
                      } as never),
                    getProjectThreadRecords: () =>
                      Effect.succeed({
                        runs: [],
                        providerTurns: [
                          {
                            model: reportedModel,
                            turnTokenUsage: {
                              models,
                              usageStatus: "complete",
                              inputTokens: 200,
                              outputTokens: 50,
                            },
                          },
                        ],
                      } as never),
                  }),
                ),
              ),
            ),
            Layer.provideMerge(db),
          ),
        ),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown(forceEnabled ? {} : { T3CODE_FACTORY_EXECUTION_ENABLED: "0" }),
        ),
      ),
  );

  it.effect(
    "only an absent setting permits legacy selection, with no fallback for invalid or shared pins",
    () =>
      Effect.gen(function* () {
        const allowed = allowsMemberProviderReservation(projectId, "alice", "codex");
        assert.isTrue(yield* allowed.pipe(config()));
        assert.isTrue(yield* allowed.pipe(configured));
        for (const value of ["", JSON.stringify([pin])]) {
          const provider = ConfigProvider.fromEnv({
            env: { T3CODE_FACTORY_MEMBER_PROVIDERS: value },
          });
          assert.strictEqual(
            yield* allowed.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider)),
            value.length > 0,
          );
        }
        for (const raw of [
          "",
          "not json",
          "[]",
          "null",
          "{}",
          JSON.stringify([pin, pin]),
          JSON.stringify([pin, { ...other, instanceId: pin.instanceId }]),
          JSON.stringify([pin, { ...pin, instanceId: "duplicate" }]),
          JSON.stringify([{ ...pin, unknown: "canary" }]),
          JSON.stringify([{ ...pin, instanceId: "bad id" }]),
        ]) {
          assert.isFalse(yield* allowed.pipe(config(raw)), raw);
        }
        assert.isFalse(
          yield* allowsMemberProviderReservation("different", "alice", "codex").pipe(configured),
        );
        assert.isFalse(
          yield* allowsMemberProviderReservation(projectId, undefined, "codex").pipe(configured),
        );
        assert.isFalse(
          yield* allowsMemberProviderReservation(projectId, "alice", "claude").pipe(configured),
        );
      }),
  );
  it.effect(
    "rolls back denied reservations and routes the exact metered actor before any launch",
    () =>
      Effect.gen(function* () {
        const reserve = yield* prepare;
        const store = yield* Ledger.ExecutionLedgerStore;
        const denial = yield* Effect.flip(reserve(req).pipe(config("invalid-config-canary")));
        assert.notInclude(denial.message, "canary");
        assert.isTrue(Option.isNone(yield* store.getDispatchById(req.dispatchId)));
        yield* reserve(req);
        const launches: string[] = [];
        const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry, { getProviders: Effect.succeed(providers) }),
              Layer.mock(ThreadManagementService, {}),
              Layer.mock(ThreadLaunchService, {
                launch: (input) => {
                  launches.push(input.modelSelection.instanceId);
                  return Effect.fail(
                    new ThreadLaunchError({
                      operation: "create-thread",
                      projectId,
                      commandId: input.commandId,
                      cause: "test boundary",
                    }),
                  );
                },
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const live = yield* AgentTurnTransportPort;
          const wrong = yield* Effect.flip(live.dispatchTurn({ ...req, projectId: "foreign" }));
          assert.strictEqual(wrong.reason, "invalid_input");
          const result = yield* Effect.flip(live.dispatchTurn(req));
          assert.strictEqual(result.reason, "provider_error");
          assert.deepStrictEqual(launches, [pin.instanceId]);
        }).pipe(Effect.provide(transport));
      }).pipe(Effect.provide(db), configured),
  );
  it.effect(
    "rejects disabled, ambiguous and wrong drivers, missing provenance, foreign owners, changed runs and switched instances",
    () =>
      Effect.gen(function* () {
        const reserve = yield* prepare;
        const sql = yield* SqlClient.SqlClient;
        const pins = yield* memberProviderPins;
        assert.isDefined(pins);
        yield* reserve(req);
        const alice = provider(pin.instanceId);
        for (const catalog of [
          [],
          [alice, alice],
          [{ ...alice, enabled: false }],
          [{ ...alice, models: [] }],
          [{ ...alice, driver: ProviderDriverKind.make("claudeAgent") }],
        ]) {
          assert.isNull(yield* resolveMemberProvider(pins!, sql, req, catalog));
        }
        assert.isNull(yield* resolveMemberProvider(pins!, undefined, req, providers));
        const repair = {
          ...req,
          dispatchId: "repair",
          threadId: "thread",
          attemptId: "run:build:repair",
        };
        yield* reserve(repair);
        const resolve = resolveMemberProvider(pins!, sql, repair, providers);
        assert.isNull(yield* resolve);
        yield* sql`UPDATE factory_dispatch_outbox SET thread_id='thread',turn_id='first',status='completed',settled_at_ms=1 WHERE dispatch_id='dispatch'`;
        const expected = { instanceId: pin.instanceId, turnIds: ["first"], model: req.model };
        assert.deepStrictEqual(yield* resolve, expected);
        const sibling = {
          ...repair,
          dispatchId: "sibling-repair",
          nodeId: "review",
          stepId: "review",
          attemptId: "run:review:repair",
        };
        yield* reserve(sibling);
        assert.isNull(yield* resolveMemberProvider(pins!, sql, sibling, providers));
        yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=1 WHERE dispatch_id='dispatch'`;
        assert.isNull(yield* resolve);
        yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0 WHERE dispatch_id='dispatch'`;
        assert.deepStrictEqual(yield* resolve, expected);
        yield* sql`UPDATE factory_dispatch_outbox SET provider_instance_id=${other.instanceId} WHERE dispatch_id=${repair.dispatchId}`;
        assert.isNull(yield* resolve);
        yield* sql`UPDATE factory_dispatch_outbox SET provider_instance_id=${pin.instanceId} WHERE dispatch_id=${repair.dispatchId}`;
        assert.deepStrictEqual(yield* resolve, expected);
        const thread = { modelSelection: { instanceId: pin.instanceId, model: req.model } };
        const first = {
          id: "first",
          providerInstanceId: pin.instanceId,
          modelSelection: thread.modelSelection,
          status: "completed",
        };
        const runs = [first];
        assert.isTrue(matchesMemberThread(expected, { thread, runs }));
        assert.isFalse(
          matchesMemberThread(expected, {
            thread,
            runs: [...runs, { ...first, id: "foreign", providerInstanceId: other.instanceId }],
          }),
        );
        assert.isFalse(
          matchesMemberThread(expected, {
            thread,
            runs: [{ ...first, providerInstanceId: other.instanceId }],
          }),
        );
        assert.isFalse(
          matchesMemberThread(expected, {
            thread: { modelSelection: { instanceId: other.instanceId, model: req.model } },
            runs,
          }),
        );
        yield* sql`UPDATE factory_dispatch_outbox SET billing_actor_id='bob' WHERE dispatch_id='dispatch'`;
        assert.isNull(yield* resolve);
        yield* sql`UPDATE factory_dispatch_outbox SET billing_actor_id='alice',attempt_id='previous:build' WHERE dispatch_id='dispatch'`;
        assert.isNull(yield* resolve);
        yield* sql`UPDATE factory_dispatch_outbox SET attempt_id='run:build' WHERE dispatch_id='dispatch'`;
        yield* sql`UPDATE factory_execution_correlations SET interpreted_run_id='other'`;
        assert.isNull(yield* resolve);
      }).pipe(Effect.provide(db), configured),
  );

  it.effect.each(["not found", "never projected", "unreadable"] as const)(
    "reports no message for a launch whose new thread was %s",
    (shape) => {
      // The live service reports a thread that was never created as a projection load failure.
      const missing = (threadId: string) =>
        Effect.fail(
          shape === "not found"
            ? new ThreadManagementThreadNotFoundError({ projectId, threadId } as never)
            : new ThreadManagementProjectionLoadError({
                projectId,
                threadId,
                cause: new OrchestratorProjectionError({
                  threadId: threadId as never,
                  cause:
                    shape === "never projected"
                      ? new ProjectionStoreThreadNotFoundError({ threadId: threadId as never })
                      : new Error("database is locked"),
                }),
              } as never),
        );
      const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry, { getProviders: Effect.succeed(providers) }),
            Layer.mock(ThreadLaunchService, {}),
            Layer.mock(ThreadManagementService, {
              getProjectThreadRecords: ({ threadId }) => missing(threadId),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const reserve = yield* prepare;
        const port = yield* AgentTurnTransportPort;
        const fresh = yield* reserve(req);
        if (shape === "unreadable") yield* Effect.flip(port.findReservation!(fresh));
        else assert.isNull(yield* port.findReservation!(fresh));
        // A continuation's thread must exist. Its absence is not proof that nothing was sent.
        const continuation = yield* reserve({ ...req, dispatchId: "continue", threadId: "thread" });
        yield* Effect.flip(port.findReservation!(continuation));
      }).pipe(Effect.provide(Layer.mergeAll(db, transport)), configured);
    },
  );
});

it.effect.each<{
  readonly name: string;
  readonly asks?: boolean;
  readonly stoppedByPerson?: boolean;
  readonly dismissed?: boolean;
  readonly stopAt: number;
  readonly status: string;
  readonly says: string;
}>([
  {
    name: "time limit",
    stopAt: 300,
    status: "timed_out",
    says: "did not finish within the step's time limit",
  },
  {
    name: "unanswered question",
    asks: true,
    stopAt: 1800,
    status: "interrupted",
    says: "the builder asked a question that was not answered",
  },
  {
    name: "time limit after a dismissed question",
    asks: true,
    dismissed: true,
    stopAt: 310,
    status: "timed_out",
    says: "did not finish within the step's time limit",
  },
  {
    name: "a person's stop still under way",
    stoppedByPerson: true,
    stopAt: 300,
    status: "interrupted",
    says: "was stopped before it finished",
  },
])(
  "the live transport waits for the dispatcher's clock and keeps why it stopped: $name",
  (turn) => {
    const interrupts: Array<{ readonly at: number; readonly commandId: string }> = [];
    let launched: Record<string, unknown> | undefined;
    let request: Record<string, unknown> | undefined;
    let ended = false;
    const run = () => ({
      ...launched,
      status: ended ? "interrupted" : "running",
      activeAttemptId: "attempt",
    });
    const transport = makeLiveAgentTurnTransportLayer({ forceEnabled: true }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry, { getProviders: Effect.succeed([provider("codex")]) }),
          Layer.mock(ThreadLaunchService, {
            launch: (input) =>
              Effect.sync(() => {
                launched = {
                  id: "accepted",
                  threadId: input.threadId,
                  userMessageId: input.initialMessage?.messageId,
                  providerInstanceId: input.modelSelection.instanceId,
                  modelSelection: input.modelSelection,
                };
                return { threadId: input.threadId, projection: { runs: [run()] } } as never;
              }),
          }),
          Layer.mock(ThreadManagementService, {
            getProjectThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    runs: [run()],
                    messages: [],
                    turnItems: request ? [request] : [],
                    providerTurns: [{ model: req.model, runAttemptId: "attempt" }],
                  }) as never,
              ),
            waitForThread: ({ timeoutMs }) =>
              ended
                ? Effect.succeed({ timedOut: false, run: run() } as never)
                : Effect.sleep(timeoutMs).pipe(Effect.as({ timedOut: true, run: run() } as never)),
            interruptThread: ({ commandId, reason }) =>
              Effect.map(DateTime.now, (startedAt) => {
                interrupts.push({ at: DateTime.toEpochMillis(startedAt) / 1000, commandId });
                request = {
                  type: "run_interrupt_request",
                  runId: "accepted",
                  message: reason,
                  startedAt,
                };
                return { type: "interrupt_requested" } as never;
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE factory_steering_answers(thread_id TEXT, runtime_request_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns(provider_turn_id TEXT, thread_id TEXT,
      run_attempt_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, type TEXT, status TEXT,
      updated_at TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT, thread_id TEXT,
      provider_turn_id TEXT, kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, occurred_at TEXT, command_id TEXT, application_event_version INTEGER NOT NULL DEFAULT 1)`;
      const dispatcher = yield* ProviderMeteredDispatcher;
      const store = yield* Ledger.ExecutionLedgerStore;
      const step = dispatcher.dispatchStep({ ...req, projectId, requestId, timeoutMs: 300_000 });
      const first = yield* Effect.forkChild(Effect.flip(step), { startImmediately: true });
      yield* TestClock.adjust("1 millis");
      const [open] = yield* store.listRecoverableDispatches();
      assert.isDefined(open?.threadId);
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns VALUES ('turn',${open!.threadId},'attempt')`;
      if (turn.asks)
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('q',${open!.threadId},'turn',
        'user_input','pending','1970-01-01T00:00:00.001Z',NULL,'{"responseCapability":{"type":"live"}}')`;
      const close = Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='cancelled',resolved_at=${now}
        WHERE status='pending'`;
      });
      if (turn.stoppedByPerson)
        request = {
          type: "run_interrupt_request",
          runId: "accepted",
          message: "Stopped by user.",
          startedAt: yield* DateTime.now,
        };
      for (let second = 0; second < 1900 && first.pollUnsafe() === undefined; second++) {
        if (turn.dismissed && second === 10) yield* close;
        yield* TestClock.adjust("1 second");
      }
      assert.strictEqual((yield* Fiber.join(first)).reason, "outcome_unknown");
      assert.lengthOf(interrupts, 1);
      assert.closeTo(interrupts[0]!.at, turn.stopAt, 2);
      yield* close;
      ended = true;
      yield* dispatcher.reconcileDispatches();
      const settled = Option.getOrThrow(yield* store.getDispatchById(open!.dispatchId));
      assert.strictEqual(settled.status, turn.status);
      assert.include((yield* Effect.flip(step)).message, turn.says);
      // A turn continued by a restart is stopped through the same interrupt, under a repeatable command.
      const port = yield* AgentTurnTransportPort;
      const accepted = {
        dispatchId: open!.dispatchId,
        projectId,
        threadId: open!.threadId!,
        turnId: "accepted",
      };
      const saved = () => (request as { readonly message: string } | undefined)?.message;
      request = undefined;
      for (let pass = 0; pass < 2; pass++) {
        yield* port.stopAcceptedTurn!(accepted, "key", true);
        assert.strictEqual(saved(), TURN_TIME_LIMIT);
      }
      assert.deepStrictEqual(
        interrupts.slice(1).map(({ commandId }) => commandId),
        Array.from({ length: 2 }, () => `factory-int:${open!.dispatchId}:key`),
      );
      // Neither an overdue answer nor a person's earlier stop is reported as the time limit.
      request = undefined;
      yield* port.stopAcceptedTurn!(accepted, "answer", false);
      assert.notStrictEqual(saved(), TURN_TIME_LIMIT);
      request = { type: "run_interrupt_request", runId: "accepted", message: "Stopped by user." };
      yield* port.stopAcceptedTurn!(accepted, "late", true);
      assert.notStrictEqual(saved(), TURN_TIME_LIMIT);
    }).pipe(
      Effect.provide(dispatcherLayer.pipe(Layer.provideMerge(transport), Layer.provideMerge(db))),
      config(),
    );
  },
);
