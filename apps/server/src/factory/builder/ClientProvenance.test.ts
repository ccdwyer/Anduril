import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  OrchestrationV2CreationSource,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import {
  checkClientProvenance,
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

  it.effect("leaves stock servers alone", () =>
    checkClientProvenance(message({ creationSource: "server" })).pipe(withConfig({})),
  );
});
