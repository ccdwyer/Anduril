// @effect-diagnostics nodeBuiltinImport:off -- Uses node:child_process/fs/os/path for real git worktree test fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { FactoryRequestId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { LeasePort } from "../c1/ports/LeasePort.ts";
import { WorkerRegistryPort } from "../c1/ports/WorkerRegistryPort.ts";
import {
  BudgetEnforcementPort,
  type RecordBudgetUsageDelta,
} from "../e/ports/BudgetEnforcementPort.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { computeDirectoryBuildId } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";
import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

const OutputSchema = Schema.Struct({
  summary: Schema.String,
  ok: Schema.Boolean,
});

interface MockBudgetState {
  allowed: boolean;
  maxTurns: number;
  recorded: Array<RecordBudgetUsageDelta>;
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
      getBudgetUsage: () => Effect.succeed({ projectBudget: null, requestBudget: null }),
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
  it.effect(
    "supports all 4 providers (claude, codex, grok, gemini) with provider & tariff pricing",
    () =>
      Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const budgetState: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
        const providers = [
          { family: "claude" as const, model: "claude-sonnet-4-6", reported: 0.042 },
          { family: "codex" as const, model: "gpt-5.3-codex", reported: null },
          { family: "grok" as const, model: "grok-4", reported: null },
          { family: "gemini" as const, model: "gemini-2.5-pro", reported: 0.015 },
        ];

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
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
          yield* runFactoryExecutionMigrations();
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

  it.effect(
    "blocks before chargeable work when budget cap is reached or model pricing is unknown",
    () =>
      Effect.gen(function* () {
        let transportCalls = 0;
        const budgetState: MockBudgetState = { allowed: false, maxTurns: 5, recorded: [] };
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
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
          yield* runFactoryExecutionMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;

          // 1. Unknown pricing blocked BEFORE calling transport
          const unknownExit = yield* Effect.exit(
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
          assert.isTrue(Exit.isFailure(unknownExit));
          assert.strictEqual(transportCalls, 0);

          // 2. Budget cap reached blocked BEFORE calling transport
          const budgetExit = yield* Effect.exit(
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
          assert.isTrue(Exit.isFailure(budgetExit));
          assert.strictEqual(transportCalls, 0);
          assert.strictEqual(budgetState.recorded.length, 0);
        }).pipe(
          Effect.provide(Layer.mergeAll(sqlite, ledger, budgetLayer, transportLayer, dispLayer)),
        );
      }),
  );

  it.effect(
    "performs 1-shot schema repair, checks budget before repair, and settles timed-out/interrupted turns",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const interruptStarted = yield* Deferred.make<void>();
        const budgetState: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
        const budgetLayer = makeMockBudgetLayer(budgetState);
        const transportLayer = Layer.succeed(
          ProviderMeteredDispatcher.AgentTurnTransportPort,
          ProviderMeteredDispatcher.AgentTurnTransportPort.of({
            dispatchTurn: (req) => {
              if (req.nodeId === "timeout-node") {
                return Effect.sleep(Duration.millis(500)).pipe(
                  Effect.as({
                    threadId: "t-slow",
                    turnId: "u-slow",
                    text: "late",
                    status: "completed" as const,
                  }),
                );
              }
              if (req.nodeId === "interrupt-node") {
                return Deferred.succeed(interruptStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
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
                usage: { inputTokens: 200, outputTokens: 100 },
              });
            },
          }),
        );
        const dispLayer = ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(Layer.mergeAll(ledger, budgetLayer, transportLayer)),
        );

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

          // 1. Bounded 1-shot repair succeeds and records 2 metered turns
          const repaired = yield* dispatcher.dispatchStep({
            correlationId: "corr-repair",
            projectId: ProjectId.make("proj-1"),
            requestId: FactoryRequestId.make("req-1"),
            nodeId: "build-node",
            stepId: "s1",
            attemptId: "a1",
            providerFamily: "codex",
            model: "gpt-5-codex",
            prompt: "build it",
            outputSchema: OutputSchema,
          });
          assert.isTrue(repaired.repaired);
          assert.strictEqual(repaired.turnsUsed, 2);
          assert.isNotNull(repaired.repairDispatchId);
          assert.strictEqual(budgetState.recorded.length, 2);

          // 2. Timeout settles dispatch as timed_out and records budget usage (deterministic TestClock)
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
          assert.strictEqual(budgetState.recorded.length, 3);

          // 3. Interrupted fiber settles dispatch as interrupted and records budget usage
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
          yield* Fiber.interrupt(fiber);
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
    "prices current model families (H-2) and refuses unleased workspace dispatch with workspace_not_leased (C-2)",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
        const budgetState: MockBudgetState = { allowed: true, maxTurns: 10, recorded: [] };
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
          Layer.provide(Layer.mergeAll(ledger, budgetLayer, transportLayer)),
        );

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;

