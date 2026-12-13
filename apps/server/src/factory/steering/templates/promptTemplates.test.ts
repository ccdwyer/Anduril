import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { runFactorySteeringMigrations } from "../SteeringMigrations.ts";
import { BAD_PRECEDENT_FILES, BAD_PRECEDENT_TASK } from "./fixtures/badPrecedent.ts";
import {
  contentHash,
  latestTemplate,
  placeholders,
  PROMPT_TEMPLATES,
  renderTemplate,
  templateRef,
} from "./promptTemplates.ts";
import * as SteeringTemplateUses from "./SteeringTemplateUses.ts";

// A released template never changes. Editing a body means adding a new version and its hash here.
const RELEASED_HASHES: Record<string, string> = {
  "refiner@1": "e914bd8cad99ce931c49e23f03d30c83f7e2efe2378de0c99b602ee29959a9f5",
  "builder@1": "57087abd9c58287f7d8115f61d8945fd762433e3c4515125cdf7149c159813da",
  "steering-classifier@1": "bbfc6bdcbd24fdc8f45e5f0a67605e20f0d29ee8ad4030f8805b22c2012af456",
};

const testLayer = SteeringTemplateUses.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const released = (ref: string) => {
  const template = PROMPT_TEMPLATES.find((candidate) => templateRef(candidate) === ref);
  if (template === undefined) throw new Error(`No released template ${ref}.`);
  return template;
};

it("pins the body of every released template version", () => {
  const refs = PROMPT_TEMPLATES.map(templateRef);
  assert.strictEqual(new Set(refs).size, refs.length);
  const actual = Object.fromEntries(
    PROMPT_TEMPLATES.map((template) => [templateRef(template), contentHash(template)]),
  );
  assert.deepStrictEqual(actual, RELEASED_HASHES);
});

it("refuses to render with a missing or unexpected variable", () =>
  Effect.gen(function* () {
    const builder = latestTemplate("builder");
    assert.deepStrictEqual(placeholders(builder), [
      "intentRevision",
      "requestId",
      "stepId",
      "task",
    ]);
    const error = yield* Effect.flip(
      renderTemplate(builder, { requestId: "r", stepId: "s", intentRevision: "1", extra: "x" }),
    );
    assert.deepStrictEqual([...error.missing], ["task"]);
    assert.deepStrictEqual([...error.unexpected], ["extra"]);
    assert.strictEqual(error.template, templateRef(builder));
  }).pipe(Effect.runPromise));

it.effect("treats non-string bindings as missing while preserving empty strings", () =>
  Effect.gen(function* () {
    const template = { ...latestTemplate("builder"), body: "[{{task}}]" };
    for (const task of [undefined, null, 0, false]) {
      const variables = { task } as unknown as Record<string, string>;
      const error = yield* Effect.flip(renderTemplate(template, variables));
      assert.deepStrictEqual(error.missing, ["task"]);
      assert.deepStrictEqual(error.unexpected, []);
    }
    assert.strictEqual(yield* renderTemplate(template, { task: "" }), "[]");
  }),
);

it("keeps `$` sequences in values literal", () =>
  Effect.gen(function* () {
    const prompt = yield* renderTemplate(latestTemplate("builder"), {
      requestId: "r",
      stepId: "s",
      intentRevision: "1",
      task: "Print $& and $1 and {{stepId}}.",
    });
    assert.include(prompt, "Print $& and $1 and {{stepId}}.");
  }).pipe(Effect.runPromise));

it("renders the bad-precedent fixture with the precedent rules in the builder prompt", () =>
  Effect.gen(function* () {
    assert.include(BAD_PRECEDENT_FILES["src/billing/split.js"] ?? "", "Math.round(totalCents");
    // The version the exploratory builder run declined the precedent with.
    const prompt = yield* renderTemplate(released("builder@1"), {
      requestId: "request:fixture",
      stepId: "step:build",
      intentRevision: "3",
      task: BAD_PRECEDENT_TASK,
    });
    assert.include(prompt, BAD_PRECEDENT_TASK);
    assert.include(prompt, "If the precedent fails this case, do not copy it.");
    assert.include(prompt, "at intent revision 3");
    assert.include(prompt, "Never publish.");
  }).pipe(Effect.runPromise));

it.effect("records the template versions a run used, idempotently", () =>
  Effect.gen(function* () {
    const uses = yield* SteeringTemplateUses.SteeringTemplateUses;
    const builder = latestTemplate("builder");
    const classifier = latestTemplate("steering-classifier");
    yield* uses.record({ runId: "run:1", template: builder });
    yield* uses.record({ runId: "run:1", template: classifier });
    yield* uses.record({ runId: "run:1", template: builder });
    assert.deepStrictEqual(yield* uses.usedBy("run:1"), [
      { templateId: "builder", version: builder.version, contentHash: contentHash(builder) },
      {
        templateId: "steering-classifier",
        version: classifier.version,
        contentHash: contentHash(classifier),
      },
    ]);
    assert.deepStrictEqual(yield* uses.usedBy("run:2"), []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("refuses a second version of a template within one run", () =>
  Effect.gen(function* () {
    const uses = yield* SteeringTemplateUses.SteeringTemplateUses;
    const builder = latestTemplate("builder");
    yield* uses.record({ runId: "run:1", template: builder });
    const error = yield* Effect.flip(
      uses.record({
        runId: "run:1",
        template: { ...builder, version: builder.version + 1, body: "changed" },
      }),
    );
    assert.strictEqual(error._tag, "SteeringTemplateUseConflict");
    assert.deepStrictEqual(yield* uses.usedBy("run:1"), [
      { templateId: "builder", version: builder.version, contentHash: contentHash(builder) },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "rejects malformed legacy templates before rendering without disclosing their contents",
  () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        renderTemplate({ ...latestTemplate("builder"), body: "Private {{invalid field}}" }, {}),
      );
      assert.notInclude(error.message, "Private");
      assert.notInclude(error.message, "invalid field");
    }),
);
