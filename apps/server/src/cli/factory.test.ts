import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { FactoryVerifyHeadRun } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { factoryCommand } from "./factory.ts";
import { ThreadToolSessionConnector } from "./thread.ts";

const PROJECT_ID = "project-shop";
const CRITERIA = 'The page shows "Free shipping"\n[ios] The screen shows "Cart"\n';

const makeRun = (status: FactoryVerifyHeadRun["status"]) => ({
  verificationId: "verify-head:1",
  origin: "verify_head",
  projectId: PROJECT_ID,
  requestId: "verify-head:1",
  runId: "verify-head:1",
  ref: "feature/banner",
  refKind: "branch",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  pullRequestUrl: null,
  platforms: ["web"],
  requestedBy: "mcp-client:anduril factory verify",
  requestedVia: "mcp",
  createdAtMs: 1,
  status,
  detail: status === "blocked" ? "No web verifier answered." : null,
  criteria: [
    {
      criterionId: "crit-1",
      requestId: "verify-head:1",
      intentRevision: 1,
      platform: "web",
      title: "Banner",
      expectationText: 'The page shows "Free shipping"',
      textSha256: "c".repeat(64),
      scopeStepIds: ["verify-head"],
      createdAtMs: 1,
    },
  ],
  verdicts:
    status === "pending" || status === "running"
      ? []
      : [
          {
            verdictId: "verdict-1",
            criterionId: "crit-1",
            requestId: "verify-head:1",
            runId: "verify-head:1",
            attemptId: "attempt-1",
            intentRevision: 1,
            pluginName: "web-verifier",
            pluginVersion: "1.0.0",
            verdict: status === "verified" ? "pass" : status === "failed" ? "fail" : "blocked",
            executed: status !== "blocked",
            expectedSummary: 'Shows "Free shipping"',
            observedSummary: status === "failed" ? 'Shows "Shipping: $5"' : "",
            blockedCause: status === "blocked" ? "driver_unavailable" : null,
            waiver: null,
            artifactIds: [],
            recordedAtMs: 2,
            invalidatedAtMs: null,
            invalidatedByCommandId: null,
            valid: true,
          },
        ],
  acceptance: null,
  warnings: status === "running" ? ['Line 3 is outside the criteria grammar: "Looks nice"'] : [],
});

/** Answers the project list and `factory_verify_head`: start with `started`, status with `polled`. */
const serving =
  (
    started: FactoryVerifyHeadRun["status"],
    polled: FactoryVerifyHeadRun["status"] = started,
  ): McpToolSession["call"] =>
  (tool, input) => {
    if (tool === "t3_project_list")
      return Effect.succeed({
        structuredContent: {
          projects: [{ id: PROJECT_ID, title: "Shop", workspaceRoot: "/Users/dev/shop" }],
          nextCursor: null,
        },
      });
    return Effect.succeed({
      structuredContent: makeRun(input.action === "start" ? started : polled),
    });
  };

/** Runs `anduril factory <args>` against a live-looking server; `poll` moves the clock past one poll wait. */
const runCli = (
  args: (baseDir: string) => ReadonlyArray<string>,
  call: McpToolSession["call"],
  options: { readonly stdin?: string; readonly poll?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "anduril-factory-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    yield* fs.writeFileString(path.join(baseDir, "criteria.txt"), CRITERIA);
    const calls: Array<{ tool: string; input: Readonly<Record<string, unknown>> }> = [];
    const started = yield* Deferred.make<void>();
    const fiber = yield* Command.runWith(factoryCommand, { version: "0.0.0" })([
      ...args(baseDir),
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool, input) => {
            calls.push({ tool, input });
            return call(tool, input).pipe(
              Effect.tap(() =>
                input.action === "start" ? Deferred.succeed(started, undefined) : Effect.void,
              ),
            );
          },
        }),
      ),
      options.stdin === undefined ? (effect) => effect : provideStdin(options.stdin),
      Effect.flip,
      Effect.map((error) => ({ error })),
      Effect.orElseSucceed(() => ({ error: undefined })),
      Effect.forkChild,
    );
    if (options.poll) {
      // The start answer is synchronous, so the command is in its poll wait once it has one.
      yield* Deferred.await(started);
      yield* TestClock.adjust("3 seconds");
    }
    const { error } = yield* Fiber.join(fiber);
    return {
      error,
      calls: calls.filter((entry) => entry.tool === "factory_verify_head").map((e) => e.input),
      lines: yield* TestConsole.logLines,
      errors: yield* TestConsole.errorLines,
    };
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

