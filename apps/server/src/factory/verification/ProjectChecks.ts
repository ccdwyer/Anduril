import { wasRestored } from "../execution/RestoredCandidate.ts";
// oxlint-disable effecttsgo/node-builtin-import -- A server-owned disposable checkout and the same log scrubber as web builds.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProjectCheck, retryableProjectCheckStatuses } from "@t3tools/contracts/factoryExecution";
import { PROJECT_CHECKS, type FactoryCheckScript } from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { present, scriptsAt } from "../execution/ProjectCheckSettings.ts";
import { runGitChecked } from "../execution/WorktreeSessionCoordinator.ts";
import { scrubBuildOutput } from "../plugins/verifiers/MobileBuild.ts";
import {
  WEB_BUILD_OUTPUT_BYTES,
  buildWebBuildEnv,
  restoreWebDependencies,
  snapshotCandidate,
} from "../plugins/verifiers/VerifierRunnerFactory.ts";
import { isolationAvailable, runIsolated } from "./CandidateIsolation.ts";

const decodePackage = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeCheck = Schema.decodeUnknownSync(
  Schema.Struct({
    ...ProjectCheck.fields,
    changed: Schema.fromJsonString(ProjectCheck.fields.changed),
  }),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
interface Job {
  candidate_id: string;
  script: FactoryCheckScript;
  head: string;
}
const related =
  /(^|\/)(__tests__|tests?|specs?|e2e|cypress|__snapshots__)\/|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|\.npmrc|\.eslintrc.*|tsconfig.*\.json|(?:jest|vitest|vite|playwright|eslint|cypress|babel)\.config\..+)$|\.(test|spec|snap)(\.|$)/i;

const npmInput = /(^|\/)(package\.json|\.npmrc)$/i;
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "overrides",
];

function absentFile(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT") return null;
  throw error;
}

// npm reads configuration during both installation and execution. Only dependency choices
// belong to the candidate. Never write through a link in the disposable checkout.
const prepareRequiredCheck = Effect.fn("ProjectChecks.prepareRequired")(function* (
  repo: string,
  base: string,
  copy: string,
  changed: readonly string[],
) {
  const configs = new Set([
    "package.json",
    ".npmrc",
    ...changed.filter((name) => npmInput.test(name)),
  ]);
  for (const name of configs) {
    const entry = yield* runGitChecked(
      repo,
      ["--literal-pathspecs", "ls-tree", base, "--", name],
      "inspect npm configuration",
    );
    if (entry && !/^100(?:644|755) blob /.test(entry))
      return yield* Effect.fail("snapshot" as const);
    const contents = entry
      ? yield* runGitChecked(
          repo,
          ["cat-file", "blob", base + ":" + name],
          "read npm configuration",
        )
      : undefined;
    yield* Effect.tryPromise({
      try: async () => {
        const file = NodePath.join(copy, name);
        const parent = NodePath.dirname(file);
        if (!parent.startsWith(copy + NodePath.sep) && parent !== copy)
          throw new Error("Invalid config path");
        const manifest = NodePath.basename(name).toLowerCase() === "package.json";
        if (manifest && contents === undefined) return;
        const real = await NodeFSP.realpath(parent).catch(absentFile);
        if (real === null && (manifest || contents === undefined)) return;
        if (real !== parent) throw new Error("Invalid config folder");
        if (manifest && contents !== undefined) {
          const stat = await NodeFSP.lstat(file).catch(absentFile);
          if (!stat) return;
          if (!stat.isFile()) throw new Error("Invalid package manifest");
          const pkg = { ...decodePackage(contents) };
          const candidate = decodePackage(await NodeFSP.readFile(file, "utf8"));
          for (const field of dependencyFields) {
            if (Object.hasOwn(candidate, field)) pkg[field] = candidate[field];
            else delete pkg[field];
          }
          await NodeFSP.writeFile(file, encode(pkg));
          return;
        }
        await NodeFSP.rm(file, { force: true });
        if (contents !== undefined) await NodeFSP.writeFile(file, contents, { flag: "wx" });
      },
      catch: () => "snapshot" as const,
    });
  }
});

