// @effect-diagnostics nodeBuiltinImport:off -- Live GitHub PR transport invokes git/gh via execFile (zero shell interpolation) and SHA-256 deterministic turn IDs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  FactoryExecutionError,
  type FactoryExecutionDeliverMergedPrInput,
  type FactoryExecutionDeliverMergedPrResult,
  type FactoryExecutionGetCandidateManifestInput,
  type FactoryExecutionGetCandidateManifestResult,
  type FactoryExecutionGetCorrelationInput,
  type FactoryExecutionGetCorrelationResult,
  type FactoryExecutionResumeApprovedRunsInput,
  type FactoryExecutionResumeApprovedRunsResult,
  type FactoryExecutionRevertRunInput,
  type FactoryExecutionRevertRunResult,
  MessageId,
  ProjectId,
  type RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { DecisionReadPort } from "../b2/ports/DecisionReadPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { TrustedActionRegistryPort } from "../d/ports/TrustedActionRegistryPort.ts";
import { WorkflowInterpreterPort } from "../d/ports/WorkflowInterpreterPort.ts";
import { BudgetEnforcementPort } from "../e/ports/BudgetEnforcementPort.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import * as BoundedArtifactFinalizer from "./BoundedArtifactFinalizer.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import * as ExecutionRpc from "./ExecutionRpc.ts";
import * as FactoryTrustedScriptExecutor from "./FactoryTrustedScriptExecutor.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";
import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

export type ExecutionRpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/**
 * Single WS RPC gateway for all 5 Factory Execution Plane methods (`factory.execution.*`),
 * routed from `apps/server/src/ws.ts`.
 */
