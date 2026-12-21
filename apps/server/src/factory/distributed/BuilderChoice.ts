import {
  FactoryFleetError,
  FLEET_CHECK_IN_TIMEOUT_MS,
  LOCAL_COORDINATOR_WORKER_ID,
  type FactoryFleetListWorkersResult,
  type FactoryWorkItemOperation,
  type WorkerDescriptor,
  type WorkerId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { memberProviderPins } from "../execution/MemberProviders.ts";
import { builderDefaults, readSavedBuilderModel } from "../execution/BuilderModel.ts";
import { resolveServerProjectWorkspaceBinding } from "../execution/ProjectWorkspaceBinding.ts";
import { builderSetting, reviewRoutes, ReviewRoute } from "./AgentRoutes.ts";

type Sql = SqlClient.SqlClient;
type Builder = NonNullable<FactoryFleetListWorkersResult["builder"]>;
const validModel = Schema.is(ReviewRoute.fields.model);
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(ReviewRoute));
const unavailable = (name?: string) =>
  new FactoryFleetError({
    reason: "invalid_input",
    message: name
      ? `Factory cannot start a build on ${name}. Check the trusted project and choose a computer in Connections → Workers.`
      : "Check the selected computer in Connections → Workers and try again.",
  });

// Standalone intake and worker services can run without the execution ledger.
export const hasChoices = (sql: Sql) =>
  sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_builder_choices'`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

const choices = Effect.fn("BuilderChoice.choices")(function* (sql: Sql, project?: string) {
  if (!(yield* hasChoices(sql))) return [];
  if (!(yield* sql`SELECT 1 FROM factory_builder_choices LIMIT 1`).length) return [];
  const now = yield* Clock.currentTimeMillis;
  return yield* sql<{
    project_id: string;
    worker_id: WorkerId;
    name: string;
    route: string;
    reason: "removed" | "setup" | "away" | null;
  }>`
    SELECT c.*, CASE
      WHEN w.worker_id IS NULL OR w.status='revoked' THEN 'removed'
      WHEN w.headless_slots_total<1 OR json_extract(w.labels_json,'$.dispatch') IS NOT 'distributed'
        OR json_array_length(w.allowed_project_ids_json) IS NOT 1 OR json_extract(w.allowed_project_ids_json,'$[0]') IS NOT c.project_id
        OR r.route IS NOT c.route OR r.signed_in IS NOT 1 THEN 'setup'
      WHEN w.status<>'active' OR w.health_note LIKE 'health:sleep%'
        OR COALESCE(r.renewed_at_ms,r.reported_at_ms) NOT BETWEEN ${now - FLEET_CHECK_IN_TIMEOUT_MS} AND ${now} THEN 'away'
    END AS reason
    FROM factory_builder_choices c LEFT JOIN factory_builder_reports r ON c.worker_id=r.worker_id
    LEFT JOIN factory_fleet_workers w ON w.worker_id=c.worker_id
    ${project === undefined ? sql`` : sql`WHERE c.project_id=${project}`}`;
});

const projectModel = Effect.fn("BuilderChoice.projectModel")(function* (sql: Sql, project: string) {
  const saved = yield* readSavedBuilderModel(sql, project);
  const defaults = builderDefaults(
    saved,
    yield* Config.String("T3CODE_FACTORY_DEFAULT_PROVIDER").pipe(Effect.orElseSucceed(() => "")),
    yield* Config.String("T3CODE_FACTORY_DEFAULT_MODEL").pipe(Effect.orElseSucceed(() => "")),
  );
  return {
    requiredModel: defaults.model,
    eligible: defaults.providerFamily === "codex" && !saved?.effort && validModel(defaults.model),
  };
});

