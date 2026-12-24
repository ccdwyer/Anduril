// oxlint-disable effecttsgo/node-builtin-import -- Pin committed Git objects with bounded, non-shell reads.
import { resolveGit, gitEnvironment } from "../verification/TrustedTools.ts";
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { listRoutes } from "../fleet/checks/CheckRoutes.ts";
import { registeredCheckRefusal } from "../fleet/checks/TrustedChecks.ts";
import { StepFailed, type TrustedActionHandler } from "../interpreter/ControlFlowExecutor.ts";
import * as JobStore from "./JobStore.ts";
import {
  buildsCancellation,
  buildsConfirmedOff,
  buildsDecision,
  buildsOffMessage,
} from "../execution/BuildsSwitch.ts";
import { MAX_SERVED_FILE_BYTES, readRegularFile } from "./RegularFile.ts";
import { packRevision } from "./Snapshot.ts";
import { type PausedCheckRow, readPausedCheck, tryStep } from "./PausedChecks.ts";
import { CheckNotRunReason, JobSpec } from "./Protocol.ts";

const { projectId, actionId, version, contentSha256, capability } = JobSpec.fields;
const isRevision = Schema.is(JobSpec.fields.revision);
const isAuthoringError = Schema.is(FactoryAuthoringError);
const Pin = Schema.Struct({
  projectId,
  actionId,
  version,
  contentSha256,
  capability,
  syncFromCoordinator: Schema.optionalKey(Schema.Boolean),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Pin)), {
  onExcessProperty: "error",
});
const routeKey = (route: { readonly projectId: string; readonly actionId: string }) =>
  JSON.stringify([route.projectId, route.actionId]);

/** Whether the server setting routes this check. It wins over a route stored from the app. */
export const settingRoutes = Effect.fn("RemoteCheck.settingRoutes")(
  function* (projectId: string, actionId: string) {
    const key = routeKey({ projectId, actionId });
    return !!(yield* envPins)?.some((route) => routeKey(route) === key);
  },
  Effect.orElseSucceed(() => false),
);

const envPins = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider;
  const key = "T3CODE_FACTORY_REMOTE_CHECKS";
  const raw = yield* provider.load([key]);
  if (raw === undefined) {
    // Empty environment variables are not values in ConfigProvider.
    const root = yield* provider.load([]);
    const parent = yield* provider.load(["T3CODE", "FACTORY", "REMOTE"]);
    if (
      (root?._tag === "Record" && root.keys.has(key)) ||
      (parent?._tag === "Record" && parent.keys.has("CHECKS"))
    )
      return null;
    return [];
  }
  if (raw._tag !== "Value") return null;
  const entries = yield* decode(raw.value);
  const unique = new Set(entries.map(routeKey));
  return unique.size === entries.length ? entries : null;
}).pipe(Effect.orElseSucceed(() => null));
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(Pin));
// Env routes win for the same project and check. Unreadable stored routes refuse every check,
// so a routed check never quietly runs on This server instead.
const pins = Effect.fn("RemoteCheck.pins")(
  function* (stateSql: SqlClient.SqlClient) {
    const env = yield* envPins;
    if (!env) return null;
    const stored = yield* listRoutes().pipe(
      Effect.flatMap(decodeStored),
      Effect.provideService(SqlClient.SqlClient, stateSql),
    );
    const taken = new Set(env.map(routeKey));
    return [...env, ...stored.filter((route) => !taken.has(routeKey(route)))];
  },
  Effect.orElseSucceed(() => null),
);