export class ExecutionRpcGateway extends Context.Service<
  ExecutionRpcGateway,
  {
    readonly getCorrelation: (
      input: FactoryExecutionGetCorrelationInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCorrelationResult, FactoryExecutionError>;
    readonly getCandidateManifest: (
      input: FactoryExecutionGetCandidateManifestInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCandidateManifestResult, FactoryExecutionError>;
    readonly deliverMergedPr: (
      input: FactoryExecutionDeliverMergedPrInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionDeliverMergedPrResult, FactoryExecutionError>;
    readonly revertRun: (
      input: FactoryExecutionRevertRunInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionRevertRunResult, FactoryExecutionError>;
    readonly resumeApprovedRuns: (
      input: FactoryExecutionResumeApprovedRunsInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionResumeApprovedRunsResult, FactoryExecutionError>;
  }
>()("t3/factory/execution/ExecutionRuntime/ExecutionRpcGateway") {}

/**
 * Late-binding bridge so `DecisionRpc.decide` (in `B2Runtime`) can notify
 * `DurableApprovalResumeService` (in `ExecutionRuntime`) with zero circular layer dependencies.
 */
export class ApprovalWakeupBridge extends Context.Service<
  ApprovalWakeupBridge,
  {
    readonly setDelegate: (
      service: DurableApprovalResumeService.DurableApprovalResumeService["Service"],
    ) => void;
    readonly getDelegate: () =>
      | DurableApprovalResumeService.DurableApprovalResumeService["Service"]
      | null;
  }
>()("t3/factory/execution/ExecutionRuntime/ApprovalWakeupBridge") {}

export const makeApprovalWakeupBridgeLayer = (): Layer.Layer<ApprovalWakeupBridge> =>
  Layer.sync(ApprovalWakeupBridge, () => {
    let delegate: DurableApprovalResumeService.DurableApprovalResumeService["Service"] | null =
      null;
    return ApprovalWakeupBridge.of({
      setDelegate: (service) => {
        delegate = service;
      },
      getDelegate: () => delegate,
    });
  });

const readEnvFlag = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map((opt) => Option.getOrUndefined(opt) === "1"),
    Effect.orElseSucceed(() => false),
  );

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const unimplementedExecutionRpc = (method: string) =>
  Effect.fail(
    new FactoryExecutionError({
      reason: "unimplemented",
      message: `${method} is not wired yet.`,
    }),
  );

export const layerRpcStub: Layer.Layer<ExecutionRpcGateway> = Layer.succeed(
  ExecutionRpcGateway,
  ExecutionRpcGateway.of({
    getCorrelation: Effect.fn("ExecutionRpcGateway.getCorrelation")(() =>
      unimplementedExecutionRpc("factory.execution.getCorrelation"),
    ),
    getCandidateManifest: Effect.fn("ExecutionRpcGateway.getCandidateManifest")(() =>
      unimplementedExecutionRpc("factory.execution.getCandidateManifest"),
    ),
    deliverMergedPr: Effect.fn("ExecutionRpcGateway.deliverMergedPr")(() =>
      unimplementedExecutionRpc("factory.execution.deliverMergedPr"),
    ),
    revertRun: Effect.fn("ExecutionRpcGateway.revertRun")(() =>
      unimplementedExecutionRpc("factory.execution.revertRun"),
    ),
    resumeApprovedRuns: Effect.fn("ExecutionRpcGateway.resumeApprovedRuns")(() =>
      unimplementedExecutionRpc("factory.execution.resumeApprovedRuns"),
    ),
  }),
);

const mapExecutionRpcError = (err: ExecutionRpc.ExecutionRpcError): FactoryExecutionError =>
  new FactoryExecutionError({
    reason: err.reason,
    message: err.message,
  });

const PROVIDER_DRIVER_ALIASES: Readonly<
  Record<ProviderMeteredDispatcher.SupportedExecutionProvider, ReadonlyArray<string>>
> = {
  claude: ["claude", "claudeagent", "claude-agent", "anthropic"],
  codex: ["codex", "openai"],
  grok: ["grok", "xai", "opencode"],
  gemini: ["gemini", "google", "opencode"],
};

const selectProviderForFamily = (
  providers: ReadonlyArray<ServerProvider>,
  family: ProviderMeteredDispatcher.SupportedExecutionProvider,
  model: string,
): ServerProvider | undefined => {
  const aliases = PROVIDER_DRIVER_ALIASES[family];
  const enabled = providers.filter((provider) => provider.enabled);
  const direct = enabled.find((provider) => {
    const driver = provider.driver.toLowerCase();
    const instanceId = provider.instanceId.toLowerCase();
    return aliases.some((alias) => driver.includes(alias) || instanceId.includes(alias));
  });
  if (direct !== undefined) return direct;
  const modelLower = model.toLowerCase();
  return enabled.find((provider) =>
    provider.models.some((candidate) => candidate.slug.toLowerCase() === modelLower),
  );
};

/**
 * Fail-closed `AgentTurnTransportPort` used when `T3CODE_FACTORY_EXECUTION_ENABLED !== "1"`.
 */
const makeFailClosedAgentTurnTransport = (
  detail?: string,
): ProviderMeteredDispatcher.AgentTurnTransportPort["Service"] =>
  ProviderMeteredDispatcher.AgentTurnTransportPort.of({
    dispatchTurn: Effect.fn("ExecutionRuntime.FailClosedAgentTurnTransport.dispatchTurn")(
      (request) =>
        Effect.fail(
          new ProviderMeteredDispatcher.AgentTurnTransportError({
            reason: "provider_error",
            message:
              detail ??
              `Live agent turn execution is disabled (unimplemented) for provider "${request.providerFamily}" model "${request.model}". Set T3CODE_FACTORY_EXECUTION_ENABLED=1 to enable live execution.`,
          }),
        ),
    ),
  });

/**
 * Production `AgentTurnTransportPort` across `claude | codex | grok | gemini`;
 * fails closed (`unimplemented`) unless `T3CODE_FACTORY_EXECUTION_ENABLED === "1"` or `forceEnabled`.
 */
export const makeLiveAgentTurnTransportLayer = (options?: {
  readonly forceEnabled?: boolean;
}): Layer.Layer<ProviderMeteredDispatcher.AgentTurnTransportPort> =>
  Layer.effect(
    ProviderMeteredDispatcher.AgentTurnTransportPort,
    Effect.gen(function* () {
      const enabled =
        options?.forceEnabled ?? (yield* readEnvFlag("T3CODE_FACTORY_EXECUTION_ENABLED"));
      if (!enabled) {
        return makeFailClosedAgentTurnTransport();
      }
      const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
      const launchesOpt = yield* Effect.serviceOption(ThreadLaunch.ThreadLaunchService);
      const providersOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

      if (Option.isNone(threadsOpt) || Option.isNone(launchesOpt) || Option.isNone(providersOpt)) {
        return makeFailClosedAgentTurnTransport(
          "Live agent turn transport requires ThreadLaunchService, ThreadManagementService, and ProviderRegistry (unimplemented in standalone runtime).",
        );
      }

      const threads = threadsOpt.value;
      const launches = launchesOpt.value;
      const providers = providersOpt.value;

      return ProviderMeteredDispatcher.AgentTurnTransportPort.of({
        dispatchTurn: Effect.fn("ExecutionRuntime.AgentTurnTransport.dispatchTurn")(
          function* (request) {
            const hash = NodeCrypto.createHash("sha256")
              .update(
                `factory-exec:${request.dispatchId}:${request.correlationId}:${request.stepId}`,
              )
              .digest("hex");
            const deterministicId = `factory:${hash}`;
            const commandId = CommandId.make(deterministicId);
            const messageId = MessageId.make(deterministicId);
            const projectId = ProjectId.make(request.projectId);

            let threadId: ThreadId;
            let runId: RunId;

            if (request.threadId !== undefined && request.threadId !== null) {
              threadId = ThreadId.make(request.threadId);
              const sent = yield* threads
                .sendToThread({
                  projectId,
                  commandId,
                  threadId,
                  messageId,
                  text: request.prompt,
                  attachments: [],
                  mode: "queue",
                  createdBy: "system",
                  creationSource: "server",
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderMeteredDispatcher.AgentTurnTransportError({
                        reason: "provider_error",
                        message: `Failed continuing agent thread ${threadId}: ${String(cause)}`,
                        threadId,
                      }),
                  ),
                );
              runId = sent.run.id;
            } else {
              const allProviders = yield* providers.getProviders;
              const matchedProvider = selectProviderForFamily(
                allProviders,
                request.providerFamily,
                request.model,
              );
              if (matchedProvider === undefined) {
                return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "provider_error",
                  message: `No enabled provider instance found for family "${request.providerFamily}" (model "${request.model}").`,
                });
              }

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

              const launched = yield* launches
                .launch({
                  commandId,
                  threadId,
                  projectId,
                  title: `Factory ${request.role ?? request.stepId}`,
                  titleRenamed: true,
                  modelSelection: {
                    instanceId: matchedProvider.instanceId,
                    model: request.model,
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
                  Effect.mapError(
                    (cause) =>
                      new ProviderMeteredDispatcher.AgentTurnTransportError({
                        reason: "provider_error",
                        message: `Failed launching agent thread for ${request.providerFamily}/${request.model}: ${String(cause)}`,
                        threadId,
                      }),
                  ),
                );
              const launchedRun = launched.projection.runs.find(
                (candidate) => candidate.userMessageId === messageId,
              );
              if (launchedRun === undefined) {
                return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "provider_error",
                  message: `Agent thread ${launched.threadId} launched without an active run.`,
                  threadId: launched.threadId,
                });
              }
              threadId = launched.threadId;
              runId = launchedRun.id;
            }

            const interruptActiveTurn = (reason: string) =>
              threads
                .interruptThread({
                  projectId,
                  commandId: CommandId.make(
                    `factory-int:${hash.slice(0, 24)}:${NodeCrypto.randomUUID().slice(0, 8)}`,
                  ),
                  threadId,
                  runId,
                  reason,
                })
                .pipe(Effect.asVoid, Effect.ignore);

            const extractTurnUsageFromProviderTurns = (
              providerTurns: ReadonlyArray<{
                readonly turnTokenUsage?:
                  | {
                      readonly inputTokens?: number | undefined;
                      readonly outputTokens?: number | undefined;
                      readonly cachedInputTokens?: number | undefined;
                    }
                  | undefined;
                readonly tokenUsage?:
                  | {
                      readonly usedTokens: number;
                      readonly inputTokens?: number | undefined;
                      readonly outputTokens?: number | undefined;
                      readonly cachedInputTokens?: number | undefined;
                    }
                  | undefined;
              }>,
            ): ProviderMeteredDispatcher.TurnTokenUsage | undefined => {
              for (let i = providerTurns.length - 1; i >= 0; i -= 1) {
                const turn = providerTurns[i]!;
                const ttu = turn.turnTokenUsage;
                if (
                  ttu !== undefined &&
                  typeof ttu.inputTokens === "number" &&
                  typeof ttu.outputTokens === "number"
                ) {
                  return {
                    inputTokens: ttu.inputTokens,
                    outputTokens: ttu.outputTokens,
                    ...(typeof ttu.cachedInputTokens === "number"
                      ? { cachedInputTokens: ttu.cachedInputTokens }
                      : {}),
                  };
                }
                const tu = turn.tokenUsage;
                if (tu !== undefined) {
                  if (typeof tu.inputTokens === "number" && typeof tu.outputTokens === "number") {
                    return {
                      inputTokens: tu.inputTokens,
                      outputTokens: tu.outputTokens,
                      ...(typeof tu.cachedInputTokens === "number"
                        ? { cachedInputTokens: tu.cachedInputTokens }
                        : {}),
                    };
                  }
                  if (tu.usedTokens > 0) {
                    return {
                      inputTokens: tu.usedTokens,
                      outputTokens: 0,
                      ...(typeof tu.cachedInputTokens === "number"
                        ? { cachedInputTokens: tu.cachedInputTokens }
                        : {}),
                    };
                  }
                }
              }
              return undefined;
            };

            const waited = yield* threads
              .waitForThread({
                projectId,
                threadId,
                runId,
                timeoutMs: request.timeoutMs,
              })
              .pipe(
                Effect.onInterrupt(() =>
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

            const finalRun = waited.run;
            const records = yield* threads
              .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
                messageRoles: ["assistant"],
                messageRunIds: [finalRun.id],
                turnItemRunId: finalRun.id,
                turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
                providerTurnAttemptIds:
                  finalRun.activeAttemptId === null ? [] : [finalRun.activeAttemptId],
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed reading agent turn reply for ${finalRun.id}: ${String(cause)}`,
                      threadId,
                      turnId: finalRun.id,
                    }),
                ),
              );

            const extractedUsage = extractTurnUsageFromProviderTurns(records.providerTurns);

            if (finalRun.status !== "completed") {
              const status =
                finalRun.status === "failed" ? ("failed" as const) : ("interrupted" as const);
              return {
                threadId,
                turnId: finalRun.id,
                text: "",
                status,
                ...(extractedUsage !== undefined ? { usage: extractedUsage } : {}),
                errorMessage: `Agent turn ended with status "${finalRun.status}".`,
              };
            }

            const replyText = subagentResultForRun(records, finalRun).text;
            return {
              threadId,
              turnId: finalRun.id,
              text: replyText,
              status: "completed" as const,
              ...(extractedUsage !== undefined ? { usage: extractedUsage } : {}),
            };
          },
        ),
      });
    }),
  );

const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const runExecFile = (
  binary: string,
  args: ReadonlyArray<string>,
  cwd?: string,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string },
  { readonly message: string; readonly stderr: string }
> =>
  Effect.callback((resume) => {
    const child = NodeChildProcess.execFile(
      binary,
      [...args],
      {
        ...(cwd !== undefined ? { cwd } : {}),
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER_BYTES,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resume(
          Effect.fail({
            message: error.message,
            stderr: stderr ?? "",
          }),
        );
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

/**
 * Fail-closed `GitHubPrTransportPort` used when `T3CODE_FACTORY_GITHUB_PR_ENABLED !== "1"`.
 * Never falls back to `--no-verify` local force-merge.
 */
const makeFailClosedGitHubPrTransport = (
  detail?: string,
): GitHubPrDeliveryService.GitHubPrTransportPort["Service"] => {
  const msg =
    detail ??
    "GitHub PR transport is disabled (unimplemented). Set T3CODE_FACTORY_GITHUB_PR_ENABLED=1 to enable live git/gh PR delivery.";
  return GitHubPrDeliveryService.GitHubPrTransportPort.of({
    pushBranch: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.pushBranch")(() =>
      Effect.fail(
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "push_failed",
          message: msg,
        }),
      ),
    ),
    findPullRequests: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.findPullRequests")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "readback_failed",
            message: msg,
          }),
        ),
    ),
    createPullRequest: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.createPullRequest")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "create_failed",
            message: msg,
          }),
        ),
    ),
    mergePullRequest: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.mergePullRequest")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "merge_failed",
            message: msg,
          }),
        ),
    ),
  });
};

interface GhPrJsonRow {
  readonly number?: number;
  readonly url?: string;
  readonly state?: string;
  readonly baseRefName?: string;
  readonly headRefName?: string;
  readonly headRefOid?: string;
  readonly body?: string;
  readonly mergeCommit?: { readonly oid?: string } | null;
}

const mapGhState = (raw: string | undefined): "open" | "closed" | "merged" => {
  const upper = (raw ?? "").toUpperCase();
  if (upper === "MERGED") return "merged";
  if (upper === "CLOSED") return "closed";
  return "open";
};

/**
 * Production `GitHubPrTransportPort` bridging to `execFile("git", ...)` + `execFile("gh", ...)`.
 * Strictly enforces remote PR creation + `--match-head-commit` provider merge; NEVER local `--no-verify` merge.
 */
const makeLiveGitHubPrTransport = (): GitHubPrDeliveryService.GitHubPrTransportPort["Service"] =>
  GitHubPrDeliveryService.GitHubPrTransportPort.of({
    pushBranch: Effect.fn("ExecutionRuntime.GitHubPrTransport.pushBranch")(function* (input) {
      yield* runExecFile(
        "git",
        ["push", "--set-upstream", "origin", `${input.headSha}:refs/heads/${input.branchName}`],
        input.workspacePath,
      ).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "push_failed",
              message: `git push failed for ${input.branchName}: ${err.stderr || err.message}`,
            }),
        ),
      );
      return { pushed: true as const };
    }),

    findPullRequests: Effect.fn("ExecutionRuntime.GitHubPrTransport.findPullRequests")(
      function* (input) {
        const res = yield* runExecFile("gh", [
          "pr",
          "list",
          "--repo",
          input.repo,
          "--state",
          "all",
          "--base",
          input.baseBranch,
          "--head",
          input.headBranch,
          "--limit",
          "20",
          "--json",
          "number,url,state,baseRefName,headRefName,headRefOid,body,mergeCommit",
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                message: `gh pr list failed for ${input.repo} (${input.headBranch}): ${err.stderr || err.message}`,
              }),
          ),
        );

        const json = yield* decodeJsonUnknown(res.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr list JSON output: ${String(cause)}`,
              }),
          ),
        );
        const parsed: ReadonlyArray<GhPrJsonRow> = Array.isArray(json)
          ? (json as ReadonlyArray<GhPrJsonRow>)
          : [];

        const results: Array<GitHubPrDeliveryService.RemotePullRequestView> = [];
        for (const row of parsed) {
          if (typeof row.number !== "number" || typeof row.url !== "string") continue;
          const body = typeof row.body === "string" ? row.body : "";
          if (input.requestMarker.length > 0 && !body.includes(input.requestMarker)) {
            continue;
          }
          results.push({
            prNumber: row.number,
            prUrl: row.url,
            state: mapGhState(row.state),
            baseBranch: row.baseRefName ?? input.baseBranch,
            headBranch: row.headRefName ?? input.headBranch,
            headSha: row.headRefOid ?? "",
            body,
            mergeCommitSha: row.mergeCommit?.oid ?? null,
            mergeMethod: null,
          });
        }
        return results;
      },
    ),

    createPullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.createPullRequest")(
      function* (input) {
        const created = yield* runExecFile("gh", [
          "pr",
          "create",
          "--repo",
          input.repo,
          "--base",
          input.baseBranch,
          "--head",
          input.headBranch,
          "--title",
          input.title,
          "--body",
          input.body,
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "create_failed",
                message: `gh pr create failed for ${input.repo}: ${err.stderr || err.message}`,
              }),
          ),
        );

        const prUrl = created.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
        const viewRes = yield* runExecFile("gh", [
          "pr",
          "view",
          prUrl || input.headBranch,
          "--repo",
          input.repo,
          "--json",
          "number,url,state,baseRefName,headRefName,headRefOid,body,mergeCommit",
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                message: `gh pr view failed after create: ${err.stderr || err.message}`,
              }),
          ),
        );

        const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr view JSON output: ${String(cause)}`,
              }),
          ),
        );
        const row = (parsed !== null && typeof parsed === "object" ? parsed : {}) as GhPrJsonRow;

        if (typeof row.number !== "number" || typeof row.url !== "string") {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "gh pr view returned incomplete PR metadata.",
          });
        }

        return {
          prNumber: row.number,
          prUrl: row.url,
          state: mapGhState(row.state),
          baseBranch: row.baseRefName ?? input.baseBranch,
          headBranch: row.headRefName ?? input.headBranch,
          headSha: row.headRefOid ?? "",
          body: row.body ?? input.body,
          mergeCommitSha: row.mergeCommit?.oid ?? null,
          mergeMethod: null,
        };
      },
    ),

    mergePullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.mergePullRequest")(
      function* (input) {
        const methodFlag =
          input.mergeMethod === "squash"
            ? "--squash"
            : input.mergeMethod === "rebase"
              ? "--rebase"
              : "--merge";
        const args = [
          "pr",
          "merge",
          String(input.prNumber),
          "--repo",
          input.repo,
          methodFlag,
          "--match-head-commit",
          input.expectedHeadSha,
        ];
        if (input.commitTitle !== undefined && input.commitTitle.trim().length > 0) {
          args.push("--subject", input.commitTitle);
        }
        if (input.commitMessage !== undefined && input.commitMessage.trim().length > 0) {
          args.push("--body", input.commitMessage);
        }

        yield* runExecFile("gh", args).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "merge_failed",
                message: `gh pr merge #${input.prNumber} failed: ${err.stderr || err.message}`,
              }),
          ),
        );

        const viewRes = yield* runExecFile("gh", [
          "pr",
          "view",
          String(input.prNumber),
          "--repo",
          input.repo,
          "--json",
          "state,mergeCommit",
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                message: `gh pr view failed after merge #${input.prNumber}: ${err.stderr || err.message}`,
              }),
          ),
        );

        const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr view after merge: ${String(cause)}`,
              }),
          ),
        );
        const row = (parsed !== null && typeof parsed === "object" ? parsed : {}) as GhPrJsonRow;

        const mergeCommitSha = row.mergeCommit?.oid ?? "";
        if (mapGhState(row.state) !== "merged" || mergeCommitSha.length === 0) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: `PR #${input.prNumber} merge state could not be confirmed from GitHub readback.`,
          });
        }

        return {
          merged: true,
          mergeCommitSha,
          mergeMethod: input.mergeMethod,
        };
      },
    ),
  });

