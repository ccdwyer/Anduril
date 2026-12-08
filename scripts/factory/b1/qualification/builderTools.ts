/**
 * D9 Condition 3, report only (Fable 21:50 and 21:56 UTC): the T3 tool calls a builder made that its
 * allowlist withholds, read from the trial's own disposable server database after the trial ends.
 * A refused call is counted, never a failure; a withheld call that did not fail is a gate leak.
 * Names only: no arguments, results or ids are recorded. Local driver output; no trial is scored.
 */
import type * as NodeSqlite from "node:sqlite";

import { builderAllowedMcpTools } from "../../../../apps/server/src/factory/builder/BuilderIsolation.ts";
import type { ContinuationWaitRead, DeliveryAnomalyRead } from "./races.ts";

/** How each harness names a T3 tool (Composer's check): Claude, Codex, Codex outside Code Mode. */
export const T3_TOOL_PREFIXES = ["mcp__t3-code__", "t3-code.", "t3-code-direct."] as const;

/**
 * Every T3 tool call on a builder thread, with its status and, for `tool_call`, the input that
 * names the tool it calls. Read-only; the trial's server has stopped when this runs.
 */
export const BUILDER_TOOL_CALLS_SQL = `SELECT ti.status AS status,
  json_extract(ti.payload_json, '$.toolName') AS toolName,
  json_extract(ti.payload_json, '$.input') AS input
FROM orchestration_v2_projection_turn_items ti
JOIN factory_thread_roles r ON r.thread_id = ti.thread_id AND r.role = 'builder'
WHERE ti.type = 'dynamic_tool' AND (
  json_extract(ti.payload_json, '$.toolName') LIKE 'mcp\\_\\_t3-code\\_\\_%' ESCAPE '\\'
  OR json_extract(ti.payload_json, '$.toolName') LIKE 't3-code.%'
  OR json_extract(ti.payload_json, '$.toolName') LIKE 't3-code-direct.%'
)
ORDER BY ti.updated_at, ti.ordinal`;

/**
 * Live classifications recorded in the trial's database (Fable 21:51 UTC condition 1,
 * 2026-12-08 14:27 UTC § 4).
 */
export const BUILDER_CLASSIFICATIONS_SQL = `SELECT classification, cause, confidence, model, refusal,
  answered_model AS answeredModel, runtime_version AS runtimeVersion
FROM factory_steering_classifications
ORDER BY classified_at, command_id, attempt`;

export interface BuilderToolCallRow {
  readonly status: string;
  readonly toolName: string;
  /** `$.input` as SQLite returns it: JSON text for an object, the value for a scalar. */
  readonly input: unknown;
}

export interface WithheldCall {
  readonly tool: string;
  /** `direct` names the tool itself; `tool_call` names it through the deferred-call tool. */
  readonly via: "direct" | "tool_call";
  readonly status: string;
}

export interface BuilderToolCalls {
  /** Calls the trial's allowlist allows, kept so the record holds every builder T3 call (Sol S4). */
  readonly allowed: ReadonlyArray<WithheldCall>;
  /** Withheld calls that failed, refused as the allowlist refuses them: counted, never a failure. */
  readonly refused: ReadonlyArray<WithheldCall>;
  /** Withheld calls whose status is not `failed`: each a gate leak (Fable 21:50 UTC condition 1). */
  readonly leaks: ReadonlyArray<WithheldCall>;
  /** Names that could not be read after the prefix, listed, never dropped (condition 4). */
  readonly unparsed: ReadonlyArray<{ readonly toolName: string; readonly status: string }>;
}

/** One live classification entry; optional fields stay absent in legacy Pass 2 records. */
export interface BuilderClassificationRecord {
  readonly classification: string;
  readonly cause: string | null;
  readonly confidence: number | null;
  readonly model: string | null;
  readonly refusal?: string | null;
  readonly answeredModel?: string | null;
  readonly runtimeVersion?: string | null;
}

/**
 * Fable 2026-12-08 22:32 UTC condition 7: revision follow-up counts per trial, read from
 * `factory_steering_revision_followups`. Pure counts and fixed internal failure reasons only.
 */
