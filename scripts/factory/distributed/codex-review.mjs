// The worker verifies and stages the executable, checkout and dedicated auth home.
// Keep provider diagnostics, reasoning and tool output out of coordinator receipts.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const notStarted = "not-started";
/** The operating system refused to launch the tool, so none of it ran. */
export class ToolNotStarted extends Error {}

// The detached leader owns its group even if the worker is killed. Only the worker
// holds the other end of the IPC channel. The tool inherits just stdin/out/err.
if (
  process.send &&
  process.argv[2] === "--supervise" &&
  process.argv[1] === NodeURL.fileURLToPath(import.meta.url)
) {
  const stop = () => process.kill(-process.pid, "SIGKILL");
  process.once("disconnect", stop);
  process.once("SIGTERM", stop);
  process.once("message", ({ file, args }) => {
    const tool = NodeChildProcess.spawn(file, args, { stdio: "inherit" });
    // Only a refused launch emits this: nothing here signals or messages the tool.
    tool.once("error", () => process.send(notStarted, stop));
    tool.once("exit", (code) => process.send(code, stop));
  });
}

export async function supervisedTool({ file, args, cwd, env, signal, input, limit, guard }) {
  signal.throwIfAborted();
  const leader = NodeChildProcess.fork(guard?.module ?? new URL(import.meta.url), ["--supervise"], {
    cwd,
    env,
    detached: true,
    execArgv: [],
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe", "ipc"],
  });
  let code = null;
  let stopped = false;
  let total = 0;
  const chunks = [];
  const errors = [];
  // A tool can stop or kill its supervisor while retaining the pipes. Reap
  // the group we just started on exit, before waiting for those pipes to close.
  let reaped = false;
  const killGroup = () => {
    if (reaped || !leader.pid) return;
    reaped = true;
    try {
      process.kill(-leader.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") leader.kill("SIGKILL");
    }
  };
  const stop = () => {
    stopped = true;
    killGroup();
  };
  leader.once("exit", killGroup);
  const closed = new Promise((resolve) => leader.once("close", resolve));
  leader.once("error", stop);
  leader.once("message", (value) => {
    code = value;
  });
  signal.addEventListener("abort", stop, { once: true });
  for (const stream of [leader.stdout, leader.stderr]) {
    stream.on("error", stop);
    stream.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) stop();
      else (stream === leader.stdout ? chunks : errors).push(chunk);
    });
  }
  try {
    if (!leader.pid) throw new ToolNotStarted("Could not start tool supervisor");
    guard?.record(leader.pid);
    leader.send({ file, args }, (error) => {
      if (error) stop();
    });
    if (input) {
      leader.stdin.on("error", stop);
      leader.stdin.end(input);
    }
    await closed;
    signal.throwIfAborted();
    if (code === notStarted) throw new ToolNotStarted("Could not start tool");
    if (stopped || !Number.isInteger(code)) throw new Error("Tool interrupted");
    return { code, stdout: Buffer.concat(chunks), stderr: Buffer.concat(errors) };
  } finally {
    killGroup();
    await closed;
    signal.removeEventListener("abort", stop);
  }
}

const hash = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const failed = (exitCode = null) => ({ ok: false, exitCode, outputSha256: hash("") });
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000;

function receipt(bytes) {
  let text;
  let usage;
  const jsonl = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (usage || typeof event?.type !== "string") return failed();
    // An unphased message before later work may be progress, not the final answer.
    if (event.type === "turn.started" || event.type.startsWith("item.")) text = undefined;
    switch (event.type) {
      case "error":
      case "turn.failed":
      case "turn.interrupted":
        return failed();
      case "item.completed":
        if (event.item?.type === "agent_message") {
          const { phase } = event.item;
          text =
            phase === undefined || phase === null || phase === "final_answer"
              ? event.item.text
              : undefined;
        }
        break;
      case "turn.completed": {
        const {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cached_input_tokens: cachedInputTokens,
        } = event.usage;
        if (
          typeof text !== "string" ||
          !text.trim() ||
          text.length > 16_000 ||
          !text.isWellFormed() ||
          !tokenCount(inputTokens) ||
          inputTokens === 0 ||
          !tokenCount(outputTokens) ||
          outputTokens === 0 ||
          !tokenCount(cachedInputTokens) ||
          cachedInputTokens > inputTokens
        )
          return failed();
        usage = { inputTokens, outputTokens, cachedInputTokens };
        break;
      }
    }
  }
  if (!usage) return failed();
  return { ok: true, exitCode: 0, outputSha256: hash(text), review: { text, usage } };
}

export async function runCodexReview({
  executable,
  model,
  codexHome,
  prompt,
  repo,
  env,
  signal,
  builder = false,
  guard,
}) {
  try {
    if (
      NodePath.sep !== "/" ||
      signal.aborted ||
      ![executable, repo, codexHome].every((path) => NodePath.isAbsolute(path)) ||
      !NodePath.relative(repo, codexHome).startsWith(".." + NodePath.sep) ||
      typeof model !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 32000 ||
      !prompt.isWellFormed()
    )
      return failed();

    const args = [
      "exec",
      "--json",
      "--sandbox",
      builder ? "workspace-write" : "read-only",
      ...(builder
        ? [
            "-c",
            "sandbox_workspace_write.network_access=false",
            "-c",
            "sandbox_workspace_write.exclude_slash_tmp=true",
            "-c",
            "sandbox_workspace_write.exclude_tmpdir_env_var=true",
          ]
        : []),
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--model",
      model,
      "-c",
      'approval_policy="never"',
      "-c",
      'web_search="disabled"',
      "-c",
      "mcp_servers={}",
      "-c",
      "project_doc_max_bytes=0",
      ...[
        "apps",
        "plugins",
        "hooks",
        "multi_agent",
        "multi_agent_v2",
        "skill_mcp_dependency_install",
      ].flatMap((feature) => ["--disable", feature]),
      "-",
    ];
    // No inherited provider, worker or coordinator credentials. The CLI uses only
    // the local account's dedicated CODEX_HOME for authentication.
    const { code, stdout } = await supervisedTool({
      file: executable,
      args,
      cwd: repo,
      env: { ...env, CODEX_HOME: codexHome },
      signal,
      input: prompt,
      limit: 4 * 1024 * 1024,
      guard,
    });
    if (code !== 0) return failed(code);
    return receipt(stdout);
  } catch {
    return failed();
  }
}
