import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FactoryAgentSendGate from "./FactoryAgentSendGate.ts";

const threadId = ThreadId.make("thread:agent-send-wiring");

/** Upstream's dispatch with a gate that refuses one command id. */
const layerWith = (dispatched: Array<string>, refused: CommandId) =>
  ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.succeed(FactoryAgentSendGate.FactoryAgentSendGate, {
        guard: (command) => (dispatch) =>
          command.commandId === refused
            ? Effect.fail(
                new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "refused",
                }),
              )
            : dispatch,
        unrecordedAgentMessages: Effect.succeed([]),
      }),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId: ProjectId.make("project:agent-send-wiring"),
              deletedAt: null,
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.commandId);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: { driver: "codex", enabled: true },
        },
      }),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );

it.effect("upstream's dispatch runs the agent-send gate before the orchestrator", () => {
  const dispatched: Array<string> = [];
  const refused = CommandId.make("command:agent-send-wiring:refused");
  const passed = CommandId.make("command:agent-send-wiring:passed");
  const send = (commandId: CommandId) => ({
    type: "message.dispatch" as const,
    commandId,
    threadId,
    messageId: MessageId.make(`message:${commandId}`),
    text: "hello",
    attachments: [],
    dispatchMode: { type: "start_immediately" as const },
    createdBy: "agent" as const,
    creationSource: "mcp" as const,
  });
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(threads.dispatch(send(refused)));
    expect(error._tag).toBe("OrchestratorCommandRejectedError");
    yield* threads.dispatch(send(passed));
    expect(dispatched).toEqual([passed]);
  }).pipe(Effect.provide(layerWith(dispatched, refused)));
});
