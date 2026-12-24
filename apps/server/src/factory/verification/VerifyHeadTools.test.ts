import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryExecutionError,
  type FactoryVerifyHeadRun,
} from "@t3tools/contracts/factoryExecution";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import { ExecutionRpcGateway, layerRpcStub } from "../execution/ExecutionRpcGateway.ts";
import * as VerifyHeadTools from "./VerifyHeadTools.ts";

const fullAccess = { sessionId: "session-1", label: "anduril CLI", access: "full-access" } as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

const run: FactoryVerifyHeadRun = {
  verificationId: "cand:verify-head:1",
  origin: "verify_head",
  projectId: ProjectId.make("project-shop"),
  requestId: FactoryRequestId.make("verify-head:1"),
  runId: FactoryRunId.make("verify-head:1"),
  ref: "feature",
  refKind: "branch",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  pullRequestUrl: null,
  platforms: ["web"],
  requestedBy: "mcp-client:anduril CLI",
  requestedVia: "mcp",
  createdAtMs: 0,
  status: "pending",
  detail: null,
  criteria: [],
  verdicts: [],
  acceptance: null,
  warnings: [],
};

const handlersWith = (
  calls: Array<unknown>,
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
) =>
  McpToolAccess.HandlersLayer.layer(VerifyHeadTools.handlers).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:verify"),
          requestNamespace: "client:verify",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.effect(
          ExecutionRpcGateway,
          Effect.map(ExecutionRpcGateway, (stub) =>
            ExecutionRpcGateway.of({
              ...stub,
              verifyHeadForOwner: (input) =>
                input.ref === "missing"
                  ? Effect.fail(
                      new FactoryExecutionError({
                        reason: "not_found",
                        message:
                          '"missing" is not a branch or commit in the project\'s repository.',
                      }),
                    )
                  : Effect.sync(() => (calls.push(input), run)),
              getVerifyHeadForOwner: (input) =>
                Effect.sync(() => (calls.push(input), { ...run, status: "verified" as const })),
            }),
          ),
        ).pipe(Layer.provide(layerRpcStub)),
      ),
    ),
  );

const call = (input: { readonly [key: string]: Schema.Json }) =>
  Effect.gen(function* () {
    const toolkit = yield* VerifyHeadTools.VerifyHeadToolkit;
    return yield* toolkit.handle("factory_verify_head", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const start = {
  action: "start",
  projectId: "project-shop",
  ref: "feature",
  criteria: 'The screen shows "Spring sale".',
  platforms: ["web"],
  commandId: "cmd-1",
} as const;

it.effect("starts a verification as the caller and reads it back", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const started = yield* call(start).pipe(Effect.provide(handlersWith(calls)));
    const read = yield* call({ action: "status", verificationId: run.verificationId }).pipe(
      Effect.provide(handlersWith(calls)),
    );
    expect(started).toMatchObject({ verificationId: run.verificationId, status: "pending" });
    expect(read).toMatchObject({ status: "verified" });
    expect(calls).toEqual([
      {
        projectId: "project-shop",
        ref: "feature",
        criteria: 'The screen shows "Spring sale".',
        platforms: ["web"],
        commandId: "cmd-1",
        requestedBy: "mcp-client:anduril CLI",
      },
      { verificationId: run.verificationId },
    ]);
  }),
);

it.effect("a caller below full access reads verifications but does not start one", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const layer = handlersWith(calls, { client: supervised });
    expect(yield* call(start).pipe(Effect.provide(layer))).toMatchObject({
      code: "capability_denied",
    });
    expect(
      yield* call({ action: "status", verificationId: run.verificationId }).pipe(
        Effect.provide(layer),
      ),
    ).toMatchObject({ status: "verified" });
    expect(calls).toEqual([{ verificationId: run.verificationId }]);
  }),
);

it.effect("names a missing field and passes refusals through in words", () =>
  Effect.gen(function* () {
    const layer = handlersWith([]);
    expect(
      yield* call({
        action: "start",
        projectId: "project-shop",
        ref: "feature",
        commandId: "c",
      }).pipe(Effect.provide(layer)),
    ).toMatchObject({ code: "invalid_request", message: "This action needs `criteria`." });
    expect(yield* call({ ...start, ref: "missing" }).pipe(Effect.provide(layer))).toMatchObject({
      code: "invalid_request",
      message: '"missing" is not a branch or commit in the project\'s repository.',
    });
  }),
);
