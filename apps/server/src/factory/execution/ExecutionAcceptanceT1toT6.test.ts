// oxlint-disable effecttsgo/node-builtin-import -- End-to-end T1-T6 acceptance suite creates real temp git repos, worktrees, and PNG proof fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { parseSetupProposals } from "@t3tools/shared/factoryWorkflowProposals";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { createIntakeWorkflow } from "@t3tools/contracts/factoryAuthoring";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { Sha256Hex, CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import {
  SteeringAuthorId,
  SteeringDecisionId,
  type SteeringDecisionCard,
} from "@t3tools/contracts/factorySteering";
import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import { verifyNextCandidate } from "../verification/CandidateVerification.ts";
import { C2RpcGateway } from "../intake/IntakeGateways.ts";
import { DRpcGateway } from "../authoring/AuthoringGateways.ts";
import { IntakeOutboxWorker } from "../intake/core/IntakeOutboxWorker.ts";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { B2RpcGateway } from "../verification/VerificationGateways.ts";
import * as B2Runtime from "../verification/VerificationRuntime.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import * as C1Runtime from "../fleet/FleetRuntime.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { MAX_LEASE_TTL_MS } from "../fleet/leases/LeaseStore.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import * as C2Runtime from "../intake/IntakeRuntime.ts";
import {
  WorkflowStarterPort,
  makeWorkflowExecutionBridgeLayer,
} from "../workflows/WorkflowStarterPort.ts";
import * as DRuntime from "../authoring/AuthoringRuntime.ts";
import {
  WorkflowInterpreterPort,
  type InterpretedRunRecord,
} from "../interpreter/WorkflowInterpreterPort.ts";
import { ERpcGateway } from "../ops/OpsGateways.ts";
import * as ERuntime from "../ops/OpsRuntime.ts";
import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as DecisionRpc from "../evidence/decisions/DecisionRpc.ts";
import * as EvidenceInvalidation from "../evidence/verdicts/EvidenceInvalidation.ts";
import * as IdeationEngine from "../ideation/IdeationEngine.ts";
import * as IdeationRuntime from "../ideation/IdeationRuntime.ts";
import {
  checkYoloSafeGitDiff,
  evaluateYoloSafeBase,
  globMatch,
} from "../ideation/YoloSafePaths.ts";
import * as YoloYeetModeService from "../ideation/YoloYeetModeService.ts";
import { makeProductionVerifierRunners } from "../plugins/verifiers/VerifierRunnerFactory.ts";
import {
  WEB_VERIFIER_MANIFEST,
  WEB_VERIFIER_PLUGIN_NAME,
} from "../plugins/verifiers/web/manifest.ts";
import {
  MINIMAL_PNG_BYTES,
  type WebBrowserDriver,
} from "../plugins/verifiers/web/WebBrowserDriver.ts";
import { computeDirectoryBuildId } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import * as BoundedArtifactFinalizer from "./BoundedArtifactFinalizer.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import * as ExecutionRuntime from "./ExecutionRuntime.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";
import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const sha256Hex = (data: string | Buffer): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

const runGitSync = (cwd: string, args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Factory Acceptance Bot",
      "-c",
      "user.email=factory-acceptance@local",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const makeTempGitWorkspace = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-t1-t6-"));
  const repoPath = NodePath.join(root, "repo");
  const worktreeRoot = NodePath.join(root, "worktrees");
  const scratchDir = NodePath.join(root, "scratch");
  NodeFS.mkdirSync(repoPath, { recursive: true });
  NodeFS.mkdirSync(worktreeRoot, { recursive: true });
  NodeFS.mkdirSync(scratchDir, { recursive: true });

  runGitSync(repoPath, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repoPath, ".gitignore"), "dist/\n");
  NodeFS.writeFileSync(NodePath.join(repoPath, "README.md"), "# Factory Acceptance Repo\n");
  NodeFS.writeFileSync(NodePath.join(repoPath, "package-lock.json"), '{"lockfileVersion":3}\n');
  runGitSync(repoPath, ["add", "."]);
  runGitSync(repoPath, ["commit", "-m", "chore: initial commit"]);

  return {
    root,
    repoPath,
    worktreeRoot,
    scratchDir,
    cleanup: () => {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
};

const buildWebDistAndComputeId = Effect.fn("Acceptance.buildWebDistAndComputeId")(function* (
  workspacePath: string,
  htmlContent: string,
) {
  const distDir = NodePath.join(workspacePath, "dist");
  NodeFS.mkdirSync(distDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(distDir, "index.html"),
    `<!doctype html><html><body>${htmlContent}</body></html>`,
  );
  const buildId = yield* Effect.promise(() => computeDirectoryBuildId(workspacePath));
  assert.isNotNull(buildId);
  return buildId!;
});

const makeDeterministicWebBrowserDriver = (htmlBody: string): WebBrowserDriver["Service"] => ({
  openSession: Effect.fn("TestWebBrowserDriver.openSession")(() =>
    Effect.succeed({
      inspect: Effect.fn("TestWebBrowserDriver.inspect")((input) =>
        Effect.succeed({
          url: input.url,
          httpStatus: 200,
          title: "Factory Acceptance Dashboard",
          domHtml: `<html><body><h1>${htmlBody}</h1></body></html>`,
          visibleText: htmlBody,
          consoleErrors: [],
          networkErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES.slice(),
          elements: {},
          assertionsExecuted: 1,
        }),
      ),
      close: Effect.fn("TestWebBrowserDriver.close")(() => Effect.void),
    }),
  ),
});

interface LocalGitPrTransportOptions {
  readonly repoPath: string;
  readonly failFirstMerge?: boolean;
}

/**
 * Local real-git `GitHubPrTransportPort` backed by a real repository checkout.
 * Never skips PR creation/readback and performs a real squash or merge onto `baseBranch`
 * when `mergePullRequest` is invoked, returning real git merge commit SHAs for T1/T4/T6.
 */
const makeLocalGitPrTransport = (options: LocalGitPrTransportOptions) => {
  const prs: Array<GitHubPrDeliveryService.RemotePullRequestView> = [];
  let nextPrNumber = 77;
  let createCalls = 0;
  let mergeCalls = 0;
  let review = "APPROVED";
  let reviewedHead: string | undefined;
  let ci = "SUCCESS";
  let failedOnce = false;

  const transport: GitHubPrDeliveryService.GitHubPrTransportPort["Service"] =
    GitHubPrDeliveryService.GitHubPrTransportPort.of({
      pushBranch: Effect.fn("LocalGitPrTransport.pushBranch")((input) =>
        Effect.sync(() => {
          // Branch ref in a worktree already exists in the shared repo gitdir; update only if missing/stale.
          let currentRef = "";
          try {
            currentRef = runGitSync(options.repoPath, [
              "rev-parse",
              `refs/heads/${input.branchName}`,
            ]);
          } catch {
            currentRef = "";
          }
          if (currentRef !== input.headSha) {
            runGitSync(options.repoPath, ["branch", "-f", input.branchName, input.headSha]);
          }
          return { pushed: true as const };
        }),
      ),
      findPullRequests: Effect.fn("LocalGitPrTransport.findPullRequests")((input) =>
        Effect.sync(() =>
          prs.filter(
            (pr) =>
              pr.baseBranch === input.baseBranch &&
              pr.headBranch === input.headBranch &&
              (input.requestMarker.length === 0 || pr.body.includes(input.requestMarker)),
          ),
        ),
      ),
      createPullRequest: Effect.fn("LocalGitPrTransport.createPullRequest")((input) =>
        Effect.sync(() => {
          createCalls += 1;
          const headSha = runGitSync(options.repoPath, ["rev-parse", input.headBranch]);
          const prNumber = nextPrNumber++;
          const target =
            input.repo.split("/").length === 3 ? input.repo : `github.com/${input.repo}`;
          const pr: GitHubPrDeliveryService.RemotePullRequestView = {
            prNumber,
            prUrl: `https://${target}/pull/${prNumber}`,
            state: "open",
            baseBranch: input.baseBranch,
            headBranch: input.headBranch,
            headSha,
            body: input.body,
            mergeCommitSha: null,
            mergeMethod: null,
          };
          prs.push(pr);
          return pr;
        }),
      ),
      mergePullRequest: Effect.fn("LocalGitPrTransport.mergePullRequest")((input) =>
        Effect.gen(function* () {
          if (options.failFirstMerge === true && !failedOnce) {
            failedOnce = true;
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message: "Simulated crash right after PR creation before merge confirmation.",
            });
          }
          const idx = prs.findIndex((candidate) => candidate.prNumber === input.prNumber);
          if (idx < 0) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message: `PR #${input.prNumber} not found.`,
            });
          }
          const pr = prs[idx]!;
          if (pr.headSha !== input.expectedHeadSha) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message: `Head SHA mismatch on PR #${pr.prNumber}.`,
            });
          }

          const hold = GitHubPrDeliveryService.gitHubMergeHold(
            {
              state: "OPEN",
              isDraft: false,
              isCrossRepository: false,
              headRefOid: pr.headSha,
              baseRefName: pr.baseBranch,
              headRefName: pr.headBranch,
              body: pr.body,
              reviewDecision: review,
              reviews: [{ state: review, commit: { oid: reviewedHead ?? pr.headSha } }],
              mergeStateStatus: "CLEAN",
              statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: ci }],
            },
            input,
          );
          if (hold)
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              ...hold,
            });
          if (input.beforeMerge)
            yield* input.beforeMerge(runGitSync(options.repoPath, ["rev-parse", pr.baseBranch]));
          mergeCalls += 1;
          runGitSync(options.repoPath, ["checkout", pr.baseBranch]);
          if (input.mergeMethod === "squash") {
            runGitSync(options.repoPath, ["merge", "--squash", pr.headSha]);
            runGitSync(options.repoPath, ["commit", "-m", "Squash PR #" + pr.prNumber]);
          } else
            runGitSync(options.repoPath, [
              "merge",
              "--no-ff",
              "-m",
              `Merge pull request #${pr.prNumber} from ${pr.headBranch}`,
              pr.headSha,
            ]);
          const landing = {
            mergeCommitSha: runGitSync(options.repoPath, ["rev-parse", "HEAD"]),
            landedBaseSha: runGitSync(options.repoPath, ["rev-parse", "HEAD^1"]),
            landedTreeSha: runGitSync(options.repoPath, ["rev-parse", "HEAD^{tree}"]),
            mergeMethod: input.mergeMethod,
          };
          prs[idx] = { ...pr, state: "merged", ...landing };
          return { merged: true, ...landing };
        }),
      ),
    });

  return {
    transport,
    getPrs: () => [...prs],
    getCreateCalls: () => createCalls,
    setReview: (decision: string, check: string, head?: string) => {
      reviewedHead = head;
      review = decision;
      ci = check;
    },
    getMergeCalls: () => mergeCalls,
  };
};

interface AcceptanceHarnessOptions {
  readonly realBrowser?: boolean;
  readonly serverBaseDir?: string;
  readonly repoPath: string;
  readonly enableWebVerifier?: boolean;
  readonly webHtmlBody?: string;
  readonly failFirstMerge?: boolean;
  readonly agentTurnTransport?: ProviderMeteredDispatcher.AgentTurnTransportPort["Service"];
  readonly customInterpreter?: WorkflowInterpreterPort["Service"];
}

