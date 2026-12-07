import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  OrchestrationV2CreationSource,
  type OrchestrationV2ThreadLaunchInput,
  ProjectId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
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
} from "./ClientProvenance.ts";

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

  // Sol S1: the mobile app saves an edit with the task's stored source, which may be `mcp`.
  it.effect("lets an edit repeat its task's stored source, and nothing else", () =>
    Effect.gen(function* () {
      const id = ScheduledTaskId.make("scheduled-task:mcp");
      const stored = (taskId: ScheduledTaskId) =>
        Effect.succeed(taskId === id ? ("mcp" as const) : undefined);
      const edit = (fields: Partial<Record<string, unknown>>) =>
        ({ title: "Nightly", ...fields }) as unknown as ScheduledTaskUpsertInput;
      yield* checkClientScheduledTaskProvenance(
        edit({ id, requireExisting: true, creationSource: "mcp" }),
        stored,
      );
      for (const forged of [
        edit({ id, requireExisting: true, creationSource: "server" }),
        // Sol S5: without requireExisting the save could recreate a task deleted meanwhile.
        edit({ id, creationSource: "mcp" }),
        edit({
          id: ScheduledTaskId.make("scheduled-task:web"),
          requireExisting: true,
          creationSource: "mcp",
        }),
        edit({ creationSource: "mcp" }),
      ]) {
        const refused = yield* Effect.result(checkClientScheduledTaskProvenance(forged, stored));
        assert.isTrue(Result.isFailure(refused) && refused.failure._tag === "ScheduledTaskError");
      }
    }).pipe(withConfig({ T3CODE_FACTORY: true })),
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
