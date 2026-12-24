// oxlint-disable effecttsgo/node-builtin-import -- Hashes a script in the project checkout before registering it.
import { resolveGit, gitEnvironment } from "../../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { TrustedActionId } from "@t3tools/contracts/factoryAuthoring";
import {
  FactoryFleetError,
  type FactoryFleetRegisterCheckInput,
  type FactoryFleetRemoveCheckInput,
  type FactoryFleetSetCheckRouteInput,
} from "@t3tools/contracts/factoryFleet";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { TrustedActionRegistryPort } from "../../authoring/registry/TrustedActionRegistryPort.ts";
import { queueClient } from "../../distributed/QueueClient.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { putRoute, removeRoute } from "./CheckRoutes.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

const refuse = (message: string) => new FactoryFleetError({ reason: "invalid_input", message });
const storeFailure = () =>
  new FactoryFleetError({ reason: "store", message: "The registered checks could not be read." });

// The registration pins the committed bytes, which are what a worker is later asked to approve.
const committedScript = (repository: string, scriptRelPath: string) =>
  Effect.tryPromise({
    try: async () => {
      const root = await NodeFSP.realpath(repository);
      const file = NodePath.resolve(root, scriptRelPath);
      if (!file.startsWith(root + NodePath.sep)) return { problem: "outside" as const };
      const real = await NodeFSP.realpath(file).catch(() => null);
      const stats = real === file ? await NodeFSP.lstat(file) : null;
      if (!stats?.isFile()) return { problem: "missing" as const, file };
      if ((stats.mode & 0o111) === 0) return { problem: "not_executable" as const, file };
      const bytes = await NodeFSP.readFile(file);
      const committed = await exec(
        resolveGit([root]),
        [
          "--no-replace-objects",
          "-c",
          "core.fsmonitor=false",
          "cat-file",
          "blob",
          `HEAD:${scriptRelPath}`,
        ],
        {
          cwd: root,
          encoding: "buffer",
          maxBuffer: 16 * 1024 * 1024,
          timeout: 10_000,
          env: gitEnvironment,
        },
      ).then(
        ({ stdout }) => stdout,
        () => null,
      );
      if (committed === null || !committed.equals(bytes))
        return { problem: "uncommitted" as const, file };
      return {
        root,
        contentSha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      };
    },
    catch: () => refuse("The project checkout could not be read."),
  });

export const registerTrustedCheck = Effect.fn("TrustedChecks.register")(function* (
  input: FactoryFleetRegisterCheckInput,
) {
  const registry = yield* Effect.serviceOption(TrustedActionRegistryPort);
  if (Option.isNone(registry))
    return yield* new FactoryFleetError({
      reason: "store",
      message: "Trusted checks are unavailable on this server.",
    });
  const binding = yield* resolveServerProjectWorkspaceBinding(
    input.projectId,
    yield* Effect.serviceOption(SqlClient.SqlClient),
  );
  if (!binding?.repoPath || binding.requiresConfirmation)
    return yield* refuse(
      "Confirm the repository and base branch on the Board, then register the check again.",
    );
  const scriptRelPath = input.scriptRelPath.trim();
  if (NodePath.isAbsolute(scriptRelPath) || scriptRelPath.split(/[\\/]/).includes(".."))
    return yield* refuse("Enter the script path relative to the project checkout.");
  const script = yield* committedScript(binding.repoPath, scriptRelPath);
  if ("problem" in script) {
    switch (script.problem) {
      case "outside":
        return yield* refuse("Enter the script path relative to the project checkout.");
      case "missing":
        return yield* refuse(`No regular file at ${script.file}.`);
      case "not_executable":
        return yield* refuse(`Make ${script.file} executable, commit it and register again.`);
      case "uncommitted":
        return yield* refuse(
          `Commit ${script.file} exactly as it is on disk, then register again. Workers only run committed bytes.`,
        );
    }
  }
  if (input.contentSha256 !== undefined && input.contentSha256 !== script.contentSha256)
    return yield* refuse(
      `The script changed. Its SHA-256 is now ${script.contentSha256}. Review it and register again.`,
    );
  const version = input.version ?? (yield* registeredVersion(input.actionId, script.contentSha256));
  return yield* registry.value
    .register({
      actionId: TrustedActionId.make(input.actionId),
      version,
      scriptRelPath,
      contentSha256: script.contentSha256,
      displayLabel: input.displayLabel ?? input.actionId,
      workspaceDir: script.root,
    })
    .pipe(Effect.mapError((error) => refuse(error.message)));
});

