import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * The server setting decides for every project: "1" on, any other value off. "unset" leaves it to the
 * server permission and each project's switch. A setting that cannot be read counts as off.
 */
export type BuildsPin = "on" | "off" | "unset" | "unreadable";

const BUILDS_SETTING = "T3CODE_FACTORY_EXECUTION_ENABLED";

export const readBuildsPin: Effect.Effect<BuildsPin> = Config.option(
  Config.String(BUILDS_SETTING),
).pipe(
  Effect.map(
    Option.match({
      // Config reads an empty value as missing, but a setting left empty is still set, so it is off.
      onNone: (): BuildsPin => (process.env[BUILDS_SETTING] === "" ? "off" : "unset"),
      onSome: (value) => (value === "1" ? "on" : "off"),
    }),
  ),
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read the server's builds setting, so builds stay off", {
      cause,
    }).pipe(Effect.as("unreadable" as BuildsPin)),
  ),
);

const SERVER_SCOPE = "server";
const projectScope = (projectId: string) => `project:${projectId}`;

export interface BuildsSwitchRow {
  readonly enabled: boolean;
  readonly updatedAtMs: number;
}

export interface BuildsState {
  readonly server: BuildsSwitchRow | null;
  readonly project: BuildsSwitchRow | null;
}

/** The server permission and this project's switch, as saved. Missing rows read as null. */
export const readBuildsState = Effect.fn("BuildsSwitch.readState")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const [table] = yield* sql`SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'factory_builds_switches'`;
  if (!table) return { server: null, project: null } satisfies BuildsState;
  const rows = yield* sql<{
    readonly scope: string;
    readonly enabled: number;
    readonly updated_at_ms: number;
  }>`SELECT scope, enabled, updated_at_ms FROM factory_builds_switches
    WHERE scope IN (${SERVER_SCOPE}, ${projectScope(projectId)})`;
  const row = (scope: string): BuildsSwitchRow | null => {
    const found = rows.find((entry) => entry.scope === scope);
    return found
      ? { enabled: found.enabled === 1, updatedAtMs: Number(found.updated_at_ms) }
      : null;
  };
  return { server: row(SERVER_SCOPE), project: row(projectScope(projectId)) } satisfies BuildsState;
});

/**
 * Writes one switch only if it still has the version the caller read, in a single statement so two
 * overlapping saves can't both pass. Null when someone changed it first.
 */
export const writeBuildsSwitch = Effect.fn("BuildsSwitch.write")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly scope: { readonly server: true } | { readonly projectId: string };
    readonly enabled: boolean;
    readonly expectedUpdatedAtMs: number | null;
    readonly actorId: string;
    readonly nowMs: number;
  },
) {
  const scope = "server" in input.scope ? SERVER_SCOPE : projectScope(input.scope.projectId);
  const enabled = input.enabled ? 1 : 0;
  const written =
    input.expectedUpdatedAtMs === null
      ? yield* sql<{ readonly updated_at_ms: number }>`
          INSERT INTO factory_builds_switches (scope, enabled, updated_by, updated_at_ms)
          VALUES (${scope}, ${enabled}, ${input.actorId}, ${input.nowMs})
          ON CONFLICT (scope) DO NOTHING
          RETURNING updated_at_ms`
      : yield* sql<{ readonly updated_at_ms: number }>`
          UPDATE factory_builds_switches
          SET enabled = ${enabled},
            updated_by = ${input.actorId},
            updated_at_ms = MAX(${input.nowMs}, updated_at_ms + 1)
          WHERE scope = ${scope} AND updated_at_ms = ${input.expectedUpdatedAtMs}
          RETURNING updated_at_ms`;
  const [row] = written;
  return row ? { enabled: input.enabled, updatedAtMs: Number(row.updated_at_ms) } : null;
});

/** Builds are confirmed off. A read that failed ("unchecked") is not a confirmed no. */
export const buildsConfirmedOff = (
  reason: BuildsOffReason | null,
): reason is "pinned_off" | "unreadable" | "server_not_allowed" | "project_off" =>
  reason !== null && reason !== "unchecked";

type CancelReason = "pinned_off" | "server_not_allowed" | "project_off";

/** Remembers why these queued remote jobs were cancelled, so their waiters fail with the reason. */
export const recordBuildsCancellations = Effect.fn("BuildsSwitch.recordCancellations")(function* (
  sql: SqlClient.SqlClient,
  jobIds: ReadonlyArray<string>,
  reason: CancelReason,
  nowMs: number,
) {
  for (const jobId of jobIds)
    yield* sql`INSERT INTO factory_builds_cancelled_jobs (job_id, reason, cancelled_at_ms)
      VALUES (${jobId}, ${reason}, ${nowMs}) ON CONFLICT (job_id) DO NOTHING`;
});

/** Why builds cancelled this job, or null if they did not. */
export const buildsCancellation = Effect.fn("BuildsSwitch.cancellation")(function* (
  sql: SqlClient.SqlClient,
  jobId: string,
) {
  const [table] = yield* sql`SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'factory_builds_cancelled_jobs'`;
  if (!table) return null;
  const [row] = yield* sql<{ readonly reason: CancelReason }>`
    SELECT reason FROM factory_builds_cancelled_jobs WHERE job_id = ${jobId}`;
  return row?.reason ?? null;
});

export type BuildsOffReason =
  | "pinned_off"
  | "unreadable"
  | "server_not_allowed"
  | "project_off"
  | "unchecked";

/** Whether this project may run builds now, and if not, why. Anything that cannot be read is off. */
export const buildsDecision = Effect.fn("BuildsSwitch.decision")(function* (
  sql: SqlClient.SqlClient | undefined,
  projectId: string,
) {
  const pin = yield* readBuildsPin;
  if (pin === "on") return null;
  if (pin === "off") return "pinned_off" satisfies BuildsOffReason;
  if (pin === "unreadable") return "unreadable" satisfies BuildsOffReason;
  if (!sql) return "unchecked" satisfies BuildsOffReason;
  const state = yield* readBuildsState(sql, projectId).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the builds switch, so builds stay off", {
        cause,
        projectId,
      }).pipe(Effect.as(null)),
    ),
  );
  if (!state) return "unchecked" satisfies BuildsOffReason;
  if (state.server?.enabled !== true) return "server_not_allowed" satisfies BuildsOffReason;
  if (state.project?.enabled !== true) return "project_off" satisfies BuildsOffReason;
  return null;
});

const SETTING = `${APP_ENV_PREFIX}FACTORY_EXECUTION_ENABLED`;

export const REVIEW_SWITCH_UNREADABLE =
  "Factory could not read the builds switch for the second review.";

export const buildsOffMessage = (reason: BuildsOffReason): string => {
  switch (reason) {
    case "pinned_off":
      return `Builds are switched off for every project by the server setting ${SETTING}, so nothing was run.`;
    case "unreadable":
      return `Builds are off because the server setting ${SETTING} could not be read, so nothing was run.`;
    case "server_not_allowed":
      return "Builds are not allowed on this server yet, so nothing was run. A server administrator can allow them under Board → Project setup → Builds switched on.";
    case "project_off":
      return "Builds are switched off for this project, so nothing was run. A project owner can switch them on under Board → Project setup → Builds switched on.";
    case "unchecked":
      return "Builds are off because this project's builds switch could not be checked, so nothing was run.";
  }
};