export const waitingBuilders = Effect.fn("BuilderChoice.waitingBuilders")(function* (sql: Sql) {
  const waiting = new Map<string, NonNullable<FactoryWorkItemOperation["waitingForBuilder"]>>();
  if ((yield* builderSetting) !== undefined) return waiting;
  for (const row of yield* choices(sql)) {
    if (!row.reason || row.reason === "away") {
      const route = yield* decode(row.route);
      const { requiredModel, eligible } = yield* projectModel(sql, row.project_id);
      if (!eligible || requiredModel !== route.model) {
        waiting.set(row.project_id, {
          name: row.name,
          reason: "model",
          requiredModel,
          builderModel: route.model,
        });
        continue;
      }
    }
    if (row.reason) waiting.set(row.project_id, { name: row.name, reason: row.reason });
  }
  return waiting;
});

export const usesRemoteBuilder = Effect.fn("BuilderChoice.usesRemoteBuilder")(function* (
  sql: Sql,
  project: string,
) {
  const setting = yield* builderSetting;
  return setting === undefined
    ? (yield* choices(sql, project)).length > 0
    : setting?.some((r) => r.projectId === project);
});

/** Names a builder the picker would show as ready for this project while builds still run here. */
export const idleBuilder = Effect.fn("BuilderChoice.idleBuilder")(function* (
  sql: Sql,
  project: string,
) {
  if ((yield* builderSetting) !== undefined || !(yield* hasChoices(sql))) return undefined;
  if ((yield* choices(sql, project)).length > 0 || (yield* memberProviderPins) !== undefined)
    return undefined;
  const reviews = yield* reviewRoutes;
  const { requiredModel, eligible } = yield* projectModel(sql, project);
  if (!reviews || !eligible) return undefined;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{ worker_id: WorkerId; host_name: string; model: string }>`
    SELECT w.worker_id, w.host_name, json_extract(r.route,'$.model') AS model
    FROM factory_builder_reports r JOIN factory_fleet_workers w ON w.worker_id=r.worker_id
    WHERE json_extract(r.route,'$.projectId')=${project} AND r.signed_in=1
      AND json_extract(r.route,'$.needsSetup') IS NULL AND w.status='active' AND w.headless_slots_total>0
      AND json_extract(w.labels_json,'$.dispatch')='distributed'
      AND json_array_length(w.allowed_project_ids_json)=1 AND json_extract(w.allowed_project_ids_json,'$[0]')=${project}
      AND COALESCE(r.renewed_at_ms,r.reported_at_ms) BETWEEN ${now - FLEET_CHECK_IN_TIMEOUT_MS} AND ${now}
    ORDER BY w.host_name`;
  return rows.find(
    (r) => r.model === requiredModel && !reviews.some((review) => review.workerId === r.worker_id),
  )?.host_name;
});

export const savedBuilder = Effect.fn("BuilderChoice.savedBuilder")(function* (
  sql: Sql,
  project: string,
  reviews: readonly ReviewRoute[] | null,
) {
  const [choice] = yield* choices(sql, project);
  if (!choice) return null;
  const route = yield* decode(choice.route);
  const binding = yield* resolveServerProjectWorkspaceBinding(project, Option.some(sql));
  if (
    choice.reason === "removed" ||
    choice.reason === "setup" ||
    !binding?.repoPath ||
    binding.requiresConfirmation ||
    route.projectId !== project ||
    route.workerId !== choice.worker_id ||
    !reviews ||
    reviews.some((r) => r.workerId === route.workerId)
  )
    return yield* unavailable(choice.name);
  return route;
});