export const runProjectCheck = Effect.fn("ProjectChecks.run")(
  function* (
    root: string | undefined,
    repo: string,
    base: string,
    { script, head }: { script: FactoryCheckScript; head: string },
    {
      requiredCommand,
      timeoutMs = 600_000,
      outputBytes = WEB_BUILD_OUTPUT_BYTES,
    }: { requiredCommand?: string; timeoutMs?: number; outputBytes?: number } = {},
  ) {
    const empty = { log: "", changed: [] as string[], changedCount: 0 };
    if (!/^[a-f0-9]{40,64}$/.test(head) || !/^[a-f0-9]{40,64}$/.test(base))
      return { ...empty, status: "snapshot" as const };
    const paths = yield* runGitChecked(
      repo,
      ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, head, "--"],
      "compare checks",
    );
    const scripts: Readonly<Record<string, string>> = yield* scriptsAt(repo, head).pipe(
      Effect.orElseSucceed(() => ({})),
    );
    const original: Readonly<Record<string, string>> = yield* scriptsAt(repo, base).pipe(
      Effect.orElseSucceed(() => ({})),
    );
    const files = paths.split("\0");
    // Keep all manifests and npm settings visible even when test paths fill the preview.
    const priority =
      requiredCommand !== undefined
        ? files.filter((name) => npmInput.test(name) || name === "package-lock.json")
        : encode(scripts) !== encode(original)
          ? ["package.json"]
          : [];
    const unique = [...new Set([...priority, ...files.filter((name) => related.test(name))])];
    const result = (status: ProjectCheck["status"], log = "") => ({
      status,
      log,
      changed: unique.slice(0, Math.max(20, priority.length)).map((p) => p.slice(0, 240)),
      changedCount: unique.length,
    });
    if (!present(scripts, script)) return result("missing");
    if (
      requiredCommand !== undefined &&
      (!present(original, script) || original[script] !== requiredCommand)
    )
      return result("missing");
    if (!(yield* Effect.promise(() => isolationAvailable(repo)))) return result("isolation");
    const copy = yield* snapshotCandidate(repo, head, root).pipe(Effect.orElseSucceed(() => null));
    if (!copy) return result("snapshot");
    if (
      requiredCommand !== undefined &&
      !(yield* Effect.isSuccess(prepareRequiredCheck(repo, base, copy, unique)))
    )
      return result("snapshot");
    const failure = yield* restoreWebDependencies(copy, repo);
    if (failure) return result(/tool|PATH|install Node/i.test(failure.detail) ? "tool" : "restore");
    const output = yield* Effect.tryPromise({
      try: (signal) =>
        runIsolated(
          {
            checkout: copy,
            original: repo,
            cwd: copy,
            binary: "npm",
            args: script === "test" ? ["test"] : ["run", script],
            env: {
              ...buildWebBuildEnv(NodePath.join(NodePath.dirname(copy), "home")),
              NODE_ENV: "test",
            },
          },
          timeoutMs,
          outputBytes,
          signal,
        ),
      catch: () => "tool" as const,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!output) return result("tool");
    if (output.limited) return result("limit");
    const tail = Buffer.from(
      scrubBuildOutput(output.output, { env: process.env, home: NodeOS.homedir() }, 20),
    ).subarray(-2048);
    // Skip any continuation bytes at the cut so the excerpt starts on a UTF-8 boundary.
    const log = tail.toString(
      "utf8",
      Math.max(
        0,
        tail.findIndex((byte) => (byte & 0xc0) !== 0x80),
      ),
    );
    return result(
      output.code === 0 ? "passed" : output.code === 126 || output.code === 127 ? "tool" : "failed",
      log,
    );
  },
  Effect.scoped,
  Effect.orElseSucceed(() => ({
    status: "snapshot" as const,
    changed: [],
    changedCount: 0,
    log: "",
  })),
);

