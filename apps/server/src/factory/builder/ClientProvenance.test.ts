import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Command,
  OrchestrationV2CreationSource,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import {
  checkClientLaunchProvenance,
  checkClientProvenance,
  checkClientScheduledTaskProvenance,
  CLIENT_CREATION_SOURCES,
  clientProvenanceRefusal,
  clientScheduledTasks,
} from "./ClientProvenance.ts";
import {
  type ScheduledTaskService,
  scheduledTaskIdForCommand,
} from "../../scheduledTasks/ScheduledTaskService.ts";

const message = (fields: Partial<Record<string, unknown>> = {}): OrchestrationV2Command =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make("command:provenance"),
    threadId: ThreadId.make("thread:provenance"),
    messageId: MessageId.make("message:provenance"),
    text: "Continue.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...fields,
  }) as unknown as OrchestrationV2Command;

const noStored = () => Effect.undefined;

const withConfig = (values: Record<string, unknown>) =>
  Effect.provide(Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(values)));

describe("factory client provenance (Fable 2026-12-06 17:41 UTC)", () => {
  // Point 2: a source upstream adds is refused until it is listed here on purpose.
  it("lists every upstream creation source, and allows only web and mobile", () => {
    assert.deepStrictEqual(
      Object.keys(CLIENT_CREATION_SOURCES).toSorted(),
      [...OrchestrationV2CreationSource.literals].toSorted(),
    );
    assert.deepStrictEqual(
      Object.entries(CLIENT_CREATION_SOURCES)
        .filter(([, allowed]) => allowed)
        .map(([source]) => source)
        .toSorted(),
      ["mobile", "web"],
    );
  });

  it("accepts a person's sources and none, and refuses every other one", () => {
    assert.isUndefined(clientProvenanceRefusal(message()));
    for (const source of OrchestrationV2CreationSource.literals) {
      const refusal = clientProvenanceRefusal(message({ creationSource: source }));
      assert.equal(refusal === undefined, source === "web" || source === "mobile", source);
    }
    assert.isDefined(clientProvenanceRefusal(message({ creationSource: "constructor" })));
  });

  it("refuses a scheduled task named by a client", () => {
    const scheduledTaskId = ScheduledTaskId.make("scheduled-task:forged");
    assert.isDefined(clientProvenanceRefusal(message({ creationSource: "web", scheduledTaskId })));
    assert.isDefined(
      clientProvenanceRefusal({
        type: "thread.create",
        commandId: CommandId.make("command:create"),
        threadId: ThreadId.make("thread:create"),
        initialMessage: { scheduledTaskId },
      } as unknown as OrchestrationV2Command),
    );
  });

  it.effect("refuses on the dispatch path with the factory on, whether or not a request runs", () =>
    Effect.gen(function* () {
      const forged = message({ creationSource: "server" });
      const refused = yield* Effect.result(checkClientProvenance(forged));
      assert.isTrue(
        Result.isFailure(refused) && refused.failure._tag === "OrchestrationV2DispatchCommandError",
      );
      yield* checkClientProvenance(message({ creationSource: "mobile" }));
    }).pipe(withConfig({ T3CODE_FACTORY: true })),
  );

  // The other two client entry points that name a provenance (ws.ts launchThread, scheduledTasksUpsert).
  it.effect("holds a client's thread launch and scheduled task to the same allowlist", () =>
    Effect.gen(function* () {
      const launch = (fields: Partial<Record<string, unknown>>) =>
        ({
          commandId: CommandId.make("command:launch"),
          projectId: ProjectId.make("project:provenance"),
          ...fields,
        }) as unknown as OrchestrationV2ThreadLaunchInput;
      const task = (fields: Partial<Record<string, unknown>>) =>
        ({ title: "Nightly", ...fields }) as unknown as ScheduledTaskUpsertInput;
      for (const source of OrchestrationV2CreationSource.literals) {
        const allowed = source === "web" || source === "mobile";
        const launched = yield* Effect.result(
          checkClientLaunchProvenance(launch({ creationSource: source })),
        );
        assert.equal(Result.isSuccess(launched), allowed, `launch ${source}`);
        if (!allowed) {
          assert.isTrue(
            Result.isFailure(launched) &&
              launched.failure._tag === "OrchestrationV2ThreadLaunchError",
          );
        }
        const scheduled = yield* Effect.result(
          checkClientScheduledTaskProvenance(task({ creationSource: source }), noStored),
        );
        assert.equal(Result.isSuccess(scheduled), allowed, `task ${source}`);
      }
      yield* checkClientLaunchProvenance(launch({}));
      yield* checkClientScheduledTaskProvenance(task({ createdBy: "user" }), noStored);
      for (const createdBy of ["agent", "system"]) {
        const refused = yield* Effect.result(
          checkClientScheduledTaskProvenance(task({ createdBy }), noStored),
        );
        assert.isTrue(
          Result.isFailure(refused) && refused.failure._tag === "ScheduledTaskError",
          createdBy,
        );
      }
    }).pipe(withConfig({ T3CODE_FACTORY: true })),
  );

  // Fable 2026-12-07 20:54 UTC: the S1 echo exception is withdrawn. A client cannot edit a task an
  // agent made, but can still pause or delete it.
  const agentTask = ScheduledTaskId.make("scheduled-task:agent");
  const mcpTask = ScheduledTaskId.make("scheduled-task:mcp");
  const ownTask = ScheduledTaskId.make("scheduled-task:own");
  // An agent's task saved with a command id, which a client's save can name instead of the task id.
  const agentCommand = CommandId.make("command:agent-schedule");
  const storedTasks = [
    { id: scheduledTaskIdForCommand(agentCommand), createdBy: "agent", creationSource: "mcp" },
    { id: agentTask, createdBy: "agent", creationSource: "web" },
    { id: mcpTask, createdBy: "user", creationSource: "mcp" },
    { id: ownTask, createdBy: "user", creationSource: "mobile" },
  ] as unknown as ReadonlyArray<ScheduledTask>;
  const calls: Array<string> = [];
  const service = clientScheduledTasks({
    list: () => Effect.succeed({ tasks: storedTasks }),
    upsert: (input: ScheduledTaskUpsertInput) => {
      calls.push(`upsert ${input.id}`);
      return Effect.succeed({});
    },
    setEnabled: (input: { id: ScheduledTaskId }) => {
      calls.push(`setEnabled ${input.id}`);
      return Effect.succeed({});
    },
    delete: (input: { id: ScheduledTaskId }) => {
      calls.push(`delete ${input.id}`);
      return Effect.succeed({});
    },
  } as unknown as ScheduledTaskService["Service"]);
  const edit = (id: ScheduledTaskId) =>
    ({ id, requireExisting: true, title: "Nightly" }) as unknown as ScheduledTaskUpsertInput;

  it.effect("refuses a client's edit of a task an agent made, but lets a person stop it", () =>
    Effect.gen(function* () {
      calls.length = 0;
      for (const id of [agentTask, mcpTask]) {
        const refused = yield* Effect.result(service.upsert(edit(id)));
        assert.isTrue(Result.isFailure(refused), id);
        if (Result.isFailure(refused)) {
          assert.equal(refused.failure._tag, "ScheduledTaskError");
          assert.include(refused.failure.message, "created by an agent");
          assert.include(refused.failure.message, "delete it and create a new one");
        }
        // Echoing the stored labels does not help either.
        const echoed = yield* Effect.result(
          service.upsert({
            ...edit(id),
            createdBy: "user",
            creationSource: "mcp",
          } as unknown as ScheduledTaskUpsertInput),
        );
        assert.isTrue(Result.isFailure(echoed), `echo ${id}`);
        yield* service.setEnabled({ id, enabled: false } as never);
        yield* service.delete({ id } as never);
      }
      const byCommand = yield* Effect.result(
        service.upsert({
          commandId: agentCommand,
          title: "Nightly",
        } as unknown as ScheduledTaskUpsertInput),
      );
      assert.isTrue(Result.isFailure(byCommand), "commandId");
      yield* service.upsert(edit(ownTask));
      yield* service.upsert({ title: "New" } as unknown as ScheduledTaskUpsertInput);
      assert.deepStrictEqual(calls, [
        `setEnabled ${agentTask}`,
        `delete ${agentTask}`,
        `setEnabled ${mcpTask}`,
        `delete ${mcpTask}`,
        `upsert ${ownTask}`,
        "upsert undefined",
      ]);
    }).pipe(withConfig({ T3CODE_FACTORY: true })),
  );

  it.effect("lets stock servers edit a task an agent made, as before", () =>
    Effect.gen(function* () {
      calls.length = 0;
      yield* service.upsert(edit(agentTask));
      yield* service.upsert(edit(mcpTask));
      assert.deepStrictEqual(calls, [`upsert ${agentTask}`, `upsert ${mcpTask}`]);
    }).pipe(withConfig({})),
  );

  it.effect("leaves stock servers alone", () =>
    Effect.gen(function* () {
      yield* checkClientProvenance(message({ creationSource: "server" }));
      yield* checkClientLaunchProvenance({
        commandId: CommandId.make("command:launch"),
        projectId: ProjectId.make("project:provenance"),
        creationSource: "server",
      } as unknown as OrchestrationV2ThreadLaunchInput);
      yield* checkClientScheduledTaskProvenance(
        {
          title: "Nightly",
          createdBy: "agent",
          creationSource: "mcp",
        } as unknown as ScheduledTaskUpsertInput,
        noStored,
      );
    }).pipe(withConfig({})),
  );
});