const likely = /(^|[/._-])(check|checks|verify|test|tests|lint|ci|validate|build)([/._-]|$)/i;
/** Committed executable files in the project checkout, likeliest checks first, so nobody types a path. */
export const listCheckScripts = Effect.fn("TrustedChecks.listScripts")(function* (
  projectId: FactoryFleetRegisterCheckInput["projectId"],
) {
  const binding = yield* resolveServerProjectWorkspaceBinding(
    projectId,
    yield* Effect.serviceOption(SqlClient.SqlClient),
  );
  if (!binding?.repoPath || binding.requiresConfirmation) return [];
  const listed = yield* Effect.tryPromise({
    try: () =>
      exec(resolveGit([binding.repoPath!]), ["--no-replace-objects", "ls-files", "-s", "-z"], {
        cwd: binding.repoPath,
        maxBuffer: 32 * 1024 * 1024,
        timeout: 10_000,
        env: gitEnvironment,
      }),
    catch: () => refuse("The project checkout could not be read."),
  });
  const scripts = listed.stdout
    .split("\0")
    .flatMap((entry) => (entry.startsWith("100755 ") ? [entry.slice(entry.indexOf("\t") + 1)] : []))
    .filter((path) => !/(^|\/)(node_modules|vendor|\.git)\//.test(path));
  return scripts
    .map((path, index) => ({ path, rank: (likely.test(path) ? 0 : 1) * scripts.length + index }))
    .toSorted((a, b) => a.rank - b.rank)
    .slice(0, 40)
    .map(({ path }) => path);
});

// The same bytes keep their version; new bytes take the next one.
const registeredVersion = Effect.fn("TrustedChecks.registeredVersion")(function* (
  actionId: string,
  contentSha256: string,
) {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sql)) return yield* storeFailure();
  const [row] = yield* sql.value<{ readonly same: number | null; readonly latest: number | null }>`
      SELECT MAX(CASE WHEN content_sha256 = ${contentSha256} THEN version END) AS same,
        MAX(version) AS latest
      FROM factory_trusted_actions WHERE action_id = ${actionId}`;
  return Number(row?.same ?? Number(row?.latest ?? 0) + 1);
}, Effect.mapError(storeFailure));

/** Routes the given version, or else the latest registered one, if the project's checkout runs it. */
export const routeCheck = Effect.fn("TrustedChecks.routeCheck")(function* (
  input: FactoryFleetSetCheckRouteInput,
  registered?: { readonly version: number; readonly contentSha256: string },
) {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) return yield* storeFailure();
  const sql = sqlOpt.value;
  const stored = Effect.provideService(SqlClient.SqlClient, sql);
  if (input.route === null)
    return {
      removed: yield* removeRoute(input.projectId, input.actionId).pipe(
        stored,
        Effect.mapError(storeFailure),
      ),
      route: null,
    };
  const [latest] = registered
    ? [registered]
    : yield* sql<{ readonly version: number; readonly contentSha256: string }>`
        SELECT version, content_sha256 AS "contentSha256" FROM factory_trusted_actions
        WHERE action_id = ${input.actionId} ORDER BY version DESC LIMIT 1`.pipe(
        Effect.mapError(storeFailure),
      );
  if (!latest) return yield* refuse(`Register the check ${input.actionId} first, then route it.`);
  const refusal = yield* registeredCheckRefusal(
    sql,
    input.projectId,
    input.actionId,
    latest.contentSha256,
  ).pipe(Effect.mapError(storeFailure));
  if (refusal) return yield* refuse(refusal);
  const route = {
    version: Number(latest.version),
    contentSha256: latest.contentSha256,
    capability: input.route.capability,
    syncFromCoordinator: input.route.syncFromCoordinator ?? false,
  };
  yield* putRoute({ projectId: input.projectId, actionId: input.actionId, ...route }).pipe(
    stored,
    Effect.mapError(storeFailure),
  );
  return { removed: false, route };
});

// Removal also cancels queued jobs for the exact pin, so no worker is handed it afterwards.
export const removeTrustedCheck = Effect.fn("TrustedChecks.remove")(function* (
  input: FactoryFleetRemoveCheckInput,
) {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt))
    return yield* new FactoryFleetError({
      reason: "store",
      message: "Trusted checks are unavailable.",
    });
  const sql = sqlOpt.value;
  const removed = yield* sql<{ readonly version: number }>`
    DELETE FROM factory_trusted_actions
    WHERE action_id = ${input.actionId} AND content_sha256 = ${input.contentSha256}
    RETURNING version`.pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("factory.fleet.trusted-check-remove-failed", { cause }),
    ),
    Effect.mapError(
      () => new FactoryFleetError({ reason: "store", message: "The check could not be removed." }),
    ),
  );
  const version = removed[0]?.version;
  if (version === undefined) return { removed: false, cancelledJobs: 0 };
  const queue = yield* queueClient.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const cancelledJobs = yield* JobStore.cancelQueuedForAction(
    input.actionId,
    Number(version),
    input.contentSha256,
  ).pipe(
    Effect.provideService(SqlClient.SqlClient, queue),
    Effect.tapError((cause) =>
      Effect.logWarning("factory.fleet.trusted-check-cancel-jobs-failed", { cause }),
    ),
    Effect.mapError(
      () =>
        new FactoryFleetError({
          reason: "store",
          message:
            "The check was removed but queued jobs could not be cancelled. Cancel them in Remote workflow checks.",
        }),
    ),
  );
  return { removed: true, cancelledJobs };
});

/** A check queues only while registered with a recorded checkout that the project still points at. */
export const registeredCheckRefusal = Effect.fn("TrustedChecks.registeredCheckRefusal")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  actionId: string,
  contentSha256: string,
) {
  const [row] = yield* sql<{ readonly workspace_dir: string | null }>`
      SELECT workspace_dir FROM factory_trusted_actions
      WHERE action_id = ${actionId} AND content_sha256 = ${contentSha256}`;
  if (!row) return "This check is no longer registered. Ask the server owner to register it again.";
  const registeredRoot = row.workspace_dir;
  if (!registeredRoot)
    return "This check was registered before checks recorded their checkout. Ask the server owner to register it again.";
  const binding = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
  const repoPath = binding?.requiresConfirmation ? undefined : binding?.repoPath;
  const current = repoPath
    ? yield* Effect.promise(() => NodeFSP.realpath(repoPath).catch(() => null))
    : null;
  return current === registeredRoot
    ? null
    : "The project checkout changed after this check was registered. Ask the server owner to register it again.";
});