export const readChecks = Effect.fn("ProjectChecks.read")(
  function* (sql: SqlClient.SqlClient, id: string) {
    const rows =
      yield* sql`SELECT script,command,head,status,log,json(changed_json) AS changed FROM factory_project_checks
 WHERE candidate_id=${id} ORDER BY rowid`;
    return rows.map((row) => decodeCheck(row));
  },
  Effect.catchCause(() => Effect.succeed([] as ProjectCheck[])),
);

export const recoverChecks = Effect.fn("ProjectChecks.recover")(function* (
  sql: SqlClient.SqlClient,
  root: string,
) {
  yield* sql`UPDATE factory_project_checks SET status='restarted' WHERE status='running'`;
  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
      if (!(await NodeFSP.lstat(root)).isDirectory()) throw new Error("Invalid scratch folder");
      for (const dir of await NodeFSP.readdir(root))
        if (/^factory-web-proof-[a-zA-Z0-9]{6}$/.test(dir))
          await NodeFSP.rm(NodePath.join(root, dir), {
            recursive: true,
            force: true,
            maxRetries: 3,
          });
    },
    catch: () => "scratch" as const,
  });
});

export const nextCheck = Effect.fn("ProjectChecks.next")(function* (
  sql: SqlClient.SqlClient,
  root: string,
) {
  if (!(yield* sql`SELECT 1 FROM factory_project_checks WHERE status='pending' LIMIT 1`).length)
    return;
  const [job] = yield* sql<Job>`UPDATE factory_project_checks SET status='running'
 WHERE rowid=(SELECT rowid FROM factory_project_checks WHERE status='pending' ORDER BY rowid LIMIT 1)
 AND status='pending' AND NOT EXISTS(SELECT 1 FROM factory_project_checks WHERE status='running')
 RETURNING candidate_id,script,head`;
  if (!job) return;
  const { candidate_id: id, script } = job;
  const cancelled = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(500);
      const [active] =
        yield* sql`SELECT 1 FROM factory_project_checks WHERE candidate_id=${id} AND script=${script} AND status='running'`;
      if (!active) return;
    }
  });
  const run = Effect.gen(function* () {
    const [m] = yield* sql<{
      workspace_path: string;
      base_sha: string;
    }>`SELECT workspace_path,base_sha FROM factory_candidate_manifests
 WHERE candidate_id=${id} AND head_sha=${job.head}
 AND NOT ${wasRestored(sql, id)}`;
    if (!m) return;
    return yield* runProjectCheck(root, m.workspace_path, m.base_sha, job);
  });
  const outcome = yield* Effect.raceFirst(run, cancelled).pipe(
    Effect.catchCause(() => Effect.undefined),
  );
  yield* sql`UPDATE factory_project_checks SET status=${outcome?.status ?? "error"},log=${outcome?.log ?? ""},
 changed_json=${encode(outcome?.changed ?? [])} WHERE candidate_id=${id} AND script=${script} AND status='running'`;
});

export const retryCheck = (sql: SqlClient.SqlClient, id: string, script: FactoryCheckScript) =>
  sql`UPDATE factory_project_checks SET status='pending', log='', changed_json='[]'
 WHERE candidate_id=${id} AND script=${script} AND status IN ${sql.in(retryableProjectCheckStatuses)}
 AND NOT ${wasRestored(sql, id)}
 AND EXISTS(SELECT 1 FROM factory_candidate_manifests m JOIN factory_plugin_project_bindings b ON b.project_id=m.project_id
 WHERE m.candidate_id=${id} AND b.plugin_name=${PROJECT_CHECKS} AND b.enabled=1 AND b.requires_review=0
 AND json_extract(b.config_json,${"$." + script})=1) RETURNING candidate_id`;
