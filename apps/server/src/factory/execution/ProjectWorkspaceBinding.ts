import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FACTORY_REPOSITORY_PLUGIN,
  FactoryRepositoryConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { chatRunDenial } from "../intake/ChatExecutionAccess.ts";
import {
  type ExecutionCorrelationRecord,
  type ExecutionLedgerStore,
  isExecutionStopped,
} from "./ExecutionLedgerStore.ts";
import type { WorktreeSessionCoordinator } from "./WorktreeSessionCoordinator.ts";

export interface ResolvedProjectWorkspaceBinding {
  readonly requiresConfirmation?: true;
  readonly repo?: string;
  readonly repoPath?: string;
  readonly worktreeRoot?: string;
  readonly baseBranch?: string;
}

const nonEmptyTrimmed = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const readEnvString = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map((opt) => (Option.isSome(opt) ? nonEmptyTrimmed(opt.value) : undefined)),
    Effect.orElseSucceed(() => undefined),
  );

const parseProjectReposEnv = (
  raw: string | undefined,
  projectId: string,
): {
  readonly repo?: string;
  readonly repoPath?: string;
  readonly worktreeRoot?: string;
  readonly baseBranch?: string;
} | null => {
  if (raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const entry = (parsed as Record<string, unknown>)[projectId];
    if (entry === undefined || entry === null) return null;
    if (typeof entry === "string") {
      const repoPath = nonEmptyTrimmed(entry);
      return repoPath !== undefined ? { repoPath } : null;
    }
    if (typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const repo = nonEmptyTrimmed(obj.repo);
      const repoPath = nonEmptyTrimmed(obj.repoPath);
      const worktreeRoot = nonEmptyTrimmed(obj.worktreeRoot);
      const baseBranch = nonEmptyTrimmed(obj.baseBranch);
      if (
        repo === undefined &&
        repoPath === undefined &&
        worktreeRoot === undefined &&
        baseBranch === undefined
      ) {
        return null;
      }
      return {
        ...(repo !== undefined ? { repo } : {}),
        ...(repoPath !== undefined ? { repoPath } : {}),
        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
};

export const readAdminProjectRepository = (projectId: string) =>
  readEnvString("T3CODE_FACTORY_PROJECT_REPOS_JSON").pipe(
    Effect.map((raw) => parseProjectReposEnv(raw, projectId)),
  );

const decodeRepository = Schema.decodeUnknownOption(Schema.fromJsonString(FactoryRepositoryConfig));

/**
 * Resolves server-side project workspace binding from `T3CODE_FACTORY_PROJECT_REPOS_JSON`,
 * SQLite `projection_projects` / `projects`, and worktree/base-branch defaults.
 */
export const resolveServerProjectWorkspaceBinding = Effect.fn(
  "ProjectWorkspaceBinding.resolveServerProjectWorkspaceBinding",
)(function* (
  projectId: string,
  sqlOpt: Option.Option<SqlClient.SqlClient>,
): Effect.fn.Return<ResolvedProjectWorkspaceBinding | null> {
  const trimmedProjectId = projectId.trim();
  if (trimmedProjectId.length === 0) return null;

  const envWorktreeRoot = yield* readEnvString("T3CODE_FACTORY_WORKTREE_ROOT");
  const envDefaultBaseBranch = yield* readEnvString("T3CODE_FACTORY_DEFAULT_BASE_BRANCH");
  const envEntry = yield* readAdminProjectRepository(trimmedProjectId);
  let confirmed = envEntry !== null;

  let repo = envEntry?.repo;
  let repoPath = envEntry?.repoPath;
  let worktreeRoot = envEntry?.worktreeRoot ?? envWorktreeRoot;
  let baseBranch = envEntry?.baseBranch;

  if (Option.isSome(sqlOpt)) {
    const sql = sqlOpt.value;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('projection_projects','factory_plugin_project_bindings')
    `.pipe(Effect.orElseSucceed(() => null));
    if (tables === null) return null;
    if (tables.some((t) => t.name === "projection_projects")) {
      const rows = yield* sql<{
        readonly workspace_root: string | null;
        readonly deleted_at: string | null;
      }>`
        SELECT workspace_root, deleted_at
        FROM projection_projects
        WHERE project_id = ${trimmedProjectId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => null));
      // A tombstone is authoritative even if the legacy projects table still has a path.
      if (rows === null || (rows[0] && rows[0].deleted_at !== null)) return null;
      repoPath ??= nonEmptyTrimmed(rows[0]?.workspace_root);
      if (rows[0] && repoPath === undefined) return null;
      if (!envEntry && tables.some((t) => t.name === "factory_plugin_project_bindings")) {
        const saved = yield* sql<{ config_json: string; enabled: number; requires_review: number }>`
          SELECT config_json, enabled, requires_review FROM factory_plugin_project_bindings
          WHERE project_id=${trimmedProjectId} AND plugin_name=${FACTORY_REPOSITORY_PLUGIN}
        `.pipe(Effect.orElseSucceed(() => null));
        if (saved === null) return null;
        if (saved[0]) {
          const entry = Option.getOrUndefined(decodeRepository(saved[0].config_json));
          if (
            !entry ||
            !saved[0].enabled ||
            saved[0].requires_review ||
            entry.repoPath !== repoPath
          )
            return null;
          repo = nonEmptyTrimmed(entry.repo);
          confirmed = true;
          baseBranch = entry.baseBranch;
          worktreeRoot = entry.worktreeRoot;
        }
      }
    }

    if (repoPath === undefined) {
      const hasProjectsTable = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => false),
      );
      if (hasProjectsTable) {
        const rows = yield* sql<{ readonly workspace_root: string | null }>`
          SELECT workspace_root
          FROM projects
          WHERE id = ${trimmedProjectId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        repoPath ??= nonEmptyTrimmed(rows[0]?.workspace_root);
      }
    }
  }

  if (baseBranch === undefined && repoPath !== undefined) {
    baseBranch = envDefaultBaseBranch ?? "main";
  }

  if (
    repo === undefined &&
    repoPath === undefined &&
    worktreeRoot === undefined &&
    baseBranch === undefined
  ) {
    return null;
  }

  return {
    ...(!confirmed && repoPath ? { requiresConfirmation: true as const } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    ...(baseBranch !== undefined ? { baseBranch } : {}),
  };
});

const decodeRunInput = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

// Trusted actions can use an existing owned session only. A historical manifest
// cannot authorize a checkout after cleanup or a project move.
export const resolveTrustedActionWorkspace = Effect.fn(
  "ProjectWorkspaceBinding.resolveTrustedActionWorkspace",
)(function* (
  runId: string,
  projectId: string,
  ledger: ExecutionLedgerStore["Service"],
  coordinator: WorktreeSessionCoordinator["Service"],
  sql: Option.Option<SqlClient.SqlClient>,
  roles: ProjectRolePort["Service"],
) {
  const record = yield* ledger
    .getCorrelationByInterpretedRun(runId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (
    Option.isNone(record) ||
    record.value.projectId !== projectId ||
    isExecutionStopped(record.value.status)
  )
    return null;
  const corr = record.value;
  if (
    !corr.workspacePath ||
    !corr.worktreeRoot ||
    !corr.baseSha ||
    !corr.prBranch ||
    !(yield* hasTrustedActionAccess(corr, sql, roles))
  )
    return null;
  return yield* coordinator
    .verifyWorkspace({
      projectId,
      correlationId: corr.correlationId,
      requestId: FactoryRequestId.make(corr.requestId),
      baseSha: corr.baseSha,
      branchName: corr.prBranch,
      worktreeRoot: corr.worktreeRoot,
      workspacePath: corr.workspacePath,
    })
    .pipe(Effect.orElseSucceed(() => null));
});

// Receipt transactions recheck the live project and chat without running Git under a write lock.
export const hasTrustedActionAccess = Effect.fn("ProjectWorkspaceBinding.hasTrustedActionAccess")(
  function* (
    corr: ExecutionCorrelationRecord,
    sql: Option.Option<SqlClient.SqlClient>,
    roles: ProjectRolePort["Service"],
  ) {
    const { interpretedRunId: runId, projectId } = corr;
    if (corr.pmThreadId !== null) {
      if (Option.isNone(sql)) return false;
      const [pin] = yield* sql.value<{ input_json: string }>`
      SELECT input_json
      FROM factory_interpreter_runs WHERE run_id=${runId} AND project_id=${projectId}
    `.pipe(Effect.orElseSucceed(() => []));
      if (!pin) return false;
      const authorized = yield* decodeRunInput(pin.input_json).pipe(
        Effect.flatMap((input) => chatRunDenial(sql.value, roles, corr, input)),
        Effect.map((denial) => denial === null),
        Effect.orElseSucceed(() => false),
      );
      if (!authorized) return false;
    }
    const binding = yield* resolveServerProjectWorkspaceBinding(projectId, sql);
    return (
      !!binding?.repoPath &&
      !!binding.worktreeRoot &&
      corr.repoPath === binding.repoPath &&
      corr.worktreeRoot === binding.worktreeRoot &&
      corr.baseBranch === binding.baseBranch
    );
  },
);