const provideStdin =
  (text: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provide(effect, Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(text)) }));

it.effect("verify starts a run with the criteria file and each --platform, then waits for it", () =>
  Effect.gen(function* () {
    const { error, calls, lines, errors } = yield* runCli(
      (baseDir) => [
        "verify",
        "--project",
        PROJECT_ID,
        "--ref",
        "feature/banner",
        "--criteria",
        `${baseDir}/criteria.txt`,
        "--platform",
        "web",
        "--platform",
        "ios",
        "--wait",
      ],
      serving("running", "verified"),
      { poll: true },
    );
    assert.isUndefined(error);
    const [start, ...polls] = calls;
    assert.deepInclude(start, {
      action: "start",
      projectId: PROJECT_ID,
      ref: "feature/banner",
      criteria: CRITERIA,
      platforms: ["web", "ios"],
    });
    assert.isString(start?.commandId);
    assert.deepStrictEqual(polls, [{ action: "status", verificationId: "verify-head:1" }]);
    assert.include(lines.join("\n"), "verified");
    assert.include(lines.join("\n"), 'pass     web      The page shows "Free shipping"');
    // The grammar warning comes from the start answer and survives the polls.
    assert.include(errors, 'warning: Line 3 is outside the criteria grammar: "Looks nice"');
  }),
);

it.effect("verify --wait exits 1 when a check failed and 2 when verification was blocked", () =>
  Effect.gen(function* () {
    const failed = yield* runCli(
      (baseDir) => [
        "verify",
        "--project",
        PROJECT_ID,
        "--ref",
        "pr:7",
        "--criteria",
        `${baseDir}/criteria.txt`,
        "--wait",
      ],
      serving("failed"),
    );
    assert.strictEqual(failed.error?._tag, "FactoryVerifyNotVerifiedError");
    assert.include(failed.lines.join("\n"), 'Shows "Shipping: $5"');
    assert.notProperty(failed.calls[0], "platforms");

    const blocked = yield* runCli(
      (baseDir) => [
        "verify",
        "--project",
        PROJECT_ID,
        "--ref",
        "pr:7",
        "--criteria",
        `${baseDir}/criteria.txt`,
        "--wait",
      ],
      serving("blocked"),
    );
    assert.strictEqual(blocked.error?._tag, "FactoryVerifyNotVerifiedError");
    assert.include(blocked.errors, "Verification blocked: No web verifier answered.");

    const exitCodes = [failed.error, blocked.error].map((error) =>
      error !== undefined && Runtime.errorExitCode in error ? error[Runtime.errorExitCode] : 0,
    );
    assert.deepStrictEqual(exitCodes, [1, 2]);
  }),
);

it.effect("verify reads criteria from stdin, and without --wait returns as soon as it starts", () =>
  Effect.gen(function* () {
    const { error, calls, lines } = yield* runCli(
      () => ["verify", "--project", PROJECT_ID, "--ref", "main", "--criteria", "-", "--json"],
      serving("running", "failed"),
      { stdin: CRITERIA },
    );
    assert.isUndefined(error);
    assert.deepStrictEqual(
      calls.map((input) => input.action),
      ["start"],
    );
    assert.strictEqual(calls[0]?.criteria, CRITERIA);
    assert.strictEqual(JSON.parse(lines.join("\n")).status, "running");
  }),
);

it.effect("verification --id shows a run's verdicts", () =>
  Effect.gen(function* () {
    const { error, calls, lines } = yield* runCli(
      () => ["verification", "--id", "verify-head:1"],
      serving("failed"),
    );
    assert.isUndefined(error);
    assert.deepStrictEqual(calls, [{ action: "status", verificationId: "verify-head:1" }]);
    assert.include(lines.join("\n"), 'FAIL     web      The page shows "Free shipping"');
  }),
);
