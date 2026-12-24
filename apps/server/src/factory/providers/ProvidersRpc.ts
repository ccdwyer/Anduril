// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 payload digests for audit entries.
import * as NodeCrypto from "node:crypto";

import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryProvidersError,
  type FactoryProvidersGetHarnessProfileInput,
  type FactoryProvidersGetHarnessProfileResult,
  type FactoryProvidersListMatrixInput,
  type FactoryProvidersListMatrixResult,
  type FactoryProvidersSetDeploymentEnabledInput,
  type FactoryProvidersSetDeploymentEnabledResult,
} from "@t3tools/contracts/factoryProviders";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const encodeAuditPayloadJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      family: Schema.String,
      os: Schema.String,
      enabled: Schema.Boolean,
      reason: Schema.NullOr(Schema.String),
      projectId: Schema.NullOr(Schema.String),
    }),
  ),
);

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import type { ERpcSession } from "../ops/OpsGateways.ts";
import {
  HarnessCapabilityPolicyPort,
  type HarnessCapabilityPolicyPortError,
} from "./HarnessCapabilityPolicyPort.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";

/**
 * Milestone E (`E-2` / `E-13`) WS RPC handler for `FACTORY_PROVIDERS_WS_METHODS`
 * (`listCompatibilityMatrix`, `getHarnessProfile`, `setDeploymentProviderEnabled`).
 */
