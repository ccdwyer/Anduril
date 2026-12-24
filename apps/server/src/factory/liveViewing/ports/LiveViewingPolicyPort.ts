import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type {
  FactoryLiveViewingError,
  LiveViewingGrant,
  LiveViewingNetworkPath,
  LiveViewingProjectSetting,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export const DEFAULT_MEDIA_GRANT_TTL_MS = 60_000 as const;
export const MAX_MEDIA_GRANT_TTL_MS = 300_000 as const;

export interface SetLiveViewingProjectEnabledInput {
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly actorId: SteeringAuthorId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly nowMs?: number;
}

export interface SetLiveViewingProjectEnabledResult {
  readonly setting: LiveViewingProjectSetting;
  readonly terminatedSessionCount: number;
}

export interface GrantRunViewerAccessInput {
  readonly projectId: ProjectId;
  readonly runId: FactoryRunId;
  readonly viewerId: SteeringAuthorId;
  readonly grantedBy: SteeringAuthorId;
  readonly grantedAtMs?: number;
}

export interface CheckRunViewerAccessInput {
  readonly projectId: ProjectId;
  readonly runId: FactoryRunId;
  readonly viewerId: SteeringAuthorId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
}

export interface IssueMediaGrantInput {
  readonly projectId: ProjectId;
  readonly runId: FactoryRunId;
  readonly viewerId: SteeringAuthorId;
  readonly networkPath: LiveViewingNetworkPath;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}

export interface ValidateAndConsumeGrantInput {
  readonly grantId: MediaGrantId;
  readonly accessToken: string;
  readonly expectedViewerId?: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface RevokeViewerInput {
  readonly projectId: ProjectId;
  readonly viewerId: SteeringAuthorId;
  readonly runId?: FactoryRunId;
  readonly actorId: SteeringAuthorId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly reason?: string;
  readonly nowMs?: number;
}

export interface RevokeViewerResult {
  readonly projectId: ProjectId;
  readonly viewerId: SteeringAuthorId;
  readonly revokedGrantCount: number;
  readonly terminatedSessionCount: number;
  readonly revokedAtMs: number;
}

export interface LiveViewingRevocationEvent {
  readonly kind: "viewer_revoked" | "project_disabled";
  readonly projectId: ProjectId;
  readonly viewerId: SteeringAuthorId | null;
  readonly runId: FactoryRunId | null;
  readonly reason: string;
  readonly occurredAtMs: number;
}

/**
 * Callback registered by active stream managers (`LiveViewingStreamPort`) so live revocation or
 * project disablement immediately terminates matching playing sessions and returns the count.
 */
export type LiveViewingRevocationHandler = (
  event: LiveViewingRevocationEvent,
) => Effect.Effect<number>;

/**
 * `LV-1` / `LV-5` policy port:
 * - Per-project opt-in setting (defaults to `enabled: false`).
 * - Per-run viewer authorization and short-lived single-use viewer-only media grants.
 * - Live revocation & project-disable fan-out via `subscribeRevocations` so active streams stop immediately.
 */
export class LiveViewingPolicyPort extends Context.Service<
  LiveViewingPolicyPort,
  {
    readonly getProjectSetting: (
      projectId: ProjectId,
    ) => Effect.Effect<LiveViewingProjectSetting, FactoryLiveViewingError>;
    readonly setProjectEnabled: (
      input: SetLiveViewingProjectEnabledInput,
    ) => Effect.Effect<SetLiveViewingProjectEnabledResult, FactoryLiveViewingError>;
    readonly grantRunViewerAccess: (
      input: GrantRunViewerAccessInput,
    ) => Effect.Effect<void, FactoryLiveViewingError>;
    readonly isViewerAuthorizedForRun: (
      input: CheckRunViewerAccessInput,
    ) => Effect.Effect<boolean, FactoryLiveViewingError>;
    readonly issueMediaGrant: (
      input: IssueMediaGrantInput,
    ) => Effect.Effect<LiveViewingGrant, FactoryLiveViewingError>;
    readonly validateAndConsumeGrant: (
      input: ValidateAndConsumeGrantInput,
    ) => Effect.Effect<LiveViewingGrant, FactoryLiveViewingError>;
    readonly revokeViewer: (
      input: RevokeViewerInput,
    ) => Effect.Effect<RevokeViewerResult, FactoryLiveViewingError>;
    readonly subscribeRevocations: (
      handler: LiveViewingRevocationHandler,
    ) => Effect.Effect<() => void>;
  }
>()("t3/factory/liveViewing/ports/LiveViewingPolicyPort") {}
