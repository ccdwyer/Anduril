// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/crypto/fs/path to verify digests and spawn non-shell trusted actions.
import { scriptPath, toolLookup } from "../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryAuthoringError, type TrustedActionId } from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SlotId } from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { LeasePort } from "../fleet/leases/LeasePort.ts";
import type { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { TrustedActionRegistryPort } from "../authoring/registry/TrustedActionRegistryPort.ts";
import type { TrustedActionHandler } from "../interpreter/ControlFlowExecutor.ts";
import {
  type ExecutionCorrelationRecord,
  type ExecutionLedgerStore,
  isExecutionStopped,
  matchesWorkflowDefinition,
} from "./ExecutionLedgerStore.ts";
import {
  LOCAL_COORDINATOR_PAUSED,
  LOCAL_COORDINATOR_WORKER_ID,
  ensureLocalCoordinator,
} from "./LocalCoordinatorWorker.ts";
import { DispatchHold } from "./ProviderMeteredDispatcher.ts";
import { StepFailed } from "../interpreter/ControlFlowExecutor.ts";

/** Hard output cap per stream (64 KiB). */
export const MAX_TRUSTED_SCRIPT_OUTPUT_BYTES = 65_536;
const DEFAULT_TRUSTED_SCRIPT_TIMEOUT_MS = 120_000;

export class TrustedScriptExecutionError extends Schema.TaggedError<TrustedScriptExecutionError>()(
  "TrustedScriptExecutionError",
  {
    reason: Schema.Literals([
      "verification_failed",
      "version_mismatch",
      "path_escape",
      "spawn_failed",
      "nonzero_exit",
      "timed_out",
      "cancelled",
    ]),
    message: Schema.String,
    exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
    stdout: Schema.optional(Schema.String),
    stderr: Schema.optional(Schema.String),
  },
) {}

export interface ExecuteTrustedScriptInput {
  readonly beforeLaunch?: Effect.Effect<void, TrustedScriptExecutionError | FactoryAuthoringError>;
  readonly actionId: TrustedActionId;
  readonly version: number;
  readonly contentSha256: Sha256Hex;
  readonly workspaceRoot: string;
  readonly cwdRelPath?: string;
  readonly args?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly envMetadata?: Readonly<Record<string, string>>;
}

export interface ExecuteTrustedScriptResult {
  readonly actionId: TrustedActionId;
  readonly version: number;
  readonly contentSha256: Sha256Hex;
  readonly resolvedExecutablePath: string;
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly durationMs: number;
}

export interface FactoryTrustedScriptExecutorOptions {
  readonly defaultTimeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface InterpreterTrustedActionHookOptions {
  readonly ledger?: ExecutionLedgerStore["Service"];
  readonly leasePort?: LeasePort["Service"];
  readonly workerRegistry?: WorkerRegistryPort["Service"];
  readonly resolveWorkspaceRoot: (runId: string, projectId: string) => Effect.Effect<string | null>;
  readonly verifyWorkspaceAccess: (binding: ExecutionCorrelationRecord) => Effect.Effect<boolean>;
  readonly defaultTimeoutMs?: number;
}

export class FactoryTrustedScriptExecutor extends Context.Service<
  FactoryTrustedScriptExecutor,
  {
    readonly executeTrustedAction: (
      input: ExecuteTrustedScriptInput,
    ) => Effect.Effect<
      ExecuteTrustedScriptResult,
      TrustedScriptExecutionError | FactoryAuthoringError
    >;
    readonly makeInterpreterTrustedActionHook: (
      options: InterpreterTrustedActionHookOptions,
    ) => TrustedActionHandler;
  }
>()("t3/factory/execution/FactoryTrustedScriptExecutor") {}

const isTrustedScriptError = Schema.is(TrustedScriptExecutionError);

const resolveVerifiedExecutable = (input: {
  readonly workspaceRoot: string;
  readonly scriptRelPath: string;
  readonly expectedSha256: string;
  readonly cwdRelPath?: string;
}): Effect.Effect<
  { readonly realWorkspaceRoot: string; readonly realScriptPath: string; readonly realCwd: string },
  TrustedScriptExecutionError
> =>
  Effect.try({
    try: () => {
      const realWorkspaceRoot = NodeFS.realpathSync(NodePath.resolve(input.workspaceRoot));
      const candidateScript = NodePath.resolve(realWorkspaceRoot, input.scriptRelPath);
      if (
        candidateScript === realWorkspaceRoot ||
        !candidateScript.startsWith(`${realWorkspaceRoot}${NodePath.sep}`)
      ) {
        throw new TrustedScriptExecutionError({
          reason: "path_escape",
          message: `Trusted script path "${input.scriptRelPath}" escapes workspaceRoot.`,
        });
      }
      if (!NodeFS.existsSync(candidateScript)) {
        throw new TrustedScriptExecutionError({
          reason: "verification_failed",
          message: `Trusted script "${input.scriptRelPath}" does not exist on disk.`,
        });
      }
      const realScriptPath = NodeFS.realpathSync(candidateScript);
      if (!realScriptPath.startsWith(`${realWorkspaceRoot}${NodePath.sep}`)) {
        throw new TrustedScriptExecutionError({
          reason: "path_escape",
          message: `Trusted script symlink "${input.scriptRelPath}" escapes workspaceRoot.`,
        });
      }
      const stat = NodeFS.statSync(realScriptPath);
      if (!stat.isFile()) {
        throw new TrustedScriptExecutionError({
          reason: "verification_failed",
          message: `Trusted script "${input.scriptRelPath}" is not a regular file.`,
        });
      }
      const bytes = NodeFS.readFileSync(realScriptPath);
      const actualSha = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      if (actualSha !== input.expectedSha256) {
        throw new TrustedScriptExecutionError({
          reason: "verification_failed",
          message: `Trusted script SHA-256 mismatch at "${input.scriptRelPath}" (expected ${input.expectedSha256}, actual ${actualSha}).`,
        });
      }

      let realCwd = realWorkspaceRoot;
      if (input.cwdRelPath !== undefined && input.cwdRelPath.trim().length > 0) {
        const candidateCwd = NodePath.resolve(realWorkspaceRoot, input.cwdRelPath);
        if (
          candidateCwd !== realWorkspaceRoot &&
          !candidateCwd.startsWith(`${realWorkspaceRoot}${NodePath.sep}`)
        ) {
          throw new TrustedScriptExecutionError({
            reason: "path_escape",
            message: `Trusted script cwd "${input.cwdRelPath}" escapes workspaceRoot.`,
          });
        }
        const resolvedCwd = NodeFS.realpathSync(candidateCwd);
        if (
          resolvedCwd !== realWorkspaceRoot &&
          !resolvedCwd.startsWith(`${realWorkspaceRoot}${NodePath.sep}`)
        ) {
          throw new TrustedScriptExecutionError({
            reason: "path_escape",
            message: `Trusted script cwd symlink "${input.cwdRelPath}" escapes workspaceRoot.`,
          });
        }
        realCwd = resolvedCwd;
      }

      return { realWorkspaceRoot, realScriptPath, realCwd };
    },
    catch: (cause) =>
      isTrustedScriptError(cause)
        ? cause
        : new TrustedScriptExecutionError({
            reason: "verification_failed",
            message: `Failed verifying trusted script on disk: ${String(cause)}`,
          }),
  });

const buildScrubbedEnv = (
  workspace: string,
  realCwd: string,
  metadata?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    PATH: scriptPath(workspace),
    HOME: realCwd,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "C",
    LC_ALL: "C",
  };
  if (metadata !== undefined) {
    for (const [key, value] of Object.entries(metadata)) {
      if (/^FACTORY_[A-Z0-9_]+$/.test(key) && !value.includes("\0")) {
        env[key] = value;
      }
    }
  }
  return env;
};

const spawnVerifiedScript = (input: {
  readonly executablePath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}): Effect.Effect<
  {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly stdoutTruncated: boolean;
    readonly stderrTruncated: boolean;
    readonly timedOut: boolean;
  },
  TrustedScriptExecutionError
> =>
  Effect.callback((resume) => {
    let settled = false;
    let timedOut = false;
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    const child = NodeChildProcess.spawn(input.executablePath, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killChild = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
        // oxlint-disable-next-line effecttsgo/global-timers -- Raw child-process SIGKILL escalation timer inside Effect.callback.
        const killer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }, 500);
        killer.unref();
      }
    };

    // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Raw child-process timeout guard inside Effect.callback.
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= input.maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = input.maxOutputBytes - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= input.maxOutputBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = input.maxOutputBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(
        Effect.fail(
          new TrustedScriptExecutionError({
            reason: "spawn_failed",
            message: `Failed to spawn verified script "${input.executablePath}": ${err.message}`,
          }),
        ),
      );
    });

    child.once("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(
        Effect.succeed({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          stdoutTruncated,
          stderrTruncated,
          timedOut,
        }),
      );
    });

    return Effect.sync(() => {
      clearTimeout(timer);
      killChild();
    });
  });