export interface RevisionFollowUpRead {
  readonly total: number;
  readonly sent: number;
  readonly delivered: number;
  readonly failed: number;
  readonly failedByReason: Readonly<Record<string, number>>;
}

/** One trial's reading, written beside its record. */
export interface BuilderToolsRecord extends BuilderToolCalls {
  readonly trialId: string;
  readonly harness: "claudeAgent" | "codex";
  /** Whether the trial's server ran Steering's disposable publish fixture (Fable 21:56 UTC). */
  readonly publishFixtureEnabled: boolean;
  /** Each live classification the trial's Sends got (Fable 21:51 UTC condition 1); null if unread. */
  readonly classifications: ReadonlyArray<BuilderClassificationRecord> | null;
  /**
   * The trial's continuation waits and `step_ended` refusals (Fable 22:16 UTC condition 7, 22:26
   * UTC § 4), read from the same database; absent when unread.
   */
  readonly continuations?: ContinuationWaitRead;
  /**
   * Withdrawals after delivery, condition-4 duplicates and unconfirmed continuations; absent when
   * unread, null when the server predates them.
   */
  readonly deliveryAnomalies?: DeliveryAnomalyRead | null;
  /**
   * Fable 2026-12-08 22:32 UTC condition 7: revision follow-up counts (`sent`/`delivered`/`failed`
   * and `failedByReason`); absent on older records or when the table is missing.
   */
  readonly revisionFollowUps?: RevisionFollowUpRead;
  /**
   * Fable 2026-12-08 22:32 UTC condition 7: counts of `factory_steering_commands.delivery_path`
   * enum values; absent on pre-migration-37 databases and older records.
   */
  readonly deliveryPaths?: Readonly<Record<string, number>>;
  /** Why the database could not be read; the calls are then unknown, never zero. */
  readonly error?: string;
}

const RUNTIME_VERSION_PATTERN =
  /^\s*(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|dev|next|canary|pre)(?:\.\d+)?(?=$|[^0-9A-Za-z]))?)/;

/**
 * Sol R1 B3: keep only the strict semver core (plus standard prerelease tag) so raw build
 * suffixes, paths, tokens, or UUIDs attached to a runtime version never survive into JSON.
 */
export function normalizeRuntimeVersion(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  return RUNTIME_VERSION_PATTERN.exec(raw)?.[1] ?? null;
}

export function normalizeBuilderClassification(
  record: BuilderClassificationRecord,
): BuilderClassificationRecord {
  if (!("runtimeVersion" in record)) return record;
  return { ...record, runtimeVersion: normalizeRuntimeVersion(record.runtimeVersion) };
}

export function normalizeBuilderToolsRecord(record: BuilderToolsRecord): BuilderToolsRecord {
  if (record.classifications === null) return record;
  return {
    ...record,
    classifications: record.classifications.map(normalizeBuilderClassification),
  };
}

/**
 * Sol R1 N2 & B3: inspect the columns present on `factory_steering_classifications` so pre-31,
 * migration-31 (preserving `runtime_version`), and migration-32+ databases all read cleanly and
 * every `runtimeVersion` is normalized before serialization. Returns null when the table is absent.
 */
export function readBuilderClassifications(
  db: NodeSqlite.DatabaseSync,
): Array<BuilderClassificationRecord> | null {
  const columns = new Set(
    (
      db.prepare("PRAGMA table_info(factory_steering_classifications)").all() as Array<{
        readonly name: string;
      }>
    ).map((col) => col.name),
  );
  if (columns.size === 0) return null;
  const select = ["classification", "cause", "confidence", "model"];
  if (columns.has("refusal")) select.push("refusal");
  if (columns.has("answered_model")) select.push("answered_model AS answeredModel");
  if (columns.has("runtime_version")) select.push("runtime_version AS runtimeVersion");
  const rows = db
    .prepare(
      `SELECT ${select.join(", ")} FROM factory_steering_classifications
       ORDER BY classified_at, command_id, attempt`,
    )
    .all() as unknown as Array<BuilderClassificationRecord>;
  return rows.map(normalizeBuilderClassification);
}

