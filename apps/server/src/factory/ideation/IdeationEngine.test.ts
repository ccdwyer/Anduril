import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { IdeationEngine, layer as IdeationEngineLayer } from "./IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";

const testLayer = Layer.provideMerge(
  IdeationEngineLayer,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const ARTIFACT_SHA = "c".repeat(64);

describe("IdeationEngine", () => {
  it.effect(
    "enforces Short Path eligibility (0 open questions, owning PM only, exact version) and escalates on needs_plan",
    () =>
      Effect.gen(function* () {
        const engine = yield* IdeationEngine;
        yield* runFactoryIdeationMigrations();

        const sess = yield* engine.startSession({
          sessionId: "sess:sp",
          projectId: "proj:1",
          requestId: "req:sp",
          ownerActorId: "pm-alice",
          nowMs: 1000,
        });
        assert.strictEqual(sess.stage, "discuss");

        // Round 1 has an open question -> short_path offer MUST be ignored even if model sets offer: true!
        const r1 = yield* engine.recordRoundOutput({
          sessionId: "sess:sp",
          stage: "discuss",
          content: { understanding: "Add archive button" },
          questions: [
            {
              questionId: "i1",
              text: "Should archive ask for confirmation?",
              audience: "product",
              recommended: "Yes",
            },
          ],
          shortPathOffer: { offer: true, reason: "Small single-component change" },
          nowMs: 1100,
        });
        assert.isFalse(r1.shortPathOffered);
        assert.isNull(r1.session.shortPathOfferedVersion);

        // PM answers the open question
        yield* engine.submitHumanAnswers({
          sessionId: "sess:sp",
          answers: [{ questionId: "i1", answerText: "Yes, show confirm dialog" }],
          actorId: "pm-alice",
          actorRole: "owner",
          nowMs: 1200,
        });

        // Round 2 has 0 open questions -> short_path IS offered for version 2
        const r2 = yield* engine.recordRoundOutput({
          sessionId: "sess:sp",
          stage: "discuss",
          content: { understanding: "Add archive button with confirmation dialog" },
          shortPathOffer: { offer: true, reason: "Single component, zero ambiguity" },
          nowMs: 1300,
        });
        assert.isTrue(r2.shortPathOffered);
        assert.strictEqual(r2.session.shortPathOfferedVersion, 2);

        // Non-owner CANNOT select Short Path
        const nonOwnerExit = yield* Effect.exit(
          engine.selectShortPath({
            sessionId: "sess:sp",
            offeredVersion: 2,
            actorId: "eng-bob",
            nowMs: 1400,
          }),
        );
        assert.isTrue(Exit.isFailure(nonOwnerExit));

        // Stale version CANNOT select Short Path
        const staleExit = yield* Effect.exit(
          engine.selectShortPath({
            sessionId: "sess:sp",
            offeredVersion: 1,
            actorId: "pm-alice",
            nowMs: 1450,
          }),
        );
        assert.isTrue(Exit.isFailure(staleExit));

        // Owning PM selects exact offered version 2 -> jumps directly to draft!
        const afterShort = yield* engine.selectShortPath({
          sessionId: "sess:sp",
          offeredVersion: 2,
          actorId: "pm-alice",
          nowMs: 1500,
        });
        assert.strictEqual(afterShort.stage, "draft");
        assert.isTrue(afterShort.shortPathSelected);

        // On short path, returning 2 drafts is rejected
        const twoDraftsExit = yield* Effect.exit(
          engine.recordRoundOutput({
            sessionId: "sess:sp",
            stage: "draft",
            content: { drafts: [{ id: "d1" }, { id: "d2" }] },
            nowMs: 1600,
          }),
        );
        assert.isTrue(Exit.isFailure(twoDraftsExit));

        // Escalate cleanly to plan via needsPlan
        const escalated = yield* engine.recordRoundOutput({
          sessionId: "sess:sp",
          stage: "draft",
          needsPlan: {
            needed: true,
            reason: "Requires both backend schema migration and UI update",
          },
          nowMs: 1700,
        });
        assert.isTrue(escalated.escalatedToPlan);
        assert.strictEqual(escalated.session.stage, "plan");
        assert.isFalse(escalated.session.shortPathSelected);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "runs full ideation flow, rejects no-op SHA-256 revisions, and enforces material revision invalidation on screenshot annotations",
    () =>
      Effect.gen(function* () {
        const engine = yield* IdeationEngine;
        yield* runFactoryIdeationMigrations();

        yield* engine.startSession({
          sessionId: "sess:full",
          projectId: "proj:1",
          requestId: "req:full",
          ownerActorId: "pm-alice",
          nowMs: 1000,
        });

        // Discuss -> accept -> Plan -> accept -> Draft -> approve -> Spec review -> freeze criteria
        yield* engine.recordRoundOutput({
          sessionId: "sess:full",
          stage: "discuss",
          content: { understanding: "Filterable inbox" },
          nowMs: 1100,
        });
        yield* engine.acceptVersion({
          sessionId: "sess:full",
          stage: "discuss",
          versionNumber: 1,
          actorId: "pm-alice",
          nextStage: "plan",
          nowMs: 1200,
        });
        yield* engine.recordRoundOutput({
          sessionId: "sess:full",
          stage: "plan",
          content: { plan: ["Add filter chips", "Persist active filter"] },
          nowMs: 1300,
        });
        yield* engine.acceptVersion({
          sessionId: "sess:full",
          stage: "plan",
          versionNumber: 1,
          actorId: "pm-alice",
          nowMs: 1400,
        });

        const draftContent = {
          drafts: [
            { id: "d1", title: "Filter chips UI" },
            { id: "d2", title: "URL query sync" },
          ],
        };
        yield* engine.recordRoundOutput({
          sessionId: "sess:full",
          stage: "draft",
          content: draftContent,
          questions: [
            {
              questionId: "i1",
              text: "Include unread filter?",
              audience: "product",
              recommended: "Yes",
            },
          ],
          nowMs: 1500,
        });

        // Approve drafts carrying open recommended product question!
        const afterApprove = yield* engine.approveDrafts({
          sessionId: "sess:full",
          versionNumber: 1,
          selectedDraftIds: ["d1"],
          actorId: "pm-alice",
          carryRecommended: true,
          nowMs: 1600,
        });
        assert.strictEqual(afterApprove.stage, "spec_review");
        assert.deepStrictEqual(afterApprove.approvedDraftIds, ["d1"]);
        assert.strictEqual(afterApprove.questions[0]!.answeredByMode, "carry");

        // Spec review ready + freeze scenario criteria
        yield* engine.recordSpecReview({
          sessionId: "sess:full",
          ready: true,
          nowMs: 1700,
        });
        const frozen = yield* engine.freezeScenarioCriteria({
          sessionId: "sess:full",
          criteria: [
            {
              criterionId: "crit:1",
              title: "Filter chip hides non-matching items",
              setup: "Seed 3 items (2 unread, 1 read)",
              steps: ["Open inbox", "Click Unread chip"],
              expectedObservations: ["Only 2 unread items remain visible"],
            },
          ],
          actorId: "pm-alice",
          nowMs: 1800,
        });
        assert.strictEqual(frozen.stage, "ready_for_build");
        assert.isNotNull(frozen.frozenCriteriaSha256);
        assert.strictEqual(frozen.intentRevision, 0);

        // No-op revision with exact same content SHA-256 MUST fail!
        const noopExit = yield* Effect.exit(
          engine.reviseSpec({
            sessionId: "sess:full",
            content: draftContent,
            revisionReason: "No real change",
            actorId: "pm-alice",
            nowMs: 1900,
          }),
        );
        assert.isTrue(Exit.isFailure(noopExit));

        // Submit screenshot annotation bound to intentRevision 0 -> advances intentRevision to 1!
        const ann1 = yield* engine.submitScreenshotAnnotations({
          projectId: "proj:1",
          requestId: "req:full",
          artifactId: "art:shot-1",
          artifactSha256: ARTIFACT_SHA,
          headSha: "deadbeef0001",
          buildId: "build-1",
          criterionId: "crit:1",
          intentRevision: 0,
          authorId: "pm-alice",
          submissionId: "sub:1",
          marks: [
            { n: 1, kind: "pin", x: 0.25, y: 0.5, comment: "Move chip 8px left" },
            { n: 2, kind: "box", x: 0.1, y: 0.1, w: 0.4, h: 0.2, comment: "Contrast too low" },
          ],
          note: "Two polish fixes",
          nowMs: 2000,
        });
        assert.isFalse(ann1.historical);
        assert.strictEqual(ann1.marks.length, 2);

        // Idempotent duplicate submission returns same record
        const ann1Dup = yield* engine.submitScreenshotAnnotations({
          projectId: "proj:1",
          requestId: "req:full",
          artifactId: "art:shot-1",
          artifactSha256: ARTIFACT_SHA,
          headSha: "deadbeef0001",
          buildId: "build-1",
          criterionId: "crit:1",
          intentRevision: 0,
          authorId: "pm-alice",
          submissionId: "sub:1",
          marks: [{ n: 1, kind: "pin", x: 0.25, y: 0.5, comment: "Move chip 8px left" }],
          nowMs: 2001,
        });
        assert.strictEqual(ann1Dup.annotationId, ann1.annotationId);

        // Session intentRevision advanced to 1, frozen criteria cleared!
        const afterAnn = yield* engine.getSession("sess:full");
        assert.strictEqual(afterAnn.intentRevision, 1);
        assert.strictEqual(afterAnn.stage, "revise");
        assert.isNull(afterAnn.frozenCriteriaSha256);

        // Stale annotation with old intentRevision 0 MUST be rejected!
        const staleAnnExit = yield* Effect.exit(
          engine.submitScreenshotAnnotations({
            projectId: "proj:1",
            requestId: "req:full",
            artifactId: "art:shot-1",
            artifactSha256: ARTIFACT_SHA,
            headSha: "deadbeef0001",
            buildId: "build-1",
            criterionId: "crit:1",
            intentRevision: 0,
            authorId: "pm-alice",
            submissionId: "sub:stale",
            marks: [{ n: 1, kind: "pin", x: 0.5, y: 0.5, comment: "Stale mark" }],
            nowMs: 2050,
          }),
        );
        assert.isTrue(Exit.isFailure(staleAnnExit));

        // Record dispositions for ann1
        const withDisp = yield* engine.recordAnnotationDispositions({
          annotationId: ann1.annotationId,
          dispositions: [
            { markNumber: 1, result: "changed", reason: "Chip shifted 8px left." },
            { markNumber: 2, result: "unchanged", reason: "Text color remained #999." },
          ],
        });
        assert.strictEqual(withDisp.dispositions.length, 2);

        // Real spec revision marks ann1 historical and advances intentRevision to 2!
        const revised = yield* engine.reviseSpec({
          sessionId: "sess:full",
          content: { drafts: [{ id: "d1", title: "Filter chips UI (high contrast)" }] },
          revisionReason: "Address annotation marks 1 & 2",
          actorId: "pm-alice",
          nowMs: 2100,
        });
        assert.strictEqual(revised.intentRevision, 2);
        const listed = yield* engine.listScreenshotAnnotations({
          projectId: "proj:1",
          requestId: "req:full",
        });
        assert.strictEqual(listed.length, 1);
        assert.isTrue(listed[0]!.historical);
      }).pipe(Effect.provide(testLayer)),
  );
});