const buildAcceptanceLayer = (
  sqlLayer: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>,
  options: AcceptanceHarnessOptions,
) => {
  const localGit = makeLocalGitPrTransport({
    repoPath: options.repoPath,
    ...(options.failFirstMerge !== undefined ? { failFirstMerge: options.failFirstMerge } : {}),
  });

  const verifierRunners = makeProductionVerifierRunners({
    enableWeb: options.enableWebVerifier ?? true,
    enableIos: false,
    enableAndroid: false,
    web: {
      browserDriver: makeDeterministicWebBrowserDriver(
        options.webHtmlBody ?? "Checkout banner rendered with verified status",
      ),
    },
  }).verifierRunners;

  const layerC1Guards = C1Runtime.layerGuardPorts;
  const layerE = ERuntime.layer.pipe(Layer.provide(layerC1Guards));
  const layerCoordinator = FactoryCoordinator.layer.pipe(
    Layer.provide(Layer.mergeAll(layerC1Guards, layerE)),
  );
  const layerC1 = C1Runtime.layer.pipe(
    Layer.provide(layerEnvironmentAuthTest),
    Layer.provide(Layer.mergeAll(layerCoordinator, layerC1Guards, layerE)),
  );
  const layerExecutionLedger = ExecutionLedgerStore.layerWith({ checkBuilds: false });
  const layerApprovalBridge = ExecutionRuntime.makeApprovalWakeupBridgeLayer();
  const layerWorkflowBridge = makeWorkflowExecutionBridgeLayer();

  const layerB2 = B2Runtime.layerWith({
    ...(options.realBrowser ? {} : { verifierRunners }),
    useLoopbackPreviewTransports: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCoordinator,
        layerC1Guards,
        layerE,
        layerExecutionLedger,
        layerApprovalBridge,
        layerC1,
      ),
    ),
  );

  const layerC2 = C2Runtime.layerWith({
    backgroundWorkers: { enabled: false },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCoordinator,
        layerC1Guards,
        layerE,
        layerB2,
        layerC1,
        layerWorkflowBridge,
        layerExecutionLedger,
      ),
    ),
  );

  const layerIdeation = IdeationRuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(layerC1, layerExecutionLedger, layerB2, layerCoordinator)),
  );

  const layerWorktreeCoordinator = WorktreeSessionCoordinator.layer.pipe(
    Layer.provide(Layer.mergeAll(layerExecutionLedger, layerC1, layerIdeation)),
  );

  const dispatchers =
    options.agentTurnTransport === undefined
      ? Layer.empty
      : ProviderMeteredDispatcher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerExecutionLedger,
              layerWorktreeCoordinator,
              layerC1,
              layerE,
              Layer.succeed(
                ProviderMeteredDispatcher.AgentTurnTransportPort,
                options.agentTurnTransport,
              ),
            ),
          ),
        );
  const layerD = DRuntime.layerWith({
    workspaceDir: options.repoPath,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCoordinator,
        layerC1Guards,
        layerC1,
        layerC2,
        layerE,
        layerExecutionLedger,
        layerWorktreeCoordinator,
        dispatchers,
        layerWorkflowBridge,
      ),
    ),
  );

  const effectiveDLayer =
    options.customInterpreter !== undefined
      ? Layer.merge(layerD, Layer.succeed(WorkflowInterpreterPort, options.customInterpreter))
      : layerD;

  const layerExecution = ExecutionRuntime.layerWith({
    githubPrTransport: localGit.transport,
    ...(options.agentTurnTransport !== undefined
      ? { agentTurnTransport: options.agentTurnTransport }
      : {}),
    startupResume: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerExecutionLedger,
        layerWorktreeCoordinator,
        layerApprovalBridge,
        layerB2,
        layerC1,
        effectiveDLayer,
        layerE,
        layerCoordinator,
      ),
    ),
  );
  const layerSteeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCoordinator, SteeringIdentity.layer)),
  );
  const layerSteeringDecisions = SteeringDecisions.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSteeringCoordinator, layerC1Guards)),
  );

  const migratedSqlLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqlLayer));
  const baseLayer = Layer.mergeAll(
    migratedSqlLayer,
    ServerConfig.layerTest(options.repoPath, options.serverBaseDir ?? { prefix: "factory-t1-t6-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const fullLayer = Layer.mergeAll(
    layerCoordinator,
    layerC1Guards,
    layerC1,
    layerB2,
    layerC2,
    effectiveDLayer,
    layerE,
    layerExecution,
    layerIdeation,
    layerSteeringDecisions,
  ).pipe(Layer.provideMerge(baseLayer));

  return { fullLayer, localGit };
};

const seedIdeationRoot = Effect.fn("Acceptance.seedIdeationRoot")(function* (
  projectId: ProjectId,
  requestId: FactoryRequestId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
  (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
  VALUES (${requestId},${projectId},'Request root','codex','approval-required','default',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,
  ${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
});

const setupProjectRolesAndWorker = Effect.fn("Acceptance.setupProjectRolesAndWorker")(function* (
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
) {
  const roles = yield* ProjectRolePort;
  const workers = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;

  const ownerActor = SteeringAuthorId.make("owner-1");
  const operatorActor = SteeringAuthorId.make("operator-1");
  yield* roles.setRole({
    projectId,
    actorId: ownerActor,
    role: "owner",
  });
  yield* roles.setRole({
    projectId,
    actorId: operatorActor,
    role: "operator",
  });
  yield* roles.bindRequestProject(requestId, projectId);

  const workerId = WorkerId.make(`worker:${requestId}`);
  yield* workers.enroll({
    workerId,
    hostName: "127.0.0.1",
    os: "macos",
    labels: { platform: "web" },
    capabilities: ["web_browser"],
    interactiveSlotsTotal: 2,
    headlessSlotsTotal: 2,
  });

  const lease = yield* leases.acquire({
    workerId,
    projectId,
    requestId,
    runId,
    stepId,
    attemptId,
    slotId: SlotId.make(`slot:${attemptId}`),
    poolKind: "headless",
    emitterId: FactoryEmitterId.make(`emitter:${attemptId}`),
    emitterEpoch: FactoryEmitterEpoch.make(1),
    ttlMs: 300_000,
  });

  return {
    ownerActor,
    operatorActor,
    ownerSession: {
      subject: "owner-1",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    },
    operatorSession: {
      subject: "operator-1",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    },
    workerId,
    lease,
  };
});

// Delivery takes only a gate card the run's workflow opened, so fixtures open one for its PR gate.
const makeApprovalCard = (input: {
  readonly decisionId: string;
  readonly runId: string;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly owner: SteeringAuthorId;
  readonly title: string;
  readonly headSha: string;
  readonly buildId: string;
  readonly intentRevision: FactoryIntentRevision;
}): SteeringDecisionCard => ({
  decisionId: SteeringDecisionId.make(`gate:${input.runId}:approve_pr:${input.decisionId}`),
  requestId: input.requestId,
  projectId: TrimmedNonEmptyString.make(input.projectId),
  stepId: FactoryStepId.make("step:approve_pr"),
  requiredRole: "gate_approver",
  sourceThreadId: ThreadId.make(`thread:${input.requestId}`),
  title: TrimmedNonEmptyString.make(input.title),
  owner: input.owner,
  permittedActions: ["approve", "reject"],
  scopeStepIds: [input.stepId],
  binding: {
    intentRevision: input.intentRevision,
    headRevision: TrimmedNonEmptyString.make(input.headSha),
    build: TrimmedNonEmptyString.make(input.buildId),
  },
  supersedes: null,
});

const bindConcreteWebVerifier = Effect.fn("Acceptance.bindConcreteWebVerifier")(function* (
  projectId: ProjectId,
  buildCommand = "pnpm build",
) {
  const plugins = yield* PluginHostPort;
  yield* plugins.bindProject({
    pluginName: WEB_VERIFIER_PLUGIN_NAME,
    projectId,
    enabled: true,
    config: {
      schemaVersion: 1,
      presetId: "web-acceptance",
      platform: "web",
      buildCommand,
      previewCommand: "pnpm preview",
      targetUrl: "http://127.0.0.1:4173/",
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
    secretBindings: {},
  });
});

// No case runs the comparison worker. Record its outcome, because approval waits until it is known
// that a passed check was not already true before the build.
const recordComparison = (candidateId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_check_comparisons(candidate_id,criterion_id,verdict_id,preset,state)
      SELECT m.candidate_id,v.criterion_id,v.verdict_id,p.digest,'not_already_true'
      FROM factory_candidate_manifests m JOIN factory_candidate_verifier_presets p USING(candidate_id)
      JOIN factory_evidence_verdicts v ON v.run_id=m.run_id AND v.head_revision=m.head_sha
      WHERE m.candidate_id=${candidateId} AND p.platform='web' AND v.verdict='pass'`;
  });

// These cases write verdicts without running the candidate verification worker. Record its outcome,
// because delivery ships only a candidate whose verification job is verified.
const markCandidateVerified = (candidateId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_candidate_jobs SET status='verified' WHERE candidate_id=${candidateId}`;
    yield* recordComparison(candidateId);
  });

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "Factory Execution Plane T1–T6 + YOLO/YEET Acceptance Suite",
  (it) => {
    it.effect(
      "T1 (Golden Path): migrations under query_only + real worktree commit -> CandidateManifest -> VerifierRunnerFactory -> BoundedArtifactFinalizer -> DecisionRpc approval -> GitHubPrDeliveryService merged PR",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          try {
            // Verify migrations + PRAGMA query_only = ON read-only safety on a fresh SQLite ledger
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              assert.isTrue(yield* hasPendingMigrations());
              yield* runMigrations();
              assert.isFalse(yield* hasPendingMigrations());
              yield* sql`PRAGMA query_only = ON`;
              assert.isFalse(yield* hasPendingMigrations());
              yield* sql`PRAGMA query_only = OFF`;
            }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const { fullLayer, localGit } = buildAcceptanceLayer(sqlLayer, {
              repoPath: ws.repoPath,
              enableWebVerifier: true,
            });

            yield* Effect.gen(function* () {
              const projectId = ProjectId.make("proj:t1-golden");
              const requestId = FactoryRequestId.make("req:t1-golden");
              const runId = FactoryRunId.make("run:t1-golden");
              const stepId = FactoryStepId.make("step:t1-build");
              const attemptId = FactoryAttemptId.make("attempt:t1-1");
              const rev0 = FactoryIntentRevision.make(0);

              const { ownerActor, ownerSession, workerId, lease } =
                yield* setupProjectRolesAndWorker(projectId, requestId, runId, stepId, attemptId);
              yield* bindConcreteWebVerifier(projectId);

              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const worktree = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
              const verdicts = yield* VerdictPort;
              const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
              const finalizer = yield* BoundedArtifactFinalizer.BoundedArtifactFinalizer;
              const artifacts = yield* ArtifactStorePort;
              const decisions = yield* SteeringDecisions.SteeringDecisions;
              const decisionRpc = yield* DecisionRpc.DecisionRpc;
              const execGateway = yield* ExecutionRuntime.ExecutionRpcGateway;

              const correlation = yield* ledger.createCorrelation({
                projectId,
                requestId,
                intentRevision: 0,
                repo: "org/factory-app",
                baseBranch: "main",
              });

              const session = yield* worktree.prepareSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                correlationId: correlation.correlationId,
                baseRef: "main",
                branchName: "factory/t1-feature",
              });

              NodeFS.writeFileSync(
                NodePath.join(session.workspacePath, "feature-t1.ts"),
                "export const banner = 'Checkout banner rendered with verified status';\n",
              );
              runGitSync(session.workspacePath, ["add", "feature-t1.ts"]);
              runGitSync(session.workspacePath, ["commit", "-m", "feat: add checkout banner"]);
              const builtId = yield* buildWebDistAndComputeId(
                session.workspacePath,
                "Checkout banner rendered with verified status",
              );

              const manifest = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: session.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId,
                workerId,
                leaseId: lease.leaseId,
                leaseFence: lease.fenceToken,
                baseSha: session.baseSha,
                branchName: session.branchName,
                buildId: builtId,
              });
              assert.strictEqual(manifest.changedPaths.includes("feature-t1.ts"), true);

              // Freeze real acceptance criteria (NOT generic placeholder)
              const criterionId = CriterionId.make("crit:t1:checkout-banner");
              const expectation = TrimmedNonEmptyString.make(
                'Page displays "Checkout banner rendered with verified status"',
              );
              const criterion: CriterionSpec = {
                criterionId,
                requestId,
                intentRevision: rev0,
                platform: "web",
                title: TrimmedNonEmptyString.make("Checkout banner visible"),
                expectationText: expectation,
                textSha256: sha256Hex(expectation),
                scopeStepIds: [stepId],
                createdAtMs: 1_765_000_000_000,
              };
              yield* verdicts.freezeCriteria({
                requestId,
                intentRevision: rev0,
                criteria: [criterion],
              });

              // Run real FactoryVerificationPipeline picking up CandidateManifest from ExecutionLedgerStore
              const verifyInput = {
                projectId,
                requestId,
                runId,
                stepId,
                attemptId,
                intentRevision: rev0,
                viewers: [ownerActor],
              } as const;
              let staleLaunches = 0;
              const probe = (verificationFence: FactoryLeaseFence) =>
                pipeline.runVerificationForAttempt({
                  ...verifyInput,
                  verificationFence,
                  runners: [
                    {
                      manifest: WEB_VERIFIER_MANIFEST,
                      run: () => {
                        staleLaunches++;
                        return Effect.die("stale verification ran");
                      },
                    },
                  ],
                });
              const stale = yield* probe(FactoryLeaseFence.make(lease.fenceToken + 1));
              assert.strictEqual(staleLaunches, 0);
              assert.isTrue(stale.skipped);
              assert.deepStrictEqual(stale.launchedPlugins, []);
              assert.isNull(stale.evaluation);
              const sql = yield* SqlClient.SqlClient;
              yield* sql`CREATE TEMP TRIGGER cancel_at_template BEFORE INSERT ON factory_steering_template_uses
                BEGIN UPDATE factory_execution_correlations SET status='cancelled' WHERE correlation_id IN
                  (SELECT correlation_id FROM factory_candidate_manifests WHERE run_id=NEW.run_id); END`;
              const cancelled = yield* probe(lease.fenceToken);
              assert.strictEqual(
                Option.getOrThrow(yield* ledger.getCorrelationByRequest(requestId)).status,
                "cancelled",
              );
              assert.strictEqual(staleLaunches, 0);
              assert.isTrue(cancelled.skipped);
              assert.isNull(cancelled.evaluation);
              yield* sql`DROP TRIGGER cancel_at_template`;
              yield* ledger.updateCorrelation(correlation.correlationId, {
                status: correlation.status,
              });
              yield* sql`INSERT OR IGNORE INTO factory_requests(request_id,created_at) VALUES (${requestId},0)`;
              yield* sql`CREATE TEMP TRIGGER correct_at_template BEFORE INSERT ON factory_steering_template_uses
                BEGIN UPDATE factory_requests SET intent_revision=1 WHERE request_id IN
                  (SELECT request_id FROM factory_candidate_manifests WHERE run_id=NEW.run_id); END`;
              const corrected = yield* probe(lease.fenceToken);
              assert.strictEqual(staleLaunches, 0);
              assert.isTrue(corrected.skipped);
              assert.isNull(corrected.evaluation);
              yield* sql`DROP TRIGGER correct_at_template`;
              yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id=${requestId}`;
              yield* sql`CREATE TEMP TRIGGER revoke_at_template BEFORE INSERT ON factory_steering_template_uses
                BEGIN UPDATE factory_fleet_leases SET active=0 WHERE run_id=NEW.run_id; END`;
              const revoked = yield* probe(lease.fenceToken);
              assert.strictEqual(staleLaunches, 0);
              assert.isTrue(revoked.skipped);
              assert.isNull(revoked.evaluation);
              yield* sql`DROP TRIGGER revoke_at_template`;
              yield* sql`UPDATE factory_fleet_leases SET active=1 WHERE lease_id=${lease.leaseId}`;
              const lostDuringRun = yield* pipeline.runVerificationForAttempt({
                ...verifyInput,
                runners: [
                  {
                    manifest: WEB_VERIFIER_MANIFEST,
                    run: () =>
                      sql`UPDATE factory_fleet_leases SET active=0 WHERE lease_id=${lease.leaseId}`.pipe(
                        Effect.orDie,
                        Effect.andThen(Effect.die("worker lost")),
                      ),
                  },
                ],
              });
              const rows =
                yield* sql`SELECT verdict_id FROM factory_evidence_verdicts WHERE run_id=${runId}`;
              assert.isEmpty(rows);
              assert.isTrue(lostDuringRun.skipped);
              assert.isNull(lostDuringRun.evaluation);
              yield* sql`UPDATE factory_fleet_leases SET active=1 WHERE lease_id=${lease.leaseId}`;
              const verifyRes = yield* pipeline.runVerificationForAttempt(verifyInput);
              assert.isFalse(verifyRes.skipped);
              assert.deepStrictEqual(verifyRes.launchedPlugins, [WEB_VERIFIER_PLUGIN_NAME]);
              assert.strictEqual(verifyRes.candidateBuildDigest, manifest.buildDigest);
              assert.isNotNull(verifyRes.evaluation);
              assert.isTrue(verifyRes.evaluation!.acceptance.accepted);
              assert.strictEqual(verifyRes.evaluation!.accounting.executed, 1);

              // Verify real proof artifact persisted in ArtifactStore
              const storedArtifacts = yield* artifacts.listByRequest(requestId, ownerActor, {
                runId,
              });
              assert.isAbove(storedArtifacts.length, 0);

              // Also ingest scratch proof file via BoundedArtifactFinalizer
              const scratchProof = NodePath.join(ws.scratchDir, "t1-proof.png");
              NodeFS.writeFileSync(
                scratchProof,
                Buffer.concat([PNG_HEADER, Buffer.from("t1-scratch-proof")]),
              );
              const finalized = yield* finalizer.finalizeScratchArtifacts({
                scratchDir: ws.scratchDir,
                requestId,
                runId,
                stepId,
                attemptId,
                buildId: manifest.buildId,
                headRevision: manifest.headSha,
                criterionId,
                toolCallId: "tool:t1-finalizer",
                intentRevision: rev0,
                viewers: [ownerActor],
                projectId,
                workerId,
                leaseFence: lease.fenceToken,
                requiredRelativePaths: ["t1-proof.png"],
                stabilityWaitMs: 0,
              });
              assert.strictEqual(finalized.ingested.length, 1);

              // Open and approve release decision via DecisionRpc
              const gateCard = makeApprovalCard({
                runId: manifest.runId,
                decisionId: "dec:t1-approve",
                projectId,
                requestId,
                stepId,
                owner: ownerActor,
                title: "Approve T1 verified checkout banner PR",
                headSha: manifest.headSha,
                buildId: manifest.buildId,
                intentRevision: rev0,
              });
              yield* decisions.open(gateCard);
              yield* markCandidateVerified(manifest.candidateId);
              yield* decisionRpc.decide(
                {
                  commandId: CommandId.make("cmd:t1-approve"),
                  decisionId: gateCard.decisionId,
                  action: "approve",
                  seenBinding: gateCard.binding,
                  rationale: TrimmedNonEmptyString.make(
                    "Verified screenshot and passing criteria.",
                  ),
                  alternativesConsidered: [TrimmedNonEmptyString.make("Hold")],
                },
                ownerSession,
              );

              const deliveryRequest = {
                correlationId: correlation.correlationId,
                repo: "org/factory-app",
                baseBranch: "main",
                title: "feat: add verified checkout banner",
                summary: "Added verified checkout banner to dashboard.",
                decisionId: gateCard.decisionId,
                expectedHeadSha: manifest.headSha,
                expectedBuildId: manifest.buildId,
                expectedIntentRevision: rev0,
              };
              const deliver = () => execGateway.deliverMergedPr(deliveryRequest, ownerSession);
              const guard = yield* ReadOnlyRecoveryGuardPort;
              yield* guard.enterReadOnlyRecovery({
                backupId: BackupId.make("restore-before-delivery"),
                pendingRequestIds: [requestId],
              });
              assert.isTrue(yield* Effect.isFailure(deliver()));
              assert.strictEqual(localGit.getCreateCalls(), 0);
              yield* guard.reconcileRequestManual({
                requestId,
                actorId: ownerActor,
                note: "Confirmed no PR was created",
              });
              const first = yield* execGateway.openPr(deliveryRequest, ownerSession);
              assert.strictEqual(first.correlation.status, "pr_opened");
              assert.strictEqual(first.correlation.prHeadSha, manifest.headSha);
              const again = yield* execGateway.openPr(deliveryRequest, ownerSession);
              assert.strictEqual(again.correlation.prNumber, first.correlation.prNumber);
              assert.strictEqual(localGit.getCreateCalls(), 1);
              assert.strictEqual(localGit.getMergeCalls(), 0);
              const delivered = yield* deliver();
              assert.strictEqual(delivered.delivery.headSha, manifest.headSha);
              assert.isTrue(delivered.delivery.adoptedExistingPr);
              assert.strictEqual(localGit.getMergeCalls(), 1);
              assert.isFalse(delivered.delivery.alreadyMerged);
              assert.isAbove(delivered.delivery.mergeCommitSha.length, 6);
              assert.strictEqual(localGit.getPrs().length, 1);
              assert.strictEqual(localGit.getPrs()[0]!.state, "merged");

              // Read back correlation & manifest via ExecutionRpcGateway
              const readCorr = yield* execGateway.getCorrelation(
                { correlationId: correlation.correlationId },
                ownerSession,
              );
              assert.strictEqual(readCorr.correlation.status, "merged");
              assert.strictEqual(readCorr.correlation.prHeadSha, manifest.headSha);
              const landed = Option.getOrThrow(yield* ledger.getCorrelationByRequest(requestId));
              assert.strictEqual(
                landed.landedBaseSha,
                runGitSync(ws.repoPath, ["rev-parse", "main^1"]),
              );
              assert.strictEqual(
                landed.landedTreeSha,
                runGitSync(ws.repoPath, ["rev-parse", "main^{tree}"]),
              );
              assert.strictEqual(
                readCorr.correlation.mergeCommitSha,
                delivered.delivery.mergeCommitSha,
              );

              const readManifest = yield* execGateway.getCandidateManifest(
                { correlationId: correlation.correlationId },
                ownerSession,
              );
              assert.strictEqual(readManifest.manifest.candidateId, manifest.candidateId);
            }).pipe(Effect.provide(fullLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );

    it.effect(
      "T2 (Honest Failure): removing web verifier runner produces executed:false + driver_unavailable and strictly REFUSES PR delivery even with prior green evidence",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          try {
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const { fullLayer } = buildAcceptanceLayer(sqlLayer, {
              repoPath: ws.repoPath,
              enableWebVerifier: false,
            });

            yield* Effect.gen(function* () {
              yield* runMigrations();
              const projectId = ProjectId.make("proj:t2-honest");
              const requestId = FactoryRequestId.make("req:t2-honest");
              const runId = FactoryRunId.make("run:t2-honest");
              const stepId = FactoryStepId.make("step:t2-build");
              const attempt1 = FactoryAttemptId.make("attempt:t2-1");
              const attempt2 = FactoryAttemptId.make("attempt:t2-2");
              const rev0 = FactoryIntentRevision.make(0);

              const { ownerActor, ownerSession, workerId, lease } =
                yield* setupProjectRolesAndWorker(projectId, requestId, runId, stepId, attempt1);
              yield* bindConcreteWebVerifier(projectId);

              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const worktree = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
              const verdicts = yield* VerdictPort;
              const artifacts = yield* ArtifactStorePort;
              const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
              const decisions = yield* SteeringDecisions.SteeringDecisions;
              const decisionRpc = yield* DecisionRpc.DecisionRpc;
              const prDelivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;

              const correlation = yield* ledger.createCorrelation({
                projectId,
                requestId,
                intentRevision: 0,
              });

              const session = yield* worktree.prepareSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                correlationId: correlation.correlationId,
                baseRef: "main",
                branchName: "factory/t2-feature",
              });

              // Attempt 1 commit + prior green evidence
              NodeFS.writeFileSync(
                NodePath.join(session.workspacePath, "t2.ts"),
                "export const v = 1;\n",
              );
              runGitSync(session.workspacePath, ["add", "t2.ts"]);
              runGitSync(session.workspacePath, ["commit", "-m", "feat: attempt 1"]);
              const manifest1 = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: session.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt1,
                workerId,
                leaseId: lease.leaseId,
                leaseFence: lease.fenceToken,
                baseSha: session.baseSha,
                branchName: session.branchName,
              });

              const criterionId = CriterionId.make("crit:t2:web-check");
              const expectation = TrimmedNonEmptyString.make("Pricing table shows monthly toggle");
              yield* verdicts.freezeCriteria({
                requestId,
                intentRevision: rev0,
                criteria: [
                  {
                    criterionId,
                    requestId,
                    intentRevision: rev0,
                    platform: "web",
                    title: TrimmedNonEmptyString.make("Pricing table toggle"),
                    expectationText: expectation,
                    textSha256: sha256Hex(expectation),
                    scopeStepIds: [stepId],
                    createdAtMs: 1_765_000_000_000,
                  },
                ],
              });

              // Record green evidence for attempt 1
              const art1 = yield* artifacts.record({
                requestId,
                runId,
                stepId,
                projectId,
                workerId,
                leaseFence: lease.fenceToken,
                kind: "screenshot",
                mimeType: TrimmedNonEmptyString.make("image/png"),
                binding: {
                  intentRevision: rev0,
                  headRevision: TrimmedNonEmptyString.make(manifest1.headSha),
                  buildId: TrimmedNonEmptyString.make(manifest1.buildId),
                  attemptId: attempt1,
                  toolCallId: TrimmedNonEmptyString.make("tool:t2-green"),
                  criterionId,
                  contentSha256: sha256Hex(PNG_HEADER),
                  viewers: [ownerActor],
                },
                bytes: PNG_HEADER,
              });
              yield* verdicts.submit({
                criterionId,
                requestId,
                runId,
                attemptId: attempt1,
                intentRevision: rev0,
                headRevision: TrimmedNonEmptyString.make(manifest1.headSha),
                buildId: TrimmedNonEmptyString.make(manifest1.buildId),
                pluginName: TrimmedNonEmptyString.make(WEB_VERIFIER_PLUGIN_NAME),
                pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
                verdict: "pass",
                executed: true,
                expectedSummary: expectation,
                observedSummary: TrimmedNonEmptyString.make("Attempt 1 passed"),
                artifactIds: [art1.artifactId],
              });

              // Advance to attempt 2 commit (new headSha + buildId) with fresh lease and run pipeline WITHOUT web runner
              const leases = yield* LeasePort;
              yield* leases.release({
                leaseId: lease.leaseId,
                workerId,
                fenceToken: lease.fenceToken,
              });
              const lease2 = yield* leases.acquire({
                workerId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt2,
                slotId: SlotId.make(`slot:${attempt2}`),
                poolKind: "headless",
                emitterId: FactoryEmitterId.make(`emitter:${attempt2}`),
                emitterEpoch: FactoryEmitterEpoch.make(1),
                ttlMs: 300_000,
              });
              NodeFS.writeFileSync(
                NodePath.join(session.workspacePath, "t2.ts"),
                "export const v = 2;\n",
              );
              runGitSync(session.workspacePath, ["add", "t2.ts"]);
              runGitSync(session.workspacePath, ["commit", "-m", "feat: attempt 2"]);
              const builtId2 = yield* buildWebDistAndComputeId(session.workspacePath, "t2 v2");
              const manifest2 = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: session.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt2,
                workerId,
                leaseId: lease2.leaseId,
                leaseFence: lease2.fenceToken,
                baseSha: session.baseSha,
                branchName: session.branchName,
                buildId: builtId2,
              });

              const verify2 = yield* pipeline.runVerificationForAttempt({
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt2,
                intentRevision: rev0,
                viewers: [ownerActor],
              });
              assert.isFalse(verify2.skipped);
              assert.isNotNull(verify2.evaluation);
              assert.isFalse(verify2.evaluation!.acceptance.accepted);
              const blockedVerdict = verify2.evaluation!.verdicts.find(
                (v) => v.attemptId === attempt2,
              );
              assert.isDefined(blockedVerdict);
              assert.strictEqual(blockedVerdict!.executed, false);
              assert.strictEqual(blockedVerdict!.verdict, "blocked");
              assert.strictEqual(blockedVerdict!.blockedCause, "driver_unavailable");

              const gateCard = makeApprovalCard({
                runId: manifest2.runId,
                decisionId: "dec:t2-release",
                projectId,
                requestId,
                stepId,
                owner: ownerActor,
                title: "Attempt T2 release",
                headSha: manifest2.headSha,
                buildId: manifest2.buildId,
                intentRevision: rev0,
              });
              yield* decisions.open(gateCard);
              // Approving a card bound to an unverified build is refused at the decision itself.
              const approval = yield* Effect.flip(
                decisionRpc.decide(
                  {
                    commandId: CommandId.make("cmd:t2-approve"),
                    decisionId: gateCard.decisionId,
                    action: "approve",
                    seenBinding: gateCard.binding,
                    rationale: TrimmedNonEmptyString.make("Testing honest failure refusal"),
                    alternativesConsidered: [TrimmedNonEmptyString.make("Block")],
                  },
                  ownerSession,
                ),
              );
              assert.strictEqual(approval.reason, "stale_binding");
              assert.strictEqual(
                approval.message,
                "This build has not been verified, so it cannot be approved. Verify it first.",
              );

              // PR delivery MUST be refused despite prior green attempt 1 evidence!
              const err = yield* Effect.flip(
                prDelivery.deliverMergedPr({
                  correlationId: correlation.correlationId,
                  repo: "org/factory-app",
                  baseBranch: "main",
                  title: "feat: t2 blocked",
                  summary: "Should be refused.",
                  decisionId: gateCard.decisionId,
                  viewerActorId: ownerActor,
                  expectedHeadSha: manifest2.headSha,
                  expectedBuildId: manifest2.buildId,
                  expectedIntentRevision: rev0,
                }),
              );
              assert.strictEqual(err.reason, "eligibility_failed");
            }).pipe(Effect.provide(fullLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );

    it.effect(
      "T3 (Steering Changes Work): material steer advances intentRevision, invalidates old evidence, blocks old revision, and ships revised verified commit",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          try {
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const { fullLayer } = buildAcceptanceLayer(sqlLayer, {
              repoPath: ws.repoPath,
              enableWebVerifier: true,
              webHtmlBody: "Updated green checkout CTA rendered cleanly",
            });

            yield* Effect.gen(function* () {
              yield* runMigrations();
              const projectId = ProjectId.make("proj:t3-steer");
              const requestId = FactoryRequestId.make("req:t3-steer");
              const runId = FactoryRunId.make("run:t3-steer");
              const stepId = FactoryStepId.make("step:t3-build");
              const attempt1 = FactoryAttemptId.make("attempt:t3-1");
              const attempt2 = FactoryAttemptId.make("attempt:t3-2");
              const rev0 = FactoryIntentRevision.make(0);
              const rev1 = FactoryIntentRevision.make(1);

              const { ownerActor, ownerSession, workerId, lease } =
                yield* setupProjectRolesAndWorker(projectId, requestId, runId, stepId, attempt1);
              yield* bindConcreteWebVerifier(projectId);

              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const worktree = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
              const verdicts = yield* VerdictPort;
              const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
              const invalidator = yield* EvidenceInvalidation.EvidenceInvalidation;
              const decisions = yield* SteeringDecisions.SteeringDecisions;
              const decisionRpc = yield* DecisionRpc.DecisionRpc;
              const prDelivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;

              const correlation = yield* ledger.createCorrelation({
                projectId,
                requestId,
                intentRevision: 0,
              });
              const session = yield* worktree.prepareSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                correlationId: correlation.correlationId,
                baseRef: "main",
                branchName: "factory/t3-steer",
              });

              // Rev 0 commit + verification
              NodeFS.writeFileSync(
                NodePath.join(session.workspacePath, "cta.ts"),
                "export const color = 'blue';\n",
              );
              runGitSync(session.workspacePath, ["add", "cta.ts"]);
              runGitSync(session.workspacePath, ["commit", "-m", "feat: blue CTA"]);
              const builtId0 = yield* buildWebDistAndComputeId(session.workspacePath, "Blue CTA");
              const manifest0 = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: session.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt1,
                workerId,
                leaseId: lease.leaseId,
                leaseFence: lease.fenceToken,
                baseSha: session.baseSha,
                branchName: session.branchName,
                buildId: builtId0,
              });

              const crit0 = CriterionId.make("crit:t3:cta-rev0");
              const exp0 = TrimmedNonEmptyString.make(
                'Page displays "Updated green checkout CTA rendered cleanly"',
              );
              yield* verdicts.freezeCriteria({
                requestId,
                intentRevision: rev0,
                criteria: [
                  {
                    criterionId: crit0,
                    requestId,
                    intentRevision: rev0,
                    platform: "web",
                    title: TrimmedNonEmptyString.make("Blue CTA"),
                    expectationText: exp0,
                    textSha256: sha256Hex(exp0),
                    scopeStepIds: [stepId],
                    createdAtMs: 1_765_000_000_000,
                  },
                ],
              });
              const v0 = yield* pipeline.runVerificationForAttempt({
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt1,
                intentRevision: rev0,
                viewers: [ownerActor],
              });
              assert.isTrue(v0.evaluation?.acceptance.accepted);

              const gate0 = makeApprovalCard({
                runId: manifest0.runId,
                decisionId: "dec:t3-rev0",
                projectId,
                requestId,
                stepId,
                owner: ownerActor,
                title: "Approve rev0",
                headSha: manifest0.headSha,
                buildId: manifest0.buildId,
                intentRevision: rev0,
              });
              yield* decisions.open(gate0);
              yield* markCandidateVerified(manifest0.candidateId);
              yield* decisionRpc.decide(
                {
                  commandId: CommandId.make("cmd:t3-approve-0"),
                  decisionId: gate0.decisionId,
                  action: "approve",
                  seenBinding: gate0.binding,
                  rationale: TrimmedNonEmptyString.make("Rev 0 approved before steer"),
                  alternativesConsidered: [TrimmedNonEmptyString.make("Wait")],
                },
                ownerSession,
              );

              // Material steer advances intentRevision 0 -> 1 in FactoryCoordinator and invalidates rev0 evidence
              const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
              const advancedRev = yield* coordinator.advanceIntentRevision({
                requestId,
                expected: rev0,
                commandId: CommandId.make("cmd:t3-steer-green"),
              });
              assert.strictEqual(advancedRev, rev1);
              yield* invalidator.invalidateOnMaterialSteer({
                requestId,
                commandId: CommandId.make("cmd:t3-steer-green"),
                affectedStepIds: [stepId],
              });
              yield* ledger.updateCorrelation(correlation.correlationId, { intentRevision: 1 });

              // Old rev0 CANNOT ship after material steer!
              const staleErr = yield* Effect.flip(
                prDelivery.deliverMergedPr({
                  correlationId: correlation.correlationId,
                  repo: "org/factory-app",
                  baseBranch: "main",
                  title: "feat: stale blue CTA",
                  summary: "Must be rejected",
                  decisionId: gate0.decisionId,
                  viewerActorId: ownerActor,
                  expectedHeadSha: manifest0.headSha,
                  expectedBuildId: manifest0.buildId,
                  expectedIntentRevision: rev0,
                }),
              );
              assert.strictEqual(staleErr.reason, "eligibility_failed");

              // Revised commit at rev1 passes fresh verification & ships cleanly
              const leases = yield* LeasePort;
              yield* leases.release({
                leaseId: lease.leaseId,
                workerId,
                fenceToken: lease.fenceToken,
              });
              const lease2 = yield* leases.acquire({
                workerId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt2,
                slotId: SlotId.make(`slot:${attempt2}`),
                poolKind: "headless",
                emitterId: FactoryEmitterId.make(`emitter:${attempt2}`),
                emitterEpoch: FactoryEmitterEpoch.make(1),
                ttlMs: 300_000,
              });
              NodeFS.writeFileSync(
                NodePath.join(session.workspacePath, "cta.ts"),
                "export const color = 'green';\n",
              );
              runGitSync(session.workspacePath, ["add", "cta.ts"]);
              runGitSync(session.workspacePath, [
                "commit",
                "-m",
                "feat: switch CTA to green per steer",
              ]);
              const builtId1 = yield* buildWebDistAndComputeId(
                session.workspacePath,
                "Updated green checkout CTA rendered cleanly",
              );
              const manifest1 = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: session.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt2,
                workerId,
                leaseId: lease2.leaseId,
                leaseFence: lease2.fenceToken,
                baseSha: session.baseSha,
                branchName: session.branchName,
                buildId: builtId1,
              });

              const crit1 = CriterionId.make("crit:t3:cta-rev1");
              const exp1 = TrimmedNonEmptyString.make(
                'Page displays "Updated green checkout CTA rendered cleanly"',
              );
              yield* verdicts.freezeCriteria({
                requestId,
                intentRevision: rev1,
                criteria: [
                  {
                    criterionId: crit1,
                    requestId,
                    intentRevision: rev1,
                    platform: "web",
                    title: TrimmedNonEmptyString.make("Green CTA"),
                    expectationText: exp1,
                    textSha256: sha256Hex(exp1),
                    scopeStepIds: [stepId],
                    createdAtMs: 1_765_000_001_000,
                  },
                ],
              });
              const v1 = yield* pipeline.runVerificationForAttempt({
                projectId,
                requestId,
                runId,
                stepId,
                attemptId: attempt2,
                intentRevision: rev1,
                viewers: [ownerActor],
              });
              assert.isTrue(v1.evaluation?.acceptance.accepted);

              const gate1 = makeApprovalCard({
                runId: manifest1.runId,
                decisionId: "dec:t3-rev1",
                projectId,
                requestId,
                stepId,
                owner: ownerActor,
                title: "Approve rev1 green CTA",
                headSha: manifest1.headSha,
                buildId: manifest1.buildId,
                intentRevision: rev1,
              });
              yield* decisions.open(gate1);
              yield* markCandidateVerified(manifest1.candidateId);
              yield* decisionRpc.decide(
                {
                  commandId: CommandId.make("cmd:t3-approve-1"),
                  decisionId: gate1.decisionId,
                  action: "approve",
                  seenBinding: gate1.binding,
                  rationale: TrimmedNonEmptyString.make("Verified revised green CTA."),
                  alternativesConsidered: [TrimmedNonEmptyString.make("Hold")],
                },
                ownerSession,
              );

              const delivered = yield* prDelivery.deliverMergedPr({
                correlationId: correlation.correlationId,
                repo: "org/factory-app",
                baseBranch: "main",
                title: "feat: green checkout CTA",
                summary: "Implemented steered green CTA.",
                decisionId: gate1.decisionId,
                viewerActorId: ownerActor,
                expectedHeadSha: manifest1.headSha,
                expectedBuildId: manifest1.buildId,
                expectedIntentRevision: rev1,
              });
              assert.strictEqual(delivered.headSha, manifest1.headSha);
              assert.isTrue(delivered.body.includes("Intent Revision: `1`"));
            }).pipe(Effect.provide(fullLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );

    it.effect(
      "T4 (Restart Exactly Once at Approval & PR): duplicate approval wakeup resumes D run exactly once across restart, and crash after PR create adopts existing remote PR with zero duplicates",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          const dbPath = NodePath.join(ws.root, "t4-restart.sqlite");
          // Both simulated boots must use the same durable evidence blobs as well as SQLite.
          const serverBaseDir = NodePath.join(ws.root, "t4-server");
          try {
            let resumeCalls = 0;
            const firstResumeDone = yield* Deferred.make<void>();
            const makeCountingInterpreter = (
              interpretedRunId: FactoryRunId,
              projectId: ProjectId,
            ): WorkflowInterpreterPort["Service"] =>
              WorkflowInterpreterPort.of({
                startInterpretedRun: Effect.fn("T4Interpreter.startInterpretedRun")(() =>
                  Effect.succeed<InterpretedRunRecord>({
                    runId: interpretedRunId,
                    pin: {
                      runId: interpretedRunId,
                      projectId,
                      workflowId: "wf:t4" as never,
                      version: 1,
                      canonicalSha256: sha256Hex("wf:t4:v1"),
                      pinnedTemplates: {},
                      nodeIds: ["approve_release" as never],
                      pinnedAtMs: 1_765_000_000_000,
                    },
                    status: "waiting_approval",
                    currentNodeId: "approve_release" as never,
                    completedNodeIds: [],
                    idempotencyKey: "t4-key",
                    startedAtMs: 1_765_000_000_000,
                    updatedAtMs: 1_765_000_000_000,
                    failureReason: null,
                  }),
                ),
                resumeRun: Effect.fn("T4Interpreter.resumeRun")(function* () {
                  resumeCalls += 1;
                  yield* Deferred.succeed(firstResumeDone, undefined).pipe(Effect.ignore);
                  return {
                    runId: interpretedRunId,
                    pin: {
                      runId: interpretedRunId,
                      projectId,
                      workflowId: "wf:t4" as never,
                      version: 1,
                      canonicalSha256: sha256Hex("wf:t4:v1"),
                      pinnedTemplates: {},
                      nodeIds: ["approve_release" as never],
                      pinnedAtMs: 1_765_000_000_000,
                    },
                    status: "completed",
                    currentNodeId: null,
                    completedNodeIds: ["approve_release" as never],
                    idempotencyKey: "t4-key",
                    startedAtMs: 1_765_000_000_000,
                    updatedAtMs: 1_765_000_010_000,
                    failureReason: null,
                  } satisfies InterpretedRunRecord;
                }),
                getRunNodePin: Effect.fn("T4Interpreter.getRunNodePin")(() => Effect.succeedNone),
              });

            const projectId = ProjectId.make("proj:t4-restart");
            const requestId = FactoryRequestId.make("req:t4-restart");
            const outerRunId = FactoryRunId.make("run:t4-outer");
            const interpretedRunId = FactoryRunId.make("run:t4-interpreted");
            const stepId = FactoryStepId.make("step:t4-build");
            const attemptId = FactoryAttemptId.make("attempt:t4-1");
            const rev0 = FactoryIntentRevision.make(0);

            // Process 1: create worktree candidate, verify, approve via DecisionRpc (durably enqueues wakeup),
            // and crash right after remote PR creation before local confirmation!
            const sqlLayer1 = NodeSqliteClient.layer({ filename: dbPath });
            const boot1 = buildAcceptanceLayer(sqlLayer1, {
              serverBaseDir,
              repoPath: ws.repoPath,
              enableWebVerifier: true,
              failFirstMerge: true,
              customInterpreter: makeCountingInterpreter(interpretedRunId, projectId),
            });

            const savedState = yield* Effect.gen(function* () {
              yield* runMigrations();
              const { ownerActor, ownerSession, workerId, lease } =
                yield* setupProjectRolesAndWorker(
                  projectId,
                  requestId,
                  interpretedRunId,
                  stepId,
                  attemptId,
                );
              yield* bindConcreteWebVerifier(projectId);

              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const worktree = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
              const verdicts = yield* VerdictPort;
              const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
              const decisions = yield* SteeringDecisions.SteeringDecisions;
              const decisionRpc = yield* DecisionRpc.DecisionRpc;
              const prDelivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
              const starter = yield* WorkflowStarterPort;

              yield* starter.startWorkflow({
                runId: outerRunId,
                workflowName: "wf:t4",
                idempotencyKey: "t4-start",
                input: { requestId },
                projectId,
              });

              const correlation = yield* ledger.createCorrelation({
                projectId,
                requestId,
                outerRunId,
                interpretedRunId,
                workflowId: "wf:t4",
                workflowVersion: 1,
                intentRevision: 0,
                status: "waiting_approval",
              });

              const session = yield* worktree.prepareSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                correlationId: correlation.correlationId,
                baseRef: "main",
                branchName: "factory/t4-idempotent",
              });
              NodeFS.writeFileSync(
                NodePath.join(session.workspacePath, "t4.ts"),
                "export const idempotent = true;\n",
              );
              runGitSync(session.workspacePath, ["add", "t4.ts"]);
              runGitSync(session.workspacePath, ["commit", "-m", "feat: t4 idempotent delivery"]);
              const builtIdT4 = yield* buildWebDistAndComputeId(
                session.workspacePath,
                "T4 idempotent delivery",
              );
              const manifest = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: session.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId: interpretedRunId,
                stepId,
                attemptId,
                workerId,
                leaseId: lease.leaseId,
                leaseFence: lease.fenceToken,
                baseSha: session.baseSha,
                branchName: session.branchName,
                buildId: builtIdT4,
              });

              const criterionId = CriterionId.make("crit:t4:check");
              const expectation = TrimmedNonEmptyString.make(
                'Dashboard renders "Checkout banner rendered with verified status"',
              );
              yield* verdicts.freezeCriteria({
                requestId,
                intentRevision: rev0,
                criteria: [
                  {
                    criterionId,
                    requestId,
                    intentRevision: rev0,
                    platform: "web",
                    title: TrimmedNonEmptyString.make("T4 check"),
                    expectationText: expectation,
                    textSha256: sha256Hex(expectation),
                    scopeStepIds: [stepId],
                    createdAtMs: 1_765_000_000_000,
                  },
                ],
              });
              const v = yield* pipeline.runVerificationForAttempt({
                projectId,
                requestId,
                runId: interpretedRunId,
                stepId,
                attemptId,
                intentRevision: rev0,
                viewers: [ownerActor],
              });
              assert.isTrue(v.evaluation?.acceptance.accepted);

              // Approve via DecisionRpc -> durably enqueues approval wakeup in SQLite!
              const gate = makeApprovalCard({
                runId: manifest.runId,
                decisionId: "dec:t4-approve",
                projectId,
                requestId,
                stepId,
                owner: ownerActor,
                title: "Approve T4",
                headSha: manifest.headSha,
                buildId: manifest.buildId,
                intentRevision: rev0,
              });
              // A gate card is only decided while its run waits on it.
              yield* (yield* SqlClient.SqlClient)`INSERT INTO factory_interpreter_runs
                (run_id, project_id, workflow_id, version, canonical_sha256, template_pins_json,
                 node_ids_json, definition_snapshot_json, input_json, idempotency_key, status,
                 current_node_id, completed_node_ids_json, execution_context_json,
                 pending_decision_id, pinned_at_ms, started_at_ms, updated_at_ms)
                VALUES (${interpretedRunId}, ${projectId}, 'wf:t4', 1, ${"a".repeat(64)}, '{}',
                 '[]', '{}', '{}', 't4-interpreted', 'waiting_approval', 'approve_pr', '[]', '{}',
                 ${gate.decisionId}, 0, 0, 0)
                ON CONFLICT(run_id) DO UPDATE SET status='waiting_approval',
                  current_node_id='approve_pr', pending_decision_id=excluded.pending_decision_id`;
              yield* decisions.open(gate);
              yield* markCandidateVerified(manifest.candidateId);
              yield* decisionRpc.decide(
                {
                  commandId: CommandId.make("cmd:t4-approve"),
                  decisionId: gate.decisionId,
                  action: "approve",
                  seenBinding: gate.binding,
                  rationale: TrimmedNonEmptyString.make("T4 approved before crash"),
                  alternativesConsidered: [TrimmedNonEmptyString.make("Hold")],
                },
                ownerSession,
              );
              // C-3 & N-2: DecisionRpc forks an immediate non-blocking daemon drain so decide()
              // returns promptly and the paused run still resumes live without waiting for restart!
              yield* Deferred.await(firstResumeDone);
              assert.strictEqual(resumeCalls, 1);

              // Also enqueue a second durable wakeup directly (simulating a crash between enqueue and drain)
              // to verify restart recovery resumes it exactly once across process restart!
              yield* ledger.enqueueApprovalWakeup({
                decisionId: "dec:t4-restart-crash-window",
                correlationId: correlation.correlationId,
                interpretedRunId,
                gateId: "gate:t4-restart-crash-window",
                intentRevision: 0,
              });

              // Crash after remote PR #77 is created, before merge confirmation!
              const crashErr = yield* Effect.flip(
                prDelivery.deliverMergedPr({
                  correlationId: correlation.correlationId,
                  repo: "org/factory-app",
                  baseBranch: "main",
                  title: "feat: t4 idempotent PR",
                  summary: "T4 summary",
                  decisionId: gate.decisionId,
                  viewerActorId: ownerActor,
                  expectedHeadSha: manifest.headSha,
                  expectedBuildId: manifest.buildId,
                  expectedIntentRevision: rev0,
                }),
              );
              assert.strictEqual(crashErr.reason, "transport_error");
              assert.strictEqual(boot1.localGit.getCreateCalls(), 1);
              assert.strictEqual(boot1.localGit.getPrs().length, 1);

              return {
                correlationId: correlation.correlationId,
                decisionId: gate.decisionId,
                manifest,
                ownerActor,
              };
            }).pipe(Effect.provide(boot1.fullLayer));

            // Process 2 (simulated restart on SAME SQLite file + SAME remote PR store!)
            const sqlLayer2 = NodeSqliteClient.layer({ filename: dbPath });
            const layerC1Guards2 = C1Runtime.layerGuardPorts;
            const layerE2 = ERuntime.layer.pipe(Layer.provide(layerC1Guards2));
            const layerCoordinator2 = FactoryCoordinator.layer.pipe(
              Layer.provide(Layer.mergeAll(layerC1Guards2, layerE2)),
            );
            const layerC12 = C1Runtime.layer.pipe(
              Layer.provide(layerEnvironmentAuthTest),
              Layer.provide(Layer.mergeAll(layerCoordinator2, layerC1Guards2, layerE2)),
            );
            const layerLedger2 = ExecutionLedgerStore.layerWith({ checkBuilds: false });
            const layerB22 = B2Runtime.layer.pipe(
              Layer.provide(
                Layer.mergeAll(layerCoordinator2, layerC1Guards2, layerE2, layerLedger2),
              ),
            );
            const layerD2 = Layer.merge(
              DRuntime.layerWith({ workspaceDir: ws.repoPath }).pipe(
                Layer.provide(Layer.mergeAll(layerCoordinator2, layerC1Guards2, layerC12, layerE2)),
              ),
              Layer.succeed(
                WorkflowInterpreterPort,
                makeCountingInterpreter(interpretedRunId, projectId),
              ),
            );
            const layerExec2 = ExecutionRuntime.layerWith({
              githubPrTransport: boot1.localGit.transport,
              startupResume: false,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  layerLedger2,
                  layerB22,
                  layerC12,
                  layerD2,
                  layerE2,
                  layerCoordinator2,
                ),
              ),
            );
            const restartedBase = Layer.mergeAll(
              sqlLayer2,
              ServerConfig.layerTest(ws.repoPath, serverBaseDir),
            ).pipe(Layer.provideMerge(NodeServices.layer));
            const restartedLayer = Layer.mergeAll(layerExec2, layerLedger2).pipe(
              Layer.provideMerge(restartedBase),
            );

            yield* Effect.gen(function* () {
              const resumeService =
                yield* DurableApprovalResumeService.DurableApprovalResumeService;
              const prDelivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;

              // Invoke processPendingWakeups TWICE (duplicate wakeup!) -> resumes the crash-window wakeup EXACTLY ONCE!
              const pass1 = yield* resumeService.processPendingWakeups({
                projectId,
                claimerId: "restart-1",
              });
              const pass2 = yield* resumeService.processPendingWakeups({
                projectId,
                claimerId: "restart-2",
              });
              assert.strictEqual(pass1.length, 1);
              assert.strictEqual(pass1[0]!.decisionId, "dec:t4-restart-crash-window");
              assert.strictEqual(pass1[0]!.status, "completed");
              assert.strictEqual(pass1[0]!.interpretedStatus, "completed");
              assert.strictEqual(pass2.length, 0);
              // 1 live drain from DecisionRpc.decide (C-3) + 1 crash-window recovery on restart = 2 total!
              assert.strictEqual(resumeCalls, 2);

              // Retry PR delivery after restart -> adopts existing PR #77 with ZERO duplicate PRs!
              const adopted = yield* prDelivery.deliverMergedPr({
                correlationId: savedState.correlationId,
                repo: "org/factory-app",
                baseBranch: "main",
                title: "feat: t4 idempotent PR",
                summary: "T4 summary",
                decisionId: savedState.decisionId,
                viewerActorId: savedState.ownerActor,
                expectedHeadSha: savedState.manifest.headSha,
                expectedBuildId: savedState.manifest.buildId,
                expectedIntentRevision: rev0,
              });
              assert.isTrue(adopted.adoptedExistingPr);
              assert.strictEqual(adopted.prNumber, 77);
              assert.strictEqual(boot1.localGit.getCreateCalls(), 1);
              assert.strictEqual(boot1.localGit.getPrs().length, 1);
              assert.strictEqual(boot1.localGit.getPrs()[0]!.state, "merged");
            }).pipe(Effect.provide(restartedLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );

    it.effect(
      "T5 (Budget Cap): metered turn settles real USD into BudgetTracker hitting cap, halting next chargeable step AND competing project request while cleanup stays permitted",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          try {
            let transportCalls = 0;
            const meteredTransport = ProviderMeteredDispatcher.AgentTurnTransportPort.of({
              dispatchTurn: Effect.fn("T5Transport.dispatchTurn")(() =>
                Effect.sync(() => {
                  transportCalls += 1;
                  return {
                    threadId: "thread:t5",
                    turnId: `turn:t5-${transportCalls}`,
                    text: '{"done":true}',
                    status: "completed" as const,
                    usage: {
                      inputTokens: 1_000,
                      outputTokens: 500,
                      providerReportedCostUsd: 0.06,
                    },
                  };
                }),
              ),
            });

            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const { fullLayer } = buildAcceptanceLayer(sqlLayer, {
              repoPath: ws.repoPath,
              agentTurnTransport: meteredTransport,
            });

            yield* Effect.gen(function* () {
              yield* runMigrations();
              const projectId = ProjectId.make("proj:t5-budget");
              const reqA = FactoryRequestId.make("req:t5-a");
              const reqB = FactoryRequestId.make("req:t5-b");

              const budget = yield* BudgetEnforcementPort;
              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
              const worktree = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;

              // Set tight project USD budget cap ($0.05)
              yield* budget.setBudgetCap({
                scopeKind: "project",
                scopeId: projectId,
                projectId,
                cap: { maxCostUsd: 0.05 },
              });

              const corrA = yield* ledger.createCorrelation({ projectId, requestId: reqA });
              const corrB = yield* ledger.createCorrelation({ projectId, requestId: reqB });

              // Prepare a worktree to verify cleanup still succeeds after budget cap breach
              const wtSession = yield* worktree.prepareSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                correlationId: corrA.correlationId,
                baseRef: "main",
                branchName: "factory/t5-cleanup-check",
              });

              // Step 1 settles $0.06 USD -> breaches $0.05 project cap!
              const step1 = yield* dispatcher.dispatchStep({
                correlationId: corrA.correlationId,
                projectId,
                requestId: reqA,
                nodeId: "node:1",
                stepId: "step:1",
                attemptId: "attempt:1",
                providerFamily: "claude",
                model: "claude-sonnet-4-5",
                prompt: "Implement feature",
              });
              assert.strictEqual(step1.costUsd, 0.06);
              assert.strictEqual(transportCalls, 1);

              // Step 2 on SAME request halted before invoking provider transport!
              const errSame = yield* Effect.flip(
                dispatcher.dispatchStep({
                  correlationId: corrA.correlationId,
                  projectId,
                  requestId: reqA,
                  nodeId: "node:2",
                  stepId: "step:2",
                  attemptId: "attempt:2",
                  providerFamily: "claude",
                  model: "claude-sonnet-4-5",
                  prompt: "Next chargeable step",
                }),
              );
              assert.strictEqual(errSame.reason, "budget_cap_reached");
              assert.strictEqual(transportCalls, 1);

              // Competing request B on SAME project ALSO halted cleanly!
              const errCompeting = yield* Effect.flip(
                dispatcher.dispatchStep({
                  correlationId: corrB.correlationId,
                  projectId,
                  requestId: reqB,
                  nodeId: "node:b1",
                  stepId: "step:b1",
                  attemptId: "attempt:b1",
                  providerFamily: "codex",
                  model: "gpt-5.3-codex",
                  prompt: "Competing project request",
                }),
              );
              assert.strictEqual(errCompeting.reason, "budget_cap_reached");
              assert.strictEqual(transportCalls, 1);

              // Cleanup & reconciliation remain permitted even after budget breach!
              const cleaned = yield* worktree.cleanupSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                workspacePath: wtSession.workspacePath,
              });
              assert.isTrue(cleaned.removed);
            }).pipe(Effect.provide(fullLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );

    it.effect(
      "T6 (Checked Application-Code Revert): lands commit + unrelated intervening commit -> revert restores exact feature paths while preserving intervening file, and conflicting modification parks as conflict_parked",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          try {
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const { fullLayer } = buildAcceptanceLayer(sqlLayer, {
              repoPath: ws.repoPath,
              enableWebVerifier: true,
            });

            yield* Effect.gen(function* () {
              yield* runMigrations();
              const projectId = ProjectId.make("proj:t6-revert");
              const req1 = FactoryRequestId.make("req:t6-clean");
              const req2 = FactoryRequestId.make("req:t6-conflict");
              const runId = FactoryRunId.make("run:t6");
              const stepId = FactoryStepId.make("step:t6");
              const attemptId = FactoryAttemptId.make("attempt:t6-1");

              const { operatorSession, operatorActor } = yield* setupProjectRolesAndWorker(
                projectId,
                req1,
                runId,
                stepId,
                attemptId,
              );

              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const revertService = yield* ApplicationRevertService.ApplicationRevertService;

              // Part A: Clean revert with an unrelated intervening commit on main
              const preTree1 = runGitSync(ws.repoPath, ["rev-parse", "main^{tree}"]);
              runGitSync(ws.repoPath, ["checkout", "-b", "factory/t6-feat"]);
              NodeFS.mkdirSync(NodePath.join(ws.repoPath, "src"), { recursive: true });
              NodeFS.writeFileSync(
                NodePath.join(ws.repoPath, "src/feature.ts"),
                "export const t6Feature = 'landed';\n",
              );
              runGitSync(ws.repoPath, ["add", "src/feature.ts"]);
              runGitSync(ws.repoPath, ["commit", "-m", "feat: t6 feature"]);
              const featSha = runGitSync(ws.repoPath, ["rev-parse", "HEAD"]);
              runGitSync(ws.repoPath, ["checkout", "main"]);
              runGitSync(ws.repoPath, ["merge", "--no-ff", "-m", "Merge feat t6", featSha]);
              const mergeSha1 = runGitSync(ws.repoPath, ["rev-parse", "HEAD"]);

              // Intervening unrelated commit on main
              NodeFS.mkdirSync(NodePath.join(ws.repoPath, "docs"), { recursive: true });
              NodeFS.writeFileSync(
                NodePath.join(ws.repoPath, "docs/unrelated.md"),
                "# Unrelated intervening doc\n",
              );
              runGitSync(ws.repoPath, ["add", "docs/unrelated.md"]);
              runGitSync(ws.repoPath, ["commit", "-m", "docs: unrelated intervening commit"]);

              const corr1 = yield* ledger.createCorrelation({
                projectId,
                requestId: req1,
                preRunTreeSha: preTree1,
              });
              yield* ledger.updateCorrelation(corr1.correlationId, {
                prNumber: 101,
                prUrl: "https://github.com/org/factory-app/pull/101",
                prBranch: "factory/t6-feat",
                prHeadSha: featSha,
                mergeCommitSha: mergeSha1,
                mergeMethod: "merge",
                status: "merged",
              });

              const beforeRollback = runGitSync(ws.repoPath, ["rev-parse", "main"]);
              const rollback = {
                session: operatorSession,
                sourceCorrelationId: corr1.correlationId,
                repo: "org/factory-app",
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                baseBranch: "main",
                reason: "Rollback T6 feature cleanly",
              };
              const guard = yield* ReadOnlyRecoveryGuardPort;
              assert.isTrue(
                yield* Effect.isFailure(
                  revertService.revertRun({
                    ...rollback,
                    runVerificationCheck: () =>
                      guard
                        .enterReadOnlyRecovery({
                          backupId: BackupId.make("restore-during-revert"),
                          pendingRequestIds: [req1],
                        })
                        .pipe(Effect.as({ ok: true }), Effect.orDie),
                  }),
                ),
              );
              assert.strictEqual(runGitSync(ws.repoPath, ["rev-parse", "main"]), beforeRollback);
              yield* guard.reconcileRequestManual({
                requestId: req1,
                actorId: operatorActor,
                note: "Confirmed no revert landed",
              });
              const revertRes1 = yield* revertService.revertRun(rollback);
              assert.strictEqual(revertRes1.operation.status, "verified_restored");
              assert.isFalse(NodeFS.existsSync(NodePath.join(ws.repoPath, "src/feature.ts")));
              assert.isTrue(NodeFS.existsSync(NodePath.join(ws.repoPath, "docs/unrelated.md")));
              // Verify zero diff on feature path compared to pre-feature commit
              const diffOut = runGitSync(ws.repoPath, [
                "diff",
                "--name-only",
                `${mergeSha1}^1`,
                "main",
                "--",
                "src/feature.ts",
              ]);
              assert.strictEqual(diffOut, "");

              // Part B: Conflicting modification parks cleanly as conflict_parked!
              NodeFS.mkdirSync(NodePath.join(ws.repoPath, "src"), { recursive: true });
              NodeFS.writeFileSync(NodePath.join(ws.repoPath, "src/conflict.ts"), "line1\nline2\n");
              runGitSync(ws.repoPath, ["add", "src/conflict.ts"]);
              runGitSync(ws.repoPath, ["commit", "-m", "chore: seed conflict.ts"]);
              const preTree2 = runGitSync(ws.repoPath, ["rev-parse", "main^{tree}"]);

              runGitSync(ws.repoPath, ["checkout", "-b", "factory/t6-conflict"]);
              NodeFS.writeFileSync(
                NodePath.join(ws.repoPath, "src/conflict.ts"),
                "line1-by-factory\nline2\n",
              );
              runGitSync(ws.repoPath, ["add", "src/conflict.ts"]);
              runGitSync(ws.repoPath, ["commit", "-m", "feat: factory modifies conflict.ts"]);
              const conflictFeatSha = runGitSync(ws.repoPath, ["rev-parse", "HEAD"]);
              runGitSync(ws.repoPath, ["checkout", "main"]);
              runGitSync(ws.repoPath, [
                "merge",
                "--no-ff",
                "-m",
                "Merge conflict feat",
                conflictFeatSha,
              ]);
              const mergeSha2 = runGitSync(ws.repoPath, ["rev-parse", "HEAD"]);

              // Conflicting later edit on main touching the exact same line
              NodeFS.writeFileSync(
                NodePath.join(ws.repoPath, "src/conflict.ts"),
                "line1-by-later-human-hotfix\nline2\n",
              );
              runGitSync(ws.repoPath, ["add", "src/conflict.ts"]);
              runGitSync(ws.repoPath, ["commit", "-m", "fix: conflicting hotfix on same line"]);

              yield* (yield* ProjectRolePort).bindRequestProject(req2, projectId);
              const corr2 = yield* ledger.createCorrelation({
                projectId,
                requestId: req2,
                preRunTreeSha: preTree2,
              });
              yield* ledger.updateCorrelation(corr2.correlationId, {
                prNumber: 102,
                prUrl: "https://github.com/org/factory-app/pull/102",
                prBranch: "factory/t6-conflict",
                prHeadSha: conflictFeatSha,
                mergeCommitSha: mergeSha2,
                mergeMethod: "merge",
                status: "merged",
              });

              const conflictRes = yield* revertService.revertRun({
                session: operatorSession,
                sourceCorrelationId: corr2.correlationId,
                repo: "org/factory-app",
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                baseBranch: "main",
                reason: "Attempt revert over conflicting hotfix",
              });
              assert.strictEqual(conflictRes.operation.status, "conflict_parked");

              const parkedOpt = yield* ledger.findRevertBySourceCorrelation(corr2.correlationId);
              if (Option.isNone(parkedOpt)) assert.fail("Expected parked revert record");
              assert.strictEqual(parkedOpt.value.status, "conflict_parked");
            }).pipe(Effect.provide(fullLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );

    it.effect(
      "YOLO / YEET + yolo_safe E2E: YOLO auto-answers engineer/routine & clears safe paths while blocking operator paths, YEET auto-answers product, human override wins, and sticky yolo_built/yeet_built appear in delivered PR body",
      () =>
        Effect.gen(function* () {
          const ws = makeTempGitWorkspace();
          try {
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const { fullLayer } = buildAcceptanceLayer(sqlLayer, {
              repoPath: ws.repoPath,
              enableWebVerifier: true,
            });

            yield* Effect.gen(function* () {
              yield* runMigrations();
              const projectId = ProjectId.make("proj:yolo-yeet");
              const requestId = FactoryRequestId.make("req:yolo-yeet");
              const runId = FactoryRunId.make("run:yolo-yeet");
              const stepId = FactoryStepId.make("step:yolo-yeet");
              const attemptId = FactoryAttemptId.make("attempt:yolo-yeet-1");

              const { ownerActor, ownerSession, workerId, lease } =
                yield* setupProjectRolesAndWorker(projectId, requestId, runId, stepId, attemptId);
              yield* bindConcreteWebVerifier(projectId);

              const ideationGateway = yield* IdeationRuntime.IdeationRpcGateway;
              const ideationEngine = yield* IdeationEngine.IdeationEngine;
              const yoloYeet = yield* YoloYeetModeService.YoloYeetModeService;
              const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
              const worktree = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
              const verdicts = yield* VerdictPort;
              const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
              const decisions = yield* SteeringDecisions.SteeringDecisions;
              const decisionRpc = yield* DecisionRpc.DecisionRpc;
              const prDelivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;

              // Project ownership and a bound request alone cannot authorize a missing root.
              const denied = yield* Effect.flip(
                ideationGateway.startSession({ projectId, requestId }, ownerSession),
              );
              assert.strictEqual(denied.reason, "not_permitted");
              yield* seedIdeationRoot(projectId, requestId);
              const started = yield* ideationGateway.startSession(
                { projectId, requestId },
                ownerSession,
              );
              const sessionId = started.session.sessionId;

              // Complete discuss -> plan -> draft stages so YOLO/YEET mark sticky yolo_built / yeet_built
              yield* ideationEngine.recordRoundOutput({
                sessionId,
                stage: "discuss",
                content: { summary: "Initial understanding for YOLO/YEET widget" },
              });
              yield* ideationGateway.acceptVersion(
                {
                  sessionId,
                  stage: "discuss",
                  versionNumber: 1,
                  nextStage: "plan",
                },
                ownerSession,
              );
              yield* ideationEngine.recordRoundOutput({
                sessionId,
                stage: "plan",
                content: { summary: "Implementation plan for YOLO/YEET widget" },
              });
              yield* ideationGateway.acceptVersion(
                {
                  sessionId,
                  stage: "plan",
                  versionNumber: 1,
                  nextStage: "draft",
                },
                ownerSession,
              );
              yield* ideationEngine.recordRoundOutput({
                sessionId,
                stage: "draft",
                content: { drafts: [{ id: "d1", title: "Ship YOLO/YEET widget" }] },
                questions: [
                  {
                    questionId: "q1",
                    text: "Use CSS grid or flexbox for card layout?",
                    audience: "engineer",
                    ownerDecides: false,
                    recommended: "CSS grid",
                  },
                  {
                    questionId: "q2",
                    text: "Default sort order for audit log?",
                    audience: "product",
                    ownerDecides: false,
                    recommended: "Newest first",
                  },
                  {
                    questionId: "q3",
                    text: "Should free tier include CSV export?",
                    audience: "product",
                    ownerDecides: true,
                    recommended: "Pro tier only",
                  },
                ],
              });

              // Create correlation BEFORE enabling YOLO/YEET so H-6 live propagation writes directly to ExecutionLedgerStore!
              const correlation = yield* ledger.createCorrelation({
                projectId,
                requestId,
                intentRevision: 0,
                repo: "org/factory-app",
                baseBranch: "main",
              });

              // Enable YOLO via IdeationRpcGateway -> auto-answers engineer & routine product, leaves ownerDecides open
              // AND automatically propagates sticky yoloBuilt to ExecutionLedgerStore (H-6)!
              const yoloOn = yield* ideationGateway.setYolo(
                { sessionId, enabled: true },
                ownerSession,
              );
              assert.isTrue(yoloOn.mode.yoloEnabled);
              assert.isTrue(yoloOn.mode.yoloBuilt);

              const afterYolo = yield* yoloYeet.applyYoloYeetAutoAnswers(
                sessionId,
                1_765_000_000_000,
              );
              const answeredIdsAfterYolo = afterYolo.answeredQuestions.map((q) => q.questionId);
              assert.isTrue(answeredIdsAfterYolo.includes("q1"));
              assert.isTrue(answeredIdsAfterYolo.includes("q2"));
              assert.isFalse(answeredIdsAfterYolo.includes("q3"));

              // H-5 & M-1: Empty baseFiles MUST fail closed, and Unicode u-flag MUST catch ſ / Kelvin K!
              assert.isFalse(evaluateYoloSafeBase([], ["apps/web/src/**"]).ok);
              assert.isTrue(globMatch("**/plugins/**", "src/plugin\u017f/x.js"));
              assert.isTrue(globMatch("package.json", "pac\u212aage.json"));

              // Real git-reading yolo_safe check (H-5): prepare leased worktree, commit safe file under apps/web/src/,
              // and verify WorktreeSessionCoordinator.finalizeCandidate automatically records sensitiveClearedBy="yolo"!
              const wt = yield* worktree.prepareSession({
                repoPath: ws.repoPath,
                worktreeRoot: ws.worktreeRoot,
                correlationId: correlation.correlationId,
                baseRef: "main",
                branchName: "factory/yolo-yeet-widget",
              });
              NodeFS.mkdirSync(NodePath.join(wt.workspacePath, "apps", "web", "src"), {
                recursive: true,
              });
              NodeFS.writeFileSync(
                NodePath.join(wt.workspacePath, "apps", "web", "src", "widget.ts"),
                "export const widget = 'yolo-yeet';\n",
              );
              runGitSync(wt.workspacePath, ["add", "apps/web/src/widget.ts"]);
              runGitSync(wt.workspacePath, ["commit", "-m", "feat: yolo yeet widget"]);
              const safeHeadSha = runGitSync(wt.workspacePath, ["rev-parse", "HEAD"]);

              // Real git-reading check clears safe path and blocks operator path (.github/workflows/ci.yml)
              const safeGitCheck = checkYoloSafeGitDiff(wt.workspacePath, wt.baseSha, safeHeadSha, [
                "apps/web/src/**",
              ]);
              assert.isTrue(safeGitCheck.decision.ok);
              assert.deepStrictEqual(safeGitCheck.changedPaths, ["apps/web/src/widget.ts"]);

              const operatorPathRes = yield* yoloYeet.evaluatePartialYoloClearance({
                sessionId,
                headSha: safeHeadSha,
                diffHash: sha256Hex("op-diff"),
                changedPaths: [".github/workflows/ci.yml"],
                linkPaths: [],
                safePaths: ["apps/web/src/**", ".github/workflows/**"],
                baseFiles: [{ path: "package.json", mode: "100644", content: '{"name":"demo"}' }],
              });
              assert.isFalse(operatorPathRes.cleared);

              const builtIdYy = yield* buildWebDistAndComputeId(
                wt.workspacePath,
                "YOLO/YEET widget",
              );

              // Enable YEET via IdeationRpcGateway -> auto-answers ownerDecides product question q3
              // AND automatically propagates sticky yeetBuilt to ExecutionLedgerStore (H-6)!
              const yeetOn = yield* ideationGateway.setYeet(
                { sessionId, enabled: true },
                ownerSession,
              );
              assert.isTrue(yeetOn.mode.yeetEnabled);
              assert.isTrue(yeetOn.mode.yeetBuilt);

              const afterYeet = yield* yoloYeet.applyYoloYeetAutoAnswers(
                sessionId,
                1_765_000_001_000,
              );
              assert.isTrue(afterYeet.answeredQuestions.some((q) => q.questionId === "q3"));

              // Human override wins over Factory's YEET answer AND advances intentRevision in ExecutionLedgerStore (H-7)!
              // The build follows the override: a build from before it cannot ship at the new revision.
              const overrideRes = yield* ideationGateway.overrideAnswer(
                {
                  sessionId,
                  questionId: "q3",
                  answerText: "Include CSV export on free tier too",
                },
                ownerSession,
              );
              assert.strictEqual(
                overrideRes.override.answerText,
                "Include CSV export on free tier too",
              );
              const postOverrideCorrOpt = yield* ledger.getCorrelationById(
                correlation.correlationId,
              );
              assert.strictEqual(postOverrideCorrOpt._tag, "Some");
              const postOverrideCorr =
                postOverrideCorrOpt._tag === "Some" ? postOverrideCorrOpt.value : null;
              assert.isNotNull(postOverrideCorr);
              assert.isAbove(postOverrideCorr!.intentRevision, 0);
              const activeRev = FactoryIntentRevision.make(postOverrideCorr!.intentRevision);

              // Finalize candidate WHILE YOLO is enabled (WITHOUT passing manual sensitiveClearedBy!)
              // WorktreeSessionCoordinator automatically runs real git checkYoloSafeGitDiff and records "yolo"!
              const manifest = yield* worktree.finalizeCandidate({
                worktreeRoot: ws.worktreeRoot,
                workspacePath: wt.workspacePath,
                correlationId: correlation.correlationId,
                projectId,
                requestId,
                runId,
                stepId,
                attemptId,
                workerId,
                leaseId: lease.leaseId,
                leaseFence: lease.fenceToken,
                baseSha: wt.baseSha,
                branchName: wt.branchName,
                buildId: builtIdYy,
                yoloSafePaths: ["apps/web/src/**"],
              });
              assert.strictEqual(manifest.sensitiveClearedBy, "yolo");
              assert.deepStrictEqual(manifest.sensitivePaths, ["apps/web/src/widget.ts"]);

              // Turn YOLO & YEET OFF -> sticky yoloBuilt & yeetBuilt MUST remain true in BOTH ideation & ExecutionLedgerStore!
              const yoloOff = yield* ideationGateway.setYolo(
                { sessionId, enabled: false },
                ownerSession,
              );
              const yeetOff = yield* ideationGateway.setYeet(
                { sessionId, enabled: false },
                ownerSession,
              );
              assert.isFalse(yoloOff.mode.yoloEnabled);
              assert.isTrue(yoloOff.mode.yoloBuilt);
              assert.isFalse(yeetOff.mode.yeetEnabled);
              assert.isTrue(yeetOff.mode.yeetBuilt);

              const criterionId = CriterionId.make("crit:yy:widget");
              const expectation = TrimmedNonEmptyString.make(
                'Page displays "Checkout banner rendered with verified status"',
              );
              yield* verdicts.freezeCriteria({
                requestId,
                intentRevision: activeRev,
                criteria: [
                  {
                    criterionId,
                    requestId,
                    intentRevision: activeRev,
                    platform: "web",
                    title: TrimmedNonEmptyString.make("Widget visible"),
                    expectationText: expectation,
                    textSha256: sha256Hex(expectation),
                    scopeStepIds: [stepId],
                    createdAtMs: 1_765_000_000_000,
                  },
                ],
              });
              const verified = yield* pipeline.runVerificationForAttempt({
                projectId,
                requestId,
                runId,
                stepId,
                attemptId,
                intentRevision: activeRev,
                viewers: [ownerActor],
              });
              assert.isTrue(verified.evaluation?.acceptance.accepted);

              const gate = makeApprovalCard({
                runId: manifest.runId,
                decisionId: "dec:yy-approve",
                projectId,
                requestId,
                stepId,
                owner: ownerActor,
                title: "Approve YOLO/YEET widget PR",
                headSha: manifest.headSha,
                buildId: manifest.buildId,
                intentRevision: activeRev,
              });
              yield* decisions.open(gate);
              yield* markCandidateVerified(manifest.candidateId);
              yield* decisionRpc.decide(
                {
                  commandId: CommandId.make("cmd:yy-approve"),
                  decisionId: gate.decisionId,
                  action: "approve",
                  seenBinding: gate.binding,
                  rationale: TrimmedNonEmptyString.make("Approved with YOLO/YEET provenance."),
                  alternativesConsidered: [TrimmedNonEmptyString.make("Hold")],
                },
                ownerSession,
              );

              const delivered = yield* prDelivery.deliverMergedPr({
                correlationId: correlation.correlationId,
                repo: "org/factory-app",
                baseBranch: "main",
                title: "feat: YOLO/YEET widget",
                summary: "Built with YOLO and YEET modes.",
                decisionId: gate.decisionId,
                viewerActorId: ownerActor,
                expectedHeadSha: manifest.headSha,
                expectedBuildId: manifest.buildId,
                expectedIntentRevision: activeRev,
              });

              assert.isTrue(delivered.body.includes("Built in YOLO mode"));
              assert.isTrue(delivered.body.includes("Built in YEET mode"));
              assert.isTrue(delivered.body.includes("YOLO mode** cleared sensitive paths"));
            }).pipe(Effect.provide(fullLayer));
          } finally {
            ws.cleanup();
          }
        }),
    );
  },
);

// Exercise the production gateways and interpreter. Only the chargeable provider
// and GitHub are substituted. Chromium inspects the actual built files.
it.effect.each(["default", "owner-selected", "republished while queued", "unpushed base"] as const)(
  "fresh PM request through the governed dispatch path (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const selected = scenario === "owner-selected" || scenario === "republished while queued";
      const ws = makeTempGitWorkspace();
      try {
        const projectId = ProjectId.make("project-journey");
        const requestId = FactoryRequestId.make("chat-journey");
        const owner = SteeringAuthorId.make("owner-1");
        const identity = {
          subject: owner,
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        };
        const turns: string[] = [];
        const rolesSeen: string[] = [];
        NodeFS.writeFileSync(
          NodePath.join(ws.repoPath, "build.mjs"),
          'import fs from "node:fs"; fs.mkdirSync("dist",{recursive:true}); fs.copyFileSync("index.html","dist/index.html");',
        );
        // The app builds before the change too, so the rollback's build check has a page to build.
        NodeFS.writeFileSync(
          NodePath.join(ws.repoPath, "index.html"),
          "<!doctype html><title>Checkout</title><h1>Checkout</h1>",
        );
        runGitSync(ws.repoPath, ["add", "build.mjs", "index.html"]);
        runGitSync(ws.repoPath, ["commit", "-m", "Provide the fixture build command"]);
        runGitSync(ws.repoPath, ["remote", "add", "origin", ws.repoPath]);
        runGitSync(ws.repoPath, [
          "remote",
          "set-url",
          "--push",
          "origin",
          "git@fixture.invalid:org/factory-app.git",
        ]);
        const { fullLayer, localGit } = buildAcceptanceLayer(
          NodeSqliteClient.layer({ filename: NodePath.join(ws.root, "journey.db") }),
          {
            realBrowser: true,
            repoPath: ws.repoPath,
            serverBaseDir: NodePath.join(ws.root, "data"),
            agentTurnTransport: {
              dispatchTurn: Effect.fn("Journey.builder")(function* (input) {
                assert.strictEqual(input.requestId, requestId);
                rolesSeen.push(input.role ?? "unknown");
                if (selected && input.role === "refiner") {
                  assert.include(input.prompt, "Check checkout scope");
                  const threadId = "plan-" + rolesSeen.length,
                    turnId = "scope-" + rolesSeen.length;
                  if (input.onAccepted) yield* input.onAccepted(threadId, turnId);
                  return {
                    threadId,
                    turnId,
                    status: "completed" as const,
                    text: "Banner scope confirmed.",
                  };
                }
                assert.strictEqual(input.role, "builder");
                if (selected) assert.include(input.prompt, "Banner scope confirmed.");
                assert.include(input.prompt, "acceptedCriteria");
                const dir = input.workspacePath!;
                assert.isTrue(dir.startsWith(NodeFS.realpathSync(ws.worktreeRoot) + NodePath.sep));
                const name = turns.length === 0 ? "Checkout banner" : "Secure checkout";
                assert.include(input.prompt, name);
                turns.push(name);
                const threadId = "child-" + turns.length;
                const turnId = "turn-" + turns.length;
                if (input.onAccepted) yield* input.onAccepted(threadId, turnId);
                NodeFS.writeFileSync(
                  NodePath.join(dir, "index.html"),
                  "<!doctype html><title>Checkout</title><h1>" + name + "</h1>",
                );
                runGitSync(dir, ["add", "index.html"]);
                runGitSync(dir, ["commit", "-m", "Apply the approved banner"]);
                return {
                  threadId,
                  turnId,
                  status: "completed" as const,
                  text: "Committed banner.",
                };
              }),
            },
          },
        );
        const config = ConfigProvider.fromUnknown({
          T3CODE_FACTORY_EXECUTION_ENABLED: "1",
          T3CODE_FACTORY_DEFAULT_MODEL: "claude-sonnet-4-5",
          T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
          T3CODE_FACTORY_WEB_PREVIEW_DIR: NodePath.join(ws.root, "previews"),
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
            [projectId]: {
              repo: "fixture.invalid/org/factory-app",
              repoPath: ws.repoPath,
              baseBranch: "main",
              worktreeRoot: ws.worktreeRoot,
            },
          }),
        });
        yield* Effect.gen(function* () {
          const roles = yield* ProjectRolePort;
          yield* roles.setRole({ projectId, actorId: owner, role: "owner" });
          yield* bindConcreteWebVerifier(projectId, "node build.mjs");
          const admin = yield* DRpcGateway;
          const ideation = yield* IdeationRuntime.IdeationRpcGateway;
          const intake = yield* C2RpcGateway;
          const outbox = yield* IntakeOutboxWorker;
          const exec = yield* ExecutionRuntime.ExecutionRpcGateway;
          const decisions = yield* SteeringDecisions.SteeringDecisions;
          const decisionRpc = yield* DecisionRpc.DecisionRpc;
          const sql = yield* SqlClient.SqlClient;
          yield* seedIdeationRoot(projectId, requestId);
          const starter = createIntakeWorkflow(projectId);
          const definition = selected
            ? parseSetupProposals(
                projectId,
                [
                  "```factory-workflows",
                  JSON.stringify([
                    {
                      id: "checkout-custom",
                      name: "Checkout",
                      rationale: "Review the checkout flow before editing.",
                      steps: [
                        { role: "refiner", label: "Check scope", prompt: "Check checkout scope" },
                        {
                          role: "builder",
                          label: "Build checkout",
                          prompt: "Implement the approved checkout banner.",
                        },
                      ],
                    },
                  ]),
                  "```",
                ].join("\n"),
              )[0]!.definition
            : starter;
          const draft = yield* admin.saveDraft(
            { projectId, definition, expectedBaseVersion: 0 },
            identity,
          );
          const { published } = yield* admin.publishDraft(
            {
              projectId,
              draftId: draft.draft.draftId,
              reviewedDryRunId: (yield* admin.runDryRun(
                {
                  projectId: draft.draft.projectId,
                  workflowId: draft.draft.workflowId,
                  draftId: draft.draft.draftId,
                  expectedDraftRevision: draft.draft.draftRevision,
                },
                identity,
              )).report.dryRunId,
              expectedCanonicalSha256: canonicalDefinitionSha256(draft.draft.definition),
              expectedBaseVersion: 0,
            },
            identity,
          );
          const pm = { ...identity, subject: SteeringAuthorId.make("project-pm") };
          yield* roles.setRole({ projectId, actorId: pm.subject, role: "pm" });
          const requester = selected ? identity : pm;
          const baseTree = runGitSync(ws.repoPath, ["rev-parse", "main^{tree}"]);
          let previousCandidate: string | undefined;
          let previous: string | undefined;
          for (const [revision, text] of ["Checkout banner", "Secure checkout"].entries()) {
            const brief = revision === 0 ? "Add a checkout banner" : "Correct the checkout banner";
            const { session } = yield* ideation.startSession(
              {
                projectId,
                requestId,
                brief,
                platform: "web",
                ...(previous ? { reviseFrom: previous } : {}),
              },
              requester,
            );
            const sessionId = session.sessionId;
            const questionId = session.questions.find((q) => q.status === "open")!.questionId;
            const discussed = yield* ideation.submitAnswers(
              { sessionId, answers: [{ questionId, answerText: text }] },
              requester,
            );
            const plan = yield* ideation.acceptVersion(
              { sessionId, stage: "discuss", versionNumber: discussed.session.currentVersion },
              requester,
            );
            const ready = yield* ideation.approveDrafts(
              {
                sessionId,
                versionNumber: plan.session.currentVersion,
                selectedDraftIds: ["change"],
              },
              requester,
            );
            assert.strictEqual(ready.session.stage, "ready_for_build");
            previous = ready.session.frozenCriteriaSha256!;
            const submission = {
              requestId,
              projectId,
              title: brief,
              summary: brief,
              severity: "high" as const,
              targetPlatforms: ["web"],
              clientSubmissionId: "submit-" + revision,
              ...(selected
                ? {
                    workflow: {
                      workflowId: definition.workflowId,
                      version: published.definition.version,
                      canonicalSha256: published.canonicalSha256,
                    },
                  }
                : {}),
            };
            if (revision === 0) {
              const denied = yield* Effect.flip(intake.submitManualPush(submission, pm));
              assert.strictEqual(denied.reason, "not_permitted");
              const policy = yield* ERpcGateway;
              yield* policy.setProjectPolicy(
                {
                  projectId,
                  role: "pm",
                  allowedActions: [
                    "read_request",
                    "read_snapshot",
                    "read_artifact",
                    "steer",
                    "approve",
                    "manage_intake",
                    "publish_preview",
                  ],
                },
                identity,
              );
            }
            if (submission.workflow) {
              const stale = yield* Effect.flip(
                intake.submitManualPush(
                  {
                    ...submission,
                    workflow: {
                      ...submission.workflow,
                      canonicalSha256: Sha256Hex.make("0".repeat(64)),
                    },
                  },
                  identity,
                ),
              );
              assert.strictEqual(stale.reason, "invalid_input");
              const outsider = yield* Effect.flip(intake.submitManualPush(submission, pm));
              assert.strictEqual(outsider.reason, "not_permitted");
            }
            const submitted = yield* intake.submitManualPush(submission, requester);
            const retry = yield* intake.submitManualPush(submission, requester);
            assert.strictEqual(retry.workItem.workItemId, submitted.workItem.workItemId);
            assert.strictEqual(yield* verifyNextCandidate(), null);
            if (scenario === "republished while queued") {
              const updated = yield* admin.saveDraft(
                {
                  projectId,
                  definition: { ...published.definition, name: "Revised checkout" },
                  expectedBaseVersion: 1,
                },
                identity,
              );
              yield* admin.publishDraft(
                {
                  projectId,
                  draftId: updated.draft.draftId,
                  reviewedDryRunId: (yield* admin.runDryRun(
                    {
                      projectId: updated.draft.projectId,
                      workflowId: updated.draft.workflowId,
                      draftId: updated.draft.draftId,
                      expectedDraftRevision: updated.draft.draftRevision,
                    },
                    identity,
                  )).report.dryRunId,
                  expectedCanonicalSha256: canonicalDefinitionSha256(updated.draft.definition),
                  expectedBaseVersion: 1,
                },
                identity,
              );
              const blocked = yield* outbox.drainOnce();
              assert.strictEqual(blocked.dispatchedCount, 0);
              assert.strictEqual(blocked.failures.length, 1);
              assert.match(blocked.failures[0]!.message, /selected workflow/);
              assert.deepStrictEqual(turns, []);
              assert.deepStrictEqual(rolesSeen, []);
              return;
            }
            if (scenario === "unpushed base") {
              // The owner's checkout has a commit origin lacks. Building on it would carry an
              // unreviewed change into the PR, so every start refuses until the owner acts.
              const bare = NodePath.join(ws.root, "origin.git");
              runGitSync(ws.root, ["clone", "--bare", "--quiet", ws.repoPath, bare]);
              runGitSync(ws.repoPath, ["remote", "set-url", "origin", bare]);
              NodeFS.writeFileSync(NodePath.join(ws.repoPath, "local.txt"), "Not pushed");
              runGitSync(ws.repoPath, ["add", "local.txt"]);
              runGitSync(ws.repoPath, ["commit", "-m", "Unpushed owner change"]);
              const ownerHead = runGitSync(ws.repoPath, ["rev-parse", "HEAD"]);
              const refusals: string[] = [];
              for (let drainCount = 0; drainCount < 7; drainCount++) {
                const refused = yield* outbox.drainOnce();
                assert.strictEqual(refused.dispatchedCount, 0);
                refusals.push(...refused.failures.map((failure) => failure.message));
                // A refused claim is retried once the stale-claim timeout passes.
                yield* TestClock.adjust("61 seconds");
              }
              assert.strictEqual(refusals.length, 5);
              const refusal =
                "Ask the project owner to share the local commits on main with GitHub before starting a pull request. Then try again.";
              for (const message of refusals) assert.include(message, refusal);
              assert.deepStrictEqual(turns, []);
              assert.deepStrictEqual(rolesSeen, []);
              assert.deepStrictEqual(NodeFS.readdirSync(ws.worktreeRoot), []);
              assert.strictEqual(runGitSync(ws.repoPath, ["rev-parse", "HEAD"]), ownerHead);
              assert.deepStrictEqual(
                yield* sql`SELECT status, attempts FROM factory_intake_outbox`,
                [{ status: "failed", attempts: 5 }],
              );
              const workItemId = submitted.workItem.workItemId;
              const query = { projectId, includeOperations: true };
              const ownerItem = (yield* intake.listWorkItems(query, identity)).operations?.find(
                (row) => row.workItemId === workItemId,
              );
              assert.strictEqual(ownerItem?.intake, "failed");
              assert.include(ownerItem?.startError ?? "", refusal);
              const pmItem = (yield* intake.listWorkItems(query, pm)).operations?.find(
                (row) => row.workItemId === workItemId,
              );
              assert.strictEqual(pmItem?.intake, "failed");
              assert.isNotOk(pmItem?.startError);
              return;
            }
            const drain = yield* outbox.drainOnce();
            assert.deepStrictEqual(drain.failures, []);
            assert.strictEqual(drain.dispatchedCount, 1);
            const { correlation } = yield* exec.getCorrelation({ requestId }, pm);
            assert.strictEqual(correlation.pmThreadId, requestId);
            assert.strictEqual(correlation.pmActorId, requester.subject);
            assert.strictEqual(correlation.workflowId, definition.workflowId);
            assert.strictEqual(correlation.workflowDigest, published.canonicalSha256);
            assert.strictEqual(correlation.intentRevision, revision);
            const { manifest } = yield* exec.getCandidateManifest(
              { correlationId: correlation.correlationId },
              pm,
            );
            assert.strictEqual(manifest.runId, correlation.interpretedRunId);
            const trace = yield* exec.getRunTrace({ projectId, requestId }, pm);
            assert.strictEqual(trace.runId, manifest.runId);
            assert.deepStrictEqual(
              trace.nodes.map((node) => node.nodeId),
              selected ? ["refiner-1", "build", "review"] : ["build", "review"],
            );
            assert.deepStrictEqual(trace.completed, selected ? ["refiner-1", "build"] : ["build"]);
            assert.strictEqual(trace.checkpoints[0]?.nodeId, definition.entryNodeId);
            assert.strictEqual(trace.checkpoints.at(-1)?.status, "waiting_approval");
            assert.strictEqual(trace.dispatches.length, selected ? 2 : 1);
            assert.isTrue(trace.dispatches.some((d) => d.attemptId === manifest.attemptId));
            assert.isTrue(
              yield* Effect.isFailure(
                exec.getRunTrace({ projectId: ProjectId.make("other-project"), requestId }, pm),
              ),
            );
            assert.isTrue(
              yield* Effect.isFailure(
                exec.getRunTrace({ projectId, requestId }, { ...pm, subject: "no-such-user" }),
              ),
            );
            const card = (yield* decisions.listForRequest(requestId)).find(
              (d) => d.headRevision === manifest.headSha,
            )!;
            assert.strictEqual(card.sourceThreadId, requestId);
            const binding = {
              intentRevision: FactoryIntentRevision.make(revision),
              headRevision: manifest.headSha,
              build: manifest.buildId,
            };
            const premature = yield* Effect.result(
              decisionRpc.decide(
                {
                  commandId: CommandId.make("early-" + revision),
                  decisionId: card.decisionId,
                  action: "approve",
                  seenBinding: binding,
                  rationale: "Try to approve without evidence.",
                  alternativesConsidered: ["Hold"],
                },
                identity,
              ),
            );
            assert.strictEqual(premature._tag, "Failure");
            if (premature._tag === "Failure")
              assert.strictEqual(premature.failure.reason, "stale_binding");
            const previews = yield* B2RpcGateway;
            const publish = (verifiedCandidateId: string) =>
              previews.publishPreview({ requestId, verifiedCandidateId }, pm);
            assert.isTrue(yield* Effect.isFailure(publish(manifest.candidateId)));
            if (previousCandidate)
              assert.isTrue(yield* Effect.isFailure(publish(previousCandidate)));
            previousCandidate = manifest.candidateId;
            if (revision === 0) {
              // Recreate a verifier process disappearing after claiming work. A live
              // claim must not run twice, an expired one must be recoverable.
              const now = yield* Clock.currentTimeMillis;
              yield* sql`UPDATE factory_candidate_jobs SET status='running',claimed_at_ms=${now} WHERE candidate_id=${manifest.candidateId}`;
              assert.strictEqual(yield* verifyNextCandidate(), null);
              yield* sql`UPDATE factory_candidate_jobs SET claimed_at_ms=${now - MAX_LEASE_TTL_MS} WHERE candidate_id=${manifest.candidateId}`;
            }
            const result = yield* verifyNextCandidate();
            const jobs = yield* sql`SELECT * FROM factory_candidate_jobs`;
            assert.strictEqual(result, "verified", JSON.stringify(jobs));
            assert.strictEqual(yield* verifyNextCandidate(), null);
            assert.strictEqual(
              (yield* exec.getCandidateManifest({ candidateId: manifest.candidateId }, identity))
                .verification?.status,
              "verified",
            );
            const query = { projectId, includeOperations: true };
            const board = yield* intake.listWorkItems(query, pm);
            const operation = board.operations?.find((row) => row.runId === manifest.runId);
            assert.strictEqual(operation?.verification, "verified");
            assert.strictEqual(operation?.pendingApprovals, 0);
            const ownerBoard = yield* intake.listWorkItems(query, identity);
            assert.strictEqual(
              ownerBoard.operations?.find((row) => row.runId === manifest.runId)?.pendingApprovals,
              1,
            );
            const preview = yield* publish(manifest.candidateId);
            assert.strictEqual(preview.card.state, "ready", preview.card.edgeDetail ?? "");
            const rendered = yield* (yield* HttpClient.get(preview.card.previewUrl!, {
              headers: { connection: "close" },
            }).pipe(Effect.provide(FetchHttpClient.layer))).text;
            assert.include(rendered, "<h1>" + text + "</h1>");
            if (revision === 0) continue;
            const [proof] = yield* sql<{
              rel_path: string;
            }>`SELECT rel_path FROM factory_evidence_artifacts WHERE run_id=${manifest.runId} AND mime_type='image/png' LIMIT 1`;
            assert.isDefined(proof);
            const path = NodePath.join(
              (yield* ServerConfig.ServerConfig).stateDir,
              "factory",
              "evidence",
              proof!.rel_path,
            );
            const bytes = NodeFS.readFileSync(path);
            assert.isTrue(bytes.subarray(0, PNG_HEADER.length).equals(PNG_HEADER));
            yield* recordComparison(manifest.candidateId);
            const approve = (actor = identity) =>
              decisionRpc.decide(
                {
                  commandId: CommandId.make("approve-correction"),
                  decisionId: card.decisionId,
                  action: "approve",
                  seenBinding: binding,
                  rationale: "Checked corrected banner in the web build.",
                  alternativesConsidered: ["Hold"],
                },
                actor,
              );
            assert.strictEqual((yield* Effect.flip(approve(pm))).reason, "not_permitted");
            NodeFS.unlinkSync(path);
            assert.isTrue(yield* Effect.isFailure(approve()));
            NodeFS.writeFileSync(path, bytes);
            assert.strictEqual((yield* approve()).decision.state, "closed");
            assert.isTrue((yield* approve()).duplicate);
            const deliver = () =>
              exec.deliverMergedPr(
                {
                  correlationId: correlation.correlationId,
                  title: brief,
                  summary: "Approved checkout copy",
                  decisionId: card.decisionId,
                  expectedHeadSha: manifest.headSha,
                  expectedBuildId: manifest.buildId,
                  expectedIntentRevision: binding.intentRevision,
                },
                identity,
              );
            NodeFS.unlinkSync(path);
            assert.isTrue(yield* Effect.isFailure(deliver()));
            assert.strictEqual(localGit.getCreateCalls(), 0);
            NodeFS.writeFileSync(path, bytes);
            for (const [review, check, head] of [
              ["CHANGES_REQUESTED", "SUCCESS"],
              ["APPROVED", "FAILURE"],
              ["APPROVED", "SUCCESS", "pre-amendment"],
            ] as const) {
              localGit.setReview(review, check, head);
              assert.isTrue(yield* Effect.isFailure(deliver()));
              assert.strictEqual(localGit.getMergeCalls(), 0);
              assert.strictEqual(localGit.getCreateCalls(), 1);
              assert.strictEqual(runGitSync(ws.repoPath, ["rev-parse", "main^{tree}"]), baseTree);
            }
            localGit.setReview("APPROVED", "SUCCESS");
            const landed = yield* deliver();
            assert.strictEqual(
              (yield* deliver()).delivery.mergeCommitSha,
              landed.delivery.mergeCommitSha,
            );
            assert.strictEqual(
              landed.delivery.mergeCommitSha,
              runGitSync(ws.repoPath, ["rev-parse", "main"]),
            );
            assert.include(runGitSync(ws.repoPath, ["show", "main:index.html"]), text);
          }
          assert.deepStrictEqual(
            rolesSeen,
            selected ? ["refiner", "builder", "refiner", "builder"] : ["builder", "builder"],
          );
          assert.deepStrictEqual(turns, ["Checkout banner", "Secure checkout"]);
          assert.strictEqual(localGit.getCreateCalls(), 1);
          assert.strictEqual(localGit.getMergeCalls(), 1);
          NodeFS.writeFileSync(NodePath.join(ws.repoPath, "later.txt"), "Keep this");
          runGitSync(ws.repoPath, ["add", "later.txt"]);
          runGitSync(ws.repoPath, ["commit", "-m", "Record unrelated later work"]);
          const sourceCorrelationId = (yield* exec.getCorrelation({ requestId }, identity))
            .correlation.correlationId;
          assert.isTrue(
            yield* Effect.isFailure(
              exec.revertRun(
                {
                  sourceCorrelationId,
                  expectedMergeCommitSha: "stale",
                  reason: "Attempt stale rollback",
                },
                identity,
              ),
            ),
          );
          assert.strictEqual(localGit.getCreateCalls(), 1);
          const undo = yield* exec.revertRun(
            {
              sourceCorrelationId,
              expectedMergeCommitSha: runGitSync(ws.repoPath, ["rev-parse", "main^"]),
              reason: "Exercise a reviewed rollback",
            },
            identity,
          );
          assert.strictEqual(undo.revert.operation.status, "verified_restored");
          assert.strictEqual(
            runGitSync(ws.repoPath, ["diff", "--name-only", baseTree, "main"]),
            "later.txt",
          );
          assert.strictEqual(runGitSync(ws.repoPath, ["show", "main:later.txt"]), "Keep this");
          assert.strictEqual(localGit.getMergeCalls(), 2);
        }).pipe(
          Effect.provide(fullLayer),
          Effect.provideService(ConfigProvider.ConfigProvider, config),
        );
      } finally {
        ws.cleanup();
      }
    }),
);
