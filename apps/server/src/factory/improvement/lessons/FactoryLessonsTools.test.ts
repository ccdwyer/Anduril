import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../../mcp/McpToolAccess.testkit.ts";
import * as FactoryLessonsTools from "./FactoryLessonsTools.ts";
import { BuilderLessons, type StoredLesson } from "./LessonService.ts";

const PROJECT = ProjectId.make("project-shop");
const cliClient = {
  sessionId: "session-1",
  label: "anduril factory lessons",
  access: "full-access",
} as const;
type Caller = Pick<McpInvocationContext.McpInvocationScope, "thread" | "client">;

const stored: StoredLesson = {
  lessonId: "lesson:a",
  projectId: PROJECT,
  signature: "verifier a11y icon button label",
  text: "Give every icon-only button an accessible label before handing back.",
  status: "proposed",
  proposalId: "proposal-1",
  createdBy: "owner-ada",
  createdAtMs: 1,
  decidedBy: null,
  decidedAtMs: null,
  decisionNote: null,
  flaggedReason: null,
};

const run = (caller: Caller, input: { readonly [key: string]: Schema.Json }) => {
  const seen: Array<string> = [];
  const lessons = BuilderLessons.of({
    recordObservation: () => Effect.die("unused"),
    report: () => Effect.die("unused"),
    proposeReady: () => Effect.die("unused"),
    flagRegressions: () => Effect.die("unused"),
    list: (args) => Effect.sync(() => (seen.push(`list ${args.ownerId}`), [stored])),
    withdraw: (args) =>
      Effect.sync(() => (seen.push(`withdraw ${args.ownerId} ${args.source}`), stored)),
    decide: (args) =>
      args.ownerId === stored.createdBy
        ? Effect.fail(
            new FactoryImprovementError({
              reason: "not_permitted",
              projectId: PROJECT,
              message: "owner-ada proposed this lesson and cannot approve it.",
            }),
          )
        : Effect.sync(() => (seen.push(`${args.decision} ${args.ownerId} ${args.source}`), stored)),
  });
  return Effect.gen(function* () {
    const toolkit = yield* FactoryLessonsTools.FactoryLessonsToolkit;
    const result = yield* toolkit.handle("factory_lessons", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result as { code?: string; lessons?: unknown[] }),
    );
    return { result, seen };
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(FactoryLessonsTools.handlers).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            McpToolAccessTestkit.liveThreadsLayer,
            Layer.succeed(BuilderLessons, lessons),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:lessons"),
              requestNamespace: "client:lessons",
              ...caller,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
            }),
          ),
        ),
      ),
    ),
  );
};

const owner: Caller = { thread: undefined, client: { ...cliClient, localOperator: true } };

it.effect.each([
  {
    who: "an agent turn",
    caller: {
      thread: {
        threadId: ThreadId.make("thread-builder"),
        providerSessionId: "provider-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
    } satisfies Caller,
  },
  { who: "a client the CLI did not issue", caller: { thread: undefined, client: cliClient } },
  {
    who: "a peer link",
    caller: { thread: undefined, client: { ...cliClient, localOperator: true, linked: true } },
  },
])("factory_lessons refuses $who before reading or deciding anything", ({ caller }) =>
  Effect.gen(function* () {
    for (const action of ["list", "approve", "reject", "withdraw"]) {
      const { result, seen } = yield* run(caller, {
        action,
        projectId: PROJECT,
        ownerId: "owner-bo",
        lessonId: "lesson:a",
        note: "Seen twice.",
      });
      assert.strictEqual(result.code, "capability_denied");
      assert.deepStrictEqual(seen, []);
    }
  }),
);

it.effect(
  "the owner's CLI decides as the named owner, marked self-declared, and passes refusals through",
  () =>
    Effect.gen(function* () {
      const list = yield* run(owner, { action: "list", projectId: PROJECT, ownerId: "owner-bo" });
      assert.deepStrictEqual(list.seen, ["list owner-bo"]);
      assert.strictEqual(list.result.lessons?.length, 1);

      const approve = yield* run(owner, {
        action: "approve",
        projectId: PROJECT,
        ownerId: "owner-bo",
        lessonId: "lesson:a",
        note: "Seen twice.",
      });
      assert.deepStrictEqual(approve.seen, ["approve owner-bo local_cli"]);

      const self = yield* run(owner, {
        action: "approve",
        projectId: PROJECT,
        ownerId: "owner-ada",
        lessonId: "lesson:a",
        note: "Mine.",
      });
      assert.strictEqual(self.result.code, "capability_denied");

      const missing = yield* run(owner, {
        action: "withdraw",
        projectId: PROJECT,
        ownerId: "owner-bo",
      });
      assert.strictEqual(missing.result.code, "invalid_request");
      assert.deepStrictEqual(missing.seen, []);
    }),
);
