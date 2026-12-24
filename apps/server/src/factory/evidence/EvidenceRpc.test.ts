// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  type ArtifactId,
  CriterionId,
  type FactoryEvidenceOpenWaiverDecisionInput,
  waiverDecisionId,
} from "@t3tools/contracts/factoryEvidence";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { SteeringCommandId } from "@t3tools/contracts/factorySteeringRpc";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ArtifactStorePort } from "./artifacts/ArtifactStorePort.ts";
import { MINIMAL_PNG_BYTES } from "../plugins/verifiers/web/WebBrowserDriver.ts";
import { VerdictPort } from "./verdicts/VerdictPort.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { makeFakeBlobStorageBackendPort } from "../ops/fakes/FakeOpsPorts.ts";
import { BlobStorageBackendPort } from "../ops/storage/BlobStorageBackendPort.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as DecisionRpc from "./decisions/DecisionRpc.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as ArtifactStore from "./artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "./EvidenceMigrations.ts";
import * as EvidenceRpc from "./EvidenceRpc.ts";
import * as VerdictStore from "./verdicts/VerdictStore.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:ev-rpc");
const RUN_ID = FactoryRunId.make("run:1");
const STEP_A = FactoryStepId.make("step:a");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const OWNER = SteeringAuthorId.make("environment-owner");
const REV_0 = FactoryIntentRevision.make(0);

