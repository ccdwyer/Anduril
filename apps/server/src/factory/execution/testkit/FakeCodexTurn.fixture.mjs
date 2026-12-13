#!/usr/bin/env node
// Test-only Codex app-server: each turn ends as $FAKE_CODEX_TURN says, with no provider. See README.md.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const model = process.env.FAKE_CODEX_MODEL ?? "gpt-5.4";
const version = "0.156.1";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli " + version + "\n");
  process.exit(0);
}
const control = () => {
  const path = process.env.FAKE_CODEX_TURN;
  if (!path || !NodeFS.existsSync(path)) return {};
  return JSON.parse(NodeFS.readFileSync(path, "utf8"));
};
const seconds = () => Math.floor(Date.now() / 1000);
const held = new Map();
const thread = (id, cwd) => ({
  id,
  sessionId: id,
  projectId: null,
  forkedFromId: null,
  preview: "",
  ephemeral: false,
  modelProvider: "openai",
  createdAt: seconds(),
  updatedAt: seconds(),
  status: { type: "idle" },
  path: NodePath.join(process.env.HOME ?? "/tmp", "fake-codex.jsonl"),
  cwd,
  cliVersion: version,
  source: "vscode",
  threadSource: null,
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
});
const finish = (threadId, turn, status, error) => {
  held.delete(turn.id);
  send({
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        ...turn,
        status,
        error: error === undefined ? null : { message: error },
        completedAt: seconds(),
      },
    },
  });
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      reply({
        userAgent: "codex/" + version,
        codexHome: process.env.HOME,
        platformFamily: "unix",
        platformOs: "macos",
      });
      break;
    case "account/read":
      reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
      break;
    case "model/list":
      reply({
        data: [
          {
            id: model,
            model,
            displayName: model,
            description: "Fake turn fixture",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [],
          },
        ],
        nextCursor: null,
      });
      break;
    case "skills/list":
      reply({ data: [] });
      break;
    case "config/read":
      reply({ config: {}, origins: {} });
      break;
    case "thread/name/set":
      reply({});
      break;
    case "thread/start":
    case "thread/resume": {
      const threadId = params.threadId ?? NodeCrypto.randomUUID();
      reply({
        thread: thread(threadId, params.cwd),
        model,
        modelProvider: "openai",
        serviceTier: null,
        cwd: params.cwd,
        instructionSources: [],
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
        reasoningEffort: "medium",
      });
      break;
    }
    case "turn/start": {
      const { threadId } = params;
      const { outcome = "complete", text = "{}", error, usage = {}, holdMs = 0 } = control();
      const turn = {
        id: NodeCrypto.randomUUID(),
        items: [],
        itemsView: "notLoaded",
        status: "inProgress",
        error: null,
        startedAt: seconds(),
        completedAt: null,
        durationMs: null,
      };
      reply({ turn });
      send({ method: "turn/started", params: { threadId, turn } });
      const tokens = {
        inputTokens: usage.inputTokens ?? 20,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 12,
        reasoningOutputTokens: 0,
      };
      const total = { ...tokens, totalTokens: tokens.inputTokens + tokens.outputTokens };
      send({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId: turn.id,
          tokenUsage: { total, last: total, modelContextWindow: 8192 },
        },
      });
      const end = () => {
        if (!held.has(turn.id)) return;
        if (outcome === "fail")
          return finish(threadId, turn, "failed", error ?? "Fake turn failed.");
        if (outcome === "interrupt") return finish(threadId, turn, "interrupted");
        send({
          method: "item/completed",
          params: {
            threadId,
            turnId: turn.id,
            completedAtMs: Date.now(),
            item: {
              type: "agentMessage",
              id: NodeCrypto.randomUUID(),
              text,
              phase: "final_answer",
              memoryCitation: null,
            },
          },
        });
        finish(threadId, turn, "completed");
      };
      held.set(turn.id, threadId);
      setTimeout(end, holdMs);
      break;
    }
    case "turn/interrupt": {
      reply({});
      const threadId = held.get(params.turnId);
      if (threadId !== undefined) {
        finish(
          threadId,
          {
            id: params.turnId,
            items: [],
            itemsView: "notLoaded",
            startedAt: null,
            durationMs: null,
          },
          "interrupted",
        );
      }
      break;
    }
    default:
      send({ id, error: { code: -32601, message: "Unimplemented fixture method " + method } });
  }
}
