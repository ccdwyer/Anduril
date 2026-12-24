import { assert, describe, it } from "@effect/vitest";

import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { classifyCommand, mapUpstreamEvent, sanitizeCommand } from "./FactoryEventMapping.ts";

describe("FactoryEventMapping labels (B1-2)", () => {
  it("shows only allowlisted program and subcommand words", () => {
    assert.strictEqual(sanitizeCommand("vp test run --reporter=dot"), "vp test run");
    assert.strictEqual(sanitizeCommand("/usr/local/bin/pnpm install"), "pnpm install");
    assert.strictEqual(sanitizeCommand("FOO=bar npm run build"), "command");
    assert.strictEqual(sanitizeCommand('git commit -m "private text"'), "git commit");
    assert.strictEqual(sanitizeCommand("curl --header $HDR https://x"), "curl");
    assert.strictEqual(sanitizeCommand("deploy --token abc"), "command");
    assert.strictEqual(sanitizeCommand("npm run my-private-script"), "npm run");
    assert.strictEqual(sanitizeCommand("tsc -b && vp lint"), "tsc");
    assert.strictEqual(sanitizeCommand("echo one\necho two"), "echo");
    // A short unquoted value is dropped like any other argument, even one that looks like a
    // subcommand of another program.
    assert.strictEqual(sanitizeCommand("echo hunter2"), "echo");
    assert.strictEqual(sanitizeCommand("echo status"), "echo");
    assert.strictEqual(sanitizeCommand("curl --oauth2-bearer checkout"), "curl");
    assert.strictEqual(sanitizeCommand("git -C checkout status"), "git");
    assert.strictEqual(sanitizeCommand("xcodebuild -scheme App test"), "xcodebuild");
    // Codex wraps every command in a login shell (B1-19 pilot): the label names the inner one.
    assert.strictEqual(sanitizeCommand("/bin/zsh -lc 'npm run build'"), "npm run build");
    assert.strictEqual(sanitizeCommand('/bin/bash -c "git status --short"'), "git status");
    assert.strictEqual(sanitizeCommand("/bin/zsh -lc \"pwd && rg --files -g 'x'\""), "command");
    assert.strictEqual(sanitizeCommand("/bin/zsh -lc 'cat <<EOF\nsecret\nEOF'"), "cat");
    // Text after the closing quote is the shell's $0 and arguments, never the command.
    assert.strictEqual(sanitizeCommand("sh -c ''/tmp/git status"), "command");
    assert.strictEqual(sanitizeCommand("sh -c 'npm test' git status"), "command");
    assert.strictEqual(sanitizeCommand("sh -c 'npm test"), "command");
    // An escaped double quote does not close the operand.
    assert.strictEqual(sanitizeCommand('/bin/zsh -lc "git status -- \\"src/a b\\""'), "git status");
    assert.strictEqual(sanitizeCommand('/bin/zsh -lc "git status \\"'), "command");
    // A newline ends the shell's command line, so what follows is not its operand.
    assert.strictEqual(sanitizeCommand('/bin/zsh\n-lc "git status"'), "command");
  });

  it("classifies commands into the frozen wait classes", () => {
    assert.strictEqual(classifyCommand("vp test run"), "test_run");
    assert.strictEqual(classifyCommand("pnpm vitest run src"), "test_run");
    assert.strictEqual(classifyCommand("xcodebuild -scheme App test"), "test_run");
    assert.strictEqual(classifyCommand("xcodebuild -scheme App build"), "build_link");
    assert.strictEqual(classifyCommand("vp lint"), "lint");
    assert.strictEqual(classifyCommand("pnpm install"), "dependency_install");
    assert.strictEqual(classifyCommand("pod install"), "dependency_install");
    assert.strictEqual(classifyCommand("ls -la"), "tool");
    assert.strictEqual(classifyCommand("echo 'npm install'"), "tool");
    assert.strictEqual(classifyCommand("git diff -- test/vitest.ts"), "tool");
    assert.strictEqual(classifyCommand("cat README && npm run build"), "tool");
    assert.strictEqual(classifyCommand("/bin/zsh -lc 'vp test run --grep make'"), "test_run");
  });

  it("keeps provider titles, tool names and file paths out of the progress feed", () => {
    for (const type of ["dynamic_tool", "file_change"]) {
      const ops = mapUpstreamEvent({
        event: {
          type: "turn-item.updated",
          threadId: "t",
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: "i",
            type,
            threadId: "t",
            providerTurnId: "p",
            status: "completed",
            title: "private title",
            toolName: "private tool",
            fileName: "C:\\private\\secret.txt",
            updatedAt: DateTime.makeUnsafe(0),
          },
        },
      } as unknown as OrchestrationV2StoredEvent);
      assert.isNotEmpty(ops);
      assert.notInclude(JSON.stringify(ops), "private");
      assert.notInclude(JSON.stringify(ops), "secret");
    }
  });

  it("closes a command that exits non-zero as a failure with its signature", () => {
    const ops = mapUpstreamEvent({
      sequence: 1,
      commandId: null,
      event: {
        type: "turn-item.updated",
        threadId: "t",
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: "i",
          threadId: "t",
          providerTurnId: "p",
          type: "command_execution",
          status: "completed",
          input: "vp test run",
          exitCode: 1,
          updatedAt: DateTime.makeUnsafe(0),
        },
      },
    } as unknown as OrchestrationV2StoredEvent);
    assert.deepStrictEqual(
      ops.map((op) => (op.op === "event" ? [op.kind, op.label, op.payload] : op.op)) as unknown[],
      [
        [
          "wait_closed",
          "vp test run",
          {
            type: "wait_closed",
            waitId: "item:i",
            outcome: "failed",
            failureSignature: "test_run:vp test run exit 1",
          },
        ],
        ["action", "vp test run failed", { type: "action", itemKind: "command_execution" }],
      ],
    );
    // The wait carries the trimmed command for the ingestor to key; the action does not.
    assert.deepStrictEqual(
      ops.map((op) => (op.op === "event" ? op.command : undefined)),
      ["vp test run", undefined],
    );
  });
});
