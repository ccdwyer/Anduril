// oxlint-disable effecttsgo/node-builtin-import -- builds a disposable git repository fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId, WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import type { ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import { readBuilderRepoInstructions } from "../builder/BuilderIsolation.ts";
import { MAX_PROMPT_LESSONS } from "../improvement/lessons/LessonPrompt.ts";
import {
  StepFailed,
  type StepHandler,
  type StepHandlerResult,
} from "../interpreter/ControlFlowExecutor.ts";
import * as FactoryWorkflowInterpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import * as PromptTemplateStore from "../authoring/templates/PromptTemplateStore.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { DecisionMemoryStore, layer as memoryStoreLayer } from "../memory/DecisionMemoryStore.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import { runMemoryMigrations } from "../memory/MemoryMigrations.ts";
import type { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import type { ProjectRoleError } from "../roles/ProjectRolePort.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import { runExecutionLedgerMigrations } from "./testkit/LedgerMigrations.ts";
import { countRepairRounds, recordRepairFindings, repairLimitRefusal } from "./RepairRounds.ts";
import { runGit, streamGitRecords } from "./WorktreeSessionCoordinator.ts";
import {
  DECISION_SECTION_MAX_CHARS,
  readBuilderDecisions,
  renderBuilderReference,
} from "./WorkflowStepPrompt.ts";

const ALPHA = ProjectId.make("project-alpha");
const BETA = ProjectId.make("project-beta");
const ACTOR = SteeringAuthorId.make("pm-actor");

const decision = (
  id: string,
  rationale: string,
  extra: Partial<ScopedDecisionItem> = {},
): ScopedDecisionItem => ({
  decisionId: SteeringDecisionId.make(id),
  projectId: ALPHA,
  ownerId: SteeringAuthorId.make("owner"),
  rationale: TrimmedNonEmptyString.make(rationale),
  alternativesConsidered: [],
  scopeKeys: ["storage"],
  sourceThreadId: ThreadId.make("thread-1"),
  intentRevision: FactoryIntentRevision.make(1),
  protectionLevel: "project_standard",
  state: "current",
  supersededBy: null,
  conflictGroupKey: null,
  decidedAtMs: NonNegativeInt.make(1_000),
  ...extra,
});

interface SendOptions {
  readonly providerFamily?: "claude" | "codex";
  readonly repoInstructions?: string | undefined;
  readonly lessons?: ReadonlyArray<string> | undefined;
}

/** Runs builder turns through the real dispatcher and keeps each outbound prompt. */
const withBuilderTurns = <A, E>(
  body: (harness: {
    readonly prompts: Array<string>;
    readonly crashBeforeLaunch: (attempt: string) => Effect.Effect<void>;
    readonly grant: (
      role: FactoryProjectRole,
      projectId?: ProjectId,
    ) => Effect.Effect<void, ProjectRoleError>;
    readonly send: (
      attempt: string,
      options?: SendOptions,
    ) => Effect.Effect<void, ProviderMeteredDispatcher.ProviderDispatchError>;
    readonly memory: DecisionMemoryStore["Service"];
  }) => Effect.Effect<A, E, SqlClient.SqlClient>,
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const shared = Layer.mergeAll(
    ExecutionLedgerStore.layerWith({ checkBuilds: false }),
    BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
    memoryStoreLayer,
  ).pipe(Layer.provideMerge(sqlite));
  const prompts: Array<string> = [];
  let crash = false;
  const accepted = new Set<string>();
  const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
    verifiesLaunch: true,
    findReservation: (record) =>
      Effect.succeed(
        accepted.has(record.dispatchId) ? { threadId: "thread", turnId: record.attemptId } : null,
      ),
    dispatchTurn: (req) =>
      Effect.gen(function* () {
        yield* req.verifyLaunch!;
        prompts.push(req.prompt);
        // The process stops after the last launch check, before the provider gets the turn.
        if (crash) return yield* Effect.never;
        accepted.add(req.dispatchId);
        yield* req.onAccepted!("thread", req.attemptId);
        return {
          threadId: "thread",
          turnId: req.attemptId,
          text: "done",
          status: "completed" as const,
          usage: { inputTokens: 1, outputTokens: 1, providerReportedCostUsd: 0.01 },
        };
      }),
  });
  const roles = makeFakeProjectRoleStore();
  return Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    yield* runOrgPolicyMigrations();
    yield* runMemoryMigrations();
    const retrieval = yield* DecisionRetrievalPort;
    const ledgerAndBudget = yield* Effect.context<
      ExecutionLedgerStore.ExecutionLedgerStore | BudgetEnforcementPort
    >();
    const process = ProviderMeteredDispatcher.layer.pipe(
      Layer.provide(Layer.mergeAll(transport, Layer.succeedContext(ledgerAndBudget))),
    );
    const memory = yield* DecisionMemoryStore;
    // Each send is a fresh server process over the same database.
    const send = (attempt: string, options: SendOptions = {}) =>
      Effect.gen(function* () {
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const decisions = yield* readBuilderDecisions({
          projectId: ALPHA,
          actorId: ACTOR,
          projectRoles: roles.service,
        }).pipe(Effect.provideService(DecisionRetrievalPort, retrieval));
        const reference = renderBuilderReference({
          decisions,
          repoInstructions: options.repoInstructions,
          lessons: options.lessons,
        });
        yield* dispatcher.dispatchStep({
          correlationId: "corr",
          projectId: ALPHA,
          requestId: FactoryRequestId.make("req"),
          nodeId: "build",
          stepId: "build",
          attemptId: attempt,
          providerFamily: options.providerFamily ?? "claude",
          model: options.providerFamily === "codex" ? "gpt-5-codex" : "claude-opus-5-5",
          prompt: "Build the accepted criteria.",
          ...(reference === undefined ? {} : { reference }),
        });
      }).pipe(Effect.provide(process));
    return yield* body({
      prompts,
      crashBeforeLaunch: (attempt) =>
        Effect.gen(function* () {
          crash = true;
          const fiber = yield* Effect.forkChild(send(attempt));
          yield* TestClock.adjust("10 millis");
          yield* Fiber.interrupt(fiber);
          crash = false;
          yield* TestClock.adjust("1 second");
        }),
      grant: (role, projectId = ALPHA) =>
        roles.service.setRole({ projectId, actorId: ACTOR, role }).pipe(Effect.asVoid),
      send,
      memory,
    });
  }).pipe(Effect.provide(shared));
};

