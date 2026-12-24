// oxlint-disable-next-line effecttsgo/node-builtin-import -- Cryptographically random nonces, HMAC-SHA256 signing, and constant-time verification for LV-1 media grants.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryLiveViewingError,
  type LiveViewingGrant,
  type LiveViewingNetworkPath,
  type LiveViewingProjectSetting,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import {
  type CheckRunViewerAccessInput,
  DEFAULT_MEDIA_GRANT_TTL_MS,
  type GrantRunViewerAccessInput,
  type IssueMediaGrantInput,
  LiveViewingPolicyPort,
  type LiveViewingRevocationEvent,
  type LiveViewingRevocationHandler,
  MAX_MEDIA_GRANT_TTL_MS,
  type RevokeViewerInput,
  type RevokeViewerResult,
  type SetLiveViewingProjectEnabledInput,
  type SetLiveViewingProjectEnabledResult,
  type ValidateAndConsumeGrantInput,
} from "../ports/LiveViewingPolicyPort.ts";

const isFactoryLiveViewingError = Schema.is(FactoryLiveViewingError);

/** Administrative roles permitted to toggle per-project live viewing (`LV-5`). */
export const LIVE_VIEWING_ADMIN_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "owner",
  "operator",
  "workflow_admin",
]);

/** Roles permitted to revoke viewer grants/sessions (`S4-09`). */
const LIVE_VIEWING_REVOKE_ROLES: ReadonlySet<FactoryProjectRole> = new Set(["owner", "operator"]);

const hasAdminRole = (roles: ReadonlyArray<FactoryProjectRole>): boolean =>
  roles.some((role) => LIVE_VIEWING_ADMIN_ROLES.has(role));

const hasRevokeRole = (roles: ReadonlyArray<FactoryProjectRole>): boolean =>
  roles.some((role) => LIVE_VIEWING_REVOKE_ROLES.has(role));

const TOKEN_PREFIX = "lv_tok_";
const textEncoder = new TextEncoder();

const sha256Hex = (input: string | Uint8Array): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

/**
 * Normalizes an HMAC key. When no secret is provided, generates a random 32-byte per-process key
 * (so outstanding short-lived media grants are invalidated on server restart; see S4-24).
 */
const normalizeHmacKey = (secret?: string | Uint8Array): Uint8Array => {
  if (secret === undefined) {
    return NodeCrypto.randomBytes(32);
  }
  return NodeCrypto.createHash("sha256").update(secret).digest();
};

const timingSafeEqualStrings = (expected: string, actual: string): boolean => {
  const expectedBytes = textEncoder.encode(expected);
  const actualBytes = textEncoder.encode(actual);
  if (expectedBytes.length !== actualBytes.length) {
    return false;
  }
  return NodeCrypto.timingSafeEqual(expectedBytes, actualBytes);
};

interface GrantSignaturePayload {
  readonly grantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly viewerId: string;
  readonly networkPath: LiveViewingNetworkPath;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly nonce: string;
}

const computeGrantSignature = (hmacKey: Uint8Array, payload: GrantSignaturePayload): string =>
  NodeCrypto.createHmac("sha256", hmacKey)
    .update(
      [
        payload.grantId,
        payload.projectId,
        payload.runId,
        payload.viewerId,
        payload.networkPath,
        String(payload.issuedAtMs),
        String(payload.expiresAtMs),
        payload.nonce,
      ].join("|"),
      "utf8",
    )
    .digest("base64url");

const computeTokenHashSha256 = (
  hmacKey: Uint8Array,
  grantId: string,
  accessToken: string,
): string =>
  NodeCrypto.createHmac("sha256", hmacKey)
    .update(`${grantId}\0${accessToken}`, "utf8")
    .digest("hex");

const parseAccessToken = (
  accessToken: string,
): { readonly nonce: string; readonly signature: string } | null => {
  if (!accessToken.startsWith(TOKEN_PREFIX)) return null;
  const remainder = accessToken.slice(TOKEN_PREFIX.length);
  const dotIndex = remainder.indexOf(".");
  if (dotIndex <= 0 || dotIndex !== remainder.lastIndexOf(".")) return null;
  const nonce = remainder.slice(0, dotIndex);
  const signature = remainder.slice(dotIndex + 1);
  if (nonce.length === 0 || signature.length === 0) return null;
  return { nonce, signature };
};

interface ProjectSettingRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly updated_by: string | null;
  readonly updated_at_ms: number;
}

interface MediaGrantRow {
  readonly grant_id: string;
  readonly project_id: string;
  readonly run_id: string;
  readonly viewer_id: string;
  readonly network_path: LiveViewingNetworkPath;
  readonly token_hash_sha256: string;
  readonly issued_at_ms: number;
  readonly expires_at_ms: number;
  readonly used_at_ms: number | null;
  readonly revoked_at_ms: number | null;
}

