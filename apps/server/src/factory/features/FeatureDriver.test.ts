import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { createIntakeWorkflow, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { admitFeature, orderedTickets } from "./FeatureAdmission.ts";
import { driveFeatures, FEATURE_DRIVER_INTERVAL_MS } from "./FeatureDriver.ts";
import { FeatureSchedulerError } from "./FeatureScheduler.ts";

it.effect("re-checks waiting children on every tick, and a failed tick does not stop it", () =>
  Effect.gen(function* () {
    let calls = 0;
    const reconcile = () =>
      Effect.suspend(() => {
        calls += 1;
        return calls === 2
          ? Effect.fail(new FeatureSchedulerError({ reason: "store", message: "locked" }))
          : Effect.succeed([]);
      });
    const fiber = yield* Effect.forkChild(driveFeatures({ reconcile }));
    yield* Effect.yieldNow;
    assert.strictEqual(calls, 1);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    assert.strictEqual(calls, 2);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    assert.strictEqual(calls, 4);
    yield* Fiber.interrupt(fiber);
  }),
);

it.effect(
  "orders shared paths after their previous owner while keeping independent tickets ready",
  () =>
    Effect.gen(function* () {
      const tickets = yield* orderedTickets(
        [
          { id: "B", title: "Second", dependsOn: ["A"], paths: ["screen"] },
          { id: "A", title: "First", paths: ["screen"] },
          { id: "C", title: "Independent", paths: ["other"] },
          { id: "D", title: "Also edits the screen", paths: ["screen"] },
        ],
        ["A", "B", "C", "D"],
      );
      assert.deepStrictEqual(
        tickets.map((t) => [t.id, t.dependsOn]),
        [
          ["A", []],
          ["C", []],
          ["D", ["A"]],
          ["B", ["A", "D"]],
        ],
      );
    }),
);

it.effect(
  "serializes unknown paths and recognizes aliases without making unknown paths dependencies",
  () =>
    Effect.gen(function* () {
      const ordered = yield* orderedTickets(
        [
          { id: "A", title: "First", paths: ["./src/../web\\page"] },
          { id: "B", title: "Second", paths: ["web//page"] },
          { id: "C", title: "Third", paths: ["assets/icon"] },
          { id: "D", title: "Fourth" },
          { id: "E", title: "Last", paths: ["other"] },
        ],
        ["A", "B", "C", "D", "E"],
      );
      assert.deepStrictEqual(ordered[1]?.sharedWith, ["A"]);
      assert.deepStrictEqual(ordered[2]?.serialAfter, []);
      assert.deepStrictEqual(ordered[3]?.serialAfter, ["A", "B", "C"]);
      assert.deepStrictEqual(ordered[4]?.serialAfter, ["D"]);
      assert.deepStrictEqual(ordered[3]?.dependsOn, []);
      assert.isTrue(
        yield* Effect.isFailure(
          orderedTickets(
            [
              { id: "A", title: "A" },
              { id: "B", title: "B", dependsOn: ["A"] },
            ],
            ["B"],
          ),
        ),
      );
    }),
);

it.effect(
  "preserves older multi-draft workflows but requires an explicit release gate for a ticket plan",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE factory_feature_runs(feature_id TEXT)`;
      yield* sql`CREATE TABLE factory_ideation_sessions(session_id, project_id, request_id, approved_draft_ids_json)`;
      yield* sql`CREATE TABLE factory_ideation_versions(session_id,stage,accepted_by,version_number,content_json,content_sha256)`;
      yield* sql`INSERT INTO factory_ideation_sessions VALUES('s','p','r','["A","B"]')`;
      yield* sql`INSERT INTO factory_ideation_versions VALUES('s','draft','owner',1,'{"drafts":[{"id":"A","title":"One"},{"id":"B","title":"Two"}]}','hash')`;
      const definition = createIntakeWorkflow(ProjectId.make("p"));
      const store = makeFakeWorkflowDefinitionStore();
      const published = store.seedPublished(definition);
      const attempt = (nodes: typeof definition.nodes) =>
        admitFeature(sql, {
          featureId: "f",
          key: "k",
          projectId: "p",
          requestId: "r",
          sessionId: "s",
          actorId: "owner",
          selected: true,
          repoPath: ".",
          baseBranch: "main",
          published: { ...published, definition: { ...definition, nodes } },
        });
      const [build, review] = definition.nodes;
      if (!build || !review || review.kind !== "approval_gate")
        return assert.fail("Missing intake gate");
      const steps = [build, { ...build, nodeId: review.nodeId }];
      yield* attempt(steps);
      yield* sql`UPDATE factory_ideation_versions SET content_json=json_set(content_json,'$.tickets',json_extract(content_json,'$.drafts'))`;
      const [draft] = yield* sql<{
        content_json: string;
      }>`SELECT content_json FROM factory_ideation_versions`;
      yield* sql`UPDATE factory_ideation_versions SET content_sha256=${sha256Hex(draft!.content_json)}`;
      for (const nodes of [
        steps,
        [build, { ...review, approvalGate: { ...review.approvalGate, gateId: "other" } }],
      ]) {
        const error = yield* Effect.flip(attempt(nodes));
        assert.strictEqual(error.reason, "invalid_input");
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