const registeredChecks = Effect.fn("RemoteCheck.registeredChecks")(function* (
  project: string,
  capabilities?: readonly string[],
) {
  const routes = yield* pins(yield* SqlClient.SqlClient);
  if (!routes) return { checks: [], reason: "invalid_routes" as const };
  const candidates = routes.filter(
    (route) =>
      route.projectId === project &&
      route.actionId !== "review.codex" &&
      route.actionId !== "build.codex",
  );
  if (!candidates.length) return { checks: [], reason: "no_routes" as const };
  const eligible = candidates.filter(
    (route) => !capabilities || capabilities.includes(route.capability),
  );
  if (!eligible.length) return { checks: [], reason: "missing_capability" as const };
  const sql = yield* SqlClient.SqlClient;
  const actions = yield* sql<{
    readonly action_id: string;
    readonly version: number;
    readonly content_sha256: string;
    readonly script_rel_path: string;
    readonly workspace_dir: string | null;
  }>`SELECT action_id, version, content_sha256, script_rel_path, workspace_dir FROM factory_trusted_actions
      WHERE action_id IN ${sql.in(eligible.map((route) => route.actionId))}`;
  const checks = eligible.flatMap((route) => {
    const { projectId, actionId, version, contentSha256, capability } = route;
    const match = actions.find(
      (action) =>
        action.action_id === actionId &&
        action.version === version &&
        action.content_sha256 === contentSha256,
    );
    return match
      ? [
          {
            projectId,
            actionId,
            version,
            contentSha256,
            capability,
            scriptRelPath: match.script_rel_path,
            syncFromCoordinator: route.syncFromCoordinator === true,
            rooted: match.workspace_dir !== null,
            workspaceDir: match.workspace_dir,
          },
        ]
      : [];
  });
  const pending = eligible
    .filter((route) => !checks.some((check) => check.actionId === route.actionId))
    .map(({ actionId, version, contentSha256 }) => ({ actionId, version, contentSha256 }));
  if (checks.length) return { checks, pending };
  return { checks, reason: "not_registered" as const, pending };
});

export const suggestedChecks = Effect.fn("RemoteCheck.suggestedChecks")(function* (
  project: string,
  capabilities: readonly string[],
) {
  const result = yield* registeredChecks(project, capabilities);
  if (result.reason) return { checks: [], reason: result.reason };
  return {
    checks: result.checks.map(
      ({ capability: _capability, rooted: _rooted, workspaceDir: _dir, ...check }) => check,
    ),
  };
});

export const checkSetup = Effect.fn("RemoteCheck.checkSetup")(function* (project: string) {
  const result = yield* registeredChecks(project);
  if (result.reason === "not_registered") return { reason: result.reason, pending: result.pending };
  if (result.reason && result.reason !== "missing_capability") return { reason: result.reason };
  const reregister = result.checks
    .filter((check) => !check.rooted)
    .map(({ actionId, contentSha256 }) => ({ actionId, contentSha256 }));
  return {
    capabilities: [...new Set(result.checks.map((check) => check.capability))],
    ...(reregister.length ? { reregister } : {}),
    ...(result.pending?.length ? { pending: result.pending } : {}),
  };
});