export interface ExecutionRuntimeOptions {
  readonly ledger?: ExecutionLedgerStore.ExecutionLedgerStoreOptions;
  readonly trustedScriptExecutor?: FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutorOptions;
  readonly approvalResume?: DurableApprovalResumeService.DurableApprovalResumeServiceOptions;
  readonly meteredDispatcher?: ProviderMeteredDispatcher.ProviderMeteredDispatcherOptions;
  readonly agentTurnTransport?: ProviderMeteredDispatcher.AgentTurnTransportPort["Service"];
  readonly githubPrTransport?: GitHubPrDeliveryService.GitHubPrTransportPort["Service"];
  /** Whether to run a non-blocking startup wakeup scan when `T3CODE_FACTORY=1` (default: true). */
  readonly startupResume?: boolean;
  /** Interval in ms for periodic live approval wakeup draining (default: 5000 when `startupResume !== false`; 0 disables). */
  readonly wakeupDrainIntervalMs?: number;
  /** Optional server-side project workspace resolver for `ExecutionRpc` (never client-supplied). */
  readonly executionRpc?: ExecutionRpc.ExecutionRpcOptions;
}

const forwardAmbientLedger = (options: ExecutionRuntimeOptions) =>
  options.ledger !== undefined
    ? ExecutionLedgerStore.layerWith(options.ledger)
    : Layer.unwrap(
        Effect.serviceOption(ExecutionLedgerStore.ExecutionLedgerStore).pipe(
          Effect.map((opt) =>
            Option.isSome(opt)
              ? Layer.succeed(ExecutionLedgerStore.ExecutionLedgerStore, opt.value)
              : ExecutionLedgerStore.layer,
          ),
        ),
      );