const testLayer = EvidenceRpc.layer.pipe(
  Layer.provideMerge(VerdictStore.layer),
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(SteeringDecisions.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-rpc-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "serves listArtifacts, getArtifact, getRunReport, and owner-gated grantException with SteeringDecisions",
  () =>
    Effect.gen(function* () {
      const artifacts = yield* ArtifactStorePort;
      const verdicts = yield* VerdictPort;
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const rpc = yield* EvidenceRpc.EvidenceRpc;

      const ownerSession = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      const crit1 = CriterionId.make("crit:1");
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [
          {
            criterionId: crit1,
            requestId: REQUEST_ID,
            intentRevision: REV_0,
            platform: "web",
            title: TrimmedNonEmptyString.make("Renders landing page"),
            expectationText: TrimmedNonEmptyString.make("Landing page renders hero"),
            textSha256: sha256(new TextEncoder().encode("Landing page renders hero")),
            scopeStepIds: [STEP_A],
            createdAtMs: 1_700_000_000_000,
          },
        ],
      });

      const bytes = MINIMAL_PNG_BYTES;
      const art = yield* artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("b1"),
          headRevision: TrimmedNonEmptyString.make("h1"),
          attemptId: ATTEMPT_1,
          criterionId: crit1,
          toolCallId: TrimmedNonEmptyString.make("tool:1"),
          contentSha256: sha256(bytes),
          intentRevision: REV_0,
          viewers: [OWNER, SteeringAuthorId.make("private:viewer")],
        },
        bytes,
      });

      const listed = yield* rpc.listArtifacts({ requestId: REQUEST_ID }, ownerSession);
      assert.strictEqual(listed.artifacts.length, 1);
      assert.deepStrictEqual(listed.artifacts[0]?.binding.viewers, [OWNER]);

      const got = yield* rpc.getArtifact({ artifactId: art.artifactId }, ownerSession);
      assert.strictEqual(got.artifact.artifactId, art.artifactId);
      assert.deepStrictEqual(got.artifact.binding.viewers, [OWNER]);
      const restricted = yield* artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: art.kind,
        mimeType: art.mimeType,
        binding: { ...art.binding, viewers: [SteeringAuthorId.make("private:viewer")] },
        bytes,
      });
      const submit = (artifactId: typeof art.artifactId, verdict: "pass" | "fail") =>
        verdicts.submit({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit1,
          attemptId: ATTEMPT_1,
          intentRevision: REV_0,
          pluginName: "factory.verifier.web",
          pluginVersion: "1.0.0",
          verdict,
          executed: true,
          expectedSummary: "Hero",
          observedSummary: verdict === "pass" ? "Hero" : "Missing hero",
          artifactIds: [artifactId],
        });
      const read = rpc.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, ownerSession);
      const lossless = Buffer.from(
        "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
        "base64",
      );
      const lossy = Buffer.from(
        "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=",
        "base64",
      );
      const unknownVersion = Buffer.from(lossless);
      unknownVersion[24] = 0xe0;
      const truncatedPartition = Buffer.from(lossy);
      truncatedPartition[21] = 0xff;
      // A matching digest cannot establish that the captured proof can be read.
      const partials = {
        "application/json": new TextEncoder().encode('{"assertionsExecuted":'),
        "text/html": new Uint8Array([0xff, 0xfe]),
        "text/plain": new TextEncoder().encode("   "),
        "image/png": bytes.slice(0, -12),
        "image/jpeg": Buffer.from("ffd8ffc000110800010001", "hex"),
        "image/webp": Buffer.from("524946461a000000574542505650384c0e0000002f00000000", "hex"),
      };
      for (const [mimeType, capture, readable, kind] of [
        ...Object.entries(partials).map(([mime, data]) => [mime, data, false] as const),
        ["image/png", partials["image/png"], false, "other"],
        ["image/png", bytes, true, "other"],
        // Matching dimensions and complete outer containers, but no scan or image data.
        ["image/jpeg", Buffer.from("ffd8ffc0000b080001000101011100ffd9", "hex"), false],
        [
          "image/webp",
          Buffer.from("524946461600000057454250565038580a00000000000000000000000000", "hex"),
          false,
        ],
        // Complete 1x1 JPEG, lossless WebP and lossy WebP.
        [
          "image/jpeg",
          Buffer.from(
            "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
            "base64",
          ),
          true,
        ],
        ["image/webp", lossless, true],
        ["image/webp", lossy, true],
        ["image/webp", unknownVersion, false],
        ["image/webp", truncatedPartition, false],
      ] as const) {
        const proof = yield* artifacts.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: kind ?? (mimeType.startsWith("image/") ? art.kind : "dom_snapshot"),
          mimeType,
          binding: { ...art.binding, contentSha256: sha256(capture) },
          bytes: capture,
        });
        yield* submit(proof.artifactId, "pass");
        const result = yield* read;
        assert.strictEqual(result.acceptance.accepted, readable, `${proof.kind} ${mimeType}`);
        if (!readable) assert.strictEqual(result.verdicts[0]?.blockedCause, "missing_artifact");
      }
      yield* submit(art.artifactId, "pass");
      assert.isTrue((yield* read).acceptance.accepted);
      const roles = makeFakeProjectRoleStore();
      const project = ProjectId.make("project:checkout");
      roles.registerPrincipal({
        subject: ownerSession.subject,
        actorId: OWNER,
        displayName: "Owner",
      });
      yield* roles.service.setRole({ projectId: project, actorId: OWNER, role: "owner" });
      yield* roles.service.bindRequestProject(REQUEST_ID, project);
      const revoked = yield* read.pipe(
        Effect.provideService(ProjectRolePort, roles.service),
        Effect.provideService(BlobStorageBackendPort, {
          ...makeFakeBlobStorageBackendPort().service,
          getBlob: () =>
            roles.service
              .revokeRole({ projectId: project, actorId: OWNER })
              .pipe(Effect.orDie, Effect.as(Option.some(bytes))),
        }),
        Effect.flip,
      );
      assert.strictEqual(revoked.reason, "not_permitted");
      const list = artifacts.listByRequest;
      const evaluate = verdicts.evaluateRun;
      const revoke = roles.service
        .revokeRole({ projectId: project, actorId: OWNER })
        .pipe(Effect.orDie);
      yield* roles.service.setRole({ projectId: project, actorId: OWNER, role: "owner" });
      vi.spyOn(artifacts, "listByRequest").mockImplementationOnce((...args) =>
        list(...args).pipe(Effect.tap(() => revoke)),
      );
      const staleList = yield* rpc
        .listArtifacts({ requestId: REQUEST_ID }, ownerSession)
        .pipe(Effect.provideService(ProjectRolePort, roles.service), Effect.result);
      yield* roles.service.setRole({ projectId: project, actorId: OWNER, role: "owner" });
      vi.spyOn(verdicts, "evaluateRun").mockImplementationOnce((input) =>
        evaluate(input).pipe(Effect.tap(() => revoke)),
      );
      const staleEmpty = yield* rpc
        .getRunReport(
          { requestId: REQUEST_ID, runId: FactoryRunId.make("run:pending") },
          ownerSession,
        )
        .pipe(Effect.provideService(ProjectRolePort, roles.service), Effect.result);
      assert.deepStrictEqual(
        [staleList, staleEmpty].map((result) => result._tag === "Failure" && result.failure.reason),
        ["not_permitted", "not_permitted"],
      );
      yield* Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* Ledger.ExecutionLedgerStore;
        const sql = yield* SqlClient.SqlClient;
        const projectId = "project:checkout";
        const { correlationId, status } = yield* ledger.createCorrelation({
          projectId,
          requestId: REQUEST_ID,
          pmThreadId: REQUEST_ID,
          interpretedRunId: RUN_ID,
          intentRevision: REV_0,
        });
        const candidate = {
          baselineFindings: [],
          correlationId,
          projectId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          attemptId: ATTEMPT_1,
          workerId: "worker",
          leaseId: "lease",
          leaseFence: 1,
          headSha: art.binding.headRevision,
          baseSha: "base",
          branchName: "candidate",
          workspacePath: "/fixture",
          buildId: art.binding.buildId,
          buildDigest: "digest",
          changedPaths: ["index.html"],
        };
        yield* ledger.recordCandidateManifest(candidate);
        const verify = sql`UPDATE factory_candidate_jobs SET status='verified'`;
        yield* verify;
        assert.isTrue((yield* read).acceptance.accepted);
        yield* ledger.updateCorrelation(correlationId, { status: "superseded" });
        const historical = yield* read;
        assert.strictEqual(historical.accounting.passed, 1);
        assert.isFalse(historical.acceptance.accepted);
        yield* ledger.updateCorrelation(correlationId, { status });
        const changedWhileReading = yield* read.pipe(
          Effect.provideService(Ledger.ExecutionLedgerStore, {
            ...ledger,
            getCandidateVerification: (id) =>
              ledger
                .getCandidateVerification(id)
                .pipe(
                  Effect.tap(() => ledger.recordCandidateManifest({ ...candidate, buildId: "b2" })),
                ),
          }),
        );
        assert.isFalse(changedWhileReading.acceptance.accepted);
        const pending = yield* read;
        assert.isFalse(pending.acceptance.accepted);
        assert.isNotEmpty(pending.acceptance.blockingReasons);
        yield* verify;
        assert.isFalse((yield* read).acceptance.accepted);
        yield* ledger.recordCandidateManifest({ ...candidate, attemptId: "att:2" });
        yield* verify;
        assert.isFalse((yield* read).acceptance.accepted);
        yield* ledger.recordCandidateManifest(candidate);
        assert.isFalse((yield* read).acceptance.accepted);
      }).pipe(Effect.provide(Ledger.layerWith({ checkBuilds: false })));
      const race = yield* Effect.gen(function* () {
        const reader = yield* EvidenceRpc.EvidenceRpc;
        return yield* Effect.result(
          reader.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, ownerSession),
        );
      }).pipe(
        Effect.provide(
          Layer.fresh(EvidenceRpc.layer).pipe(
            Layer.provide(
              Layer.succeed(ArtifactStorePort, {
                ...artifacts,
                readBytes: (id, viewer) =>
                  artifacts
                    .readBytes(id, viewer)
                    .pipe(Effect.tap(() => submit(art.artifactId, "fail").pipe(Effect.orDie))),
              }),
            ),
          ),
        ),
      );
      assert.strictEqual((yield* read).accounting.failed, 1);
      assert.isFalse(race._tag === "Success" && race.success.acceptance.accepted);
      assert.strictEqual(race._tag, "Failure");
      if (race._tag === "Failure") assert.strictEqual(race.failure.reason, "invalid_state");
      yield* submit(art.artifactId, "pass");
      let revision = 0;
      const changingRequest = Layer.mock(FactoryCoordinator.FactoryCoordinator)({
        currentIntentRevision: () => Effect.sync(() => FactoryIntentRevision.make(revision++)),
      });
      const stale = yield* Effect.flip(read.pipe(Effect.provide(changingRequest)));
      assert.strictEqual(stale.reason, "invalid_state");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const blob = path.join(config.stateDir, "factory", "evidence", sha256(bytes));
      yield* fs.remove(blob);
      const missing = yield* read;
      assert.isFalse(missing.acceptance.accepted);
      assert.strictEqual(missing.verdicts[0]?.blockedCause, "missing_artifact");
      assert.strictEqual(missing.accounting.passed, 0);
      assert.strictEqual(missing.accounting.blocked, 1);
      assert.deepStrictEqual(missing.acceptance.accounting, missing.accounting);
      yield* fs.writeFile(blob, new TextEncoder().encode("tampered"));
      assert.isFalse((yield* read).acceptance.accepted);
      yield* fs.writeFile(blob, bytes);
      assert.isTrue((yield* read).acceptance.accepted);
      yield* submit(art.artifactId, "fail");
      assert.strictEqual((yield* read).accounting.failed, 1);
      revision = 0;
      const staleFailure = yield* Effect.flip(read.pipe(Effect.provide(changingRequest)));
      assert.strictEqual(staleFailure.reason, "invalid_state");
      yield* fs.remove(blob);
      const missingFailure = yield* read;
      assert.strictEqual(missingFailure.verdicts[0]?.blockedCause, "missing_artifact");
      assert.deepStrictEqual(missingFailure.verdicts[0]?.artifactIds, []);
      assert.strictEqual(missingFailure.accounting.failed, 0);
      assert.strictEqual(missingFailure.accounting.blocked, 1);
      assert.isFalse(missingFailure.acceptance.accepted);
      assert.deepStrictEqual(missingFailure.acceptance.accounting, missingFailure.accounting);
      assert.strictEqual(missingFailure.acceptance.blockingReasons.length, 1);
      yield* fs.writeFile(blob, bytes);
      assert.strictEqual((yield* read).accounting.failed, 1);
      yield* submit(restricted.artifactId, "pass");
      const unreadable = yield* read;
      assert.isFalse(unreadable.acceptance.accepted);
      assert.deepStrictEqual(unreadable.verdicts[0]?.artifactIds, []);
      assert.strictEqual(unreadable.verdicts[0]?.observedSummary, "");
      yield* verdicts.submit({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId: crit1,
        attemptId: ATTEMPT_1,
        intentRevision: REV_0,
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "fail",
        executed: true,
        expectedSummary: "restricted expectation",
        observedSummary: "restricted result",
        artifactIds: [restricted.artifactId],
      });
      const privateReport = yield* rpc.getRunReport(
        { requestId: REQUEST_ID, runId: RUN_ID },
        ownerSession,
      );
      assert.strictEqual(privateReport.verdicts[0]?.verdict, "fail");
      assert.deepStrictEqual(privateReport.verdicts[0]?.artifactIds, []);
      assert.strictEqual(privateReport.verdicts[0]?.observedSummary, "");
      assert.strictEqual(privateReport.verdicts[0]?.expectedSummary, "");
      assert.strictEqual(
        got.contentPath,
        `/api/factory/evidence/${encodeURIComponent(art.artifactId)}/content`,
      );

      const deniedList = yield* Effect.flip(
        rpc.listArtifacts({ requestId: REQUEST_ID }, mcpSession),
      );
      assert.strictEqual(deniedList.reason, "not_permitted");

      // Non-owner session cannot grant exception.
      const deniedWaive = yield* Effect.flip(
        rpc.grantException(
          {
            commandId: SteeringCommandId.make("cmd:waive-mcp"),
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit1,
            rationale: "Not allowed",
            alternativesConsidered: [],
          },
          mcpSession,
        ),
      );
      assert.strictEqual(deniedWaive.reason, "owner_required");

      // S1-09: Single-call self-approval without a pre-approved decision fails closed.
      const unapprovedWaive = yield* Effect.flip(
        rpc.grantException(
          {
            commandId: SteeringCommandId.make("cmd:waive-owner"),
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit1,
            rationale: "Verified manually on staging",
            alternativesConsidered: ["Re-run CI"],
          },
          ownerSession,
        ),
      );
      assert.strictEqual(unapprovedWaive.reason, "invalid_state");

      const reviewed = yield* submit(art.artifactId, "fail");
      const waiverCmdId = SteeringCommandId.make("cmd:waive-owner");
      const scope = {
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId: crit1,
        commandId: waiverCmdId,
        verdictId: reviewed.verdictId,
      };
      const { decisionId: deterministicDecisionId, card } = yield* rpc.openWaiverDecision(
        {
          ...scope,
          projectId: TrimmedNonEmptyString.make("proj:real-storefront"),
          headRevision: "h1",
          build: "b1",
        },
        ownerSession,
      );
      assert.strictEqual(deterministicDecisionId, waiverDecisionId(scope));
      yield* decisions.decide({
        commandId: CommandId.make("cmd:approve-decision-separately"),
        decisionId: deterministicDecisionId,
        actor: OWNER,
        action: "approve",
        seenBinding: card.binding,
        rationale: "Verified manually on staging",
        alternativesConsidered: ["Re-run CI"],
      });

      const grant = rpc.grantException(
        {
          ...scope,
          rationale: "Verified manually on staging",
          alternativesConsidered: ["Re-run CI"],
        },
        ownerSession,
      );
      const waived = yield* grant;
      assert.strictEqual(waived.verdict.verdict, "exception");
      assert.strictEqual(waived.waiver.grantedBy, OWNER);
      assert.strictEqual(waived.waiver.decisionId, deterministicDecisionId);

      // Production always has the build record; a build-bound approval reads as stale without it.
      const decisionList = yield* decisions
        .listForRequest(REQUEST_ID)
        .pipe(Effect.provide(Ledger.layerWith({ checkBuilds: false })));
      assert.strictEqual(decisionList.length, 1);
      assert.strictEqual(decisionList[0]?.decisionId, waived.waiver.decisionId);
      assert.isTrue(decisionList[0]?.approvalValid);

      const report = yield* rpc.getRunReport(
        { requestId: REQUEST_ID, runId: RUN_ID },
        ownerSession,
      );
      assert.isTrue(report.acceptance.accepted);
      assert.strictEqual(report.accounting.excepted, 1);
      yield* fs.remove(blob);
      const lostWaiverProof = yield* read;
      assert.isFalse(lostWaiverProof.acceptance.accepted);
      assert.strictEqual(lostWaiverProof.accounting.excepted, 0);
      assert.strictEqual(lostWaiverProof.accounting.blocked, 1);
      assert.deepStrictEqual(lostWaiverProof.acceptance.accounting, lostWaiverProof.accounting);
      assert.strictEqual(lostWaiverProof.verdicts[0]?.blockedCause, "missing_artifact");
      assert.deepStrictEqual(lostWaiverProof.verdicts[0]?.artifactIds, []);
      yield* fs.writeFile(blob, bytes);
      assert.isTrue((yield* read).acceptance.accepted);
      const failed = yield* submit(art.artifactId, "fail");
      assert.strictEqual((yield* read).accounting.failed, 1);
      assert.strictEqual((yield* Effect.flip(grant)).reason, "invalid_state");
      assert.isFalse((yield* read).acceptance.accepted);

      const pending = {
        commandId: SteeringCommandId.make("cmd:waive-retry"),
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId: crit1,
        verdictId: failed.verdictId,
      };
      const opened = yield* rpc.openWaiverDecision(
        { ...pending, headRevision: "h1", build: "b1" },
        ownerSession,
      );
      const retry = yield* submit(art.artifactId, "fail");
      assert.strictEqual(retry.recordedAtMs, failed.recordedAtMs);
      yield* decisions.decide({
        commandId: CommandId.make("cmd:approve-earlier-failure"),
        decisionId: opened.decisionId,
        actor: OWNER,
        action: "approve",
        seenBinding: opened.card.binding,
        rationale: "Reviewed the earlier failure",
        alternativesConsidered: [],
      });
      const late = yield* Effect.flip(
        rpc.grantException(
          { ...pending, rationale: "Reviewed the earlier failure", alternativesConsidered: [] },
          ownerSession,
        ),
      );
      assert.strictEqual(late.reason, "invalid_state");
      const staleOpen = yield* Effect.flip(
        rpc.openWaiverDecision(
          {
            ...pending,
            commandId: CommandId.make("cmd:stale-open"),
            headRevision: "h1",
            build: "b1",
          },
          ownerSession,
        ),
      );
      assert.strictEqual(staleOpen.reason, "invalid_state");
      assert.isFalse((yield* read).acceptance.accepted);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("S1-09: enforces ProjectRolePort read isolation on getRunReport", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectA = ProjectId.make("proj:alpha");
  const projectB = ProjectId.make("proj:beta");
  const alice = SteeringAuthorId.make("pm:alice");
  const bob = SteeringAuthorId.make("pm:bob");
  const aliceSession = {
    subject: "user:alice",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  };
  const bobSession = {
    subject: "user:bob",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  };

  const roleLayer = Layer.succeed(ProjectRolePort, roleStore.service);
  const isolatedLayer = EvidenceRpc.layer.pipe(
    Layer.provideMerge(roleLayer),
    Layer.provideMerge(VerdictStore.layer),
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provideMerge(SteeringDecisions.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(
      FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-rpc-iso-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    roleStore.registerPrincipal({
      subject: "user:alice",
      actorId: alice,
      displayName: "Alice",
    });
    roleStore.registerPrincipal({
      subject: "user:bob",
      actorId: bob,
      displayName: "Bob",
    });
    yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "owner" });
    yield* roleStore.service.setRole({ projectId: projectB, actorId: bob, role: "owner" });
    yield* roleStore.service.bindRequestProject(REQUEST_ID, projectA);

    const rpc = yield* EvidenceRpc.EvidenceRpc;
    const denied = yield* Effect.flip(
      rpc.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, bobSession),
    );
    assert.strictEqual(denied.reason, "not_permitted");

    const ok = yield* rpc.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, aliceSession);
    assert.strictEqual(ok.acceptance.requestId, REQUEST_ID);
  }).pipe(Effect.provide(isolatedLayer));
});

