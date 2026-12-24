/**
 * The MCP tool `anduril factory lessons` uses: list builder lessons and approve, reject or
 * withdraw one as a project owner. Only a session the CLI issued on this machine may call it, and
 * no setup grant reaches it: owner decisions about what builders are told are never delegated.
 */
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { BuilderLessonView, FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { BuilderLessons } from "./LessonService.ts";

const FactoryLessonsAction = Schema.Literals(["list", "approve", "reject", "withdraw"]);

const FactoryLessonsTool = Tool.make("factory_lessons", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BuilderLessons,
  ],
  description:
    "A project owner's builder lessons, from the anduril CLI only. Every action takes `projectId` and `ownerId`, the owner's Factory actor id (taken as given and audited as self-declared), and returns lessons. list: every lesson, flagged ones included. approve / reject / withdraw: decide `lessonId`, with `note` saying why. Agents cannot call it.",
  parameters: Schema.Struct({
    action: FactoryLessonsAction,
    projectId: ProjectId,
    ownerId: SteeringAuthorId,
    lessonId: Schema.optional(TrimmedNonEmptyString),
    note: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({ lessons: Schema.Array(BuilderLessonView) }),
})
  .annotate(Tool.Destructive, false)
  // Agents never see it; the handler refuses them too.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const FactoryLessonsToolkit = Toolkit.make(FactoryLessonsTool);

type Params = typeof FactoryLessonsTool.parametersSchema.Type;

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toFailure = (error: FactoryImprovementError) =>
  error.reason === "not_permitted"
    ? denied(error.message)
    : error.reason === "store"
      ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message })
      : invalid(error.message);

/** The owner at a terminal: a CLI session from this machine, never an agent turn or a peer link. */
const localOwner = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.thread === undefined && scope.client?.localOperator === true && !scope.client.linked
      ? Effect.void
      : Effect.fail(
          denied(
            "Only the anduril CLI, run by a project owner in their own terminal, can read or decide builder lessons. Agents and other clients cannot.",
          ),
        ),
  ),
);

const runAction = Effect.fn("FactoryLessonsTools.runAction")(function* (input: Params) {
  const lessons = yield* BuilderLessons;
  const { projectId, ownerId } = input;
  if (input.action === "list") return { lessons: yield* lessons.list({ projectId, ownerId }) };
  if (input.lessonId === undefined || input.note === undefined)
    return yield* invalid(`${input.action} needs \`lessonId\` and \`note\`.`);
  // No sign-in reaches this tool, so the owner id is the caller's word; the audit log says so.
  const target = {
    projectId,
    ownerId,
    lessonId: input.lessonId,
    note: input.note,
    source: "local_cli" as const,
  };
  const lesson =
    input.action === "withdraw"
      ? yield* lessons.withdraw(target)
      : yield* lessons.decide({ ...target, decision: input.action });
  return { lessons: [lesson] };
});

export const handlers = McpToolAccess.toLayer(FactoryLessonsToolkit, {
  factory_lessons: McpToolAccess.writesOwnerWork("decide builder lessons", (input) =>
    localOwner.pipe(
      Effect.andThen(runAction(input)),
      Effect.catchTags({ FactoryImprovementError: (error) => Effect.fail(toFailure(error)) }),
    ),
  ),
});