export class ProvidersRpc extends Context.Service<
  ProvidersRpc,
  {
    readonly listCompatibilityMatrix: (
      input: FactoryProvidersListMatrixInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryProvidersListMatrixResult, FactoryProvidersError>;
    readonly getHarnessProfile: (
      input: FactoryProvidersGetHarnessProfileInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryProvidersGetHarnessProfileResult, FactoryProvidersError>;
    readonly setDeploymentProviderEnabled: (
      input: FactoryProvidersSetDeploymentEnabledInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryProvidersSetDeploymentEnabledResult, FactoryProvidersError>;
  }
>()("t3/factory/providers/ProvidersRpc") {}

const mapPolicyError = (err: HarnessCapabilityPolicyPortError): FactoryProvidersError => {
  switch (err.reason) {
    case "not_found":
      return new FactoryProvidersError({ reason: "not_found", message: err.message });
    case "noninteractive_builder_forbidden":
      return new FactoryProvidersError({
        reason: "noninteractive_builder_forbidden",
        message: err.message,
      });
    case "provider_disabled":
      return new FactoryProvidersError({ reason: "provider_disabled", message: err.message });
    case "unsupported_role":
    case "invalid_input":
      return new FactoryProvidersError({ reason: "invalid_input", message: err.message });
    case "store":
      return new FactoryProvidersError({ reason: "store", message: err.message });
  }
};

const hasOperateScope = (session: ERpcSession): boolean =>
  session.scopes.includes(AuthOrchestrationOperateScope) ||
  session.scopes.includes(AuthProvidersManageScope);

const make = Effect.gen(function* () {
  const policy = yield* HarnessCapabilityPolicyPort;
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const resolveOrgRolePolicy = () =>
    Effect.serviceOption(OrgRolePolicyPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedOrgRolePolicy)),
    );

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedProjectRoles)),
    );

  const resolveAuditLog = () =>
    Effect.serviceOption(AuditLogPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedAuditLog)),
    );

  const requireNonMcpSession = (session: ERpcSession) => {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return Effect.fail(
        new FactoryProvidersError({
          reason: "not_permitted",
          message: "MCP client tokens are not permitted to access provider compatibility RPCs.",
        }),
      );
    }
    return Effect.void;
  };

  const requireProviderAdmin = Effect.fn("ProvidersRpc.requireProviderAdmin")(function* (
    input: FactoryProvidersSetDeploymentEnabledInput,
    session: ERpcSession,
  ) {
    yield* requireNonMcpSession(session);
    if (!hasOperateScope(session)) {
      return yield* new FactoryProvidersError({
        reason: "not_permitted",
        family: input.family,
        ...(input.os !== undefined ? { os: input.os } : {}),
        message:
          "Operator or provider-management scope is required to toggle deployment providers.",
      });
    }

    // S3-23: Fail closed when ProjectRolePort is absent or principal is unresolved, and strictly
    // require globalOperator for deployment-wide provider flags!
    const projectRolesOpt = yield* resolveProjectRoles();
    if (Option.isNone(projectRolesOpt)) {
      return yield* new FactoryProvidersError({
        reason: "not_permitted",
        family: input.family,
        ...(input.os !== undefined ? { os: input.os } : {}),
        message:
          "ProjectRolePort is unavailable; cannot verify globalOperator authorization for deployment provider flags.",
      });
    }

    const principalOpt = yield* projectRolesOpt.value.resolveActor(session).pipe(
      Effect.mapError(
        (err) =>
          new FactoryProvidersError({
            reason: "store",
            message: `Failed to resolve caller principal: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryProvidersError({
        reason: "not_permitted",
        family: input.family,
        ...(input.os !== undefined ? { os: input.os } : {}),
        message: `Unrecognized principal "${session.subject}" is not permitted to modify deployment provider flags.`,
      });
    }

    const principal = principalOpt.value;
    if (!principal.globalOperator) {
      return yield* new FactoryProvidersError({
        reason: "not_permitted",
        family: input.family,
        ...(input.os !== undefined ? { os: input.os } : {}),
        message: `Actor ${principal.actorId} requires globalOperator privilege to modify deployment-wide provider flags.`,
      });
    }

    if (input.projectId !== undefined) {
      const orgPolicyOpt = yield* resolveOrgRolePolicy();
      if (Option.isSome(orgPolicyOpt)) {
        const decision = yield* orgPolicyOpt.value
          .authorize({
            actorId: principal.actorId,
            projectId: input.projectId,
            action: "manage_fleet",
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryProvidersError({
                  reason: "store",
                  message: `Org role authorization check failed: ${err.message}`,
                }),
            ),
          );
        if (!decision.allowed) {
          return yield* new FactoryProvidersError({
            reason: "not_permitted",
            family: input.family,
            ...(input.os !== undefined ? { os: input.os } : {}),
            message:
              decision.reason ??
              `Actor ${principal.actorId} is not permitted to toggle deployment providers on project ${input.projectId}.`,
          });
        }
      }
    }

    return principal.actorId;
  });

  const listCompatibilityMatrix = Effect.fn("ProvidersRpc.listCompatibilityMatrix")(function* (
    input: FactoryProvidersListMatrixInput,
    session: ERpcSession,
  ) {
    yield* requireNonMcpSession(session);
    const rows = yield* policy
      .listMatrixRows({
        ...(input.family !== undefined ? { family: input.family } : {}),
        ...(input.os !== undefined ? { os: input.os } : {}),
        ...(input.enabledOnly !== undefined ? { enabledOnly: input.enabledOnly } : {}),
      })
      .pipe(Effect.mapError(mapPolicyError));
    const generatedAtMs = yield* Clock.currentTimeMillis;
    return {
      rows: [...rows],
      generatedAtMs: NonNegativeInt.make(generatedAtMs),
    } satisfies FactoryProvidersListMatrixResult;
  });

  const getHarnessProfile = Effect.fn("ProvidersRpc.getHarnessProfile")(function* (
    input: FactoryProvidersGetHarnessProfileInput,
    session: ERpcSession,
  ) {
    yield* requireNonMcpSession(session);
    const rowOpt = yield* policy
      .getHarnessProfile({
        family: input.family,
        os: input.os,
        ...(input.harnessName !== undefined ? { harnessName: input.harnessName } : {}),
      })
      .pipe(Effect.mapError(mapPolicyError));
    return {
      row: Option.isSome(rowOpt) ? rowOpt.value : null,
    } satisfies FactoryProvidersGetHarnessProfileResult;
  });

  const setDeploymentProviderEnabled = Effect.fn("ProvidersRpc.setDeploymentProviderEnabled")(
    function* (input: FactoryProvidersSetDeploymentEnabledInput, session: ERpcSession) {
      const actorId = yield* requireProviderAdmin(input, session);
      const updatedAtMs = yield* Clock.currentTimeMillis;
      const updatedRows = yield* policy
        .setDeploymentProviderEnabled({
          family: input.family,
          ...(input.os !== undefined ? { os: input.os } : {}),
          enabled: input.enabled,
          updatedAtMs,
        })
        .pipe(Effect.mapError(mapPolicyError));

      // S3-23: Emit tamper-evident audit entry for every deployment-wide provider flag toggle.
      const auditOpt = yield* resolveAuditLog();
      if (Option.isSome(auditOpt)) {
        const payloadSha256 = Sha256Hex.make(
          NodeCrypto.createHash("sha256")
            .update(
              encodeAuditPayloadJson({
                family: input.family,
                os: input.os ?? "__all__",
                enabled: input.enabled,
                reason: input.reason ?? null,
                projectId: input.projectId ?? null,
              }),
              "utf8",
            )
            .digest("hex"),
        );
        yield* auditOpt.value
          .append({
            actorId: SteeringAuthorId.make(actorId),
            projectId: input.projectId ?? null,
            category: "command",
            entityId: `provider:${input.family}:${input.os ?? "__all__"}`,
            summary: `Set deployment provider ${input.family} (${input.os ?? "all OS"}) enabled=${String(input.enabled)}${input.reason !== undefined ? `: ${input.reason}` : ""}`,
            payloadSha256,
            createdAtMs: updatedAtMs,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryProvidersError({
                  reason: "store",
                  family: input.family,
                  ...(input.os !== undefined ? { os: input.os } : {}),
                  message: `Failed to record provider toggle audit log entry: ${err.message}`,
                }),
            ),
          );
      }

      return {
        family: input.family,
        os: input.os ?? null,
        enabled: input.enabled,
        updatedRows: [...updatedRows],
        updatedAtMs: NonNegativeInt.make(updatedAtMs),
      } satisfies FactoryProvidersSetDeploymentEnabledResult;
    },
  );

  return ProvidersRpc.of({
    listCompatibilityMatrix,
    getHarnessProfile,
    setDeploymentProviderEnabled,
  });
});

/** Live `ProvidersRpc` Effect Layer for Milestone E Wave 2 `ERpcGateway` wiring. */
export const layer: Layer.Layer<ProvidersRpc, never, HarnessCapabilityPolicyPort> = Layer.effect(
  ProvidersRpc,
  make,
);
