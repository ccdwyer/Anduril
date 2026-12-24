// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- Test creates executable temp scripts and sets a test secret env var to verify scrubbing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  TrustedActionId,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeLeaseStore, makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { TrustedActionRegistryPort } from "../authoring/registry/TrustedActionRegistryPort.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import * as Interpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { FACTORY_FROZEN } from "../steering/FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as Approval from "./DurableApprovalResumeService.ts";
import * as Ledger from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import * as FactoryTrustedScriptExecutor from "./FactoryTrustedScriptExecutor.ts";
import { LOCAL_COORDINATOR_PAUSED } from "./LocalCoordinatorWorker.ts";
import {
  hasTrustedActionAccess,
  resolveTrustedActionWorkspace,
} from "./ProjectWorkspaceBinding.ts";
import { WorktreeSessionCoordinator } from "./WorktreeSessionCoordinator.ts";

const sha256File = (path: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex") as Sha256Hex;

const writeExecutable = (
  dir: string,
  relPath: string,
  content: string,
): { path: string; sha: Sha256Hex } => {
  const full = NodePath.join(dir, relPath);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, { mode: 0o755 });
  NodeFS.chmodSync(full, 0o755);
  return { path: full, sha: sha256File(full) };
};

const makeRegistryLayer = (
  entries: ReadonlyArray<{
    readonly actionId: string;
    readonly version: number;
    readonly scriptRelPath: string;
    readonly contentSha256: Sha256Hex;
  }>,
) =>
  Layer.succeed(
    TrustedActionRegistryPort,
    TrustedActionRegistryPort.of({
      register: () => Effect.die("unused"),
      resolveVerified: (actionId, contentSha256) => {
        const hit = entries.find(
          (e) => e.actionId === actionId && e.contentSha256 === contentSha256,
        );
        if (!hit) {
          return Effect.fail(
            new FactoryAuthoringError({
              reason: "trusted_action_mismatch",
              message: `Unknown or unverified action ${actionId}`,
            }),
          );
        }
        return Effect.succeed({
          actionId: TrustedActionId.make(hit.actionId),
          version: hit.version,
          scriptRelPath: TrimmedNonEmptyString.make(hit.scriptRelPath),
          contentSha256: hit.contentSha256,
          displayLabel: TrimmedNonEmptyString.make(hit.actionId),
          description: "test action",
          registeredAtMs: 1_000,
        });
      },
      list: () => Effect.succeed([]),
    }),
  );