interface RevocationLogRow {
  readonly event_id: string;
  readonly kind: "viewer_revoked" | "project_disabled";
  readonly project_id: string;
  readonly viewer_id: string | null;
  readonly run_id: string | null;
  readonly actor_id: string;
  readonly reason: string;
  readonly revoked_grant_count: number;
  readonly terminated_session_count: number;
  readonly occurred_at_ms: number;
}

export interface LiveViewingRevocationLogEntry {
  readonly eventId: string;
  readonly kind: "viewer_revoked" | "project_disabled";
  readonly projectId: ProjectId;
  readonly viewerId: SteeringAuthorId | null;
  readonly runId: FactoryRunId | null;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly revokedGrantCount: number;
  readonly terminatedSessionCount: number;
  readonly occurredAtMs: number;
}

export interface LiveViewingPolicyServiceOptions {
  /**
   * Optional HMAC signing key for short-lived media grants.
   * Defaults to a cryptographically random 32-byte key per service instance (grants do not survive restarts).
   */
  readonly hmacSecret?: string | Uint8Array;
  /** Optional default TTL override (must stay within 1..MAX_MEDIA_GRANT_TTL_MS). */
  readonly defaultGrantTtlMs?: number;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /**
   * Opt-in test escape hatch allowing policy checks when neither `OrgRolePolicyPort` nor
   * `ProjectRolePort` is provided. Production MUST fail closed (`false` / omitted).
   */
  readonly allowMissingRolePolicyForTests?: boolean;
}

export type LiveViewingPolicyServiceShape = LiveViewingPolicyPort["Service"] & {
  readonly listRevocationLog: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<LiveViewingRevocationLogEntry>, FactoryLiveViewingError>;
};

/**
 * `LV-1` / `LV-5` SQLite-backed live-viewing policy and short-lived media grant authority.
 * Off-by-default per project, hash-only token persistence, and synchronous revocation fan-out.
 */
export class LiveViewingPolicyService extends Context.Service<
  LiveViewingPolicyService,
  LiveViewingPolicyServiceShape
>()("t3/factory/liveViewing/auth/LiveViewingPolicyService") {}

const mapStorageError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryLiveViewingError =>
    isFactoryLiveViewingError(cause)
      ? cause
      : new FactoryLiveViewingError({
          reason: "storage_error",
          message: `${operation} failed: ${String(cause)}`,
          ...(projectId !== undefined ? { projectId } : {}),
        });

const rowToRevocationLogEntry = (row: RevocationLogRow): LiveViewingRevocationLogEntry => ({
  eventId: row.event_id,
  kind: row.kind,
  projectId: ProjectId.make(row.project_id),
  viewerId: row.viewer_id !== null ? SteeringAuthorId.make(row.viewer_id) : null,
  runId: row.run_id !== null ? FactoryRunId.make(row.run_id) : null,
  actorId: SteeringAuthorId.make(row.actor_id),
  reason: row.reason,
  revokedGrantCount: row.revoked_grant_count,
  terminatedSessionCount: row.terminated_session_count,
  occurredAtMs: row.occurred_at_ms,
});

