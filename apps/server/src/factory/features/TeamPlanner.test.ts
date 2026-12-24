import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { ServerSettingsService } from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { planTeamRequest } from "./TeamPlanner.ts";

const input = {
  projectId: ProjectId.make("team"),
  request: "Show the delivery date before checkout",
  projects: [
    {
      key: "private-store-key",
      title: "Cart",
      description: "Checkout and order confirmation pages",
    },
    { key: "private-api-key", title: "Fulfilment", description: "Shipping estimates" },
    { key: "private-docs-key", title: "Docs", description: "Customer guides" },
  ],
};

const planWith = (runner: TextGenerationOperations.Runner, request = input.request) =>
  planTeamRequest({ ...input, request }).pipe(
    Effect.provideService(
      TextGeneration,
      TextGenerationOperations.fromRunner("test", runner, { supportsToolFreeText: true }),
    ),
    Effect.provide(Layer.merge(ServerSettingsService.layerTest(), NodeServices.layer)),
  );

it.effect(
  "binds semantic suggestions to the approved catalog without exposing routing keys or checkout files",
  () =>
    Effect.gen(function* () {
      let cwd = "";
      const plan = yield* planWith((request) => {
        cwd = request.cwd;
        assert.notInclude(request.prompt, "private-");
        assert.include(request.prompt, "Shipping estimates");
        assert.include(request.prompt, input.request);
        return TextGenerationOperations.decodeJsonReply(
          request,
          "test",
          '{"tasks":[{"project":2,"task":"Return the delivery date"},{"project":1,"task":" Show it in the cart "}]}',
        );
      });
      assert.deepStrictEqual(plan, {
        method: "ai",
        tasks: [
          { key: "private-api-key", task: "Return the delivery date" },
          { key: "private-store-key", task: "Show it in the cart" },
        ],
      });
      assert.notEqual(cwd, "");
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(cwd));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects an entire invented, duplicated or malformed plan, without widening scope", () =>
  Effect.gen(function* () {
    for (const response of [
      '{"tasks":[{"project":1,"task":"Write code"},{"project":77,"task":"Oops"}]}',
      '{"tasks":[{"project":1,"task":"Write code"},{"project":1,"task":"Again"}]}',
      '{"tasks":[{"project":1,"task":" "}]}',
      '{"tasks":[{"project":"2","task":"Submit an order"}]}',
    ]) {
      const plan = yield* planWith((request) =>
        TextGenerationOperations.decodeJsonReply(request, "test", response),
      );
      assert.deepStrictEqual(plan, { method: "suggestions", tasks: [] });
    }
  }),
);

it.effect(
  "times out a stalled model and suggests only explicitly named or closely matching projects",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const request = "Add shipping estimates to Cart, with documentation";
      const fiber = yield* Effect.forkChild(
        planWith(
          () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          request,
        ),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("20 seconds");
      const plan = yield* Fiber.join(fiber);
      assert.deepStrictEqual(plan, {
        method: "suggestions",
        tasks: [
          { key: "private-store-key", task: request },
          { key: "private-api-key", task: request },
        ],
      });
    }),
);