type Workspace = {
  readonly workspacePath: string;
  readonly baseSha: string;
  readonly requestId: string;
};
const refuse = (message: string) => new FactoryAuthoringError({ reason: "store", message });
const indeterminateReasons = {
  snapshot_integrity:
    "the project snapshot failed its integrity check. The server owner should check the server’s checkout of this revision and the worker’s Git and free disk space. Retrying this step will not help. Start a new run.",
  snapshot_too_large:
    "the project snapshot would check out more than 256 MiB. This check cannot pass as set up, so retrying or starting a new run will not help. The server owner should use a provisioned repository or shrink the tree.",
  snapshot_missing:
    "the coordinator staged no snapshot for this job because its route does not send one, while the worker’s action expects one. The server owner can turn on Send this server’s snapshot of each revision for this check in Connections → Workers, or remove syncFrom from the worker’s manifest. Retrying this step will not help. Start a new run after that.",
};
const notRunReasons = {
  check_changed: () =>
    "the check’s file there is missing, changed or can’t be read. Restore it, or remove the worker and add it again.",
  source_unavailable: () =>
    "that computer could not get this version of the project. Check its Git, its access to the repository and its free disk space.",
  source_refused: () =>
    "this version of the project contains a special file, or a link that does not lead to something inside it. A worker does not run those. Remove it from the project.",
  worker_problem: () =>
    "that computer could not prepare the check. Check its free disk space and permissions. It may also have taken too long.",
  check_not_started: (program?: string) =>
    `that computer could not start it. ${program ? `The program its first line names, “${program}”,` : "The program its first line names"} may be missing there, or the check’s file is for another kind of computer.`,
  check_tool_missing: (program?: string) =>
    `it stopped because ${program ? `“${program}”` : "a program it needs"} was not found or could not be run. It may be missing on that computer, or this change may have removed it from the project.`,
};
const names = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
const dispatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ dispatch: Schema.optionalKey(Schema.String) })),
);
// Names the workers a project's check could have gone to, so the owner knows what to change.
const unclaimedReason = (
  stateSql: SqlClient.SqlClient,
  projectId: string,
  capability: string,
  next: string,
) =>
  stateSql<{
    readonly host_name: string;
    readonly status: string;
    readonly labels_json: string;
    readonly allowed_project_ids_json: string | null;
    readonly capabilities_json: string;
    readonly headless_slots_total: number;
  }>`SELECT host_name, status, labels_json, allowed_project_ids_json, capabilities_json,
    headless_slots_total FROM factory_fleet_workers WHERE status <> 'revoked' ORDER BY host_name`.pipe(
    Effect.map((rows) => {
      const able = rows.filter(
        (row) =>
          row.headless_slots_total > 0 &&
          Option.exists(dispatch(row.labels_json), (l) => l.dispatch === "distributed") &&
          Option.exists(names(row.allowed_project_ids_json), (ids) => ids.includes(projectId)) &&
          Option.exists(names(row.capabilities_json), (caps) => caps.includes(capability)),
      );
      const ready = able.filter((row) => row.status === "active");
      if (!able.length)
        return `no worker for this project offers the “${capability}” capability. Add one in Connections → Workers, then ${next}.`;
      if (!ready.length)
        return `${able.map((row) => `${row.host_name} is ${row.status === "draining" ? "paused" : row.status}`).join(", ")}. Resume a worker or add one in Connections → Workers, then ${next}.`;
      return `${ready.map((row) => row.host_name).join(", ")} did not take it. Check that the worker is running and that its approved checks include this one, then ${next}.`;
    }),
  );
const hostName = (stateSql: SqlClient.SqlClient, workerId: string | null) =>
  stateSql<{ readonly host_name: string }>`SELECT host_name
    FROM factory_fleet_workers WHERE worker_id = ${workerId}`.pipe(
    Effect.map(([row]) => row?.host_name ?? workerId ?? "a worker"),
    Effect.orElseSucceed(() => workerId ?? "a worker"),
  );
const lostReason = (stateSql: SqlClient.SqlClient, workerId: string) =>
  stateSql<{ readonly host_name: string; readonly status: string }>`SELECT host_name, status
    FROM factory_fleet_workers WHERE worker_id = ${workerId}`.pipe(
    Effect.map(([row]) =>
      row?.status === "revoked"
        ? `${row.host_name} was removed while it ran this check. Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.`
        : `${row?.host_name ?? workerId} stopped responding while it ran this check. Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.`,
    ),
  );
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
/** The job of one try. The first keeps the id and step every earlier version used. */
export const checkJob = (runId: string, nodeId: string, attempt: number) => ({
  jobId: sha256(JSON.stringify(attempt === 1 ? [runId, nodeId] : [runId, nodeId, attempt])),
  stepId: tryStep(nodeId, attempt),
});