/**
 * Fable 2026-12-08 22:32 UTC condition 7: reads revision follow-up counts from
 * `factory_steering_revision_followups`. Returns undefined when the table is absent.
 */
export function readRevisionFollowUps(
  db: NodeSqlite.DatabaseSync,
): RevisionFollowUpRead | undefined {
  const table = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_steering_revision_followups'",
    )
    .get();
  if (table === undefined) return undefined;
  const rows = db
    .prepare("SELECT state, failure FROM factory_steering_revision_followups")
    .all() as Array<{ readonly state: string; readonly failure: string | null }>;
  let sent = 0;
  let delivered = 0;
  let failed = 0;
  const failedCounts = new Map<string, number>();
  for (const row of rows) {
    if (row.state === "sent") sent += 1;
    else if (row.state === "delivered") delivered += 1;
    else if (row.state === "failed") {
      failed += 1;
      const reason = row.failure ?? "unknown";
      failedCounts.set(reason, (failedCounts.get(reason) ?? 0) + 1);
    }
  }
  const failedByReason = Object.fromEntries(
    [...failedCounts.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
  );
  return { total: rows.length, sent, delivered, failed, failedByReason };
}

/**
 * Fable 2026-12-08 22:32 UTC condition 7: reads `delivery_path` counts from
 * `factory_steering_commands`. Returns undefined on pre-migration-37 databases or when the table
 * is absent.
 */
export function readDeliveryPaths(
  db: NodeSqlite.DatabaseSync,
): Readonly<Record<string, number>> | undefined {
  const columns = new Set(
    (
      db.prepare("PRAGMA table_info(factory_steering_commands)").all() as Array<{
        readonly name: string;
      }>
    ).map((col) => col.name),
  );
  if (!columns.has("delivery_path")) return undefined;
  const rows = db
    .prepare(
      `SELECT delivery_path AS path, COUNT(*) AS n
       FROM factory_steering_commands
       WHERE delivery_path IS NOT NULL
       GROUP BY delivery_path
       ORDER BY delivery_path`,
    )
    .all() as Array<{ readonly path: string; readonly n: number }>;
  return Object.fromEntries(rows.map((row) => [row.path, row.n]));
}

const TOOL_NAME = /^[A-Za-z0-9_-]+$/;

/** The input as an object: SQLite gives JSON text, and an input stored as JSON text is one more. */
const parsedInput = (input: unknown): unknown => {
  let value = input;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
};

/** The bare tool name a call reached, or null when it cannot be read. */
function calledTool(row: BuilderToolCallRow): { tool: string; via: WithheldCall["via"] } | null {
  const prefix = T3_TOOL_PREFIXES.find((each) => row.toolName.startsWith(each));
  if (prefix === undefined) return null;
  const bare = row.toolName.slice(prefix.length);
  if (!TOOL_NAME.test(bare)) return null;
  if (bare !== "tool_call") return { tool: bare, via: "direct" };
  const input = parsedInput(row.input);
  const name =
    typeof input === "object" && input !== null ? (input as { name?: unknown }).name : undefined;
  // The server trims the name before it dispatches (Sol S6).
  const trimmed = typeof name === "string" ? name.trim() : "";
  return TOOL_NAME.test(trimmed) ? { tool: trimmed, via: "tool_call" } : null;
}

/** The trial's effective allowlist, from Composer's own function (Fable 22:11 and 22:16 UTC). */
export const builderMayCall = (tool: string, publishFixtureEnabled: boolean) =>
  builderAllowedMcpTools(publishFixtureEnabled).has(tool);

export function classifyBuilderToolCalls(
  rows: ReadonlyArray<BuilderToolCallRow>,
  options: { readonly publishFixtureEnabled: boolean },
): BuilderToolCalls {
  const allowed: Array<WithheldCall> = [];
  const refused: Array<WithheldCall> = [];
  const leaks: Array<WithheldCall> = [];
  const unparsed: Array<{ toolName: string; status: string }> = [];
  for (const row of rows) {
    const called = calledTool(row);
    if (called === null) {
      unparsed.push({ toolName: row.toolName, status: row.status });
      continue;
    }
    const target = builderMayCall(called.tool, options.publishFixtureEnabled)
      ? allowed
      : row.status === "failed"
        ? refused
        : leaks;
    target.push({ ...called, status: row.status });
  }
  return { allowed, refused, leaks, unparsed };
}

