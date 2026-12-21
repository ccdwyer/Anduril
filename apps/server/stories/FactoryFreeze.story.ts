import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const mode = (to: "open" | "drain" | "freeze") =>
  Story.database(
    `Factory is set to ${to}`,
    (
      sql,
    ) => sql`INSERT INTO factory_steering_control_changes (mode, previous_mode, set_by, role, set_at, reason)
      VALUES (${to}, 'open', 'environment-owner', 'owner', '2026-12-21', 'story')`,
  );

const waits = (threadId: ThreadId, reasons: ReadonlyArray<string | undefined>) =>
  Story.projection(threadId, (p) =>
    assert.deepEqual(
      p.runs.filter((run) => run.status === "queued").map((run) => run.queueHeldReason),
      [...reasons],
    ),
  );

/** A chat opened under a drain is an ordinary one: Factory does not run it. */
const kinds = [
  ["a person's own Factory chat", "open"],
  ["an ordinary chat", "drain"],
] as const;

const commandFinished = {
  createdBy: "agent",
  creationSource: "server",
  notification: { source: { kind: "command" }, outcome: "completed", summary: "Command finished" },
} as const;

/** Two helpers work on; the turn that started them is over. A story fails on any extra turn. */
const twoHelpers = (parent: ThreadId, first: ThreadId, second: ThreadId) => [
  Story.runningTurn(parent, "delegate"),
  Story.when(Thread.delegate(parent, "review diff", { as: first })),
  Story.turnStarts(first, /review diff/),
  Story.when(Thread.delegate(parent, "check tests", { as: second })),
  Story.turnStarts(second, /check tests/),
  Story.emit(Provider.turnCompleted(parent)),
];