const forwardAmbientApprovalBridge = Layer.unwrap(
  Effect.serviceOption(ApprovalWakeupBridge).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ApprovalWakeupBridge, opt.value) : Layer.empty,
    ),
  ),
);

/**
 * Composes the full Factory Execution Plane runtime:
 * `ExecutionLedgerStore`, `WorktreeSessionCoordinator`, `FactoryTrustedScriptExecutor`,
 * `BoundedArtifactFinalizer`, `DurableApprovalResumeService`, `GitHubPrDeliveryService`,
 * `ApplicationRevertService`, `ProviderMeteredDispatcher`, `ExecutionRpc`, and `ExecutionRpcGateway`.
 */
export const layerWith = (
  options: ExecutionRuntimeOptions = {},
): Layer.Layer<
  | ExecutionLedgerStore.ExecutionLedgerStore
  | WorktreeSessionCoordinator.WorktreeSessionCoordinator
  | FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor
  | BoundedArtifactFinalizer.BoundedArtifactFinalizer
  | DurableApprovalResumeService.DurableApprovalResumeService
  | GitHubPrDeliveryService.GitHubPrDeliveryService
  | ApplicationRevertService.ApplicationRevertService
  | ProviderMeteredDispatcher.ProviderMeteredDispatcher
  | ExecutionRpc.ExecutionRpc
  | ExecutionRpcGateway,
  never,
  | SqlClient.SqlClient
  | ProjectRolePort
  | LeasePort
  | ArtifactStorePort
  | DecisionReadPort
  | VerdictPort
  | TrustedActionRegistryPort
  | WorkflowInterpreterPort
  | BudgetEnforcementPort