/** Records proof for head-1/build-1 and a verdict on it for RUN_ID. */
const failingVerdict = (
  criterionId: CriterionId,
  viewers: ReadonlyArray<SteeringAuthorId>,
  verdict: "fail" | "pass" = "fail",
) =>
  Effect.gen(function* () {
    const artifacts = yield* ArtifactStorePort;
    const verdicts = yield* VerdictPort;
    const bytes = new TextEncoder().encode(`{"observed":"${criterionId} ${verdict}"}`);
    const art = yield* artifacts.record({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      stepId: STEP_A,
      kind: "console_log",
      mimeType: "application/json",
      binding: {
        buildId: TrimmedNonEmptyString.make("build-1"),
        headRevision: TrimmedNonEmptyString.make("head-1"),
        attemptId: ATTEMPT_1,
        criterionId,
        toolCallId: TrimmedNonEmptyString.make(`tool:${criterionId}`),
        contentSha256: sha256(bytes),
        intentRevision: REV_0,
        viewers: [viewers[0]!, ...viewers.slice(1)],
      },
      bytes,
    });
    return yield* verdicts.submit({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      criterionId,
      attemptId: ATTEMPT_1,
      intentRevision: REV_0,
      headRevision: "head-1",
      buildId: "build-1",
      pluginName: "factory.verifier.web",
      pluginVersion: "1.0.0",
      verdict,
      executed: true,
      expectedSummary: "Checkout",
      observedSummary: verdict === "pass" ? "Checkout" : "No checkout",
      artifactIds: [art.artifactId],
    });
  });