const counted = (calls: ReadonlyArray<WithheldCall>) => {
  const byTool = new Map<string, number>();
  for (const each of calls) byTool.set(each.tool, (byTool.get(each.tool) ?? 0) + 1);
  return [...byTool]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([tool, n]) => `\`${tool}\` ${n}`)
    .join(", ");
};

export const CODEX_LOWER_BOUND_SENTENCE =
  "Codex may emit no item for a direct call to a tool its server does not list, so the Codex count is a lower bound (Fable 21:50 UTC condition 3).";

/** Gate leaks, one line each, for the report's list of what is missing or blocks. */
export function builderGateLeaks(records: ReadonlyArray<BuilderToolsRecord>): Array<string> {
  return records.flatMap((record) =>
    record.leaks.map(
      (leak) =>
        `**GATE LEAK** in trial ${record.trialId} (${record.harness}): withheld tool \`${leak.tool}\` (${leak.via}) ended \`${leak.status}\`, not \`failed\`. The trial does not count, the run stops and goes to Fable, and D9 condition 3 reopens (Fable 21:50 UTC condition 1).`,
    ),
  );
}

const formatClassification = (each: BuilderClassificationRecord): string => {
  const cause =
    each.refusal != null && each.refusal.length > 0
      ? `${each.cause ?? "no cause"}/${each.refusal}`
      : (each.cause ?? "no cause");
  return `${each.classification} ${each.confidence ?? "no confidence"} (${cause}, ${each.model ?? "no model"})`;
};

const formatCountMap = (counts: Readonly<Record<string, number>>): string => {
  const entries = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? "none" : entries.map(([key, n]) => `\`${key}\` ${n}`).join(", ");
};

const formatRevisionFollowUps = (followUps: RevisionFollowUpRead): string => {
  if (followUps.total === 0) return "revision follow-ups 0";
  const failedDetail =
    followUps.failed === 0 ? "" : ` [${formatCountMap(followUps.failedByReason)}]`;
  return `revision follow-ups ${followUps.total} (sent ${followUps.sent}, delivered ${followUps.delivered}, failed ${followUps.failed}${failedDetail})`;
};