          for (const [family, model] of [
            ["claude", "claude-fable-5-2"],
            ["claude", "claude-opus-5-5"],
            ["claude", "claude-opus-4-6"],
            ["codex", "gpt-6.2-astra"],
            ["grok", "grok-4"],
            ["gemini", "gemini-4-neon"],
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
            assert.strictEqual(res.pricingSource, "tariff_estimate");
          }

          // Unknown arbitrary model still fails closed!
          const unknownErr = yield* Effect.flip(
            dispatcher.dispatchStep({
              correlationId: "corr-unknown",
              projectId: ProjectId.make("proj-1"),
              requestId: FactoryRequestId.make("req-1"),
              nodeId: "n1",
              stepId: "s1",
              attemptId: "a-unknown",
              providerFamily: "claude",
              model: "arbitrary-unpriced-model-999",
              prompt: "hello",
            }),
          );
          assert.strictEqual(unknownErr.reason, "pricing_unknown");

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
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pmd-auto-lease-"));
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
            },
          }).trim();

        try {
          git(repoPath, ["init", "-b", "main"]);
          NodeFS.writeFileSync(NodePath.join(repoPath, "index.html"), "<h1>Base</h1>\n");
          git(repoPath, ["add", "."]);
          git(repoPath, ["commit", "-m", "initial"]);

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
          const workerRegistry = WorkerRegistry.layer.pipe(Layer.provide(sqlite));
          const leaseStore = LeaseStore.layer.pipe(
            Layer.provide(Layer.mergeAll(sqlite, workerRegistry)),
          );
          const worktree = WorktreeSessionCoordinator.layer.pipe(
            Layer.provide(Layer.mergeAll(ledger, leaseStore)),
          );
          const budgetLayer = makeMockBudgetLayer({ allowed: true, maxTurns: 10, recorded: [] });

          // Transport simulates a real builder committing a change + dist/ output inside the leased worktree.
          const transportLayer = Layer.succeed(
            ProviderMeteredDispatcher.AgentTurnTransportPort,
            ProviderMeteredDispatcher.AgentTurnTransportPort.of({
              dispatchTurn: (req) =>
                Effect.sync(() => {
                  assert.isNotNull(req.workspacePath);
                  const ws = req.workspacePath!;
                  NodeFS.writeFileSync(NodePath.join(ws, "index.html"), "<h1>Built</h1>\n");
                  const distDir = NodePath.join(ws, "dist");
                  NodeFS.mkdirSync(distDir, { recursive: true });
                  NodeFS.writeFileSync(
                    NodePath.join(distDir, "index.html"),
                    "<html><body><h1>Built</h1></body></html>",
                  );
                  git(ws, ["add", "."]);
                  git(ws, ["commit", "-m", "feat: builder commit with dist"]);
                  return {
                    threadId: "th-auto-lease",
                    turnId: "tu-auto-lease",
                    text: JSON.stringify({ ok: true }),
                    status: "completed" as const,
                    usage: { inputTokens: 500, outputTokens: 200 },
                  };
                }),
            }),
          );

          const dispLayer = ProviderMeteredDispatcher.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ledger,
                budgetLayer,
                transportLayer,
                worktree,
                leaseStore,
                workerRegistry,
              ),
            ),
          );

          yield* Effect.gen(function* () {
            yield* runFleetMigrations();
            yield* runFactoryExecutionMigrations();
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
              repoPath: binding!.repoPath!,
              baseBranch: binding!.baseBranch!,
              worktreeRoot,
              status: "running",
            });

            const hook = dispatcher.makeInterpreterStepHook({
              defaultProviderFamily: "claude",
              defaultModel: "claude-opus-5-5",
              worktreeCoordinator: worktreeCoord,
              leasePort: leases,
              workerRegistry: workers,
              defaultWorktreeRoot: worktreeRoot,
            });

            yield* hook({
              runId: "run-auto-lease" as never,
              definition: {
                workflowId: "wf-glue" as never,
                projectId: ProjectId.make("proj-glue-1"),
              } as never,
              node: {
                nodeId: "build-web" as never,
                kind: "step",
                label: "Build Web",
                extensions: {},
              } as never,
              pinnedTemplateVersion: null,
              input: {},
              outputs: {},
            });

            // Glue 2 & N-3: CandidateManifest was genuinely written with matching `web-build:` buildId!
            const manifestOpt = yield* store.getLatestCandidateManifest("corr-auto-lease");
            assert.isTrue(Option.isSome(manifestOpt));
            if (Option.isSome(manifestOpt)) {
              const expectedWebBuildId = yield* Effect.promise(() =>
                computeDirectoryBuildId(manifestOpt.value.workspacePath),
              );
              assert.isNotNull(expectedWebBuildId);
              assert.strictEqual(manifestOpt.value.buildId, expectedWebBuildId);
              assert.isTrue(manifestOpt.value.buildId.startsWith("web-build:"));
            }

            // Glue 2: Auto-acquired lease was cleanly released after finalization!
            const activeAfter = yield* leases.listLeases({
              projectId: ProjectId.make("proj-glue-1"),
              requestId: FactoryRequestId.make("req-auto-lease"),
              activeOnly: true,
            });
            assert.strictEqual(activeAfter.length, 0);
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
              ),
            ),
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