it.effect(
  "a waiver opens only for a current failing result of a real run, binds that result's build, and is approved only with gate approval strength",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const project = ProjectId.make("proj:waiver-f7");
    const paula = SteeringAuthorId.make("pm:paula");
    const pete = SteeringAuthorId.make("pm:pete");
    const carol = SteeringAuthorId.make("approver:carol");
    const olive = SteeringAuthorId.make("owner:olive");
    const sessionOf = (subject: string) => ({
      subject,
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    const fullLayer = Layer.mergeAll(EvidenceRpc.layer, DecisionRpc.layer).pipe(
      Layer.provideMerge(Ledger.layerWith({ checkBuilds: false })),
      Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
      Layer.provideMerge(VerdictStore.layer),
      Layer.provideMerge(ArtifactStore.layer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-waiver-f7-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      for (const [actorId, role] of [
        [paula, "pm"],
        [pete, "pm"],
        [carol, "gate_approver"],
        [olive, "owner"],
      ] as const) {
        roleStore.registerPrincipal({ subject: `user:${actorId}`, actorId, displayName: actorId });
        yield* roleStore.service.setRole({ projectId: project, actorId, role });
      }
      yield* roleStore.service.bindRequestProject(REQUEST_ID, project);
      yield* runFactoryExecutionMigrations();
      const verdicts = yield* VerdictPort;
      const evidenceRpc = yield* EvidenceRpc.EvidenceRpc;
      const decisionRpc = yield* DecisionRpc.DecisionRpc;
      const [failingCrit, passingCrit] = [
        CriterionId.make("crit:f7-fail"),
        CriterionId.make("crit:f7-pass"),
      ];
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [failingCrit, passingCrit].map((criterionId) => ({
          criterionId,
          requestId: REQUEST_ID,
          intentRevision: REV_0,
          platform: "web" as const,
          title: TrimmedNonEmptyString.make("Checkout"),
          expectationText: TrimmedNonEmptyString.make("Checkout"),
          textSha256: sha256(new TextEncoder().encode("Checkout")),
          scopeStepIds: [STEP_A],
          createdAtMs: 1,
        })),
      });
      const viewers = [paula, pete, carol, olive];
      const failing = yield* failingVerdict(failingCrit, viewers);
      const passing = yield* failingVerdict(passingCrit, viewers, "pass");
      let opens = 0;
      const open = (input: Partial<FactoryEvidenceOpenWaiverDecisionInput>, actor = paula) =>
        evidenceRpc.openWaiverDecision(
          {
            commandId: SteeringCommandId.make(`cmd:open:${++opens}`),
            requestId: REQUEST_ID,
            criterionId: failingCrit,
            runId: RUN_ID,
            ...input,
          },
          sessionOf(`user:${actor}`),
        );

      // No result named, an invented run, or a check that passed: nothing to waive.
      const unnamed = yield* Effect.flip(
        open({ runId: FactoryRunId.make("run:none"), headRevision: "head-1", build: "build-1" }),
      );
      assert.strictEqual(unnamed.reason, "invalid_state");
      assert.match(unnamed.message, /needs the failed or blocked check result it covers/);
      const invented = yield* Effect.flip(
        open({ runId: FactoryRunId.make("run:none"), verdictId: failing.verdictId }),
      );
      assert.strictEqual(invented.reason, "not_found");
      assert.match(invented.message, /run:none has no result for this check/);
      const passed = yield* Effect.flip(
        open({ criterionId: passingCrit, verdictId: passing.verdictId }),
      );
      assert.strictEqual(passed.reason, "invalid_state");
      assert.match(passed.message, /Only a failed or blocked check can be waived/);

      // The build comes from the failing result, whatever the client sends.
      const opened = yield* open({
        verdictId: failing.verdictId,
        headRevision: "head-other",
        build: "build-other",
      });
      assert.strictEqual(opened.card.binding.headRevision, "head-1");
      assert.strictEqual(opened.card.binding.build, "build-1");
      assert.strictEqual(opened.card.requiredRole, "gate_approver");

      const approve = (decisionId: typeof opened.decisionId, actor: SteeringAuthorId) =>
        decisionRpc.decide(
          {
            commandId: SteeringCommandId.make(`cmd:approve:${++opens}`),
            decisionId,
            action: "approve",
            seenBinding: opened.card.binding,
            rationale: "Checked by hand",
            alternativesConsidered: [],
          },
          sessionOf(`user:${actor}`),
        );
      // Neither the PM who asked nor another PM approves a waiver; two PMs cannot trade approvals.
      for (const pm of [paula, pete]) {
        const refused = yield* Effect.flip(approve(opened.decisionId, pm));
        assert.strictEqual(refused.reason, "not_permitted");
        assert.match(refused.message, /needs gate approval rights/i);
      }
      assert.strictEqual((yield* approve(opened.decisionId, carol)).decision.state, "closed");
      const ownersOwn = yield* open({ verdictId: failing.verdictId }, olive);
      assert.strictEqual((yield* approve(ownersOwn.decisionId, olive)).decision.state, "closed");
      const forOwner = yield* open({ verdictId: failing.verdictId });
      assert.strictEqual((yield* approve(forOwner.decisionId, olive)).decision.state, "closed");

      // The PM who asked may withdraw their own waiver; no one below gate strength rejects another's.
      const reject = (decisionId: typeof opened.decisionId, actor: SteeringAuthorId) =>
        decisionRpc.decide(
          {
            commandId: SteeringCommandId.make(`cmd:reject:${++opens}`),
            decisionId,
            action: "reject",
            seenBinding: opened.card.binding,
            rationale: "No longer needed",
            alternativesConsidered: [],
          },
          sessionOf(`user:${actor}`),
        );
      const withdrawable = yield* open({ verdictId: failing.verdictId });
      const othersReject = yield* Effect.flip(reject(withdrawable.decisionId, pete));
      assert.strictEqual(othersReject.reason, "not_permitted");
      const withdrawn = (yield* reject(withdrawable.decisionId, paula)).decision;
      assert.strictEqual(withdrawn.state, "closed");
      assert.strictEqual(withdrawn.action, "reject");

      // A waiver card approved by a PM before this rule (no requiredRole) is never granted.
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const legacyCommand = SteeringCommandId.make("cmd:legacy-pm-approved");
      const legacyId = waiverDecisionId({
        commandId: legacyCommand,
        runId: RUN_ID,
        criterionId: failingCrit,
        verdictId: failing.verdictId,
      });
      const { requiredRole: _required, ...legacyCard } = opened.card;
      const legacyRejectId = waiverDecisionId({
        commandId: SteeringCommandId.make("cmd:legacy-reject"),
        runId: RUN_ID,
        criterionId: failingCrit,
        verdictId: failing.verdictId,
      });
      yield* decisions.open({ ...legacyCard, decisionId: legacyRejectId });
      const legacyOthersReject = yield* Effect.flip(reject(legacyRejectId, pete));
      assert.strictEqual(legacyOthersReject.reason, "not_permitted");
      yield* decisions.open({ ...legacyCard, decisionId: legacyId });
      yield* decisions.decide({
        commandId: CommandId.make("cmd:legacy-pm-approve"),
        decisionId: legacyId,
        actor: pete,
        action: "approve",
        seenBinding: opened.card.binding,
        rationale: "Looks fine",
        alternativesConsidered: [],
      });
      const weakGrant = yield* Effect.flip(
        evidenceRpc.grantException(
          {
            commandId: legacyCommand,
            verdictId: failing.verdictId,
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: failingCrit,
            rationale: "Checked by hand",
            alternativesConsidered: [],
          },
          sessionOf(`user:${paula}`),
        ),
      );
      assert.strictEqual(weakGrant.reason, "not_permitted");
      assert.match(weakGrant.message, /approved without gate approval rights/i);
      // A granted waiver is counted as waived, never as a pass.
      yield* evidenceRpc.grantException(
        {
          commandId: SteeringCommandId.make("cmd:open:4"),
          verdictId: failing.verdictId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: failingCrit,
          rationale: "Checked by hand",
          alternativesConsidered: [],
        },
        sessionOf(`user:${paula}`),
      );
      const report = yield* evidenceRpc.getRunReport(
        { requestId: REQUEST_ID, runId: RUN_ID },
        sessionOf(`user:${paula}`),
      );
      assert.strictEqual(report.accounting.excepted, 1);
      assert.strictEqual(report.accounting.passed, 1);
      assert.strictEqual(
        report.verdicts.find((v) => v.criterionId === failingCrit)?.verdict,
        "exception",
      );
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "R2-S1-05: openWaiverDecision -> DecisionRpc.decide -> grantException works end-to-end with real ProjectRolePort principals",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectA = ProjectId.make("proj:waiver-a");
    const projectB = ProjectId.make("proj:waiver-b");
    const alice = SteeringAuthorId.make("owner:alice");
    const carol = SteeringAuthorId.make("approver:carol");
    const bob = SteeringAuthorId.make("owner:bob");

    const aliceSession = {
      subject: "user:alice",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const carolSession = {
      subject: "user:carol",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const bobSession = {
      subject: "user:bob",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };

    const roleLayer = Layer.succeed(ProjectRolePort, roleStore.service);
    const fullLayer = Layer.mergeAll(EvidenceRpc.layer, DecisionRpc.layer).pipe(
      Layer.provideMerge(Ledger.layerWith({ checkBuilds: false })),
      Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
      Layer.provideMerge(VerdictStore.layer),
      Layer.provideMerge(ArtifactStore.layer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(roleLayer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-waiver-r2-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      roleStore.registerPrincipal({ subject: "user:alice", actorId: alice, displayName: "Alice" });
      roleStore.registerPrincipal({ subject: "user:carol", actorId: carol, displayName: "Carol" });
      roleStore.registerPrincipal({ subject: "user:bob", actorId: bob, displayName: "Bob" });
      yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "owner" });
      yield* roleStore.service.setRole({
        projectId: projectA,
        actorId: carol,
        role: "gate_approver",
      });
      yield* roleStore.service.setRole({ projectId: projectB, actorId: bob, role: "owner" });
      yield* roleStore.service.bindRequestProject(REQUEST_ID, projectA);

      const verdicts = yield* VerdictPort;
      const evidenceRpc = yield* EvidenceRpc.EvidenceRpc;
      const decisionRpc = yield* DecisionRpc.DecisionRpc;
      yield* runFactoryExecutionMigrations();
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const sql = yield* SqlClient.SqlClient;
      yield* ledger.createCorrelation({
        projectId: projectA,
        requestId: REQUEST_ID,
        interpretedRunId: "run:replacement",
        intentRevision: REV_0,
      });

      const crit1 = CriterionId.make("crit:waiver-r2");
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [
          {
            criterionId: crit1,
            requestId: REQUEST_ID,
            intentRevision: REV_0,
            platform: "web",
            title: TrimmedNonEmptyString.make("Waivable check"),
            expectationText: TrimmedNonEmptyString.make("Verified manually"),
            textSha256: sha256(new TextEncoder().encode("Verified manually")),
            scopeStepIds: [STEP_A],
            createdAtMs: 1_700_000_000_000,
          },
        ],
      });

      // A waiver covers a real failing result of the run.
      const failing = yield* failingVerdict(crit1, [alice, carol]);
      const waiverCmdId = SteeringCommandId.make("cmd:waiver-e2e");

      // Cross-project owner cannot open a waiver card for projectA's request.
      const bobOpenErr = yield* Effect.flip(
        evidenceRpc.openWaiverDecision(
          { commandId: waiverCmdId, requestId: REQUEST_ID, criterionId: crit1, runId: RUN_ID },
          bobSession,
        ),
      );
      assert.strictEqual(bobOpenErr.reason, "not_permitted");

      // Alice opens the waiver decision card cleanly via EvidenceRpc.openWaiverDecision.
      const opened = yield* evidenceRpc.openWaiverDecision(
        {
          commandId: waiverCmdId,
          verdictId: failing.verdictId,
          requestId: REQUEST_ID,
          criterionId: crit1,
          runId: RUN_ID,
          headRevision: "head-1",
          build: "build-1",
        },
        aliceSession,
      );
      assert.strictEqual(
        opened.decisionId,
        waiverDecisionId({
          runId: RUN_ID,
          criterionId: crit1,
          commandId: waiverCmdId,
          verdictId: failing.verdictId,
        }),
      );
      assert.strictEqual(opened.card.projectId, projectA);

      // Single-call self-approval stays forbidden before approval.
      const unapproved = yield* Effect.flip(
        evidenceRpc.grantException(
          {
            commandId: waiverCmdId,
            verdictId: failing.verdictId,
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit1,
            rationale: "Not approved yet",
            alternativesConsidered: [],
          },
          aliceSession,
        ),
      );
      assert.strictEqual(unapproved.reason, "invalid_state");

      // Carol (a DIFFERENT authorized project approver!) approves the waiver via DecisionRpc.decide.
      const approved = yield* decisionRpc.decide(
        {
          commandId: SteeringCommandId.make("cmd:carol-approves-waiver"),
          decisionId: opened.decisionId,
          action: "approve",
          seenBinding: opened.card.binding,
          rationale: "Second-person approval complete",
          alternativesConsidered: ["Wait for CI"],
        },
        carolSession,
      );
      assert.strictEqual(approved.decision.action, "approve");
      assert.deepStrictEqual(
        yield* sql`SELECT decision_id, interpreted_run_id FROM factory_approval_wakeups`,
        [],
      );

      const wrongRun = yield* Effect.flip(
        evidenceRpc.grantException(
          {
            commandId: waiverCmdId,
            verdictId: failing.verdictId,
            requestId: REQUEST_ID,
            runId: FactoryRunId.make("other-run"),
            criterionId: crit1,
            rationale: "Wrong run",
            alternativesConsidered: [],
          },
          aliceSession,
        ),
      );
      assert.strictEqual(wrongRun.reason, "invalid_state");

      // Alice grants the exception; VerdictStore & evaluateRun accept it under real ProjectRolePort principals!
      const granted = yield* evidenceRpc.grantException(
        {
          commandId: waiverCmdId,
          verdictId: failing.verdictId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit1,
          rationale: "Approved by Carol",
          alternativesConsidered: ["Wait for CI"],
        },
        aliceSession,
      );
      assert.strictEqual(granted.verdict.verdict, "exception");
      assert.strictEqual(granted.waiver.grantedBy, alice);

      const report = yield* evidenceRpc.getRunReport(
        { requestId: REQUEST_ID, runId: RUN_ID },
        aliceSession,
      );
      assert.isTrue(report.acceptance.accepted);
      assert.strictEqual(report.accounting.excepted, 1);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "R2-S1-10: getRunReport fails closed when coordinator intentRevision lookup errors",
  () => {
    const failingCoordinator = Layer.mock(FactoryCoordinator.FactoryCoordinator)({
      currentIntentRevision: () =>
        Effect.fail(
          new FactoryCoordinator.FactoryCoordinatorError({
            operation: "currentIntentRevision",
            cause: "sqlite busy",
          }),
        ),
    });
    const layer = EvidenceRpc.layer.pipe(
      Layer.provideMerge(failingCoordinator),
      Layer.provideMerge(VerdictStore.layer),
      Layer.provideMerge(ArtifactStore.layer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-rev-fail-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const rpc = yield* EvidenceRpc.EvidenceRpc;
      const err = yield* Effect.flip(
        rpc.getRunReport(
          { requestId: REQUEST_ID, runId: RUN_ID },
          { subject: "user:owner", scopes: [AuthOrchestrationReadScope] },
        ),
      );
      assert.strictEqual(err.reason, "store");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("lists which proof backs the current verdicts and which proof has no stored bytes", () =>
  Effect.gen(function* () {
    const artifacts = yield* ArtifactStorePort;
    const verdicts = yield* VerdictPort;
    const rpc = yield* EvidenceRpc.EvidenceRpc;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const session = {
      subject: "user:owner",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const crit = CriterionId.make("crit:superseded");
    const text = "Checkout heading renders";
    yield* verdicts.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: REV_0,
      criteria: [
        {
          criterionId: crit,
          requestId: REQUEST_ID,
          intentRevision: REV_0,
          platform: "web",
          title: TrimmedNonEmptyString.make("Checkout heading"),
          expectationText: TrimmedNonEmptyString.make(text),
          textSha256: sha256(new TextEncoder().encode(text)),
          scopeStepIds: [STEP_A],
          createdAtMs: 1_700_000_000_000,
        },
      ],
    });
    const record = (body: string) => {
      const bytes = new TextEncoder().encode(body);
      return artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "console_log",
        mimeType: "application/json",
        binding: {
          buildId: TrimmedNonEmptyString.make("b1"),
          headRevision: TrimmedNonEmptyString.make("h1"),
          attemptId: ATTEMPT_1,
          criterionId: crit,
          toolCallId: TrimmedNonEmptyString.make("tool:1"),
          contentSha256: sha256(bytes),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes,
      });
    };
    const submit = (artifactId: ArtifactId) =>
      verdicts.submit({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId: crit,
        attemptId: ATTEMPT_1,
        intentRevision: REV_0,
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "Heading",
        observedSummary: "Heading",
        artifactIds: [artifactId],
      });
    const earlier = yield* record('{"errors":[],"run":1}');
    yield* submit(earlier.artifactId);
    const current = yield* record('{"errors":[],"run":2}');
    yield* submit(current.artifactId);
    yield* fs.remove(`${config.stateDir}/factory/evidence/${earlier.binding.contentSha256}`);

    const listed = yield* rpc.listArtifacts({ requestId: REQUEST_ID, runId: RUN_ID }, session);
    assert.deepStrictEqual(
      listed.artifacts.map((artifact) => artifact.artifactId).toSorted(),
      [earlier.artifactId, current.artifactId].toSorted(),
    );
    assert.deepStrictEqual(listed.currentArtifactIds, [current.artifactId]);
    assert.deepStrictEqual(listed.unavailableArtifactIds, [earlier.artifactId]);

    yield* fs.writeFileString(
      `${config.stateDir}/factory/evidence/${current.binding.contentSha256}`,
      "tampered",
    );
    const tampered = yield* rpc.listArtifacts({ requestId: REQUEST_ID, runId: RUN_ID }, session);
    assert.deepStrictEqual(
      [...(tampered.unavailableArtifactIds ?? [])].toSorted(),
      [earlier.artifactId, current.artifactId].toSorted(),
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a website a person judges reads accepted only after their tick for that build", () =>
  Effect.gen(function* () {
    const artifacts = yield* ArtifactStorePort;
    const verdicts = yield* VerdictPort;
    const rpc = yield* EvidenceRpc.EvidenceRpc;
    const sql = yield* SqlClient.SqlClient;
    const session = {
      subject: "user:owner",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const criterionId = CriterionId.make("crit:look");
    const text = `${lookSentence}The order button is green`;
    yield* verdicts.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: REV_0,
      criteria: [
        {
          criterionId,
          requestId: REQUEST_ID,
          intentRevision: REV_0,
          platform: "web",
          title: TrimmedNonEmptyString.make("Green button"),
          expectationText: TrimmedNonEmptyString.make(text),
          textSha256: sha256(new TextEncoder().encode(text)),
          scopeStepIds: [STEP_A],
          createdAtMs: 1_700_000_000_000,
        },
      ],
    });
    const picture = yield* artifacts.record({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      stepId: STEP_A,
      kind: "screenshot",
      mimeType: "image/png",
      binding: {
        buildId: TrimmedNonEmptyString.make("build:look"),
        headRevision: TrimmedNonEmptyString.make("head-look"),
        attemptId: ATTEMPT_1,
        criterionId,
        toolCallId: TrimmedNonEmptyString.make("tool:web"),
        contentSha256: sha256(MINIMAL_PNG_BYTES),
        intentRevision: REV_0,
        viewers: [OWNER],
      },
      bytes: MINIMAL_PNG_BYTES,
    });
    yield* verdicts.submit({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      criterionId,
      attemptId: ATTEMPT_1,
      intentRevision: REV_0,
      pluginName: "factory.verifier.web",
      pluginVersion: "1.0.0",
      verdict: "pass",
      executed: true,
      expectedSummary: "The page opens",
      observedSummary: "The page opens",
      artifactIds: [picture.artifactId],
    });
    const waits = "The page opens without errors. Nobody has checked the change yet.";
    const read = rpc
      .getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, session)
      .pipe(Effect.map((report) => report.acceptance));
    assert.include((yield* read).blockingReasons, waits, "no release to record a tick");
    yield* Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const { correlationId } = yield* ledger.createCorrelation({
        projectId: "project:look",
        requestId: REQUEST_ID,
        pmThreadId: REQUEST_ID,
        interpretedRunId: RUN_ID,
        intentRevision: REV_0,
      });
      const build = {
        candidateId: "cand:look",
        baselineFindings: [],
        correlationId,
        projectId: "project:look",
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        attemptId: ATTEMPT_1,
        workerId: "worker",
        leaseId: "lease",
        leaseFence: 1,
        headSha: "head-look",
        baseSha: "base",
        branchName: "candidate",
        workspacePath: "/fixture",
        buildId: "build:look",
        buildDigest: "digest-look",
        changedPaths: ["index.html"],
        status: "committed",
      } as const;
      yield* ledger.recordCandidateManifest(build);
      yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed',intent_revision=0`;
      const waiting = yield* read;
      assert.isFalse(waiting.accepted);
      assert.include(waiting.blockingReasons, waits);
      yield* sql`UPDATE factory_execution_correlations SET pm_thread_id=NULL`;
      assert.deepStrictEqual((yield* read).blockingReasons, [waits], "a ticket without a chat");
      yield* sql`UPDATE factory_execution_correlations SET pm_thread_id=${REQUEST_ID}`;
      yield* sql`INSERT INTO factory_project_judgments VALUES ('gate:look','cand:look','owner',1,'["crit:other"]')`;
      assert.isFalse((yield* read).accepted, "A tick for other sentences read accepted");
      yield* sql`UPDATE factory_project_judgments SET criteria='["crit:look"]'`;
      assert.isTrue((yield* read).accepted);
      // The next attempt has its own build. The report still holds the results of the first.
      yield* ledger.recordCandidateManifest({
        ...build,
        candidateId: "cand:next",
        attemptId: "attempt:next",
        headSha: "head-next",
        buildId: "build:next",
      });
      yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed',intent_revision=0`;
      for (const thread of [REQUEST_ID, null]) {
        yield* sql`UPDATE factory_execution_correlations SET pm_thread_id=${thread}`;
        const earlier = yield* read;
        assert.isFalse(earlier.accepted);
        assert.lengthOf(earlier.blockingReasons, 1);
        assert.notInclude(earlier.blockingReasons, waits, `an earlier page, thread ${thread}`);
      }
    }).pipe(Effect.provide(Ledger.layerWith({ checkBuilds: false })));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a mobile verdict from another head, or with no head, never reads accepted", () =>
  Effect.gen(function* () {
    const artifacts = yield* ArtifactStorePort;
    const verdicts = yield* VerdictPort;
    const rpc = yield* EvidenceRpc.EvidenceRpc;
    const session = {
      subject: "user:owner",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const criterionId = CriterionId.make("crit:ios:title");
    const text = "iOS screen displays 'New title'.";
    yield* verdicts.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: REV_0,
      criteria: [
        {
          criterionId,
          requestId: REQUEST_ID,
          intentRevision: REV_0,
          platform: "ios",
          title: TrimmedNonEmptyString.make("New title"),
          expectationText: TrimmedNonEmptyString.make(text),
          textSha256: sha256(new TextEncoder().encode(text)),
          scopeStepIds: [STEP_A],
          createdAtMs: 1_700_000_000_000,
        },
      ],
    });
    const atHeadA = yield* artifacts.record({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      stepId: STEP_A,
      kind: "screenshot",
      mimeType: "image/png",
      binding: {
        buildId: TrimmedNonEmptyString.make("build:head-a"),
        headRevision: TrimmedNonEmptyString.make("head-a"),
        attemptId: ATTEMPT_1,
        criterionId,
        toolCallId: TrimmedNonEmptyString.make("tool:ios"),
        contentSha256: sha256(MINIMAL_PNG_BYTES),
        intentRevision: REV_0,
        viewers: [OWNER],
      },
      bytes: MINIMAL_PNG_BYTES,
    });
    const pass = (attemptId: FactoryAttemptId, artifactIds: ReadonlyArray<ArtifactId>) =>
      verdicts.submit({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId,
        attemptId,
        intentRevision: REV_0,
        pluginName: "factory.verifier.ios",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "New title",
        observedSummary: "New title",
        artifactIds: [...artifactIds],
      });
    yield* pass(ATTEMPT_1, [atHeadA.artifactId]);
    const read = rpc.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, session);
    yield* Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* Ledger.ExecutionLedgerStore;
      // A ticket started from the board or intake has no PM thread.
      const { correlationId } = yield* ledger.createCorrelation({
        projectId: "project:mobile",
        requestId: REQUEST_ID,
        pmThreadId: null,
        interpretedRunId: RUN_ID,
        intentRevision: REV_0,
      });
      const candidate = {
        baselineFindings: [],
        correlationId,
        projectId: "project:mobile",
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        attemptId: ATTEMPT_1,
        workerId: "worker",
        leaseId: "lease",
        leaseFence: 1,
        headSha: "head-a",
        baseSha: "base",
        branchName: "candidate",
        workspacePath: "/fixture",
        buildId: "build:head-a",
        buildDigest: "digest-a",
        changedPaths: ["App.tsx"],
      };
      yield* ledger.recordCandidateManifest(candidate);
      assert.isTrue((yield* read).acceptance.accepted, "Head A's own proof");
      const attempt2 = FactoryAttemptId.make("att:2");
      yield* ledger.recordCandidateManifest({
        ...candidate,
        attemptId: attempt2,
        headSha: "head-b",
        buildId: "build:head-b",
        buildDigest: "digest-b",
      });
      const newHead = yield* read;
      assert.isFalse(newHead.acceptance.accepted, "Head A's proof read accepted for head B");
      assert.include(
        newHead.acceptance.blockingReasons.join(" "),
        "Only the latest verified build for the current request revision can be approved.",
      );
      yield* pass(attempt2, []);
      assert.isFalse(
        (yield* read).acceptance.accepted,
        "A verdict with no head read accepted for head B",
      );
    }).pipe(Effect.provide(Ledger.layerWith({ checkBuilds: false })));
  }).pipe(Effect.provide(testLayer)),
);
