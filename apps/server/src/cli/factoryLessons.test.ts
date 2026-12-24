import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { factoryCommand } from "./factory.ts";
import { ThreadToolSessionConnector } from "./thread.ts";

const PROJECT_ID = "project-shop";

const lesson = (overrides: Record<string, unknown>) => ({
  lessonId: "lesson:a",
  projectId: PROJECT_ID,
  signature: "verifier a11y icon button label",
  text: "Give every icon-only button an accessible label before handing back.",
  status: "approved",
  proposalId: "proposal-1",
  createdBy: "factory",
  createdAtMs: 1,
  decidedBy: "owner-ada",
  decidedAtMs: 2,
  decisionNote: "Seen twice.",
  flaggedReason: null,
  ...overrides,
});

/** Runs `anduril factory lessons <args>`; records every server connection and tool call. */
const runLessons = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "anduril-lessons-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    let connections = 0;
    const calls: Array<{ tool: string; input: Readonly<Record<string, unknown>> }> = [];
    const error = yield* Command.runWith(factoryCommand, { version: "0.0.0" })([
      "lessons",
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () => {
        connections += 1;
        return Effect.succeed({
          call: (tool, input) => {
            calls.push({ tool, input });
            return Effect.succeed({
              structuredContent:
                tool === "t3_project_list"
                  ? {
                      projects: [
                        { id: PROJECT_ID, title: "Shop", workspaceRoot: "/Users/dev/shop" },
                      ],
                      nextCursor: null,
                    }
                  : {
                      lessons:
                        input.action === "list"
                          ? [
                              lesson({}),
                              lesson({
                                lessonId: "lesson:b",
                                status: "flagged",
                                flaggedReason: "The failure came back in 2 independent runs.",
                              }),
                            ]
                          : [lesson({ status: "rejected", decisionNote: input.note })],
                    },
            });
          },
        });
      }),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return {
      error,
      connections,
      calls: calls.filter((entry) => entry.tool !== "t3_project_list"),
      lines: yield* TestConsole.logLines,
    };
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, env),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

it.effect.each([
  { CLAUDECODE: "1" },
  { T3CODE_THREAD_ID: "thread-builder" },
  { ANDURIL_AGENT_SHELL: "CODEX_THREAD_ID" },
])("every lessons command refuses an agent's shell before reaching the server (%o)", (env) =>
  Effect.gen(function* () {
    for (const args of [
      ["list", "--owner", "owner-ada"],
      ["approve", "--owner", "owner-ada", "--lesson", "lesson:a", "--note", "Seen twice."],
      ["reject", "--owner", "owner-ada", "--lesson", "lesson:a", "--note", "Too broad."],
      ["withdraw", "--owner", "owner-ada", "--lesson", "lesson:a", "--note", "Stale."],
    ]) {
      const run = yield* runLessons(args, env);
      assert.strictEqual(run.error?._tag, "ThreadUsageError");
      assert.include(String(run.error?.message), "cannot run inside an agent's shell");
      assert.strictEqual(run.connections, 0);
    }
  }),
);

it.effect("list shows flagged lessons with the reason; reject sends the owner and note", () =>
  Effect.gen(function* () {
    const list = yield* runLessons(["list", "--project", PROJECT_ID, "--owner", "owner-ada"]);
    assert.isUndefined(list.error);
    assert.deepStrictEqual(list.calls, [
      {
        tool: "factory_lessons",
        input: { action: "list", projectId: PROJECT_ID, ownerId: "owner-ada" },
      },
    ]);
    const printed = list.lines.join("\n");
    assert.include(printed, "approved  lesson:a");
    assert.include(printed, "flagged   lesson:b");
    assert.include(printed, "flagged: The failure came back in 2 independent runs.");

    const reject = yield* runLessons([
      "reject",
      "--project",
      PROJECT_ID,
      "--owner",
      "owner-ada",
      "--lesson",
      "lesson:a",
      "--note",
      "Too broad.",
    ]);
    assert.isUndefined(reject.error);
    assert.deepStrictEqual(reject.calls[0]?.input, {
      action: "reject",
      projectId: PROJECT_ID,
      ownerId: "owner-ada",
      lessonId: "lesson:a",
      note: "Too broad.",
    });
    assert.include(reject.lines.join("\n"), "owner-ada: Too broad.");
  }),
);
