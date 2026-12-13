// The worker verifies and stages the executable, checkout and dedicated auth home.
// Keep provider diagnostics, reasoning and tool output out of coordinator receipts.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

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
    const child = NodeChildProcess.spawn(executable, args, {
      cwd: repo,
      env: { ...env, CODEX_HOME: codexHome },
      detached: true,
      stdio: "pipe",
    });
    const chunks = [];
    let total = 0;
    let stopped = false;
    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") child.kill("SIGKILL");
      }
    };
    const stop = () => {
      stopped = true;
      killGroup();
    };
    const code = await new Promise((resolve) => {
      signal.addEventListener("abort", stop, { once: true });
      child.once("error", stop);
      child.once("exit", killGroup);
      child.once("close", (code) => {
        signal.removeEventListener("abort", stop);
        resolve(code);
      });
      child.stdin.on("error", stop);
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("error", stop);
        stream.on("data", (chunk) => {
          total += chunk.length;
          if (total > 4 * 1024 * 1024) stop();
          else if (stream === child.stdout) chunks.push(chunk);
        });
      }
      child.stdin.end(prompt);
    });
    if (stopped || signal.aborted) return failed();
    if (code !== 0) return failed(code);
    return receipt(Buffer.concat(chunks));
  } catch {
    return failed();
  }
}
