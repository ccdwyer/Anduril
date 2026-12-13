import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { runCodexReview } from "./codex-review.mjs";

const hash = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const failure = { ok: false, exitCode: null, outputSha256: hash("") };
const response = "Reviewed ✓";
const message = { type: "item.completed", item: { type: "agent_message", text: response } };
const complete = {
  type: "turn.completed",
  usage: { input_tokens: 100, output_tokens: 12, cached_input_tokens: 5 },
};
async function fixture(t) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-codex-"));
  t.onTestFinished(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  const executable = NodePath.join(dir, "codex.mjs");
  const repo = NodePath.join(dir, "repo");
  const codexHome = NodePath.join(dir, "auth");
  await NodeFSP.mkdir(repo);
  await NodeFSP.mkdir(codexHome);
  const write = async (body) =>
    NodeFSP.writeFile(
      executable,
      `#!${process.execPath}
import fs from "node:fs";
const prompt = fs.readFileSync(0,"utf8");
const emit = (event) => console.log(JSON.stringify(event));
${body}`,
      { mode: 0o700 },
    );
  const input = {
    executable,
    repo,
    codexHome,
    model: "gpt-test",
    prompt: "Private prompt",
    env: { HOME: dir },
    signal: AbortSignal.timeout(4000),
  };
  return { input, write };
}

describe.runIf(NodePath.sep === "/")("Codex review process", () => {
  it.for([undefined, null, "final_answer"])(
    "confines the prompt to stdin and returns only final text and usage for phase %s",
    async (phase, t) => {
      const { input, write } = await fixture(t);
      await write(`
      const args=process.argv.slice(2);
      if (prompt !== "Private prompt" || args.includes(prompt) || args.at(-1) !== "-" ||
        args[0] !== "exec" || args[args.indexOf("--sandbox")+1] !== "read-only" ||
        !["--ignore-user-config","--ignore-rules","--json","--ephemeral"].every(v => args.includes(v)) ||
        args[args.indexOf("--model")+1] !== "gpt-test" ||
        fs.realpathSync(process.cwd()) !== fs.realpathSync(process.env.HOME+"/repo") ||
        process.env.CODEX_HOME !== process.env.HOME+"/auth" || process.env.PATH) process.exit(7);
      console.error("private diagnostics");
      emit({type:"item.completed",item:{type:"agent_message",phase:"commentary",text:"private commentary"}});
      emit({type:"item.completed",item:{type:"command_execution"}});
      emit(${JSON.stringify({ ...message, item: { ...message.item, phase } })});
      emit(${JSON.stringify(complete)});
    `);
      expect(await runCodexReview(input)).toEqual({
        ok: true,
        exitCode: 0,
        outputSha256: hash(response),
        review: {
          text: response,
          usage: { inputTokens: 100, outputTokens: 12, cachedInputTokens: 5 },
        },
      });
    },
  );

  it.for(["turn.started", "item.started", "item.updated", "item.completed"])(
    "does not pair a previous message with usage following %s",
    async (type, t) => {
      const { input, write } = await fixture(t);
      await write(`for (const e of JSON.parse(prompt)) emit(e);`);
      const next =
        type === "turn.started" ? { type } : { type, item: { type: "command_execution" } };
      const prompt = JSON.stringify([message, next, complete]);
      expect(await runCodexReview({ ...input, prompt })).toEqual(failure);
    },
  );

  it("fails closed on incomplete, oversized, failed, ambiguous or unmetered streams", async (t) => {
    const { input, write } = await fixture(t);
    await write(`for (const e of JSON.parse(prompt)) emit(e);`);
    for (const events of [
      [message],
      [complete],
      [message, complete, complete],
      [message, { type: "turn.failed" }, complete],
      [message, { ...complete, usage: { input_tokens: 10 } }],
      [message, { ...complete, usage: { ...complete.usage, cached_input_tokens: 101 } }],
      [message, { ...complete, usage: { ...complete.usage, output_tokens: 0 } }],
      [message, { ...complete, usage: { ...complete.usage, input_tokens: 100_000_001 } }],
      [{ ...message, item: { ...message.item, text: "x".repeat(16001) } }, complete],
      [{ ...message, item: { ...message.item, phase: "commentary" } }, complete],
      [{ ...message, item: { ...message.item, phase: "progress" } }, complete],
    ])
      expect(await runCodexReview({ ...input, prompt: JSON.stringify(events) })).toEqual(failure);
    await write('console.error("x".repeat(5*1024*1024));');
    expect(await runCodexReview(input)).toEqual(failure);
    await write('console.log("private non-JSON output");');
    expect(await runCodexReview(input)).toEqual(failure);
    await write('console.error("private diagnostics");process.exit(5);');
    expect(await runCodexReview(input)).toEqual({ ...failure, exitCode: 5 });
  });

  it("reaps the whole process group when a lease is revoked", async (t) => {
    const { input, write } = await fixture(t);
    await write(`
      import {spawn} from "node:child_process";
      const child = spawn(process.execPath,["-e","setInterval(()=>{},10000)"],{stdio:"inherit"});
      child.once("spawn",()=>fs.writeFileSync(process.env.HOME+"/started","ready"));
    `);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, input.signal]);
    const watcher = NodeFSP.watch(input.env.HOME, { signal: input.signal });
    const ready = (async () => {
      for await (const event of watcher) if (event.filename === "started") return true;
      return false;
    })();
    const result = runCodexReview({ ...input, signal });
    try {
      expect(await ready).toBe(true);
    } finally {
      abort.abort();
    }
    expect(await result).toEqual(failure);
  });
});
