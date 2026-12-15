// Drives a disposable T3 server through its own MCP tools as `t3 thread` does, in one session.
//   node --no-warnings mcp-driver.ts <baseDir> < scenario.jsonl > trace.jsonl
// Steps (one JSON per line, `//` lines skipped): call {tool,args,as}, sleep {ms},
// waitItem {threadId,type,status,timeoutMs,pollMs}, waitIdle {threadId}; "$thread", "$run", "$<as>.<field>" substitute.
import * as NodeModule from "node:module";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- plain Node script; Effect is only loaded at runtime from apps/server
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

const repo = NodePath.resolve(import.meta.dirname, "../../../../..");
const server = NodePath.join(repo, "apps/server");
const requireFromServer = NodeModule.createRequire(NodePath.join(server, "package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);

const baseDir = process.argv[2];
if (!baseDir) throw new Error("usage: mcp-driver.ts <baseDir>");

const [
  { withThreadTools },
  Effect,
  Option,
  Schema,
  Layer,
  NodeServices,
  NodeCrypto,
  NetService,
  { GlobalFlag },
] = await Promise.all([
  import(NodeURL.pathToFileURL(NodePath.join(server, "src/cli/thread.ts")).href),
  load("effect/Effect"),
  load("effect/Option"),
  load("effect/Schema"),
  load("effect/Layer"),
  load("@effect/platform-node/NodeServices"),
  load("@effect/platform-node/NodeCrypto"),
  import(NodeURL.pathToFileURL(NodePath.join(repo, "packages/shared/src/Net.ts")).href),
  load("effect/cli"),
]);
// The same runtime layers the t3 CLI provides (apps/server/src/binCli.ts).
const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const lines: Array<Record<string, any>> = [];
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  if (line.trim() !== "" && !line.trim().startsWith("//")) lines.push(JSON.parse(line));
}

const started = performance.now();
const now = () => Math.round(performance.now() - started);
const emit = (record: Record<string, unknown>) =>
  // oxlint-disable-next-line effecttsgo/global-date -- plain Node script; Effect is only loaded at runtime from apps/server
  process.stdout.write(`${JSON.stringify({ wall: new Date().toISOString(), ...record })}\n`);
const named = new Map<string, any>();
let thread: string | undefined;
let run: string | undefined;

const substitute = (value: unknown): unknown => {
  if (typeof value === "string") {
    if (value === "$thread") return thread;
    if (value === "$run") return run;
    const match = /^\$(\w+)\.(\w+)$/.exec(value);
    if (match) return named.get(match[1])?.[match[2]];
    return value;
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
  }
  return value;
};

const program = withThreadTools(
  { baseDir: Option.some(baseDir), json: true, clientLabel: "factory baseline driver" },
  (tools: any) =>
    Effect.gen(function* () {
      const call = (tool: string, args: Record<string, unknown>) =>
        tools.call(tool, args, Schema.Unknown);
      const read = (threadId: string) =>
        call("t3_thread_read", { threadId, view: "activity", limit: 100, runLimit: 20 });
      for (const raw of lines) {
        const step = substitute(raw) as Record<string, any>;
        const at = now();
        if (step.op === "sleep") {
          yield* Effect.sleep(step.ms);
          emit({ at, op: "sleep", ms: step.ms });
        } else if (step.op === "call") {
          const result = yield* Effect.result(call(step.tool, step.args ?? {}));
          const ok = result._tag === "Success";
          const value = ok ? result.success : String(result.failure?.detail ?? result.failure);
          if (ok && step.tool === "t3_thread_launch") {
            thread = (value as any).threadId;
            run = (value as any).runId ?? run;
          }
          if (ok && step.as) named.set(step.as, value);
          emit({ at, done: now(), op: "call", tool: step.tool, args: step.args, ok, value });
        } else if (step.op === "waitItem" || step.op === "waitIdle") {
          const deadline = at + (step.timeoutMs ?? 120_000);
          let last: any;
          let hit = false;
          while (now() < deadline) {
            last = yield* read(step.threadId);
            hit =
              step.op === "waitIdle"
                ? last.thread.activeRunId === null &&
                  !["running", "queued", "preparing"].includes(last.thread.status)
                : last.items.some(
                    (item: any) =>
                      (step.type === undefined || item.type === step.type) &&
                      (step.status === undefined || item.status === step.status) &&
                      // T3's own workspace-preparation step is also a command_execution item.
                      !String(item.itemId).includes("workspace-preparation"),
                  );
            if (hit) break;
            yield* Effect.sleep(step.pollMs ?? 250);
          }
          emit({ at, done: now(), op: step.op, hit, status: last?.thread?.status });
          // A missed wait means the trial did not reach the state it was written for.
          if (!hit) return yield* Effect.fail(new Error(`${step.op} timed out`));
        } else {
          throw new Error(`unknown op ${step.op}`);
        }
      }
    }),
);

await Effect.runPromise(
  program.pipe(
    Effect.provideService(GlobalFlag.LogLevel, Option.some("Error")),
    Effect.provide(layerCliRuntime),
  ),
);
