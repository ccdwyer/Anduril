import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { CredentialRecordView, OrgCredentialId } from "@t3tools/contracts/factoryOrg";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CredentialStatusPortError extends Schema.TaggedError<CredentialStatusPortError>()(
  "CredentialStatusPortError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "credential_revoked",
      "invalid_input",
      "store",
    ]),
    message: Schema.String,
    credentialId: Schema.optional(Schema.String),
  },
) {}

/** Server-internal resolved credential; never serialized over RPC or logs. */
export interface ResolvedActiveSecret {
  readonly credentialId: OrgCredentialId;
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly version: number;
  readonly secretValue: string;
}

export interface RotateCredentialInput {
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly secretValue: string;
  readonly actorId: SteeringAuthorId;
  readonly gracePeriodMs?: number;
  readonly nowMs?: number;
}

export interface RotateCredentialResult {
  readonly credential: CredentialRecordView;
  readonly previousVersion: number | null;
}

export interface RevokeCredentialInput {
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly credentialId?: OrgCredentialId;
  readonly reason: string;
  readonly actorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface RevokeCredentialResult {
  readonly credential: CredentialRecordView;
  readonly terminatedSessionsCount: number;
  readonly reconciliationTriggeredCount: number;
}

export interface AssertCredentialForEffectInput {
  readonly projectId?: ProjectId | null;
  readonly requestId: FactoryRequestId;
  readonly effectType: string;
  readonly secretName?: string | null;
  readonly credentialId?: OrgCredentialId | null;
}

export interface CredentialEffectCheckResult {
  readonly allowed: boolean;
  readonly credentialId: OrgCredentialId | null;
  readonly reason: string | null;
}

export interface ActiveCredentialSessionRegistration {
  readonly sessionId: string;
  readonly credentialId: OrgCredentialId;
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly onTerminate?: () => Effect.Effect<void>;
}

/**
 * E-6 port: credential resolution with hot rotation (no coordinator restart) and immediate
 * revocation enforcement for outbound effects and active provider sessions.
 */
export class CredentialStatusPort extends Context.Service<
  CredentialStatusPort,
  {
    readonly resolveActiveSecret: (
      projectId: ProjectId,
      secretName: string,
    ) => Effect.Effect<ResolvedActiveSecret, CredentialStatusPortError>;
    readonly listCredentials: (
      projectId: ProjectId,
      options?: { readonly includeRevoked?: boolean },
    ) => Effect.Effect<ReadonlyArray<CredentialRecordView>, CredentialStatusPortError>;
    readonly rotate: (
      input: RotateCredentialInput,
    ) => Effect.Effect<RotateCredentialResult, CredentialStatusPortError>;
    readonly revoke: (
      input: RevokeCredentialInput,
    ) => Effect.Effect<RevokeCredentialResult, CredentialStatusPortError>;
    readonly assertNotRevokedForEffect: (
      input: AssertCredentialForEffectInput,
    ) => Effect.Effect<CredentialEffectCheckResult, CredentialStatusPortError>;
    readonly registerActiveSession: (
      input: ActiveCredentialSessionRegistration,
    ) => Effect.Effect<void, CredentialStatusPortError>;
    readonly terminateActiveSessionsForCredential: (
      credentialId: OrgCredentialId,
    ) => Effect.Effect<number, CredentialStatusPortError>;
  }
>()("t3/factory/org/credentials/CredentialStatusPort") {}
