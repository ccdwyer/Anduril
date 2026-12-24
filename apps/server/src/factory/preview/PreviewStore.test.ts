import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { PreviewCardId, type PreviewCard } from "@t3tools/contracts/factoryPreview";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { PreviewStorePort } from "./PreviewStorePort.ts";
import { runFactoryPreviewMigrations } from "./PreviewMigrations.ts";
import * as PreviewStore from "./PreviewStore.ts";

const testLayer = PreviewStore.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactoryPreviewMigrations())),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const sampleCard = (overrides: Partial<PreviewCard> = {}): PreviewCard => ({
  cardId: PreviewCardId.make("card:web:1"),
  requestId: FactoryRequestId.make("req:1"),
  runId: FactoryRunId.make("run:1"),
  stepId: FactoryStepId.make("step:preview"),
  intentRevision: FactoryIntentRevision.make(1),
  artifactKind: "web_preview",
  artifactIdentity: TrimmedNonEmptyString.make("deploy-web-001"),
  testedHead: TrimmedNonEmptyString.make("deadbeef0001"),
  buildId: TrimmedNonEmptyString.make("build-web-1"),
  binaryProvenance: {
    environment: "web",
    runtimeVersion: null,
    nativeFingerprint: null,
    verifiedOnBinaryId: TrimmedNonEmptyString.make("build-web-1"),
  },
  effectKey: SteeringEffectKey.make("preview.web:req:1:deadbeef0001"),
  state: "ready",
  remoteRef: TrimmedNonEmptyString.make("deploy-web-001"),
  previewUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173/previews/deploy-web-001"),
  expiresAtMs: 1_700_003_600_000,
  edgeDetail: null,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000,
  ...overrides,
});

it.effect("upserts, lists in chronological order, reads, and transitions edge state", () =>
  Effect.gen(function* () {
    const store = yield* PreviewStorePort;

    const first = sampleCard({
      cardId: PreviewCardId.make("card:1"),
      effectKey: SteeringEffectKey.make("preview.web:req:1:deadbeef0001"),
      createdAtMs: 1_700_000_002_000,
      updatedAtMs: 1_700_000_002_000,
    });
    const second = sampleCard({
      cardId: PreviewCardId.make("card:2"),
      effectKey: SteeringEffectKey.make("build.eas_submit:req:1:deadbeef0001"),
      artifactKind: "ios_device_build",
      artifactIdentity: TrimmedNonEmptyString.make("eas-build-abc"),
      binaryProvenance: {
        environment: "device",
        runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
        nativeFingerprint: TrimmedNonEmptyString.make("fp-native-1"),
        verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-app-xyz"),
        installableBinaryId: TrimmedNonEmptyString.make("eas-build-abc"),
      },
      createdAtMs: 1_700_000_001_000,
      updatedAtMs: 1_700_000_001_000,
    });
    const otherReq = sampleCard({
      cardId: PreviewCardId.make("card:other"),
      requestId: FactoryRequestId.make("req:2"),
      effectKey: SteeringEffectKey.make("preview.web:req:2:deadbeef0001"),
    });

    yield* store.upsertCard(first);
    yield* store.upsertCard(second);
    yield* store.upsertCard(otherReq);

    const listed = yield* store.listByRequest(FactoryRequestId.make("req:1"));
    assert.deepStrictEqual(
      listed.map((c) => c.cardId),
      [PreviewCardId.make("card:2"), PreviewCardId.make("card:1")],
    );
    assert.strictEqual(listed[0]?.binaryProvenance.verifiedOnBinaryId, "sim-app-xyz");
    assert.strictEqual(listed[0]?.binaryProvenance.installableBinaryId, "eas-build-abc");

    const marked = yield* store.markEdgeState({
      cardId: PreviewCardId.make("card:1"),
      state: "link_expired",
      detail: "Preview link expired.",
      updatedAtMs: 1_700_009_000_000,
    });
    assert.strictEqual(marked.state, "link_expired");
    assert.strictEqual(marked.edgeDetail, "Preview link expired.");
    assert.strictEqual(marked.updatedAtMs, 1_700_009_000_000);

    const fetched = yield* store.getCard(PreviewCardId.make("card:1"));
    assert.isTrue(Option.isSome(fetched));
    if (Option.isSome(fetched)) {
      assert.strictEqual(fetched.value.state, "link_expired");
    }

    const missing = yield* store.getCard(PreviewCardId.make("card:missing"));
    assert.isTrue(Option.isNone(missing));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps the original candidate and creation time on card retries", () =>
  Effect.gen(function* () {
    const store = yield* PreviewStorePort;
    const card = yield* store.upsertCard(sampleCard());
    for (const changed of [
      { runId: FactoryRunId.make("run:2") },
      { requestId: FactoryRequestId.make("req:2") },
      { intentRevision: FactoryIntentRevision.make(2) },
      { stepId: FactoryStepId.make("step:other") },
      { testedHead: TrimmedNonEmptyString.make("deadbeef0002") },
      { buildId: TrimmedNonEmptyString.make("build-web-2") },
      { artifactKind: "ios_device_build" },
      { effectKey: SteeringEffectKey.make("preview.web:other") },
    ] satisfies ReadonlyArray<Partial<PreviewCard>>) {
      const error = yield* Effect.flip(
        store.upsertCard({ ...card, ...changed, previewUrl: null, state: "blocked" }),
      );
      assert.strictEqual(error.reason, "invalid_card");
    }
    assert.deepStrictEqual(Option.getOrThrow(yield* store.getCard(card.cardId)), card);
    const updated = yield* store.upsertCard({
      ...card,
      createdAtMs: card.createdAtMs + 1,
      updatedAtMs: card.updatedAtMs + 1,
      state: "blocked",
    });
    assert.strictEqual(updated.createdAtMs, card.createdAtMs);
    assert.deepStrictEqual(Option.getOrThrow(yield* store.getCard(card.cardId)), updated);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("returns not_found when marking edge state on unknown card", () =>
  Effect.gen(function* () {
    const store = yield* PreviewStorePort;
    const exit = yield* Effect.exit(
      store.markEdgeState({
        cardId: PreviewCardId.make("card:does-not-exist"),
        state: "blocked",
        detail: "missing",
      }),
    );
    assert.isTrue(Exit.isFailure(exit));
  }).pipe(Effect.provide(testLayer)),
);
