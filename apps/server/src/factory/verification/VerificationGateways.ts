import {
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
  type FactoryDecisionsGetInput,
  type FactoryDecisionsGetResult,
  type FactoryDecisionsListForRequestInput,
  type FactoryDecisionsListForRequestResult,
} from "@t3tools/contracts/factoryDecisionsRpc";
import {
  type ArtifactId,
  FactoryEvidenceError,
  type FactoryEvidenceGetArtifactInput,
  type FactoryEvidenceGetArtifactResult,
  type FactoryEvidenceGetRunReportInput,
  type FactoryEvidenceGetRunReportResult,
  type FactoryEvidenceGrantExceptionInput,
  type FactoryEvidenceGrantExceptionResult,
  type FactoryEvidenceListArtifactsInput,
  type FactoryEvidenceListArtifactsResult,
  type FactoryEvidenceOpenWaiverDecisionInput,
  type FactoryEvidenceOpenWaiverDecisionResult,
} from "@t3tools/contracts/factoryEvidence";
import {
  FactoryPluginError,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsBindProjectResult,
  type FactoryPluginsListInput,
  type FactoryPluginsListResult,
  type FactoryPluginsSetModelPriceInput,
  type FactoryPluginsSetModelPriceResult,
  type FactoryPluginsSetBuildsInput,
  type FactoryFirstVersion,
  type FactoryFirstVersionInput,
  type FactorySaveFirstVersionInput,
  type FactorySaveFirstVersionResult,
  type FactoryPluginsSetBuildsResult,
  type FactoryPluginsSetEnabledInput,
  type FactoryPluginsSetEnabledResult,
} from "@t3tools/contracts/factoryPlugins";
import {
  FactoryPreviewError,
  type FactoryPreviewListByRequestInput,
  type FactoryPreviewListByRequestResult,
  type FactoryPreviewPublishResult,
  type OpenBuildResult,
  type OpenVerifiedBuild,
  type FactoryPreviewReconcileInput,
  type FactoryPreviewReconcileResult,
  type PreviewPublishCommand,
} from "@t3tools/contracts/factoryPreview";
import {
  FactorySnapshotError,
  type FactorySnapshotsListByRunInput,
  type FactorySnapshotsListByRunResult,
  type FactorySnapshotsSetProjectConfigInput,
  type FactorySnapshotsSetProjectConfigResult,
  type SnapshotId,
} from "@t3tools/contracts/factorySnapshots";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

export type B2RpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/** Single gateway for all B2 WS RPC methods, routed from `apps/server/src/ws.ts`. */
export class B2RpcGateway extends Context.Service<
  B2RpcGateway,
  {
    readonly listArtifacts: (
      input: FactoryEvidenceListArtifactsInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceListArtifactsResult, FactoryEvidenceError>;
    readonly getArtifact: (
      input: FactoryEvidenceGetArtifactInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGetArtifactResult, FactoryEvidenceError>;
    readonly getRunReport: (
      input: FactoryEvidenceGetRunReportInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGetRunReportResult, FactoryEvidenceError>;
    readonly openWaiverDecision: (
      input: FactoryEvidenceOpenWaiverDecisionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceOpenWaiverDecisionResult, FactoryEvidenceError>;
    readonly grantException: (
      input: FactoryEvidenceGrantExceptionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGrantExceptionResult, FactoryEvidenceError>;

    readonly listSnapshotsByRun: (
      input: FactorySnapshotsListByRunInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactorySnapshotsListByRunResult, FactorySnapshotError>;
    readonly setSnapshotProjectConfig: (
      input: FactorySnapshotsSetProjectConfigInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactorySnapshotsSetProjectConfigResult, FactorySnapshotError>;

    readonly listPlugins: (
      input: FactoryPluginsListInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsListResult, FactoryPluginError>;
    readonly bindPluginProject: (
      input: FactoryPluginsBindProjectInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsBindProjectResult, FactoryPluginError>;
    readonly setModelPrice: (
      input: FactoryPluginsSetModelPriceInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetModelPriceResult, FactoryPluginError>;
    readonly setBuilds: (
      input: FactoryPluginsSetBuildsInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetBuildsResult, FactoryPluginError>;
    readonly firstVersion: (
      input: FactoryFirstVersionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryFirstVersion, FactoryPluginError>;
    readonly saveFirstVersion: (
      input: FactorySaveFirstVersionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactorySaveFirstVersionResult, FactoryPluginError>;
    readonly setPluginEnabled: (
      input: FactoryPluginsSetEnabledInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetEnabledResult, FactoryPluginError>;

    readonly listPreviewsByRequest: (
      input: FactoryPreviewListByRequestInput,
      session: B2RpcSession,
      localViewer?: boolean,
    ) => Effect.Effect<FactoryPreviewListByRequestResult, FactoryPreviewError>;
    readonly openBuild: (
      input: OpenVerifiedBuild,
      session: B2RpcSession,
      localViewer: boolean,
    ) => Effect.Effect<OpenBuildResult, FactoryPreviewError>;
    readonly publishPreview: (
      input: PreviewPublishCommand,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPreviewPublishResult, FactoryPreviewError>;
    readonly reconcilePreview: (
      input: FactoryPreviewReconcileInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPreviewReconcileResult, FactoryPreviewError>;

    readonly listDecisionsForRequest: (
      input: FactoryDecisionsListForRequestInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsListForRequestResult, FactoryDecisionError>;
    readonly getDecision: (
      input: FactoryDecisionsGetInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsGetResult, FactoryDecisionError>;
    readonly decide: (
      input: FactoryDecisionsDecideInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsDecideResult, FactoryDecisionError>;
  }
>()("t3/factory/verification/VerificationGateways/B2RpcGateway") {}

export type B2MediaResult =
  | {
      readonly _tag: "Ok";
      readonly bytes: Uint8Array;
      readonly mimeType: string;
    }
  | { readonly _tag: "Forbidden"; readonly message: string }
  | { readonly _tag: "NotFound"; readonly message: string };

/** Authenticated read-only HTTP media gateway for verification artifacts and ambient snapshots. */
export class B2MediaGateway extends Context.Service<
  B2MediaGateway,
  {
    readonly readEvidenceArtifact: (
      artifactId: ArtifactId,
      session: B2RpcSession,
    ) => Effect.Effect<B2MediaResult>;
    readonly readAmbientSnapshot: (
      snapshotId: SnapshotId,
      session: B2RpcSession,
    ) => Effect.Effect<B2MediaResult>;
  }
>()("t3/factory/verification/VerificationGateways/B2MediaGateway") {}
