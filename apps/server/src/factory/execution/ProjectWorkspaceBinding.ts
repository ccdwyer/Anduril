import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

export interface ResolvedProjectWorkspaceBinding {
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

  const rawReposJson = yield* readEnvString("T3CODE_FACTORY_PROJECT_REPOS_JSON");
  const envWorktreeRoot = yield* readEnvString("T3CODE_FACTORY_WORKTREE_ROOT");
  const envDefaultBaseBranch = yield* readEnvString("T3CODE_FACTORY_DEFAULT_BASE_BRANCH");
  const envEntry = parseProjectReposEnv(rawReposJson, trimmedProjectId);

  let repo = envEntry?.repo;
  let repoPath = envEntry?.repoPath;
  let worktreeRoot = envEntry?.worktreeRoot ?? envWorktreeRoot;
  let baseBranch = envEntry?.baseBranch;

  if (repoPath === undefined && Option.isSome(sqlOpt)) {
    const sql = sqlOpt.value;
    const hasProjectionProjects = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projection_projects'
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );
    if (hasProjectionProjects) {
      const rows = yield* sql<{ readonly workspace_root: string | null }>`
        SELECT workspace_root
        FROM projection_projects
        WHERE project_id = ${trimmedProjectId}
          AND deleted_at IS NULL
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      repoPath = nonEmptyTrimmed(rows[0]?.workspace_root);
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
        repoPath = nonEmptyTrimmed(rows[0]?.workspace_root);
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
    ...(repo !== undefined ? { repo } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    ...(baseBranch !== undefined ? { baseBranch } : {}),
  };
});