const make = Effect.fn("FactoryTrustedScriptExecutor.make")(function* (
  options: FactoryTrustedScriptExecutorOptions = {},
) {
  const registry = yield* TrustedActionRegistryPort;
  const defaultTimeoutMs = Math.max(
    50,
    options.defaultTimeoutMs ?? DEFAULT_TRUSTED_SCRIPT_TIMEOUT_MS,
  );
  const maxOutputBytes = Math.max(
    1024,
    Math.min(
      MAX_TRUSTED_SCRIPT_OUTPUT_BYTES,
      options.maxOutputBytes ?? MAX_TRUSTED_SCRIPT_OUTPUT_BYTES,
    ),
  );

  const executeTrustedAction: FactoryTrustedScriptExecutor["Service"]["executeTrustedAction"] =
    Effect.fn("FactoryTrustedScriptExecutor.executeTrustedAction")(function* (input) {
      const startedAtMs = yield* Clock.currentTimeMillis;

      // 1. Verify pinned (actionId, contentSha256) in TrustedActionRegistryPort BEFORE spawning
      const descriptor = yield* registry.resolveVerified(input.actionId, input.contentSha256).pipe(
        Effect.mapError(
          (err) =>
            new TrustedScriptExecutionError({
              reason: "verification_failed",
              message: `TrustedActionRegistry refused "${input.actionId}": ${err.message}`,
            }),
        ),
      );

      if (descriptor.version !== input.version) {
        return yield* new TrustedScriptExecutionError({
          reason: "version_mismatch",
          message: `Trusted action "${input.actionId}" version mismatch: expected v${input.version}, registry has v${descriptor.version}.`,
        });
      }

      // 2. Verify executable realpath containment & on-disk SHA-256 directly before spawn
      const { realWorkspaceRoot, realScriptPath, realCwd } = yield* resolveVerifiedExecutable({
        workspaceRoot: input.workspaceRoot,
        scriptRelPath: descriptor.scriptRelPath,
        expectedSha256: descriptor.contentSha256,
        ...(input.cwdRelPath !== undefined ? { cwdRelPath: input.cwdRelPath } : {}),
      });

      const timeoutMs = Math.max(50, input.timeoutMs ?? defaultTimeoutMs);
      const env = yield* toolLookup(() =>
        buildScrubbedEnv(realWorkspaceRoot, realCwd, {
          ...input.envMetadata,
          FACTORY_ACTION_ID: descriptor.actionId,
          FACTORY_ACTION_VERSION: String(descriptor.version),
        }),
      ).pipe(
        Effect.mapError(
          (message) => new TrustedScriptExecutionError({ reason: "verification_failed", message }),
        ),
      );

      if (input.beforeLaunch) yield* input.beforeLaunch;
      const run = yield* spawnVerifiedScript({
        executablePath: realScriptPath,
        args: input.args ?? [],
        cwd: realCwd,
        env,
        timeoutMs,
        maxOutputBytes,
      });

      const endedAtMs = yield* Clock.currentTimeMillis;
      const durationMs = Math.max(0, endedAtMs - startedAtMs);

      if (run.timedOut) {
        return yield* new TrustedScriptExecutionError({
          reason: "timed_out",
          message: `Trusted action "${descriptor.actionId}@v${descriptor.version}" timed out after ${timeoutMs}ms.`,
          exitCode: run.exitCode,
          stdout: run.stdout,
          stderr: run.stderr,
        });
      }

      if (run.exitCode !== 0) {
        return yield* new TrustedScriptExecutionError({
          reason: "nonzero_exit",
          message: `Trusted action "${descriptor.actionId}@v${descriptor.version}" exited with code ${String(run.exitCode)}${run.signal ? ` (signal ${run.signal})` : ""}.`,
          exitCode: run.exitCode,
          stdout: run.stdout,
          stderr: run.stderr,
        });
      }

      return {
        actionId: descriptor.actionId,
        version: descriptor.version,
        contentSha256: descriptor.contentSha256,
        resolvedExecutablePath: realScriptPath,
        exitCode: 0 as const,
        stdout: run.stdout,
        stderr: run.stderr,
        stdoutTruncated: run.stdoutTruncated,
        stderrTruncated: run.stderrTruncated,
        durationMs,
      };
    });

  const makeInterpreterTrustedActionHook: FactoryTrustedScriptExecutor["Service"]["makeInterpreterTrustedActionHook"] =
    (hookOptions) => (context) =>
      Effect.gen(function* () {
        const { ledger, leasePort, workerRegistry, resolveWorkspaceRoot } = hookOptions;
        const {
          runId,
          node,
          definition: { projectId },
        } = context;
        const denied = () =>
          new FactoryAuthoringError({
            reason: "store",
            message: `workspace_not_leased: Refusing to execute trusted action "${context.node.trustedAction.actionId}" for run ${context.runId} without an active leased worktree workspace.`,
          });
        if (!ledger || !leasePort) return yield* denied();
        const readBinding = ledger
          .getCorrelationByInterpretedRun(runId)
          .pipe(Effect.mapError(denied));
        const binding = Option.getOrUndefined(yield* readBinding);
        const workspaceRoot = yield* resolveWorkspaceRoot(runId, projectId);
        if (
          !workspaceRoot?.trim() ||
          !binding ||
          binding.projectId !== projectId ||
          !matchesWorkflowDefinition(binding, context.definition) ||
          (context.requestId !== undefined && binding.requestId !== context.requestId) ||
          binding.workspacePath !== workspaceRoot ||
          isExecutionStopped(binding.status)
        )
          return yield* denied();

        const ext = (context.node.extensions ?? {}) as Record<string, unknown>;
        const fixedArgs = Array.isArray(ext.args)
          ? ext.args.filter((arg): arg is string => typeof arg === "string")
          : [];
        const cwdRelPath = typeof ext.cwdRelPath === "string" ? ext.cwdRelPath : undefined;
        const timeoutMs =
          context.node.budget?.maxDurationMs ?? hookOptions.defaultTimeoutMs ?? defaultTimeoutMs;

        const workerId = LOCAL_COORDINATOR_WORKER_ID;
        const poolKind = node.requiredPool ?? "headless";
        const ttlMs = timeoutMs + 60_000;
        if (workerRegistry) {
          const local = yield* ensureLocalCoordinator(workerRegistry).pipe(Effect.mapError(denied));
          if (local?.status === "draining")
            return yield* new FactoryAuthoringError({
              reason: "store",
              message: LOCAL_COORDINATOR_PAUSED,
            });
        }
        const lease = yield* Effect.acquireRelease(
          leasePort
            .acquire({
              projectId,
              requestId: FactoryRequestId.make(binding.requestId),
              runId,
              stepId: FactoryStepId.make(node.nodeId),
              attemptId: FactoryAttemptId.make(`${runId}:${node.nodeId}`),
              workerId,
              poolKind,
              slotId: SlotId.make(
                poolKind === "interactive"
                  ? `${workerId}:interactive:1`
                  : `slot:local:${runId}:${node.nodeId}`,
              ),
              slotPolicy: "exclusive",
              emitterId: FactoryEmitterId.make(`emitter:local:${workerId}`),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs,
            })
            .pipe(Effect.mapError(denied)),
          (owned) => leasePort.release(owned).pipe(Effect.ignore),
        );
        const verifyWorkspace = Effect.gen(function* () {
          if ((yield* resolveWorkspaceRoot(runId, projectId)) !== workspaceRoot)
            return yield* denied();
        });
        const verifyAuthority = Effect.gen(function* () {
          if (workerRegistry || node.requiredCapabilities?.length || poolKind === "interactive") {
            const worker =
              workerRegistry &&
              Option.getOrUndefined(
                yield* workerRegistry.getWorker(workerId).pipe(Effect.mapError(denied)),
              );
            if (
              !worker ||
              worker.blockedPools?.includes(poolKind) ||
              !(poolKind === "interactive"
                ? worker.interactiveSlotsTotal
                : worker.headlessSlotsTotal) ||
              node.requiredCapabilities?.some((cap) => !worker.capabilities.includes(cap))
            )
              return yield* denied();
          }
          const current = Option.getOrUndefined(yield* readBinding);
          if (
            current?.correlationId !== binding.correlationId ||
            isExecutionStopped(current.status) ||
            current.projectId !== binding.projectId ||
            current.requestId !== binding.requestId ||
            current.outerRunId !== binding.outerRunId ||
            current.pmActorId !== binding.pmActorId ||
            current.pmThreadId !== binding.pmThreadId ||
            current.intentRevision !== binding.intentRevision ||
            current.workflowId !== binding.workflowId ||
            current.workflowVersion !== binding.workflowVersion ||
            current.workflowDigest !== binding.workflowDigest ||
            current.criteriaHash !== binding.criteriaHash ||
            current.specId !== binding.specId ||
            current.repo !== binding.repo ||
            current.repoPath !== binding.repoPath ||
            current.worktreeRoot !== binding.worktreeRoot ||
            current.baseBranch !== binding.baseBranch ||
            current.baseSha !== binding.baseSha ||
            current.prBranch !== binding.prBranch ||
            current.workspacePath !== workspaceRoot ||
            !(yield* hookOptions.verifyWorkspaceAccess(current)) ||
            !(yield* leasePort.verifyActiveFence(lease).pipe(Effect.mapError(denied))).valid
          )
            return yield* denied();
        });
        const verify = verifyWorkspace.pipe(Effect.andThen(verifyAuthority));
        const heartbeat = Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep(
              Math.max(
                1,
                Math.min(10_000, Math.floor((lease.expiresAtMs - lease.acquiredAtMs) / 3)),
              ),
            );
            yield* verify;
            yield* leasePort.renew({ ...lease, extendTtlMs: ttlMs }).pipe(Effect.mapError(denied));
          }),
        );
        // Builds first: a project that is off and frozen fails for good rather than waiting.
        const verifyLaunch = ledger.verifyBuilds(context.definition.projectId).pipe(
          Effect.andThen(ledger.verifyNewWork),
          Effect.mapError(({ reason, message }) =>
            reason === "frozen"
              ? new DispatchHold({ reason: "store", message, dispatchHold: reason })
              : reason === "builds_disabled"
                ? new StepFailed({ reason: "builds_disabled", message })
                : new FactoryAuthoringError({ reason: "store", message }),
          ),
          Effect.andThen(verifyAuthority),
        );
        const result = yield* executeTrustedAction({
          beforeLaunch: verifyWorkspace.pipe(
            Effect.andThen(context.writeLocalReceipt?.(verifyLaunch) ?? verifyLaunch),
          ),
          actionId: context.node.trustedAction.actionId,
          version: context.node.trustedAction.version,
          contentSha256: context.node.trustedAction.contentSha256,
          workspaceRoot,
          ...(cwdRelPath !== undefined ? { cwdRelPath } : {}),
          args: fixedArgs,
          timeoutMs,
          envMetadata: {
            FACTORY_RUN_ID: context.runId,
            FACTORY_NODE_ID: context.node.nodeId,
          },
        }).pipe(
          Effect.mapError((err) =>
            err._tag === "FactoryAuthoringError"
              ? err
              : new FactoryAuthoringError({
                  reason:
                    err.reason === "verification_failed" ||
                    err.reason === "version_mismatch" ||
                    err.reason === "path_escape"
                      ? "trusted_action_mismatch"
                      : "store",
                  message: err.message,
                }),
          ),
          Effect.raceFirst(heartbeat),
        );
        const receipt = {
          output: {
            actionId: result.actionId,
            version: result.version,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
          },
          turnsUsed: 0,
          durationMs: result.durationMs,
          costUsd: 0,
        };
        yield* verifyWorkspace;
        yield* context.writeLocalReceipt?.(verifyAuthority, receipt) ?? verifyAuthority;
        return receipt;
      }).pipe(Effect.scoped);

  return FactoryTrustedScriptExecutor.of({
    executeTrustedAction,
    makeInterpreterTrustedActionHook,
  });
});

export const layerWith = (
  options: FactoryTrustedScriptExecutorOptions = {},
): Layer.Layer<FactoryTrustedScriptExecutor, never, TrustedActionRegistryPort> =>
  Layer.effect(FactoryTrustedScriptExecutor, make(options));

export const layer: Layer.Layer<FactoryTrustedScriptExecutor, never, TrustedActionRegistryPort> =
  layerWith();