describe("decision memory in builder prompts", () => {
  it.effect("sends a member's decisions as a labelled reference after the task", () =>
    withBuilderTurns(({ prompts, grant, send, memory }) =>
      Effect.gen(function* () {
        yield* grant("developer");
        yield* memory.indexDecision(decision("dec-cache", "Cache thumbnails on disk"));
        yield* send("a1");
        const [prompt] = prompts;
        assert.isTrue(prompt!.startsWith("Build the accepted criteria.\n\n## Project decisions"));
        assert.include(prompt!, "Decision dec-cache (1970-01-01, scope: storage)");
        assert.include(prompt!, "Cache thumbnails on disk");
      }),
    ),
  );

  it.effect("sends no decisions while the project's memory is switched off", () =>
    withBuilderTurns(({ prompts, grant, send, memory }) =>
      Effect.gen(function* () {
        yield* grant("owner");
        yield* memory.indexDecision(decision("dec-cache", "Cache thumbnails on disk"));
        yield* memory.setProjectEnabled(ALPHA, false, ACTOR);
        yield* send("a1");
        assert.strictEqual(prompts[0], "Build the accepted criteria.");
      }),
    ),
  );

  it.effect("names restricted decisions only by count, and only to roles that may read them", () =>
    withBuilderTurns(({ prompts, grant, send, memory }) =>
      Effect.gen(function* () {
        yield* memory.indexDecision(decision("dec-open", "Use the shared logger"));
        yield* memory.indexDecision(
          decision("dec-secret", "Rotate the signing key monthly", {
            protectionLevel: "project_restricted",
          }),
        );
        for (const [id, level] of [
          ["dec-queue-open", "project_standard"],
          ["dec-queue-secret", "project_restricted"],
        ] as const)
          yield* memory.indexDecision(
            decision(id, `Queue rule ${id}`, {
              protectionLevel: level,
              conflictGroupKey: TrimmedNonEmptyString.make("queue"),
            }),
          );
        // Not a member: nothing at all.
        yield* send("a0");
        assert.strictEqual(prompts[0], "Build the accepted criteria.");
        // A developer cannot read restricted decisions, so the builder hears nothing of them.
        yield* grant("developer");
        yield* send("a1");
        assert.include(prompts[1]!, "Use the shared logger");
        assert.notInclude(prompts[1]!, "restricted");
        // An owner can, but a builder writes in public: a count, never the content.
        yield* grant("owner");
        yield* send("a2");
        assert.include(prompts[2]!, "Use the shared logger");
        assert.include(
          prompts[2]!,
          "2 restricted decisions apply to this scope; ask the requester before relying on them.",
        );
        assert.include(
          prompts[2]!,
          "Queue rule dec-queue-open\n  - 1 restricted decision, not shown",
        );
        for (const secret of ["signing key", "dec-secret", "dec-queue-secret"])
          assert.notInclude(prompts[2]!, secret);
      }),
    ),
  );

  it.effect("keeps another project's decisions out", () =>
    withBuilderTurns(({ prompts, grant, send, memory }) =>
      Effect.gen(function* () {
        yield* grant("owner");
        yield* grant("owner", BETA);
        yield* memory.indexDecision(decision("dec-alpha", "Alpha keeps its own queue"));
        yield* memory.indexDecision(
          decision("dec-beta", "Beta drops the queue", { projectId: BETA }),
        );
        yield* send("a1");
        assert.include(prompts[0]!, "Alpha keeps its own queue");
        assert.notInclude(prompts[0]!, "Beta drops the queue");
      }),
    ),
  );

  it.effect("re-reads decisions on resume, without a superseded or deleted one", () =>
    withBuilderTurns(({ prompts, grant, send, memory, crashBeforeLaunch }) =>
      Effect.gen(function* () {
        yield* grant("developer");
        yield* memory.indexDecision(decision("dec-old", "Store sessions in memory"));
        yield* memory.indexDecision(decision("dec-gone", "Log every request body"));
        yield* crashBeforeLaunch("attempt");
        assert.include(prompts[0]!, "Store sessions in memory");
        assert.include(prompts[0]!, "Log every request body");

        yield* memory.indexDecision(
          decision("dec-new", "Store sessions in the database", {
            decidedAtMs: NonNegativeInt.make(2_000),
          }),
        );
        yield* memory.markSuperseded(
          ALPHA,
          SteeringDecisionId.make("dec-old"),
          SteeringDecisionId.make("dec-new"),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM factory_memory_decisions WHERE decision_id = 'dec-gone'`;
        yield* sql`DELETE FROM factory_memory_fts WHERE decision_id = 'dec-gone'`;
        memory.invalidateCache(SteeringDecisionId.make("dec-gone"), ALPHA);

        // The same attempt resumes: its digest ignores the reference, so it is not refused.
        yield* send("attempt");
        assert.lengthOf(prompts, 2);
        assert.include(prompts[1]!, "Store sessions in the database");
        assert.notInclude(prompts[1]!, "Store sessions in memory");
        assert.notInclude(prompts[1]!, "Log every request body");
      }),
    ),
  );

  it.effect("caps the section, dropping whole entries and keeping conflicts together", () =>
    withBuilderTurns(({ prompts, grant, send, memory }) =>
      Effect.gen(function* () {
        yield* grant("developer");
        for (const side of ["a", "b"])
          yield* memory.indexDecision(
            decision(`dec-conflict-${side}`, `Conflict side ${side}`, {
              conflictGroupKey: TrimmedNonEmptyString.make("queue"),
              decidedAtMs: NonNegativeInt.make(5_000),
            }),
          );
        const filler = "x".repeat(900);
        for (let index = 0; index < 20; index++)
          yield* memory.indexDecision(
            decision(`dec-${String(index).padStart(2, "0")}`, `Entry ${index} ${filler}`, {
              decidedAtMs: NonNegativeInt.make(1_000 + index),
            }),
          );
        const lessons = Array.from({ length: 12 }, (_, index) => `Lesson ${index}`);
        yield* send("a1", { lessons });
        const lessonsAt = prompts[0]!.indexOf("\n\n## Lessons from earlier runs (reference)\n");
        const section = prompts[0]!.slice(prompts[0]!.indexOf("## Project decisions"), lessonsAt);
        assert.isAtMost(section.length, DECISION_SECTION_MAX_CHARS);
        // Lessons keep their own section and their own cap, whatever the decisions used.
        const lessonSection = prompts[0]!.slice(lessonsAt);
        assert.lengthOf(lessonSection.match(/^- Lesson \d+$/gm) ?? [], MAX_PROMPT_LESSONS);
        assert.include(lessonSection, "4 more approved lessons left out");
        const conflict = section.indexOf("These decisions conflict");
        assert.isAbove(conflict, -1);
        assert.include(section, "Conflict side a");
        assert.include(section, "Conflict side b");
        const shown = section.match(/^- Decision dec-\d\d /gm) ?? [];
        assert.isAbove(shown.length, 0);
        assert.isBelow(shown.length, 20);
        // Newest first, and no entry is cut mid-way.
        assert.include(section, "Entry 19 ");
        for (const line of section.split("\n").filter((l) => l.startsWith("- Decision dec-")))
          assert.isTrue(line.endsWith(filler));
        assert.isTrue(
          section.endsWith(
            `${20 - shown.length} more decisions were left out to keep this section short.`,
          ),
        );
      }),
    ),
  );
});

describe("repository instructions in builder prompts", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "builder-context-"));
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const git = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", [...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  NodeFS.writeFileSync(NodePath.join(root, "AGENTS.md"), "SHARED_AGENTS: run the checks\n");
  NodeFS.writeFileSync(NodePath.join(root, "CLAUDE.md"), "@AGENTS.md\nCLAUDE_EXTRA: small diffs\n");
  NodeFS.mkdirSync(NodePath.join(root, "app"));
  NodeFS.writeFileSync(NodePath.join(root, "app", "AGENTS.md"), "APP_NESTED: use the app kit\n");
  git(["init", "-q", "-b", "main"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "fixture"]);
  const revision = git(["rev-parse", "HEAD"]);

  it.effect("delivers the same instructions once to Claude and Codex builders", () =>
    withBuilderTurns(({ prompts, send }) =>
      Effect.gen(function* () {
        const repoInstructions = yield* readBuilderRepoInstructions({
          git: (args) => runGit(root, args),
          streamRecords: (args, onRecord) => streamGitRecords(root, args, onRecord),
          revision,
        });
        yield* send("claude-turn", { providerFamily: "claude", repoInstructions });
        yield* send("codex-turn", { providerFamily: "codex", repoInstructions });
        const [claude, codex] = prompts;
        assert.strictEqual(claude, codex);
        for (const marker of ["SHARED_AGENTS", "CLAUDE_EXTRA", "APP_NESTED"])
          assert.strictEqual(claude!.split(marker).length, 2, marker);
        assert.include(claude!, "## Repository instructions");
        assert.include(claude!, "--- app/AGENTS.md (files under app/) ---");
      }),
    ),
  );
});

describe("repair round limit", () => {
  const PROJECT = ProjectId.make("project-repair");
  const RUN = "run-repair";

  const withRepairHook = <A, E>(
    body: (harness: {
      readonly sql: SqlClient.SqlClient;
      readonly finding: (head: string, revision?: number) => Effect.Effect<void, SqlError.SqlError>;
      readonly failedVerification: (head: string) => Effect.Effect<void, SqlError.SqlError>;
      readonly step: (
        role?: "builder" | "reviewer",
      ) => Effect.Effect<{ readonly message: string }, StepHandlerResult>;
      readonly hook: StepHandler;
    }) => Effect.Effect<
      A,
      E,
      SqlClient.SqlClient | ProviderMeteredDispatcher.ProviderMeteredDispatcher
    >,
    options: { readonly maxRepairRounds?: number; readonly env?: Record<string, string> } = {},
  ) => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const shared = Layer.mergeAll(
      ExecutionLedgerStore.layerWith({ checkBuilds: false }),
      BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
    ).pipe(Layer.provideMerge(sqlite));
    const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
      dispatchTurn: () => Effect.die("No turn may start in these tests."),
    });
    return Effect.gen(function* () {
      yield* runExecutionLedgerMigrations();
      yield* runOrgPolicyMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_execution_correlations
        (correlation_id, project_id, request_id, interpreted_run_id, intent_revision, created_at_ms, updated_at_ms)
        VALUES ('corr-repair', ${PROJECT}, 'req-repair', ${RUN}, 1, 0, 0)`;
      const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
      const hook = dispatcher.makeInterpreterStepHook({
        defaultProviderFamily: "claude",
        defaultModel: "claude-opus-5-5",
        resolveWorkspacePath: () => Effect.succeed(null),
      });
      let candidates = 0;
      return yield* body({
        sql,
        hook,
        finding: (head, revision = 1) =>
          recordRepairFindings(sql, {
            correlationId: "corr-repair",
            intentRevision: revision,
            headSha: head,
            source: "changes_requested",
            nowMs: 0,
          }),
        failedVerification: (head) =>
          Effect.gen(function* () {
            const id = `cand-${++candidates}`;
            yield* sql`INSERT INTO factory_candidate_manifests
              (candidate_id, correlation_id, project_id, request_id, run_id, step_id, attempt_id,
               worker_id, lease_id, lease_fence, base_sha, head_sha, branch_name, workspace_path,
               build_id, build_digest, changed_paths_json, status, created_at_ms)
              VALUES (${id}, 'corr-repair', ${PROJECT}, 'req-repair', ${RUN}, 'build', 'a', 'w', 'l',
               0, 'base', ${head}, 'factory/b', '/ws', 'build', 'digest', '[]', 'committed', 0)`;
            yield* sql`UPDATE factory_candidate_jobs SET status = 'failed' WHERE candidate_id = ${id}`;
          }),
        step: (role) =>
          Effect.flip(
            hook({
              runId: RUN as never,
              definition: { workflowId: "wf" as never, projectId: PROJECT } as never,
              node: {
                nodeId: `step-${role ?? "untyped"}` as never,
                kind: "step",
                label: "Step",
                ...(role === undefined ? {} : { role }),
                extensions: {},
              } as never,
              pinnedTemplateVersion: null,
              input: {},
              outputs: {},
            }),
          ),
      });
    }).pipe(
      Effect.provide(
        ProviderMeteredDispatcher.layerWith(
          options.maxRepairRounds === undefined ? {} : { maxRepairRounds: options.maxRepairRounds },
        ).pipe(Layer.provideMerge(Layer.mergeAll(shared, transport))),
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(options.env ?? {}),
      ),
    );
  };

  it.effect("stops builder turns after three rounds of findings and says why", () =>
    withRepairHook(({ finding, failedVerification, step }) =>
      Effect.gen(function* () {
        yield* finding("head-1");
        // A head reported twice, by review and by the verifier, is one round.
        yield* finding("head-1");
        yield* failedVerification("head-1");
        yield* failedVerification("head-2");
        const before = yield* step("builder");
        assert.notInstanceOf(before, StepFailed);
        yield* finding("head-3");
        const stopped = yield* step("builder");
        assert.instanceOf(stopped, StepFailed);
        assert.strictEqual(stopped.reason, "repair_limit");
        assert.strictEqual(stopped.message, repairLimitRefusal(3));
        // An untyped step can build too; a reviewer is not a patch.
        assert.strictEqual((yield* step()).message, repairLimitRefusal(3));
        assert.notInstanceOf(yield* step("reviewer"), StepFailed);
      }),
    ),
  );

  it.effect("ends the run failed with the reason for a person, and a resume starts no turn", () =>
    withRepairHook(({ finding, hook }) =>
      Effect.gen(function* () {
        for (const head of ["head-1", "head-2", "head-3"]) yield* finding(head);
        const workflowId = WorkflowDefId.make("wf-repair");
        const store = makeFakeWorkflowDefinitionStore();
        store.seedPublished({
          schemaVersion: 1,
          workflowId,
          version: 1,
          projectId: PROJECT,
          name: "Build",
          entryNodeId: WorkflowNodeId.make("build"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: WorkflowNodeId.make("build"),
              kind: "step",
              label: "Build",
              role: TrimmedNonEmptyString.make("builder"),
            },
          ],
          edges: [],
          layout: {},
        });
        const hooks = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
          stepHandler: hook,
        });
        // The transport dies on any turn, so reaching these asserts means no turn was sent.
        yield* Effect.gen(function* () {
          yield* runAuthoringMigrations();
          yield* runInterpreterMigrations();
          const interpreter = yield* WorkflowInterpreterPort;
          const run = yield* interpreter.startInterpretedRun({
            runId: FactoryRunId.make(RUN),
            projectId: PROJECT,
            workflowId,
            input: {},
            idempotencyKey: "build",
          });
          assert.strictEqual(run.status, "failed");
          assert.strictEqual(run.failureReason, repairLimitRefusal(3));
          const resumed = yield* interpreter.resumeRun(run.runId);
          assert.strictEqual(resumed.status, "failed");
          assert.strictEqual(resumed.failureReason, repairLimitRefusal(3));
        }).pipe(
          Effect.provide(
            FactoryWorkflowInterpreter.layer.pipe(
              Layer.provide(Layer.mergeAll(PromptTemplateStore.layer, store.layer, hooks)),
            ),
          ),
        );
      }),
    ),
  );

  it.effect("starts a new count when the request is revised", () =>
    withRepairHook(({ sql, finding, step }) =>
      Effect.gen(function* () {
        for (const head of ["head-1", "head-2", "head-3"]) yield* finding(head);
        assert.instanceOf(yield* step("builder"), StepFailed);
        yield* sql`UPDATE factory_execution_correlations SET intent_revision = 2`;
        assert.strictEqual(yield* countRepairRounds(sql, "corr-repair", 2), 0);
        assert.notInstanceOf(yield* step("builder"), StepFailed);
      }),
    ),
  );

  it.effect("reads the limit from the server setting, and from the layer option first", () =>
    Effect.gen(function* () {
      yield* withRepairHook(
        ({ finding, step }) =>
          Effect.gen(function* () {
            yield* finding("head-1");
            assert.notInstanceOf(yield* step("builder"), StepFailed);
            yield* finding("head-2");
            assert.strictEqual((yield* step("builder")).message, repairLimitRefusal(2));
          }),
        { env: { T3CODE_FACTORY_MAX_REPAIR_ROUNDS: "2" } },
      );
      yield* withRepairHook(
        ({ finding, step }) =>
          Effect.gen(function* () {
            for (const head of ["head-1", "head-2", "head-3"]) yield* finding(head);
            assert.notInstanceOf(yield* step("builder"), StepFailed);
          }),
        { maxRepairRounds: 4, env: { T3CODE_FACTORY_MAX_REPAIR_ROUNDS: "2" } },
      );
      // A value below one is a mistake: the default applies.
      yield* withRepairHook(
        ({ finding, step }) =>
          Effect.gen(function* () {
            for (const head of ["head-1", "head-2"]) yield* finding(head);
            assert.notInstanceOf(yield* step("builder"), StepFailed);
          }),
        { env: { T3CODE_FACTORY_MAX_REPAIR_ROUNDS: "0" } },
      );
    }),
  );

  it("tells the builder its round, and asks for a rethink on the last one", () => {
    assert.isUndefined(renderBuilderReference({ repair: { round: 0, limit: 3 } }));
    const first = renderBuilderReference({ repair: { round: 1, limit: 3 } })!;
    assert.include(first, "## Repair round");
    assert.include(first, "drew review or verifier findings 1 time.");
    assert.notInclude(first, "last round");
    const last = renderBuilderReference({ repair: { round: 2, limit: 3 } })!;
    assert.include(last, "This is the last round. Do not patch the latest findings one more time.");
  });
});
