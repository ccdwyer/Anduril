import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { extractBearerToken } from "../fleet/registry/WorkerAuthMiddleware.ts";
import { getWorkerRegistryAdmin } from "../fleet/registry/WorkerRegistry.ts";
import { ReviewRoute } from "./AgentRoutes.ts";
import { hasChoices, mayTakeBuild } from "./BuilderChoice.ts";
import { queueClient } from "./QueueClient.ts";
import * as JobStore from "./JobStore.ts";
import { buildsDecision, recordBuildsCancellations } from "../execution/BuildsSwitch.ts";
import {
  ActionPin,
  CheckNotRunReason,
  Claim,
  IndeterminateReason,
  JobSpec,
  ProgramName,
  Receipt,
} from "./Protocol.ts";
import { offeredScript, suggestedChecks } from "./RemoteCheck.ts";

const encodeRoute = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...ReviewRoute.fields,
      repairProfile: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{24}$/))),
      needsSetup: Schema.optionalKey(Schema.Literal(true)),
      updated: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
);
const { projectId, actionId, version, contentSha256 } = ActionPin.fields;
const pin = Schema.Struct({
  projectId,
  actionId,
  version,
  contentSha256,
  model: ActionPin.fields.model,
});
const lease = { jobId: JobSpec.fields.jobId, leaseToken: Claim.fields.leaseToken };
const NotRunBody = Schema.Struct({
  ...lease,
  reason: CheckNotRunReason,
  program: Schema.optionalKey(ProgramName),
});
const isCheckNotRun = Schema.is(NotRunBody);
const decodeSetup = Schema.decodeUnknownOption(Schema.Struct({ projectId: ProjectId }), {
  onExcessProperty: "error",
});
const decodeScript = Schema.decodeUnknownOption(
  Schema.Struct({ projectId, actionId, version, contentSha256 }),
  { onExcessProperty: "error" },
);
const decode = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      operation: Schema.Literal("pull"),
      body: Schema.Struct({ actions: Schema.Array(pin).check(Schema.isMaxLength(256)) }),
    }),
    Schema.Struct({ operation: Schema.Literal("snapshot"), body: Schema.Struct(lease) }),
    Schema.Struct({ operation: Schema.Literal("renew"), body: Schema.Struct(lease) }),
    Schema.Struct({
      operation: Schema.Literal("finish"),
      body: Schema.Struct({ ...lease, receipt: Receipt }),
    }),
    Schema.Struct({
      operation: Schema.Literal("abandon"),
      body: Schema.Union([Schema.Struct({ ...lease, reason: IndeterminateReason }), NotRunBody]),
    }),
  ]),
  { onExcessProperty: "error" },
);

const factoryOn = Config.Boolean("T3CODE_FACTORY").pipe(Effect.orElseSucceed(() => false));
const headers = { "cache-control": "no-store" };
const response = (status: number, body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers });
const unauthorized = () => response(401, { error: "invalid_worker_credential" });
const denied = () => response(403, { error: "worker_not_eligible" });
const stale = () => response(409, { error: "lease_rejected" });
const idle = () => HttpServerResponse.empty({ status: 204, headers });

const removalResponse = Effect.fn("WorkerHttp.removalResponse")(function* (
  workerId: WorkerId,
  request: HttpServerRequest.HttpServerRequest,
) {
  const token = extractBearerToken(request.headers.authorization ?? null);
  const admin = getWorkerRegistryAdmin(yield* WorkerRegistryPort);
  if (!admin || !token || !(yield* Effect.isSuccess(admin.authorizeWorkspaceWipe(workerId, token))))
    return unauthorized();
  return HttpServerResponse.jsonUnsafe(
    { error: "worker_revoked" },
    { status: 401, headers: { ...headers, "x-factory-worker-wipe": "requested" } },
  );
});