/** The report's section: refused calls per trial and per harness, leaks, unparsed names. */
export function renderBuilderToolLines(records: ReadonlyArray<BuilderToolsRecord>): Array<string> {
  return (["claudeAgent", "codex"] as const).flatMap((harness) => {
    const mine = records.filter((each) => each.harness === harness);
    const read = mine.filter((each) => each.error === undefined);
    const refused = read.flatMap((each) => each.refused);
    return [
      `- ${harness}: ${read.length} trials read${mine.length === read.length ? "" : `, **${mine.length - read.length} not read**`}; refused calls to withheld tools ${refused.length}${refused.length === 0 ? "" : ` (${counted(refused)})`}; gate leaks ${read.flatMap((each) => each.leaks).length}; unparsed names ${read.flatMap((each) => each.unparsed).length}.${harness === "codex" ? ` ${CODEX_LOWER_BOUND_SENTENCE}` : ""}`,
      ...mine.flatMap((record) => {
        if (record.error !== undefined)
          return [
            `  - ${record.trialId}: **not read** (${record.error}); calls unknown, not zero.`,
          ];
        const parts = [
          `publish fixture ${record.publishFixtureEnabled ? "on" : "off"}`,
          `refused ${record.refused.length}${record.refused.length === 0 ? "" : ` (${counted(record.refused)})`}`,
          ...(record.leaks.length === 0 ? [] : [`**gate leaks ${record.leaks.length}**`]),
          ...(record.unparsed.length === 0
            ? []
            : [
                `unparsed ${record.unparsed.map((each) => `\`${each.toolName}\` (${each.status})`).join(", ")}`,
              ]),
          record.classifications === null
            ? "classifications not read"
            : record.classifications.length === 0
              ? "no Send classified"
              : `classified ${record.classifications.map(formatClassification).join("; ")}`,
          ...(record.deliveryPaths === undefined
            ? []
            : [`delivery paths ${formatCountMap(record.deliveryPaths)}`]),
          ...(record.revisionFollowUps === undefined
            ? []
            : [formatRevisionFollowUps(record.revisionFollowUps)]),
        ];
        return [`  - ${record.trialId}: ${parts.join("; ")}.`];
      }),
    ];
  });
}

/**
 * Fable 2026-12-08 22:32 UTC condition 7: per-harness totals and per-trial breakdown of revision
 * follow-ups and delivery paths. Records without these optional fields (older Pass 2 / Scope A
 * JSONs) are counted as not recorded rather than zero.
 */
export function renderRevisionDeliveryLines(
  records: ReadonlyArray<BuilderToolsRecord>,
): Array<string> {
  return (["claudeAgent", "codex"] as const).flatMap((harness) => {
    const mine = records.filter((each) => each.harness === harness);
    if (mine.length === 0) return [`- ${harness}: no trials read.`];
    const read = mine.filter((each) => each.error === undefined);
    const withFollowUps = read.filter((each) => each.revisionFollowUps !== undefined);
    const withPaths = read.filter((each) => each.deliveryPaths !== undefined);
    const totalFollowUps = withFollowUps.reduce(
      (sum, each) => sum + (each.revisionFollowUps?.total ?? 0),
      0,
    );
    const sentFollowUps = withFollowUps.reduce(
      (sum, each) => sum + (each.revisionFollowUps?.sent ?? 0),
      0,
    );
    const deliveredFollowUps = withFollowUps.reduce(
      (sum, each) => sum + (each.revisionFollowUps?.delivered ?? 0),
      0,
    );
    const failedFollowUps = withFollowUps.reduce(
      (sum, each) => sum + (each.revisionFollowUps?.failed ?? 0),
      0,
    );
    const failedByReason = new Map<string, number>();
    for (const each of withFollowUps) {
      for (const [reason, count] of Object.entries(each.revisionFollowUps?.failedByReason ?? {})) {
        failedByReason.set(reason, (failedByReason.get(reason) ?? 0) + count);
      }
    }
    const pathCounts = new Map<string, number>();
    for (const each of withPaths) {
      for (const [path, count] of Object.entries(each.deliveryPaths ?? {})) {
        pathCounts.set(path, (pathCounts.get(path) ?? 0) + count);
      }
    }
    const aggregatedFollowUps: RevisionFollowUpRead = {
      total: totalFollowUps,
      sent: sentFollowUps,
      delivered: deliveredFollowUps,
      failed: failedFollowUps,
      failedByReason: Object.fromEntries(
        [...failedByReason.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
      ),
    };
    const aggregatedPaths = Object.fromEntries(
      [...pathCounts.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
    );
    const followUpSummary =
      withFollowUps.length === 0
        ? "revision follow-ups not recorded"
        : `${formatRevisionFollowUps(aggregatedFollowUps)} (${withFollowUps.length} of ${mine.length} trials)`;
    const pathSummary =
      withPaths.length === 0
        ? "delivery paths not recorded"
        : `delivery paths ${formatCountMap(aggregatedPaths)} (${withPaths.length} of ${mine.length} trials)`;
    return [
      `- ${harness}: ${pathSummary}; ${followUpSummary}.`,
      ...mine.flatMap((record) => {
        if (record.error !== undefined) {
          return [`  - ${record.trialId}: **not read** (${record.error}).`];
        }
        if (record.deliveryPaths === undefined && record.revisionFollowUps === undefined) {
          return [];
        }
        const parts = [
          record.deliveryPaths === undefined
            ? "delivery paths not recorded"
            : `delivery paths ${formatCountMap(record.deliveryPaths)}`,
          record.revisionFollowUps === undefined
            ? "revision follow-ups not recorded"
            : formatRevisionFollowUps(record.revisionFollowUps),
        ];
        return [`  - ${record.trialId}: ${parts.join("; ")}.`];
      }),
    ];
  });
}