> => {
  const layerLedger = forwardAmbientLedger(options);

  const layerAgentTransport: Layer.Layer<ProviderMeteredDispatcher.AgentTurnTransportPort> =
    options.agentTurnTransport !== undefined
      ? Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, options.agentTurnTransport)
      : makeLiveAgentTurnTransportLayer();

  const layerGitHubTransport: Layer.Layer<GitHubPrDeliveryService.GitHubPrTransportPort> =
    options.githubPrTransport !== undefined
      ? Layer.succeed(GitHubPrDeliveryService.GitHubPrTransportPort, options.githubPrTransport)
      : Layer.effect(
          GitHubPrDeliveryService.GitHubPrTransportPort,
          readEnvFlag("T3CODE_FACTORY_GITHUB_PR_ENABLED").pipe(
            Effect.map((enabled) =>
              enabled ? makeLiveGitHubPrTransport() : makeFailClosedGitHubPrTransport(),
            ),
          ),
        );

  const layerWorktree = Layer.unwrap(
    Effect.serviceOption(WorktreeSessionCoordinator.WorktreeSessionCoordinator).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(WorktreeSessionCoordinator.WorktreeSessionCoordinator, opt.value)
          : WorktreeSessionCoordinator.layer.pipe(Layer.provide(layerLedger)),
      ),
    ),
  );

  const layerTrustedScript =
    options.trustedScriptExecutor !== undefined
      ? FactoryTrustedScriptExecutor.layerWith(options.trustedScriptExecutor)
      : Layer.unwrap(
          Effect.serviceOption(FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(
                    FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor,
                    opt.value,
                  )
                : FactoryTrustedScriptExecutor.layer,
            ),
          ),
        );

  const layerArtifactFinalizer = BoundedArtifactFinalizer.layer;

  const layerApprovalResume = DurableApprovalResumeService.layerWith(options.approvalResume).pipe(
    Layer.provide(layerLedger),
  );

  const layerPrDelivery = GitHubPrDeliveryService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerGitHubTransport)),
  );

  const layerRevert = ApplicationRevertService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerGitHubTransport)),
  );

  const layerMeteredDispatcher =
    options.meteredDispatcher !== undefined || options.agentTurnTransport !== undefined
      ? ProviderMeteredDispatcher.layerWith(options.meteredDispatcher).pipe(
          Layer.provide(Layer.mergeAll(layerLedger, layerAgentTransport)),
        )
      : Layer.unwrap(
          Effect.serviceOption(ProviderMeteredDispatcher.ProviderMeteredDispatcher).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(ProviderMeteredDispatcher.ProviderMeteredDispatcher, opt.value)
                : ProviderMeteredDispatcher.layer.pipe(
                    Layer.provide(Layer.mergeAll(layerLedger, layerAgentTransport)),
                  ),
            ),
          ),
        );

  const layerRpc = Layer.unwrap(
    Effect.gen(function* () {
      const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
      const rpcOptions: ExecutionRpc.ExecutionRpcOptions = {
        resolveProjectWorkspace: (projectId) =>
          resolveServerProjectWorkspaceBinding(projectId, sqlOpt),
        ...options.executionRpc,
      };
      return ExecutionRpc.layerWith(rpcOptions);
    }),
  ).pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerPrDelivery, layerRevert, layerApprovalResume)),
  );

  const layerGateway = Layer.effect(
    ExecutionRpcGateway,
    Effect.gen(function* () {
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      return ExecutionRpcGateway.of({
        getCorrelation: Effect.fn("ExecutionRpcGateway.getCorrelation")((input, session) =>
          rpc
            .getCorrelation(
              {
                ...(input.correlationId !== undefined
                  ? { correlationId: input.correlationId }
                  : {}),
                ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        getCandidateManifest: Effect.fn("ExecutionRpcGateway.getCandidateManifest")(
          (input, session) =>
            rpc
              .getCandidateManifest(
                {
                  ...(input.candidateId !== undefined ? { candidateId: input.candidateId } : {}),
                  ...(input.correlationId !== undefined
                    ? { correlationId: input.correlationId }
                    : {}),
                },
                session,
              )
              .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        deliverMergedPr: Effect.fn("ExecutionRpcGateway.deliverMergedPr")((input, session) =>
          rpc
            .deliverMergedPr(
              {
                correlationId: input.correlationId,
                ...(input.repo !== undefined ? { repo: input.repo } : {}),
                ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
                title: input.title,
                summary: input.summary,
                decisionId: input.decisionId,
                expectedHeadSha: input.expectedHeadSha,
                expectedBuildId: input.expectedBuildId,
                expectedIntentRevision: input.expectedIntentRevision,
                ...(input.mergeMethod !== undefined ? { mergeMethod: input.mergeMethod } : {}),
                ...(input.disallowExceptions !== undefined
                  ? { disallowExceptions: input.disallowExceptions }
                  : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        revertRun: Effect.fn("ExecutionRpcGateway.revertRun")((input, session) =>
          rpc
            .revertRun(
              {
                sourceCorrelationId: input.sourceCorrelationId,
                ...(input.repo !== undefined ? { repo: input.repo } : {}),
                ...(input.repoPath !== undefined ? { repoPath: input.repoPath } : {}),
                ...(input.worktreeRoot !== undefined ? { worktreeRoot: input.worktreeRoot } : {}),
                ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
                reason: input.reason,
                ...(input.sourceLandedShas !== undefined
                  ? { sourceLandedShas: input.sourceLandedShas }
                  : {}),
                ...(input.revertMergeMethod !== undefined
                  ? { revertMergeMethod: input.revertMergeMethod }
                  : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        resumeApprovedRuns: Effect.fn("ExecutionRpcGateway.resumeApprovedRuns")((input, session) =>
          rpc
            .resumeApprovedRuns(
              {
                projectId: input.projectId,
                ...(input.claimerId !== undefined ? { claimerId: input.claimerId } : {}),
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
      });
    }),
  ).pipe(Layer.provide(layerRpc));

  // Register live DurableApprovalResumeService on ApprovalWakeupBridge & run non-blocking startup scan.
  const layerStartupAndBridge = Layer.effectDiscard(
    Effect.gen(function* () {
      const resumeService = yield* DurableApprovalResumeService.DurableApprovalResumeService;
      const bridgeOpt = yield* Effect.serviceOption(ApprovalWakeupBridge);
      if (Option.isSome(bridgeOpt)) {
        bridgeOpt.value.setDelegate(resumeService);
      }

      const factoryEnabled = yield* readEnvFlag("T3CODE_FACTORY");
      const shouldScan = options.startupResume !== false && factoryEnabled;
      if (shouldScan) {
        yield* Effect.forkScoped(
          resumeService.processPendingWakeups({ claimerId: "startup-resume-scan" }).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("factory.execution.startup-approval-resume-failed", { cause }),
            ),
          ),
        );

        // C-3: Periodic live wakeup drainer so approvals & transient failures recover without server restart.
        const drainIntervalMs = options.wakeupDrainIntervalMs ?? 5_000;
        if (drainIntervalMs > 0) {
          yield* Effect.forkScoped(
            Effect.repeat(
              resumeService.processPendingWakeups({ claimerId: "periodic-approval-drainer" }).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("factory.execution.periodic-approval-resume-failed", { cause }),
                ),
              ),
              Schedule.spaced(Duration.millis(drainIntervalMs)),
            ),
          );
        }
      }
    }),
  ).pipe(Layer.provide(Layer.mergeAll(layerApprovalResume, forwardAmbientApprovalBridge)));

  return Layer.mergeAll(
    layerLedger,
    layerWorktree,
    layerTrustedScript,
    layerArtifactFinalizer,
    layerApprovalResume,
    layerPrDelivery,
    layerRevert,
    layerMeteredDispatcher,
    layerRpc,
    layerGateway,
    layerStartupAndBridge,
  );
};

export const layer = layerWith();
