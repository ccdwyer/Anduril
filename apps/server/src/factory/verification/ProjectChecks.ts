// oxlint-disable effecttsgo/node-builtin-import -- A server-owned disposable checkout and the same log scrubber as web builds.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  PROJECT_CHECKS,
  ProjectCheck,
  retryableProjectCheckStatuses,
  type FactoryCheckScript,
} from "@t3tools/contracts";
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

export const runProjectCheck = Effect.fn("ProjectChecks.run")(
  function* (
    root: string | undefined,
    repo: string,
    base: string,
    { script, head }: { script: FactoryCheckScript | "check" | "build"; head: string },
    {
      requiredCommand,
      timeoutMs = 600_000,
      outputBytes = WEB_BUILD_OUTPUT_BYTES,
    }: { requiredCommand?: string; timeoutMs?: number; outputBytes?: number } = {},
  ) {
    const empty = { log: "", changed: [] as string[] };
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
    const changed = paths.split("\0").filter((name) => related.test(name));
    if (requiredCommand !== undefined) {
      // Keep the lock and lifecycle changes visible even if a large diff fills the filename list.
      if (changed.includes("package-lock.json")) changed.unshift("package-lock.json");
      if ([script, "pre" + script, "post" + script].some((key) => scripts[key] !== original[key]))
        changed.unshift("package.json");
    } else if (encode(scripts) !== encode(original)) changed.unshift("package.json");
    const result = (status: ProjectCheck["status"], log = "") => ({
      status,
      log,
      changed: [...new Set(changed.slice(0, 20).map((p) => p.slice(0, 240)))],
    });
    if (!present(scripts, script)) return result("missing");
    if (
      requiredCommand !== undefined &&
      (!present(original, script) || original[script] !== requiredCommand)
    )
      return result("missing");
    if (!(yield* Effect.promise(isolationAvailable))) return result("isolation");
    const copy = yield* snapshotCandidate(repo, head, root).pipe(Effect.orElseSucceed(() => null));
    if (!copy) return result("snapshot");
    const failure = yield* restoreWebDependencies(copy);
    if (failure) return result(/tool|PATH|install Node/i.test(failure.detail) ? "tool" : "restore");
    if (requiredCommand !== undefined) {
      // Run the admitted scripts (including hooks and nested npm scripts) with the candidate's dependencies.
      yield* Effect.tryPromise({
        try: async () => {
          const file = NodePath.join(copy, "package.json");
          if (!(await NodeFSP.lstat(file)).isFile()) throw new Error("Missing package manifest");
          const pkg = decodePackage(await NodeFSP.readFile(file, "utf8"));
          await NodeFSP.writeFile(file, encode({ ...pkg, scripts: original }));
        },
        catch: () => "snapshot" as const,
      });
    }
    const output = yield* Effect.tryPromise({
      try: (signal) =>
        runIsolated(
          {
            checkout: copy,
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
  Effect.orElseSucceed(() => ({ status: "snapshot" as const, changed: [], log: "" })),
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
 WHERE candidate_id=${id} AND head_sha=${job.head}`;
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
 AND EXISTS(SELECT 1 FROM factory_candidate_manifests m JOIN factory_plugin_project_bindings b ON b.project_id=m.project_id
 WHERE m.candidate_id=${id} AND b.plugin_name=${PROJECT_CHECKS} AND b.enabled=1 AND b.requires_review=0
 AND json_extract(b.config_json,${"$." + script})=1) RETURNING candidate_id`;
