import {
  type ArtifactId,
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
  type FactoryDecisionsGetInput,
  type FactoryDecisionsGetResult,
  type FactoryDecisionsListForRequestInput,
  type FactoryDecisionsListForRequestResult,
  FactoryEvidenceError,
  type FactoryEvidenceGetArtifactInput,
  type FactoryEvidenceGetArtifactResult,
  type FactoryEvidenceGetRunReportInput,
  type FactoryEvidenceGetRunReportResult,
  type FactoryEvidenceGrantExceptionInput,
  type FactoryEvidenceGrantExceptionResult,
  type FactoryEvidenceListArtifactsInput,
  type FactoryEvidenceListArtifactsResult,
  FactoryPluginError,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsBindProjectResult,
  type FactoryPluginsListInput,
  type FactoryPluginsListResult,
  type FactoryPluginsSetEnabledInput,
  type FactoryPluginsSetEnabledResult,
  FactoryPreviewError,
  type FactoryPreviewListByRequestInput,
  type FactoryPreviewListByRequestResult,
  type FactoryPreviewPublishResult,
  type FactoryPreviewReconcileInput,
  type FactoryPreviewReconcileResult,
  FactorySnapshotError,
  type FactorySnapshotsListByRunInput,
  type FactorySnapshotsListByRunResult,
  type FactorySnapshotsSetProjectConfigInput,
  type FactorySnapshotsSetProjectConfigResult,
  type PreviewPublishInput,
  type SnapshotId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../../auth/EnvironmentAuth.ts";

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
    readonly setPluginEnabled: (
      input: FactoryPluginsSetEnabledInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetEnabledResult, FactoryPluginError>;

    readonly listPreviewsByRequest: (
      input: FactoryPreviewListByRequestInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPreviewListByRequestResult, FactoryPreviewError>;
    readonly publishPreview: (
      input: PreviewPublishInput,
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
>()("t3/factory/b2/ports/B2Gateways/B2RpcGateway") {}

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
>()("t3/factory/b2/ports/B2Gateways/B2MediaGateway") {}

const unimplementedEvidence = (method: string) =>
  Effect.fail(
    new FactoryEvidenceError({
      reason: "unimplemented",
      message: `${method} is not wired yet (Wave 0 stub).`,
    }),
  );

const unimplementedSnapshot = (method: string) =>
  Effect.fail(
    new FactorySnapshotError({
      reason: "unimplemented",
      message: `${method} is not wired yet (Wave 0 stub).`,
    }),
  );

const unimplementedPlugin = (method: string) =>
  Effect.fail(
    new FactoryPluginError({
      reason: "unimplemented",
      message: `${method} is not wired yet (Wave 0 stub).`,
    }),
  );

const unimplementedPreview = (method: string) =>
  Effect.fail(
    new FactoryPreviewError({
      reason: "unimplemented",
      message: `${method} is not wired yet (Wave 0 stub).`,
    }),
  );

const unimplementedDecision = (method: string) =>
  Effect.fail(
    new FactoryDecisionError({
      reason: "unimplemented",
      message: `${method} is not wired yet (Wave 0 stub).`,
    }),
  );

/** Wave 0 stub layer; replaced in Wave 2 with live Builder 1 + Builder 3 RPC implementations. */
export const layerRpcStub = Layer.succeed(
  B2RpcGateway,
  B2RpcGateway.of({
    listArtifacts: Effect.fn("B2RpcGateway.listArtifacts")(() =>
      unimplementedEvidence("factory.evidence.listArtifacts"),
    ),
    getArtifact: Effect.fn("B2RpcGateway.getArtifact")(() =>
      unimplementedEvidence("factory.evidence.getArtifact"),
    ),
    getRunReport: Effect.fn("B2RpcGateway.getRunReport")(() =>
      unimplementedEvidence("factory.evidence.getRunReport"),
    ),
    grantException: Effect.fn("B2RpcGateway.grantException")(() =>
      unimplementedEvidence("factory.evidence.grantException"),
    ),

    listSnapshotsByRun: Effect.fn("B2RpcGateway.listSnapshotsByRun")(() =>
      unimplementedSnapshot("factory.snapshots.listByRun"),
    ),
    setSnapshotProjectConfig: Effect.fn("B2RpcGateway.setSnapshotProjectConfig")(() =>
      unimplementedSnapshot("factory.snapshots.setProjectConfig"),
    ),

    listPlugins: Effect.fn("B2RpcGateway.listPlugins")(() =>
      unimplementedPlugin("factory.plugins.list"),
    ),
    bindPluginProject: Effect.fn("B2RpcGateway.bindPluginProject")(() =>
      unimplementedPlugin("factory.plugins.bindProject"),
    ),
    setPluginEnabled: Effect.fn("B2RpcGateway.setPluginEnabled")(() =>
      unimplementedPlugin("factory.plugins.setEnabled"),
    ),

    listPreviewsByRequest: Effect.fn("B2RpcGateway.listPreviewsByRequest")(() =>
      unimplementedPreview("factory.preview.listByRequest"),
    ),
    publishPreview: Effect.fn("B2RpcGateway.publishPreview")(() =>
      unimplementedPreview("factory.preview.publish"),
    ),
    reconcilePreview: Effect.fn("B2RpcGateway.reconcilePreview")(() =>
      unimplementedPreview("factory.preview.reconcile"),
    ),

    listDecisionsForRequest: Effect.fn("B2RpcGateway.listDecisionsForRequest")(() =>
      unimplementedDecision("factory.decisions.listForRequest"),
    ),
    getDecision: Effect.fn("B2RpcGateway.getDecision")(() =>
      unimplementedDecision("factory.decisions.getDecision"),
    ),
    decide: Effect.fn("B2RpcGateway.decide")(() =>
      unimplementedDecision("factory.decisions.decide"),
    ),
  }),
);

/** Wave 0 stub layer; replaced in Wave 2 with live ArtifactHttpHandler + SnapshotHttpHandler. */
export const layerMediaStub = Layer.succeed(
  B2MediaGateway,
  B2MediaGateway.of({
    readEvidenceArtifact: Effect.fn("B2MediaGateway.readEvidenceArtifact")(() =>
      Effect.succeed({ _tag: "NotFound", message: "Evidence media handler is not wired yet." }),
    ),
    readAmbientSnapshot: Effect.fn("B2MediaGateway.readAmbientSnapshot")(() =>
      Effect.succeed({ _tag: "NotFound", message: "Snapshot media handler is not wired yet." }),
    ),
  }),
);
