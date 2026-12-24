/**
 * § 3.7 fixture: the publish tool an agent in a factory step calls. Advertised only while the
 * fixture's switch is on; `McpHttpServer` registers it through `whenEnabled`.
 */
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { unavailable } from "../../mcp/threadAccess.ts";
import * as FactoryPublishFixture from "./FactoryPublishFixture.ts";
import * as PublishCallBinding from "./PublishCallBinding.ts";

const PublishTool = Tool.make("factory_fixture_publish", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FactoryPublishFixture.FactoryPublishFixture,
  ],
  description:
    "Publish a result to this factory step's test target. A disposable local fixture: it reaches no real service. The factory may refuse or keep it; the result says which.",
  parameters: Schema.Struct({
    title: Schema.String.annotate({ description: "The publication's title." }),
    body: Schema.String.annotate({ description: "The publication's text." }),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["published", "refused", "kept", "duplicate", "not_published"]),
    message: Schema.String,
    effectKey: Schema.optionalKey(Schema.String),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PublishFixtureToolkit = Toolkit.make(PublishTool);

/** What the agent reads back, in a person's words. */
const resultOf = (outcome: FactoryPublishFixture.PublishOutcome) => {
  switch (outcome._tag) {
    case "Disabled":
      return { status: "not_published", message: "Publishing is not available here." } as const;
    case "NotInFactoryStep":
      return {
        status: "not_published",
        message: "This thread is not in a running factory step, so nothing was published.",
      } as const;
    case "Published":
      return {
        status: "published",
        message: `Published as ${outcome.remoteRef}.`,
        effectKey: outcome.effectKey,
      } as const;
    case "Refused":
      return {
        status: "refused",
        message:
          outcome.reason === "hold_active"
            ? "Not published: a correction holds publication on this step until a person resolves it."
            : outcome.reason === "unbound_turn"
              ? `Not published: the factory could not tie this call to the turn that made it (${outcome.unboundCause ?? "unknown"}).`
              : `Not published: the factory refused it (${outcome.reason}).`,
        effectKey: outcome.effectKey,
      } as const;
    case "Kept":
      return {
        status: "kept",
        message:
          "Not published yet: the factory is frozen. It is kept and checked again when the factory reopens.",
        effectKey: outcome.effectKey,
      } as const;
    case "Duplicate":
      return {
        status: "duplicate",
        message: `Already requested from this attempt (${outcome.state ?? "pending"}); not sent again.`,
        effectKey: outcome.effectKey,
      } as const;
    case "KeyConflict":
      return {
        status: "not_published",
        message: "Not published: this key belongs to a different publication.",
        effectKey: outcome.effectKey,
      } as const;
    case "Rejected":
      return {
        status: "not_published",
        message: "Not published: the target refused it.",
        effectKey: outcome.effectKey,
      } as const;
    case "Ambiguous":
      return {
        status: "not_published",
        message: "The target did not answer in time; a person will check whether it was published.",
        effectKey: outcome.effectKey,
      } as const;
  }
};

/**
 * The call id this request's own `params._meta` carries. A stateful session keeps the
 * initialize request's `_meta` on `McpRequestContext`, so only the per-request copy the server
 * client holds is read; a sessionless request carries its own on the context.
 */
export const currentCallId = Effect.withFiber((fiber) => {
  const client = Context.getOrUndefined(fiber.context, McpSchema.McpServerClient);
  const meta =
    client !== undefined
      ? client.requestMetadata
      : Context.getOrUndefined(fiber.context, McpSchema.McpRequestContext)?.requestMetadata;
  return Effect.succeed(PublishCallBinding.callIdOf(meta));
});

export const handlers = McpToolAccess.toLayer(PublishFixtureToolkit, {
  factory_fixture_publish: McpToolAccess.actsAsCaller(({ title, body }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadId = scope.thread?.threadId;
      if (threadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Call this from an agent thread.",
        });
      }
      const fixture = yield* FactoryPublishFixture.FactoryPublishFixture;
      const callId = yield* currentCallId;
      const outcome = yield* fixture
        .publish({ threadId, title, body, callId, harness: scope.thread?.providerInstanceId ?? "" })
        .pipe(Effect.mapError(() => unavailable()));
      return resultOf(outcome);
    }),
  ),
});

/** The registration, or nothing while the fixture's switch is off. */
export const whenEnabled = <E, R>(registration: Layer.Layer<never, E, R>) =>
  Layer.unwrap(
    Effect.map(FactoryPublishFixture.enabled, (on): Layer.Layer<never, E, R> =>
      on ? registration : Layer.empty,
    ),
  );