/** Nothing ran, so nothing was judged. Only a worker check can say this, and only of its own job. */
export class CheckDidNotRun extends StepFailed.extend<CheckDidNotRun>("CheckDidNotRun")({
  revision: Schema.String,
  hostName: Schema.NullOr(Schema.String),
  /** Why no computer took a check that was run again. The message says it for a build that ended. */
  note: Schema.NullOr(Schema.String),
  notRun: Schema.NullOr(
    Schema.Struct({ reason: CheckNotRunReason, program: Schema.optionalKey(Schema.String) }),
  ),
}) {}
const sha256 = (value: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

// The project checkout's own Git config is not trusted: no lazy fetch from a partial clone, no
// transport (per-protocol keys outrank protocol.allow, so each is set), no credential helper or ssh.
const offlineGit = {
  ...gitEnvironment,
  GIT_PROTOCOL_FROM_USER: "0",
  GIT_ALLOW_PROTOCOL: "",
};
const gitLockdown = [
  "protocol.allow=never",
  ...["file", "ext", "ssh", "git", "http", "https"].map(
    (protocol) => `protocol.${protocol}.allow=never`,
  ),
  "credential.helper=",
  "core.sshCommand=",
].flatMap((setting) => ["-c", setting]);
const regularFileBytes = async (root: string, file: string) => {
  if ((await NodeFSP.realpath(file).catch(() => null)) !== file) return null;
  if (!file.startsWith(root + NodePath.sep)) return null;
  return readRegularFile(file);
};
const registeredBytes = (workspaceDir: string, scriptRelPath: string, digest: string) =>
  Effect.tryPromise({
    try: async () => {
      const root = await NodeFSP.realpath(workspaceDir).catch(() => null);
      if (!root) return null;
      const file = NodePath.resolve(root, scriptRelPath);
      if (!file.startsWith(root + NodePath.sep)) return null;
      const onDisk = await regularFileBytes(root, file);
      if (onDisk && sha256(onDisk) === digest) return onDisk;
      const { stdout } = await exec(
        resolveGit([root]),
        [
          "--no-replace-objects",
          "-c",
          "core.fsmonitor=false",
          ...gitLockdown,
          "cat-file",
          "blob",
          `HEAD:${scriptRelPath}`,
        ],
        {
          cwd: root,
          encoding: "buffer",
          maxBuffer: MAX_SERVED_FILE_BYTES,
          timeout: 10_000,
          env: offlineGit,
        },
      );
      return sha256(stdout) === digest ? stdout : null;
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

/**
 * The registered bytes of a check this worker is offered and that runs on the server's snapshot,
 * so a worker with no checkout of its own can install it. The digest is the one the owner registered.
 */
export const offeredScript = Effect.fn("RemoteCheck.offeredScript")(function* (
  project: string,
  capabilities: readonly string[],
  pin: { readonly actionId: string; readonly version: number; readonly contentSha256: string },
) {
  const result = yield* registeredChecks(project, capabilities);
  const check = result.checks.find(
    (candidate) =>
      candidate.actionId === pin.actionId &&
      candidate.version === pin.version &&
      candidate.contentSha256 === pin.contentSha256 &&
      candidate.syncFromCoordinator,
  );
  if (!check?.workspaceDir) return null;
  return yield* registeredBytes(check.workspaceDir, check.scriptRelPath, check.contentSha256);
});

const BUILD_CHANGED =
  "The request’s branch or files changed after this build, so the check can’t run again on the same version.";

const committedRevision = (workspace: Workspace, script: string, digest: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const git = async (...args: string[]) =>
        (
          await exec(
            resolveGit([workspace.workspacePath]),
            ["--no-replace-objects", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
            {
              cwd: workspace.workspacePath,
              signal,
              timeout: 10_000,
              encoding: "buffer",
              maxBuffer: 4 * 1024 * 1024,
              env: offlineGit,
            },
          )
        ).stdout;
      const head = async () =>
        (await git("rev-parse", "--verify", "HEAD^{commit}")).toString().trim();
      const revision = await head();
      if (!isRevision(workspace.baseSha)) return null;
      const descends = await git("merge-base", "--is-ancestor", workspace.baseSha, revision).then(
        () => true,
        (error: { readonly code?: unknown }) => {
          if (error.code === 1) return false;
          throw error;
        },
      );
      if (!descends) return null;
      const entry = (await git("ls-tree", "-z", revision, "--", script)).toString();
      const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
      if (!blob || sha256(await git("cat-file", "blob", blob)) !== digest) return null;
      const changes = await git(
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
      );
      return changes.length === 0 && (await head()) === revision ? revision : null;
    },
    catch: () => refuse("Remote check could not verify the leased Git revision."),
  });

/** Why a paused check can't run again on the build it belongs to, before anything is queued. */
export const rerunRefusal = Effect.fn("RemoteCheck.rerunRefusal")(function* (
  stateSql: SqlClient.SqlClient,
  check: PausedCheckRow,
) {
  const [step] = yield* stateSql<{
    readonly version: number;
    readonly content_sha256: string;
    readonly script: string | null;
    readonly workspace_path: string | null;
    readonly base_sha: string | null;
  }>`SELECT json_extract(n.value,'$.trustedAction.version') AS version,
      json_extract(n.value,'$.trustedAction.contentSha256') AS content_sha256,
      a.script_rel_path AS script,c.workspace_path,c.base_sha
    FROM factory_interpreter_runs r JOIN json_each(r.definition_snapshot_json,'$.nodes') n
    JOIN factory_execution_correlations c ON c.interpreted_run_id=r.run_id
    LEFT JOIN factory_trusted_actions a ON a.action_id=json_extract(n.value,'$.trustedAction.actionId')
      AND a.content_sha256=json_extract(n.value,'$.trustedAction.contentSha256')
      AND a.version=json_extract(n.value,'$.trustedAction.version')
    WHERE r.run_id=${check.run_id} AND json_extract(n.value,'$.nodeId')=${check.node_id}`;
  const routes = yield* pins(stateSql);
  if (!routes) return "unavailable" as const;
  // The check may go to other workers than before. Only the check itself must be the same.
  const pin = routes.find(
    (route) => route.projectId === check.project_id && route.actionId === check.action_id,
  );
  if (!step || !pin || pin.version !== step.version || pin.contentSha256 !== step.content_sha256)
    return "check_changed" as const;
  const moved = yield* registeredCheckRefusal(
    stateSql,
    check.project_id,
    check.action_id,
    step.content_sha256,
  );
  if (moved || !step.script) return "check_changed" as const;
  // Trying again helps only while the folder is there.
  if (!step.workspace_path || !step.base_sha || !NodeFS.existsSync(step.workspace_path))
    return "build_changed" as const;
  return yield* committedRevision(
    { workspacePath: step.workspace_path, baseSha: step.base_sha, requestId: check.request_id },
    step.script,
    step.content_sha256,
  ).pipe(
    Effect.match({
      onFailure: () => "unavailable" as const,
      onSuccess: (revision) => (revision === check.revision ? null : ("build_changed" as const)),
    }),
  );
});

export const makeRemoteCheckHandler =
  (options: {
    readonly local: TrustedActionHandler;
    readonly sql: SqlClient.SqlClient;
    /** The server state database holding trusted actions. The queue may be a different database. */
    readonly stateSql: SqlClient.SqlClient;
    readonly resolveWorkspace: (
      runId: string,
      projectId: string,
    ) => Effect.Effect<Workspace | null>;
  }): TrustedActionHandler =>
  (context) =>
    Effect.gen(function* () {
      const { node, definition, descriptor, runId } = context;
      const action = node.trustedAction;
      const configured = yield* pins(options.stateSql);
      if (!configured)
        return yield* refuse(`Invalid ${APP_ENV_PREFIX}FACTORY_REMOTE_CHECKS configuration.`);
      const pin = configured.find(
        (p) => p.projectId === definition.projectId && p.actionId === action.actionId,
      );
      // A restart can change routing. Never repeat an already dispatched check locally.
      const again = yield* readPausedCheck(options.stateSql, runId, node.nodeId);
      const attempt = again?.attempt ?? 1;
      const { jobId, stepId } = checkJob(runId, node.nodeId, attempt);
      if (!pin) {
        const previous =
          yield* options.sql`SELECT 1 FROM factory_distributed_jobs WHERE job_id=${jobId}`;
        // A press can name a job that was never queued. Its first try still went to a worker.
        if (again || previous.length)
          return yield* refuse("A prior remote check requires its original pin.");
        return yield* options.local(context);
      }
      const ext = node.extensions ?? {};
      if (
        pin.contentSha256 !== action.contentSha256 ||
        pin.version !== action.version ||
        descriptor.actionId !== pin.actionId ||
        descriptor.version !== pin.version ||
        descriptor.contentSha256 !== pin.contentSha256 ||
        (ext.args !== undefined && (!Array.isArray(ext.args) || ext.args.length !== 0)) ||
        ext.cwdRelPath !== undefined
      )
        return yield* new FactoryAuthoringError({
          reason: "trusted_action_mismatch",
          message:
            "Remote check requires the exact approved action, no arguments and the repository root.",
        });
      const moved = yield* registeredCheckRefusal(
        options.stateSql,
        definition.projectId,
        pin.actionId,
        pin.contentSha256,
      );
      if (moved) return yield* refuse(moved);
      const workspace = yield* options.resolveWorkspace(runId, definition.projectId);
      if (
        !workspace ||
        (context.requestId !== undefined && workspace.requestId !== context.requestId)
      )
        return yield* refuse("Remote check requires a leased workspace.");
      const revision = yield* committedRevision(
        workspace,
        descriptor.scriptRelPath,
        pin.contentSha256,
      );
      if (!revision)
        return yield* refuse("Remote check requires a clean commit with the approved script.");
      if (again && again.revision !== revision) return yield* refuse(BUILD_CHANGED);
      const timeoutMs = node.budget?.maxDurationMs ?? 120_000;
      const { syncFromCoordinator, ...identity } = pin;
      const spec = {
        ...identity,
        jobId,
        requestId: workspace.requestId,
        runId,
        stepId,
        revision,
        timeoutMs,
      };
      const replayed = yield* JobStore.replay(spec, syncFromCoordinator === true);
      const snapshot =
        syncFromCoordinator && !replayed
          ? yield* packRevision(workspace.workspacePath, revision).pipe(
              Effect.mapError((e) => refuse(e.message)),
            )
          : undefined;
      const verifyWorkspace = Effect.gen(function* () {
        const current = yield* options.resolveWorkspace(runId, definition.projectId);
        if (
          !current ||
          current.requestId !== workspace.requestId ||
          current.workspacePath !== workspace.workspacePath ||
          current.baseSha !== workspace.baseSha
        )
          return yield* refuse("Remote check requires a leased workspace.");
      });
      // A replayed job already ran; a new one waits for builds, checked again after staging.
      // Only a confirmed off is final; a switch that couldn't be read refuses for now.
      const verifyBuilds = buildsDecision(options.stateSql, definition.projectId).pipe(
        Effect.flatMap((off) =>
          buildsConfirmedOff(off)
            ? Effect.fail(
                new StepFailed({ reason: "builds_disabled", message: buildsOffMessage(off) }),
              )
            : off
              ? Effect.fail(refuse(buildsOffMessage(off)))
              : Effect.void,
        ),
      );
      yield* verifyWorkspace;
      if (!replayed) yield* verifyBuilds;
      let view =
        replayed ??
        (yield* JobStore.enqueue(spec, snapshot, Effect.andThen(verifyWorkspace, verifyBuilds)));
      // Interruption detaches the waiter. A checkpoint restart resumes this same job and deadline.
      const deadline = view.createdAtMs + timeoutMs;
      while (view.state === "queued" || view.state === "running") {
        // Status enforces the deadline on the queue clock, which can differ from this host's.
        yield* Effect.sleep(500);
        const next = yield* JobStore.status(jobId);
        if (!next) return yield* refuse("Remote check disappeared.");
        view = next;
      }
      // Cancelled because builds went off: final with the reason, even if they are back on now.
      if (view.state === "cancelled") {
        const recorded = yield* buildsCancellation(options.stateSql, jobId).pipe(
          Effect.orElseSucceed(() => null),
        );
        const cancelled =
          recorded ?? (yield* buildsDecision(options.stateSql, definition.projectId));
        if (buildsConfirmedOff(cancelled))
          return yield* new StepFailed({
            reason: "builds_disabled",
            message: buildsOffMessage(cancelled),
          });
      }
      if (
        view.state !== "passed" ||
        !view.receipt?.ok ||
        view.receipt.exitCode !== 0 ||
        view.updatedAtMs > deadline
      ) {
        const workerId = view.workerId;
        if (view.checkNotRun) {
          const { reason, program } = view.checkNotRun;
          const host = yield* hostName(options.stateSql, workerId);
          return yield* new CheckDidNotRun({
            reason: "store",
            revision,
            hostName: host,
            notRun: view.checkNotRun,
            note: null,
            message: `Check “${pin.actionId}” did not run on ${host}: ${notRunReasons[reason](program)} The code was not judged. Fix this, or pause that worker in Connections → Workers so another one takes the check. Then start a new run.`,
          });
        }
        if (view.state === "failed" && view.receipt) {
          const { exitCode } = view.receipt;
          const older =
            "A worker set up before this version also reports a check it could not start this way.";
          return yield* new StepFailed({
            reason: "store",
            message: `Check “${pin.actionId}” failed on ${yield* hostName(options.stateSql, workerId)}${
              exitCode === null
                ? `. It gave no exit code. It may have been stopped because it ran too long or printed too much, or it may have crashed. ${older}`
                : ` with exit code ${exitCode}.${exitCode === 126 || exitCode === 127 ? ` That usually means a program is missing. ${older}` : ""}`
            }`,
          });
        }
        const unclaimed = (next: string) =>
          buildsDecision(options.stateSql, definition.projectId).pipe(
            Effect.flatMap((off) =>
              off
                ? Effect.succeed(buildsOffMessage(off))
                : unclaimedReason(options.stateSql, definition.projectId, pin.capability, next),
            ),
            Effect.map((why) => `was not picked up in time: ${why}`),
            Effect.orElseSucceed(() => "was cancelled before a computer took it."),
          );
        // A person asked for this try and no computer took it, so the check still did not run.
        if (attempt > 1 && view.state === "cancelled" && workerId === null)
          return yield* new CheckDidNotRun({
            reason: "store",
            revision,
            hostName: null,
            notRun: null,
            note: `Check “${pin.actionId}” ${yield* unclaimed("run the check again")}`,
            message: `Check “${pin.actionId}” ${yield* unclaimed("start a new run")}`,
          });
        const explained =
          view.state === "cancelled" && workerId === null
            ? Option.some(`Remote check ${jobId} ${yield* unclaimed("start a new run")}`)
            : view.state === "indeterminate" && !view.indeterminateReason && workerId !== null
              ? yield* lostReason(options.stateSql, workerId).pipe(
                  Effect.map((why) => `Remote check ${jobId} has no result: ${why}`),
                  Effect.option,
                )
              : Option.none<string>();
        // The job id is fixed per try, so a retry rereads this finished job.
        return yield* new StepFailed({
          reason: "store",
          message: view.indeterminateReason
            ? `Remote check ${jobId} did not run: ${indeterminateReasons[view.indeterminateReason]}`
            : Option.getOrElse(
                explained,
                () =>
                  `Remote check ${jobId} ${view.updatedAtMs > deadline ? "timed out" : view.state}.`,
              ),
        });
      }
      return {
        output: {
          actionId: pin.actionId,
          version: pin.version,
          exitCode: 0,
          jobId,
          revision,
          workerId: view.workerId,
          outputSha256: view.receipt.outputSha256,
        },
        durationMs: view.updatedAtMs - view.createdAtMs,
      };
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, options.sql),
      Effect.mapError((error) =>
        isAuthoringError(error)
          ? error
          : refuse("Remote check could not access or reconcile its durable job."),
      ),
    );