export const makeLiveViewingPolicyService = Effect.fn("LiveViewingPolicyService.make")(function* (
  options: LiveViewingPolicyServiceOptions = {},
): Effect.fn.Return<LiveViewingPolicyServiceShape, never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const hmacKey = normalizeHmacKey(options.hmacSecret);
  const defaultGrantTtlMs = options.defaultGrantTtlMs ?? DEFAULT_MEDIA_GRANT_TTL_MS;
  const revocationHandlers = new Set<LiveViewingRevocationHandler>();

  const resolveTimestampMs = Effect.fn("LiveViewingPolicyService.resolveTimestampMs")(function* (
    override: number | undefined,
    projectId?: ProjectId,
  ) {
    const value =
      override !== undefined
        ? override
        : options.now !== undefined
          ? options.now()
          : yield* Clock.currentTimeMillis;
    if (!Number.isSafeInteger(value) || value < 0) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        message: `Timestamp must be a non-negative safe integer (received ${value}).`,
        ...(projectId !== undefined ? { projectId } : {}),
      });
    }
    return value;
  });

  const resolveOrgRolePolicy = Effect.fn("LiveViewingPolicyService.resolveOrgRolePolicy")(
    function* () {
      return Option.orElse(
        yield* Effect.serviceOption(OrgRolePolicyPort),
        () => constructedOrgRolePolicy,
      );
    },
  );

  const resolveProjectRoles = Effect.fn("LiveViewingPolicyService.resolveProjectRoles")(
    function* () {
      return Option.orElse(
        yield* Effect.serviceOption(ProjectRolePort),
        () => constructedProjectRoles,
      );
    },
  );

  const appendAuditIfPresent = Effect.fn("LiveViewingPolicyService.appendAuditIfPresent")(
    function* (input: {
      readonly actorId: SteeringAuthorId;
      readonly projectId: ProjectId;
      readonly entityId: string;
      readonly summary: string;
      readonly payloadText: string;
      readonly createdAtMs: number;
    }) {
      const auditLog = Option.orElse(
        yield* Effect.serviceOption(AuditLogPort),
        () => constructedAuditLog,
      );
      if (Option.isNone(auditLog)) return;
      yield* auditLog.value
        .append({
          actorId: input.actorId,
          projectId: input.projectId,
          category: "role",
          entityId: input.entityId,
          summary: input.summary,
          payloadSha256: sha256Hex(input.payloadText),
          createdAtMs: input.createdAtMs,
        })
        .pipe(Effect.ignore);
    },
  );

  const dispatchRevocationEvent = Effect.fn("LiveViewingPolicyService.dispatchRevocationEvent")(
    function* (event: LiveViewingRevocationEvent) {
      let terminatedTotal = 0;
      for (const handler of Array.from(revocationHandlers)) {
        const terminated = yield* handler(event);
        terminatedTotal += Math.max(0, Math.trunc(terminated));
      }
      return terminatedTotal;
    },
  );

  const checkActorProjectRole = Effect.fn("LiveViewingPolicyService.checkActorProjectRole")(
    function* (
      actorId: SteeringAuthorId,
      projectId: ProjectId,
      predicate: (roles: ReadonlyArray<FactoryProjectRole>) => boolean,
      operationLabel: string,
      actorRoles?: ReadonlyArray<FactoryProjectRole>,
    ): Effect.fn.Return<boolean, FactoryLiveViewingError> {
      const orgRolePolicyOpt = yield* resolveOrgRolePolicy();
      if (Option.isSome(orgRolePolicyOpt)) {
        const decision = yield* orgRolePolicyOpt.value
          .authorize({
            actorId,
            projectId,
            action: "read_request",
          })
          .pipe(Effect.mapError(mapStorageError(operationLabel, projectId)));
        return decision.allowed && predicate(decision.matchedRoles);
      }

      const projectRolesOpt = yield* resolveProjectRoles();
      if (Option.isSome(projectRolesOpt)) {
        const principalOpt = yield* projectRolesOpt.value
          .resolveActor({ subject: actorId, scopes: [] })
          .pipe(Effect.mapError(mapStorageError(operationLabel, projectId)));
        if (Option.isSome(principalOpt)) {
          if (principalOpt.value.globalOperator) {
            return true;
          }
          return predicate(principalOpt.value.rolesByProject[projectId] ?? []);
        }

        const members = yield* projectRolesOpt.value
          .listProjectMembers(projectId)
          .pipe(Effect.mapError(mapStorageError(operationLabel, projectId)));
        const matched = members.find((member) => member.actorId === actorId);
        return matched !== undefined && predicate(matched.roles);
      }

      if (options.allowMissingRolePolicyForTests === true) {
        if (actorRoles !== undefined) {
          return predicate(actorRoles);
        }
        return true;
      }

      // Fail closed in production when no role policy service is configured (S4-23).
      return false;
    },
  );

  const canActorToggleProjectSetting = Effect.fn(
    "LiveViewingPolicyService.canActorToggleProjectSetting",
  )(function* (
    actorId: SteeringAuthorId,
    projectId: ProjectId,
    actorRoles?: ReadonlyArray<FactoryProjectRole>,
  ): Effect.fn.Return<boolean, FactoryLiveViewingError> {
    return yield* checkActorProjectRole(
      actorId,
      projectId,
      hasAdminRole,
      "Authorize project live-viewing toggle",
      actorRoles,
    );
  });

  const canActorRevokeViewer = Effect.fn("LiveViewingPolicyService.canActorRevokeViewer")(
    function* (
      actorId: SteeringAuthorId,
      projectId: ProjectId,
      actorRoles?: ReadonlyArray<FactoryProjectRole>,
    ): Effect.fn.Return<boolean, FactoryLiveViewingError> {
      return yield* checkActorProjectRole(
        actorId,
        projectId,
        hasRevokeRole,
        "Authorize live-viewing viewer revocation",
        actorRoles,
      );
    },
  );

  const getProjectSetting: LiveViewingPolicyPort["Service"]["getProjectSetting"] = Effect.fn(
    "LiveViewingPolicyService.getProjectSetting",
  )(function* (projectId: ProjectId) {
    const [row] = yield* sql<ProjectSettingRow>`
      SELECT project_id, enabled, updated_by, updated_at_ms
      FROM factory_live_viewing_project_settings
      WHERE project_id = ${projectId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStorageError("Read live-viewing project setting", projectId)));

    if (row === undefined) {
      return {
        projectId,
        enabled: false,
        updatedBy: null,
        updatedAtMs: NonNegativeInt.make(0),
      } satisfies LiveViewingProjectSetting;
    }

    return {
      projectId: ProjectId.make(row.project_id),
      enabled: row.enabled === 1,
      updatedBy: row.updated_by !== null ? SteeringAuthorId.make(row.updated_by) : null,
      updatedAtMs: NonNegativeInt.make(row.updated_at_ms),
    } satisfies LiveViewingProjectSetting;
  });

  const setProjectEnabled: LiveViewingPolicyPort["Service"]["setProjectEnabled"] = Effect.fn(
    "LiveViewingPolicyService.setProjectEnabled",
  )(function* (input: SetLiveViewingProjectEnabledInput) {
    const permitted = yield* canActorToggleProjectSetting(
      input.actorId,
      input.projectId,
      input.actorRoles,
    );
    if (!permitted) {
      return yield* new FactoryLiveViewingError({
        reason: "unauthorized",
        projectId: input.projectId,
        message: `Actor ${input.actorId} is not permitted to toggle live viewing for project ${input.projectId}.`,
      });
    }

    const nowMs = yield* resolveTimestampMs(input.nowMs, input.projectId);
    const enabledFlag = input.enabled ? 1 : 0;

    const revokedGrantCount = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO factory_live_viewing_project_settings (
              project_id,
              enabled,
              updated_by,
              updated_at_ms
            ) VALUES (
              ${input.projectId},
              ${enabledFlag},
              ${input.actorId},
              ${nowMs}
            )
            ON CONFLICT (project_id) DO UPDATE SET
              enabled = excluded.enabled,
              updated_by = excluded.updated_by,
              updated_at_ms = excluded.updated_at_ms
          `;

          if (input.enabled) {
            return 0;
          }

          const revokedRows = yield* sql<{ readonly grant_id: string }>`
            UPDATE factory_live_viewing_media_grants
            SET revoked_at_ms = ${nowMs}
            WHERE project_id = ${input.projectId}
              AND used_at_ms IS NULL
              AND revoked_at_ms IS NULL
            RETURNING grant_id
          `;
          return revokedRows.length;
        }),
      )
      .pipe(
        Effect.mapError(mapStorageError("Update live-viewing project setting", input.projectId)),
      );

    const setting: LiveViewingProjectSetting = {
      projectId: input.projectId,
      enabled: input.enabled,
      updatedBy: input.actorId,
      updatedAtMs: NonNegativeInt.make(nowMs),
    };

    let terminatedSessionCount = 0;
    if (!input.enabled) {
      terminatedSessionCount = yield* dispatchRevocationEvent({
        kind: "project_disabled",
        projectId: input.projectId,
        viewerId: null,
        runId: null,
        reason: "disabled_by_project",
        occurredAtMs: nowMs,
      });

      const eventId = `lvrev_${NodeCrypto.randomBytes(12).toString("hex")}`;
      yield* sql`
        INSERT INTO factory_live_viewing_revocation_log (
          event_id,
          kind,
          project_id,
          viewer_id,
          run_id,
          actor_id,
          reason,
          revoked_grant_count,
          terminated_session_count,
          occurred_at_ms
        ) VALUES (
          ${eventId},
          'project_disabled',
          ${input.projectId},
          NULL,
          NULL,
          ${input.actorId},
          'disabled_by_project',
          ${revokedGrantCount},
          ${terminatedSessionCount},
          ${nowMs}
        )
      `.pipe(
        Effect.mapError(mapStorageError("Record project disable revocation log", input.projectId)),
      );

      yield* appendAuditIfPresent({
        actorId: input.actorId,
        projectId: input.projectId,
        entityId: eventId,
        summary: `Disabled live viewing for project ${input.projectId} (revoked ${revokedGrantCount} unused grants, terminated ${terminatedSessionCount} sessions)`,
        payloadText: `project_disabled|${input.projectId}|${input.actorId}|${revokedGrantCount}|${terminatedSessionCount}|${nowMs}`,
        createdAtMs: nowMs,
      });
    } else {
      yield* appendAuditIfPresent({
        actorId: input.actorId,
        projectId: input.projectId,
        entityId: input.projectId,
        summary: `Enabled live viewing for project ${input.projectId}`,
        payloadText: `project_enabled|${input.projectId}|${input.actorId}|${nowMs}`,
        createdAtMs: nowMs,
      });
    }

    return {
      setting,
      terminatedSessionCount,
    } satisfies SetLiveViewingProjectEnabledResult;
  });

  const grantRunViewerAccess: LiveViewingPolicyPort["Service"]["grantRunViewerAccess"] = Effect.fn(
    "LiveViewingPolicyService.grantRunViewerAccess",
  )(function* (input: GrantRunViewerAccessInput) {
    const grantedAtMs = yield* resolveTimestampMs(input.grantedAtMs, input.projectId);

    yield* sql`
      INSERT INTO factory_live_viewing_run_viewers (
        project_id,
        run_id,
        viewer_id,
        granted_by,
        granted_at_ms,
        revoked_at_ms,
        revoked_by,
        revoke_reason
      ) VALUES (
        ${input.projectId},
        ${input.runId},
        ${input.viewerId},
        ${input.grantedBy},
        ${grantedAtMs},
        NULL,
        NULL,
        NULL
      )
      ON CONFLICT (project_id, run_id, viewer_id) DO UPDATE SET
        granted_by = excluded.granted_by,
        granted_at_ms = excluded.granted_at_ms,
        revoked_at_ms = NULL,
        revoked_by = NULL,
        revoke_reason = NULL
    `.pipe(Effect.mapError(mapStorageError("Grant run viewer access", input.projectId)));
  });

  const isViewerAuthorizedForRun: LiveViewingPolicyPort["Service"]["isViewerAuthorizedForRun"] =
    Effect.fn("LiveViewingPolicyService.isViewerAuthorizedForRun")(function* (
      input: CheckRunViewerAccessInput,
    ) {
      const [row] = yield* sql<{ readonly viewer_id: string }>`
        SELECT viewer_id
        FROM factory_live_viewing_run_viewers
        WHERE project_id = ${input.projectId}
          AND run_id = ${input.runId}
          AND viewer_id = ${input.viewerId}
          AND revoked_at_ms IS NULL
        LIMIT 1
      `.pipe(Effect.mapError(mapStorageError("Check run viewer authorization", input.projectId)));

      if (row === undefined) {
        return false;
      }

      const orgRolePolicyOpt = yield* resolveOrgRolePolicy();
      if (Option.isSome(orgRolePolicyOpt)) {
        const decision = yield* orgRolePolicyOpt.value
          .authorize({
            actorId: input.viewerId,
            projectId: input.projectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(mapStorageError("Verify viewer project membership", input.projectId)),
          );
        return decision.allowed;
      }

      const projectRolesOpt = yield* resolveProjectRoles();
      if (Option.isSome(projectRolesOpt)) {
        return yield* projectRolesOpt.value
          .canAccessProject({
            actorId: input.viewerId,
            projectId: input.projectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(
              mapStorageError(
                "Verify viewer project membership via ProjectRolePort",
                input.projectId,
              ),
            ),
          );
      }

      if (options.allowMissingRolePolicyForTests === true) {
        return true;
      }

      // Fail closed when neither OrgRolePolicyPort nor ProjectRolePort is available (S4-23).
      return false;
    });

  const issueMediaGrant: LiveViewingPolicyPort["Service"]["issueMediaGrant"] = Effect.fn(
    "LiveViewingPolicyService.issueMediaGrant",
  )(function* (input: IssueMediaGrantInput) {
    const setting = yield* getProjectSetting(input.projectId);
    if (!setting.enabled) {
      return yield* new FactoryLiveViewingError({
        reason: "disabled_by_project",
        projectId: input.projectId,
        message: `Live viewing is disabled for project ${input.projectId} (off by default).`,
      });
    }

    const authorized = yield* isViewerAuthorizedForRun({
      projectId: input.projectId,
      runId: input.runId,
      viewerId: input.viewerId,
      ...(input.actorRoles !== undefined ? { actorRoles: input.actorRoles } : {}),
    });
    if (!authorized) {
      return yield* new FactoryLiveViewingError({
        reason: "viewer_not_authorized_for_run",
        projectId: input.projectId,
        message: `Viewer ${input.viewerId} is not authorized to view run ${input.runId} in project ${input.projectId}.`,
      });
    }

    const ttlMs = input.ttlMs ?? defaultGrantTtlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_MEDIA_GRANT_TTL_MS) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: `Media grant TTL must be a safe integer between 1ms and ${MAX_MEDIA_GRANT_TTL_MS}ms (received ${ttlMs}).`,
      });
    }

    const issuedAtMs = yield* resolveTimestampMs(input.nowMs, input.projectId);
    const expiresAtMs = issuedAtMs + ttlMs;
    const grantId = MediaGrantId.make(`lvg_${NodeCrypto.randomBytes(12).toString("hex")}`);
    const nonce = NodeCrypto.randomBytes(24).toString("base64url");
    const signature = computeGrantSignature(hmacKey, {
      grantId,
      projectId: input.projectId,
      runId: input.runId,
      viewerId: input.viewerId,
      networkPath: input.networkPath,
      issuedAtMs,
      expiresAtMs,
      nonce,
    });
    const accessToken = TrimmedNonEmptyString.make(`${TOKEN_PREFIX}${nonce}.${signature}`);
    const tokenHashSha256 = computeTokenHashSha256(hmacKey, grantId, accessToken);

    const inserted = yield* sql<{ readonly grant_id: string }>`
      INSERT INTO factory_live_viewing_media_grants (
        grant_id,
        project_id,
        run_id,
        viewer_id,
        network_path,
        token_hash_sha256,
        issued_at_ms,
        expires_at_ms,
        used_at_ms,
        revoked_at_ms
      ) SELECT
        ${grantId},
        ${input.projectId},
        ${input.runId},
        ${input.viewerId},
        ${input.networkPath},
        ${tokenHashSha256},
        ${issuedAtMs},
        ${expiresAtMs},
        NULL,
        NULL
      FROM factory_live_viewing_run_viewers AS viewer
      JOIN factory_live_viewing_project_settings AS project ON project.project_id = viewer.project_id
      WHERE viewer.project_id = ${input.projectId}
        AND viewer.run_id = ${input.runId}
        AND viewer.viewer_id = ${input.viewerId}
        AND viewer.revoked_at_ms IS NULL
        AND project.enabled = 1
      RETURNING grant_id
    `.pipe(Effect.mapError(mapStorageError("Persist short-lived media grant", input.projectId)));
    if (inserted.length === 0) {
      const current = yield* getProjectSetting(input.projectId);
      return yield* new FactoryLiveViewingError({
        reason: current.enabled ? "viewer_not_authorized_for_run" : "disabled_by_project",
        projectId: input.projectId,
        message: current.enabled
          ? `Viewer ${input.viewerId} is not authorized to view run ${input.runId} in project ${input.projectId}.`
          : `Live viewing is disabled for project ${input.projectId} (off by default).`,
      });
    }

    return {
      grantId,
      projectId: input.projectId,
      runId: input.runId,
      viewerId: input.viewerId,
      networkPath: input.networkPath,
      accessToken,
      viewerOnly: true,
      issuedAtMs: NonNegativeInt.make(issuedAtMs),
      expiresAtMs: NonNegativeInt.make(expiresAtMs),
      revokedAtMs: null,
      usedAtMs: null,
    } satisfies LiveViewingGrant;
  });

  const validateAndConsumeGrant: LiveViewingPolicyPort["Service"]["validateAndConsumeGrant"] =
    Effect.fn("LiveViewingPolicyService.validateAndConsumeGrant")(function* (
      input: ValidateAndConsumeGrantInput,
    ) {
      const [row] = yield* sql<MediaGrantRow>`
        SELECT
          grant_id,
          project_id,
          run_id,
          viewer_id,
          network_path,
          token_hash_sha256,
          issued_at_ms,
          expires_at_ms,
          used_at_ms,
          revoked_at_ms
        FROM factory_live_viewing_media_grants
        WHERE grant_id = ${input.grantId}
        LIMIT 1
      `.pipe(Effect.mapError(mapStorageError("Lookup media grant")));

      if (row === undefined) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_invalid",
          message: `Media grant ${input.grantId} is invalid.`,
        });
      }

      const parsedToken = parseAccessToken(input.accessToken);
      const computedHash = computeTokenHashSha256(hmacKey, row.grant_id, input.accessToken);
      const hashMatches = timingSafeEqualStrings(row.token_hash_sha256, computedHash);
      const signatureMatches =
        parsedToken !== null &&
        timingSafeEqualStrings(
          computeGrantSignature(hmacKey, {
            grantId: row.grant_id,
            projectId: row.project_id,
            runId: row.run_id,
            viewerId: row.viewer_id,
            networkPath: row.network_path,
            issuedAtMs: row.issued_at_ms,
            expiresAtMs: row.expires_at_ms,
            nonce: parsedToken.nonce,
          }),
          parsedToken.signature,
        );

      if (!hashMatches || !signatureMatches) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_invalid",
          message: `Media grant ${input.grantId} failed cryptographic verification.`,
        });
      }

      const projectId = ProjectId.make(row.project_id);
      const runId = FactoryRunId.make(row.run_id);
      const viewerId = SteeringAuthorId.make(row.viewer_id);

      if (input.expectedViewerId !== undefined && viewerId !== input.expectedViewerId) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId,
          message: `Media grant ${row.grant_id} is bound to viewer ${viewerId} and cannot be used by ${input.expectedViewerId}.`,
        });
      }

      const setting = yield* getProjectSetting(projectId);
      if (!setting.enabled) {
        return yield* new FactoryLiveViewingError({
          reason: "disabled_by_project",
          projectId,
          message: `Live viewing is disabled for project ${projectId}.`,
        });
      }

      if (row.revoked_at_ms !== null) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_revoked",
          projectId,
          message: `Media grant ${row.grant_id} has been revoked.`,
        });
      }

      if (row.used_at_ms !== null) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_already_used",
          projectId,
          message: `Media grant ${row.grant_id} was already consumed.`,
        });
      }

      const stillAuthorized = yield* isViewerAuthorizedForRun({
        projectId,
        runId,
        viewerId,
      });
      if (!stillAuthorized) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_revoked",
          projectId,
          message: `Viewer ${viewerId} is no longer authorized for run ${runId}.`,
        });
      }

      const { nowMs, consumedRows } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const nowMs = yield* resolveTimestampMs(input.nowMs, projectId);
            if (nowMs >= row.expires_at_ms) {
              return yield* new FactoryLiveViewingError({
                reason: "grant_expired",
                projectId,
                message: `Media grant ${row.grant_id} expired at ${row.expires_at_ms}.`,
              });
            }
            const consumedRows = yield* sql<{ readonly grant_id: string }>`
            UPDATE factory_live_viewing_media_grants
            SET used_at_ms = ${nowMs}
            WHERE grant_id = ${row.grant_id}
              AND used_at_ms IS NULL
              AND revoked_at_ms IS NULL
            RETURNING grant_id
          `;
            return { nowMs, consumedRows };
          }),
        )
        .pipe(Effect.mapError(mapStorageError("Atomically consume media grant", projectId)));

      if (consumedRows.length !== 1) {
        const [rechecked] = yield* sql<{
          readonly used_at_ms: number | null;
          readonly revoked_at_ms: number | null;
        }>`
          SELECT used_at_ms, revoked_at_ms
          FROM factory_live_viewing_media_grants
          WHERE grant_id = ${row.grant_id}
          LIMIT 1
        `.pipe(Effect.mapError(mapStorageError("Recheck media grant state", projectId)));

        if (rechecked?.revoked_at_ms !== null && rechecked?.revoked_at_ms !== undefined) {
          return yield* new FactoryLiveViewingError({
            reason: "grant_revoked",
            projectId,
            message: `Media grant ${row.grant_id} was revoked concurrently.`,
          });
        }

        return yield* new FactoryLiveViewingError({
          reason: "grant_already_used",
          projectId,
          message: `Media grant ${row.grant_id} was already consumed.`,
        });
      }

      return {
        grantId: MediaGrantId.make(row.grant_id),
        projectId,
        runId,
        viewerId,
        networkPath: row.network_path,
        accessToken: TrimmedNonEmptyString.make(input.accessToken),
        viewerOnly: true,
        issuedAtMs: NonNegativeInt.make(row.issued_at_ms),
        expiresAtMs: NonNegativeInt.make(row.expires_at_ms),
        revokedAtMs: null,
        usedAtMs: NonNegativeInt.make(nowMs),
      } satisfies LiveViewingGrant;
    });

  const revokeViewer: LiveViewingPolicyPort["Service"]["revokeViewer"] = Effect.fn(
    "LiveViewingPolicyService.revokeViewer",
  )(function* (input: RevokeViewerInput) {
    const permitted = yield* canActorRevokeViewer(input.actorId, input.projectId, input.actorRoles);
    if (!permitted) {
      return yield* new FactoryLiveViewingError({
        reason: "unauthorized",
        projectId: input.projectId,
        message: `Actor ${input.actorId} is not permitted to revoke live viewing viewers on project ${input.projectId}.`,
      });
    }

    const nowMs = yield* resolveTimestampMs(input.nowMs, input.projectId);
    const reason =
      input.reason !== undefined && input.reason.trim().length > 0
        ? input.reason.trim()
        : "viewer_revoked";
    const scopedRunId = input.runId ?? null;

    const revokedGrantCount = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (scopedRunId !== null) {
            yield* sql`
              UPDATE factory_live_viewing_run_viewers
              SET revoked_at_ms = ${nowMs},
                  revoked_by = ${input.actorId},
                  revoke_reason = ${reason}
              WHERE project_id = ${input.projectId}
                AND run_id = ${scopedRunId}
                AND viewer_id = ${input.viewerId}
                AND revoked_at_ms IS NULL
            `;

            const revokedGrantRows = yield* sql<{ readonly grant_id: string }>`
              UPDATE factory_live_viewing_media_grants
              SET revoked_at_ms = ${nowMs}
              WHERE project_id = ${input.projectId}
                AND run_id = ${scopedRunId}
                AND viewer_id = ${input.viewerId}
                AND revoked_at_ms IS NULL
              RETURNING grant_id
            `;
            return revokedGrantRows.length;
          }

          yield* sql`
            UPDATE factory_live_viewing_run_viewers
            SET revoked_at_ms = ${nowMs},
                revoked_by = ${input.actorId},
                revoke_reason = ${reason}
            WHERE project_id = ${input.projectId}
              AND viewer_id = ${input.viewerId}
              AND revoked_at_ms IS NULL
          `;

          const revokedGrantRows = yield* sql<{ readonly grant_id: string }>`
            UPDATE factory_live_viewing_media_grants
            SET revoked_at_ms = ${nowMs}
            WHERE project_id = ${input.projectId}
              AND viewer_id = ${input.viewerId}
              AND revoked_at_ms IS NULL
            RETURNING grant_id
          `;
          return revokedGrantRows.length;
        }),
      )
      .pipe(Effect.mapError(mapStorageError("Revoke live-viewing viewer access", input.projectId)));

    const terminatedSessionCount = yield* dispatchRevocationEvent({
      kind: "viewer_revoked",
      projectId: input.projectId,
      viewerId: input.viewerId,
      runId: scopedRunId,
      reason,
      occurredAtMs: nowMs,
    });

    const eventId = `lvrev_${NodeCrypto.randomBytes(12).toString("hex")}`;
    yield* sql`
      INSERT INTO factory_live_viewing_revocation_log (
        event_id,
        kind,
        project_id,
        viewer_id,
        run_id,
        actor_id,
        reason,
        revoked_grant_count,
        terminated_session_count,
        occurred_at_ms
      ) VALUES (
        ${eventId},
        'viewer_revoked',
        ${input.projectId},
        ${input.viewerId},
        ${scopedRunId},
        ${input.actorId},
        ${reason},
        ${revokedGrantCount},
        ${terminatedSessionCount},
        ${nowMs}
      )
    `.pipe(Effect.mapError(mapStorageError("Record viewer revocation log", input.projectId)));

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: eventId,
      summary: `Revoked live viewing for viewer ${input.viewerId} on project ${input.projectId}${scopedRunId !== null ? ` run ${scopedRunId}` : ""} (revoked ${revokedGrantCount} grants, terminated ${terminatedSessionCount} sessions)`,
      payloadText: `viewer_revoked|${input.projectId}|${input.viewerId}|${scopedRunId ?? "*"}|${input.actorId}|${reason}|${revokedGrantCount}|${terminatedSessionCount}|${nowMs}`,
      createdAtMs: nowMs,
    });

    return {
      projectId: input.projectId,
      viewerId: input.viewerId,
      revokedGrantCount,
      terminatedSessionCount,
      revokedAtMs: nowMs,
    } satisfies RevokeViewerResult;
  });

  const subscribeRevocations: LiveViewingPolicyPort["Service"]["subscribeRevocations"] = Effect.fn(
    "LiveViewingPolicyService.subscribeRevocations",
  )((handler: LiveViewingRevocationHandler) =>
    Effect.sync(() => {
      revocationHandlers.add(handler);
      return () => {
        revocationHandlers.delete(handler);
      };
    }),
  );

  const listRevocationLog: LiveViewingPolicyServiceShape["listRevocationLog"] = Effect.fn(
    "LiveViewingPolicyService.listRevocationLog",
  )(function* (projectId?: ProjectId) {
    const rows =
      projectId !== undefined
        ? yield* sql<RevocationLogRow>`
            SELECT
              event_id,
              kind,
              project_id,
              viewer_id,
              run_id,
              actor_id,
              reason,
              revoked_grant_count,
              terminated_session_count,
              occurred_at_ms
            FROM factory_live_viewing_revocation_log
            WHERE project_id = ${projectId}
            ORDER BY occurred_at_ms ASC, event_id ASC
          `.pipe(Effect.mapError(mapStorageError("List project revocation log", projectId)))
        : yield* sql<RevocationLogRow>`
            SELECT
              event_id,
              kind,
              project_id,
              viewer_id,
              run_id,
              actor_id,
              reason,
              revoked_grant_count,
              terminated_session_count,
              occurred_at_ms
            FROM factory_live_viewing_revocation_log
            ORDER BY occurred_at_ms ASC, event_id ASC
          `.pipe(Effect.mapError(mapStorageError("List revocation log")));

    return rows.map(rowToRevocationLogEntry);
  });

  return LiveViewingPolicyService.of({
    getProjectSetting,
    setProjectEnabled,
    grantRunViewerAccess,
    isViewerAuthorizedForRun,
    issueMediaGrant,
    validateAndConsumeGrant,
    revokeViewer,
    subscribeRevocations,
    listRevocationLog,
  });
});

export const layerWith = (
  options?: LiveViewingPolicyServiceOptions,
): Layer.Layer<LiveViewingPolicyService | LiveViewingPolicyPort, never, SqlClient.SqlClient> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const service = yield* makeLiveViewingPolicyService(options);
      const port = LiveViewingPolicyPort.of({
        getProjectSetting: service.getProjectSetting,
        setProjectEnabled: service.setProjectEnabled,
        grantRunViewerAccess: service.grantRunViewerAccess,
        isViewerAuthorizedForRun: service.isViewerAuthorizedForRun,
        issueMediaGrant: service.issueMediaGrant,
        validateAndConsumeGrant: service.validateAndConsumeGrant,
        revokeViewer: service.revokeViewer,
        subscribeRevocations: service.subscribeRevocations,
      });
      return Context.make(LiveViewingPolicyService, service).pipe(
        Context.add(LiveViewingPolicyPort, port),
      );
    }),
  );

export const layer: Layer.Layer<
  LiveViewingPolicyService | LiveViewingPolicyPort,
  never,
  SqlClient.SqlClient
> = layerWith();