describe("FactoryTrustedScriptExecutor", () => {
  it.effect.each([
    "before launch",
    "lost result",
    "lost checkpoint",
    "lost approval checkpoint",
    "uncertain exit",
    "no lease service",
    "no headless slots",
    "worker sleeps during claim",
    "paused on this server",
    "freeze during claim",
    "frozen with builds off during claim",
    "budget changed during claim",
    "revoked before launch",
    "revoked after launch",
    "revised during claim",
    "revised during settlement",
    "PM changed during claim",
    "root changed during claim",
    "base changed during claim",
    "branch changed during settlement",
    "project changed during claim",
    "chat access changed during settlement",
    "workflow changed before launch",
    "workflow changed during claim",
    "workflow changed during settlement",
    "chat changed during settlement",
  ])("never spawns a trusted script twice after restart (%s)", (scenario) =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync("/tmp/factory-script-restart-")),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const script = writeExecutable(
        root,
        "script.sh",
        `#!/bin/sh\necho ran >> calls\necho done\nexit ${scenario === "uncertain exit" ? 7 : 0}\n`,
      );
      const action = {
        actionId: TrustedActionId.make("local-check"),
        version: 1,
        contentSha256: script.sha,
        displayLabel: "Local check",
        editable: false as const,
      };
      const registry = makeRegistryLayer([{ ...action, scriptRelPath: "script.sh" }]);
      const executor = yield* FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor.pipe(
        Effect.provide(FactoryTrustedScriptExecutor.layer.pipe(Layer.provide(registry))),
      );
      const store = makeFakeWorkflowDefinitionStore();
      const projectId = ProjectId.make("project");
      const workflowId = WorkflowDefId.make("checks");
      const entryNodeId = WorkflowNodeId.make("check");
      store.seedPublished({
        schemaVersion: 1,
        projectId,
        workflowId,
        version: 1,
        name: "Checks",
        entryNodeId,
        layout: {},
        pinnedTemplates: {},
        edges: [],
        nodes: [
          { nodeId: entryNodeId, kind: "trusted_action", label: "Check", trustedAction: action },
        ],
      });
      const runId = FactoryRunId.make("check-run");
      const buildsOff = scenario === "frozen with builds off during claim";
      const ledger = yield* Ledger.ExecutionLedgerStore.pipe(
        Effect.provide(Ledger.layerWith({ checkBuilds: buildsOff })),
      );
      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const roles = makeFakeProjectRoleStore().service;
      const config = ConfigProvider.fromUnknown({ T3CODE_FACTORY_WORKTREE_ROOT: root });
      const coordinator = yield* WorktreeSessionCoordinator.pipe(
        Effect.provide(
          Layer.mock(WorktreeSessionCoordinator, {
            verifyWorkspace: ({ workspacePath }) => Effect.succeed(workspacePath),
          }),
        ),
      );
      yield* sql`CREATE TABLE projects (id TEXT, workspace_root TEXT)`;
      yield* sql`INSERT INTO projects VALUES (${projectId}, ${root})`;
      const chat =
        scenario === "chat access changed during settlement"
          ? {
              pmActorId: SteeringAuthorId.make("pm"),
              pmThreadId: "request",
              intentRevision: 0,
              specId: "spec",
              criteriaHash: "a".repeat(64),
            }
          : undefined;
      if (chat) {
        yield* roles.bindRequestProject(FactoryRequestId.make(chat.pmThreadId), projectId);
        yield* roles.setRole({ projectId, actorId: chat.pmActorId, role: "pm" });
        yield* sql`CREATE TABLE orchestration_v2_projection_threads
          (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
          ('request', ${projectId}, NULL, '{"lineage":{"rootThreadId":"request"}}')`;
      }
      const original = yield* ledger.createCorrelation({
        ...chat,
        requestId: "request",
        interpretedRunId: runId,
        projectId,
        repoPath: root,
        baseBranch: "main",
        baseSha: "a".repeat(40),
        worktreeRoot: root,
        workspacePath: root,
        status: "running",
      });
      yield* ledger.updateCorrelation(original.correlationId, { prBranch: "factory/test" });
      const leases = makeFakeLeaseStore();
      const noCapacity = scenario === "no headless slots";
      const asleep = scenario === "worker sleeps during claim";
      const paused = scenario === "paused on this server";
      const workers = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
      if (noCapacity || asleep || paused) {
        yield* runFleetMigrations();
        yield* workers.enroll({
          workerId: WorkerId.make("worker:local-coordinator"),
          hostName: "local-coordinator",
          os: "macos",
          capabilities: [],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: noCapacity ? 0 : 1,
        });
        if (paused) yield* workers.drain(WorkerId.make("worker:local-coordinator"));
      }
      const initial =
        noCapacity || asleep || paused
          ? yield* LeasePort.pipe(Effect.provide(LeaseStore.layer))
          : undefined;
      let checks = 0;
      const startServer = (restart = false) => {
        const service = !restart && initial ? initial : leases.service;
        const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
          trustedActionHandler: executor.makeInterpreterTrustedActionHook({
            verifyWorkspaceAccess: (binding) =>
              hasTrustedActionAccess(binding, Option.some(sql), roles).pipe(
                Effect.provideService(ConfigProvider.ConfigProvider, config),
              ),
            resolveWorkspaceRoot: (id, project) =>
              resolveTrustedActionWorkspace(
                id,
                project,
                ledger,
                coordinator,
                Option.some(sql),
                roles,
              ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config)),
            ledger,
            ...(!restart && initial ? { workerRegistry: workers } : {}),
            ...(restart || scenario !== "no lease service"
              ? {
                  leasePort: {
                    ...service,
                    verifyActiveFence: (input) => {
                      checks++;
                      return !restart &&
                        (scenario === "revoked before launch" ||
                          (scenario === "revoked after launch" && checks > 1))
                        ? Effect.succeed({ valid: false as const })
                        : service.verifyActiveFence(input);
                    },
                  },
                }
              : {}),
          }),
        });
        return WorkflowInterpreterPort.pipe(
          Effect.provide(
            Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, registry, hooks))),
          ),
        );
      };
      yield* runInterpreterMigrations();
      const lostCheckpoint =
        scenario === "lost checkpoint" || scenario === "lost approval checkpoint";
      if (scenario === "freeze during claim" || buildsOff || lostCheckpoint)
        yield* runFactorySteeringMigrations();
      if (scenario === "before launch")
        yield* sql`CREATE TRIGGER fail_checkpoint BEFORE INSERT ON factory_interpreter_local_actions
            BEGIN SELECT RAISE(ABORT, 'claim unavailable'); END`;
      else if (asleep)
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_fleet_workers SET health_note='health:sleep'; END`;
      else if (scenario === "freeze during claim" || buildsOff)
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('freeze','open','pm','owner','now','drill'); END`;
      else if (scenario === "budget changed during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET status='budget_exceeded'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "revised during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET intent_revision=intent_revision+1
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "PM changed during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET pm_actor_id='replacement'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "root changed during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET outer_run_id='replacement'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "base changed during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET base_sha='replacement'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "branch changed during settlement")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER UPDATE OF result_json ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET pr_branch='factory/replaced'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "project changed during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE projects SET workspace_root='/moved'; END`;
      else if (scenario === "chat access changed during settlement")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER UPDATE OF result_json ON factory_interpreter_local_actions
            BEGIN UPDATE orchestration_v2_projection_threads SET deleted_at='now'; END`;
      else if (scenario === "workflow changed before launch")
        yield* ledger.updateCorrelation(original.correlationId, { workflowDigest: "a".repeat(64) });
      else if (scenario === "workflow changed during claim")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER INSERT ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET workflow_id='replacement'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "workflow changed during settlement")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER UPDATE OF result_json ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET workflow_version=2
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "chat changed during settlement")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER UPDATE OF result_json ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET pm_thread_id='replacement'
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (scenario === "lost result")
        yield* sql`CREATE TRIGGER fail_checkpoint BEFORE UPDATE ON factory_interpreter_local_actions
            BEGIN SELECT RAISE(ABORT, 'result interrupted'); END`;
      else if (scenario === "revised during settlement")
        yield* sql`CREATE TRIGGER fail_checkpoint AFTER UPDATE OF result_json ON factory_interpreter_local_actions
            BEGIN UPDATE factory_execution_correlations SET intent_revision=intent_revision+1
            WHERE interpreted_run_id=NEW.run_id; END`;
      else if (lostCheckpoint) {
        yield* sql`CREATE TRIGGER freeze_action AFTER UPDATE OF result_json ON factory_interpreter_local_actions
            BEGIN INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('freeze','open','pm','owner','now','drill'); END`;
        yield* sql`CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF completed_node_ids_json ON factory_interpreter_runs
            BEGIN SELECT RAISE(ABORT, 'checkpoint interrupted'); END`;
      }
      const first = yield* startServer();
      const interruptedApproval =
        scenario === "lost approval checkpoint" || scenario === "lost result";
      if (interruptedApproval || scenario === "freeze during claim") {
        yield* ledger.enqueueApprovalWakeup({
          decisionId: "approved",
          gateId: "release",
          correlationId: original.correlationId,
          interpretedRunId: runId,
          intentRevision: original.intentRevision,
        });
      }
      if (interruptedApproval) {
        const [claim] = yield* ledger.claimPendingWakeups({
          claimerId: "before-restart",
          nowMs: 1,
          maxAttempts: 1,
        });
        assert.strictEqual(claim?.attemptCount, 1);
      }
      // Builds off wins over the freeze: the run fails for good instead of waiting to resume.
      if (buildsOff) {
        const failed = yield* first.startInterpretedRun({
          projectId,
          requestId: FactoryRequestId.make("request"),
          workflowId,
          runId,
          input: chat ?? {},
          idempotencyKey: "check",
        });
        assert.strictEqual(failed.status, "failed");
        assert.include(failed.failureReason ?? "", "not allowed on this server yet");
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "calls")));
        return;
      }
      const error = yield* Effect.flip(
        first.startInterpretedRun({
          projectId,
          requestId: FactoryRequestId.make("request"),
          workflowId,
          runId,
          input: chat ?? {},
          idempotencyKey: "check",
        }),
      );
      if (
        noCapacity ||
        asleep ||
        paused ||
        scenario === "before launch" ||
        scenario === "workflow changed before launch" ||
        scenario.endsWith("during claim") ||
        scenario === "no lease service" ||
        scenario === "revoked before launch"
      )
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "calls")));
      if (
        noCapacity ||
        asleep ||
        scenario.startsWith("revoked") ||
        scenario === "workflow changed before launch" ||
        scenario.includes("changed during") ||
        scenario === "no lease service" ||
        scenario.startsWith("revised")
      )
        assert.include(error.message, "workspace_not_leased");
      // Exact, so Intake can hold the start until the server resumes.
      else if (paused) assert.strictEqual(error.message, LOCAL_COORDINATOR_PAUSED);
      else if (scenario === "uncertain exit") assert.include(error.message, "code 7");
      else if (scenario === "freeze during claim")
        assert.include(error.message, "factory is frozen");
      else if (lostCheckpoint)
        assert.include(error.message, "Failed to update interpreted run state");
      else assert.include(error.message, "Reconcile the existing run");
      const resumeApproval = (interpreter: typeof first) =>
        Approval.DurableApprovalResumeService.pipe(
          Effect.flatMap((service) =>
            service.processPendingWakeups({ maxAttempts: 1, nowMs: 70000 }),
          ),
          Effect.provide(Approval.layer),
          Effect.provideService(WorkflowInterpreterPort, interpreter),
          Effect.provideService(Ledger.ExecutionLedgerStore, ledger),
        );
      if (scenario === "freeze during claim") {
        const [held] = yield* resumeApproval(first);
        assert.strictEqual(held?.errorMessage, FACTORY_FROZEN);
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "calls")));
        const [row] = yield* sql`SELECT status, attempt_count FROM factory_approval_wakeups`;
        assert.strictEqual(row?.status, "pending");
        assert.strictEqual(row?.attempt_count, 0);
      }
      if (scenario !== "lost approval checkpoint")
        yield* sql`DROP TRIGGER IF EXISTS fail_checkpoint`;
      if (scenario === "workflow changed before launch")
        yield* ledger.updateCorrelation(original.correlationId, { workflowDigest: null });
      const restarted = yield* startServer(true);
      if (interruptedApproval) {
        if (scenario === "lost result")
          yield* sql`INSERT INTO factory_interpreter_local_actions (run_id,node_id,result_json)
            VALUES (${runId},'other','{"output":{"stdout":"done"}}')`;
        assert.isEmpty(yield* resumeApproval(restarted));
        const wakeup = Option.getOrThrow(yield* ledger.getWakeupByDecisionId("approved"));
        assert.strictEqual(wakeup.status, lostCheckpoint ? "pending" : "failed");
        if (lostCheckpoint) {
          assert.strictEqual(wakeup.attemptCount, 0);
          yield* sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('open','freeze','pm','owner','later','resume')`;
          const [interrupted] = yield* resumeApproval(restarted);
          assert.strictEqual(interrupted?.status, "failed");
          assert.notInclude(interrupted?.errorMessage ?? "", "checkpoint interrupted");
          const retry = Option.getOrThrow(yield* ledger.getWakeupByDecisionId("approved"));
          assert.deepEqual([retry.status, retry.attemptCount], ["pending", 0]);
          yield* sql`DROP TRIGGER fail_checkpoint`;
        }
      }
      if (scenario === "freeze during claim" || scenario === "lost approval checkpoint") {
        const [resumed] = yield* resumeApproval(restarted);
        assert.strictEqual(resumed?.interpretedStatus, "completed");
      }
      if (scenario === "before launch") {
        yield* ledger.updateCorrelation(original.correlationId, { interpretedRunId: null });
        const sibling = yield* ledger.createCorrelation({
          requestId: "sibling",
          interpretedRunId: runId,
          projectId,
          workspacePath: root,
          status: "running",
        });
        assert.isTrue(yield* Effect.isFailure(restarted.resumeRun(runId)));
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "calls")));
        yield* ledger.updateCorrelation(sibling.correlationId, { interpretedRunId: null });
        yield* ledger.updateCorrelation(original.correlationId, { interpretedRunId: runId });
      }
      const result = yield* Effect.exit(restarted.resumeRun(runId));
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "calls"), "utf8"), "ran\n");
      if (
        scenario === "uncertain exit" ||
        scenario === "lost result" ||
        scenario.endsWith("during settlement") ||
        scenario === "revoked after launch"
      )
        assert.isTrue(Exit.isFailure(result));
      else {
        assert.isTrue(Exit.isSuccess(result));
        const [row] = yield* sql<{
          stdout: string;
        }>`SELECT json_extract(execution_context_json,'$.outputs.check.stdout') AS stdout
            FROM factory_interpreter_runs WHERE run_id=${runId} AND status='completed'`;
        assert.strictEqual(row?.stdout, "done\n");
      }
      assert.isAbove(leases.snapshot().length, 0);
      for (const lease of leases.snapshot()) {
        assert.strictEqual(lease.runId, runId);
        assert.strictEqual(lease.requestId, "request");
        assert.strictEqual(lease.stepId, "check");
        assert.strictEqual(lease.attemptId, "check-run:check");
        assert.isNotNull(lease.releasedAtMs);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("runs a first trusted step on a fresh machine with no enrolled local worker", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync("/tmp/factory-script-fresh-")),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const script = writeExecutable(
        root,
        "script.sh",
        "#!/bin/sh\necho ran >> calls\necho done\n",
      );
      const action = {
        actionId: TrustedActionId.make("local-check"),
        version: 1,
        contentSha256: script.sha,
        displayLabel: "Local check",
        editable: false as const,
      };
      const registry = makeRegistryLayer([{ ...action, scriptRelPath: "script.sh" }]);
      const executor = yield* FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor.pipe(
        Effect.provide(FactoryTrustedScriptExecutor.layer.pipe(Layer.provide(registry))),
      );
      const store = makeFakeWorkflowDefinitionStore();
      const projectId = ProjectId.make("project");
      const workflowId = WorkflowDefId.make("checks");
      const entryNodeId = WorkflowNodeId.make("check");
      store.seedPublished({
        schemaVersion: 1,
        projectId,
        workflowId,
        version: 1,
        name: "Checks",
        entryNodeId,
        layout: {},
        pinnedTemplates: {},
        edges: [],
        nodes: [
          { nodeId: entryNodeId, kind: "trusted_action", label: "Check", trustedAction: action },
        ],
      });
      const runId = FactoryRunId.make("check-run");
      const ledger = yield* Ledger.ExecutionLedgerStore.pipe(
        Effect.provide(Ledger.layerWith({ checkBuilds: false })),
      );
      yield* runFactoryExecutionMigrations();
      yield* runFleetMigrations();
      const sql = yield* SqlClient.SqlClient;
      const roles = makeFakeProjectRoleStore().service;
      const config = ConfigProvider.fromUnknown({ T3CODE_FACTORY_WORKTREE_ROOT: root });
      const coordinator = yield* WorktreeSessionCoordinator.pipe(
        Effect.provide(
          Layer.mock(WorktreeSessionCoordinator, {
            verifyWorkspace: ({ workspacePath }) => Effect.succeed(workspacePath),
          }),
        ),
      );
      yield* sql`CREATE TABLE projects (id TEXT, workspace_root TEXT)`;
      yield* sql`INSERT INTO projects VALUES (${projectId}, ${root})`;
      const original = yield* ledger.createCorrelation({
        requestId: "request",
        interpretedRunId: runId,
        projectId,
        repoPath: root,
        baseBranch: "main",
        baseSha: "a".repeat(40),
        worktreeRoot: root,
        workspacePath: root,
        status: "running",
      });
      yield* ledger.updateCorrelation(original.correlationId, { prBranch: "factory/test" });
      const workers = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
      const leasePort = yield* LeasePort.pipe(
        Effect.provide(LeaseStore.layer.pipe(Layer.provide(WorkerRegistry.layer))),
      );
      const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
        trustedActionHandler: executor.makeInterpreterTrustedActionHook({
          verifyWorkspaceAccess: (binding) =>
            hasTrustedActionAccess(binding, Option.some(sql), roles).pipe(
              Effect.provideService(ConfigProvider.ConfigProvider, config),
            ),
          resolveWorkspaceRoot: (id, project) =>
            resolveTrustedActionWorkspace(
              id,
              project,
              ledger,
              coordinator,
              Option.some(sql),
              roles,
            ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config)),
          ledger,
          leasePort,
          workerRegistry: workers,
        }),
      });
      yield* runInterpreterMigrations();
      const interpreter = yield* WorkflowInterpreterPort.pipe(
        Effect.provide(
          Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, registry, hooks))),
        ),
      );
      const run = yield* interpreter.startInterpretedRun({
        projectId,
        requestId: FactoryRequestId.make("request"),
        workflowId,
        runId,
        input: {},
        idempotencyKey: "check",
      });
      assert.strictEqual(run.status, "completed");
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "calls"), "utf8"), "ran\n");
      const worker = Option.getOrThrow(
        yield* workers.getWorker(WorkerId.make("worker:local-coordinator")),
      );
      assert.strictEqual(worker.status, "active");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "verifies pinned SHA-256, scrubs env, caps stdout at 64 KiB, and propagates nonzero exit & timeouts",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-script-test-"));
        try {
          const okScript = writeExecutable(
            tempDir,
            "scripts/ok.sh",
            '#!/bin/sh\necho "arg1=$1"\necho "secret=$SECRET_TOKEN"\necho "action=$FACTORY_ACTION_ID"\necho "path=$PATH"\n',
          );
          const loudScript = writeExecutable(
            tempDir,
            "scripts/loud.sh",
            "#!/bin/sh\nhead -c 100000 /dev/zero | tr '\\0' 'A'\n",
          );
          const failScript = writeExecutable(
            tempDir,
            "scripts/fail.sh",
            "#!/bin/sh\necho 'boom' >&2\nexit 7\n",
          );
          const slowScript = writeExecutable(tempDir, "scripts/slow.sh", "#!/bin/sh\nsleep 2\n");

          const prevSecret = process.env.SECRET_TOKEN;
          const previousPath = process.env.PATH;
          process.env.PATH = [tempDir, ".", previousPath].join(NodePath.delimiter);
          process.env.SECRET_TOKEN = "top-secret-must-be-scrubbed";

          const registry = makeRegistryLayer([
            {
              actionId: "act-ok",
              version: 1,
              scriptRelPath: "scripts/ok.sh",
              contentSha256: okScript.sha,
            },
            {
              actionId: "act-loud",
              version: 1,
              scriptRelPath: "scripts/loud.sh",
              contentSha256: loudScript.sha,
            },
            {
              actionId: "act-fail",
              version: 1,
              scriptRelPath: "scripts/fail.sh",
              contentSha256: failScript.sha,
            },
            {
              actionId: "act-slow",
              version: 1,
              scriptRelPath: "scripts/slow.sh",
              contentSha256: slowScript.sha,
            },
          ]);
          const executorLayer = FactoryTrustedScriptExecutor.layer.pipe(Layer.provide(registry));

          try {
            yield* Effect.gen(function* () {
              const exec = yield* FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor;

              // 1. Happy path with fixed args & scrubbed env (no host secrets leaked!)
              const ok = yield* exec.executeTrustedAction({
                actionId: TrustedActionId.make("act-ok"),
                version: 1,
                contentSha256: okScript.sha,
                workspaceRoot: tempDir,
                args: ["hello; echo injected"],
                envMetadata: { FACTORY_ACTION_ID: "spoofed" },
              });
              assert.strictEqual(ok.exitCode, 0);
              assert.include(ok.stdout, "arg1=hello; echo injected");
              assert.notInclude(ok.stdout, "top-secret-must-be-scrubbed");
              assert.include(ok.stdout, "action=act-ok");
              assert.notInclude(ok.stdout, tempDir);
              assert.notInclude(ok.stdout, "path=.:");

              // 2. Bounded 64 KiB stdout cap
              const loud = yield* exec.executeTrustedAction({
                actionId: TrustedActionId.make("act-loud"),
                version: 1,
                contentSha256: loudScript.sha,
                workspaceRoot: tempDir,
              });
              assert.isTrue(loud.stdoutTruncated);
              assert.strictEqual(
                Buffer.byteLength(loud.stdout, "utf8"),
                FactoryTrustedScriptExecutor.MAX_TRUSTED_SCRIPT_OUTPUT_BYTES,
              );

              // 3. Nonzero exit propagates cleanly
              const failExit = yield* Effect.exit(
                exec.executeTrustedAction({
                  actionId: TrustedActionId.make("act-fail"),
                  version: 1,
                  contentSha256: failScript.sha,
                  workspaceRoot: tempDir,
                }),
              );
              assert.isTrue(Exit.isFailure(failExit));

              // 4. Timeout terminates child cleanly
              const timeoutExit = yield* Effect.exit(
                exec.executeTrustedAction({
                  actionId: TrustedActionId.make("act-slow"),
                  version: 1,
                  contentSha256: slowScript.sha,
                  workspaceRoot: tempDir,
                  timeoutMs: 120,
                }),
              );
              assert.isTrue(Exit.isFailure(timeoutExit));

              // 5. On-disk tamper after registration is caught BEFORE spawning
              NodeFS.writeFileSync(okScript.path, "#!/bin/sh\necho tampered\n", { mode: 0o755 });
              const tamperExit = yield* Effect.exit(
                exec.executeTrustedAction({
                  actionId: TrustedActionId.make("act-ok"),
                  version: 1,
                  contentSha256: okScript.sha,
                  workspaceRoot: tempDir,
                }),
              );
              assert.isTrue(Exit.isFailure(tamperExit));
            }).pipe(Effect.provide(Layer.mergeAll(registry, executorLayer)));
          } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            if (prevSecret === undefined) {
              delete process.env.SECRET_TOKEN;
            } else {
              process.env.SECRET_TOKEN = prevSecret;
            }
          }
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
