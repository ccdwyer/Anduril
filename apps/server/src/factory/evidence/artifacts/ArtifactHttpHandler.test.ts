// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../../config.ts";
import { ArtifactStorePort } from "./ArtifactStorePort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { makeFakeBlobStorageBackendPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { BlobStorageBackendPort } from "../../ops/storage/BlobStorageBackendPort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactoryEvidenceMigrations } from "../EvidenceMigrations.ts";
import * as ArtifactHttpHandler from "./ArtifactHttpHandler.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const OWNER = SteeringAuthorId.make("environment-owner");
const OTHER_VIEWER = SteeringAuthorId.make("pm:bob");

const testLayer = ArtifactHttpHandler.layer.pipe(
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-art-http-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "serves verification bytes with security headers, 403 on unauthorized viewer, 404 on unknown/ambient",
  () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStorePort;
      const handler = yield* ArtifactHttpHandler.ArtifactHttpHandler;

      const bytes = new TextEncoder().encode("verified-screenshot-bytes");
      const ownerArtifact = yield* store.record({
        requestId: FactoryRequestId.make("req:http"),
        runId: FactoryRunId.make("run:1"),
        stepId: FactoryStepId.make("step:1"),
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("build-1"),
          headRevision: TrimmedNonEmptyString.make("abc123"),
          attemptId: FactoryAttemptId.make("att:1"),
          criterionId: CriterionId.make("crit:1"),
          toolCallId: TrimmedNonEmptyString.make("tool-1"),
          contentSha256: sha256(bytes),
          intentRevision: FactoryIntentRevision.make(1),
          viewers: [OWNER],
        },
        bytes,
      });
      const restrictedArtifact = yield* store.record({
        requestId: FactoryRequestId.make("req:http"),
        runId: FactoryRunId.make("run:1"),
        stepId: FactoryStepId.make("step:1"),
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("build-1"),
          headRevision: TrimmedNonEmptyString.make("abc123"),
          attemptId: FactoryAttemptId.make("att:1"),
          criterionId: CriterionId.make("crit:2"),
          toolCallId: TrimmedNonEmptyString.make("tool-2"),
          contentSha256: sha256(bytes),
          intentRevision: FactoryIntentRevision.make(1),
          viewers: [OTHER_VIEWER],
        },
        bytes,
      });

      const ownerSession = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      // Permitted viewer gets 200 + strict security headers.
      const ok = yield* handler.handleHttpRequest(ownerArtifact.artifactId, ownerSession);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.headers["Cache-Control"], "private, no-store");
      assert.strictEqual(ok.headers["X-Content-Type-Options"], "nosniff");
      assert.strictEqual(ok.headers["Content-Type"], "image/png");
      assert.deepStrictEqual(ok.body, bytes);

      const unscoped = yield* handler.handleHttpRequest(ownerArtifact.artifactId, {
        ...ownerSession,
        scopes: [],
      });
      assert.strictEqual(unscoped.status, 403);
      const roles = makeFakeProjectRoleStore();
      roles.registerPrincipal({
        subject: ownerSession.subject,
        actorId: OWNER,
        displayName: "Owner",
      });
      const projectId = ProjectId.make("proj:proof");
      yield* roles.service.bindRequestProject(ownerArtifact.requestId, projectId);
      const read = handler
        .handleHttpRequest(ownerArtifact.artifactId, ownerSession)
        .pipe(Effect.provideService(ProjectRolePort, roles.service));
      assert.strictEqual((yield* read).status, 403);
      yield* roles.service.setRole({ projectId, actorId: OWNER, role: "owner" });
      assert.strictEqual((yield* read).status, 200);
      const revoked = yield* read.pipe(
        Effect.provideService(BlobStorageBackendPort, {
          ...makeFakeBlobStorageBackendPort().service,
          getBlob: () =>
            roles.service
              .revokeRole({ projectId, actorId: OWNER })
              .pipe(Effect.orDie, Effect.as(Option.some(bytes))),
        }),
      );
      assert.strictEqual(revoked.status, 403);
      assert.isString(revoked.body);
      assert.strictEqual((yield* read).status, 403);

      // Owner not in artifact viewers -> 403.
      const notInViewers = yield* handler.handleHttpRequest(
        restrictedArtifact.artifactId,
        ownerSession,
      );
      assert.strictEqual(notInViewers.status, 403);
      assert.strictEqual(notInViewers.headers["Cache-Control"], "private, no-store");
      assert.strictEqual(notInViewers.headers["X-Content-Type-Options"], "nosniff");

      // MCP session has no actor -> 403.
      const mcpDenied = yield* handler.handleHttpRequest(ownerArtifact.artifactId, mcpSession);
      assert.strictEqual(mcpDenied.status, 403);

      // Unknown ID and ambient snapshot ID both return 404.
      const unknown = yield* handler.handleHttpRequest(
        ArtifactId.make("art:missing"),
        ownerSession,
      );
      assert.strictEqual(unknown.status, 404);
      const ambient = yield* handler.handleHttpRequest(ArtifactId.make("snap:99"), ownerSession);
      assert.strictEqual(ambient.status, 404);

      // S1-02: dom_snapshot (text/html) gets attachment + sandbox CSP; image/png & application/json stay inline
      const domBytes = new TextEncoder().encode("<html><script>alert('xss')</script></html>");
      const domArtifact = yield* store.record({
        requestId: FactoryRequestId.make("req:http"),
        runId: FactoryRunId.make("run:1"),
        stepId: FactoryStepId.make("step:1"),
        kind: "dom_snapshot",
        mimeType: "text/html",
        binding: {
          buildId: TrimmedNonEmptyString.make("build-1"),
          headRevision: TrimmedNonEmptyString.make("abc123"),
          attemptId: FactoryAttemptId.make("att:1"),
          criterionId: CriterionId.make("crit:3"),
          toolCallId: TrimmedNonEmptyString.make("tool-3"),
          contentSha256: sha256(domBytes),
          intentRevision: FactoryIntentRevision.make(1),
          viewers: [OWNER],
        },
        bytes: domBytes,
      });
      const domResp = yield* handler.handleHttpRequest(domArtifact.artifactId, ownerSession);
      assert.strictEqual(domResp.status, 200);
      assert.strictEqual(domResp.headers["Content-Disposition"], "attachment");
      assert.strictEqual(domResp.headers["Content-Security-Policy"], "default-src 'none'; sandbox");
      assert.strictEqual(ok.headers["Content-Disposition"], undefined);
      assert.strictEqual(ok.headers["Content-Security-Policy"], undefined);
    }).pipe(Effect.provide(testLayer)),
);