describe("Spec: a Factory freeze holds what nobody typed", () => {
  it.effect("brings a finished helper's result to a person's own Factory chat, once", () => {
    const [parent, child] = [Thread.ref("own"), Thread.ref("own-child")];
    const next = Thread.ref("own-next");
    return Story.make({ name: "own", factory: true })(
      Story.runningTurn(parent, "delegate"),
      Story.when(Thread.delegate(parent, "review diff", { as: child })),
      Story.turnStarts(child, /review diff/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "FOUND")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FOUND/),
      // The turn a result starts may hand out work of its own.
      Story.when(Thread.delegate(parent, "fix it", { as: next })),
      Story.turnStarts(next, /fix it/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(next, "FIXED")),
      Story.emit(Provider.turnCompleted(next)),
      Story.turnStarts(parent, /FIXED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.reconcile("startup"),
      Story.advance("10 minutes"),
      Story.runs(parent, ["completed", "completed", "completed"]),
    );
  });

  it.effect.each(kinds)(
    "holds finished helpers in %s until Resume, which starts one turn for both",
    ([, opened]) => {
      const parent = Thread.ref("held");
      const [first, second] = [Thread.ref("held-first"), Thread.ref("held-second")];
      return Story.make({ name: "held", factory: true })(
        mode(opened),
        ...twoHelpers(parent, first, second),
        mode("freeze"),
        Story.emit(Provider.assistantMessage(first, "FOUND")),
        Story.emit(Provider.turnCompleted(first)),
        Story.runs(parent, ["completed", "queued:held"]),
        Story.emit(Provider.assistantMessage(second, "GREEN")),
        Story.emit(Provider.turnCompleted(second)),
        waits(parent, ["frozen"]),
        Story.when(Thread.resumeQueue(parent)),
        waits(parent, ["frozen"]),
        Story.reconcile("startup"),
        Story.resumeQueuedRuns(),
        Story.advance("10 minutes"),
        waits(parent, ["frozen"]),
        mode("open"),
        Story.reconcile("startup"),
        Story.resumeQueuedRuns(),
        Story.advance("10 minutes"),
        Story.runs(parent, ["completed", "queued:held"]),
        Story.when(Thread.resumeQueue(parent), Thread.resumeQueue(parent)),
        Story.turnStarts(parent, /FOUND[^]*GREEN/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.resumeQueue(parent)),
        Story.reconcile("startup"),
        Story.advance("10 minutes"),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect.each([
    ["a background command", commandFinished],
    [
      "a pull request watch",
      {
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Checks failed" },
      },
    ],
    [
      "a schedule",
      {
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("nightly"),
      },
    ],
    ["another chat's agent", { createdBy: "agent", creationSource: "mcp" }],
  ] as const)("holds %s in an idle ordinary chat until Resume", ([, from]) => {
    const chat = Thread.ref("automatic");
    return Story.make({ name: "automatic", factory: true })(
      mode("drain"),
      Story.runningTurn(chat, "first"),
      Story.emit(Provider.turnCompleted(chat)),
      mode("freeze"),
      Story.when(Thread.queue(chat, "automatic", from)),
      waits(chat, ["frozen"]),
      mode("open"),
      Story.when(Thread.resumeQueue(chat)),
      Story.turnStarts(chat, /automatic/),
      Story.emit(Provider.turnCompleted(chat)),
      Story.runs(chat, ["completed", "completed"]),
    );
  });

  it.effect("sends what a person typed past a held message, which no newer turn frees", () => {
    const chat = Thread.ref("typed");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return Story.make({ name: "typed", factory: true })(
      mode("drain"),
      Story.runningTurn(chat, "first"),
      Story.when(Thread.queue(chat, "from an agent", agent), Thread.queue(chat, "typed behind")),
      mode("freeze"),
      Story.emit(Provider.turnCompleted(chat)),
      Story.turnStarts(chat, "typed behind"),
      Story.runs(chat, ["completed", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(chat)),
      waits(chat, ["frozen"]),
      Story.when(Thread.send(chat, "typed while idle")),
      Story.turnStarts(chat, "typed while idle"),
      Story.emit(Provider.turnCompleted(chat)),
      waits(chat, ["frozen"]),
      // Once the freeze is over, the end of the chat's next turn sends it.
      mode("open"),
      Story.resumeQueuedRuns(),
      waits(chat, ["frozen"]),
      Story.when(Thread.send(chat, "typed after")),
      Story.turnStarts(chat, "typed after"),
      Story.emit(Provider.turnCompleted(chat)),
      Story.turnStarts(chat, /from an agent/),
      Story.emit(Provider.turnCompleted(chat)),
      Story.runs(chat, ["completed", "completed", "completed", "completed", "completed"]),
    );
  });

  it.effect("keeps the reason on a result whose held neighbour is removed", () => {
    const chat = Thread.ref("neighbour");
    return Story.make({ name: "neighbour", factory: true })(
      mode("drain"),
      Story.runningTurn(chat, "first"),
      Story.when(
        Thread.queue(chat, "from an agent", { createdBy: "agent", creationSource: "mcp" }),
        Thread.queue(chat, "typed behind"),
      ),
      mode("freeze"),
      Story.emit(Provider.turnCompleted(chat)),
      Story.turnStarts(chat, "typed behind"),
      Story.when(Thread.queue(chat, "FOUND", commandFinished)),
      waits(chat, ["frozen", "frozen"]),
      Story.when(Thread.cancelQueued(chat)),
      Story.emit(Provider.turnFailed(chat, { message: "boom" })),
      waits(chat, ["frozen"]),
      mode("open"),
      Story.when(Thread.resumeQueue(chat)),
      Story.turnStarts(chat, /FOUND/),
      Story.emit(Provider.turnCompleted(chat)),
    );
  });

  it.effect("tries a result again after a failed check, but not after a lasting refusal", () => {
    const logged: Array<string> = [];
    const [parent, child] = [Thread.ref("build"), Thread.ref("build-child")];
    const [own, helper] = [Thread.ref("unread"), Thread.ref("unread-child")];
    const start = (chat: ThreadId, as: ThreadId) => [
      Story.runningTurn(chat, "delegate"),
      Story.when(Thread.delegate(chat, "review diff", { as })),
      Story.turnStarts(as, /review diff/),
      Story.emit(Provider.turnCompleted(chat)),
    ];
    const linesOf = (kind: string) => logged.filter((line) => line.endsWith(kind)).length;
    return Story.make({ name: "refused", factory: true })(
      ...start(parent, child),
      ...start(own, helper),
      Story.database(
        "the first chat was started by a build",
        (sql) => sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.createdBy', 'system') WHERE thread_id = ${parent}`,
      ),
      Story.emit(Provider.turnCompleted(child)),
      Story.advance("10 minutes"),
      Story.runs(parent, ["completed"]),
      Story.projection(parent, () => {
        assert.strictEqual(linesOf("delegated-completion-refused"), 1);
        assert.strictEqual(linesOf("dispatch-failed"), 0);
      }),
      Story.database(
        "a chat's origin cannot be read",
        (sql) => sql`ALTER TABLE factory_thread_spawners RENAME TO unreadable`,
      ),
      Story.emit(Provider.assistantMessage(helper, "FOUND")),
      Story.emit(Provider.turnCompleted(helper)),
      Story.advance("10 seconds"),
      Story.runs(own, ["completed"]),
      Story.projection(own, () => assert.isAbove(linesOf("dispatch-failed"), 1)),
      Story.database(
        "it can be read again",
        (sql) => sql`ALTER TABLE unreadable RENAME TO factory_thread_spawners`,
      ),
      Story.advance("10 seconds"),
      Story.turnStarts(own, /FOUND/),
      Story.emit(Provider.turnCompleted(own)),
      Story.advance("10 minutes"),
      Story.runs(own, ["completed", "completed"]),
      Story.projection(own, () => assert.strictEqual(linesOf("delegated-completion-refused"), 1)),
    ).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            logged.push(String(Array.isArray(message) ? message[0] : message));
          }),
        ]),
      ),
    );
  });
});
