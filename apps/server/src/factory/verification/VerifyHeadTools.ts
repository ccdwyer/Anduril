/**
 * The MCP tool an agent or the `anduril factory verify` command uses to verify an existing commit,
 * branch or pull request. Advertised only while Factory is on.
 */
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryVerifyHeadPlatform,
  FactoryVerifyHeadRun,
} from "@t3tools/contracts/factoryExecution";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ExecutionRpcGateway } from "../execution/ExecutionRpcGateway.ts";

const VerifyHeadTool = Tool.make("factory_verify_head", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ExecutionRpcGateway,
  ],
  description:
    "Run a Factory project's verifiers on an existing commit, branch or pull request, the way a builder's candidate is verified. start: `projectId`, `ref` (a commit id, a branch, or pr:N), `criteria` (one per line, e.g. 'The screen shows \"Welcome\".'; a leading [ios], [android] or [web] limits a line to one platform), optional `platforms`, and `commandId` (same id, same run). It returns at once with status pending; status: `verificationId` reads the verdicts until the status is verified, failed or blocked.",
  parameters: Schema.Struct({
    action: Schema.Literals(["start", "status"]),
    projectId: Schema.optional(ProjectId),
    ref: Schema.optional(Schema.String),
    criteria: Schema.optional(Schema.String),
    platforms: Schema.optional(Schema.Array(FactoryVerifyHeadPlatform)),
    commandId: Schema.optional(Schema.String),
    verificationId: Schema.optional(Schema.String),
  }),
  success: FactoryVerifyHeadRun,
}).annotate(Tool.Destructive, false);

export const VerifyHeadToolkit = Toolkit.make(VerifyHeadTool);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const required = <A>(value: A | undefined, name: string) =>
  value === undefined || (typeof value === "string" && value.trim() === "")
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);
const refused = (error: { readonly message: string }) => invalid(error.message);

/** Who asked, for the run's record: an agent's thread or an outside client's label. */
const requester = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope) =>
    scope.thread !== undefined
      ? `agent:${scope.thread.threadId}`
      : `mcp-client:${scope.client?.label ?? "unknown"}`,
  ),
);

export const handlers = McpToolAccess.toLayer(VerifyHeadToolkit, {
  factory_verify_head: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const verificationId = yield* required(input.verificationId, "verificationId");
        const gateway = yield* ExecutionRpcGateway;
        return yield* gateway
          .getVerifyHeadForOwner({ verificationId })
          .pipe(Effect.mapError(refused));
      }),
    ),
    // Verification builds and runs the project's own code, as the owner's work does.
    McpToolAccess.writesOwnerWork("verify a head", (input) =>
      Effect.gen(function* () {
        const projectId = yield* required(input.projectId, "projectId");
        const ref = yield* required(input.ref, "ref");
        const criteria = yield* required(input.criteria, "criteria");
        const commandId = yield* required(input.commandId, "commandId");
        const gateway = yield* ExecutionRpcGateway;
        return yield* gateway
          .verifyHeadForOwner({
            projectId,
            ref,
            criteria,
            commandId,
            requestedBy: yield* requester,
            ...(input.platforms ? { platforms: input.platforms } : {}),
          })
          .pipe(Effect.mapError(refused));
      }),
    ),
  ),
});

/** The registration, or nothing while Factory is off. */
export const whenFactoryEnabled = <E, R>(registration: Layer.Layer<never, E, R>) =>
  Layer.unwrap(
    Config.Boolean("T3CODE_FACTORY").pipe(
      Config.withDefault(false),
      Effect.orElseSucceed(() => false),
      Effect.map((on): Layer.Layer<never, E, R> => (on ? registration : Layer.empty)),
    ),
  );
