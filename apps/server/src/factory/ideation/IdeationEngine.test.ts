import { assert, describe, it } from "@effect/vitest";
import {
  projectCriterionQuestion,
  encodeVisibleAnswer,
  featureCheckPlan,
  decodeVisibleAnswer,
  parseWebExpectation,
  matchesWebSteps,
  parsePersonLook,
  visibleCriterion,
} from "@t3tools/contracts/factoryIdeation";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import {
  parseButtonAction,
  parseVisibleAssertion,
} from "../plugins/verifiers/VerifierAssertions.ts";
import { executesStep } from "../plugins/verifiers/VerifierRunnerFactory.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { IdeationEngine, layer as IdeationEngineLayer } from "./IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";

const testLayer = Layer.provideMerge(
  IdeationEngineLayer.pipe(
    Layer.provide(VerdictStore.layer.pipe(Layer.provide(SteeringIdentity.layer))),
  ),
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const ARTIFACT_SHA = "c".repeat(64);

describe("IdeationEngine", () => {
  it("never truncates a combined sequence or invents an expected label", () => {
    const press = { text: "Saved", action: { button: "Save", reload: false } };
    const display = { text: "Receipt" };
    assert.deepStrictEqual(featureCheckPlan([display, press]), { required: false, suggestion: "" });
    const remove = {
      text: "Milk",
      sequence: {
        steps: Array.from({ length: 4 }, () => ({ kind: "button" as const, name: "Next" })),
        gone: true,
        reload: true,
      },
    };
    const plan = featureCheckPlan([press, remove, display]);
    assert.isTrue(plan.required);
    assert.deepStrictEqual(decodeVisibleAnswer(plan.suggestion), {
      text: "Milk",
      sequence: {
        ...remove.sequence,
        steps: [{ kind: "button", name: "Save" }, ...remove.sequence.steps],
      },
    });
    assert.deepStrictEqual(featureCheckPlan([press, remove, press]), {
      required: true,
      suggestion: "",
    });
  });
  it.effect("accepts and freezes a guided change in one step only as shown, and once", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      yield* runFactoryIdeationMigrations();
      yield* runFactoryEvidenceMigrations();
      const actorId = "alice";
      const answered = (requestId: string) =>
        Effect.gen(function* () {
          const { sessionId } = yield* engine.startSession({
            projectId: "proj:1",
            requestId,
            ownerActorId: actorId,
            brief: "Show store hours",
          });
          return yield* engine.submitHumanAnswers({
            sessionId,
            actorId,
            actorRole: "owner",
            answers: [{ questionId: "visible-web-0", answerText: "Open 9 to 5" }],
          });
        });
      const shown = {
        platform: "web" as const,
        title: "Show store hours",
        expectedObservations: ['Displays "Open 9 to 5"'],
      };
      const session = yield* answered("req:freeze-once");
      const accept = {
        sessionId: session.sessionId,
        actorId,
        stage: "discuss" as const,
        versionNumber: session.currentVersion,
      };
      for (const other of [
        { ...shown, expectedObservations: ['Displays "Open 9 to 6"'] },
        { ...shown, title: "Show opening hours" },
        { ...shown, platform: "ios" as const },
      ]) {
        const refused = yield* Effect.flip(
          engine.acceptVersion({ ...accept, shownCriterion: other }),
        );
        assert.strictEqual(refused.reason, "stale_version");
      }
      const sql = yield* SqlClient.SqlClient;
      const multi = yield* answered("req:atomic-feature");
      const plan = {
        ...accept,
        sessionId: multi.sessionId,
        versionNumber: multi.currentVersion,
        wholeFeatureCheck: "Weekdays from 9 to 5",
        tickets: [
          { id: "A", title: "Hours", text: "Open 9 to 5", dependsOn: [] },
          { id: "B", title: "Days", text: "Weekdays", dependsOn: ["A"] },
        ],
      };
      const { wholeFeatureCheck: _whole, ...withoutWhole } = plan;
      const steps = withoutWhole.tickets.map((t) => ({
        ...t,
        text: encodeVisibleAnswer({ text: t.text, action: { button: t.title, reload: false } }),
      }));
      for (const invalid of [
        { ...withoutWhole, tickets: steps },
        { ...plan, wholeFeatureCheck: "Weekdays" },
      ]) {
        assert.match((yield* Effect.flip(engine.acceptVersion(invalid))).message, /work together/);
      }
      for (const [i, tickets] of [plan.tickets, [steps[0]!, plan.tickets[1]!]].entries()) {
        const optional = yield* answered("req:optional-" + i);
        const draft = yield* engine.acceptVersion({
          ...withoutWhole,
          sessionId: optional.sessionId,
          tickets,
        });
        const frozen = yield* engine.approveDrafts({
          sessionId: optional.sessionId,
          actorId,
          versionNumber: draft.currentVersion,
          selectedDraftIds: ["A", "B"],
        });
        assert.deepStrictEqual(
          frozen.frozenCriteria?.map((c) => c.stepId),
          ["A", "B"],
        );
      }
      const partial = yield* answered("req:partial");
      const three = yield* engine.acceptVersion({
        ...plan,
        sessionId: partial.sessionId,
        tickets: [...plan.tickets, { id: "C", title: "Location", text: "Store", dependsOn: [] }],
      });
      const selection = {
        sessionId: partial.sessionId,
        actorId,
        versionNumber: three.currentVersion,
        selectedDraftIds: ["A", "B"],
      };
      const refused = yield* Effect.flip(engine.approveDrafts(selection));
      assert.match(refused.message, /Request changes.*remaining tickets/);
      assert.deepStrictEqual(yield* engine.getSession(partial.sessionId), three);
      const one = yield* engine.approveDrafts({ ...selection, selectedDraftIds: ["A"] });
      assert.deepStrictEqual(
        one.frozenCriteria?.map((c) => c.stepId),
        ["build"],
      );
      const reserved = {
        ...plan,
        tickets: [plan.tickets[0]!, { ...plan.tickets[1]!, id: "whole-feature" }],
      };
      assert.match((yield* Effect.flip(engine.acceptVersion(reserved))).message, /Days.*own check/);
      const manual = yield* answered("req:manual");
      yield* sql`UPDATE factory_ideation_questions SET text=${projectCriterionQuestion} WHERE session_id=${manual.sessionId}`;
      const unsupported = yield* Effect.flip(
        engine.acceptVersion({ ...plan, sessionId: manual.sessionId }),
      );
      assert.match(unsupported.message, /Build this as one request/);
      const missing = yield* Effect.flip(
        engine.acceptVersion({
          ...plan,
          tickets: [plan.tickets[0]!, { ...plan.tickets[1]!, text: "" }],
        }),
      );
      assert.match(missing.message, /Days.*see or run.*join/i);
      yield* sql`CREATE TRIGGER refuse_feature BEFORE INSERT ON factory_ideation_versions WHEN NEW.stage='draft' BEGIN SELECT RAISE(ABORT,'unavailable'); END`;
      assert.isTrue(yield* Effect.isFailure(engine.acceptVersion(plan)));
      yield* sql`DROP TRIGGER refuse_feature`;
      assert.deepStrictEqual(yield* engine.getSession(multi.sessionId), multi);
      const draftedPlan = yield* engine.acceptVersion(plan);
      assert.deepStrictEqual(yield* engine.acceptVersion(plan), draftedPlan);
      const direct = yield* answered("req:direct");
      yield* engine.acceptVersion({ ...plan, sessionId: direct.sessionId });
      yield* sql`UPDATE factory_ideation_sessions SET stage='spec_review', approved_draft_ids_json='["A","B"]' WHERE session_id=${direct.sessionId}`;
      const shared = yield* Effect.flip(
        engine.freezeScenarioCriteria({
          sessionId: direct.sessionId,
          actorId,
          criteria: ["A", "build"].map((stepId) => ({
            stepId,
            criterionId: stepId,
            platform: "web" as const,
            title: "Hours",
            setup: "",
            ...visibleCriterion({ text: "Open 9 to 5" }),
          })),
        }),
      );
      assert.match(shared.message, /Days.*join/i);
      const missingCombined = yield* Effect.flip(
        engine.freezeScenarioCriteria({
          sessionId: direct.sessionId,
          actorId,
          criteria: plan.tickets.map((t) => ({
            stepId: t.id,
            criterionId: t.id,
            platform: "web" as const,
            title: t.title,
            setup: "",
            ...visibleCriterion({ text: t.text }),
          })),
        }),
      );
      assert.match(missingCombined.message, /work together/);
      const approve = {
        sessionId: multi.sessionId,
        actorId,
        versionNumber: draftedPlan.currentVersion,
        selectedDraftIds: ["B"],
      };
      assert.isTrue(yield* Effect.isFailure(engine.approveDrafts(approve)));
      const single = yield* engine.approveDrafts({ ...approve, selectedDraftIds: ["A"] });
      assert.strictEqual(single.frozenCriteria?.[0]?.stepId, "build");
      yield* sql`CREATE TRIGGER refuse_freeze BEFORE INSERT ON factory_evidence_criteria BEGIN SELECT RAISE(ABORT, 'unavailable'); END`;
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(engine.acceptVersion({ ...accept, shownCriterion: shown })),
        ),
      );
      yield* sql`DROP TRIGGER refuse_freeze`;
      const untouched = yield* engine.getSession(session.sessionId);
      assert.strictEqual(untouched.stage, "discuss");
      assert.strictEqual(untouched.currentVersion, session.currentVersion);
      assert.deepStrictEqual(
        untouched.versions.map((v) => v.stage),
        ["discuss"],
      );
      assert.isNull(untouched.frozenCriteriaSha256);
      const frozen = yield* engine.acceptVersion({ ...accept, shownCriterion: shown });
      assert.strictEqual(frozen.stage, "ready_for_build");
      assert.deepStrictEqual(
        frozen.frozenCriteria?.map(({ platform, title, expectedObservations }) => ({
          platform,
          title,
          expectedObservations,
        })),
        [shown],
      );
      // A retry after a lost response returns the same frozen request without a second version.
      assert.deepStrictEqual(
        yield* engine.acceptVersion({ ...accept, shownCriterion: shown }),
        frozen,
      );
      // Existing clients keep the two calls: accept drafts, approve freezes.
      const legacy = yield* answered("req:freeze-legacy");
      const drafted = yield* engine.acceptVersion({
        sessionId: legacy.sessionId,
        actorId,
        stage: "discuss",
        versionNumber: legacy.currentVersion,
      });
      assert.strictEqual(drafted.stage, "draft");
      const approved = yield* engine.approveDrafts({
        sessionId: legacy.sessionId,
        actorId,
        versionNumber: drafted.currentVersion,
        selectedDraftIds: ["change"],
      });
      assert.strictEqual(approved.stage, "ready_for_build");
      // Any other route keeps its own steps.
      const plain = yield* engine.startSession({
        projectId: "proj:1",
        requestId: "req:freeze-plain",
        ownerActorId: actorId,
      });
      const { session: discussed } = yield* engine.recordRoundOutput({
        sessionId: plain.sessionId,
        stage: "discuss",
        content: { summary: "Show store hours" },
      });
      const notGuided = yield* Effect.flip(
        engine.acceptVersion({
          sessionId: plain.sessionId,
          actorId,
          stage: "discuss",
          versionNumber: discussed.currentVersion,
          shownCriterion: shown,
        }),
      );
      assert.strictEqual(notGuided.reason, "invalid_input");
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect(
    "replays an identical retried answer for every shape, and refuses a different one",
    () =>
      Effect.gen(function* () {
        const engine = yield* IdeationEngine;
        yield* runFactoryIdeationMigrations();
        yield* runFactoryEvidenceMigrations();
        const actorId = "alice";
        const shapes = [
          {
            text: "Milk",
            sequence: {
              steps: [
                { kind: "tick" as const, name: "Milk" },
                { kind: "button" as const, name: "Clear finished" },
              ],
              gone: true,
              reload: false,
            },
          },
          { text: "Saved" },
          { text: "Saved", action: { button: "Save", reload: false } },
          { text: "Saved", action: { button: "Save", reload: true } },
        ];
        for (const [index, check] of shapes.entries()) {
          const { sessionId } = yield* engine.startSession({
            projectId: "proj:1",
            requestId: `req:replay-${index}`,
            ownerActorId: actorId,
            brief: 'After clicking "Save" show "Saved"',
            platform: "web",
          });
          const submit = (answerText: string) =>
            engine.submitHumanAnswers({
              sessionId,
              actorId,
              actorRole: "owner",
              answers: [{ questionId: "visible-web-0", answerText }],
            });
          const first = yield* submit(encodeVisibleAnswer(check));
          // A client retry after a lost reply sends the same answer again.
          const replayed = yield* submit(encodeVisibleAnswer(check));
          assert.strictEqual(replayed.currentVersion, first.currentVersion);
          const refused = yield* Effect.flip(
            submit(encodeVisibleAnswer({ ...check, text: "Saved!" })),
          );
          assert.strictEqual(refused.reason, "stale_version");
        }
      }).pipe(Effect.provide(testLayer)),
  );

  it("round-trips web steps without interpreting names as instructions", () => {
    for (const saved of ["Hello", "Saved\nSave\n", "Saved\nSave\nreload"]) {
      assert.strictEqual(encodeVisibleAnswer(decodeVisibleAnswer(saved)!), saved);
    }
    const check = {
      text: "Milk",
      sequence: {
        steps: [
          { kind: "type", name: "Item. Then Milk is gone", value: "Milk." },
          { kind: "button", name: "Clear finished" },
        ],
        gone: true,
        reload: true,
      },
    } as const;
    const frozen = visibleCriterion(check);
    const sentence = frozen.expectedObservations[0]!;
    assert.strictEqual(encodeVisibleAnswer(check), "Web steps\n\n\n" + sentence);
    assert.deepStrictEqual(decodeVisibleAnswer(encodeVisibleAnswer(check)), check);
    assert.deepStrictEqual(decodeVisibleAnswer("Web steps\n\n\n" + JSON.stringify(check)), check);
    assert.deepStrictEqual(parseWebExpectation(sentence), check);
    assert.isNull(parseVisibleAssertion(sentence));
    assert.isNull(parseButtonAction(sentence));
    assert.isTrue(matchesWebSteps("web", frozen.steps, sentence));
    assert.isFalse(matchesWebSteps("web", frozen.steps.toReversed(), sentence));
    assert.isFalse(matchesWebSteps("web", frozen.steps.slice(1), sentence));
    assert.isFalse(matchesWebSteps("ios", frozen.steps, sentence));
    for (const name of ['Item". Press button "Delete', 'A"B', "a".repeat(65)]) {
      assert.isNull(
        decodeVisibleAnswer(
          encodeVisibleAnswer({
            ...check,
            sequence: { ...check.sequence, steps: [{ kind: "button", name }] },
          }),
        ),
      );
    }
  });

  it.effect(
    "freezes one website sentence for a person to look at, and nothing it cannot keep",
    () =>
      Effect.gen(function* () {
        const engine = yield* IdeationEngine;
        yield* runFactoryIdeationMigrations();
        yield* runFactoryEvidenceMigrations();
        const actorId = "alice";
        const look = { text: 'The "Order" button is green', look: true } as const;
        const answered = (requestId: string, platform: "web" | "ios") =>
          Effect.gen(function* () {
            const { sessionId } = yield* engine.startSession({
              projectId: "proj:1",
              requestId,
              ownerActorId: actorId,
              brief: "Make the order button green",
              platform,
            });
            return yield* engine.submitHumanAnswers({
              sessionId,
              actorId,
              actorRole: "owner",
              answers: [
                { questionId: `visible-${platform}-0`, answerText: encodeVisibleAnswer(look) },
              ],
            });
          });
        const accept = (session: { sessionId: string; currentVersion: number }) => ({
          sessionId: session.sessionId,
          actorId,
          stage: "discuss" as const,
          versionNumber: session.currentVersion,
        });
        const session = yield* answered("req:look", "web");
        const frozen = yield* engine.acceptVersion({
          ...accept(session),
          shownCriterion: {
            platform: "web",
            title: "Make the order button green",
            ...visibleCriterion(look),
          },
        });
        const [criterion] = frozen.frozenCriteria ?? [];
        const expectationText = criterion!.expectedObservations.join("; ");
        assert.strictEqual(parsePersonLook(expectationText), look.text);
        const step = criterion!.steps![0]!;
        const runs = (platform: string, text: string) =>
          executesStep(
            { platform, expectationText: text } as Parameters<typeof executesStep>[0],
            step,
          );
        assert.isTrue(runs("web", expectationText));
        assert.isFalse(runs("web", 'Displays "Order"'));

        const phone = yield* Effect.flip(answered("req:look-ios", "ios"));
        assert.strictEqual(phone.reason, "invalid_input");
        assert.include(phone.message, "Only a website build can be left for a person to look at.");

        const feature = yield* answered("req:look-tickets", "web");
        const tickets = yield* Effect.flip(
          engine.acceptVersion({
            ...accept(feature),
            tickets: [
              { id: "1", title: "Button", text: encodeVisibleAnswer(look), dependsOn: [] },
              { id: "2", title: "Heading", text: "Shop", dependsOn: [] },
            ],
          }),
        );
        assert.strictEqual(tickets.reason, "invalid_input");
        assert.include(tickets.message, "Build this as one request");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("freezes a web button action exactly as shown, in the verifier's own grammar", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      yield* runFactoryIdeationMigrations();
      yield* runFactoryEvidenceMigrations();
      const actorId = "alice";
      const brief = 'After tapping "Save" the page shows "Saved"';
      const answered = (requestId: string, answerText: string, platform = "web" as const) =>
        Effect.gen(function* () {
          const { sessionId } = yield* engine.startSession({
            projectId: "proj:1",
            requestId,
            ownerActorId: actorId,
            brief,
            platform,
          });
          return yield* engine.submitHumanAnswers({
            sessionId,
            actorId,
            actorRole: "owner",
            answers: [{ questionId: `visible-${platform}-0`, answerText }],
          });
        });
      // Feed exactly what the freeze wrote through the web verifier's parser and step check.
      const verifierAccepts = (criterion: {
        platform?: string;
        steps: ReadonlyArray<string>;
        expectedObservations: ReadonlyArray<string>;
      }) => {
        const expectationText = criterion.expectedObservations.join("; ").trim();
        return {
          action: parseButtonAction(expectationText),
          step:
            criterion.steps.length === 1 &&
            executesStep(
              { platform: criterion.platform, expectationText } as Parameters<
                typeof executesStep
              >[0],
              criterion.steps[0]!.trim(),
            ),
        };
      };
      for (const reload of [false, true]) {
        const check = { text: "Saved", action: { button: "Save", reload } };
        const session = yield* answered(`req:action-${reload}`, encodeVisibleAnswer(check));
        const shown = { platform: "web" as const, title: brief, ...visibleCriterion(check) };
        const accept = {
          sessionId: session.sessionId,
          actorId,
          stage: "discuss" as const,
          versionNumber: session.currentVersion,
        };
        for (const other of [
          { platform: "web" as const, title: brief, ...visibleCriterion({ text: "Saved" }) },
          { ...shown, steps: ['Click "Submit".'] },
          {
            ...shown,
            ...visibleCriterion({ text: "Saved", action: { button: "Save", reload: !reload } }),
          },
        ]) {
          const refused = yield* Effect.flip(
            engine.acceptVersion({ ...accept, shownCriterion: other }),
          );
          assert.strictEqual(refused.reason, "stale_version");
        }
        const frozen = yield* engine.acceptVersion({ ...accept, shownCriterion: shown });
        const [criterion] = frozen.frozenCriteria ?? [];
        assert.deepInclude(criterion, {
          platform: "web",
          title: brief,
          ...visibleCriterion(check),
        });
        assert.deepStrictEqual(verifierAccepts(criterion!), {
          action: { button: "Save", present: "Saved", reload },
          step: true,
        });
        // The two-call route freezes the same criterion.
        const legacy = yield* answered(`req:action-legacy-${reload}`, encodeVisibleAnswer(check));
        const drafted = yield* engine.acceptVersion({
          sessionId: legacy.sessionId,
          actorId,
          stage: "discuss",
          versionNumber: legacy.currentVersion,
        });
        const approved = yield* engine.approveDrafts({
          sessionId: legacy.sessionId,
          actorId,
          versionNumber: drafted.currentVersion,
          selectedDraftIds: ["change"],
        });
        assert.deepInclude(approved.frozenCriteria?.[0], visibleCriterion(check));
      }
      // Near misses the verifier must refuse, so the two cannot drift apart silently.
      for (const near of [
        { platform: "web", ...visibleCriterion({ text: "Saved" }) },
        {
          platform: "web",
          steps: ["Click Save."],
          expectedObservations: ['After clicking "Save", the page shows "Saved".'],
        },
        {
          platform: "web",
          steps: ['Click "Save".'],
          expectedObservations: ['After clicking "Submit", the page shows "Saved".'],
        },
        {
          platform: "ios",
          ...visibleCriterion({ text: "Saved", action: { button: "Save", reload: false } }),
        },
      ]) {
        const accepted = verifierAccepts(near);
        assert.isFalse(!!accepted.action && accepted.step, JSON.stringify(near));
      }
      // A plain display answer still freezes the start-screen text check.
      const plain = yield* answered("req:action-plain", "Saved");
      const shownPlain = {
        platform: "web" as const,
        title: brief,
        ...visibleCriterion({ text: "Saved" }),
      };
      const display = yield* engine.acceptVersion({
        sessionId: plain.sessionId,
        actorId,
        stage: "discuss",
        versionNumber: plain.currentVersion,
        shownCriterion: { ...shownPlain, steps: undefined },
      });
      assert.deepInclude(display.frozenCriteria?.[0], visibleCriterion({ text: "Saved" }));
      // An action on a phone is never quietly downgraded to a text check.
      const { sessionId } = yield* engine.startSession({
        projectId: "proj:1",
        requestId: "req:action-ios",
        ownerActorId: actorId,
        brief,
        platform: "ios",
      });
      const mobile = yield* Effect.flip(
        engine.submitHumanAnswers({
          sessionId,
          actorId,
          actorRole: "owner",
          answers: [
            {
              questionId: "visible-ios-0",
              answerText: encodeVisibleAnswer({
                text: "Saved",
                action: { button: "Save", reload: false },
              }),
            },
          ],
        }),
      );
      assert.strictEqual(mobile.reason, "invalid_input");
      assert.include(mobile.message, "Factory can check a button action only on web.");
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("recommends the exact text a brief already quotes, and nothing otherwise", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      yield* runFactoryIdeationMigrations();
      const cases = [
        ["Show \u201cOpen 9 to 5\u201d above the sign-in button.", "Open 9 to 5"],
        ['Rename the button to "Pay now"', "Pay now"],
        ["Ersetze den Titel durch \u201eJetzt kaufen\u201c", "Jetzt kaufen"],
        ["Show store hours above the sign-in button.", null],
        ['Swap "Buy" for "Pay"', null],
        ['Show "  " on the banner', null],
        ['Show "C:\\temp" on the banner', null],
      ] as const;
      for (const [index, [brief, recommended]] of cases.entries()) {
        const { questions } = yield* engine.startSession({
          projectId: "proj:1",
          requestId: `req:quoted-${index}`,
          ownerActorId: "alice",
          brief,
        });
        assert.deepStrictEqual(
          questions.map((question) => question.recommended),
          [recommended],
          brief,
        );
      }
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("refuses to draft the original answer after a different discussion is offered", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      yield* runFactoryIdeationMigrations();
      const actorId = "alice";
      const { sessionId } = yield* engine.startSession({
        projectId: "proj:1",
        requestId: "req:changed-discussion",
        ownerActorId: actorId,
        brief: "Rename checkout",
      });
      yield* engine.submitHumanAnswers({
        sessionId,
        actorId,
        actorRole: "owner",
        answers: [{ questionId: "visible-web-0", answerText: "Pay now" }],
      });
      const { session } = yield* engine.recordRoundOutput({
        sessionId,
        stage: "discuss",
        content: { summary: "Rename the button to Confirm payment." },
        shortPathOffer: { offer: true, reason: "One button" },
      });
      assert.strictEqual(session.shortPathOfferedVersion, session.currentVersion);
      for (const action of [
        engine.acceptVersion({
          sessionId,
          actorId,
          stage: "discuss",
          versionNumber: session.currentVersion,
        }),
        engine.selectShortPath({ sessionId, actorId, offeredVersion: session.currentVersion }),
      ]) {
        const result = yield* Effect.result(action);
        assert.strictEqual(
          result._tag,
          "Failure",
          "Accepted a different discussion from the answered request",
        );
        assert.deepStrictEqual(yield* engine.getSession(sessionId), session);
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the author correct an unanswered brief without accepting a stale answer", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      yield* runFactoryIdeationMigrations();
      const start = {
        projectId: "proj:1",
        requestId: "req:wrong-platform",
        ownerActorId: "alice",
        brief: "Rename checkout",
      };
      const { sessionId } = yield* engine.startSession({ ...start, platform: "ios" });
      const correction = { ...start, brief: "Rename the web banner", reviseFrom: "visible-ios-0" };
      assert.strictEqual(
        (yield* Effect.flip(engine.startSession({ ...correction, ownerActorId: "bob" }))).reason,
        "not_permitted",
      );
      const next = yield* engine.startSession(correction);
      assert.strictEqual(next.intentRevision, 1);
      assert.strictEqual(next.currentVersion, 0);
      assert.isNull(next.frozenCriteria);
      assert.deepStrictEqual(
        next.questions.filter((q) => q.status === "open").map((q) => q.questionId),
        ["visible-web-1"],
      );
      const answer = (questionId: string) =>
        engine.submitHumanAnswers({
          sessionId,
          actorId: "alice",
          actorRole: "owner",
          answers: [{ questionId, answerText: "Pay now" }],
        });
      assert.isTrue(yield* Effect.isFailure(answer("visible-ios-0")));
      assert.strictEqual(
        (yield* Effect.flip(engine.startSession(correction))).reason,
        "stale_version",
      );
      assert.deepStrictEqual(yield* engine.getSession(sessionId), next);
      const reviewed = yield* answer("visible-web-1");
      assert.isFalse(reviewed.questions.some((q) => q.status === "open"));
      assert.strictEqual(
        (yield* Effect.flip(engine.startSession({ ...start, reviseFrom: "visible-web-1" }))).reason,
        "stale_version",
      );
      assert.deepStrictEqual(yield* engine.getSession(sessionId), reviewed);
      const revision = yield* engine.startSession({
        ...start,
        platform: "ios",
        reviseFrom: reviewed.versions.find((v) => v.stage === "discuss")!.versionId,
      });
      const updated = yield* engine.startSession({
        ...start,
        reviseFrom: revision.questions.find((q) => q.status === "open")!.questionId,
      });
      const final = yield* answer(updated.questions.find((q) => q.status === "open")!.questionId);
      const comparison = final.versions.find(
        (v) => v.stage === "discuss" && v.versionNumber === final.currentVersion,
      );
      assert.include(
        JSON.stringify(comparison?.content),
        "Previous request · Rename the web banner",
      );
      assert.include(JSON.stringify(comparison?.content), "Proposed revision 3 · Rename checkout");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "lets only the PM reopen the exact unapproved discussion or draft without accepting it",
    () =>
      Effect.gen(function* () {
        const engine = yield* IdeationEngine;
        yield* runFactoryIdeationMigrations();
        yield* runFactoryEvidenceMigrations();
        const actorId = "alice";
        const start = {
          projectId: "proj:1",
          requestId: "req:before-approval",
          ownerActorId: actorId,
          brief: "Fix the banner",
        };
        const { sessionId } = yield* engine.startSession(start);
        const answer = (revision: number, answerText: string) =>
          engine.submitHumanAnswers({
            sessionId,
            actorId,
            actorRole: "owner",
            answers: [{ questionId: "visible-web-" + revision, answerText }],
          });
        const first = yield* answer(0, "Payy now");
        const version = first.versions.find((v) => v.stage === "discuss")!;
        const retry = { ...start, reviseFrom: version.versionId };
        assert.strictEqual(
          (yield* Effect.flip(engine.startSession({ ...retry, ownerActorId: "bob" }))).reason,
          "not_permitted",
        );
        assert.strictEqual(
          (yield* Effect.flip(engine.startSession({ ...retry, reviseFrom: "other" }))).reason,
          "stale_version",
        );
        assert.deepStrictEqual(yield* engine.getSession(sessionId), first);
        const second = yield* engine.startSession(retry);
        assert.strictEqual(second.intentRevision, 1);
        assert.isNull(second.frozenCriteria);
        assert.deepStrictEqual(
          second.versions.find((v) => v.versionId === version.versionId),
          version,
        );
        assert.strictEqual(
          (yield* Effect.flip(engine.startSession(retry))).reason,
          "stale_version",
        );
        const corrected = yield* answer(1, "Pay now");
        const accept = {
          sessionId,
          actorId,
          stage: "discuss" as const,
          versionNumber: corrected.currentVersion,
        };
        assert.isTrue(
          yield* Effect.isFailure(
            engine.acceptVersion({ ...accept, versionNumber: version.versionNumber }),
          ),
        );
        const draft = yield* engine.acceptVersion(accept);
        const draftVersion = draft.versions.find((v) => v.stage === "draft")!;
        assert.strictEqual(
          (yield* Effect.flip(
            engine.startSession({
              ...start,
              reviseFrom: corrected.versions.find(
                (v) => v.stage === "discuss" && v.versionNumber === corrected.currentVersion,
              )!.versionId,
            }),
          )).reason,
          "stale_version",
        );
        const third = yield* engine.startSession({ ...start, reviseFrom: draftVersion.versionId });
        assert.strictEqual(third.intentRevision, 2);
        assert.isNull(third.frozenCriteria);
        assert.isTrue(
          yield* Effect.isFailure(
            engine.approveDrafts({
              sessionId,
              actorId,
              versionNumber: draftVersion.versionNumber,
              selectedDraftIds: ["change"],
            }),
          ),
        );
        assert.deepStrictEqual(yield* engine.getSession(sessionId), third);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("requires the exact reviewed text and a fresh approval after correction", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      yield* runFactoryIdeationMigrations();
      yield* runFactoryEvidenceMigrations();
      const start = {
        sessionId: "guided",
        projectId: "proj:1",
        requestId: "req:guided",
        ownerActorId: "alice",
        brief: "Rename checkout",
      };
      const { sessionId } = yield* engine.startSession(start);
      const actorId = "alice";
      const answer = (questionId: string, answerText: string) =>
        engine.submitHumanAnswers({
          sessionId,
          actorId,
          actorRole: "owner",
          answers: [{ questionId, answerText }],
        });
      const first = yield* answer("visible-web-0", "Pay now");
      const acceptance = {
        sessionId,
        actorId,
        stage: "discuss" as const,
        versionNumber: first.currentVersion,
      };
      const choice = { sessionId, actorId, offeredVersion: first.currentVersion };
      const draft = yield* engine.selectShortPath(choice);
      assert.deepStrictEqual(yield* engine.selectShortPath(choice), draft);
      assert.isTrue(yield* Effect.isFailure(engine.selectShortPath({ ...choice, actorId: "bob" })));
      assert.isTrue(
        yield* Effect.isFailure(
          engine.selectShortPath({ ...choice, offeredVersion: first.currentVersion + 1 }),
        ),
      );
      assert.deepStrictEqual(yield* engine.acceptVersion(acceptance), draft);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(engine.acceptVersion({ ...acceptance, actorId: "bob" }))),
      );
      const approval = {
        sessionId,
        actorId,
        versionNumber: draft.currentVersion,
        selectedDraftIds: ["change"],
      };
      const ready = yield* engine.approveDrafts(approval);
      assert.deepStrictEqual(yield* engine.approveDrafts(approval), ready);
      for (const change of [
        { actorId: "bob" },
        { versionNumber: draft.currentVersion + 1 },
        { selectedDraftIds: ["another"] },
        { selectedDraftIds: ["change", "change"] },
      ]) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(engine.approveDrafts({ ...approval, ...change }))),
        );
      }
      const correction = {
        ...start,
        brief: "Clarify payment",
        platform: "ios" as const,
        reviseFrom: ready.frozenCriteriaSha256!,
      };
      const reopened = yield* engine.startSession(correction);
      assert.deepStrictEqual(reopened.approvedDraftIds, []);
      assert.isFalse(reopened.shortPathSelected);
      assert.isNull(reopened.frozenCriteria);
      assert.strictEqual(
        (yield* Effect.flip(engine.startSession(correction))).reason,
        "stale_version",
      );
      const second = yield* answer("visible-ios-1", "Confirm payment");
      const summary = JSON.stringify(
        second.versions.find(
          (v) => v.stage === "discuss" && v.versionNumber === second.currentVersion,
        )?.content,
      );
      assert.include(summary, "Pay now");
      assert.include(summary, "Confirm payment");
      yield* engine.acceptVersion({
        sessionId,
        actorId,
        stage: "discuss",
        versionNumber: second.currentVersion,
      });
      assert.strictEqual(
        (yield* Effect.flip(engine.approveDrafts(approval))).reason,
        "stale_version",
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(engine.acceptVersion(acceptance))));
      assert.isTrue(yield* Effect.isFailure(engine.selectShortPath(choice)));
      const replaced = yield* engine.recordRoundOutput({
        sessionId,
        stage: "draft",
        content: {
          drafts: [{ id: "change", title: "Different scope", summary: "Enable automatic payment" }],
        },
      });
      assert.strictEqual(
        (yield* Effect.flip(
          engine.approveDrafts({ ...approval, versionNumber: replaced.session.currentVersion }),
        )).reason,
        "invalid_state",
      );
      const blocked = yield* engine.getSession(sessionId);
      assert.strictEqual(blocked.stage, "draft");
      assert.isNull(blocked.frozenCriteria);
      assert.deepStrictEqual(blocked.approvedDraftIds, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "enforces Short Path eligibility (0 open questions, owning PM only, exact version) and one draft",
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
              ownerDecides: false,
              recommended: "Yes",
            },
          ],
          shortPathOffer: { offer: true, reason: "Small single-component change" },
          nowMs: 1100,
        });
        assert.isFalse(r1.shortPathOffered);
        assert.isNull(r1.session.shortPathOfferedVersion);
        // An unanswered question blocks accepting the version that raised it (M1 exit).
        const early = yield* Effect.result(
          engine.acceptVersion({
            sessionId: "sess:sp",
            stage: "discuss",
            versionNumber: 1,
            actorId: "pm-alice",
          }),
        );
        assert.strictEqual(early._tag, "Failure");
        if (early._tag === "Failure") assert.match(early.failure.message, /1 open question/);
        const peer = yield* Effect.result(
          engine.submitHumanAnswers({
            sessionId: sess.sessionId,
            answers: [{ questionId: "i1", answerText: "No" }],
            actorId: "pm-eve",
            actorRole: "pm",
          }),
        );
        assert.strictEqual(peer._tag, "Failure", "Another PM changed the owner's product answer");
        if (peer._tag === "Failure") assert.strictEqual(peer.failure.reason, "not_permitted");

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
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "runs full ideation flow, rejects no-op SHA-256 revisions, and enforces material revision invalidation on screenshot annotations",
    () =>
      Effect.gen(function* () {
        const engine = yield* IdeationEngine;
        yield* runFactoryIdeationMigrations();

        yield* runFactoryEvidenceMigrations();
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
            { id: "d2", title: "URL query sync", dependsOn: ["d1"] },
            { id: "d3", title: "Read link", dependsOn: ["d4"] },
            { id: "d4", title: "Write link", dependsOn: ["d3"] },
            { id: "d5", title: "Share sheet", dependsOn: ["ghost"] },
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

        // A partial selection cannot omit a prerequisite or consume a carried answer on failure.
        const missingPrerequisite = yield* Effect.flip(
          engine.approveDrafts({
            sessionId: "sess:full",
            versionNumber: 1,
            selectedDraftIds: ["d2"],
            actorId: "pm-alice",
            carryRecommended: true,
          }),
        );
        assert.strictEqual(missingPrerequisite.reason, "invalid_input");
        assert.strictEqual(
          missingPrerequisite.message,
          '"URL query sync" depends on "Filter chips UI". Select "Filter chips UI" too.',
        );
        const circular = yield* Effect.flip(
          engine.approveDrafts({
            sessionId: "sess:full",
            versionNumber: 1,
            selectedDraftIds: ["d1", "d3", "d4"],
            actorId: "pm-alice",
            carryRecommended: true,
          }),
        );
        assert.match(circular.message, /circular dependencies/);
        assert.strictEqual((yield* engine.getSession("sess:full")).questions[0]!.status, "open");
        const ghost = yield* Effect.flip(
          engine.approveDrafts({
            sessionId: "sess:full",
            versionNumber: 1,
            selectedDraftIds: ["d5"],
            actorId: "pm-alice",
            carryRecommended: true,
          }),
        );
        assert.strictEqual(ghost.reason, "invalid_input");
        assert.strictEqual(
          ghost.message,
          '"Share sheet" depends on "ghost", which is not in this plan. Ask for a corrected draft.',
        );
        assert.strictEqual((yield* engine.getSession("sess:full")).questions[0]!.status, "open");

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
              platform: "web",
              stepId: "build",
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
        const feedback = {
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
        } as const;
        const ann1 = yield* engine.submitScreenshotAnnotations(feedback);
        assert.isFalse(ann1.historical);
        assert.strictEqual(ann1.marks.length, 2);

        // Idempotent duplicate submission returns same record
        const ann1Dup = yield* engine.submitScreenshotAnnotations({ ...feedback, nowMs: 2001 });
        assert.strictEqual(ann1Dup.annotationId, ann1.annotationId);
        for (const changed of [
          { authorId: "other" },
          { marks: feedback.marks.slice(0, 1) },
          { note: "Different scope" },
        ]) {
          assert.strictEqual(
            (yield* Effect.flip(engine.submitScreenshotAnnotations({ ...feedback, ...changed })))
              .reason,
            "invalid_input",
          );
        }

        // Session intentRevision advanced to 1, frozen criteria cleared!
        const afterAnn = yield* engine.getSession("sess:full");
        assert.strictEqual(afterAnn.intentRevision, 1);
        assert.strictEqual(afterAnn.stage, "revise");
        assert.isNull(afterAnn.frozenCriteriaSha256);
        assert.deepStrictEqual(afterAnn.approvedDraftIds, []);
        assert.strictEqual(
          (yield* Effect.flip(
            engine.freezeScenarioCriteria({
              sessionId: afterAnn.sessionId,
              actorId: "pm-alice",
              criteria: [{ ...frozen.frozenCriteria![0]!, platform: "web", stepId: "build" }],
            }),
          )).reason,
          "invalid_state",
        );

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

        const review = {
          annotationId: ann1.annotationId,
          sessionId: afterAnn.sessionId,
          intentRevision: afterAnn.intentRevision,
        };
        const incomplete = yield* Effect.exit(
          engine.recordAnnotationDispositions({
            ...review,
            dispositions: [{ markNumber: 1, result: "changed", reason: "Moved" }],
          }),
        );
        assert.isTrue(Exit.isFailure(incomplete));
        // Record dispositions for ann1
        const withDisp = yield* engine.recordAnnotationDispositions({
          ...review,
          dispositions: [
            { markNumber: 1, result: "changed", reason: "Chip shifted 8px left." },
            { markNumber: 2, result: "unchanged", reason: "Text color remained #999." },
          ],
        });
        assert.strictEqual(withDisp.dispositions.length, 2);

        // A new spec must not retire an unresolved mark.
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
        assert.isFalse(listed[0]!.historical);
        const dispositions = [
          withDisp.dispositions[0]!,
          { markNumber: 2, result: "changed", reason: "Text contrast corrected." },
        ] as const;
        for (const stale of [
          review,
          { ...review, sessionId: "other-session", intentRevision: revised.intentRevision },
        ]) {
          const result = yield* Effect.result(
            engine.recordAnnotationDispositions({ ...stale, dispositions }),
          );
          assert.strictEqual(result._tag, "Failure", "An older review resolved current feedback");
          if (result._tag === "Failure") assert.strictEqual(result.failure.reason, "stale_version");
        }
        assert.deepStrictEqual((yield* engine.getSession(review.sessionId)).annotations, [
          withDisp,
        ]);
        const resolved = yield* engine.recordAnnotationDispositions({
          ...review,
          intentRevision: revised.intentRevision,
          dispositions,
        });
        const next = yield* engine.reviseSpec({
          sessionId: "sess:full",
          content: { drafts: [{ id: "d1", title: "Add keyboard navigation" }] },
          revisionReason: "Start an independent follow-up",
          actorId: "pm-alice",
          nowMs: 2200,
        });
        const late = yield* Effect.flip(
          engine.recordAnnotationDispositions({
            ...review,
            intentRevision: next.intentRevision,
            dispositions: withDisp.dispositions,
          }),
        );
        assert.strictEqual(late.reason, "stale_version");
        const history = yield* engine.listScreenshotAnnotations({
          projectId: "proj:1",
          requestId: "req:full",
          includeHistorical: true,
        });
        assert.deepStrictEqual(history, [{ ...resolved, historical: true }]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("asks which app a change is for when the project verifies a mobile app", () =>
    Effect.gen(function* () {
      const engine = yield* IdeationEngine;
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryIdeationMigrations();
      yield* runFactoryPluginMigrations();
      for (const name of ["factory.verifier.ios", "factory.verifier.android"]) {
        yield* sql`INSERT INTO factory_plugins (name, version, kind, capabilities_json,
          secret_names_json, config_schema_json, registered_at_ms)
          VALUES (${name}, '1', 'verifier', '[]', '[]', '{}', 0)`;
      }
      const bind = (projectId: string, plugin: string, enabled: 0 | 1) =>
        sql`INSERT INTO factory_plugin_project_bindings (project_id, plugin_name, enabled,
          config_json, secret_bindings_json, updated_at_ms)
          VALUES (${projectId}, ${plugin}, ${enabled}, '{}', '{}', 0)`;
      yield* bind("proj:ios", "factory.verifier.ios", 1);
      yield* bind("proj:android", "factory.verifier.android", 1);
      yield* bind("proj:paused-ios", "factory.verifier.ios", 0);
      const start = (projectId: string, platform?: "web" | "ios" | "android") =>
        engine.startSession({
          projectId,
          requestId: `req:${projectId}:${platform ?? "none"}`,
          ownerActorId: "alice",
          brief: "Rename checkout",
          ...(platform ? { platform } : {}),
        });
      const openQuestion = (session: { questions: ReadonlyArray<{ questionId: string }> }) =>
        session.questions.map((q) => q.questionId);

      const refused = yield* Effect.flip(start("proj:ios"));
      assert.strictEqual(refused.reason, "invalid_input");
      assert.strictEqual(refused.message, "Choose the app this change is for: Web or iOS.");
      assert.strictEqual(
        (yield* Effect.flip(start("proj:android"))).message,
        "Choose the app this change is for: Web or Android.",
      );
      assert.isEmpty(
        yield* sql`SELECT 1 FROM factory_ideation_questions WHERE session_id IN
          (SELECT session_id FROM factory_ideation_sessions WHERE project_id = 'proj:ios')`,
        "A refused brief leaves no question to answer",
      );

      const ios = yield* start("proj:ios", "ios");
      assert.deepStrictEqual(openQuestion(ios), ["visible-ios-0"]);
      assert.deepStrictEqual(openQuestion(yield* start("proj:ios", "web")), ["visible-web-0"]);
      const correction = yield* Effect.flip(
        engine.startSession({
          projectId: "proj:ios",
          requestId: "req:proj:ios:ios",
          ownerActorId: "alice",
          brief: "Rename the checkout button",
          reviseFrom: "visible-ios-0",
        }),
      );
      assert.strictEqual(correction.reason, "invalid_input", "A correction must name its app too");
      assert.deepStrictEqual(yield* engine.getSession(ios.sessionId), ios);

      yield* sql`INSERT INTO factory_plugins VALUES ('factory.project.products','1','harness','[]','[]','{}',0)`;
      for (const project of ["proj:phone", "proj:two", "proj:empty"]) {
        yield* bind(project, "factory.project.products", 1);
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json='{"choice":"phone"}' WHERE project_id=${project}`;
      }
      yield* bind("proj:phone", "factory.verifier.ios", 1);
      yield* bind("proj:two", "factory.verifier.ios", 1);
      yield* bind("proj:two", "factory.verifier.android", 1);
      assert.deepStrictEqual(openQuestion(yield* start("proj:phone")), ["visible-ios-0"]);
      assert.deepStrictEqual(openQuestion(yield* start("proj:phone", "web")), ["visible-web-0"]);
      assert.include((yield* Effect.flip(start("proj:two"))).message, "Choose iOS or Android");
      assert.include((yield* Effect.flip(start("proj:empty"))).message, "set up");
      // No enabled mobile verifier: unchanged, the change is for web.
      assert.deepStrictEqual(openQuestion(yield* start("proj:paused-ios")), ["visible-web-0"]);
      assert.deepStrictEqual(openQuestion(yield* start("proj:web-only")), ["visible-web-0"]);
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
          T3CODE_FACTORY_IOS_VERIFIER: "1",
          T3CODE_FACTORY_ANDROID_VERIFIER: "1",
        }),
      ),
      Effect.provide(testLayer),
    ),
  );
});