export const builderOptions = Effect.fn("BuilderChoice.builderOptions")(function* (
  sql: Sql,
  project: string,
  workers: readonly WorkerDescriptor[],
  trusted: boolean,
) {
  const setting = yield* builderSetting;
  const fixed = setting !== undefined;
  const configured = setting?.find((r) => r.projectId === project);
  const [stored] = fixed ? [] : yield* choices(sql, project);
  let selected: Builder["selected"] = stored
    ? { workerId: stored.worker_id, name: stored.name }
    : null;
  const added = workers.filter(
    (w) => w.workerId !== LOCAL_COORDINATOR_WORKER_ID && w.status !== "revoked",
  );
  const now = yield* Clock.currentTimeMillis;
  const reports = yield* sql<{
    worker_id: WorkerId;
    route: string;
    repair_profile: string | null;
    needs_setup: number | null;
    updated: number | null;
    signed_in: number;
    contact_at_ms: number;
  }>`SELECT worker_id,route,signed_in,json_extract(route,'$.repairProfile') AS repair_profile,
    json_extract(route,'$.needsSetup') AS needs_setup,json_extract(route,'$.updated') AS updated,COALESCE(renewed_at_ms,reported_at_ms) AS contact_at_ms FROM factory_builder_reports WHERE json_extract(route,'$.projectId')=${project}`;
  const reviews = yield* reviewRoutes;
  const personal = (yield* memberProviderPins) !== undefined;
  const { requiredModel, eligible } = yield* projectModel(sql, project);
  const model = eligible ? requiredModel : undefined;
  const pins = new Map<WorkerId, string>();
  const options: Builder["choices"][number][] = [];
  for (const w of added) {
    const workerId = w.workerId;
    const report = reports.find((r) => r.worker_id === workerId);
    const route = report && (yield* decode(report.route));
    function eligibility(): Builder["choices"][number]["status"] {
      if (!trusted) return "trust";
      if (personal) return "membership";
      if (!reviews || reviews.some((r) => r.workerId === workerId)) return "reviewer";
      if (
        w.allowedProjectIds?.length !== 1 ||
        w.allowedProjectIds[0] !== project ||
        w.labels.dispatch !== "distributed" ||
        !w.headlessSlotsTotal ||
        w.os === "windows"
      )
        return "project";
      if (w.status !== "active" || w.blockedPools?.includes("headless")) return "paused";
      if (!report || report.needs_setup || !route || !w.capabilities.includes(route.capability))
        return "setup";
      if (now - report.contact_at_ms > FLEET_CHECK_IN_TIMEOUT_MS || report.contact_at_ms > now)
        return "offline";
      if (!report.signed_in) return "login";
      if (model !== route.model) return "model";
      return "ready";
    }
    const status = eligibility();
    if (status === "ready" && report) pins.set(workerId, report.route);
    options.push({
      workerId,
      status,
      ...(status === "model" && route ? { requiredModel, builderModel: route.model } : {}),
      ...((status === "setup" || status === "login") && report?.repair_profile
        ? { repairProfile: report.repair_profile }
        : {}),
      ...(status === "setup" && report?.updated ? { updated: true as const } : {}),
    });
  }
  const pinned = configured && workers.find((w) => w.workerId === configured.workerId);
  const setupModel = !fixed && trusted && !personal ? model : undefined;
  if (
    stored &&
    selected &&
    pins.has(selected.workerId) &&
    stored.route !== pins.get(selected.workerId)
  )
    selected = { ...selected, needsConfirmation: true };
  const builder: Builder = {
    fixed,
    ...(setupModel ? { setupModel } : {}),
    selected: pinned ? { workerId: pinned.workerId, name: pinned.hostName } : selected,
    choices: options,
  };
  return { builder, pins };
});

export const chooseBuilder = Effect.fn("BuilderChoice.chooseBuilder")(function* (
  sql: Sql,
  project: string,
  workerId: WorkerId | null,
  workers: readonly WorkerDescriptor[],
) {
  if ((yield* builderSetting) !== undefined) return yield* unavailable();
  if (workerId === null) {
    yield* sql`DELETE FROM factory_builder_choices WHERE project_id=${project}`;
    return;
  }
  const binding = yield* resolveServerProjectWorkspaceBinding(project, Option.some(sql));
  const result = yield* builderOptions(
    sql,
    project,
    workers,
    !!binding?.repoPath && !binding.requiresConfirmation,
  );
  const route = result?.pins.get(workerId);
  const worker = workers.find((w) => w.workerId === workerId);
  if (!route || !worker) return yield* unavailable();
  yield* sql`INSERT INTO factory_builder_choices(project_id,worker_id,name,route) VALUES(${project},${workerId},${worker.hostName},${route})
  ON CONFLICT(project_id) DO UPDATE SET worker_id=excluded.worker_id,name=excluded.name,route=excluded.route`;
});