export type WorkerJobOperation =
  | "setup"
  | "manifest"
  | "script"
  | "pull"
  | "renew"
  | "finish"
  | "snapshot"
  | "abandon";

export const handleWorkerJob = Effect.fn("WorkerHttp.handleWorkerJob")(
  function* (
    request: HttpServerRequest.HttpServerRequest,
    workerId: WorkerId,
    operation: WorkerJobOperation,
  ) {
    if (request.method !== "POST") return response(405, { error: "post_required" });
    const bearerToken = extractBearerToken(request.headers.authorization ?? null);
    if (!bearerToken) return unauthorized();
    const registry = yield* WorkerRegistryPort;
    // Only setup accepts an unsigned one-time code. Check the digest under the exchange lock.
    if (operation !== "setup")
      yield* registry.authenticateWorkerToken(workerId, bearerToken, {
        requiredKind: "enrollment",
      });
    if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return response(415, { error: "json_required" });
    const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
    if (operation === "setup") {
      const setup = decodeSetup(body);
      if (Option.isNone(setup)) return response(400, { error: "invalid_request" });
      const admin = getWorkerRegistryAdmin(registry);
      if (!admin) return denied();
      // A worker without its own manifest can start only with a suggested check, so keep its code until there is one.
      if (request.headers["x-factory-worker-setup"] === "checks") {
        const worker = yield* admin.checkSetupCode(workerId, setup.value.projectId, bearerToken);
        const offered = yield* suggestedChecks(setup.value.projectId, worker.capabilities);
        if (offered.reason)
          return response(409, { error: "worker_not_ready", reason: offered.reason });
      }
      const exchanged = yield* admin.exchangeSetupCode(
        workerId,
        setup.value.projectId,
        bearerToken,
      );
      return response(200, {
        token: exchanged.enrollmentToken,
        hostName: exchanged.worker.hostName,
      });
    }
    if (operation === "manifest" || operation === "script") {
      const pin = operation === "script" ? decodeScript(body) : Option.none();
      const setup: Option.Option<{ readonly projectId: string }> =
        operation === "script" ? pin : decodeSetup(body);
      if (Option.isNone(setup)) return response(400, { error: "invalid_request" });
      const worker = yield* registry.authenticateWorkerToken(workerId, bearerToken, {
        requiredKind: "enrollment",
      });
      if (
        worker.labels.dispatch !== "distributed" ||
        worker.allowedProjectIds?.length !== 1 ||
        worker.allowedProjectIds[0] !== setup.value.projectId
      )
        return denied();
      if (operation === "manifest")
        return response(200, yield* suggestedChecks(setup.value.projectId, worker.capabilities));
      if (Option.isNone(pin)) return response(400, { error: "invalid_request" });
      const script = yield* offeredScript(pin.value.projectId, worker.capabilities, pin.value);
      if (!script) return response(404, { error: "script_unavailable" });
      return response(200, { script: script.toString("base64") });
    }
    const parsed = decode({ operation, body });
    if (Option.isNone(parsed)) return response(400, { error: "invalid_request" });
    const input = parsed.value;
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* queueClient;
    const stored = Effect.provideService(SqlClient.SqlClient, queue);
    const operationCheck = sql.withTransaction(
      Effect.gen(function* () {
        // Revalidate enrollment and read the current operator policy under the same
        // write transaction as the lease mutation, including after a slow request body.
        const { worker, wipePending } = yield* registry.checkIn({ workerId, bearerToken });
        const projects = worker.allowedProjectIds;
        if (
          wipePending ||
          worker.labels.dispatch !== "distributed" ||
          worker.headlessSlotsTotal < 1 ||
          !projects?.length ||
          (worker.isolationMode === "one_worker_per_project" && projects.length !== 1) ||
          (worker.status !== "active" && worker.status !== "draining")
        )
          return denied();
        const occupied = yield* sql`SELECT 1 FROM factory_scheduler_slots
        WHERE worker_id = ${workerId} AND occupied_by_request_id IS NOT NULL LIMIT 1`;
        if (occupied.length) return denied();
        const allowed = new Set<string>(projects);
        if (input.operation === "pull") {
          if (request.headers["x-factory-builder"] === "retry") return idle();
          if (yield* hasChoices(sql)) {
            const [action] = input.body.actions;
            const proof = request.headers["x-factory-builder"];
            const profile = request.headers["x-factory-builder-profile"];
            const repairProfile = profile && /^[a-f0-9]{24}$/.test(profile) ? profile : undefined;
            const capability =
              worker.capabilities.find((c) => !c.startsWith("os.")) ?? worker.capabilities[0];
            if (
              input.body.actions.length === 1 &&
              projects.length === 1 &&
              action &&
              action.projectId === projects[0] &&
              action.actionId === "build.codex" &&
              action.version === 1 &&
              action.model &&
              capability &&
              (proof === "snapshot" || proof === "local" || proof === "login" || proof === "setup")
            ) {
              const route = yield* encodeRoute({
                projectId: action.projectId,
                workerId,
                model: action.model,
                contentSha256: action.contentSha256,
                capability,
                syncFromCoordinator: proof === "snapshot",
                ...(proof === "setup"
                  ? {
                      needsSetup: true as const,
                      ...(request.headers["x-factory-builder-updated"] === "1"
                        ? { updated: true as const }
                        : {}),
                    }
                  : {}),
                ...(repairProfile && (proof === "setup" || proof === "login")
                  ? { repairProfile }
                  : {}),
              });
              yield* sql`INSERT INTO factory_builder_reports(worker_id,route,signed_in,reported_at_ms)
                VALUES(${workerId},${route},${proof === "login" || proof === "setup" ? 0 : 1},${yield* Clock.currentTimeMillis})
                ON CONFLICT(worker_id) DO UPDATE SET route=excluded.route,signed_in=excluded.signed_in,reported_at_ms=excluded.reported_at_ms,renewed_at_ms=NULL`;
            } else yield* sql`DELETE FROM factory_builder_reports WHERE worker_id=${workerId}`;
          }
          if (
            request.headers["x-factory-builder"] === "setup" ||
            request.headers["x-factory-builder"] === "login"
          )
            return idle();
          // A denial stops the worker process. Keep authenticated workers
          // polling during maintenance without letting them claim new jobs.
          if (worker.status === "draining" || worker.blockedPools?.includes("headless"))
            return idle();
          // With Factory off, nothing here follows a job. Queued ones wait until it is on again.
          if (!(yield* factoryOn)) return idle();
          // A project whose builds are off gets no new work. Only a confirmed off cancels its queued
          // jobs; a setting or switch that couldn't be read just refuses this claim.
          const switchedOff = new Set<string>();
          for (const projectId of new Set(input.body.actions.map((action) => action.projectId))) {
            if (!allowed.has(projectId)) continue;
            const off = yield* buildsDecision(sql, projectId);
            if (!off) continue;
            switchedOff.add(projectId);
            if (off !== "unchecked" && off !== "unreadable")
              yield* recordBuildsCancellations(
                sql,
                yield* JobStore.cancelQueuedForProject(projectId).pipe(stored),
                off,
                yield* Clock.currentTimeMillis,
              );
          }
          // The builder can change after a build is queued. Decide again here, so the last change wins.
          const builds = new Set<string>();
          for (const { projectId, actionId } of input.body.actions)
            if (
              actionId === "build.codex" &&
              projects.length === 1 &&
              allowed.has(projectId) &&
              !switchedOff.has(projectId) &&
              (yield* mayTakeBuild(sql, queue, projectId, workerId))
            )
              builds.add(projectId);
          const actions = input.body.actions
            .filter(
              (action) =>
                (action.actionId !== "build.codex" || builds.has(action.projectId)) &&
                allowed.has(action.projectId) &&
                !switchedOff.has(action.projectId) &&
                ((action.actionId !== "review.codex" && action.actionId !== "build.codex") ||
                  projects.length === 1),
            )
            .map((action) => ({ ...action, capabilities: worker.capabilities }));
          if (!actions.length) return idle();
          const claim = yield* JobStore.claim({
            workerId,
            slots: worker.headlessSlotsTotal,
            actions,
          }).pipe(stored);
          return claim === null ? idle() : response(200, claim);
        }
        const { jobId, leaseToken } = input.body;
        const view = yield* JobStore.status(jobId).pipe(stored);
        if (!view || view.workerId !== workerId || view.state === "indeterminate") return stale();
        if (
          ((view.job.actionId === "review.codex" || view.job.actionId === "build.codex") &&
            projects.length !== 1) ||
          !allowed.has(view.job.projectId) ||
          !worker.capabilities.some((c) => c === view.job.capability)
        )
          return denied();
        if (input.operation === "snapshot") {
          yield* JobStore.assertSnapshotLease(workerId, jobId, leaseToken).pipe(stored);
          return null;
        }
        if (input.operation === "renew") {
          const renewal = yield* JobStore.renew(workerId, jobId, leaseToken).pipe(stored);
          if (view.job.actionId === "build.codex")
            yield* Effect.gen(function* () {
              if (!(yield* hasChoices(sql))) return;
              yield* sql`UPDATE factory_builder_reports SET renewed_at_ms=${yield* Clock.currentTimeMillis}
              WHERE worker_id=${workerId} AND json_extract(route,'$.projectId')=${view.job.projectId}
              AND json_extract(route,'$.contentSha256')=${view.job.contentSha256}`;
            }).pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not record builder contact after lease renewal."),
              ),
            );
          return response(200, renewal);
        }
        if (input.operation === "abandon") {
          const { body } = input;
          const { reason } = body;
          yield* (
            isCheckNotRun(body)
              ? JobStore.reportNotRun(workerId, jobId, leaseToken, body.reason, body.program)
              : JobStore.abandon(workerId, jobId, leaseToken, body.reason)
          ).pipe(stored);
          yield* Effect.logWarning("A worker gave a job back without a verdict.", {
            workerId,
            jobId,
            projectId: view.job.projectId,
            reason,
          });
          return response(200, { accepted: true });
        }
        yield* JobStore.finish(workerId, jobId, leaseToken, input.body.receipt).pipe(stored);
        return response(200, { accepted: true });
      }),
    );
    const first = yield* operationCheck;
    if (first !== null) return first;
    if (input.operation !== "snapshot") return denied();
    // An S3 GET must not own the registry writer lock. Validate the mutable
    // worker policy again after I/O, before handing any bytes to the requester.
    const pack = yield* JobStore.readSnapshot(
      workerId,
      input.body.jobId,
      input.body.leaseToken,
    ).pipe(
      stored,
      Effect.catchIf(
        (error) => error._tag === "JobStoreError" && error.reason === "not-found",
        () => Effect.succeed(null),
      ),
    );
    if (pack === null) return response(404, { error: "snapshot_missing" });
    const final = yield* operationCheck;
    if (final !== null) return final;
    return response(200, { pack: Buffer.from(pack).toString("base64") });
  },
  (effect, request, workerId, operation) =>
    effect.pipe(
      Effect.catch((error) => {
        if (
          error._tag === "WorkerRegistryError" &&
          error.reason === "worker_revoked" &&
          operation !== "setup"
        )
          return removalResponse(workerId, request);
        if (error._tag === "WorkerRegistryError" && error.reason !== "store")
          return Effect.succeed(unauthorized());
        if (error._tag === "JobStoreError" && error.reason !== "storage")
          return Effect.succeed(stale());
        return Effect.succeed(response(503, { error: "worker_service_unavailable" }));
      }),
    ),
);
