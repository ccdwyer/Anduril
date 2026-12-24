// oxlint-disable effecttsgo/node-builtin-import -- Launch the real CLI against disposable storage and a local Git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { hostShellWord } from "../../cli/invocation.ts";
import { isolationName, isolationProblem } from "../verification/CandidateIsolation.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { appEnvName } from "@t3tools/contracts/appIdentity";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  createIntakeWorkflow,
  DryRunId,
  TrustedActionId,
  type WorkflowDefinitionV1,
  WorkflowDefId,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type {
  FactoryExecutionGetCandidateManifestResult,
  FactoryExecutionGetRunTraceResult,
} from "@t3tools/contracts/factoryExecution";
import { encodeVisibleAnswer } from "@t3tools/contracts/factoryIdeation";
import {
  type FactoryFeatureProgress,
  FactoryIntakeError,
  FactoryIntakeListWorkItemsResult,
  FactoryWorkItemOperation,
  MANUAL_PM_PUSH_OCCURRENCE_KEY,
  type WorkItemId,
} from "@t3tools/contracts/factoryIntake";
import {
  FACTORY_PRODUCTS_PLUGIN,
  FACTORY_REPOSITORY_PLUGIN,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { reviewStarter } from "@t3tools/shared/factoryWorkflowProposals";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Net from "@t3tools/shared/Net";
import {
  parseSetupProposals,
  prepareIntakeStarter,
} from "@t3tools/shared/factoryWorkflowProposals";
import {
  canonicalDefinitionSha256,
  canonicalizeJsonValue,
  sha256Hex,
} from "../authoring/registry/CanonicalSerializer.ts";
import { FACTORY_STEP_ENDED } from "../steering/FactoryStockSendGate.ts";
import { LOST_PROOF_DETAIL } from "../evidence/checkCandidateProof.ts";
import { binaryManifest, zipArchive } from "../plugins/verifiers/android/apkFixture.ts";
import { MINIMAL_PNG_BYTES } from "../plugins/verifiers/web/WebBrowserDriver.ts";
import { formatProjectIntakeSecretEnvPrefix } from "../intake/core/IntakePollerScheduler.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import type { FixtureEvent } from "../../../testkit/PublicPathFixture.ts";
import { chromium } from "playwright-core";

const isIntakeError = Schema.is(FactoryIntakeError);
const decodeDrafts = Schema.decodeUnknownEffect(
  Schema.Struct({ drafts: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);
const decodeProviderReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      nodeId: Schema.String,
      criterionId: Schema.String,
      threadId: Schema.String,
      turnId: Schema.String,
      model: Schema.String,
      promptSha256: Sha256Hex,
    }),
  ),
);
const projectId = ProjectId.make("checkout");
const owner = "checkout-owner";
const actorId = SteeringAuthorId.make("checkout-pm");
const coOwner = SteeringAuthorId.make("checkout-co-owner");
const outsider = SteeringAuthorId.make("checkout-outsider");
const cli = NodePath.resolve(import.meta.dirname, "../../bin.ts");

type Scenario =
  | "feature"
  | "feature-unknown"
  | "feature-conflict"
  | "feature-prerequisites"
  | "feature-clash"
  | "feature-child"
  | "feature-child-opinion"
  | "feature-verification"
  | "feature-lost"
  | "feature-budget"
  | "disabled"
  | "same-title"
  | "restart"
  | "starter"
  | "opinion"
  | "price-opinion"
  | "feature-opinion"
  | "local-delivery"
  | "default"
  | "owner-selected"
  | "findings"
  | "broken-build"
  | "tool-at-start"
  | "isolation-at-start"
  | "browser-at-start"
  | "missing-browser"
  | "missing-runner"
  | "remote-check"
  | "remote-check-beside-review"
  | "renamed-gate"
  | "webhook"
  | "no-click"
  | "clear-noop"
  | "clear"
  | "android"
  | "android-crash"
  | "android-offline"
  | "android-stale"
  | "android-touch"
  | "android-overlay"
  | "android-late"
  | "android-anr"
  | "android-headsup"
  | "ios"
  | "ios-crash"
  | "ios-offline"
  | "ios-stale"
  | "ios-foreign"
  | "android-disconnected"
  | "android-nodevice"
  | "ios-unavailable"
  | "ios-nowda";
const checkAction = "checkout.check";
const checkScript = "#!/bin/sh\necho checkout ok\n";
const sentrySigningEnv = `${formatProjectIntakeSecretEnvPrefix(projectId)}SENTRY_CLIENT_SECRET`;
const sentrySigningValue = "fixture-sentry-signing";
const iosApp = "apps/mobile/ios/build/Build/Products/Release-iphonesimulator/Checkout.app";
const simulatorUdid = "6F1C2A3B-5D4E-4F60-8A71-92B3C4D5E6F7";
const checkoutPlist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.checkout</string><key>CFBundleExecutable</key><string>Checkout</string><key>CFBundleShortVersionString</key><string>1.0</string></dict></plist>`;
// Real output captured from devices, shared with the verifiers' own tests.
const androidFixtures = NodePath.join(import.meta.dirname, "../plugins/verifiers/android/fixtures");
const iosFixtures = NodePath.join(import.meta.dirname, "../plugins/verifiers/ios/fixtures");
// WebDriverAgent over the scripted simulator, answering with real iOS 27 trees renamed to the
// checkout app. The app opens on its first screen; checkout://home raises iOS's open prompt, and
// "Open" shows the list whose first row is the heading. `foreign`: it is attached to another
// simulator running the same app, so it reports that launch's process.
const startWebDriverAgent = (simulator: string, foreign: boolean) =>
  new Promise<NodeHttp.Server>((resolve) => {
    const read = (name: string) => {
      const path = NodePath.join(simulator, name);
      return NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null;
    };
    const captured = (name: string) =>
      NodeFS.readFileSync(NodePath.join(iosFixtures, name), "utf8")
        .replaceAll("dev.anduril.livefixture", "com.example.checkout")
        .replaceAll("Live Fixture", "Checkout");
    const sessionId = "8D9E1F2A-3B4C-4D5E-8F60-718293A4B5C6";
    const server = NodeHttp.createServer((request, response) => {
      NodeFS.mkdirSync(simulator, { recursive: true });
      NodeFS.appendFileSync(
        NodePath.join(simulator, "wda.log"),
        `${request.method} ${request.url}\n`,
      );
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const pid = read("pid");
        const screen = pid !== null && read("crashed") === null ? read("screen") : null;
        const heading = /<h1>([^<]*)<\/h1>/.exec(read("installed-page.html") ?? "")?.[1] ?? "";
        const reply = (status: number, value: unknown, session: string | null = null) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify({ value, sessionId: session }));
        };
        const inApp = screen === "first" || screen === "linked";
        if (request.method === "POST" && request.url === "/session")
          return reply(
            200,
            { sessionId, capabilities: { device: "iphone", sdkVersion: "27.0" } },
            sessionId,
          );
        if (request.method === "DELETE" && request.url === `/session/${sessionId}`)
          return reply(200, null, sessionId);
        if (request.method === "POST" && request.url === `/session/${sessionId}/wda/tap`) {
          const { x, y } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            x: number;
            y: number;
          };
          // The prompt's "Open" button, {{205, 450}, {140, 48}} in wda-open-url-prompt.source.json.
          if (screen === "prompt" && x >= 205 && x <= 345 && y >= 450 && y <= 498)
            NodeFS.writeFileSync(NodePath.join(simulator, "screen"), "linked");
          return reply(200, null, sessionId);
        }
        if (request.url === "/wda/activeAppInfo") {
          const active = JSON.parse(captured("wda-active-app.json")) as {
            value: { bundleId: string; pid: number };
          };
          active.value = inApp
            ? {
                ...active.value,
                bundleId: "com.example.checkout",
                pid: foreign ? 777 : Number(pid),
              }
            : { ...active.value, bundleId: "com.apple.springboard", pid: 46779 };
          response.writeHead(200, { "content-type": "application/json" });
          return response.end(JSON.stringify(active, null, 2));
        }
        if (request.url === "/source?format=json") {
          const tree =
            // The heading is the list's first row, which iOS draws scroll indicators over.
            screen === "linked"
              ? captured("wda-home.source.json").replaceAll(
                  '"Item number 1"',
                  JSON.stringify(heading),
                )
              : screen === "first"
                ? captured("wda-form.source.json")
                : screen === "prompt"
                  ? captured("wda-open-url-prompt.source.json")
                  : captured("wda-springboard.source.json");
          response.writeHead(200, { "content-type": "application/json" });
          return response.end(tree);
        }
        if (request.url === "/screenshot")
          return reply(200, Buffer.from(MINIMAL_PNG_BYTES).toString("base64"));
        reply(404, {
          error: "unknown command",
          message: `Unhandled endpoint: ${request.url ?? ""}`,
          traceback: "",
        });
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const start = Effect.fn("PublicPath.start")(function* (enabled: boolean, scenario: Scenario) {
  const created = yield* Deferred.make<string>();
  const closed = yield* Deferred.make<void>();
  let onLine = (_line: string) => {};
  let exited = Deferred.makeUnsafe<string>();
  const fixture = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.fork(
        NodePath.resolve(import.meta.dirname, "../../../testkit/PublicPathFixture.ts"),
        {
          detached: true,
          execArgv: [],
        },
      );
      child.once("error", (error) => {
        Deferred.doneUnsafe(created, Effect.die(error));
        Deferred.doneUnsafe(closed, Effect.die(error));
      });
      child.on("message", (event: FixtureEvent) => {
        if ("home" in event) Deferred.doneUnsafe(created, Effect.succeed(event.home));
        else if ("line" in event) onLine(event.line);
        else Deferred.doneUnsafe(exited, Effect.succeed(event.exit));
      });
      child.once("exit", (code) => {
        const failure = Effect.die(new Error("Fixture exited with code " + code));
        Deferred.doneUnsafe(created, failure);
        Deferred.doneUnsafe(exited, failure);
        Deferred.doneUnsafe(closed, code === 0 ? Effect.void : failure);
      });
      return child;
    }),
    (child) =>
      Effect.gen(function* () {
        if (child.connected) child.disconnect();
        yield* Deferred.await(closed);
      }),
  );
  const home = yield* Deferred.await(created);
  const repoPath = NodePath.join(home, "web");
  const directory = NodePath.join(home, "bin");
  const receipts = NodePath.join(home, "provider-receipts.jsonl");
  const cache = chromium.executablePath().replace(/[/\\]chromium-\d+[/\\].*$/, "");
  const loseBrowser = scenario === "missing-browser" || scenario === "renamed-gate";
  const browsers = NodePath.join(home, "browsers");
  if (loseBrowser) NodeFS.symlinkSync(cache, browsers, "dir");
  const binaryPath = writeFakeCli({
    directory,
    name: "codex",
    env: {
      FIXTURE_WORKTREES: NodePath.join(home, "worktrees"),
      FIXTURE_RECEIPTS: receipts,
      ...(scenario === "opinion"
        ? { FIXTURE_BUILDER_INPUTS: NodePath.join(home, "builder-inputs") }
        : {}),
      ...(loseBrowser ? { FIXTURE_LOSE_BROWSER: browsers } : {}),
      FIXTURE_TURN_HOLD: NodePath.join(home, "hold-turn"),
      FIXTURE_TURN_STALL: NodePath.join(home, "stall-turn"),
      FIXTURE_ACTION:
        scenario === "clear-noop" ? "noop" : scenario === "no-click" ? "timer" : "click",
      FIXTURE_TOUCH_MOBILE: scenario === "android-touch" || scenario === "android-late" ? "1" : "0",
    },
    source: NodeFS.readFileSync(new URL("./PublicPathCodex.fixture.mjs", import.meta.url), "utf8"),
  });
  const reviewer = NodePath.join(directory, "claude.mjs");
  if (scenario.endsWith("opinion"))
    NodeFS.writeFileSync(
      reviewer,
      `#!${process.execPath}
import fs from "node:fs";
const args=process.argv.slice(2);
const model=args[args.indexOf("--model")+1];
const send=value=>console.log(JSON.stringify(value));
if(args.includes("--version")) console.log("2.1.350 (Claude Code)");
else if(args[0]==="auth"){
 const exists=name=>fs.existsSync(process.env.HOME+"/"+name);
 const built=exists("provider-receipts.jsonl");
 send(built&&exists("pause")?{}:{loggedIn:!exists("out")&&!(built&&exists("signout"))});
}
else if(!args.includes("--safe-mode")) await import(${JSON.stringify(new URL("../../provider/testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url).href)});
else {
const prompt=fs.readFileSync(0,"utf8");
if(prompt.trim()==="/context"){
 const exists=name=>fs.existsSync(process.env.HOME+"/"+name);
 fs.appendFileSync(process.env.HOME+"/probes","1");
 send({type:"system",subtype:"init",claude_code_version:"2.1.350",model,permissionMode:"dontAsk",slash_commands:[],tools:[],skills:[],plugins:[],mcp_servers:[]});
 if(exists("probe-remote")) send({type:"assistant",message:"remote"});
 send({type:"result",num_turns:exists("probe-turn")?1:0,total_cost_usd:exists("probe-cost")?1:0,is_error:false,subtype:"success"});
}else{
 fs.appendFileSync(process.env.HOME+"/opinions",JSON.stringify({model,prompt,cwd:process.cwd()})+"\\n");
 fs.writeFileSync("index.html","Reviewer tried to change the build");
 if(fs.existsSync(process.env.HOME+"/crash"))process.exit(1);
 if(fs.existsSync(process.env.HOME+"/limit")){
 send({type:"result",subtype:"success",is_error:true,num_turns:1,api_error_status:429,total_cost_usd:0,result:"private error",usage:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens_details:{thinking_tokens:0},server_tool_use:{web_search_requests:0,web_fetch_requests:0},cache_creation:{ephemeral_1h_input_tokens:0,ephemeral_5m_input_tokens:0}},modelUsage:{}});
 process.exit(1);
 }
 send({type:"result",subtype:"success",is_error:false,num_turns:1,result:${scenario.startsWith("feature") ? "true" : "false"}?"Looks good.":"An"+String.fromCodePoint(0x200e,0x200f,0x061c,0x2028,0x2029)+" opinion",total_cost_usd:0.013,
 usage:{input_tokens:5,output_tokens:9,cache_read_input_tokens:2,cache_creation_input_tokens:3},
 modelUsage:{[model]:{inputTokens:5,outputTokens:9,cacheReadInputTokens:2,cacheCreationInputTokens:3,costUSD:0.013}}});
}
}
`,
      { mode: 0o755 },
    );
  const bareOrigin = NodePath.join(home, "origin.git");
  const fixtureGitHub = writeFakeCli({
    directory,
    name: "gh",
    env: {
      FIXTURE_ORIGIN: bareOrigin,
      FIXTURE_LOST_MERGE_REPLY: scenario === "restart" ? "1" : "0",
    },
    source: NodeFS.readFileSync(new URL("./PublicPathGitHub.fixture.mjs", import.meta.url), "utf8"),
  });
  const android = scenario.startsWith("android");
  if (android)
    writeFakeCli({
      directory,
      name: "adb",
      env: {
        FIXTURE_ADB:
          scenario === "android-crash"
            ? "crash"
            : scenario === "android-offline"
              ? "disconnect-after-check"
              : scenario === "android-disconnected"
                ? "offline"
                : scenario === "android-overlay"
                  ? "overlay"
                  : scenario === "android-anr"
                    ? "anr"
                    : scenario === "android-headsup"
                      ? "headsup"
                      : "device",
        FIXTURE_DEVICE: NodePath.join(home, "device"),
        FIXTURE_ANDROID: androidFixtures,
      },
      source: NodeFS.readFileSync(new URL("./PublicPathAdb.fixture.mjs", import.meta.url), "utf8"),
    });
  const ios = scenario.startsWith("ios");
  const simulator = NodePath.join(home, "simulator");
  const crashReports = NodePath.join(home, "Library/Logs/DiagnosticReports");
  if (ios) {
    NodeFS.mkdirSync(crashReports, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(home, "fixture.png"), MINIMAL_PNG_BYTES);
    writeFakeCli({
      directory,
      name: "xcrun",
      env: {
        FIXTURE_SIM:
          scenario === "ios-crash" ? "crash" : scenario === "ios-offline" ? "offline" : "device",
        FIXTURE_DEVICE: simulator,
        FIXTURE_SIM_UDID: scenario === "ios-unavailable" ? "OTHER-SIM" : simulatorUdid,
        FIXTURE_CRASH_DIR: crashReports,
        FIXTURE_IOS: iosFixtures,
        FIXTURE_PNG: NodePath.join(home, "fixture.png"),
      },
      source: NodeFS.readFileSync(
        new URL("./PublicPathXcrun.fixture.mjs", import.meta.url),
        "utf8",
      ),
    });
  }
  // ios-nowda: the preset names a free port that nothing listens on.
  const wda =
    ios && scenario !== "ios-nowda"
      ? yield* Effect.acquireRelease(
          Effect.promise(() => startWebDriverAgent(simulator, scenario === "ios-foreign")),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        )
      : null;
  const wdaAddress = wda?.address();
  const wdaPort =
    typeof wdaAddress === "object" && wdaAddress !== null
      ? wdaAddress.port
      : scenario === "ios-nowda"
        ? yield* Effect.promise(
            () =>
              new Promise<number>((resolve) => {
                const probe = NodeHttp.createServer();
                probe.listen(0, "127.0.0.1", () => {
                  const address = probe.address();
                  probe.close(() =>
                    resolve(typeof address === "object" && address !== null ? address.port : 0),
                  );
                });
              }),
          )
        : 0;
  // A login shell can prepend host tools before the fixture binaries during startup.
  const shell = NodePath.join(directory, "sh");
  NodeFS.writeFileSync(
    shell,
    '#!/bin/sh\nif [ "$1" = "-ilc" ]; then exec /bin/sh -c "$2"; fi\nexec /bin/sh "$@"\n',
    { mode: 0o755 },
  );
  const ssh = NodePath.join(directory, "local-git");
  NodeFS.writeFileSync(
    ssh,
    `#!/bin/sh
case "$*" in
  *git-receive-pack*) exec git receive-pack "$HOME/origin.git" ;;
  *git-upload-pack*) exec git upload-pack "$HOME/origin.git" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  if (scenario === "local-delivery")
    NodeFS.copyFileSync(process.execPath, NodePath.join(directory, "node"));
  else NodeFS.symlinkSync(process.execPath, NodePath.join(directory, "node"));
  if (scenario === "tool-at-start")
    NodeFS.writeFileSync(NodePath.join(directory, "vite"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  NodeFS.mkdirSync(repoPath);
  NodeFS.mkdirSync(NodePath.join(home, "userdata"));
  NodeFS.writeFileSync(
    NodePath.join(home, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: Object.fromEntries(
        ["codex", "claudeAgent", "cursor", "muse", "pi", "opencode", "antigravity"].map(
          (driver) => [
            driver,
            driver === "codex"
              ? { driver, enabled, config: { binaryPath } }
              : driver === "claudeAgent" && scenario.endsWith("opinion")
                ? { driver, enabled, config: { binaryPath: reviewer } }
                : { driver, enabled: false },
          ],
        ),
      ),
    }),
  );
  const env = {
    HOME: home,
    ...(scenario === "isolation-at-start"
      ? { ANDURIL_VERIFIER_READ_ONLY_PATHS: NodePath.join(home, "absent-tool-folder") }
      : {}),
    SHELL: shell,
    // Keep the installed browser accessible while isolating every provider's home.
    PLAYWRIGHT_DOWNLOAD_HOST: "http://127.0.0.1:1",
    PLAYWRIGHT_BROWSERS_PATH: loseBrowser || scenario === "browser-at-start" ? browsers : cache,
    PATH: [directory, "/usr/bin", "/bin"].join(NodePath.delimiter),
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_FACTORY: "1",
    GH_HOST: "fixture.invalid",
    GIT_ALLOW_PROTOCOL: "file:ssh",
    GIT_SSH: ssh,
    GIT_SSH_VARIANT: "ssh",
    T3CODE_FACTORY_GITHUB_PR_ENABLED: "1",
    T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
    T3CODE_FACTORY_DEFAULT_MODEL: "gpt-5.4",
    T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
    ...(android
      ? { T3CODE_FACTORY_ANDROID_VERIFIER: "1", ANDROID_HOME: NodePath.join(home, "android-sdk") }
      : {}),
    ...(ios ? { T3CODE_FACTORY_IOS_VERIFIER: "1" } : {}),
    ...(scenario === "findings" ? { T3CODE_FACTORY_ANDROID_VERIFIER: "0" } : {}),
    T3CODE_FACTORY_WEB_VERIFIER:
      scenario === "missing-runner" || scenario === "findings" ? "0" : "1",
    T3CODE_FACTORY_WEB_PREVIEW_DIR: NodePath.join(home, "previews"),
    T3CODE_FACTORY_INITIAL_OWNER_SUBJECT: owner,
    T3CODE_FACTORY_EXECUTION_ENABLED: "1",
    ...(scenario === "webhook" ? { [sentrySigningEnv]: sentrySigningValue } : {}),
    ...(scenario.startsWith("remote-check")
      ? {
          T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([
            {
              projectId,
              actionId: checkAction,
              version: 1,
              contentSha256: sha256Hex(checkScript),
              capability: checkAction,
              syncFromCoordinator: true,
            },
          ]),
        }
      : {}),
    ...(scenario === "starter"
      ? { T3CODE_FACTORY_IOS_VERIFIER: "0", T3CODE_FACTORY_ANDROID_VERIFIER: "0" }
      : {
          T3CODE_FACTORY_WORKTREE_ROOT: NodePath.join(home, "worktrees"),
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
            [projectId]: {
              ...(scenario === "local-delivery" ? {} : { repo: "fixture/checkout" }),
              repoPath,
              baseBranch: "main",
              worktreeRoot: NodePath.join(home, "worktrees"),
            },
          }),
        }),
  };
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repoPath, env, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Checkout");
  git("config", "user.email", "checkout@example.invalid");
  NodeFS.writeFileSync(
    NodePath.join(repoPath, "index.html"),
    scenario === "feature-prerequisites"
      ? "<!doctype html><title>Checkout</title>\n<!--A--><!--C-->\n<!--B-->\n"
      : scenario === "feature-unknown" || scenario === "feature-conflict"
        ? "<!doctype html><title>Checkout</title>\n<!--A--><!--C-->\n"
        : scenario.startsWith("feature")
          ? "<!doctype html><title>Checkout</title>\n<!--A-->\n<p></p>\n<p></p>\n<!--B-->\n<p></p>\n<p></p>\n<!--C-->\n"
          : "<!doctype html><title>Checkout</title>",
  );
  NodeFS.writeFileSync(
    NodePath.join(repoPath, "build.mjs"),
    scenario.startsWith("feature-child")
      ? 'import fs from "node:fs";const html=fs.readFileSync("index.html","utf8");fs.mkdirSync("dist");fs.writeFileSync("dist/index.html",html.includes("<!--persist-->")?html:html.replace("localStorage.getItem","localStorage.removeItem"));'
      : scenario === "feature-opinion"
        ? 'import fs from "node:fs";const html=fs.readFileSync("index.html","utf8");fs.mkdirSync("dist");fs.writeFileSync("dist/index.html",!html.includes("<!--")&&html.includes("<p>Shipping address</p>")?html+"<p>Checkout ready</p>":html);'
        : scenario === "broken-build"
          ? 'import fs from "node:fs";fs.mkdirSync("dist");fs.writeFileSync("dist/index.html","<!doctype html><h1>Old checkout</h1>");'
          : 'import fs from "node:fs";fs.mkdirSync("dist");fs.copyFileSync("index.html","dist/index.html");',
  );
  if (scenario.startsWith("remote-check"))
    NodeFS.writeFileSync(NodePath.join(repoPath, "check.sh"), checkScript, { mode: 0o755 });
  if (android) {
    NodeFS.mkdirSync(NodePath.join(home, "android-sdk"));
    // The app's committed source, so its folder exists at every head the way a real project's does.
    const values = NodePath.join(repoPath, "apps/mobile/android/app/src/main/res/values");
    NodeFS.mkdirSync(values, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(values, "strings.xml"),
      '<resources><string name="title">Checkout</string></resources>',
    );
    // A stored zip APK: the app's binary manifest plus the committed page, which the scripted
    // emulator shows, so a verdict reads what was built.
    const manifest = binaryManifest("com.example.checkout").toString("base64");
    NodeFS.writeFileSync(
      NodePath.join(repoPath, "build-android.mjs"),
      `import fs from "node:fs";import zlib from "node:zlib";
const u16=(n)=>{const b=Buffer.alloc(2);b.writeUInt16LE(n);return b};
const u32=(n)=>{const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0);return b};
const entries=[["AndroidManifest.xml",Buffer.from("${manifest}","base64")],["assets/index.html",fs.readFileSync("index.html")]];
const locals=[],central=[];let offset=0;
for(const [name,data] of entries){const fields=Buffer.concat([u16(20),u16(0),u16(0),u32(0),u32(zlib.crc32(data)),u32(data.length),u32(data.length),u16(Buffer.byteLength(name)),u16(0)]);const local=Buffer.concat([u32(0x04034b50),fields,Buffer.from(name),data]);central.push(Buffer.concat([u32(0x02014b50),u16(20),fields,u16(0),u16(0),u16(0),u32(0),u32(offset),Buffer.from(name)]));locals.push(local);offset+=local.length}
const directory=Buffer.concat(central);
const out="apps/mobile/android/app/build/outputs/apk/release";fs.mkdirSync(out,{recursive:true});
fs.writeFileSync(out+"/app-release.apk",Buffer.concat([...locals,directory,u32(0x06054b50),u16(0),u16(0),u16(entries.length),u16(entries.length),u32(directory.length),u32(offset),u16(0)]));
`,
    );
  }
  if (ios) {
    // The app's committed source, and a build that copies the head's page into a simulator .app.
    const source = NodePath.join(repoPath, "apps/mobile/ios/Checkout");
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(source, "AppDelegate.swift"), "import UIKit\n");
    NodeFS.writeFileSync(
      NodePath.join(repoPath, "build-ios.mjs"),
      `import fs from "node:fs";const app=${JSON.stringify(iosApp)};fs.mkdirSync(app,{recursive:true});fs.writeFileSync(app+"/Info.plist",${JSON.stringify(checkoutPlist)});fs.writeFileSync(app+"/Checkout","fixture executable\\n");fs.copyFileSync("index.html",app+"/index.html");`,
    );
  }
  if (scenario === "ios-stale") {
    // A .app from an older head that already shows the text the request will ask for.
    const app = NodePath.join(repoPath, iosApp);
    NodeFS.mkdirSync(app, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(app, "Info.plist"), checkoutPlist);
    NodeFS.writeFileSync(NodePath.join(app, "Checkout"), "fixture executable\n");
    NodeFS.writeFileSync(NodePath.join(app, "index.html"), "<h1>Secure checkout</h1>");
  }
  if (scenario === "android-stale") {
    // An APK from an older head that already shows the text the request will ask for.
    const out = NodePath.join(repoPath, "apps/mobile/android/app/build/outputs/apk/release");
    NodeFS.mkdirSync(out, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(out, "app-release.apk"),
      zipArchive(
        [
          { name: "AndroidManifest.xml", data: binaryManifest("com.example.checkout") },
          { name: "assets/index.html", data: Buffer.from("<h1>Secure checkout</h1>") },
        ],
        false,
      ),
    );
  }
  git("add", ".");
  git("commit", "-m", "Create checkout");
  git("clone", "--quiet", "--bare", repoPath, bareOrigin);
  if (scenario !== "local-delivery") {
    git("remote", "add", "origin", bareOrigin);
    git("remote", "set-url", "--push", "origin", "git@fixture.invalid:fixture/checkout.git");
  }
  const issue = (subject: string) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [cli, "auth", "session", "issue", "--subject", subject, "--token-only", "--base-dir", home],
      { cwd: repoPath, env, encoding: "utf8" },
    ).trim();
  const sessions = new Map([
    [owner, issue(owner)],
    [actorId, issue(actorId)],
    [coOwner, issue(coOwner)],
    [outsider, issue(outsider)],
  ]);
  const sessionFor = (subject: string) => {
    const session = sessions.get(subject);
    assert.isDefined(session);
    return session;
  };
  const launch = Effect.fn("PublicPath.launch")(function* () {
    const port = yield* (yield* Net.NetService).reserveLoopbackPort();
    const origin = "http://127.0.0.1:" + port;
    const ready = yield* Deferred.make<void>();
    const admissionFailed = yield* Deferred.make<void>();
    const retryFailed = yield* Deferred.make<void>();
    exited = yield* Deferred.make<string>();
    const errors: string[] = [];
    onLine = (line) => {
      if (line.includes("factory.c2.outbox-dispatch-failed")) {
        if (!Deferred.doneUnsafe(admissionFailed, Effect.void))
          Deferred.doneUnsafe(retryFailed, Effect.void);
        return;
      }
      if (
        /error|failed|failure|exception/i.test(line) &&
        !/token|secret|password|credential|pairing/i.test(line)
      )
        errors.push(line.slice(0, 500));
      if (/^Token:\s*\S+/.test(line)) Deferred.doneUnsafe(ready, Effect.void);
    };
    fixture.send({
      port,
      // The CLI drops inherited T3CODE_* and reads the same settings as ANDURIL_*.
      env: Object.fromEntries(
        Object.entries(env).map(([key, value]) => [
          key.startsWith("T3CODE_") ? appEnvName(key) : key,
          value,
        ]),
      ),
    });
    yield* Effect.raceFirst(
      Deferred.await(ready),
      Deferred.await(exited).pipe(
        Effect.flatMap((code) =>
          Effect.die(new Error("Server exited during startup: " + code + " " + errors.join("\n"))),
        ),
      ),
    );
    return { origin, errors, admissionFailed, retryFailed };
  });
  let active = yield* launch();
  const restart = Effect.fn("PublicPath.restart")(function* (
    overrides: Readonly<Record<string, string>> = {},
    beforeLaunch?: (db: NodeSqlite.DatabaseSync) => void,
  ) {
    Object.assign(env, overrides);
    fixture.send("restart");
    yield* Deferred.await(exited);
    if (scenario.endsWith("opinion")) {
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"));
      try {
        db.prepare("UPDATE factory_intake_outbox SET claimed_at_ms=0 WHERE status='claimed'").run();
      } finally {
        db.close();
      }
    }
    if (scenario === "feature-lost") {
      // Advance only the dead process's two-minute scheduler lease in this stopped fixture.
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"));
      try {
        assert.strictEqual(
          db.prepare("UPDATE factory_feature_advance_holds SET expires_at_ms=0").run().changes,
          1,
        );
      } finally {
        db.close();
      }
    }
    if (beforeLaunch) {
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"));
      try {
        beforeLaunch(db);
      } finally {
        db.close();
      }
    }
    active = yield* launch();
    return { sessionFor, origin: active.origin };
  });
  return {
    home,
    sessionFor,
    repoPath,
    git,
    restart,
    wdaPort,
    ...active,
    providerReceipts: () =>
      !NodeFS.existsSync(receipts)
        ? []
        : NodeFS.readFileSync(receipts, "utf8")
            .trim()
            .split("\n")
            .map((line) => decodeProviderReceipt(line)),
    baseSha: git("rev-parse", "HEAD"),
    baseTree: git("rev-parse", "HEAD^{tree}"),
    remoteTree: () => git("-C", bareOrigin, "rev-parse", "refs/heads/main^{tree}"),
    remoteParents: () =>
      git("-C", bareOrigin, "show", "-s", "--format=%P", "refs/heads/main").split(" "),
    treeAt: (sha: string) => git("-C", bareOrigin, "rev-parse", sha + "^{tree}"),
    indexAt: (sha: string) =>
      NodeChildProcess.execFileSync("git", ["show", sha + ":index.html"], { cwd: repoPath, env }),
    changedSince: (sha: string) =>
      git("-C", bareOrigin, "diff", "--name-only", sha, "refs/heads/main"),
    addReleaseNote: (branch = "main") => {
      const peer = NodePath.join(home, "release");
      git("clone", "--quiet", bareOrigin, peer);
      NodeFS.writeFileSync(NodePath.join(peer, "release.txt"), "Keep this independent release.\n");
      git("-C", peer, "add", "release.txt");
      git(
        "-C",
        peer,
        "-c",
        "user.name=Release",
        "-c",
        "user.email=release@example.invalid",
        "commit",
        "-m",
        "Record release",
      );
      git("-C", peer, "push", "--quiet", "origin", "HEAD:" + branch);
      return git("-C", peer, "rev-parse", "HEAD");
    },
    createCount: () => NodeFS.statSync(NodePath.join(bareOrigin, "creates")).size,
    emptyRead: NodePath.join(bareOrigin, "empty-read"),
    setPrHold: (
      hold:
        | "ci"
        | "protected"
        | "moved"
        | "list"
        | "create-timeout"
        | "create-429"
        | "duplicate"
        | "empty"
        | "advance"
        | "stale-list"
        | "stale-base"
        | "thread-change"
        | "withdrawn"
        | "lost-correction"
        | "view"
        | "closed"
        | "merge"
        | "none",
    ) => NodeFS.writeFileSync(NodePath.join(bareOrigin, "fixture-hold"), hold),
    setReviewRules: (requiredApprovals: number, approvers: number) => {
      NodeFS.writeFileSync(
        NodePath.join(bareOrigin, "fixture-required-reviews"),
        String(requiredApprovals),
      );
      NodeFS.writeFileSync(NodePath.join(bareOrigin, "fixture-approvers"), String(approvers));
    },
    hasPr: () => NodeFS.existsSync(NodePath.join(bareOrigin, "pr.json")),
    mergeOutsideFactory: (head: string, squash: boolean) =>
      NodeChildProcess.execFileSync(
        fixtureGitHub,
        [
          "pr",
          "merge",
          "1",
          "--repo",
          "fixture/checkout",
          squash ? "--squash" : "--merge",
          "--match-head-commit",
          head,
        ],
        { cwd: home, env },
      ),
    amendBranch: (branch: string, head: string) => {
      const amended = git(
        "-C",
        bareOrigin,
        "-c",
        "user.name=Reviewer",
        "-c",
        "user.email=reviewer@example.invalid",
        "commit-tree",
        head + "^{tree}",
        "-p",
        head + "^",
        "-m",
        "Amend checkout summary",
      );
      git("-C", bareOrigin, "update-ref", "refs/heads/" + branch, amended, head);
      return amended;
    },
    putBranchBack: (branch: string, head: string, expected = git("rev-parse", "HEAD")) =>
      git("-C", bareOrigin, "update-ref", "refs/heads/" + branch, head, expected),
    mergedHead: () => git("-C", bareOrigin, "rev-parse", "refs/heads/main"),
    ownerCheckout: () => ({
      branch: git("symbolic-ref", "--short", "HEAD"),
      head: git("rev-parse", "HEAD"),
      status: git("status", "--porcelain", "--untracked-files=all"),
    }),
  };
});

const connect = Effect.fn("PublicPath.connect")(function* (
  server: Pick<Effect.Success<ReturnType<typeof start>>, "sessionFor" | "origin">,
  subject: string,
) {
  const token = server.sessionFor(subject);
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(server.origin + "/api/auth/websocket-ticket").pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          server.origin.replace(/^http/, "ws") +
            "/ws?orchestrationProtocol=" +
            ORCHESTRATION_PROTOCOL_VERSION +
            "&wsTicket=" +
            encodeURIComponent(ticket),
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  const readProof = (path: string) =>
    HttpClient.execute(
      HttpClientRequest.get(server.origin + path).pipe(HttpClientRequest.bearerToken(token)),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.provide(FetchHttpClient.layer),
    );
  return { client, readProof };
});

// The production drainer exposes no acknowledgement stream. Watch only for its commit
// in the disposable WAL and assert all outcomes through the authenticated client.
const waitForCommit = Effect.fn("PublicPath.waitForCommit")(function* (
  home: string,
  milestone:
    | "pinnedChat"
    | "reviewHold"
    | "checkRetried"
    | "secondTurn"
    | "skippedTickets"
    | "legacyTickets"
    | "reviewedTickets"
    | "featureStarted"
    | "paidCheckpoint"
    | "failedCorrection"
    | "featureHoldReleased"
    | "featureRetired"
    | "featureBlocked"
    | "intake"
    | "verification"
    | "comparison"
    | "approval"
    | "review"
    | "landing"
    | "merged"
    | "opened"
    | "corrected",
  id: string,
) {
  const path = NodePath.join(home, "userdata", "statev2.sqlite");
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(path, { readOnly: true })),
    (db) => Effect.sync(() => db.close()),
  );
  const status = db.prepare(
    {
      failedCorrection: `SELECT 1 FROM factory_intake_outbox o
        JOIN factory_workflow_starter_runs s ON s.run_id=o.dispatched_run_id
        WHERE o.work_item_id=? AND o.status='dispatched' AND s.status='failed'`,
      pinnedChat: "SELECT 1 FROM factory_interpreter_runs WHERE project_id=? AND status='running'",
      reviewHold: "SELECT 1 FROM factory_workflow_starter_runs WHERE error_message LIKE ?",
      checkRetried: `SELECT 1 FROM factory_feature_runs f WHERE f.request_id=?
          AND EXISTS (SELECT 1 FROM factory_candidate_jobs WHERE claimed_at_ms=9999999999998)
          AND NOT EXISTS (SELECT 1 FROM factory_feature_advance_holds h WHERE h.feature_id=f.feature_id)`,
      secondTurn:
        "SELECT 1 FROM factory_dispatch_outbox WHERE project_id=? AND status='completed' LIMIT 1 OFFSET 1",
      skippedTickets: `SELECT 1 FROM factory_feature_runs f WHERE f.request_id=? AND
          (SELECT count(*) FROM json_each(f.progress_json) WHERE value->>'reviewSkipped'=1)=2`,
      legacyTickets: `SELECT 1 FROM factory_feature_runs f WHERE f.request_id=? AND
          (SELECT count(*) FROM factory_feature_children t JOIN factory_candidate_manifests m ON m.request_id=t.request_id
          JOIN factory_second_reviews r USING(candidate_id) WHERE t.feature_id=f.feature_id AND r.status='opinion')=3`,
      reviewedTickets: `SELECT 1 FROM factory_feature_runs f WHERE f.request_id=? AND
          (SELECT count(*) FROM factory_feature_children t JOIN factory_candidate_manifests m ON m.request_id=t.request_id
          JOIN factory_second_reviews r USING(candidate_id) WHERE t.feature_id=f.feature_id AND r.status='opinion')>=2
          AND (SELECT count(*) FROM json_each(f.progress_json) WHERE value->>'state'='verified')>=2`,
      featureStarted: `SELECT 1 FROM factory_feature_runs f WHERE f.request_id=? AND
          (SELECT count(*) FROM factory_feature_children t
           JOIN factory_candidate_manifests m ON m.request_id=t.request_id
           JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id
           WHERE t.feature_id=f.feature_id AND j.status='verified')=3
          AND NOT EXISTS(SELECT 1 FROM factory_fleet_leases WHERE active=1)`,
      paidCheckpoint: `SELECT 1 FROM factory_execution_correlations c JOIN factory_dispatch_outbox d
        ON d.correlation_id=c.correlation_id JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id
        WHERE c.request_id=? AND d.status='completed' AND d.debit_pending=0 AND d.cost_usd>0
          AND s.status='pending' AND s.error_message IS NOT NULL`,
      featureHoldReleased: `SELECT 1 FROM factory_feature_runs f WHERE f.request_id=?
        AND NOT EXISTS(SELECT 1 FROM factory_feature_advance_holds h WHERE h.feature_id=f.feature_id)`,
      featureRetired: `SELECT 1 FROM factory_feature_runs f WHERE request_id=? AND retired=1
        AND NOT EXISTS(SELECT 1 FROM factory_feature_children t WHERE t.feature_id=f.feature_id AND t.status<>'superseded')`,
      featureBlocked:
        "SELECT 1 FROM factory_feature_runs WHERE request_id=? AND failure LIKE '%Unique headings%'",
      intake:
        "SELECT 1 FROM factory_intake_outbox WHERE work_item_id=? AND status IN ('dispatched','failed')",
      // Done means its lease is released too: a restart before that leaves the step leased for a
      // whole TTL, and no rerun is claimed meanwhile.
      verification: `SELECT 1 FROM factory_candidate_jobs j
        JOIN factory_candidate_manifests m ON m.candidate_id=j.candidate_id
        WHERE j.candidate_id=? AND j.status NOT IN ('pending','running') AND NOT EXISTS (
          SELECT 1 FROM factory_fleet_leases l
          WHERE l.request_id=m.request_id AND l.step_id=m.step_id AND l.active=1
        )`,
      // Approving a passed website check waits until Factory knows whether it shows a change.
      comparison: `SELECT 1 FROM factory_check_comparisons a
        JOIN factory_evidence_verdicts v ON v.verdict_id=a.verdict_id AND v.invalidated_at_ms IS NULL
        JOIN factory_candidate_verifier_presets p ON p.candidate_id=a.candidate_id AND p.digest=a.preset
        WHERE a.candidate_id=? AND a.state<>'comparing' AND v.generation=(
          SELECT MAX(generation) FROM factory_evidence_verdicts
          WHERE criterion_id=v.criterion_id AND run_id=v.run_id
        )`,
      approval:
        "SELECT 1 FROM factory_approval_wakeups WHERE decision_id=? AND status IN ('completed','failed')",
      review:
        "SELECT 1 FROM factory_execution_correlations WHERE correlation_id=? AND repair_reason='changes_requested'",
      landing:
        "SELECT 1 FROM factory_execution_correlations WHERE correlation_id=? AND status IN ('merged','remote_unknown_parked')",
      merged:
        "SELECT 1 FROM factory_execution_correlations WHERE correlation_id=? AND status='merged'",
      opened:
        "SELECT 1 FROM factory_execution_correlations WHERE correlation_id=? AND pr_number IS NOT NULL",
      corrected:
        "SELECT 1 FROM factory_execution_correlations WHERE correlation_id=? AND status='pr_blocked' AND pr_head_sha<>repair_head_sha",
    }[milestone],
  );
  const acknowledged = yield* Deferred.make<void>();
  const check = () => {
    if (status.get(id)) Deferred.doneUnsafe(acknowledged, Effect.void);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.watch(path + "-wal", check)),
    (watcher) => Effect.sync(() => watcher.close()),
  );
  // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The CLI has no commit stream and WAL notifications can arrive early or be lost.
  yield* Effect.forkScoped(Effect.repeat(Effect.sync(check), Schedule.spaced("250 millis")), {
    startImmediately: true,
  });
  yield* Deferred.await(acknowledged);
}, Effect.scoped);

type PublicClient = Effect.Success<ReturnType<typeof connect>>["client"];

const prepareStarterChange = Effect.fn("PublicPath.prepareStarterChange")(function* (
  admin: PublicClient,
  actions: string[],
  change?: { baseVersion: number; pin: { model: string; effort: string } | null },
  actorId: string = owner,
) {
  const review = yield* prepareIntakeStarter({
    projectId,
    ...(change ? { change } : {}),
    actorId,
    digest: canonicalDefinitionSha256,
    validate: (input) => {
      actions.push("prepare");
      return admin["factory.authoring.validateDefinition"](input).pipe(
        Effect.map(({ result }) => result),
      );
    },
    save: (input) =>
      admin["factory.authoring.saveDraft"](input).pipe(Effect.map(({ draft }) => draft)),
    dryRun: (input) =>
      admin["factory.authoring.runDryRun"](input).pipe(Effect.map(({ report }) => report)),
  });
  if (review.status !== "review") return assert.fail(review.status);
  return review;
});

const publishStarter = Effect.fn("PublicPath.publishStarter")(function* (
  admin: PublicClient,
  server: Effect.Success<ReturnType<typeof start>>,
  actions: string[],
) {
  const { readiness } = yield* admin["factory.roles.listProjectMembers"]({
    projectId,
    readinessFor: SteeringAuthorId.make(owner),
  });
  assert.strictEqual(readiness?.webBuild, "configured");
  assert.isTrue(readiness?.webVerifier);
  const review = yield* prepareStarterChange(admin, actions);
  assert.isEmpty((yield* admin["factory.authoring.listDefinitions"]({ projectId })).definitions);
  assert.lengthOf((yield* admin["factory.authoring.listDrafts"]({ projectId })).drafts, 1);
  assert.isEmpty(server.providerReceipts());
  actions.push("publish");
  const { published } = yield* admin["factory.authoring.publishDraft"](review.publish);
  assert.strictEqual(published.reviewedDryRunId, review.publish.reviewedDryRunId);
  assert.strictEqual(published.canonicalSha256, review.publish.expectedCanonicalSha256);
  assert.deepStrictEqual(published.definition, review.draft.definition);
  assert.isTrue(published.isActive);
  assert.isEmpty(server.providerReceipts());
  return published;
});

const publishFromCanvas = Effect.fn("PublicPath.publishFromCanvas")(function* (
  admin: PublicClient,
  definition: WorkflowDefinitionV1,
  selected: boolean,
) {
  const validationInput = { projectId, definition, baseVersion: 0 };
  if (selected) {
    const invalid = yield* admin["factory.authoring.validateDefinition"]({
      ...validationInput,
      definition: { ...definition, entryNodeId: WorkflowNodeId.make("missing") },
    });
    assert.isFalse(invalid.result.valid);
    assert.isTrue(invalid.result.issues.some((issue) => issue.code === "missing_entry_node"));
  }
  const validation = yield* admin["factory.authoring.validateDefinition"](validationInput);
  assert.isTrue(validation.result.valid, JSON.stringify(validation.result.issues));
  const createDraft = {
    projectId,
    draftId: WorkflowDraftId.make("canvas-" + NodeCrypto.randomUUID()),
    definition,
    expectedBaseVersion: 0,
    expectedDraftRevision: 0,
  };
  const { draft } = yield* admin["factory.authoring.saveDraft"](createDraft);
  assert.deepStrictEqual((yield* admin["factory.authoring.saveDraft"](createDraft)).draft, draft);
  assert.deepStrictEqual((yield* admin["factory.authoring.listDrafts"]({ projectId })).drafts, [
    draft,
  ]);
  const target = {
    projectId,
    workflowId: definition.workflowId,
    draftId: draft.draftId,
    expectedDraftRevision: draft.draftRevision,
  };
  const unreviewed = yield* Effect.result(
    admin["factory.authoring.publishDraft"]({
      ...target,
      expectedBaseVersion: 0,
      reviewedDryRunId: DryRunId.make("nonexistent"),
      expectedCanonicalSha256: canonicalDefinitionSha256(draft.definition),
    }),
  );
  assert.strictEqual(
    unreviewed._tag,
    "Failure",
    "A locally computed digest bypassed the sandbox review",
  );
  const { report } = yield* admin["factory.authoring.runDryRun"](target);
  assert.strictEqual(report.status, "passed");
  assert.isTrue(report.sandboxIsolationVerified);
  assert.deepStrictEqual(report.draftOrVersion, {
    kind: "draft",
    draftId: draft.draftId,
    draftRevision: draft.draftRevision,
  });
  assert.isDefined(report.canonicalSha256);
  const wrongReview = {
    ...target,
    expectedBaseVersion: 0,
    reviewedDryRunId: report.dryRunId,
    expectedCanonicalSha256: Sha256Hex.make("0".repeat(64)),
  };
  const refused = yield* Effect.result(admin["factory.authoring.publishDraft"](wrongReview));
  assert.strictEqual(
    refused._tag,
    "Failure",
    "Publication accepted a different digest than the reviewed draft",
  );
  if (refused._tag === "Failure") assert.strictEqual(refused.failure._tag, "FactoryAuthoringError");
  const resaved = yield* admin["factory.authoring.saveDraft"]({
    projectId,
    draftId: draft.draftId,
    definition: draft.definition,
    expectedDraftRevision: draft.draftRevision,
    expectedBaseVersion: 0,
  });
  assert.strictEqual(resaved.draft.draftRevision, draft.draftRevision + 1);
  const current = { ...target, expectedDraftRevision: resaved.draft.draftRevision };
  const stale = yield* Effect.flip(
    admin["factory.authoring.publishDraft"]({
      ...current,
      expectedBaseVersion: 0,
      reviewedDryRunId: report.dryRunId,
      expectedCanonicalSha256: report.canonicalSha256,
    }),
  );
  assert.strictEqual(stale._tag, "FactoryAuthoringError");
  if (stale._tag === "FactoryAuthoringError") assert.strictEqual(stale.reason, "draft_conflict");
  const refreshed = yield* admin["factory.authoring.runDryRun"](current);
  assert.strictEqual(refreshed.report.canonicalSha256, report.canonicalSha256);
  const publishRequest = {
    ...current,
    expectedBaseVersion: 0,
    reviewedDryRunId: refreshed.report.dryRunId,
    expectedCanonicalSha256: report.canonicalSha256,
  };
  const { published } = yield* admin["factory.authoring.publishDraft"](publishRequest);
  assert.strictEqual(published.reviewedDryRunId, refreshed.report.dryRunId);
  assert.deepStrictEqual(
    (yield* admin["factory.authoring.publishDraft"](publishRequest)).published,
    published,
  );
  assert.isTrue(published.isActive);
  assert.strictEqual(published.canonicalSha256, report.canonicalSha256);
  if (definition.nodes.some((node) => node.nodeId === "factory-second-review")) return published;
  const revision = yield* admin["factory.authoring.saveDraft"]({
    projectId,
    definition: { ...published.definition, name: "Revised checkout" },
    expectedBaseVersion: 1,
    expectedDraftRevision: 0,
  });
  const nextTarget = {
    projectId,
    workflowId: definition.workflowId,
    draftId: revision.draft.draftId,
    expectedDraftRevision: revision.draft.draftRevision,
  };
  const review = yield* admin["factory.authoring.runDryRun"](nextTarget);
  assert.strictEqual(review.report.status, "passed");
  assert.isDefined(review.report.canonicalSha256);
  const second = yield* admin["factory.authoring.publishDraft"]({
    ...nextTarget,
    expectedBaseVersion: 1,
    reviewedDryRunId: review.report.dryRunId,
    expectedCanonicalSha256: review.report.canonicalSha256,
  });
  assert.strictEqual(second.published.definition.version, 2);
  assert.strictEqual(second.published.canonicalSha256, review.report.canonicalSha256);
  const restored = yield* admin["factory.authoring.rollbackVersion"]({
    projectId,
    workflowId: definition.workflowId,
    expectedActiveVersion: 2,
    targetVersion: 1,
    reason: "Keep the original checkout workflow",
  });
  assert.strictEqual(restored.active.canonicalSha256, published.canonicalSha256);
  const retained = yield* admin["factory.authoring.getDefinition"]({
    projectId,
    workflowId: definition.workflowId,
    version: 2,
  });
  assert.strictEqual(retained.record.canonicalSha256, second.published.canonicalSha256);
  assert.isFalse(retained.record.isActive);
  return published;
});

const invitePm = Effect.fn("PublicPath.invitePm")(function* (
  server: Effect.Success<ReturnType<typeof start>>,
) {
  const send = (subject: string, command: unknown) =>
    HttpClient.execute(
      HttpClientRequest.post(server.origin + "/api/factory/invitations").pipe(
        HttpClientRequest.bearerToken(server.sessionFor(subject)),
        HttpClientRequest.bodyJsonUnsafe(command),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.provide(FetchHttpClient.layer),
    );
  const { recipient } = yield* send(actorId, { action: "identity" }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ recipient: Schema.String }))),
  );
  const { token } = yield* send(owner, {
    action: "create",
    projectId,
    recipient,
    role: "pm",
    duration: "day",
    submitWork: true,
  }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ token: Schema.String }))),
  );
  const { invitation } = yield* send(actorId, { action: "inspect", token }).pipe(
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(
        Schema.Struct({
          invitation: Schema.Struct({
            projectId: ProjectId,
            role: Schema.String,
            submitWork: Schema.Boolean,
            guestDurationMs: Schema.Number,
          }),
        }),
      ),
    ),
  );
  assert.deepStrictEqual(invitation, {
    projectId,
    role: "pm",
    submitWork: true,
    guestDurationMs: 86_400_000,
  });
  const accepted = yield* send(actorId, {
    action: "accept",
    token,
    displayName: "Checkout PM",
  }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ actorId: SteeringAuthorId }))),
  );
  return accepted.actorId;
});

// A PM chat must keep review:release, so the gate not named release sits between build and review.
const withShipGate = (workflow: WorkflowDefinitionV1): WorkflowDefinitionV1 => {
  const [build, review] = workflow.nodes;
  const signoff = WorkflowNodeId.make("signoff");
  return {
    ...workflow,
    nodes: [
      build!,
      {
        nodeId: signoff,
        kind: "approval_gate",
        label: "Sign off build",
        approvalGate: {
          gateId: "ship",
          requiredRole: "owner",
          promptTitle: "Sign off this build?",
          removableOnlyWithPermission: "remove_approval_gate",
        },
      },
      review!,
    ],
    edges: [
      { edgeId: "build-signoff", fromNodeId: build!.nodeId, toNodeId: signoff },
      { edgeId: "signoff-review", fromNodeId: signoff, toNodeId: review!.nodeId },
    ],
    layout: { ...workflow.layout, [signoff]: { x: 220, y: 200 } },
  };
};

const withRemoteCheck = (
  workflow: WorkflowDefinitionV1,
  besideReview = false,
): WorkflowDefinitionV1 => {
  const check = WorkflowNodeId.make("check");
  const split = WorkflowNodeId.make("split");
  const join = WorkflowNodeId.make("join");
  const [build, review] = workflow.nodes;
  return {
    ...workflow,
    nodes: [
      ...workflow.nodes,
      {
        nodeId: check,
        kind: "trusted_action",
        label: "Check checkout",
        trustedAction: {
          actionId: TrustedActionId.make(checkAction),
          version: 1,
          contentSha256: Sha256Hex.make(sha256Hex(checkScript)),
          displayLabel: "Check checkout",
          editable: false,
        },
      },
      ...(besideReview
        ? [
            {
              nodeId: split,
              kind: "fanout" as const,
              label: "Check and review",
              fanOutBounds: { maxBranches: 2, maxConcurrency: 2, joinNodeId: join },
            },
            {
              nodeId: join,
              kind: "join" as const,
              label: "Both done",
              fanOutNodeId: split,
              joinPolicy: "all" as const,
            },
          ]
        : []),
    ],
    edges: besideReview
      ? [
          { edgeId: "build-split", fromNodeId: build!.nodeId, toNodeId: split },
          ...[check, review!.nodeId].flatMap((branch) => [
            { edgeId: `split-${branch}`, fromNodeId: split, toNodeId: branch },
            { edgeId: `${branch}-join`, fromNodeId: branch, toNodeId: join },
          ]),
        ]
      : [
          { edgeId: "build-check", fromNodeId: build!.nodeId, toNodeId: check },
          { edgeId: "check-review", fromNodeId: check, toNodeId: review!.nodeId },
        ],
    layout: {
      ...workflow.layout,
      [check]: { x: 220, y: 200 },
      ...(besideReview ? { [split]: { x: 80, y: 200 }, [join]: { x: 360, y: 200 } } : {}),
    },
  };
};

const setup = Effect.fn("PublicPath.setup")(function* (
  scenario: Scenario,
  meta: object,
  legacyReview = false,
) {
  const enabled = scenario !== "disabled" && scenario !== "same-title";
  const findings = scenario === "findings";
  const selected = scenario === "owner-selected" || findings;
  const server = yield* start(enabled, scenario);
  const { client: admin } = yield* connect(server, owner);
  if (enabled) {
    const { providers } = yield* admin["server.refreshProviders"]({
      instanceId: ProviderInstanceId.make("codex"),
      fresh: true,
      refreshModels: true,
    });
    const builder = providers.find((p) => p.instanceId === "codex");
    assert.isDefined(builder);
    assert.isTrue(builder.installed, builder.message);
    assert.isTrue(
      builder.models.some((m) => m.slug === "gpt-5.4"),
      builder.message,
    );
  }
  const { principal } = yield* admin["factory.roles.whoami"]({});
  assert.strictEqual(principal.actorId, owner);
  assert.isTrue(principal.globalOperator);
  yield* admin["projects.mutate"]({
    type: "project.create",
    commandId: CommandId.make("create-project"),
    projectId,
    title: "Checkout",
    workspaceRoot: server.repoPath,
  });
  if (scenario.endsWith("opinion")) {
    const { providers } = yield* admin["server.refreshProviders"]({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      fresh: true,
      refreshModels: true,
    });
    const claude = providers.find((p) => p.instanceId === "claudeAgent");
    assert.strictEqual(claude?.auth.status, "authenticated", claude?.message);
  }
  const starter = scenario === "starter";
  if (starter) {
    const offer = yield* admin["factory.roles.listProjectMembers"]({
      projectId,
      readinessFor: principal.actorId,
    });
    assert.isTrue(offer.canBecomeOwner);
    assert.isEmpty(offer.members);
  }
  const { member } = yield* admin["factory.roles.setProjectRole"]({
    projectId,
    actorId: principal.actorId,
    role: "owner",
    ...(starter ? { becomeOwner: true } : {}),
  });
  if (starter) {
    assert.include(member.roles, "owner");
    const list = { projectId, kind: "harness" } as const;
    const { repositorySetup } = yield* admin["factory.plugins.list"](list);
    assert.strictEqual(repositorySetup?.status, "unbound");
    if (repositorySetup?.status !== "unbound") return assert.fail("Expected a detected checkout");
    const { repoPath, repo, baseBranch, worktreeRoot, expectedUpdatedAtMs } = repositorySetup;
    assert.strictEqual(repoPath, server.repoPath);
    assert.strictEqual(repo, "fixture/checkout");
    assert.strictEqual(baseBranch, "main");
    assert.isNull(expectedUpdatedAtMs);
    const saved = yield* admin["factory.plugins.bindProject"]({
      projectId,
      pluginName: FACTORY_REPOSITORY_PLUGIN,
      expectedUpdatedAtMs,
      config: { repoPath, repo, baseBranch, worktreeRoot },
    });
    assert.isTrue(saved.binding.enabled);
    assert.strictEqual(
      (yield* admin["factory.plugins.list"](list)).repositorySetup?.status,
      "configured",
    );
    assert.isEmpty(server.providerReceipts());
  }
  const { readiness } = yield* admin["factory.roles.listProjectMembers"]({
    projectId,
    readinessFor: principal.actorId,
  }).pipe(
    Effect.repeat({
      until: (response) => response.readiness?.browserReady !== null,
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- A cold browser can still be starting when the Board responds.
      schedule: Schedule.spaced("250 millis"),
      times: 40,
    }),
  );
  const host = yield* HostProcess.Platform;
  const home = hostShellWord(host, server.home);
  const launcher =
    (host === "win32" ? "& " : "") +
    hostShellWord(host, process.execPath) +
    " " +
    hostShellWord(host, cli);
  if (scenario.endsWith("opinion"))
    assert.isTrue(readiness?.modelChoices?.find((m) => m.model === "claude-opus-5-5")?.canReview);
  const restart = (platform: "android" | "ios") =>
    `${launcher} serve --${platform}-checks --base-dir ${home} --host 127.0.0.1 --port ${new URL(server.origin).port}`;
  assert.deepStrictEqual(readiness, {
    projectId,
    ...(starter
      ? {}
      : {
          phoneChecksCommands: {
            ...(scenario.startsWith("android") || findings ? {} : { android: restart("android") }),
            ...(scenario.startsWith("ios") ? {} : { ios: restart("ios") }),
          },
        }),
    actorId: principal.actorId,
    suggestedProducts: "web",
    workflowVersion: null,
    webBuild: "missing",
    ...(scenario === "isolation-at-start" ? { isolationProblem } : {}),
    ...(scenario === "missing-runner" || findings
      ? { webVerifierDisabledBy: "web" }
      : { webBuildCommand: "node build.mjs", browserReady: scenario !== "browser-at-start" }),
    localWorker: "on_demand",
    proofStorage: "protected",
    pullRequestTarget: scenario !== "local-delivery",
    actions: {
      queueBuild: "allowed",
      publishPreview: "allowed",
      openPr: "allowed",
      deliverPr: "allowed",
      revertRun: "allowed",
    },
    previewHost: "local",
    defaultProvider: enabled ? "configured" : "unsupported",
    defaultModel: { providerFamily: "codex", model: "gpt-5.4", source: "server" },
    // A builder that is turned off offers no model to choose.
    modelChoices: scenario.endsWith("opinion")
      ? (readiness?.modelChoices ?? [])
      : enabled
        ? [
            {
              providerFamily: "codex",
              model: "gpt-5.4",
              label: "gpt-5.4",
              priced: true,
              builtInPrice: { inputUsdPer1M: 1.5, cachedInputUsdPer1M: 0.25, outputUsdPer1M: 10 },
            },
          ]
        : [],
    defaultPricing: { inputUsdPer1M: 1.5, outputUsdPer1M: 10, cachedInputUsdPer1M: 0.25 },
    execution: true,
    executionPinned: true,
    executionServerAllowed: false,
    repository: true,
    ...(scenario === "local-delivery" ? { localRepository: true } : {}),
    ...(starter ? {} : { repositoryManaged: true }),
    worktree: true,
    webVerifier: scenario !== "missing-runner" && !findings,
    webPreview: true,
    pullRequests: true,
  });
  assert.isEmpty((yield* admin["factory.authoring.listDefinitions"]({ projectId })).definitions);
  assert.isEmpty((yield* admin["factory.authoring.listDrafts"]({ projectId })).drafts);
  if (starter) assert.isDefined(readiness?.webBuildCommand);
  const { binding } = yield* admin["factory.plugins.bindProject"]({
    projectId,
    pluginName: "factory.verifier.web",
    enabled: true,
    expectedUpdatedAtMs: null,
    config: {
      schemaVersion: 1,
      ...(scenario === "feature-clash"
        ? {
            mergeChecks: [
              {
                kind: "unique_matches",
                name: "Unique headings",
                paths: ["index.html"],
                pattern: "<h1>([a-zA-Z ]+)</h1>",
              },
            ],
          }
        : {}),
      presetId: starter ? "web" : "checkout-web",
      platform: "web",
      buildCommand:
        scenario === "tool-at-start"
          ? "vite build"
          : starter
            ? readiness?.webBuildCommand
            : "node build.mjs",
      previewCommand: starter
        ? "vite preview --host 127.0.0.1 --port 4173 --strictPort"
        : "node preview.mjs",
      targetUrl: "http://127.0.0.1:4173/",
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
    secretBindings: {},
  });
  assert.isTrue(binding.enabled);
  const bindAndroid = Effect.fn("PublicPath.bindAndroid")(function* () {
    const { binding: android } = yield* admin["factory.plugins.bindProject"]({
      projectId,
      pluginName: "factory.verifier.android",
      enabled: true,
      expectedUpdatedAtMs: null,
      config: {
        schemaVersion: 1,
        presetId: "checkout-android",
        platform: "android",
        buildCommand: "node build-android.mjs",
        apkPath: "apps/mobile/android/app/build/outputs/apk/release/app-release.apk",
        packageName: "com.example.checkout",
        appLinkSchemes: ["checkout"],
        launchUrl: "checkout://home",
        ...(scenario === "android-nodevice" ? {} : { emulatorSerial: "emulator-5554" }),
        accountProvider: { mode: "none" },
        login: { mode: "none" },
      },
      secretBindings: {},
    });
    assert.isTrue(android.enabled);
  });
  if (scenario.startsWith("android") && scenario !== "android-late") yield* bindAndroid();
  if (scenario.startsWith("ios")) {
    const { binding: ios } = yield* admin["factory.plugins.bindProject"]({
      projectId,
      pluginName: "factory.verifier.ios",
      enabled: true,
      expectedUpdatedAtMs: null,
      config: {
        schemaVersion: 1,
        presetId: "checkout-ios",
        platform: "ios",
        buildCommand: "node build-ios.mjs",
        bundleId: "com.example.checkout",
        appLinkSchemes: ["checkout"],
        launchUrl: "checkout://home",
        appPath: iosApp,
        simulatorUdid,
        wdaPort: server.wdaPort,
        accountProvider: { mode: "none" },
        login: { mode: "none" },
      },
      secretBindings: {},
    });
    assert.isTrue(ios.enabled);
  }
  const proposed = selected
    ? parseSetupProposals(
        projectId,
        [
          "```factory-workflows",
          JSON.stringify([
            {
              id: findings ? "checkout-findings" : "checkout-custom",
              name: "Checkout",
              rationale: "Check scope before changing checkout.",
              steps: [
                { role: "refiner", label: "Check scope", prompt: "Confirm checkout scope." },
                ...(findings
                  ? []
                  : [
                      {
                        role: "builder",
                        label: "Build checkout",
                        prompt: "Add the approved banner.",
                      },
                    ]),
                {
                  role: "reviewer",
                  label: "Review checkout",
                  prompt: findings ? "Review the proposed scope." : "Check the committed banner.",
                },
              ],
            },
          ]),
          "```",
        ].join("\n"),
      )[0]!.definition
    : scenario.endsWith("opinion")
      ? reviewStarter(projectId, 1, {
          ...(legacyReview ? { legacy: true as const } : {}),
          model: scenario === "price-opinion" ? "claude-fable-5" : "claude-opus-5-5",
          effort: "high",
        })
      : scenario === "remote-check"
        ? withRemoteCheck(createIntakeWorkflow(projectId))
        : scenario === "remote-check-beside-review"
          ? withRemoteCheck(createIntakeWorkflow(projectId), true)
          : scenario === "renamed-gate"
            ? withShipGate(createIntakeWorkflow(projectId))
            : createIntakeWorkflow(projectId);
  if (scenario.startsWith("remote-check"))
    yield* admin["factory.fleet.registerCheck"]({
      projectId,
      actionId: checkAction,
      version: 1,
      scriptRelPath: "check.sh",
      contentSha256: sha256Hex(checkScript),
    });
  const templateInput = {
    projectId,
    templateId: "refiner",
    expectedBaseVersion: 1,
    body: "Reviewed scope for {{requestId}} at {{stepId}} revision {{intentRevision}}.",
    note: "Checkout scope",
  } as const;
  const prompt = selected
    ? (yield* admin["factory.templates.createTemplateVersion"](templateInput)).template
    : undefined;
  if (prompt) {
    assert.strictEqual(prompt.version, 2);
    assert.strictEqual(prompt.contentSha256, sha256Hex(prompt.body));
    assert.deepStrictEqual(
      (yield* admin["factory.templates.createTemplateVersion"](templateInput)).template,
      prompt,
    );
  }
  const definition = prompt
    ? {
        ...proposed,
        nodes: proposed.nodes.map((node) =>
          node.kind === "step" && node.role === "refiner"
            ? { ...node, templateId: prompt.templateId }
            : node,
        ),
        pinnedTemplates: { ...proposed.pinnedTemplates, refiner: prompt.version },
      }
    : proposed;
  const workflowActions: string[] = [];
  const published =
    scenario === "starter"
      ? yield* publishStarter(admin, server, workflowActions)
      : yield* publishFromCanvas(admin, definition, selected);
  const afterPublication = yield* admin["factory.roles.listProjectMembers"]({
    projectId,
    readinessFor: principal.actorId,
  });
  assert.strictEqual(afterPublication.readiness?.workflowVersion, selected ? null : 1);
  assert.strictEqual(afterPublication.readiness?.webBuild, "configured");
  if (scenario === "tool-at-start")
    assert.strictEqual(afterPublication.readiness?.webToolProblem, "vite");
  if (prompt) {
    const later = yield* admin["factory.templates.createTemplateVersion"]({
      projectId,
      templateId: prompt.templateId,
      expectedBaseVersion: prompt.version,
      body: "Unreviewed replacement",
    });
    assert.strictEqual(later.template.version, 3);
    const staleTemplate = yield* Effect.flip(
      admin["factory.templates.createTemplateVersion"](templateInput),
    );
    assert.strictEqual(staleTemplate._tag, "FactoryTemplateError");
    if (staleTemplate._tag === "FactoryTemplateError")
      assert.strictEqual(staleTemplate.reason, "version_conflict");
    const pinned = yield* admin["factory.templates.getTemplateVersion"]({
      projectId,
      templateId: prompt.templateId,
      version: prompt.version,
    });
    assert.deepStrictEqual(pinned.template, prompt);
  }
  let pmActorId = actorId;
  if (starter) {
    pmActorId = yield* invitePm(server);
  } else {
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId, role: "pm" });
    yield* admin["factory.org.setProjectPolicy"]({
      projectId,
      role: "pm",
      allowedActions: [
        "read_request",
        "read_snapshot",
        "read_artifact",
        "steer",
        "approve",
        "manage_intake",
        "publish_preview",
      ],
    });
  }
  const { client: pm, readProof } = yield* connect(server, actorId);
  const identity = yield* pm["factory.roles.whoami"]({});
  assert.strictEqual(identity.principal.actorId, pmActorId);
  assert.isFalse(identity.principal.globalOperator);
  const requester = selected ? admin : pm;
  const openChat = Effect.fn("PublicPath.openChat")(function* (threadId: ThreadId) {
    yield* requester["orchestration.dispatchCommand"]({
      type: "thread.create",
      commandId: CommandId.make("create-" + threadId),
      threadId,
      projectId,
      title: starter ? "New request" : "Checkout banner",
      modelSelection: starter
        ? { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" }
        : { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return FactoryRequestId.make(threadId);
  });
  const threadId = ThreadId.make("checkout-chat");
  const firstRequest = yield* openChat(threadId);
  // Keep a portable comparison record in the JSON test report after deleting the workspace.
  const revisions: Array<Record<string, unknown>> = [];
  Object.assign(meta, {
    factory: {
      scenario,
      baseSha: server.baseSha,
      baseTree: server.baseTree,
      readiness,
      ...(prompt ? { refinerSha256: prompt.contentSha256, refinerVersion: prompt.version } : {}),
      ...(scenario === "starter" ? { workflowActions } : {}),
      workflowSha256: published.canonicalSha256,
      verifierConfigSha256: sha256Hex(JSON.stringify(canonicalizeJsonValue(binding.config))),
      revisions,
    },
  });
  const chatNames = new Map<string, string>();
  const submit = Effect.fn("PublicPath.submit")(function* (
    text: string,
    reviseFrom?: string,
    requestId = firstRequest,
    platform: "web" | "ios" | "android" = "web",
    changeBeforeQueue?: { choice: "web" | "phone"; updatedAtMs: number },
  ) {
    const brief = scenario.startsWith("clear")
      ? "Clear finished removes checked items"
      : reviseFrom
        ? "Correct the checkout banner"
        : "Add a checkout banner";
    const { session } = yield* requester["factory.ideation.startSession"]({
      ...(reviseFrom ? { reviseFrom } : {}),
      requestId,
      projectId,
      brief,
      platform,
    });
    assert.strictEqual(session.ownerActorId, selected ? owner : pmActorId);
    assert.strictEqual(session.requestId, requestId);
    const question = session.questions.find((q) => q.status === "open");
    assert.isDefined(question);
    const { sessionId } = session;
    const input = {
      requestId,
      projectId,
      title: brief,
      summary: brief,
      severity: starter ? ("medium" as const) : ("high" as const),
      targetPlatforms: [platform],
      clientSubmissionId: starter ? `approved:${sessionId}` : NodeCrypto.randomUUID(),
      ...(selected
        ? {
            workflow: {
              workflowId: definition.workflowId,
              version: published.definition.version,
              canonicalSha256: published.canonicalSha256,
            },
          }
        : {}),
    };
    const premature = yield* Effect.flip(requester["factory.intake.submitManualPush"](input));
    assert.match(premature.message, /Approve the current specification/);
    const answer = {
      sessionId,
      answers: [{ questionId: question.questionId, answerText: text }],
    };
    const discussed = yield* requester["factory.ideation.submitAnswers"](answer);
    assert.deepStrictEqual(yield* requester["factory.ideation.submitAnswers"](answer), discussed);
    const acceptance = {
      sessionId,
      stage: "discuss" as const,
      ...(scenario.startsWith("feature")
        ? {
            ...(scenario === "feature-opinion" ? { wholeFeatureCheck: "Checkout ready" } : {}),
            ...(scenario === "feature-verification"
              ? {
                  wholeFeatureCheck: encodeVisibleAnswer({
                    text: "Shipping address",
                    sequence: {
                      steps: [
                        { kind: "button", name: "Continue" },
                        { kind: "button", name: "Show address" },
                      ],
                      gone: false,
                      reload: false,
                    },
                  }),
                }
              : {}),
            tickets: [
              {
                id: "A",
                title: "Checkout title",
                text:
                  scenario === "feature-verification"
                    ? "Secure checkout\nContinue"
                    : scenario.startsWith("feature-child")
                      ? "Secure checkout\nContinue\nreload"
                      : "Secure checkout",
                dependsOn: [],
                ...(scenario === "feature-unknown"
                  ? {}
                  : { paths: scenario === "feature-lost" ? [] : ["title"] }),
              },
              {
                id: "B",
                title: "Checkout total",
                text: "Order total",
                dependsOn: scenario === "feature-prerequisites" ? ["C", "A"] : ["A"],
                paths: ["total"],
              },
              {
                id: "C",
                title: "Checkout address",
                ...(scenario === "feature-unknown"
                  ? {}
                  : { paths: scenario === "feature-lost" ? [] : ["address"] }),
                text:
                  scenario === "feature-verification"
                    ? "Shipping address\nShow address"
                    : scenario === "feature-clash"
                      ? "Secure checkout"
                      : "Shipping address",
                dependsOn: [],
              },
            ].filter(
              (t) =>
                t.id !== "B" ||
                !(scenario === "feature-unknown" || scenario === "feature-conflict"),
            ),
          }
        : {}),
      versionNumber: discussed.session.currentVersion,
    };
    if (scenario.startsWith("feature-child") && acceptance.tickets) {
      const refused = yield* Effect.flip(
        requester["factory.ideation.acceptVersion"]({
          ...acceptance,
          tickets: acceptance.tickets.map((t) => (t.id === "B" ? { ...t, text: "" } : t)),
        }),
      );
      assert.match(refused.message, /Checkout total.*see or run.*join/i);
      assert.isEmpty(server.providerReceipts());
    }
    const plan = yield* requester["factory.ideation.acceptVersion"](acceptance);
    const replay = yield* requester["factory.ideation.acceptVersion"](acceptance);
    assert.deepStrictEqual(replay.session, plan.session);
    const proposed = plan.session.versions.find(
      (v) => v.stage === "draft" && v.versionNumber === plan.session.currentVersion,
    );
    const { drafts } = yield* decodeDrafts(proposed?.content);
    assert.isNotEmpty(drafts);
    const approval = {
      sessionId,
      versionNumber: plan.session.currentVersion,
      selectedDraftIds: drafts.map((d) => d.id),
    };
    const ready = yield* requester["factory.ideation.approveDrafts"](approval);
    assert.strictEqual(ready.session.stage, "ready_for_build");
    assert.match(ready.session.frozenCriteriaSha256 ?? "", /^[a-f0-9]{64}$/);
    const { session: approved } = yield* requester["factory.ideation.getSession"]({ requestId });
    assert.strictEqual(approved.sessionId, sessionId);
    assert.strictEqual(approved.intentRevision, session.intentRevision);
    assert.strictEqual(approved.frozenCriteriaSha256, ready.session.frozenCriteriaSha256);
    const digest = approved.frozenCriteriaSha256;
    assert.isNotNull(digest);
    const criteria = approved.frozenCriteria;
    assert.isNotNull(criteria);
    assert.isNotEmpty(criteria);
    const submission = {
      ...input,
      title: criteria[0]!.title,
      summary: criteria.map((c) => c.expectedObservations.join(" · ") || c.title).join("\n"),
      targetPlatforms: [...new Set(criteria.map((c) => c.platform ?? "web"))],
      clientSubmissionId: `brief-v1:${approved.intentRevision}:${digest}:${input.clientSubmissionId}`,
    };
    const staleBrief = yield* Effect.flip(
      requester["factory.intake.submitManualPush"]({
        ...submission,
        clientSubmissionId: `brief-v1:${approved.intentRevision}:${"0".repeat(64)}:${input.clientSubmissionId}`,
      }),
    );
    assert.match(staleBrief.message, /approved brief changed/);
    if (submission.workflow) {
      if (!reviseFrom) {
        const { workflow: _selection, ...defaultRoute } = submission;
        const missing = yield* Effect.flip(admin["factory.intake.submitManualPush"](defaultRoute));
        assert.match(
          missing.message,
          /project owner to publish factory[.]intake[.]triage in Designer/,
        );
        const empty = yield* admin["factory.intake.listWorkItems"]({
          projectId,
          includeOperations: true,
        });
        assert.isEmpty(empty.workItems);
        assert.isEmpty(empty.operations ?? []);
      }
      const stale = yield* Effect.flip(
        admin["factory.intake.submitManualPush"]({
          ...submission,
          workflow: { ...submission.workflow, canonicalSha256: Sha256Hex.make("0".repeat(64)) },
        }),
      );
      assert.strictEqual(stale._tag, "FactoryIntakeError", stale.message);
      if (stale._tag === "FactoryIntakeError") assert.strictEqual(stale.reason, "invalid_input");
      const denied = yield* Effect.flip(pm["factory.intake.submitManualPush"](submission));
      assert.strictEqual(denied._tag, "FactoryIntakeError", denied.message);
      if (denied._tag === "FactoryIntakeError") assert.strictEqual(denied.reason, "not_permitted");
    }
    const revision = {
      requestId,
      brief,
      text,
      intentRevision: ready.session.intentRevision,
      criteriaSha256: digest,
    };
    revisions.push(revision);
    if (changeBeforeQueue) {
      assert.deepEqual(criteria[0]?.steps, ["Review the candidate change."]);
      yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        expectedUpdatedAtMs: changeBeforeQueue.updatedAtMs,
        config: { choice: changeBeforeQueue.choice },
      });
    }
    const accepted = yield* requester["factory.intake.submitManualPush"](submission).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          Object.assign(revision, {
            intake: isIntakeError(error) ? error.reason : error._tag,
            launches: server.providerReceipts().length,
          });
        }),
      ),
    );
    assert.isFalse(accepted.deduplicated);
    // The chat takes the request's words, also for several tickets, and keeps the first ones.
    if (!chatNames.has(requestId)) chatNames.set(requestId, brief);
    assert.strictEqual(chatTitles(server.home).get(requestId), chatNames.get(requestId));
    const { client: reconnected } = yield* connect(server, selected ? owner : actorId);
    if (starter) {
      const { session: reopened } = yield* reconnected["factory.ideation.getSession"]({
        requestId,
      });
      const { workItems } = yield* reconnected["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      const receipt = `brief-v1:${reopened.intentRevision}:${reopened.frozenCriteriaSha256}:approved:${reopened.sessionId}`;
      assert.deepStrictEqual(
        workItems
          .filter((item) => item.requestId === requestId && item.incidentKey === receipt)
          .map((item) => item.workItemId),
        [accepted.workItem.workItemId],
        "A PM reopening the approved request must recover the same Queue this work receipt",
      );
    }
    const repeated = yield* reconnected["factory.ideation.approveDrafts"](approval);
    assert.strictEqual(repeated.session.frozenCriteriaSha256, digest);
    assert.strictEqual(repeated.session.updatedAtMs, ready.session.updatedAtMs);
    const retried = yield* reconnected["factory.intake.submitManualPush"](submission);
    assert.isTrue(retried.deduplicated);
    for (const { workItem } of [accepted, retried]) {
      assert.strictEqual(workItem.workItemId, accepted.workItem.workItemId);
      assert.strictEqual(workItem.requestId, requestId);
      assert.strictEqual(workItem.projectId, projectId);
      assert.strictEqual(workItem.pmActorId, approved.ownerActorId);
      assert.strictEqual(workItem.source, "manual");
      assert.strictEqual(workItem.trigger, "manual");
      assert.strictEqual(workItem.occurrenceKey, MANUAL_PM_PUSH_OCCURRENCE_KEY);
      assert.strictEqual(workItem.incidentKey, submission.clientSubmissionId);
    }
    const record = (
      { manifest, verification }: FactoryExecutionGetCandidateManifestResult,
      trace: FactoryExecutionGetRunTraceResult,
    ) => {
      const receipts = server
        .providerReceipts()
        .filter((row) => row.criterionId === criteria[0]!.criterionId);
      assert.lengthOf(receipts, trace.dispatches.length);
      const dispatches = trace.dispatches.map(
        ({ nodeId, provider, model, attemptId, status, costUsd, pricingSource }) => {
          const receipt = receipts.find((row) => row.nodeId === nodeId);
          assert.isDefined(receipt);
          assert.strictEqual(receipt.model, model);
          return {
            nodeId,
            provider,
            model,
            attemptId,
            status,
            costUsd,
            pricingSource,
            turnId: receipt.turnId,
            threadId: receipt.threadId,
            promptSha256: receipt.promptSha256,
          };
        },
      );
      Object.assign(revision, {
        dispatches,
        headSha: manifest.headSha,
        buildDigest: manifest.buildDigest,
        verification: verification?.status ?? null,
      });
    };
    return { accepted, digest, record, revision, submission, sessionId };
  });
  return {
    server,
    pm,
    pmActorId,
    readProof,
    admin,
    submit,
    openChat,
    workflowActions,
    revisions,
    binding,
    bindAndroid,
    requestId: firstRequest,
    published,
    threadId,
  };
});

it.live.each(["out", "probe-turn", "probe-cost", "probe-remote"] as const)(
  "holds an isolated second review before builder spend for %s",
  (mode, { task }) =>
    Effect.gen(function* () {
      const { server, submit, admin, requestId } = yield* setup("opinion", task.meta);
      NodeFS.writeFileSync(NodePath.join(server.home, mode), "");
      const { accepted } = yield* submit("Secure checkout");
      yield* waitForCommit(
        server.home,
        "reviewHold",
        mode === "out" ? "%Sign in to Claude%" : "%Could not verify the Claude reviewer%",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(server.home, "opinions")));
      assert.isEmpty(server.providerReceipts());
      const { operations } = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      assert.strictEqual(operations?.[0]?.dispatchHold, "second_review");
      const off = yield* prepareStarterChange(admin, [], { baseVersion: 1, pin: null });
      const stopped = yield* postJson(
        server.origin + "/api/factory/collaboration",
        server.sessionFor(owner),
        {
          action: "settle",
          expectedStarted: true,
          projectId,
          requestId,
          workItemId: accepted.workItem.workItemId,
          expectedActorId: owner,
          revision: 0,
        },
      );
      assert.strictEqual(stopped.status, 204);
      const disabled = yield* admin["factory.authoring.publishDraft"]({
        ...off.publish,
        reviewStarterVersion: 1,
      });
      assert.strictEqual(disabled.published.definition.version, 2);
      assert.isEmpty(server.providerReceipts());
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps approval open after an isolated second review loses its receipt", ({ task }) =>
  Effect.gen(function* () {
    const { server, submit, admin, requestId } = yield* setup("opinion", task.meta);
    NodeFS.writeFileSync(NodePath.join(server.home, "crash"), "");
    const { accepted } = yield* submit("Secure checkout");
    yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
    const trace = yield* admin["factory.execution.getRunTrace"]({ projectId, requestId });
    assert.strictEqual(
      trace.checkpoints.at(-1)?.status,
      "waiting_approval",
      JSON.stringify(trace.checkpoints),
    );
    assert.strictEqual(trace.dispatches[1]?.status, "dispatched");
    assert.isNull(trace.dispatches[1]?.costUsd);
    const dispatchId = trace.dispatches[1]?.unconfirmedDispatchId;
    if (!dispatchId) return assert.fail("Missing unresolved turn");
    const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    const read = admin["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    assert.strictEqual((yield* read).secondReviews?.[0]?.status, "unknown");
    const { resolution } = yield* admin["factory.execution.settleUnresolvedDispatch"]({
      projectId,
      dispatchId,
      reason: "No readable session",
    });
    assert.strictEqual(resolution.outcome, "settled_estimate");
    assert.strictEqual((yield* read).secondReviews?.[0]?.status, "estimated");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["signout", "price", "off"] as const)(
  "keeps the paid build after reviewer %s loss",
  (loss, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup(
        loss === "price" ? "price-opinion" : "opinion",
        task.meta,
      );
      const flag = NodePath.join(server.home, loss === "off" ? "pause" : "signout");
      const db = new NodeSqlite.DatabaseSync(
        NodePath.join(server.home, "userdata", "statev2.sqlite"),
        { timeout: 5000 },
      );
      try {
        const price =
          "INSERT INTO factory_model_prices VALUES ('claude','claude-fable-5',5,1,20,0,1)";
        if (loss === "price")
          db.exec(
            price +
              "; CREATE TRIGGER remove_price AFTER INSERT ON factory_candidate_manifests BEGIN DELETE FROM factory_model_prices WHERE model='claude-fable-5'; END;",
          );
        else NodeFS.writeFileSync(flag, "");
        const { accepted } = yield* submit("Secure checkout");
        let approver = admin;
        if (loss === "off") {
          yield* waitForCommit(server.home, "reviewHold", "%Sign in to Claude%");
          const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
          const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
            correlationId: correlation.correlationId,
          });
          yield* waitForCommit(server.home, "verification", manifest.candidateId);
          NodeFS.unlinkSync(NodePath.join(server.home, "probes"));
          approver = (yield* connect(
            yield* server.restart({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" }),
            owner,
          )).client;
        }
        yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
        const verify = Effect.fn("checkUnlaunched")(function* (client: PublicClient) {
          const trace = yield* client["factory.execution.getRunTrace"]({ projectId, requestId });
          assert.deepStrictEqual(
            trace.dispatches.map((d) => d.model),
            ["gpt-5.4"],
          );
          assert.strictEqual(
            trace.checkpoints.at(-1)?.status,
            "waiting_approval",
            JSON.stringify(trace.checkpoints),
          );
          const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
          const { secondReviews } = yield* client["factory.execution.getCandidateManifest"]({
            correlationId: correlation.correlationId,
          });
          assert.deepInclude(secondReviews?.[0], {
            status: "failed",
            reviewer: null,
            text: "The second review could not start. Nothing was charged.",
          });
          assert.isEmpty(
            db
              .prepare(
                "SELECT status,cost_usd FROM factory_dispatch_outbox WHERE node_id='factory-second-review'",
              )
              .all(),
          );
          assert.isFalse(NodeFS.existsSync(NodePath.join(server.home, "opinions")));
          assert.lengthOf(server.providerReceipts(), 1);
        });
        yield* verify(approver);
        if (loss === "off") assert.isFalse(NodeFS.existsSync(NodePath.join(server.home, "probes")));
        if (loss === "price") db.exec("DROP TRIGGER remove_price;" + price);
        else NodeFS.unlinkSync(flag);
        const { client } = yield* connect(
          yield* server.restart({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
          owner,
        );
        yield* verify(client);
      } finally {
        db.close();
      }
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["default", "opinion"] as const)(
  "blocks rollback across the second review during a pinned %s chat",
  (scenario, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, published } = yield* setup(scenario, task.meta);
      const baseVersion = scenario === "opinion" ? 1 : 2;
      const change = yield* prepareStarterChange(admin, [], {
        baseVersion,
        pin: scenario === "opinion" ? null : { model: "claude-opus-5-5", effort: "high" },
      });
      yield* admin["factory.authoring.publishDraft"]({
        ...change.publish,
        reviewStarterVersion: 1,
      });
      const rollback = {
        projectId,
        workflowId: published.definition.workflowId,
        reason: "Restore checkout workflow",
      };
      yield* admin["factory.authoring.rollbackVersion"]({
        ...rollback,
        expectedActiveVersion: baseVersion + 1,
        targetVersion: 1,
      });
      NodeFS.writeFileSync(NodePath.join(server.home, "hold-turn"), "");
      yield* submit("Secure checkout");
      yield* waitForCommit(server.home, "pinnedChat", projectId);
      const blocked = yield* Effect.flip(
        admin["factory.authoring.rollbackVersion"]({
          ...rollback,
          expectedActiveVersion: 1,
          targetVersion: baseVersion + 1,
        }),
      );
      const ordinary = yield* scenario === "opinion"
        ? prepareRevision(
            admin,
            createIntakeWorkflow(projectId),
            baseVersion + 1,
            "Designer without second review",
          )
        : prepareStarterChange(admin, [], {
            baseVersion: baseVersion + 1,
            pin: { model: "claude-opus-5-5", effort: "high" },
          });
      const direct = yield* Effect.flip(admin["factory.authoring.publishDraft"](ordinary.publish));
      assert.include(direct.message, "Add a checkout banner");
      assert.include(blocked.message, "Add a checkout banner");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("accepts only one of two owners changing the second review together", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin } = yield* setup("opinion", task.meta);
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId: coOwner, role: "owner" });
    const { client: other } = yield* connect(server, coOwner);
    const off = yield* prepareStarterChange(admin, [], { baseVersion: 1, pin: null });
    const swap = yield* prepareStarterChange(
      other,
      [],
      { baseVersion: 1, pin: { model: "claude-sonnet-4-6", effort: "high" } },
      coOwner,
    );
    const outcomes = yield* Effect.all(
      [
        Effect.result(
          admin["factory.authoring.publishDraft"]({ ...off.publish, reviewStarterVersion: 1 }),
        ),
        Effect.result(
          other["factory.authoring.publishDraft"]({ ...swap.publish, reviewStarterVersion: 1 }),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const winner = outcomes.findIndex((o) => o._tag === "Success");
    const won = outcomes[winner],
      lost = outcomes[1 - winner];
    if (won?._tag !== "Success" || lost?._tag !== "Failure")
      return assert.fail(JSON.stringify(outcomes));
    assert.strictEqual(
      won.success.published.canonicalSha256,
      [off, swap][winner]!.publish.expectedCanonicalSha256,
    );
    assert.strictEqual(lost.failure._tag, "FactoryAuthoringError");
    if (lost.failure._tag === "FactoryAuthoringError")
      assert.strictEqual(lost.failure.reason, "draft_conflict");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("runs an isolated second review with the pinned model", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, submit, requestId } = yield* setup("opinion", task.meta);
    const pause = NodePath.join(server.home, "pause");
    NodeFS.writeFileSync(pause, "");
    const { accepted } = yield* submit("Secure checkout");
    yield* waitForCommit(server.home, "reviewHold", "%Sign in to Claude%");
    assert.lengthOf(server.providerReceipts(), 1);
    const { correlation: before } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    const original = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: before.correlationId,
    });
    const off = yield* prepareStarterChange(admin, [], { baseVersion: 1, pin: null });
    const change = { ...off.publish, reviewStarterVersion: 1 };
    const blocked = yield* Effect.flip(admin["factory.authoring.publishDraft"](change));
    assert.include(blocked.message, "Add a checkout banner");
    // Restart the paused review only after the independent verifier has released its lease.
    yield* waitForCommit(server.home, "verification", original.manifest.candidateId);
    NodeFS.unlinkSync(pause);
    const restarted = yield* server.restart();
    const { client: pm } = yield* connect(restarted, actorId);
    yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
    const trace = yield* pm["factory.execution.getRunTrace"]({ projectId, requestId });
    assert.deepStrictEqual(
      trace.dispatches.map((d) => d.model),
      ["gpt-5.4", "claude-opus-5-5"],
      JSON.stringify(trace.checkpoints),
    );
    assert.strictEqual(trace.checkpoints.at(-1)?.status, "waiting_approval");
    const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const checked = yield* pm["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.deepStrictEqual(checked.manifest, manifest);
    assert.deepStrictEqual(checked.manifest, original.manifest);
    assert.deepStrictEqual(checked.secondReviews, [
      {
        ticket: null,
        head: manifest.headSha,
        builder: "gpt-5.4",
        reviewer: "claude-opus-5-5",
        status: "opinion",
        text: "An opinion",
      },
    ]);
    assert.lengthOf(server.providerReceipts(), 1);
    assert.strictEqual(checked.verification?.status, "verified");
    const call = JSON.parse(NodeFS.readFileSync(NodePath.join(server.home, "opinions"), "utf8"));
    assert.include(call.prompt, "diff --git");
    assert.include(call.prompt, "Secure checkout");
    assert.include(call.prompt, "Add a checkout banner");
    const { client: ownerClient } = yield* connect(restarted, owner);
    const { published } = yield* ownerClient["factory.authoring.publishDraft"](change);
    assert.lengthOf(published.definition.nodes, 2);
    const pin = { model: "claude-opus-5-5", effort: "high" };
    const on = yield* prepareStarterChange(ownerClient, [], { baseVersion: 2, pin });
    const enabled = yield* ownerClient["factory.authoring.publishDraft"]({
      ...on.publish,
      reviewStarterVersion: 2,
    });
    assert.strictEqual(enabled.published.definition.version, 3);
    const { readiness } = yield* ownerClient["factory.roles.listProjectMembers"]({
      projectId,
      readinessFor: SteeringAuthorId.make(owner),
    });
    assert.deepStrictEqual(readiness?.secondReview, pin);
    assert.isFalse(NodeFS.existsSync(call.cwd));
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "publishes the recommended workflow in two owner actions and accepts the first PM request",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, admin, pm, pmActorId, requestId, submit, workflowActions, published } =
        yield* setup("starter", task.meta);
      assert.deepStrictEqual(workflowActions, ["prepare", "publish"]);
      const { overrides } = yield* admin["factory.org.getRolePolicies"]({ projectId });
      assert.isEmpty(overrides, "The starter must not grant intake administration to every PM");
      const { readiness, members } = yield* pm["factory.roles.listProjectMembers"]({
        projectId,
        readinessFor: pmActorId,
      });
      const invited = members.find((member) => member.actorId === pmActorId);
      assert.isDefined(invited);
      assert.isTrue(invited.submitWork);
      assert.deepStrictEqual(invited.roles, ["pm"]);
      assert.isDefined(
        invited.expiresAtMsByRole?.pm,
        "Missing the Team invitation's 24-hour limit",
      );
      assert.strictEqual(invited.expiresAtMsByRole.pm - invited.updatedAtMs, 86_400_000);
      assert.strictEqual(readiness?.actions?.queueBuild, "allowed");
      assert.strictEqual(readiness?.actions?.publishPreview, "role_required");
      assert.strictEqual(readiness?.workflowVersion, 1);
      assert.isEmpty(server.providerReceipts());
      const { accepted, record } = yield* submit("Secure checkout");
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", accepted.workItem.workItemId),
      );
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(correlation.workflowDigest, published.canonicalSha256);
      assert.strictEqual(correlation.pmActorId, pmActorId);
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      const verified = yield* pm["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(verified.verification?.status, "verified");
      assert.lengthOf(server.providerReceipts(), 1);
      assert.sameMembers(
        [...chatTitles(server.home).values()],
        ["Add a checkout banner", "Build: Add a checkout banner"],
      );
      record(verified, yield* pm["factory.execution.getRunTrace"]({ projectId, requestId }));
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((decision) => decision.state === "open");
      assert.isDefined(gate);
      const denial = yield* Effect.flip(
        pm["factory.decisions.decide"]({
          decisionId: gate.decisionId,
          commandId: CommandId.make("no-self-approval"),
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Check PM approval permissions",
          alternativesConsidered: ["Hold"],
        }),
      );
      assert.strictEqual(denial._tag, "FactoryDecisionError");
      if (denial._tag === "FactoryDecisionError")
        assert.strictEqual(denial.reason, "not_permitted");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "stops a request whose builder is unavailable before any turn and offers only the owner a restart",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, pm, admin, submit, requestId, published, threadId } = yield* setup(
        "disabled",
        task.meta,
      );
      const { accepted, revision } = yield* submit("Secure checkout");
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(correlation.workflowDigest, published.canonicalSha256);
      assert.strictEqual(correlation.pmActorId, actorId);
      assert.strictEqual(correlation.pmThreadId, threadId);
      // An unavailable builder is a permanent refusal: the step fails instead of retrying.
      const failed = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map(({ operations }) => operations?.[0]),
        Effect.repeat({
          until: (operation) =>
            operation?.run === "failed" && operation.runError != null && !operation.finishing,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The board has no change stream for the run ending.
          schedule: Schedule.spaced("250 millis"),
          times: 120,
        }),
      );
      const shown = JSON.stringify(failed);
      assert.strictEqual(failed?.chatId, threadId);
      assert.strictEqual(failed?.run, "failed", shown);
      assert.strictEqual(failed?.execution, "failed", shown);
      assert.isNull(failed?.head ?? null, "An unavailable builder produced a build");
      assert.strictEqual(failed?.pendingApprovals, 0);
      assert.match(failed?.runError ?? "", /No turn was sent, so nothing was charged/, shown);
      assert.match(
        failed?.runError ?? "",
        /is turned off on this server\. Turn it on in Settings → Providers, then start again\./,
        shown,
      );
      assert.strictEqual(failed?.restartable, "run", "The owner cannot start the request again");
      const trace = yield* pm["factory.execution.getRunTrace"]({ projectId, requestId });
      assert.strictEqual(trace.runId, correlation.interpretedRunId);
      assert.isEmpty(trace.dispatches);
      assert.isEmpty(server.providerReceipts(), "An unavailable builder launched a provider");
      const { correlation: stopped } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(stopped.status, "failed");
      const pmView = (yield* pm["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      })).operations?.[0];
      assert.isNotOk(pmView?.restartable, "A PM was offered Try starting again");
      assert.isNotOk(pmView?.runError, "A PM saw the owner-only failure reason");
      Object.assign(revision, { run: failed?.run ?? null, dispatches: trace.dispatches.length });
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps fresh chats with the same title distinct across a delayed retry", ({ task }) =>
  Effect.gen(function* () {
    const { pm, submit, openChat, requestId, admin, binding, server } = yield* setup(
      "same-title",
      task.meta,
    );
    const first = yield* submit("Secure checkout");
    const other = yield* openChat(ThreadId.make("another-checkout-chat"));
    const second = yield* submit("Secure checkout", undefined, other);
    assert.strictEqual(first.submission.title, second.submission.title);
    assert.strictEqual(first.submission.summary, second.submission.summary);
    assert.notStrictEqual(first.sessionId, second.sessionId);
    assert.notStrictEqual(first.accepted.workItem.workItemId, second.accepted.workItem.workItemId);
    const mismatch = yield* Effect.flip(
      pm["factory.intake.submitManualPush"]({
        ...first.submission,
        requestId: other,
      }),
    );
    assert.match(mismatch.message, /approved brief changed/);
    const replay = yield* pm["factory.intake.submitManualPush"](first.submission);
    assert.isTrue(replay.deduplicated);
    assert.strictEqual(replay.workItem.workItemId, first.accepted.workItem.workItemId);
    const board = yield* pm["factory.intake.listWorkItems"]({ projectId, includeOperations: true });
    assert.lengthOf(board.workItems, 2);
    for (const [id, receipt] of [
      [requestId, first],
      [other, second],
    ] as const) {
      const item = board.workItems.find((w) => w.requestId === id);
      assert.strictEqual(item?.workItemId, receipt.accepted.workItem.workItemId);
      const status = board.operations?.find((op) => op.workItemId === item?.workItemId);
      assert.strictEqual(status?.chatId, id);
      assert.strictEqual(status?.pendingApprovals, 0);
      Object.assign(receipt.revision, {
        intake: status?.intake ?? null,
        workItemId: item?.workItemId,
      });
    }
    const disabled = yield* admin["factory.plugins.bindProject"]({
      projectId,
      pluginName: binding.pluginName,
      enabled: false,
      expectedUpdatedAtMs: binding.updatedAtMs,
      config: binding.config,
    });
    assert.isFalse(disabled.binding.enabled);
    // A tab that retries later reaches a restarted server, not the process that took the first receipt.
    const { client: reconnected } = yield* connect(yield* server.restart(), actorId);
    const newAttempt = yield* Effect.flip(
      reconnected["factory.intake.submitManualPush"]({
        ...first.submission,
        clientSubmissionId: `brief-v1:${first.revision.intentRevision}:${first.digest}:${NodeCrypto.randomUUID()}`,
      }),
    );
    assert.match(newAttempt.message, /enable factory\.verifier\.web/i);
    const recovered = yield* reconnected["factory.intake.submitManualPush"](first.submission);
    assert.isTrue(recovered.deduplicated);
    assert.strictEqual(recovered.workItem.workItemId, first.accepted.workItem.workItemId);
    const after = yield* reconnected["factory.intake.listWorkItems"]({ projectId });
    assert.sameMembers(
      after.workItems.map((item) => item.workItemId),
      board.workItems.map((item) => item.workItemId),
    );
    assert.isEmpty(server.providerReceipts());
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "restores the verified web preview after a server restart without republishing",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, pm, submit, requestId } = yield* setup("default", task.meta);
      const { accepted, record, revision } = yield* submit("Secure checkout");
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", accepted.workItem.workItemId),
      );
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      const openInput = {
        requestId,
        candidateId: TrimmedNonEmptyString.make(manifest.candidateId),
      };
      const { client: denied } = yield* connect(server, outsider);
      const refused = yield* Effect.flip(denied["factory.preview.openBuild"](openInput));
      assert.isTrue("reason" in refused && refused.reason === "not_permitted");
      assert.strictEqual(
        yield* pm["factory.preview.openBuild"]({
          ...openInput,
          candidateId: TrimmedNonEmptyString.make("replaced"),
        }),
        "stale",
      );
      const previewInput = { requestId, verifiedCandidateId: manifest.candidateId };
      const { card } = yield* pm["factory.preview.publish"](previewInput);
      assert.strictEqual(card.state, "ready", card.edgeDetail ?? "");
      assert.isNotNull(card.previewUrl);
      assert.match(card.previewUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
      const fetchPage = HttpClient.get(card.previewUrl, { headers: { connection: "close" } }).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((bytes) => server.indexAt(manifest.headSha).equals(new Uint8Array(bytes))),
        Effect.provide(FetchHttpClient.layer),
      );
      assert.isTrue(yield* fetchPage);
      const { client: restored } = yield* connect(yield* server.restart(), actorId);
      const verified = yield* restored["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(verified.verification?.status, "verified");
      record(verified, yield* restored["factory.execution.getRunTrace"]({ projectId, requestId }));
      const cache = NodePath.join(server.home, "caches");
      const reviews = NodePath.join(cache, "review-builds");
      const [saved] = NodeFS.readdirSync(reviews);
      assert(saved);
      NodeFS.writeFileSync(NodePath.join(reviews, saved, ".size"), "too_large");
      assert.strictEqual(yield* restored["factory.preview.openBuild"](openInput), "too_large");
      assert.strictEqual(
        yield* restored["factory.preview.openBuild"]({ ...openInput, reproduce: true }),
        "too_large",
      );
      NodeFS.rmSync(reviews, { recursive: true });
      assert.strictEqual(yield* restored["factory.preview.openBuild"](openInput), "missing");
      assert.isFalse(NodeFS.existsSync(NodePath.join(cache, "review-builds")));
      const { cards } = yield* restored["factory.preview.listByRequest"]({ requestId });
      assert.lengthOf(cards, 1);
      const [visible] = cards;
      assert.isDefined(visible);
      const reachable = yield* fetchPage.pipe(Effect.orElseSucceed(() => false));
      Object.assign(revision, { previewAfterRestart: visible.state, reachable });
      assert.strictEqual(visible.cardId, card.cardId);
      assert.strictEqual(visible.state, "ready", visible.edgeDetail ?? "");
      assert.strictEqual(visible.previewUrl, card.previewUrl);
      assert.isTrue(reachable);
      const retry = yield* restored["factory.preview.publish"](previewInput);
      assert.strictEqual(retry.card.cardId, card.cardId);
      assert.strictEqual(retry.card.expiresAtMs, card.expiresAtMs);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["merge", "squash"] as const)(
  "checks a lost %s reply after a server restart without rerunning the builder",
  (mergeMethod, { task }) =>
    Effect.gen(function* () {
      const { server, pm, submit, requestId } = yield* setup("restart", task.meta);
      const { accepted, submission, record, revision } = yield* submit("Secure checkout");
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", accepted.workItem.workItemId),
      );
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      yield* waitForCommit(server.home, "comparison", manifest.candidateId);
      const before = yield* pm["factory.decisions.listForRequest"]({ requestId });
      const gate = before.decisions.find((decision) => decision.state === "open");
      assert.isDefined(gate);
      assert.strictEqual(gate.headRevision, manifest.headSha);
      const next = yield* server.restart();
      const { client: restored } = yield* connect(next, actorId);
      let { client: ownerClient } = yield* connect(next, owner);
      const [access] = yield* ownerClient
        .subscribeAuthAccess({})
        .pipe(Stream.take(1), Stream.runCollect);
      assert.isDefined(access);
      assert.strictEqual(access.type, "snapshot");
      if (access.type === "snapshot") {
        assert.sameMembers(
          access.payload.clientSessions.map((session) => session.subject),
          [owner, actorId, coOwner, outsider],
          "Reconnecting must preserve every original client session",
        );
      }
      const replay = yield* restored["factory.intake.submitManualPush"](submission);
      assert.isTrue(replay.deduplicated);
      assert.strictEqual(replay.workItem.workItemId, accepted.workItem.workItemId);
      const trace = yield* restored["factory.execution.getRunTrace"]({ projectId, requestId });
      assert.strictEqual(trace.runId, manifest.runId);
      assert.lengthOf(trace.dispatches, 1);
      assert.strictEqual(trace.dispatches[0]?.attemptId, manifest.attemptId);
      const verified = yield* restored["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(verified.verification?.status, "verified");
      record(verified, trace);
      const after = yield* ownerClient["factory.decisions.listForRequest"]({ requestId });
      assert.deepStrictEqual(
        after.decisions.filter((d) => d.state === "open").map((d) => d.decisionId),
        [gate.decisionId],
      );
      const command = {
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-after-restart"),
        action: "approve" as const,
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Reviewed the recovered checkout build.",
        alternativesConsidered: ["Request a correction"],
      };
      const approval = yield* ownerClient["factory.decisions.decide"](command);
      assert.strictEqual(approval.decision.state, "closed");
      assert.isTrue((yield* ownerClient["factory.decisions.decide"](command)).duplicate);
      const input = {
        correlationId: correlation.correlationId,
        title: "Add a checkout banner",
        summary: "Show Secure checkout",
        decisionId: gate.decisionId,
        expectedHeadSha: manifest.headSha,
        expectedBuildId: manifest.buildId,
        expectedIntentRevision: gate.intentRevision,
        mergeMethod,
      };
      server.setPrHold("view");
      const lostCreate = yield* Effect.flip(ownerClient["factory.execution.openPr"](input));
      assert.deepInclude(lostCreate, {
        _tag: "FactoryExecutionError",
        reason: "remote_unknown_parked",
        message:
          "GitHub did not confirm whether the pull request was opened. Check the pull request before opening it again.",
      });
      assert.isTrue(server.hasPr());
      const missing = yield* ownerClient["factory.execution.getCorrelation"]({ requestId });
      assert.isNull(missing.correlation.prNumber);
      assert.strictEqual(missing.correlation.pendingDelivery, "create");
      if (mergeMethod === "merge") {
        ownerClient = (yield* connect(yield* server.restart(), owner)).client;
        yield* waitForCommit(server.home, "opened", correlation.correlationId).pipe(
          Effect.timeout("15 seconds"),
        );
      } else {
        yield* ownerClient["factory.execution.checkPr"]({ ...input, expectedPrNumber: null });
      }
      const adopted = yield* ownerClient["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(adopted.correlation.prNumber, 1);
      assert.strictEqual(adopted.correlation.prHeadSha, manifest.headSha);
      assert.strictEqual(server.mergedHead(), server.baseSha);
      server.setPrHold("none");
      const opened = yield* ownerClient["factory.execution.openPr"](input);
      assert.strictEqual(opened.correlation.prNumber, 1);
      server.setPrHold(mergeMethod === "merge" ? "ci" : "protected");
      const refusal = yield* Effect.flip(ownerClient["factory.execution.deliverMergedPr"](input));
      assert.match(refusal.message, mergeMethod === "merge" ? /CI failed/ : /branch rules/);
      const held = (yield* ownerClient["factory.execution.getCorrelation"]({ requestId }))
        .correlation;
      assert.strictEqual(held.prNumber, 1);
      assert.strictEqual(held.status, mergeMethod === "merge" ? "pr_opened" : "pr_blocked");
      assert.strictEqual(held.repairReason, mergeMethod === "merge" ? "ci_failed" : null);
      assert.strictEqual(server.mergedHead(), server.baseSha);
      server.setPrHold(mergeMethod === "merge" ? "list" : "view");
      const outage = yield* Effect.flip(
        ownerClient["factory.execution.checkPr"]({ ...input, expectedPrNumber: 1 }),
      );
      assert.strictEqual(outage._tag, "FactoryExecutionError");
      const offline = yield* ownerClient["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(offline.correlation.status, "pr_blocked");
      assert.strictEqual(offline.correlation.prNumber, 1);
      assert.isTrue(offline.correlation.githubObservation?.failed);
      if (mergeMethod === "squash") {
        assert.isNumber(held.githubObservation?.checkedAt);
        assert.strictEqual(
          offline.correlation.githubObservation?.checkedAt,
          held.githubObservation?.checkedAt,
        );
      }
      assert.strictEqual(server.mergedHead(), server.baseSha);
      server.setPrHold(mergeMethod === "merge" ? "none" : "withdrawn");
      const { client: reviewer } = yield* connect(yield* server.restart(), owner);
      yield* waitForCommit(server.home, "review", correlation.correlationId).pipe(
        Effect.timeout("15 seconds"),
      );
      const reviewed = yield* reviewer["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(reviewed.correlation.repairReason, "changes_requested");
      assert.strictEqual(reviewed.correlation.prHeadSha, manifest.headSha);
      assert.strictEqual(reviewed.correlation.prNumber, 1);
      assert.strictEqual(server.mergedHead(), server.baseSha);
      server.setPrHold(mergeMethod === "merge" ? "thread-change" : "stale-base");
      const blocked = yield* Effect.flip(reviewer["factory.execution.deliverMergedPr"](input));
      assert.strictEqual(blocked._tag, "FactoryExecutionError", blocked.message);
      const moved = yield* reviewer["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(moved.correlation.status, "pr_blocked");
      assert.isNull(moved.correlation.repairReason);
      assert.strictEqual(moved.correlation.prNumber, 1);
      assert.strictEqual(server.mergedHead(), server.baseSha);
      server.setPrHold("none");
      const lost = yield* Effect.flip(reviewer["factory.execution.deliverMergedPr"](input));
      assert.deepInclude(lost, {
        _tag: "FactoryExecutionError",
        reason: "remote_unknown_parked",
        message:
          "GitHub did not confirm whether the pull request merged. Check the pull request before retrying delivery.",
      });
      const landed = server.mergedHead();
      assert.deepStrictEqual(
        server.remoteParents(),
        mergeMethod === "merge" ? [server.baseSha, manifest.headSha] : [server.baseSha],
      );
      assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
      const pending = yield* reviewer["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(pending.correlation.status, "remote_unknown_parked");
      assert.isNull(pending.correlation.mergeCommitSha);
      const { client: recovered } = yield* connect(yield* server.restart(), owner);
      const reconcile = () => recovered["factory.execution.deliverMergedPr"](input);
      yield* waitForCommit(server.home, "merged", correlation.correlationId).pipe(
        Effect.timeout("15 seconds"),
      );
      const automatic = yield* recovered["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(automatic.correlation.mergeCommitSha, landed);
      const { delivery } = yield* reconcile();
      assert.isTrue(delivery.adoptedExistingPr);
      assert.isTrue(delivery.alreadyMerged);
      assert.strictEqual(delivery.prNumber, 1);
      assert.strictEqual(delivery.mergeCommitSha, landed);
      assert.strictEqual(server.mergedHead(), landed);
      const receipt = yield* recovered["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(receipt.correlation.status, "merged");
      assert.strictEqual(receipt.correlation.mergeMethod, mergeMethod);
      assert.strictEqual(receipt.correlation.mergeCommitSha, landed);
      assert.lengthOf(server.providerReceipts(), 1);
      if (mergeMethod === "squash") {
        // The recovered receipt is as good as a confirmed one: it can be undone exactly once.
        const laterHead = server.addReleaseNote();
        const revert = () =>
          recovered["factory.execution.revertRun"]({
            sourceCorrelationId: correlation.correlationId,
            expectedMergeCommitSha: landed,
            expectedPrUrl: delivery.prUrl,
            reason: "Restore the recovered checkout",
          });
        // This scenario's host also loses the revert PR's merge reply; a retry must confirm it.
        const unconfirmed = yield* revert();
        assert.strictEqual(unconfirmed.revert.operation.status, "pr_opened");
        const rollback = yield* revert();
        assert.strictEqual(
          rollback.revert.operation.revertId,
          unconfirmed.revert.operation.revertId,
        );
        assert.strictEqual(
          rollback.revert.operation.status,
          "verified_restored",
          rollback.revert.operation.errorMessage ?? "",
        );
        assert.strictEqual(rollback.revert.operation.sourceMergeMethod, "squash");
        assert.deepStrictEqual(server.remoteParents(), [laterHead]);
        assert.strictEqual(server.changedSince(laterHead), "index.html");
        assert.strictEqual(server.changedSince(server.baseSha), "release.txt");
        const restoredHead = server.mergedHead();
        const repeated = yield* revert();
        assert.strictEqual(repeated.revert.operation.revertId, rollback.revert.operation.revertId);
        assert.strictEqual(server.mergedHead(), restoredHead);
      }
      Object.assign(revision, {
        recoveredDecision: approval.decision.state,
        mergeMethod,
        remoteHeadSha: landed,
        recoveredMergeSha: receipt.correlation.mergeCommitSha,
        deliveryStatus: receipt.correlation.status,
      });
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("runs the approved request in a leased Git worktree with a local builder", ({ task }) =>
  Effect.gen(function* () {
    const { server, pm, readProof, admin, submit, requestId } = yield* setup("default", task.meta);
    // Evidence viewers are fixed when the verifier records them, so the co-owner joins first.
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId: coOwner, role: "owner" });
    const review = Effect.fn("PublicPath.review")(function* (text: string, reviseFrom?: string) {
      const { accepted, digest, record, revision } = yield* submit(text, reviseFrom);
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", accepted.workItem.workItemId),
      );
      const trace = yield* pm["factory.execution.getRunTrace"]({ projectId, requestId });
      assert.lengthOf(trace.dispatches, 1, server.errors.join("\n"));
      assert.strictEqual(trace.dispatches[0]?.status, "completed", server.errors.join("\n"));
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      assert.strictEqual(manifest.baseSha, server.baseSha);
      assert.notStrictEqual(manifest.headSha, server.baseSha);
      assert.strictEqual(manifest.runId, trace.runId);
      assert.strictEqual(manifest.attemptId, trace.dispatches[0]?.attemptId);
      assert.deepStrictEqual(manifest.changedPaths, ["index.html"]);
      assert.strictEqual(trace.checkpoints.at(-1)?.status, "waiting_approval");
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      yield* waitForCommit(server.home, "comparison", manifest.candidateId);
      const verified = yield* pm["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      record(verified, trace);
      assert.strictEqual(
        verified.verification?.status,
        "verified",
        verified.verification?.detail ?? server.errors.join("\n"),
      );
      assert.deepStrictEqual(
        server.ownerCheckout(),
        { branch: "main", head: server.baseSha, status: "" },
        "The builder or verifier changed the owner's own checkout",
      );
      const query = { projectId, includeOperations: true };
      const requesterBoard = yield* pm["factory.intake.listWorkItems"](query);
      const requesterItem = requesterBoard.operations?.find(
        (op) => op.workItemId === accepted.workItem.workItemId,
      );
      assert.strictEqual(requesterItem?.pendingApprovals, 0);
      assert.strictEqual(requesterItem?.verification, "verified");
      const board = yield* admin["factory.intake.listWorkItems"](query);
      const active = board.operations?.find((op) => op.workItemId === accepted.workItem.workItemId);
      assert.strictEqual(active?.runId, manifest.runId);
      assert.strictEqual(active?.pendingApprovals, 1);
      assert.strictEqual(active?.verification, "verified");
      if (reviseFrom) {
        const prior = board.operations?.find(
          (op) => op.workItemId !== accepted.workItem.workItemId,
        );
        assert.strictEqual(prior?.execution, "superseded");
        assert.strictEqual(prior?.pendingApprovals, 0);
      }
      const preview = yield* pm["factory.preview.publish"]({
        requestId,
        verifiedCandidateId: manifest.candidateId,
      });
      assert.strictEqual(preview.card.state, "ready", preview.card.edgeDetail ?? "");
      assert.strictEqual(preview.card.runId, manifest.runId);
      assert.strictEqual(preview.card.testedHead, manifest.headSha);
      assert.strictEqual(preview.card.buildId, manifest.buildId);
      assert.isNotNull(preview.card.previewUrl);
      assert.match(preview.card.previewUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
      const { content, servedDigest } = yield* HttpClient.get(preview.card.previewUrl, {
        headers: { connection: "close" },
      }).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) =>
          Effect.map(response.arrayBuffer, (content) => ({
            content: new Uint8Array(content),
            servedDigest: response.headers["x-candidate-digest"],
          })),
        ),
        Effect.provide(FetchHttpClient.layer),
      );
      // The fixture builds only index.html. Reconstruct its manifest from the receiving client.
      const pageHash = NodeCrypto.createHash("sha256").update(content).digest("hex");
      const previewDigest = sha256Hex(`index.html\0${pageHash}\0${content.byteLength}\n`);
      Object.assign(revision, { previewDigest, servedDigest });
      assert.strictEqual(previewDigest, servedDigest);
      assert.strictEqual(preview.card.artifactIdentity, "web-" + previewDigest.slice(0, 16));
      assert.isTrue(server.indexAt(manifest.headSha).equals(content));
      const page = new TextDecoder().decode(content);
      assert.include(page, "<h1>" + text + "</h1>");
      assert.lengthOf(page.match(/<h1>/g) ?? [], 1);
      const scope = { requestId, runId: FactoryRunId.make(manifest.runId) };
      const report = yield* pm["factory.evidence.getRunReport"](scope);
      assert.isTrue(report.acceptance.accepted, report.acceptance.blockingReasons.join(", "));
      assert.strictEqual(report.accounting.passed, 1);
      const { artifacts } = yield* pm["factory.evidence.listArtifacts"](scope);
      const screenshot = artifacts.find(
        (artifact) => artifact.kind === "screenshot" && artifact.valid,
      );
      assert.isDefined(screenshot);
      assert.strictEqual(screenshot.binding.headRevision, manifest.headSha);
      assert.strictEqual(screenshot.binding.buildId, manifest.buildId);
      const { contentPath } = yield* pm["factory.evidence.getArtifact"]({
        artifactId: screenshot.artifactId,
      });
      const bytes = yield* readProof(contentPath);
      const screenshotSha256 = NodeCrypto.createHash("sha256")
        .update(new Uint8Array(bytes))
        .digest("hex");
      Object.assign(revision, { screenshotSha256 });
      assert.strictEqual(screenshotSha256, screenshot.binding.contentSha256);
      const { decisions } = yield* pm["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
      assert.isDefined(gate);
      assert.strictEqual(gate.sourceThreadId, requestId);
      assert.strictEqual(gate.build, manifest.buildId);
      const approval = {
        decisionId: gate.decisionId,
        commandId: CommandId.make("release-banner"),
        action: "approve" as const,
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Checked the banner on the verified checkout page.",
        alternativesConsidered: ["Hold for changes"],
      };
      assert.strictEqual(correlation.criteriaHash, digest);
      return { gate, approval, manifest, correlation, digest, revision };
    });
    const first = yield* review("Checkout banner");
    const { gate, approval, manifest, correlation, revision } = yield* review(
      "Secure checkout",
      first.digest,
    );
    assert.notStrictEqual(manifest.headSha, first.manifest.headSha);
    assert.notStrictEqual(manifest.runId, first.manifest.runId);
    assert.strictEqual(gate.intentRevision, first.gate.intentRevision + 1);
    assert.isTrue(
      yield* Effect.isFailure(
        pm["factory.preview.publish"]({
          requestId,
          verifiedCandidateId: first.manifest.candidateId,
        }),
      ),
    );
    assert.isTrue(
      yield* Effect.isFailure(
        admin["factory.decisions.decide"]({
          ...first.approval,
          commandId: CommandId.make("stale-approval"),
        }),
      ),
    );
    const denial = yield* Effect.flip(
      pm["factory.decisions.decide"]({ ...approval, commandId: CommandId.make("self-approve") }),
    );
    assert.strictEqual(denial._tag, "FactoryDecisionError");
    if (denial._tag === "FactoryDecisionError") assert.strictEqual(denial.reason, "not_permitted");
    const approved = yield* admin["factory.decisions.decide"](approval);
    assert.strictEqual(approved.decision.state, "closed");
    assert.isTrue((yield* admin["factory.decisions.decide"](approval)).duplicate);
    const deliveryInput = {
      correlationId: correlation.correlationId,
      title: "Add a checkout banner",
      expectedPrHost: "fixture.invalid",
      summary: "Show Secure checkout",
      decisionId: gate.decisionId,
      expectedHeadSha: manifest.headSha,
      expectedBuildId: manifest.buildId,
      expectedIntentRevision: gate.intentRevision,
    };
    const forbidden = yield* Effect.flip(pm["factory.execution.openPr"](deliveryInput));
    assert.strictEqual(forbidden._tag, "FactoryExecutionError");
    if (forbidden._tag === "FactoryExecutionError")
      assert.strictEqual(forbidden.reason, "not_permitted");
    const staleHost = { ...deliveryInput, expectedPrHost: "github.com" };
    const wrongHost = yield* Effect.flip(admin["factory.execution.openPr"](staleHost));
    assert.strictEqual(wrongHost._tag, "FactoryExecutionError");
    if (wrongHost._tag === "FactoryExecutionError")
      assert.strictEqual(wrongHost.reason, "not_permitted");
    const open = () => admin["factory.execution.openPr"](deliveryInput);
    server.setPrHold("moved");
    const moved = yield* Effect.flip(open());
    assert.isFalse(server.hasPr(), "The branch moved during lookup. Do not create a PR for it.");
    assert.match(moved.message, /published branch/);
    server.setPrHold("none");
    server.putBranchBack(manifest.branchName, manifest.headSha);
    const { correlation: opened } = yield* open();
    assert.strictEqual(opened.status, "pr_opened");
    assert.strictEqual(opened.prHost, "fixture.invalid");
    assert.strictEqual(opened.prHeadSha, manifest.headSha);
    assert.strictEqual(opened.prDecisionId, gate.decisionId);
    assert.strictEqual(opened.prNumber, 1);
    assert.strictEqual((yield* open()).correlation.prNumber, opened.prNumber);
    const visible = yield* pm["factory.execution.getCorrelation"]({ requestId });
    assert.strictEqual(visible.correlation.prHost, "fixture.invalid");
    assert.strictEqual(visible.correlation.prDecisionId, gate.decisionId);
    assert.strictEqual(visible.correlation.prHeadSha, manifest.headSha);
    assert.strictEqual(server.mergedHead(), server.baseSha);
    const checkInput = { ...deliveryInput, expectedPrNumber: 1 };
    const deliver = () => admin["factory.execution.deliverMergedPr"](checkInput);
    const check = () => pm["factory.execution.checkPr"](checkInput);
    const pending = yield* Effect.flip(check());
    assert.match(pending.message, /Resolve outstanding review conversations/);
    const held = (yield* pm["factory.execution.getCorrelation"]({ requestId })).correlation;
    assert.strictEqual(held.repairReason, "changes_requested");
    assert.strictEqual(held.prHeadSha, manifest.headSha);
    const amended = server.amendBranch(manifest.branchName, manifest.headSha);
    assert.notStrictEqual(amended, manifest.headSha);
    assert.strictEqual(server.treeAt(amended), server.treeAt(manifest.headSha));
    for (const refused of [
      yield* Effect.flip(deliver()),
      yield* Effect.flip(
        admin["factory.execution.deliverMergedPr"]({ ...checkInput, expectedHeadSha: amended }),
      ),
    ]) {
      assert.strictEqual(refused._tag, "FactoryExecutionError", refused.message);
      if (refused._tag === "FactoryExecutionError")
        assert.notStrictEqual(refused.reason, "not_permitted", refused.message);
    }
    const drift = (yield* pm["factory.execution.getCorrelation"]({ requestId })).correlation;
    assert.strictEqual(drift.status, "remote_unknown_parked");
    assert.strictEqual(drift.prNumber, 1);
    assert.strictEqual(drift.prHeadSha, manifest.headSha);
    assert.strictEqual(drift.prDecisionId, gate.decisionId);
    assert.strictEqual(server.mergedHead(), server.baseSha);
    server.putBranchBack(manifest.branchName, manifest.headSha, amended);
    const recovered = (yield* open()).correlation;
    assert.strictEqual(recovered.prNumber, 1);
    assert.isNull(recovered.repairReason);
    const ready = (yield* check()).correlation;
    assert.strictEqual(ready.prHost, "fixture.invalid");
    assert.strictEqual(ready.prNumber, 1);
    assert.strictEqual(ready.status, "pr_opened");
    assert.isNull(ready.repairReason);
    const differentPr = { ...deliveryInput, expectedPrNumber: 2 };
    const mismatch = yield* admin["factory.execution.deliverMergedPr"](differentPr).pipe(
      Effect.result,
    );
    assert.strictEqual(server.mergedHead(), server.baseSha);
    assert.strictEqual(mismatch._tag, "Failure");
    const refuseDelivery = Effect.fn("PublicPath.refuseDelivery")(function* (
      client: typeof pm,
      who: string,
    ) {
      const refusals = {
        openPr: yield* Effect.flip(client["factory.execution.openPr"](deliveryInput)),
        checkPr: yield* Effect.flip(client["factory.execution.checkPr"](checkInput)),
        deliverMergedPr: yield* Effect.flip(
          client["factory.execution.deliverMergedPr"](checkInput),
        ),
      };
      for (const [method, refused] of Object.entries(refusals)) {
        const context = `${who} reached ${method}: ${refused.message}`;
        assert.strictEqual(refused._tag, "FactoryExecutionError", context);
        if (refused._tag === "FactoryExecutionError")
          assert.strictEqual(refused.reason, "not_permitted", context);
      }
      assert.strictEqual(server.mergedHead(), server.baseSha, `${who} merged the PR`);
    });
    yield* refuseDelivery((yield* connect(server, outsider)).client, "A non-member");
    const { client: member } = yield* connect(server, coOwner);
    const memberCheck = (yield* member["factory.execution.checkPr"](checkInput)).correlation;
    assert.strictEqual(memberCheck.status, "pr_opened");
    const removed = yield* admin["factory.roles.revokeProjectRole"]({
      projectId,
      actorId: coOwner,
      role: "owner",
    });
    assert.isTrue(removed.revoked);
    yield* refuseDelivery(member, "A revoked owner's open connection");
    yield* refuseDelivery((yield* connect(server, coOwner)).client, "A reconnected revoked owner");
    const { delivery } = yield* deliver();
    assert.isTrue(delivery.adoptedExistingPr);
    assert.strictEqual(delivery.mergeMethod, "squash");
    assert.strictEqual(delivery.headSha, manifest.headSha);
    assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
    assert.deepStrictEqual(server.remoteParents(), [server.baseSha]);
    assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
    assert.strictEqual(delivery.prNumber, 1);
    Object.assign(revision, {
      mergeMethod: delivery.mergeMethod,
      mergeCommitSha: delivery.mergeCommitSha,
      mergedTreeSha: server.remoteTree(),
    });
    assert.strictEqual((yield* deliver()).delivery.mergeCommitSha, delivery.mergeCommitSha);
    const delivered = yield* pm["factory.execution.getCorrelation"]({ requestId });
    assert.strictEqual(delivered.correlation.mergeCommitSha, delivery.mergeCommitSha);
    assert.strictEqual(delivered.correlation.pmThreadId, requestId);
    assert.notStrictEqual(server.remoteTree(), server.baseTree);
    const laterHead = server.addReleaseNote();
    assert.strictEqual(server.changedSince(delivery.mergeCommitSha), "release.txt");
    const revert = (expectedPrUrl = delivery.prUrl) =>
      admin["factory.execution.revertRun"]({
        sourceCorrelationId: correlation.correlationId,
        expectedMergeCommitSha: delivery.mergeCommitSha,
        expectedPrUrl,
        reason: "Restore the checkout after a trial release",
      });
    const staleRevert = yield* Effect.flip(
      revert("https://previous.invalid/fixture/checkout/pull/1"),
    );
    assert.strictEqual(staleRevert._tag, "FactoryExecutionError");
    if (staleRevert._tag === "FactoryExecutionError")
      assert.strictEqual(staleRevert.reason, "not_permitted");
    assert.strictEqual(server.mergedHead(), laterHead);
    const rollback = yield* revert();
    assert.strictEqual(
      rollback.revert.operation.status,
      "verified_restored",
      rollback.revert.operation.errorMessage ?? "",
    );
    assert.strictEqual(rollback.revert.operation.revertPrNumber, 2);
    assert.strictEqual(rollback.revert.operation.sourceMergeMethod, "squash");
    assert.deepStrictEqual(server.remoteParents(), [laterHead]);
    assert.strictEqual(rollback.revert.operation.postRevertTreeSha, server.remoteTree());
    assert.isFalse(rollback.revert.exactTreeMatch);
    assert.strictEqual(server.changedSince(laterHead), "index.html");
    assert.strictEqual(server.changedSince(server.baseSha), "release.txt");
    const restoredHead = server.mergedHead();
    Object.assign(revision, {
      laterHead,
      remoteHeadSha: restoredHead,
      remoteTreeSha: server.remoteTree(),
    });
    const repeated = yield* revert();
    assert.strictEqual(repeated.revert.operation.revertId, rollback.revert.operation.revertId);
    assert.strictEqual(server.mergedHead(), restoredHead);
    assert.deepStrictEqual(server.ownerCheckout(), {
      branch: "main",
      head: server.baseSha,
      status: "",
    });
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("stops at the project turn limit before a builder can launch", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, submit, requestId } = yield* setup("owner-selected", task.meta);
    const { usage } = yield* admin["factory.org.setBudgetCap"]({
      projectId,
      scopeKind: "project",
      scopeId: TrimmedNonEmptyString.make(projectId),
      cap: { maxCostUsd: 10, maxTurns: PositiveInt.make(1) },
    });
    assert.strictEqual(usage.spentTurns, 0);
    const { accepted, revision } = yield* submit("Secure checkout");
    yield* Effect.raceFirst(
      Deferred.await(server.admissionFailed),
      waitForCommit(server.home, "intake", accepted.workItem.workItemId),
    );
    const { projectBudget } = yield* admin["factory.org.getBudgetUsage"]({ projectId });
    const trace = yield* admin["factory.execution.getRunTrace"]({ projectId, requestId });
    const { operations } = yield* admin["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    const [status] = operations ?? [];
    Object.assign(revision, {
      turns: projectBudget?.spentTurns,
      spent: projectBudget?.spentCostUsd,
      exceeded: projectBudget?.exceededReason,
      intake: status?.intake,
      execution: status?.execution,
      run: status?.run,
      hold: status?.budgetHold,
      dispatches: trace.dispatches.map((d) => [d.nodeId, d.status, d.costUsd]),
      completed: trace.completed,
      launches: server.providerReceipts().map((d) => d.nodeId),
    });
    assert.deepStrictEqual(
      server.providerReceipts().map((d) => d.nodeId),
      ["refiner-1"],
      JSON.stringify(revision),
    );
    assert.lengthOf(trace.dispatches, 1);

    assert.strictEqual(projectBudget?.spentCostUsd, trace.dispatches[0]?.costUsd);
    assert.strictEqual(projectBudget?.exceededReason, "max_turns");
    assert.strictEqual(status?.pendingApprovals, 0);
    assert.isNull(status?.head);
    assert.deepStrictEqual(
      {
        spentTurns: projectBudget?.spentTurns,
        onHold: status?.budgetHold === "max_turns" || status?.run === "budget_exceeded",
      },
      { spentTurns: 1, onHold: true },
      "Each provider turn counts once and the board must explain a project budget stop",
    );
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("lets the owner accept findings without creating a build or release approval", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, pm, submit, requestId, published } = yield* setup("findings", task.meta);
    const { accepted, revision } = yield* submit("Secure checkout");
    yield* Effect.raceFirst(
      Deferred.await(server.admissionFailed),
      waitForCommit(server.home, "intake", accepted.workItem.workItemId),
    );
    const trace = yield* admin["factory.execution.getRunTrace"]({ projectId, requestId });
    const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    assert.strictEqual(correlation.workflowDigest, published.canonicalSha256);
    assert.deepStrictEqual(trace.completed, ["refiner-1", "reviewer-2"], server.errors.join("\n"));
    const dispatches = server.providerReceipts();
    Object.assign(revision, { dispatches });
    assert.deepStrictEqual(
      dispatches.map((d) => d.nodeId),
      trace.completed,
    );
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    const open = decisions.filter((decision) => decision.state === "open");
    assert.lengthOf(open, 1);
    const gate = open[0]!;
    assert.strictEqual(gate.title, "Accept these findings?");
    assert.isNull(gate.build);
    assert.isNull(gate.headRevision);
    const board = () =>
      admin["factory.intake.listWorkItems"]({ projectId, includeOperations: true });
    const before = (yield* board()).operations?.[0];
    const requesterBoard = yield* pm["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    assert.strictEqual(requesterBoard.operations?.[0]?.pendingApprovals, 0);
    const command = {
      decisionId: gate.decisionId,
      commandId: CommandId.make("accept-findings"),
      action: "approve" as const,
      seenBinding: {
        intentRevision: gate.intentRevision,
        headRevision: gate.headRevision,
        build: gate.build,
      },
      rationale: "Reviewed the proposed checkout scope.",
      alternativesConsidered: ["Ask for a revised scope"],
    };
    const denial = yield* Effect.flip(
      pm["factory.decisions.decide"]({ ...command, commandId: CommandId.make("pm-findings") }),
    );
    assert.strictEqual(denial._tag, "FactoryDecisionError");
    if (denial._tag === "FactoryDecisionError") assert.strictEqual(denial.reason, "not_permitted");
    const approval = yield* admin["factory.decisions.decide"](command);
    assert.strictEqual(approval.decision.state, "closed");
    assert.isTrue((yield* admin["factory.decisions.decide"](command)).duplicate);
    yield* waitForCommit(server.home, "approval", gate.decisionId);
    const after = (yield* board()).operations?.[0];
    const final = yield* admin["factory.execution.getCorrelation"]({ requestId });
    assert.strictEqual(final.correlation.status, "completed");
    assert.isNull(final.correlation.prNumber);
    assert.strictEqual(server.remoteTree(), server.baseTree);
    const absent = yield* Effect.flip(
      admin["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      }),
    );
    assert.match(absent.message, /Candidate manifest not found/);
    assert.strictEqual(after?.pendingApprovals, 0);
    assert.strictEqual(before?.pendingApprovals, 1, "Board omitted the open findings decision");
    assert.strictEqual(before?.approver, gate.owner);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

// The heading "Secure checkout" spans x 8-230 px, y 21-58 px of the 1280x800 page.
const pinCases = [
  { target: "the heading", x: 0.09, y: 0.05, credited: true },
  { target: "empty space", x: 0.2, y: 0.3, credited: false },
] as const;
it.live.each(pinCases)(
  "passes the owner-selected scope to the builder and its committed page to the reviewer (pin on $target)",
  ({ x, y, credited }, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId, published } = yield* setup(
        "owner-selected",
        task.meta,
      );
      const verify = Effect.fn("PublicPath.verifySelected")(function* (
        text: string,
        reviseFrom?: string,
        expected: "verified" | "blocked" = "verified",
      ) {
        const { accepted, record } = yield* submit(text, reviseFrom);
        yield* Effect.raceFirst(
          Deferred.await(server.admissionFailed),
          waitForCommit(server.home, "intake", accepted.workItem.workItemId),
        );
        const trace = yield* admin["factory.execution.getRunTrace"]({ projectId, requestId });
        assert.deepStrictEqual(
          trace.completed,
          ["refiner-1", "build", "reviewer-3"],
          server.errors.join("\n"),
        );
        assert.deepStrictEqual(
          trace.dispatches.map((d) => d.status),
          ["completed", "completed", "completed"],
        );
        assert.strictEqual(trace.checkpoints.at(-1)?.status, "waiting_approval");
        const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
        assert.strictEqual(correlation.workflowDigest, published.canonicalSha256);
        assert.strictEqual(correlation.workflowId, published.definition.workflowId);
        assert.strictEqual(correlation.pmActorId, owner);
        const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        assert.strictEqual(
          manifest.attemptId,
          trace.dispatches.find((d) => d.nodeId === "build")?.attemptId,
        );
        assert.deepStrictEqual(manifest.changedPaths, ["index.html"]);
        yield* waitForCommit(server.home, "verification", manifest.candidateId);
        const verified = yield* admin["factory.execution.getCandidateManifest"]({
          candidateId: manifest.candidateId,
        });
        record(verified, trace);
        if (expected === "blocked") {
          // A mark that could not be checked blocks the criterion; only a checked, unchanged mark fails it.
          assert.strictEqual(verified.verification?.status, "blocked", JSON.stringify(verified));
          assert.match(
            verified.verification?.detail ?? "",
            /^Verification needs fresh evidence for every criterion\. Check the verifier details and rerun\. Criterion visible:ideation:[0-9a-f-]+:1 blocked \(no_check_executed\)\.$/,
          );
          const report = yield* admin["factory.evidence.getRunReport"]({
            requestId,
            runId: FactoryRunId.make(manifest.runId),
          });
          assert.lengthOf(report.verdicts, 1, JSON.stringify(report.verdicts));
          assert.isTrue(
            report.verdicts[0]!.observedSummary.endsWith(
              `Review marks ${reviseFrom}:1 could not be checked: "Secure checkout" was not shown at the marked place in the reviewed screenshot. Review them again on a screenshot of the current build. Build: ${isolationName}, network off.`,
            ),
            report.verdicts[0]!.observedSummary,
          );
        } else if (verified.verification?.status !== "verified") {
          const { annotations } = yield* admin["factory.ideation.listScreenshotAnnotations"]({
            projectId,
            requestId,
            includeHistorical: true,
          });
          assert.fail(
            JSON.stringify({
              job: verified.verification,
              marks: annotations.map((a) => a.dispositions),
            }),
          );
        }
        return manifest;
      });
      const manifest = yield* verify("Secure checkout");
      const { artifacts } = yield* admin["factory.evidence.listArtifacts"]({
        requestId,
        runId: FactoryRunId.make(manifest.runId),
      });
      const screenshot = artifacts.find((a) => a.kind === "screenshot" && a.valid);
      assert.isDefined(screenshot);
      const feedback = {
        projectId,
        requestId,
        artifactId: screenshot.artifactId,
        artifactSha256: screenshot.binding.contentSha256,
        headSha: screenshot.binding.headRevision,
        buildId: screenshot.binding.buildId,
        criterionId: screenshot.binding.criterionId,
        intentRevision: screenshot.binding.intentRevision,
        submissionId: "checkout-banner-pin",
        marks: [
          {
            n: 1,
            kind: "pin" as const,
            x,
            y,
            comment: 'Change "Secure checkout" to "Protected checkout"',
          },
        ],
      };
      for (const mismatch of [
        { artifactSha256: "0".repeat(64) },
        { artifactId: "missing" },
        { headSha: "1".repeat(40) },
        { buildId: "another-build" },
        { criterionId: "another-criterion" },
      ]) {
        const wrong = yield* Effect.result(
          admin["factory.ideation.submitScreenshotAnnotations"]({
            ...feedback,
            ...mismatch,
          }),
        );
        assert.strictEqual(
          wrong._tag,
          "Failure",
          "Accepted an unrelated screenshot binding: " + JSON.stringify(mismatch),
        );
      }
      const before = yield* admin["factory.ideation.getSession"]({ requestId });
      assert.strictEqual(before.session.stage, "ready_for_build");
      assert.isEmpty(before.session.annotations);
      const mark = yield* admin["factory.ideation.submitScreenshotAnnotations"](feedback);
      const retry = yield* admin["factory.ideation.submitScreenshotAnnotations"](feedback);
      assert.strictEqual(retry.annotation.annotationId, mark.annotation.annotationId);
      const after = yield* admin["factory.ideation.getSession"]({ requestId });
      assert.strictEqual(after.session.stage, "revise");
      assert.strictEqual(after.session.intentRevision, before.session.intentRevision + 1);
      assert.lengthOf(after.session.annotations, 1);
      const corrected = yield* verify(
        "Protected checkout",
        mark.annotation.annotationId,
        credited ? "verified" : "blocked",
      );
      assert.notStrictEqual(corrected.headSha, manifest.headSha);
      assert.notStrictEqual(corrected.runId, manifest.runId);
      const { annotations } = yield* admin["factory.ideation.listScreenshotAnnotations"]({
        projectId,
        requestId,
        includeHistorical: true,
      });
      assert.lengthOf(annotations, 1);
      assert.strictEqual(annotations[0]?.annotationId, mark.annotation.annotationId);
      assert.deepStrictEqual(
        annotations[0]?.dispositions.map(({ markNumber, result, reason }) =>
          credited ? [markNumber, result] : [markNumber, result, reason],
        ),
        credited
          ? [[1, "changed"]]
          : [
              [
                1,
                "unchecked",
                '"Secure checkout" was not shown at the marked place in the reviewed screenshot.',
              ],
            ],
      );
      if (credited) return;
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find(
        (decision) => decision.state === "open" && decision.build === corrected.buildId,
      );
      assert.isDefined(gate, JSON.stringify(decisions));
      if (!gate) return;
      const refused = yield* Effect.flip(
        admin["factory.decisions.decide"]({
          decisionId: gate.decisionId,
          commandId: CommandId.make("approve-unmarked-change"),
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Approve a change the mark did not confirm.",
          alternativesConsidered: ["Mark the heading again"],
        }).pipe(
          Effect.andThen(
            Effect.die("The owner approved a build whose marked change was unchecked"),
          ),
        ),
      );
      assert.deepInclude(refused, {
        _tag: "FactoryDecisionError",
        reason: "stale_binding",
        message: "This build has not been verified, so it cannot be approved. Verify it first.",
      });
      assert.strictEqual(server.mergedHead(), server.baseSha);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["ios", "android"] as const)(
  "holds an approved %s request before provider spend on a web-only starter",
  (platform, { task }) =>
    Effect.gen(function* () {
      const { server, pm, submit, requestId } = yield* setup("starter", task.meta);
      const result = yield* Effect.result(
        submit("Secure checkout", undefined, requestId, platform),
      );
      if (result._tag === "Success") {
        const { accepted, submission } = result.success;
        assert.deepStrictEqual(submission.targetPlatforms, [platform]);
        yield* Effect.raceFirst(
          Deferred.await(server.admissionFailed),
          waitForCommit(server.home, "intake", accepted.workItem.workItemId),
        );
        assert.strictEqual(server.providerReceipts().length, 0, `${platform} verifier is disabled`);
        return assert.fail(`Accepted a build without a ${platform} verifier`);
      }
      if (!isIntakeError(result.failure)) return yield* Effect.fail(result.failure);
      assert.include(result.failure.message.toLowerCase(), platform);
      const board = yield* pm["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      assert.isEmpty(board.workItems);
      assert.isEmpty(board.operations ?? []);
      assert.isEmpty(server.providerReceipts());
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

function chatTitles(home: string) {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"), {
    readOnly: true,
    timeout: 5000,
  });
  try {
    return new Map(
      db
        .prepare(
          "SELECT thread_id AS id,json_extract(payload_json,'$.title') AS title FROM orchestration_v2_projection_threads",
        )
        .all()
        .map(({ id, title }) => [String(id), String(title)]),
    );
  } finally {
    db.close();
  }
}

// Seed a later owner choice without exposing the fourth choice on the public binding yet.
function changeProduct(home: string, choice: "web" | "phone" | "both" | "other") {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"), {
    timeout: 5000,
  });
  try {
    db.prepare(
      "INSERT OR REPLACE INTO factory_plugin_project_bindings(project_id,plugin_name,config_json,secret_bindings_json,updated_at_ms) VALUES(?,?,?,'{}',1)",
    ).run(projectId, FACTORY_PRODUCTS_PLUGIN, JSON.stringify({ choice }));
    if (choice === "other") {
      db.prepare(
        "INSERT OR REPLACE INTO factory_plugin_project_bindings(project_id,plugin_name,config_json,secret_bindings_json,updated_at_ms) VALUES(?,?,?,'{}',1)",
      ).run(projectId, "factory.project-checks", '{"test":true}');
      assert.isEmpty(db.prepare("SELECT 1 FROM factory_project_admissions").all());
    }
  } finally {
    db.close();
  }
}

// Submits "Secure checkout" from a PM chat in an Android project and waits for its verification.
const verifyMobile = Effect.fn("PublicPath.verifyMobile")(function* (
  scenario: Extract<Scenario, `android${string}` | `ios${string}`>,
  meta: object,
  platform: "web" | "android" | "ios" = scenario.startsWith("ios") ? "ios" : "android",
) {
  const context = yield* setup(scenario, meta);
  const { server, pm, submit, requestId } = context;
  const switchProduct = scenario === "android-crash" || scenario === "android-touch";
  if (switchProduct) changeProduct(server.home, scenario === "android-touch" ? "both" : "phone");
  const { accepted, submission } = yield* submit("Secure checkout", undefined, requestId, platform);
  if (switchProduct) changeProduct(server.home, "other");
  assert.deepStrictEqual(submission.targetPlatforms, [platform]);
  yield* Effect.raceFirst(
    Deferred.await(server.admissionFailed),
    waitForCommit(server.home, "intake", accepted.workItem.workItemId),
  );
  const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
  const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
    correlationId: correlation.correlationId,
  });
  yield* waitForCommit(server.home, "verification", manifest.candidateId);
  const verified = yield* pm["factory.execution.getCandidateManifest"]({
    candidateId: manifest.candidateId,
  });
  const device = NodePath.join(server.home, "device");
  const lines = (path: string) =>
    NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8").trim().split("\n") : [];
  const adbCalls = () => lines(NodePath.join(device, "adb.log"));
  const simulator = NodePath.join(server.home, "simulator");
  const xcrunCalls = () => lines(NodePath.join(simulator, "xcrun.log"));
  const wdaCalls = () => lines(NodePath.join(simulator, "wda.log"));
  const scope = { requestId, runId: FactoryRunId.make(manifest.runId) };
  const report = yield* pm["factory.evidence.getRunReport"](scope);
  const shown = JSON.stringify({
    verification: verified.verification,
    report,
    adb: adbCalls(),
    xcrun: xcrunCalls(),
    wda: wdaCalls(),
    receipts: server.providerReceipts().map((receipt) => receipt.nodeId),
    errors: server.errors,
  });
  // An unverified build's open gate must refuse approval with the plain unverified message.
  const refuseApproval = Effect.fn("PublicPath.refuseMobileApproval")(function* () {
    const { decisions } = yield* context.admin["factory.decisions.listForRequest"]({ requestId });
    const gate = decisions.find((decision) => decision.state === "open");
    assert.isDefined(gate, shown);
    if (!gate) return;
    const refused = yield* Effect.flip(
      context.admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-unverified-mobile"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Approve a mobile build that was not verified.",
        alternativesConsidered: ["Hold"],
      }).pipe(
        Effect.andThen(Effect.die(`The owner approved an unverified mobile build: ${shown}`)),
      ),
    );
    assert.deepInclude(refused, {
      _tag: "FactoryDecisionError",
      reason: "stale_binding",
      message: "This build has not been verified, so it cannot be approved. Verify it first.",
    });
    assert.strictEqual(server.mergedHead(), server.baseSha);
  });
  return {
    ...context,
    manifest,
    verified,
    device,
    simulator,
    adbCalls,
    xcrunCalls,
    wdaCalls,
    scope,
    report,
    shown,
    refuseApproval,
  };
});

it.live(
  "verifies an admitted Android request on the emulator from a build made at its head",
  ({ task }) =>
    Effect.gen(function* () {
      const {
        server,
        pm,
        admin,
        readProof,
        requestId,
        manifest,
        verified,
        device,
        scope,
        report,
        shown,
      } = yield* verifyMobile("android", task.meta);
      assert.strictEqual(verified.verification?.status, "verified", shown);
      // The emulator ran the APK built from the reviewed head, not one already in the tree.
      const installed = {
        page: NodeFS.readFileSync(NodePath.join(device, "installed-page.html"), "utf8"),
      };
      assert.strictEqual(installed.page, server.indexAt(manifest.headSha).toString("utf8"), shown);
      assert.include(installed.page, "<h1>Secure checkout</h1>", shown);
      assert.isTrue(report.acceptance.accepted, report.acceptance.blockingReasons.join(", "));
      assert.strictEqual(report.accounting.passed, 1, shown);
      const { artifacts } = yield* pm["factory.evidence.listArtifacts"](scope);
      for (const kind of ["screenshot", "accessibility_tree"] as const) {
        const artifact = artifacts.find((item) => item.kind === kind && item.valid);
        assert.isDefined(artifact, `No ${kind} proof: ${shown}`);
        assert.strictEqual(artifact.binding.headRevision, manifest.headSha);
        const { contentPath } = yield* pm["factory.evidence.getArtifact"]({
          artifactId: artifact.artifactId,
        });
        const bytes = new Uint8Array(yield* readProof(contentPath));
        assert.strictEqual(
          NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          artifact.binding.contentSha256,
        );
        if (kind === "accessibility_tree")
          assert.include(new TextDecoder().decode(bytes), "Secure checkout");
      }
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((decision) => decision.state === "open");
      assert.isDefined(gate, shown);
      const approved = yield* admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-android"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "The Android build showed the approved checkout text",
        alternativesConsidered: ["Hold"],
      });
      assert.strictEqual(approved.decision.state, "closed");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("fails an Android request whose app crashes after it starts on the emulator", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, adbCalls, refuseApproval } = yield* verifyMobile(
      "android-crash",
      task.meta,
    );
    assert.strictEqual(verified.verification?.status, "failed", shown);
    const failure = report.verdicts.find((v) => v.verdict === "fail");
    assert.isDefined(failure);
    assert.isNotEmpty(failure.observedSummary);
    assert.strictEqual(
      verified.verification?.detail,
      failure.observedSummary.trim().slice(0, 1000),
      shown,
    );
    assert.notInclude(verified.verification?.detail ?? "", failure.criterionId);
    assert.isFalse(report.acceptance.accepted, shown);
    // It reached the device and started the app before the crash was read.
    assert.isTrue(
      adbCalls().some(
        (call) => /"'?am'?","'?start'?"/.test(call) && call.includes("com.example.checkout"),
      ),
      shown,
    );
    assert.include(shown, "CrashedByAdbException: shell-induced crash");
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("does not check an Android request when the emulator cannot be reached", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, adbCalls, refuseApproval } = yield* verifyMobile(
      "android-offline",
      task.meta,
    );
    assert.strictEqual(verified.verification?.status, "blocked", shown);
    assert.isFalse(report.acceptance.accepted, shown);
    // Nothing past the connection attempt ran on a device.
    assert.isFalse(
      adbCalls().some((call) => /install|uninstall|"'?pm'?"|"'?am'?"/.test(call)),
      shown,
    );
    assert.include(shown, "emulator-5554");
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("does not credit Android text that only another app's window shows", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, refuseApproval } = yield* verifyMobile(
      "android-overlay",
      task.meta,
    );
    assert.strictEqual(verified.verification?.status, "failed", shown);
    assert.include(
      report.verdicts.find(({ verdict }) => verdict === "fail")?.observedSummary ?? "",
      'expected text "Secure checkout" was not visible',
      shown,
    );
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const summaries = (report: {
  readonly verdicts: ReadonlyArray<{ verdict: string; observedSummary: string }>;
}) => report.verdicts.map(({ verdict, observedSummary }) => ({ verdict, observedSummary }));

// The app's own node shows the heading in both, so only the window drawn over it stops the pass.
const coveredHeading =
  '"Secure checkout" is on the screen but under another view the verifier cannot see through, so whether a person can read it was not checked.';

it.live("fails an Android request while the system's not-responding dialog has focus", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, refuseApproval } = yield* verifyMobile(
      "android-anr",
      task.meta,
    );
    assert.strictEqual(verified.verification?.status, "failed", shown);
    assert.isFalse(report.acceptance.accepted, shown);
    const failed = summaries(report).find((item) => item.verdict === "fail");
    assert.include(
      failed?.observedSummary ?? "",
      'the system showed "Application Not Responding: com.example.checkout" in front of the app',
      shown,
    );
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("does not credit Android text that a notification is drawn over", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, refuseApproval } = yield* verifyMobile(
      "android-headsup",
      task.meta,
    );
    assert.strictEqual(verified.verification?.status, "blocked", shown);
    assert.isFalse(report.acceptance.accepted, shown);
    assert.deepInclude(
      report.verdicts.map(({ verdict, observedSummary }) => ({ verdict, observedSummary })),
      { verdict: "blocked", observedSummary: coveredHeading },
      shown,
    );
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "verifies an admitted iOS request on the simulator from a build made at its head",
  ({ task }) =>
    Effect.gen(function* () {
      const {
        server,
        admin,
        requestId,
        manifest,
        verified,
        simulator,
        report,
        shown,
        xcrunCalls,
        wdaCalls,
      } = yield* verifyMobile("ios", task.meta);
      assert.strictEqual(verified.verification?.status, "verified", shown);
      // The simulator ran the .app built from the reviewed head, not one already in the tree.
      const page = NodeFS.readFileSync(NodePath.join(simulator, "installed-page.html"), "utf8");
      assert.strictEqual(page, server.indexAt(manifest.headSha).toString("utf8"), shown);
      assert.include(page, "<h1>Secure checkout</h1>", shown);
      const install = xcrunCalls()
        .map((line) => JSON.parse(line) as ReadonlyArray<string>)
        .find((args) => args[1] === "install");
      assert.isDefined(install, shown);
      assert.strictEqual(install[2], simulatorUdid, shown);
      assert.isFalse(install[3]?.startsWith(server.repoPath), shown);
      // WebDriverAgent's screen was tied to this simulator's launch of the app.
      assert.includeMembers(
        wdaCalls(),
        ["GET /wda/activeAppInfo", "GET /source?format=json"],
        shown,
      );
      assert.isTrue(
        xcrunCalls().includes(
          JSON.stringify(["simctl", "spawn", simulatorUdid, "launchctl", "list"]),
        ),
        shown,
      );
      assert.isTrue(report.acceptance.accepted, report.acceptance.blockingReasons.join(", "));
      assert.strictEqual(report.accounting.passed, 1, shown);
      const passed = summaries(report).find((item) => item.verdict === "pass");
      assert.include(
        passed?.observedSummary ?? "",
        "no crash report from launch until 2 s after the screen was read",
        shown,
      );
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((decision) => decision.state === "open");
      assert.isDefined(gate, shown);
      const approved = yield* admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-ios"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "The simulator showed the approved checkout text",
        alternativesConsidered: ["Hold"],
      });
      assert.strictEqual(approved.decision.state, "closed");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("fails an iOS request whose app crashes after it launches on the simulator", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, refuseApproval } = yield* verifyMobile("ios-crash", task.meta);
    assert.strictEqual(verified.verification?.status, "failed", shown);
    assert.isFalse(report.acceptance.accepted, shown);
    const failed = summaries(report).find((item) => item.verdict === "fail");
    assert.isDefined(failed, shown);
    assert.include(failed.observedSummary, "EXC_CRASH (SIGSEGV)", shown);
    assert.include(
      failed.observedSummary,
      "the app's process was not running when checked, so it exited after launch",
      shown,
    );
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("does not check an iOS request when the simulator cannot be booted", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, xcrunCalls, wdaCalls, refuseApproval } = yield* verifyMobile(
      "ios-offline",
      task.meta,
    );
    assert.strictEqual(verified.verification?.status, "blocked", shown);
    assert.isFalse(report.acceptance.accepted, shown);
    assert.include(shown, simulatorUdid);
    const touched = xcrunCalls()
      .map((line) => (JSON.parse(line) as ReadonlyArray<string>)[1])
      .filter((command) => ["uninstall", "install", "launch", "erase"].includes(command ?? ""));
    assert.isEmpty(touched, shown);
    assert.isEmpty(wdaCalls(), shown);
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "does not accept a simulator app committed at the build path for an iOS request",
  ({ task }) =>
    Effect.gen(function* () {
      const { verified, report, shown, xcrunCalls, refuseApproval } = yield* verifyMobile(
        "ios-stale",
        task.meta,
      );
      assert.strictEqual(verified.verification?.status, "blocked", shown);
      assert.isFalse(report.acceptance.accepted, shown);
      assert.include(
        shown,
        `The build did not run: ${iosApp} is committed, so a build cannot be told apart from it.`,
      );
      assert.isFalse(
        xcrunCalls().some((line) => (JSON.parse(line) as ReadonlyArray<string>)[1] === "install"),
        shown,
      );
      yield* refuseApproval();
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "does not credit WebDriverAgent's screen when it is attached to another simulator",
  ({ task }) =>
    Effect.gen(function* () {
      const { verified, report, shown, refuseApproval } = yield* verifyMobile(
        "ios-foreign",
        task.meta,
      );
      assert.strictEqual(verified.verification?.status, "blocked", shown);
      assert.isFalse(report.acceptance.accepted, shown);
      assert.deepInclude(
        summaries(report),
        {
          verdict: "blocked",
          // The launch never settles on this simulator's process, so nothing is sent or read.
          observedSummary:
            "The launch URL checkout://home was not sent, because the app never came to the front: For 10 s after launch com.example.checkout was in front as process 777, not the launched process 4321, not the launched app. So the screen was not checked.",
        },
        shown,
      );
      yield* refuseApproval();
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["ios-nowda", "ios-unavailable", "android-nodevice", "android-disconnected"] as const)(
  "holds %s before a provider turn, build or approval and shows the same problem in setup",
  (scenario, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup(scenario, task.meta);
      const ios = scenario.startsWith("ios");
      const platform = ios ? "ios" : "android";
      yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        expectedUpdatedAtMs: null,
        config: { choice: "phone" },
      });
      const { phoneChecks } = yield* admin["factory.roles.listProjectMembers"]({
        projectId,
        readinessFor: SteeringAuthorId.make(owner),
      });
      const [code, message] = {
        "ios-nowda": ["wda", "Start WebDriverAgent"],
        "ios-unavailable": ["simulator", "choose an available simulator"],
        "android-nodevice": ["android", "Choose an Android emulator"],
        "android-disconnected": ["adb", "start the selected Android emulator"],
      }[scenario];
      assert.strictEqual(phoneChecks?.[platform], code);
      yield* submit("Secure checkout", undefined, requestId, platform);
      yield* Deferred.await(server.admissionFailed);
      assert.isEmpty(server.providerReceipts());
      assert.strictEqual(server.mergedHead(), server.baseSha);
      const db = new NodeSqlite.DatabaseSync(
        NodePath.join(server.home, "userdata", "statev2.sqlite"),
        { readOnly: true },
      );
      try {
        assert.isOk(
          db
            .prepare("SELECT 1 FROM factory_workflow_starter_runs WHERE error_message LIKE ?")
            .get("%" + message + "%"),
        );
        assert.isUndefined(db.prepare("SELECT 1 FROM factory_dispatch_outbox").get());
      } finally {
        db.close();
      }
      const log = NodePath.join(server.home, ios ? "simulator/xcrun.log" : "device/adb.log");
      const calls = NodeFS.existsSync(log)
        ? NodeFS.readFileSync(log, "utf8").trim().split("\n")
        : [];
      if (scenario === "android-disconnected") {
        assert.isAtLeast(calls.length, 2);
        for (const call of calls)
          assert.deepStrictEqual(JSON.parse(call), ["-s", "emulator-5554", "get-state"]);
      } else if (scenario === "ios-unavailable") {
        assert.isAtLeast(calls.length, 2);
        for (const call of calls)
          assert.deepStrictEqual(JSON.parse(call), ["simctl", "list", "devices", "-j"]);
      } else assert.isEmpty(calls);
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      assert.isEmpty(decisions.filter((decision) => decision.state === "open"));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("does not accept an APK committed at the build path for an Android request", ({ task }) =>
  Effect.gen(function* () {
    const { verified, report, shown, adbCalls, refuseApproval } = yield* verifyMobile(
      "android-stale",
      task.meta,
    );
    assert.notStrictEqual(verified.verification?.status, "verified", shown);
    assert.strictEqual(verified.verification?.status, "blocked", shown);
    assert.isFalse(report.acceptance.accepted, shown);
    assert.include(
      shown,
      "The build did not run: apps/mobile/android/app/build/outputs/apk/release/app-release.apk is committed, so a build cannot be told apart from it.",
    );
    assert.isFalse(
      adbCalls().some((call) => call.includes("install")),
      shown,
    );
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const checkComputerSetup = Effect.fn("PublicPath.checkComputerSetup")(function* (
  server: Effect.Success<ReturnType<typeof setup>>["server"],
) {
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(server.origin + "/api/factory/computer-setup").pipe(
      HttpClientRequest.bearerToken(server.sessionFor(owner)),
      HttpClientRequest.bodyJsonUnsafe({ action: "check", projectId }),
    ),
  ).pipe(Effect.provide(FetchHttpClient.layer));
  assert.strictEqual(response.status, 200);
  return yield* response.json;
});

it.live(
  "holds an approved web request before provider spend when the verifier is disabled",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, pm, admin, submit, revisions } = yield* setup("missing-runner", task.meta);
      const failure = yield* Effect.flip(submit("Secure checkout"));
      if (!isIntakeError(failure)) return yield* Effect.fail(failure);
      assert.strictEqual(failure.reason, "plugin_disabled");
      assert.match(failure.message, /server administrator.*enable.*verifier.*retry/i);
      const board = yield* pm["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      assert.isEmpty(board.workItems);
      assert.isEmpty(board.operations ?? []);
      assert.isEmpty(server.providerReceipts());
      assert.strictEqual(server.mergedHead(), server.baseSha);
      assert.lengthOf(revisions, 1, "Missing approved input from the disabled-verifier trace");
      assert.include(revisions[0], {
        text: "Secure checkout",
        intake: "plugin_disabled",
        launches: 0,
      });
      assert.propertyVal(yield* checkComputerSetup(server), "webVerifierDisabledBy", "web");
      yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        expectedUpdatedAtMs: null,
        config: { choice: "phone" },
      });
      const phone = yield* checkComputerSetup(server);
      assert.notProperty(phone, "webVerifierDisabledBy");
      assert.notProperty(phone, "webChecksOptIn");
      assert.notProperty(phone, "webChecksCommand");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["tool-at-start", "isolation-at-start"] as const)(
  "holds a web build without charging a turn for %s",
  (scenario, { task }) =>
    Effect.gen(function* () {
      const { server, submit, admin } = yield* setup(scenario, task.meta);
      const check = checkComputerSetup(server);
      const result = yield* check;
      if (scenario === "isolation-at-start") {
        assert.propertyVal(result, "isolationProblem", isolationProblem);
        assert.notProperty(result, "webToolProblem");
      } else assert.propertyVal(result, "webToolProblem", "vite");
      const { binding } = yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        expectedUpdatedAtMs: null,
        config: { choice: "phone" },
      });
      const phone = yield* check;
      assert.notProperty(phone, "webToolProblem");
      assert.notProperty(phone, "browserReady");
      const { readiness } = yield* admin["factory.roles.listProjectMembers"]({
        projectId,
        readinessFor: SteeringAuthorId.make(owner),
      });
      assert.notProperty(readiness, "webToolProblem");
      assert.notProperty(readiness, "browserReady");
      if (scenario === "isolation-at-start") {
        assert.propertyVal(phone, "isolationProblem", isolationProblem);
        assert.strictEqual(readiness?.isolationProblem, isolationProblem);
      }
      const { accepted } = yield* submit("Secure checkout");
      yield* Deferred.await(server.admissionFailed);
      assert.isEmpty(server.providerReceipts());
      assert.strictEqual(server.mergedHead(), server.baseSha);
      if (scenario === "isolation-at-start") {
        const db = new NodeSqlite.DatabaseSync(
          NodePath.join(server.home, "userdata", "statev2.sqlite"),
          { readOnly: true },
        );
        try {
          assert.isOk(
            db
              .prepare("SELECT 1 FROM factory_workflow_starter_runs WHERE error_message LIKE ?")
              .get("%" + isolationProblem),
          );
        } finally {
          db.close();
        }
        return;
      }
      yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        expectedUpdatedAtMs: binding.updatedAtMs,
        config: { choice: "web" },
      });
      assert.propertyVal(yield* check, "webToolProblem", "vite");
      NodeFS.writeFileSync(
        NodePath.join(server.home, "bin", "vite"),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then test "$#" = 1 && test ! -e build.mjs; exit $?; fi\nexec node build.mjs\n',
      );
      assert.notProperty(yield* check, "webToolProblem");
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      assert.lengthOf(server.providerReceipts(), 1);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("holds a web build before spending when the browser cannot start", ({ task }) =>
  Effect.gen(function* () {
    const { server, submit } = yield* setup("browser-at-start", task.meta);
    const refused = yield* HttpClient.execute(
      HttpClientRequest.post(server.origin + "/api/factory/computer-setup").pipe(
        HttpClientRequest.bearerToken(server.sessionFor(actorId)),
        HttpClientRequest.bodyJsonUnsafe({ action: "install-browser", projectId }),
      ),
    ).pipe(Effect.provide(FetchHttpClient.layer));
    assert.strictEqual(refused.status, 403);
    const { accepted } = yield* submit("Secure checkout");
    yield* Deferred.await(server.admissionFailed);
    assert.isEmpty(server.providerReceipts());
    assert.strictEqual(server.mergedHead(), server.baseSha);
    NodeFS.symlinkSync(
      chromium.executablePath().replace(/[/\\]chromium-\d+[/\\].*$/, ""),
      NodePath.join(server.home, "browsers"),
      "dir",
    );
    yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each([
  { scenario: "broken-build", reason: "the build drops the approved banner", expected: "failed" },
  {
    scenario: "missing-browser",
    reason: "the browser is unavailable at verification",
    expected: "blocked",
  },
] as const)("blocks approval and preview when $reason", ({ scenario, expected }, { task }) =>
  Effect.gen(function* () {
    const { server, pm, admin, submit, requestId } = yield* setup(scenario, task.meta);
    changeProduct(server.home, "web");
    const { accepted, record } = yield* submit("Secure checkout");
    changeProduct(server.home, "other");
    yield* Effect.raceFirst(
      Deferred.await(server.admissionFailed),
      waitForCommit(server.home, "intake", accepted.workItem.workItemId),
    );
    const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    assert.deepStrictEqual(manifest.changedPaths, ["index.html"]);
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const checked = yield* pm["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    record(checked, yield* pm["factory.execution.getRunTrace"]({ projectId, requestId }));
    const board = yield* pm["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    assert.strictEqual(board.operations?.[0]?.pendingApprovals, 0);
    const report = yield* pm["factory.evidence.getRunReport"]({
      requestId,
      runId: FactoryRunId.make(manifest.runId),
    });
    assert.isFalse(report.acceptance.accepted);
    assert.strictEqual(report.accounting[expected], 1);
    if (scenario === "missing-browser")
      assert.deepStrictEqual(
        report.verdicts
          .filter(({ valid }) => valid)
          .map(({ verdict, executed, blockedCause }) => ({ verdict, executed, blockedCause })),
        [{ verdict: "blocked", executed: false, blockedCause: "driver_unavailable" }],
      );
    assert.isTrue(
      yield* Effect.isFailure(
        pm["factory.preview.publish"]({ requestId, verifiedCandidateId: manifest.candidateId }),
      ),
    );
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    for (const gate of decisions.filter((decision) => decision.state === "open")) {
      assert.isTrue(
        yield* Effect.isFailure(
          admin["factory.decisions.decide"]({
            decisionId: gate.decisionId,
            commandId: CommandId.make("approve-failed-build"),
            action: "approve",
            seenBinding: {
              intentRevision: gate.intentRevision,
              headRevision: gate.headRevision,
              build: gate.build,
            },
            rationale: "Approve without passing evidence.",
            alternativesConsidered: ["Hold for changes"],
          }),
        ),
        "The owner approved an unverified candidate",
      );
    }
    assert.strictEqual(server.mergedHead(), server.baseSha);
    assert.strictEqual(
      checked.verification?.status,
      expected,
      checked.verification?.detail ?? server.errors.join("\n"),
    );
    assert.strictEqual(board.operations?.[0]?.verification, expected);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("refuses to approve a blocked build at a build-bound gate not named release", ({ task }) =>
  Effect.gen(function* () {
    const { server, pm, admin, submit, requestId } = yield* setup("renamed-gate", task.meta);
    const { accepted } = yield* submit("Secure checkout");
    yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
    const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const checked = yield* pm["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.strictEqual(checked.verification?.status, "blocked", server.errors.join("\n"));
    const gate = yield* admin["factory.decisions.listForRequest"]({ requestId }).pipe(
      Effect.map(({ decisions }) =>
        decisions.find(
          (decision) => decision.state === "open" && decision.decisionId.endsWith(":signoff:ship"),
        ),
      ),
      Effect.repeat({
        until: (open) => open !== undefined,
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Decisions have no change stream here.
        schedule: Schedule.spaced("250 millis"),
        times: 120,
      }),
    );
    assert.isDefined(gate, "The build sign-off gate never opened");
    if (!gate) return;
    assert.strictEqual(gate.headRevision, manifest.headSha);
    assert.strictEqual(gate.build, manifest.buildId);
    const refused = yield* Effect.flip(
      admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-blocked-ship"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Approve without passing evidence.",
        alternativesConsidered: ["Hold for changes"],
      }).pipe(
        Effect.andThen(
          Effect.die("The owner approved a blocked build at a gate not named release"),
        ),
      ),
    );
    assert.deepInclude(refused, {
      _tag: "FactoryDecisionError",
      reason: "stale_binding",
      message: "This build has not been verified, so it cannot be approved. Verify it first.",
    });
    const after = yield* admin["factory.decisions.listForRequest"]({ requestId });
    assert.strictEqual(
      after.decisions.find((decision) => decision.decisionId === gate.decisionId)?.state,
      "open",
    );
    assert.strictEqual(server.mergedHead(), server.baseSha);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("refuses to approve an unverified build started by a signed webhook", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin } = yield* setup("webhook", task.meta);
    yield* admin["factory.plugins.bindProject"]({
      projectId,
      pluginName: "factory.intake.sentry",
      enabled: true,
      config: {},
      secretBindings: { SENTRY_CLIENT_SECRET: sentrySigningEnv },
    });
    const body = JSON.stringify({
      action: "created",
      data: {
        issue: {
          id: "4242",
          title: "Checkout crash",
          status: "unresolved",
          firstSeen: "2026-12-01T00:00:00Z",
        },
      },
    });
    const delivered = yield* HttpClient.execute(
      HttpClientRequest.post(
        `${server.origin}/api/factory/intake/webhooks/factory.intake.sentry/${projectId}`,
      ).pipe(
        HttpClientRequest.setHeader(
          "sentry-hook-signature",
          NodeCrypto.createHmac("sha256", sentrySigningValue).update(body).digest("hex"),
        ),
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    ).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
      ),
      Effect.provide(FetchHttpClient.layer),
    );
    assert.strictEqual(delivered.status, 202, delivered.text);
    const { workItemIds } = JSON.parse(delivered.text) as { workItemIds: string[] };
    assert.lengthOf(workItemIds, 1);
    const operation = yield* admin["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    }).pipe(
      Effect.map(({ operations }) =>
        operations?.find((candidate) => candidate.workItemId === workItemIds[0]),
      ),
      Effect.repeat({
        until: (current) =>
          current?.requestId != null && (current.pendingApprovals > 0 || current.run === "failed"),
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The board has no change stream for the gate opening.
        schedule: Schedule.spaced("250 millis"),
        times: 240,
      }),
    );
    const requestId = operation?.requestId;
    assert.isTrue(
      requestId != null && operation?.pendingApprovals === 1,
      JSON.stringify({ operation, errors: server.errors }),
    );
    if (requestId == null) return;
    const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    assert.isNull(correlation.pmThreadId);
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    const gate = decisions.find(
      (decision) => decision.state === "open" && decision.decisionId.endsWith(":review:release"),
    );
    assert.isDefined(gate, JSON.stringify(decisions));
    if (!gate) return;
    const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    assert.strictEqual(gate.build, manifest.buildId);
    const checked = yield* admin["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.notStrictEqual(checked.verification?.status, "verified");
    const refused = yield* Effect.flip(
      admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-webhook-build"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Approve without passing evidence.",
        alternativesConsidered: ["Hold for changes"],
      }).pipe(
        Effect.andThen(Effect.die("The owner approved an unverified build from webhook intake")),
      ),
    );
    assert.deepInclude(
      refused,
      {
        _tag: "FactoryDecisionError",
        reason: "stale_binding",
        message: "This build has not been verified, so it cannot be approved. Verify it first.",
      },
      JSON.stringify({ message: refused.message, verification: checked.verification }),
    );
    const after = yield* admin["factory.decisions.listForRequest"]({ requestId });
    assert.strictEqual(
      after.decisions.find((decision) => decision.decisionId === gate.decisionId)?.state,
      "open",
    );
    assert.strictEqual(server.mergedHead(), server.baseSha);
    // A run without frozen criteria cannot be verified; the job must settle instead of staying queued.
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const settled = yield* admin["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.strictEqual(settled.verification?.status, "blocked");
    const board = yield* admin["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    assert.strictEqual(board.operations?.[0]?.verification, "blocked");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

function proofFiles(home: string) {
  const evidenceDir = NodePath.join(home, "userdata", "factory", "evidence");
  const blobs = NodeFS.readdirSync(evidenceDir, { recursive: true, encoding: "utf8" })
    .map((name) => NodePath.join(evidenceDir, name))
    .filter((path) => NodeFS.statSync(path).isFile())
    .map((path) => ({ path, bytes: NodeFS.readFileSync(path) }));
  assert.isNotEmpty(blobs);
  return blobs;
}

it.live.each(["missing", "changed"] as const)(
  "refuses approval, a pull request and a merge while the verified build's proof is %s",
  (damage, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup("default", task.meta);
      const { accepted } = yield* submit("Secure checkout");
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      yield* waitForCommit(server.home, "comparison", manifest.candidateId);
      const readVerification = () =>
        admin["factory.execution.getCandidateManifest"]({ candidateId: manifest.candidateId }).pipe(
          Effect.map(({ verification }) => verification),
        );
      assert.strictEqual((yield* readVerification())?.status, "verified");
      const blobs = proofFiles(server.home);
      const lose = () =>
        blobs.forEach(({ path, bytes }) =>
          damage === "missing"
            ? NodeFS.rmSync(path)
            : NodeFS.writeFileSync(path, Buffer.concat([bytes, Buffer.from("tampered")])),
        );
      const restore = () => blobs.forEach(({ path, bytes }) => NodeFS.writeFileSync(path, bytes));
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
      assert.isDefined(gate);
      const approve = (commandId: string) =>
        admin["factory.decisions.decide"]({
          decisionId: gate.decisionId,
          commandId: CommandId.make(commandId),
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Checked the banner on the verified checkout page.",
          alternativesConsidered: ["Hold"],
        });

      lose();
      assert.strictEqual((yield* readVerification())?.reverify, "proof_lost");
      const unapproved = yield* Effect.flip(
        approve("approve-without-proof").pipe(
          Effect.andThen(Effect.die(`The owner approved a build whose proof is ${damage}`)),
        ),
      );
      assert.deepInclude(unapproved, {
        _tag: "FactoryDecisionError",
        reason: "stale_binding",
        message: LOST_PROOF_DETAIL,
      });
      restore();
      yield* approve("approve-with-proof");

      const input = {
        correlationId: correlation.correlationId,
        title: "Add a checkout banner",
        summary: "Show Secure checkout",
        decisionId: gate.decisionId,
        expectedHeadSha: manifest.headSha,
        expectedBuildId: manifest.buildId,
        expectedIntentRevision: gate.intentRevision,
      };
      lose();
      const unopened = yield* Effect.flip(
        admin["factory.execution.openPr"](input).pipe(
          Effect.andThen(Effect.die(`A pull request opened while proof is ${damage}`)),
        ),
      );
      assert.deepInclude(unopened, { _tag: "FactoryExecutionError", message: LOST_PROOF_DETAIL });
      assert.isFalse(server.hasPr());
      restore();
      const { correlation: opened } = yield* admin["factory.execution.openPr"](input);
      assert.isNotNull(opened.prNumber);
      const checkInput = { ...input, expectedPrNumber: opened.prNumber ?? 0 };
      const check = () => admin["factory.execution.checkPr"](checkInput);
      // The fixture's first PR carries one review conversation that the first check resolves.
      const ready = yield* check().pipe(Effect.catch(check));
      assert.strictEqual(ready.correlation.status, "pr_opened");

      lose();
      const unmerged = yield* Effect.flip(
        admin["factory.execution.deliverMergedPr"](checkInput).pipe(
          Effect.andThen(Effect.die(`The pull request merged while proof is ${damage}`)),
        ),
      );
      assert.deepInclude(unmerged, { _tag: "FactoryExecutionError", message: LOST_PROOF_DETAIL });
      assert.strictEqual(server.mergedHead(), server.baseSha);
      restore();
      const { delivery } = yield* admin["factory.execution.deliverMergedPr"](checkInput);
      assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
      assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

// A full suite can leave this rerun pending past a minute. The poll below stays inside the 120s project timeout.
it.live("blocks a build verified again after the web verifier becomes unavailable", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, binding, submit, requestId } = yield* setup("default", task.meta);
    const { accepted } = yield* submit("Secure checkout");
    yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
    const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    const { candidateId } = manifest;
    yield* waitForCommit(server.home, "verification", candidateId);
    const { client: withoutRunner } = yield* connect(
      yield* server.restart({ T3CODE_FACTORY_WEB_VERIFIER: "0" }),
      owner,
    );
    const readVerification = () =>
      withoutRunner["factory.execution.getCandidateManifest"]({ candidateId }).pipe(
        Effect.map(({ verification }) => verification),
      );
    assert.strictEqual((yield* readVerification())?.status, "verified");
    yield* withoutRunner["factory.plugins.bindProject"]({
      projectId,
      pluginName: "factory.verifier.web",
      enabled: true,
      expectedUpdatedAtMs: binding.updatedAtMs,
      config: { ...binding.config, buildOutputDir: "dist" },
      secretBindings: {},
    });
    assert.strictEqual((yield* readVerification())?.reverify, "settings_changed");
    assert.deepStrictEqual(
      yield* withoutRunner["factory.execution.rerunCandidateVerification"]({
        candidateId,
        commandId: CommandId.make("rerun-without-runner"),
      }),
      { status: "pending", replayed: false },
    );
    const settled = yield* readVerification().pipe(
      Effect.repeat({
        until: (current) => current?.status !== "pending" && current?.status !== "running",
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Verification has no change stream here.
        schedule: Schedule.spaced("250 millis"),
        // 360 × 250ms stays inside the 120s project timeout. A full suite can leave
        // this rerun pending longer than the original minute.
        times: 360,
      }),
    );
    const report = yield* withoutRunner["factory.evidence.getRunReport"]({
      requestId,
      runId: FactoryRunId.make(manifest.runId),
    });
    assert.strictEqual(settled?.status, "blocked");
    assert.match(settled?.detail ?? "", /blocked \(driver_unavailable\)/);
    assert.deepStrictEqual(
      report.verdicts
        .filter(({ valid }) => valid)
        .map(({ verdict, executed, blockedCause }) => ({ verdict, executed, blockedCause })),
      [{ verdict: "blocked", executed: false, blockedCause: "driver_unavailable" }],
    );
    assert.isFalse(report.acceptance.accepted);
    const { decisions } = yield* withoutRunner["factory.decisions.listForRequest"]({ requestId });
    const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
    assert.isDefined(gate);
    const refused = yield* Effect.flip(
      withoutRunner["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-without-runner"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Approve without passing evidence.",
        alternativesConsidered: ["Hold for changes"],
      }).pipe(
        Effect.andThen(Effect.die("The owner approved a build its verifier could not check")),
      ),
    );
    assert.deepInclude(refused, {
      _tag: "FactoryDecisionError",
      reason: "stale_binding",
      message: "This build has not been verified, so it cannot be approved. Verify it first.",
    });
    assert.isTrue(
      yield* Effect.isFailure(
        withoutRunner["factory.preview.publish"]({ requestId, verifiedCandidateId: candidateId }),
      ),
    );
    assert.strictEqual(server.mergedHead(), server.baseSha);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "fails a turn the provider never started when the server restarts, at no charge",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, submit, admin } = yield* setup("default", task.meta);
      const hold = NodePath.join(server.home, "hold-turn");
      NodeFS.writeFileSync(hold, "");
      yield* submit("Secure checkout");
      yield* Effect.sync(() => NodeFS.existsSync(hold + ".seen")).pipe(
        Effect.repeat({
          until: (seen) => seen,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The fake provider signals only through a file.
          schedule: Schedule.spaced("250 millis"),
          times: 240,
        }),
      );
      assert.isTrue(
        NodeFS.existsSync(hold + ".seen"),
        "The builder turn never reached the provider",
      );
      const on = yield* prepareStarterChange(admin, [], {
        baseVersion: 2,
        pin: { model: "claude-opus-5-5", effort: "high" },
      });
      const change = { ...on.publish, reviewStarterVersion: 1 };
      const blocked = yield* Effect.flip(admin["factory.authoring.publishDraft"](change));
      assert.include(blocked.message, "Add a checkout banner");
      NodeFS.rmSync(hold);
      const { client: afterRestart } = yield* connect(yield* server.restart(), owner);
      const failed = yield* afterRestart["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map(({ operations }) => operations?.[0]),
        Effect.repeat({
          until: (operation) =>
            (operation?.run === "failed" && operation.runError != null && !operation.finishing) ||
            operation?.head != null,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The board has no change stream for the run ending.
          schedule: Schedule.spaced("1 second"),
          times: 300,
        }),
      );
      const shown = JSON.stringify({ failed, errors: server.errors });
      assert.strictEqual(failed?.run, "failed", shown);
      assert.strictEqual(failed?.execution, "failed", shown);
      assert.isNull(failed?.head ?? null, shown);
      assert.strictEqual(
        failed?.runError,
        'Step "build" stopped: The turn was stopped before the provider started it, for example by a server restart. No turn was sent, so nothing was charged. Try starting again. (code interrupted)',
        shown,
      );
      assert.strictEqual(failed?.restartable, "run", shown);
      assert.isNull(failed?.spendUsd ?? null, shown);
      assert.strictEqual(failed?.pendingCharges, 0, shown);
      assert.strictEqual(failed?.estimatedCharges, 0, shown);
      assert.isEmpty(server.providerReceipts(), "A held turn reached the provider's work");
      const enabled = yield* afterRestart["factory.authoring.publishDraft"](change);
      assert.strictEqual(enabled.published.definition.version, 3);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "does not continue a started turn after a restart once the project reached its dollar cap",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId, published } = yield* setup(
        "owner-selected",
        task.meta,
      );
      const capTo = (maxCostUsd: number) =>
        admin["factory.org.setBudgetCap"]({
          projectId,
          scopeKind: "project",
          scopeId: TrimmedNonEmptyString.make(projectId),
          cap: { maxCostUsd },
        });
      yield* capTo(10);
      const stall = NodePath.join(server.home, "stall-turn");
      NodeFS.writeFileSync(stall, "");
      yield* submit("Secure checkout");
      yield* Effect.sync(() => NodeFS.existsSync(stall + ".seen")).pipe(
        Effect.repeat({
          until: (seen) => seen,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The fake provider signals only through a file.
          schedule: Schedule.spaced("250 millis"),
          times: 240,
        }),
      );
      assert.isTrue(NodeFS.existsSync(stall + ".seen"), "The builder turn never started");
      const before = (yield* admin["factory.org.getBudgetUsage"]({ projectId })).projectBudget;
      const spent = before?.spentCostUsd ?? -1;
      assert.isAtLeast(spent, 0, JSON.stringify(before));
      const { usage } = yield* capTo(spent);
      assert.isTrue(usage.spentCostUsd >= usage.cap.maxCostUsd, JSON.stringify(usage));
      const starts = () =>
        NodeFS.readFileSync(stall + ".starts", "utf8")
          .split("\n")
          .filter(Boolean);
      const startsBefore = starts();
      yield* publishVersion(admin, published.definition, 2);
      const { client: afterRestart } = yield* connect(yield* server.restart(), owner);
      const ended = yield* afterRestart["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map(({ operations }) => operations?.[0]),
        Effect.repeat({
          until: (operation) =>
            (operation?.run !== "running" &&
              operation?.run !== "starting" &&
              (operation?.run !== "failed" ||
                (operation.runError != null && !operation.finishing))) ||
            starts().length > startsBefore.length,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The board has no change stream for the run ending.
          schedule: Schedule.spaced("1 second"),
          times: 300,
        }),
      );
      const after = (yield* afterRestart["factory.org.getBudgetUsage"]({ projectId }))
        .projectBudget;
      const trace = yield* afterRestart["factory.execution.getRunTrace"]({ projectId, requestId });
      const shown = JSON.stringify({
        ended,
        before,
        after,
        startsBefore,
        starts: starts(),
        receipts: server.providerReceipts().map((receipt) => receipt.nodeId),
        dispatches: trace.dispatches.map((d) => [d.nodeId, d.status, d.costUsd]),
        errors: server.errors,
      });
      assert.deepStrictEqual(starts(), startsBefore, `A turn was sent after the restart: ${shown}`);
      // The started build turn settles at its estimate; nothing is charged beyond the two turns.
      assert.deepStrictEqual(
        trace.dispatches.map((d) => [d.nodeId, d.status]),
        [
          ["refiner-1", "completed"],
          ["build", "interrupted"],
        ],
        shown,
      );
      assert.closeTo(
        after?.spentCostUsd ?? -1,
        trace.dispatches.reduce((sum, d) => sum + (d.costUsd ?? 0), 0),
        1e-9,
        shown,
      );
      assert.strictEqual(after?.spentTurns, 2, shown);
      assert.strictEqual(
        ended?.runError,
        'Step "build" stopped: The provider turn was stopped before it finished. Its recorded usage is kept. Start again when you are ready. (code interrupted)',
        shown,
      );
      assert.deepStrictEqual(
        server.providerReceipts().map((receipt) => receipt.nodeId),
        ["refiner-1"],
        shown,
      );
      assert.isNull(ended?.head ?? null, shown);
      assert.notStrictEqual(ended?.run, "running", shown);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const publishVersion = Effect.fn("PublicPath.publishVersion")(function* (
  admin: PublicClient,
  definition: WorkflowDefinitionV1,
  baseVersion: number,
) {
  const validation = yield* admin["factory.authoring.validateDefinition"]({
    projectId,
    definition,
    baseVersion,
  });
  assert.isTrue(validation.result.valid, JSON.stringify(validation.result.issues));
  const { draft } = yield* admin["factory.authoring.saveDraft"]({
    projectId,
    definition,
    expectedBaseVersion: baseVersion,
    expectedDraftRevision: 0,
  });
  const target = {
    projectId,
    workflowId: definition.workflowId,
    draftId: draft.draftId,
    expectedDraftRevision: draft.draftRevision,
  };
  const { report } = yield* admin["factory.authoring.runDryRun"](target);
  assert.strictEqual(report.status, "passed", JSON.stringify(report));
  assert.isDefined(report.canonicalSha256);
  const { published } = yield* admin["factory.authoring.publishDraft"]({
    ...target,
    expectedBaseVersion: baseVersion,
    reviewedDryRunId: report.dryRunId,
    expectedCanonicalSha256: report.canonicalSha256!,
  });
  return published;
});

it.live("lets an owner retry a paid build on its original run after a publish", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, submit, published, requestId } = yield* setup("default", task.meta);
    // Interrupt the checkpoint after the builder's receipt and debit have committed.
    const fixture = new NodeSqlite.DatabaseSync(
      NodePath.join(server.home, "userdata", "statev2.sqlite"),
      { timeout: 5000 },
    );
    try {
      fixture.exec(`CREATE TRIGGER interrupt_checkpoint BEFORE UPDATE ON factory_interpreter_runs
        WHEN OLD.current_node_id='build' AND EXISTS (SELECT 1 FROM factory_dispatch_outbox WHERE status='completed')
        BEGIN SELECT RAISE(ABORT,'Receipt storage unavailable'); END`);
    } finally {
      fixture.close();
    }
    const { accepted } = yield* submit("Secure checkout");
    const workItemId = accepted.workItem.workItemId;
    yield* waitForCommit(server.home, "paidCheckpoint", requestId);
    const { correlation: original } = yield* admin["factory.execution.getCorrelation"]({
      requestId,
    });
    const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: original.correlationId,
    });
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const before = yield* admin["factory.execution.getRunTrace"]({ projectId, requestId });
    assert.lengthOf(before.dispatches, 1);
    assert.isAbove(before.dispatches[0]?.costUsd ?? 0, 0);
    yield* publishVersion(admin, published.definition, 2);
    const { client } = yield* connect(
      yield* server.restart({}, (db) => {
        db.exec("DROP TRIGGER interrupt_checkpoint");
        assert.strictEqual(
          db
            .prepare(
              "UPDATE factory_intake_outbox SET status='failed',attempts=5,last_error='Receipt storage unavailable' WHERE work_item_id=?",
            )
            .run(workItemId).changes,
          1,
        );
      }),
      owner,
    );
    const board = client["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    }).pipe(Effect.map(({ operations }) => operations?.[0]));
    const stopped = yield* board;
    assert.deepInclude(
      stopped,
      {
        run: "failed",
        execution: "failed",
        restartable: "start",
        stoppedStartAction: "retry",
        startError: "Receipt storage unavailable",
      },
      JSON.stringify(stopped),
    );
    const retry = yield* client["factory.intake.restartWorkItem"]({ projectId, workItemId });
    assert.strictEqual(retry.restarted, "start");
    yield* waitForCommit(server.home, "intake", workItemId);
    const ended = yield* board;
    assert.strictEqual(ended?.intake, "dispatched", JSON.stringify(ended));
    assert.strictEqual(ended?.run, "waiting_approval");
    const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
    assert.strictEqual(correlation.outerRunId, original.outerRunId);
    assert.strictEqual(correlation.interpretedRunId, original.interpretedRunId);
    assert.strictEqual(correlation.workflowVersion, 1);
    const trace = yield* client["factory.execution.getRunTrace"]({ projectId, requestId });
    assert.deepStrictEqual(trace.dispatches, before.dispatches);
    assert.strictEqual(ended?.spendUsd, before.dispatches[0]?.costUsd);
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each([
  "publish",
  "rollback",
  "missing",
  "exhausted",
  "feature",
  "queued",
  "queued rollback",
  "changed input",
] as const)(
  "keeps workflow restart admission tied to the original run after %s",
  (change, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, published, requestId } = yield* setup(
        change === "feature" ? "feature-lost" : "default",
        task.meta,
      );
      const publish = () => publishVersion(admin, published.definition, 2);
      const rollback = change === "rollback" || change === "queued rollback";
      const queued = change === "queued" || change === "queued rollback";
      if (rollback) yield* publish();
      const hold = NodePath.join(server.home, "hold-turn");
      if (queued) {
        yield* admin["factory.steering.setControl"]({
          mode: "freeze",
          reason: "Hold the first start",
        });
      } else NodeFS.writeFileSync(hold, "");
      const { accepted } = yield* submit("Secure checkout");
      if (!queued) {
        yield* Effect.sync(() => NodeFS.existsSync(hold + ".seen")).pipe(
          Effect.repeat({
            until: Boolean,
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The provider signals through a file.
            schedule: Schedule.spaced("250 millis"),
            times: 240,
          }),
        );
        assert.isTrue(NodeFS.existsSync(hold + ".seen"));
      }
      if (rollback) {
        yield* admin["factory.authoring.rollbackVersion"]({
          projectId,
          workflowId: published.definition.workflowId,
          expectedActiveVersion: 3,
          targetVersion: 1,
          reason: "Restore checkout",
        });
      } else if (change === "feature") {
        const next = yield* prepareRevision(admin, published.definition, 2, "Updated workflow");
        const warning = yield* Effect.flip(admin["factory.authoring.publishDraft"](next.publish));
        if (warning._tag !== "FactoryAuthoringError") return assert.fail(warning.message);
        assert.strictEqual(warning.reason, "running_features");
        assert.isDefined(warning.runningFeatures);
        assert.deepStrictEqual(
          warning.runningFeatures.map((f) => f.title),
          [accepted.workItem.redactedSummary],
        );
        yield* admin["factory.authoring.publishDraft"]({
          ...next.publish,
          confirmedFeatures: warning.runningFeatures.map((f) => f.key),
        });
      } else yield* publish();
      if (!queued) NodeFS.rmSync(hold);
      const { client } = yield* connect(
        yield* server.restart({}, (db) => {
          if (change === "changed input") {
            assert.strictEqual(
              db
                .prepare(
                  "UPDATE factory_interpreter_runs SET input_json=json_set(input_json,'$.pmActorId','different')",
                )
                .run().changes,
              1,
            );
          }
          if (change === "missing") {
            db.exec("DROP TRIGGER factory_workflow_definitions_no_delete");
            assert.strictEqual(
              db.prepare("DELETE FROM factory_workflow_definitions WHERE version=1").run().changes,
              1,
            );
          }
          if (change === "exhausted") {
            assert.strictEqual(
              db
                .prepare(
                  "UPDATE factory_workflow_starter_runs SET status='failed',error_message='The selected workflow changed. Review and submit again.' WHERE status='pending'",
                )
                .run().changes,
              1,
            );
            assert.strictEqual(
              db
                .prepare(
                  "UPDATE factory_intake_outbox SET status='failed',attempts=2,last_error='The selected workflow changed. Review and submit again.' WHERE work_item_id=?",
                )
                .run(accepted.workItem.workItemId).changes,
              1,
            );
          }
        }),
        owner,
      );
      if (queued)
        yield* client["factory.steering.setControl"]({
          mode: "open",
          reason: "Release the first start",
        });
      const board = client["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(Effect.map(({ operations }) => operations?.[0]));
      const op = yield* board.pipe(
        Effect.repeat({
          until: (row) =>
            row?.intake === "failed" ||
            row?.intake === "dispatched" ||
            row?.feature?.tickets.some((t) => t.state === "failed") === true,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- No public event reports a refused start.
          schedule: Schedule.spaced("500 millis"),
          times: 100,
        }),
      );
      const shown = JSON.stringify(op);
      assert.isDefined(op, shown);
      if (change === "publish" || change === "rollback") {
        assert.strictEqual(op.intake, "dispatched", shown);
        assert.strictEqual(op.run, "failed", shown);
        assert.match(op.runError ?? "", /before the provider started/, shown);
        const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
        assert.strictEqual(correlation.workflowVersion, change === "publish" ? 1 : 3);
        assert.strictEqual(op.pendingCharges, 0);
        assert.isNull(op.spendUsd);
      } else if (queued) {
        assert.strictEqual(op.intake, "failed", shown);
        assert.isNull(op.runId);
        assert.match(op.startError ?? "", /workflow changed/);
      } else {
        assert.strictEqual(op.run, "failed", shown);
        assert.strictEqual(op.execution, "failed", shown);
        assert.strictEqual(op.stoppedStartAction, "resubmit", shown);
        assert.isNull(op.restartable, shown);
        if (change === "feature") {
          assert.strictEqual(op.feature?.tickets[0]?.state, "failed", shown);
          assert.isNotTrue(op.feature?.canRebuild, shown);
        } else assert.strictEqual(op.intake, "failed", shown);
      }
      if (change === "exhausted") {
        const refused = yield* Effect.flip(
          client["factory.intake.restartWorkItem"]({
            projectId,
            workItemId: accepted.workItem.workItemId,
          }),
        );
        if (refused._tag !== "FactoryIntakeError") return assert.fail(refused.message);
        assert.strictEqual(refused.reason, "invalid_input");
      }
      if (change !== "feature") assert.isEmpty(server.providerReceipts());
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

// One fixture turn costs more than $0.000001 and takes longer than 1 ms, so step "a" uses each limit up.
const sentTaskLimits = [
  { limit: "turn", taskBudget: { maxTurns: PositiveInt.make(1) }, stopped: "failed" },
  { limit: "spending", taskBudget: { maxCostUsd: 0.000001 }, stopped: "failed" },
  { limit: "time", taskBudget: { maxDurationMs: PositiveInt.make(1) }, stopped: "timed_out" },
] as const;
it.live.each(sentTaskLimits)(
  "stops a sent task at its $limit limit",
  ({ limit, taskBudget, stopped }, { task }) =>
    Effect.gen(function* () {
      const { server, admin } = yield* setup("webhook", task.meta);
      const [first, second] = [WorkflowNodeId.make("a"), WorkflowNodeId.make("b")];
      yield* publishVersion(
        admin,
        {
          schemaVersion: 1,
          workflowId: WorkflowDefId.make("checkout.followup"),
          name: "Follow up on checkout",
          projectId,
          version: 1,
          pinnedTemplates: {},
          entryNodeId: first,
          nodes: [
            { nodeId: first, kind: "step", label: "First follow-up" },
            { nodeId: second, kind: "step", label: "Second follow-up" },
          ],
          edges: [{ edgeId: "a-b", fromNodeId: first, toNodeId: second }],
          layout: { [first]: { x: 80, y: 80 }, [second]: { x: 360, y: 80 } },
        },
        0,
      );
      const intake = createIntakeWorkflow(projectId);
      const [build, review, followup] = [
        WorkflowNodeId.make("build"),
        WorkflowNodeId.make("review"),
        WorkflowNodeId.make("followup"),
      ];
      yield* publishVersion(
        admin,
        {
          ...intake,
          nodes: [
            ...intake.nodes,
            {
              nodeId: followup,
              kind: "send_task",
              label: "Send the follow-up",
              taskTarget: { workflowName: "checkout.followup", version: PositiveInt.make(1) },
              cancellationPolicy: "independent",
              taskBudget,
            },
          ],
          edges: [
            { edgeId: "build-followup", fromNodeId: build, toNodeId: followup },
            { edgeId: "followup-review", fromNodeId: followup, toNodeId: review },
          ],
          layout: { ...intake.layout, [followup]: { x: 220, y: 200 } },
        },
        2,
      );
      yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: "factory.intake.sentry",
        enabled: true,
        config: {},
        secretBindings: { SENTRY_CLIENT_SECRET: sentrySigningEnv },
      });
      const body = JSON.stringify({
        action: "created",
        data: {
          issue: {
            id: "4343",
            title: "Checkout follow-up",
            status: "unresolved",
            firstSeen: "2026-12-01T00:00:00Z",
          },
        },
      });
      const delivered = yield* HttpClient.execute(
        HttpClientRequest.post(
          `${server.origin}/api/factory/intake/webhooks/factory.intake.sentry/${projectId}`,
        ).pipe(
          HttpClientRequest.setHeader(
            "sentry-hook-signature",
            NodeCrypto.createHmac("sha256", sentrySigningValue).update(body).digest("hex"),
          ),
          HttpClientRequest.bodyText(body, "application/json"),
        ),
      ).pipe(
        Effect.flatMap((response) =>
          response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
        ),
        Effect.provide(FetchHttpClient.layer),
      );
      assert.strictEqual(delivered.status, 202, delivered.text);
      const operation = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map(({ operations }) => operations?.[0]),
        Effect.repeat({
          until: (current) =>
            current?.requestId != null &&
            (current.pendingApprovals > 0 ||
              current.run === "failed" ||
              current.run === "budget_exceeded"),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The board has no change stream for the run settling.
          schedule: Schedule.spaced("250 millis"),
          times: 360,
        }),
      );
      const tree =
        operation?.runId == null
          ? null
          : yield* admin["factory.workflows.getCompositionTree"]({
              rootRunId: FactoryRunId.make(operation.runId),
            }).pipe(Effect.orElseSucceed(() => null));
      const shown = JSON.stringify({
        operation,
        tree,
        receipts: server.providerReceipts().map((receipt) => receipt.nodeId),
        errors: server.errors,
      });
      assert.isTrue(
        server.providerReceipts().some((receipt) => receipt.nodeId === "a"),
        shown,
      );
      assert.deepStrictEqual(
        server
          .providerReceipts()
          .filter((receipt) => receipt.nodeId === "a" || receipt.nodeId === "b")
          .map((receipt) => receipt.nodeId),
        ["a"],
        `A task past its ${limit} limit ran another turn: ${shown}`,
      );
      assert.isTrue(
        operation?.requestId != null &&
          (operation.pendingApprovals > 0 ||
            operation.run === "failed" ||
            operation.run === "budget_exceeded"),
        `The parent run never settled: ${shown}`,
      );
      // The child stops because its limit refused step "b", not because it never got there.
      assert.deepStrictEqual(
        tree?.nodes
          .filter((node) => node.edgeKind === "send_task")
          .map((node) => [node.workflowName, node.status]),
        [["checkout.followup", stopped]],
        shown,
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["label only", "working", "inert"] as const)(
  "checks Clear finished (%s)",
  (variant, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup(
        variant === "working" ? "clear" : "clear-noop",
        task.meta,
      );
      const { accepted } = yield* submit(
        variant === "label only"
          ? "Clear finished"
          : encodeVisibleAnswer({
              text: "Milk",
              sequence: {
                steps: [
                  { kind: "tick", name: "Milk" },
                  { kind: "button", name: "Clear finished" },
                ],
                gone: true,
                reload: false,
              },
            }),
      );
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      const report = yield* admin["factory.evidence.getRunReport"]({
        requestId,
        runId: FactoryRunId.make(manifest.runId),
      });
      const observed = report.verdicts.find((v) => v.valid)?.observedSummary ?? "";
      assert.include(
        observed,
        variant === "label only"
          ? "This check only looked for text. No button was pressed."
          : 'Ticked "Milk". Pressed "Clear finished".',
      );
      assert.deepStrictEqual(
        report.verdicts.filter((v) => v.valid).map((v) => v.verdict),
        [variant === "inert" ? "fail" : "pass"],
        JSON.stringify(report.verdicts),
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const actionCases = [
  { scenario: "default", reload: false },
  { scenario: "default", reload: true },
  { scenario: "no-click", reload: false },
  { scenario: "no-click", reload: true },
] as const;
it.live.each(actionCases)(
  "checks a Save click on the built page ($scenario, reload: $reload)",
  ({ scenario, reload }, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup(scenario, task.meta);
      const { accepted } = yield* submit(
        encodeVisibleAnswer({ text: "Saved", action: { button: "Save", reload } }),
      );
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      const { verification } = yield* admin["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      const report = yield* admin["factory.evidence.getRunReport"]({
        requestId,
        runId: FactoryRunId.make(manifest.runId),
      });
      const shown = JSON.stringify({ verification, verdicts: report.verdicts });
      assert.deepStrictEqual(
        report.criteria.map(({ expectationText }) => expectationText),
        [
          `After clicking "Save", the page shows "Saved"${reload ? " and still shows it after reload" : ""}.`,
        ],
        shown,
      );
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
      assert.isDefined(gate, shown);
      const approve = admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-save-click"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Checked the Save click on the verified checkout page.",
        alternativesConsidered: ["Hold"],
      });
      const valid = report.verdicts.filter((verdict) => verdict.valid);
      if (scenario === "default") {
        assert.strictEqual(verification?.status, "verified", shown);
        assert.deepStrictEqual(
          valid.map(({ verdict, executed }) => ({ verdict, executed })),
          [{ verdict: "pass", executed: true }],
          shown,
        );
        yield* waitForCommit(server.home, "comparison", manifest.candidateId);
        yield* approve;
        return;
      }
      assert.strictEqual(verification?.status, "blocked", shown);
      assert.deepStrictEqual(
        valid.map(({ verdict, executed, blockedCause, observedSummary }) => ({
          verdict,
          executed,
          blockedCause,
          observedSummary,
        })),
        [
          {
            verdict: "blocked",
            executed: false,
            blockedCause: "result_without_click",
            observedSummary: `"Saved" appeared without clicking "Save", so the click cannot be credited with it. Build: ${isolationName}, network off.`,
          },
        ],
        shown,
      );
      const refused = yield* Effect.flip(
        approve.pipe(
          Effect.andThen(Effect.die("The owner approved a Save click the page never needed")),
        ),
      );
      assert.deepInclude(refused, {
        _tag: "FactoryDecisionError",
        reason: "stale_binding",
        message: "This build has not been verified, so it cannot be approved. Verify it first.",
      });
      assert.isTrue(
        yield* Effect.isFailure(
          admin["factory.preview.publish"]({
            requestId,
            verifiedCandidateId: manifest.candidateId,
          }),
        ),
      );
      assert.strictEqual(server.mergedHead(), server.baseSha);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const correctionCases = [
  "Factory",
  "opinion",
  "merge",
  "squash",
  "reopened",
  "lost readback",
] as const;
it.live.each(correctionCases)("updates the original PR via %s", (via, { task }) =>
  Effect.gen(function* () {
    const { server, pm, admin, submit, requestId } = yield* setup(
      via === "opinion" ? "opinion" : "default",
      task.meta,
    );
    const build = Effect.fn("PublicPath.correction")(function* (text: string, reviseFrom?: string) {
      const { accepted, digest, record } = yield* submit(text, reviseFrom);
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", accepted.workItem.workItemId),
      );
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      yield* waitForCommit(server.home, "comparison", manifest.candidateId);
      const checked = yield* pm["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(checked.verification?.status, "verified");
      const trace = yield* pm["factory.execution.getRunTrace"]({ projectId, requestId });
      if (via === "opinion") {
        assert.strictEqual(checked.secondReviews?.[0]?.head, manifest.headSha);
        assert.strictEqual(checked.secondReviews?.[0]?.reviewer, "claude-opus-5-5");
        assert.strictEqual(checked.secondReviews?.[0]?.status, reviseFrom ? "failed" : "opinion");
        assert.strictEqual(
          checked.secondReviews?.[0]?.text,
          reviseFrom ? "Claude's usage limit was reached." : "An opinion",
        );
        assert.notInclude(server.indexAt(manifest.headSha).toString(), "Reviewer tried");
      } else record(checked, trace);
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find(
        (item) => item.state === "open" && item.headRevision === manifest.headSha,
      );
      assert.isDefined(gate);
      const input = {
        correlationId: correlation.correlationId,
        title: text,
        summary: text,
        decisionId: gate.decisionId,
        expectedHeadSha: manifest.headSha,
        expectedBuildId: manifest.buildId,
        expectedIntentRevision: gate.intentRevision,
      };
      const approve = () =>
        admin["factory.decisions.decide"]({
          commandId: CommandId.make("accept-" + gate.intentRevision),
          decisionId: gate.decisionId,
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Checked the updated banner.",
          alternativesConsidered: ["Hold"],
        });
      return {
        digest,
        approve,
        input,
        deliver: () => admin["factory.execution.deliverMergedPr"](input),
      };
    });
    const original = yield* build("Checkout banner");
    yield* original.approve();
    assert.match(
      (yield* Effect.flip(original.deliver())).message,
      /Resolve outstanding review conversations/,
    );
    if (via === "opinion") NodeFS.writeFileSync(NodePath.join(server.home, "limit"), "");
    const repaired = yield* build("Secure checkout", original.digest);
    if (via === "opinion") {
      const inputs = NodeFS.readFileSync(NodePath.join(server.home, "builder-inputs"), "utf8")
        .trim()
        .split("\n");
      assert.lengthOf(inputs, 2);
      assert.include(inputs[1]!, "Secure checkout");
      assert.notInclude(inputs[1]!, "An opinion");
    }
    assert.notStrictEqual(repaired.input.expectedHeadSha, original.input.expectedHeadSha);
    assert.notStrictEqual(repaired.input.decisionId, original.input.decisionId);
    assert.isTrue(yield* Effect.isFailure(repaired.deliver()));
    yield* repaired.approve();
    assert.isTrue(yield* Effect.isFailure(original.deliver()));
    assert.strictEqual(server.mergedHead(), server.baseSha);
    if (via === "lost readback") {
      server.setPrHold("lost-correction");
      const lost = yield* Effect.flip(admin["factory.execution.openPr"](repaired.input));
      assert.deepInclude(lost, {
        _tag: "FactoryExecutionError",
        reason: "remote_unknown_parked",
        message:
          "GitHub did not confirm which pull requests are open for this branch. Check the pull request before retrying delivery.",
      });
      const held = (yield* admin["factory.execution.getCorrelation"]({ requestId })).correlation;
      assert.strictEqual(held.prNumber, 1);
      assert.strictEqual(held.prHeadSha, original.input.expectedHeadSha);
      assert.strictEqual(held.prDecisionId, original.input.decisionId);
      // The lookup sees the new head on restart, but its checks are temporarily unavailable.
      server.setPrHold("view");
      const { client } = yield* connect(yield* server.restart(), owner);
      yield* waitForCommit(server.home, "corrected", held.correlationId).pipe(
        Effect.timeout("15 seconds"),
      );
      const recovered = (yield* client["factory.execution.getCorrelation"]({ requestId }))
        .correlation;
      assert.strictEqual(recovered.prNumber, 1);
      assert.strictEqual(recovered.prDecisionId, repaired.input.decisionId);
      assert.strictEqual(recovered.prHeadSha, repaired.input.expectedHeadSha);
      assert.strictEqual(recovered.repairHeadSha, original.input.expectedHeadSha);
      assert.isNull(recovered.repairReason);
      assert.strictEqual(recovered.status, "pr_blocked");
      assert.strictEqual(server.mergedHead(), server.baseSha);
      server.setPrHold("none");
      const checked = yield* client["factory.execution.checkPr"]({
        ...repaired.input,
        expectedPrNumber: 1,
      });
      assert.strictEqual(checked.correlation.status, "pr_opened");
      const { delivery } = yield* client["factory.execution.deliverMergedPr"](repaired.input);
      assert.strictEqual(delivery.prNumber, 1);
      assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
      return;
    }
    if (via !== "Factory" && via !== "opinion") {
      const squash = via === "squash";
      const { correlation } = yield* admin["factory.execution.openPr"](repaired.input);
      assert.strictEqual(correlation.prNumber, 1);
      if (via === "reopened") {
        server.setPrHold("closed");
        yield* Effect.flip(
          admin["factory.execution.checkPr"]({ ...repaired.input, expectedPrNumber: 1 }),
        );
        const held = yield* admin["factory.execution.getCorrelation"]({ requestId });
        assert.strictEqual(held.correlation.status, "pr_closed");
        assert.strictEqual(server.mergedHead(), server.baseSha);
        server.setPrHold("none");
      }
      server.mergeOutsideFactory(repaired.input.expectedHeadSha, squash);
      const landed = server.mergedHead();
      if (via === "merge") {
        server.setPrHold("stale-list");
        yield* Effect.flip(
          admin["factory.execution.checkPr"]({ ...repaired.input, expectedPrNumber: 1 }),
        );
        server.setPrHold("none");
      }
      const { client } = yield* connect(yield* server.restart(), owner);
      yield* waitForCommit(server.home, "landing", correlation.correlationId).pipe(
        Effect.timeout("15 seconds"),
      );
      const receipt = yield* client["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(
        receipt.correlation.githubObservation?.landing,
        squash ? "history" : undefined,
      );
      assert.strictEqual(receipt.correlation.status, squash ? "remote_unknown_parked" : "merged");
      assert.strictEqual(receipt.correlation.prNumber, 1);
      assert.strictEqual(receipt.correlation.mergeCommitSha, squash ? null : landed);
      assert.strictEqual(receipt.correlation.mergeMethod, squash ? null : "merge");
      assert.deepStrictEqual(
        server.remoteParents(),
        squash ? [server.baseSha] : [server.baseSha, repaired.input.expectedHeadSha],
      );
      assert.strictEqual(server.remoteTree(), server.treeAt(repaired.input.expectedHeadSha));
      assert.strictEqual(server.mergedHead(), landed);
      return;
    }
    const { delivery } = yield* repaired.deliver();
    assert.strictEqual(delivery.prNumber, 1);
    assert.isTrue(delivery.adoptedExistingPr);
    assert.strictEqual(delivery.headSha, repaired.input.expectedHeadSha);
    assert.strictEqual(server.remoteTree(), server.treeAt(repaired.input.expectedHeadSha));
    assert.strictEqual((yield* repaired.deliver()).delivery.mergeCommitSha, server.mergedHead());
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const prepareRevision = Effect.fn("PublicPath.prepareRevision")(function* (
  client: PublicClient,
  definition: WorkflowDefinitionV1,
  baseVersion: number,
  name: string,
) {
  const { draft } = yield* client["factory.authoring.saveDraft"]({
    projectId,
    definition: { ...definition, name },
    expectedBaseVersion: baseVersion,
    expectedDraftRevision: 0,
  });
  const target = {
    projectId,
    workflowId: definition.workflowId,
    draftId: draft.draftId,
    expectedDraftRevision: draft.draftRevision,
  };
  const { report } = yield* client["factory.authoring.runDryRun"](target);
  assert.strictEqual(report.status, "passed");
  assert.isDefined(report.canonicalSha256);
  return {
    draft,
    report,
    publish: {
      ...target,
      expectedBaseVersion: baseVersion,
      reviewedDryRunId: report.dryRunId,
      expectedCanonicalSha256: report.canonicalSha256,
    },
  };
});

it.live("publishes only the reviewed revision when two owners or two tabs race", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, published } = yield* setup("starter", task.meta);
    const { definition } = published;
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId: coOwner, role: "owner" });
    const { client: other } = yield* connect(server, coOwner);
    const names = ["Owner checkout", "Co-owner checkout"] as const;
    const reviews = yield* Effect.all([
      prepareRevision(admin, definition, 1, names[0]),
      prepareRevision(other, definition, 1, names[1]),
    ]);
    const outcomes = yield* Effect.all(
      [
        Effect.result(admin["factory.authoring.publishDraft"](reviews[0].publish)),
        Effect.result(other["factory.authoring.publishDraft"](reviews[1].publish)),
      ],
      { concurrency: "unbounded" },
    );
    const winner = outcomes.findIndex((outcome) => outcome._tag === "Success");
    const won = outcomes[winner];
    const lost = outcomes[1 - winner];
    if (won?._tag !== "Success" || lost?._tag !== "Failure")
      return assert.fail("Exactly one owner must publish: " + JSON.stringify(outcomes));
    assert.strictEqual(lost.failure._tag, "FactoryAuthoringError", lost.failure.message);
    if (lost.failure._tag === "FactoryAuthoringError")
      assert.strictEqual(lost.failure.reason, "draft_conflict");
    const first = won.success.published;
    assert.strictEqual(first.definition.version, 2);
    assert.strictEqual(first.definition.name, names[winner]);
    assert.strictEqual(first.canonicalSha256, reviews[winner]!.report.canonicalSha256);
    const active = () =>
      other["factory.authoring.getDefinition"]({ projectId, workflowId: definition.workflowId });
    assert.deepStrictEqual((yield* active()).record, first);

    const { client: secondTab } = yield* connect(server, owner);
    const reviewed = yield* prepareRevision(admin, first.definition, 2, "Reviewed in one tab");
    const { draft: changed } = yield* secondTab["factory.authoring.saveDraft"]({
      projectId,
      draftId: reviewed.draft.draftId,
      definition: { ...reviewed.draft.definition, name: "Changed in another tab" },
      expectedBaseVersion: 2,
      expectedDraftRevision: reviewed.draft.draftRevision,
    });
    assert.strictEqual(changed.draftRevision, reviewed.draft.draftRevision + 1);
    for (const attempt of [
      reviewed.publish,
      { ...reviewed.publish, expectedDraftRevision: changed.draftRevision },
    ]) {
      const refused = yield* Effect.flip(admin["factory.authoring.publishDraft"](attempt));
      assert.strictEqual(refused._tag, "FactoryAuthoringError", refused.message);
      if (refused._tag === "FactoryAuthoringError")
        assert.strictEqual(refused.reason, "draft_conflict", refused.message);
    }
    assert.deepStrictEqual((yield* active()).record, first);
    const current = { ...reviewed.publish, expectedDraftRevision: changed.draftRevision };
    const { report } = yield* secondTab["factory.authoring.runDryRun"](current);
    assert.strictEqual(report.status, "passed");
    assert.isDefined(report.canonicalSha256);
    const { published: second } = yield* secondTab["factory.authoring.publishDraft"]({
      ...current,
      reviewedDryRunId: report.dryRunId,
      expectedCanonicalSha256: report.canonicalSha256,
    });
    assert.strictEqual(second.definition.version, 3);
    assert.strictEqual(second.definition.name, "Changed in another tab");
    assert.strictEqual(second.canonicalSha256, report.canonicalSha256);
    assert.deepStrictEqual((yield* active()).record, second);
    assert.isEmpty(server.providerReceipts());
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps an invited PM out of workflow authoring and drops them on revocation", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, pm, pmActorId, requestId, published } = yield* setup(
      "starter",
      task.meta,
    );
    const { definition } = published;
    const owned = yield* prepareRevision(admin, definition, 1, "Owner draft");
    for (const refused of [
      yield* Effect.flip(
        pm["factory.authoring.saveDraft"]({
          projectId,
          definition: { ...definition, name: "PM draft" },
          expectedBaseVersion: 1,
          expectedDraftRevision: 0,
        }),
      ),
      yield* Effect.flip(
        pm["factory.authoring.runDryRun"]({
          projectId,
          workflowId: definition.workflowId,
          draftId: owned.draft.draftId,
          expectedDraftRevision: owned.draft.draftRevision,
        }),
      ),
      yield* Effect.flip(pm["factory.authoring.publishDraft"](owned.publish)),
      yield* Effect.flip(
        pm["factory.authoring.rollbackVersion"]({
          projectId,
          workflowId: definition.workflowId,
          expectedActiveVersion: 1,
          targetVersion: 1,
          reason: "PM rollback",
        }),
      ),
    ]) {
      assert.strictEqual(refused._tag, "FactoryAuthoringError", refused.message);
      if (refused._tag === "FactoryAuthoringError")
        assert.strictEqual(refused.reason, "authoring_forbidden", refused.message);
    }
    const template = yield* Effect.flip(
      pm["factory.templates.createTemplateVersion"]({
        projectId,
        templateId: "refiner",
        expectedBaseVersion: 1,
        body: "PM replacement prompt",
      }),
    );
    assert.strictEqual(template._tag, "FactoryTemplateError", template.message);
    if (template._tag === "FactoryTemplateError")
      assert.include(["authoring_forbidden", "not_permitted"], template.reason, template.message);
    const active = yield* admin["factory.authoring.getDefinition"]({
      projectId,
      workflowId: definition.workflowId,
    });
    assert.strictEqual(active.record.canonicalSha256, published.canonicalSha256);
    const { published: revised } = yield* admin["factory.authoring.publishDraft"](owned.publish);
    assert.strictEqual(revised.definition.version, 2);

    const revoked = yield* admin["factory.roles.revokeProjectRole"]({
      projectId,
      actorId: pmActorId,
      role: "pm",
    });
    assert.isTrue(revoked.revoked);
    assert.isEmpty(revoked.remainingRoles);
    const start = {
      requestId,
      projectId,
      brief: "Add a checkout banner",
      platform: "web",
    } as const;
    const open = yield* Effect.result(pm["factory.ideation.startSession"](start));
    assert.strictEqual(open._tag, "Failure", "A revoked PM's open connection kept intake access");
    const { client: later } = yield* connect(server, actorId);
    const fresh = yield* Effect.result(later["factory.ideation.startSession"](start));
    assert.strictEqual(fresh._tag, "Failure", "A revoked PM reconnected with intake access");
    const { workItems } = yield* admin["factory.intake.listWorkItems"]({ projectId });
    assert.isEmpty(workItems);
    assert.isEmpty(server.providerReceipts());
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "keeps an admitted request on its workflow version after the owner publishes another",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, pm, admin, submit, openChat, requestId, published } = yield* setup(
        "default",
        task.meta,
      );
      const { accepted } = yield* submit("Secure checkout");
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", accepted.workItem.workItemId),
      );
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      assert.strictEqual(correlation.workflowDigest, published.canonicalSha256);
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      yield* waitForCommit(server.home, "comparison", manifest.candidateId);
      // The canvas path leaves version 2 published and version 1 active after its rollback.
      const next = yield* prepareRevision(
        admin,
        published.definition,
        2,
        "Revised after admission",
      );
      const { published: revised } = yield* admin["factory.authoring.publishDraft"](next.publish);
      assert.strictEqual(revised.definition.version, 3);
      assert.notStrictEqual(revised.canonicalSha256, published.canonicalSha256);
      const pinned = (yield* pm["factory.execution.getCorrelation"]({ requestId })).correlation;
      assert.strictEqual(pinned.correlationId, correlation.correlationId);
      assert.strictEqual(pinned.workflowDigest, published.canonicalSha256);
      const verified = yield* pm["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(verified.verification?.status, "verified");
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
      assert.isDefined(gate, "Publishing a new version dropped the admitted request's approval");
      const approved = yield* admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-pinned"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Checked the build made under the admitted workflow.",
        alternativesConsidered: ["Hold"],
      });
      assert.strictEqual(approved.decision.state, "closed");
      const other = yield* openChat(ThreadId.make("revised-checkout-chat"));
      const fresh = yield* submit("Protected checkout", undefined, other);
      yield* Effect.raceFirst(
        Deferred.await(server.admissionFailed),
        waitForCommit(server.home, "intake", fresh.accepted.workItem.workItemId),
      );
      const later = (yield* pm["factory.execution.getCorrelation"]({ requestId: other }))
        .correlation;
      assert.notStrictEqual(later.correlationId, correlation.correlationId);
      assert.strictEqual(later.workflowDigest, revised.canonicalSha256);
      const unchanged = (yield* pm["factory.execution.getCorrelation"]({ requestId })).correlation;
      assert.strictEqual(unchanged.workflowDigest, published.canonicalSha256);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps an unrelated push on the base parked when the PR merge does not land", ({ task }) =>
  Effect.gen(function* () {
    const { server, pm, admin, submit, requestId } = yield* setup("default", task.meta);
    const { accepted, revision } = yield* submit("Secure checkout");
    yield* Effect.raceFirst(
      Deferred.await(server.admissionFailed),
      waitForCommit(server.home, "intake", accepted.workItem.workItemId),
    );
    const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    yield* waitForCommit(server.home, "comparison", manifest.candidateId);
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
    assert.isDefined(gate);
    yield* admin["factory.decisions.decide"]({
      decisionId: gate.decisionId,
      commandId: CommandId.make("approve-unlanded"),
      action: "approve",
      seenBinding: {
        intentRevision: gate.intentRevision,
        headRevision: gate.headRevision,
        build: gate.build,
      },
      rationale: "Checked the banner.",
      alternativesConsidered: ["Hold"],
    });
    const input = {
      correlationId: correlation.correlationId,
      title: "Add a checkout banner",
      summary: "Show Secure checkout",
      decisionId: gate.decisionId,
      expectedHeadSha: manifest.headSha,
      expectedBuildId: manifest.buildId,
      expectedIntentRevision: gate.intentRevision,
    };
    yield* admin["factory.execution.openPr"](input);
    const conversations = yield* Effect.flip(
      admin["factory.execution.checkPr"]({ ...input, expectedPrNumber: 1 }),
    );
    assert.match(conversations.message, /Resolve outstanding review conversations/);
    const ready = yield* admin["factory.execution.checkPr"]({ ...input, expectedPrNumber: 1 });
    assert.strictEqual(ready.correlation.status, "pr_opened");
    assert.isNull(ready.correlation.repairReason);
    // The host's merge call fails without merging, and someone else pushes one commit to main.
    server.setPrHold("merge");
    const failed = yield* Effect.flip(admin["factory.execution.deliverMergedPr"](input));
    const laterHead = server.addReleaseNote();
    assert.deepStrictEqual(server.remoteParents(), [server.baseSha]);
    const { client: recovered } = yield* connect(yield* server.restart(), owner);
    const again = yield* Effect.flip(recovered["factory.execution.deliverMergedPr"](input));
    const parked = (yield* recovered["factory.execution.getCorrelation"]({ requestId }))
      .correlation;
    Object.assign(revision, {
      firstFailure: failed.message,
      secondFailure: again.message,
      status: parked.status,
      laterHead,
    });
    assert.notStrictEqual(parked.status, "merged", JSON.stringify(revision));
    // GitHub shows nothing landing the PR, so the retry merges again instead of parking.
    assert.notMatch(again.message, /is unconfirmed/, JSON.stringify(revision));
    assert.isNull(parked.mergeCommitSha, "Adopted an unrelated push as the PR's landing");
    assert.strictEqual(parked.prNumber, 1);
    assert.strictEqual(server.mergedHead(), laterHead);
    const revert = yield* Effect.result(
      recovered["factory.execution.revertRun"]({
        sourceCorrelationId: correlation.correlationId,
        expectedMergeCommitSha: laterHead,
        reason: "Undo the unrelated release",
      }),
    );
    assert.strictEqual(revert._tag, "Failure", "Reverted a commit the PR never landed");
    assert.strictEqual(server.mergedHead(), laterHead);
    assert.strictEqual(server.changedSince(server.baseSha), "release.txt");
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps verified evidence with the project's current owners only", ({ task }) =>
  Effect.gen(function* () {
    const { server, pm, admin, submit, requestId } = yield* setup("default", task.meta);
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId: coOwner, role: "owner" });
    const { accepted } = yield* submit("Secure checkout");
    yield* Effect.raceFirst(
      Deferred.await(server.admissionFailed),
      waitForCommit(server.home, "intake", accepted.workItem.workItemId),
    );
    const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    yield* waitForCommit(server.home, "comparison", manifest.candidateId);
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
    assert.isDefined(gate);
    yield* admin["factory.decisions.decide"]({
      decisionId: gate.decisionId,
      commandId: CommandId.make("approve-evidence-access"),
      action: "approve",
      seenBinding: {
        intentRevision: gate.intentRevision,
        headRevision: gate.headRevision,
        build: gate.build,
      },
      rationale: "Checked the banner.",
      alternativesConsidered: ["Hold"],
    });
    const input = {
      correlationId: correlation.correlationId,
      title: "Add a checkout banner",
      summary: "Show Secure checkout",
      decisionId: gate.decisionId,
      expectedHeadSha: manifest.headSha,
      expectedBuildId: manifest.buildId,
      expectedIntentRevision: gate.intentRevision,
    };
    yield* admin["factory.execution.openPr"](input);
    const checkInput = { ...input, expectedPrNumber: 1 };
    yield* Effect.flip(admin["factory.execution.checkPr"](checkInput));
    const ready = yield* admin["factory.execution.checkPr"](checkInput);
    assert.strictEqual(ready.correlation.status, "pr_opened");

    const scope = { requestId, runId: FactoryRunId.make(manifest.runId) };
    const { artifacts } = yield* admin["factory.evidence.listArtifacts"](scope);
    const screenshot = artifacts.find((a) => a.kind === "screenshot" && a.valid);
    assert.isDefined(screenshot);
    const viewer = yield* connect(server, coOwner);
    const { contentPath } = yield* viewer.client["factory.evidence.getArtifact"]({
      artifactId: screenshot.artifactId,
    });
    yield* viewer.readProof(contentPath);
    const viewerCheck = yield* viewer.client["factory.execution.checkPr"](checkInput);
    assert.strictEqual(viewerCheck.correlation.status, "pr_opened");
    const removed = yield* admin["factory.roles.revokeProjectRole"]({
      projectId,
      actorId: coOwner,
      role: "owner",
    });
    assert.isTrue(removed.revoked);
    for (const [who, revoked] of [
      ["open connection", viewer],
      ["reconnected", yield* connect(server, coOwner)],
    ] as const) {
      const listed = yield* Effect.result(revoked.client["factory.evidence.listArtifacts"](scope));
      assert.strictEqual(listed._tag, "Failure", `A revoked owner's ${who} listed the evidence`);
      const opened = yield* Effect.result(
        revoked.client["factory.evidence.getArtifact"]({ artifactId: screenshot.artifactId }),
      );
      assert.strictEqual(opened._tag, "Failure", `A revoked owner's ${who} opened the evidence`);
      const bytes = yield* Effect.result(revoked.readProof(contentPath));
      assert.strictEqual(bytes._tag, "Failure", `A revoked owner's ${who} downloaded the evidence`);
      const checked = yield* Effect.flip(revoked.client["factory.execution.checkPr"](checkInput));
      assert.strictEqual(checked._tag, "FactoryExecutionError", checked.message);
      if (checked._tag === "FactoryExecutionError")
        assert.strictEqual(checked.reason, "not_permitted", `${who}: ${checked.message}`);
    }
    assert.strictEqual(server.mergedHead(), server.baseSha);

    // An owner who joins after verification inherits the project's evidence and can ship it.
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId: outsider, role: "owner" });
    const late = yield* connect(server, outsider);
    const lateView = yield* Effect.result(
      late.client["factory.evidence.getArtifact"]({ artifactId: screenshot.artifactId }),
    );
    assert.strictEqual(
      lateView._tag,
      "Success",
      lateView._tag === "Failure"
        ? `An owner added after verification cannot open the project's evidence: ${lateView.failure.message}`
        : "",
    );
    yield* late.readProof(contentPath);
    const lateCheck = yield* late.client["factory.execution.checkPr"](checkInput);
    assert.strictEqual(lateCheck.correlation.status, "pr_opened");
    const { delivery } = yield* late.client["factory.execution.deliverMergedPr"](checkInput);
    assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
    assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const approveRelease = Effect.fn("PublicPath.approveRelease")(function* (
  { server, pm, admin, submit }: Effect.Success<ReturnType<typeof setup>>,
  text: string,
  requestId: ThreadId,
  platform: "web" | "android" = "web",
) {
  const { accepted } = yield* submit(text, undefined, requestId, platform);
  yield* Effect.raceFirst(
    Deferred.await(server.admissionFailed),
    waitForCommit(server.home, "intake", accepted.workItem.workItemId),
  );
  const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
  const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
    correlationId: correlation.correlationId,
  });
  yield* waitForCommit(server.home, "verification", manifest.candidateId);
  if (platform === "web") yield* waitForCommit(server.home, "comparison", manifest.candidateId);
  const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
  const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
  assert.isDefined(gate, `No open release gate for ${text}`);
  yield* admin["factory.decisions.decide"]({
    decisionId: gate.decisionId,
    commandId: CommandId.make("approve-" + requestId),
    action: "approve",
    seenBinding: {
      intentRevision: gate.intentRevision,
      headRevision: gate.headRevision,
      build: gate.build,
    },
    rationale: `Checked ${text} on the verified checkout page.`,
    alternativesConsidered: ["Hold"],
  });
  const input = {
    correlationId: correlation.correlationId,
    title: "Add a checkout banner",
    summary: `Show ${text}`,
    decisionId: gate.decisionId,
    expectedHeadSha: manifest.headSha,
    expectedBuildId: manifest.buildId,
    expectedIntentRevision: gate.intentRevision,
  };
  return { manifest, input, workItemId: accepted.workItem.workItemId };
});

const deliveredReview = Effect.fn("PublicPath.deliveredReview")(function* (
  client: Effect.Success<ReturnType<typeof setup>>["admin"],
  manifest: Effect.Success<ReturnType<typeof approveRelease>>["manifest"],
) {
  const { correlation } = yield* client["factory.execution.getCorrelation"]({
    requestId: manifest.requestId,
  });
  const candidate = yield* client["factory.execution.getCandidateManifest"]({
    correlationId: correlation.correlationId,
  });
  const scope = {
    requestId: FactoryRequestId.make(manifest.requestId),
    runId: FactoryRunId.make(manifest.runId),
  };
  const report = yield* client["factory.evidence.getRunReport"](scope);
  const { artifacts } = yield* client["factory.evidence.listArtifacts"](scope);
  assert.strictEqual(correlation.status, "merged");
  assert.strictEqual(correlation.interpretedRunId, manifest.runId);
  assert.strictEqual(candidate.manifest.candidateId, manifest.candidateId);
  assert.strictEqual(candidate.verification?.status, "verified");
  assert.strictEqual(report.accounting.passed, 1);
  assert.isTrue(
    artifacts.some(
      (a) =>
        a.valid &&
        a.binding.headRevision === manifest.headSha &&
        a.binding.buildId === manifest.buildId,
    ),
  );
  assert.isTrue(report.acceptance.accepted, report.acceptance.blockingReasons.join(", "));
});

const stepThread = (home: string, nodeId: string) => {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare(
        "SELECT thread_id FROM factory_dispatch_outbox WHERE node_id=? ORDER BY created_at_ms DESC",
      )
      .get(nodeId);
    return ThreadId.make(String(row?.["thread_id"]));
  } finally {
    db.close();
  }
};

it.live.each(["reject", "send_back", "restart between corrections"] as const)(
  "sends a review back once or stops it permanently and requires fresh approval for delivery (%s)",
  (action, { task }) =>
    Effect.gen(function* () {
      const { server, admin, pm, requestId, submit } = yield* setup("local-delivery", task.meta);
      const { accepted } = yield* submit("Secure checkout", undefined, requestId, "web");
      const ticket = (client: typeof admin) =>
        client["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
          Effect.map(({ operations }) =>
            operations?.find((op) => op.workItemId === accepted.workItem.workItemId),
          ),
        );
      const review = Effect.gen(function* () {
        yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
        const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
        const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        yield* waitForCommit(server.home, "verification", manifest.candidateId);
        yield* waitForCommit(server.home, "comparison", manifest.candidateId);
        const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
        const gate = decisions.find(
          (d) => d.state === "open" && d.headRevision === manifest.headSha,
        );
        assert.isDefined(gate);
        assert.isDefined(gate.sendBack);
        const shown = yield* ticket(admin);
        assert.isTrue(shown?.reviewOpen);
        assert.strictEqual((shown?.fixesRequested ?? 0) + 1, gate.sendBack.version);
        assert.isUndefined((yield* ticket(pm))?.reviewOpen);
        const command = {
          decisionId: gate.decisionId,
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          alternativesConsidered: [],
          rationale: "Add a second paragraph.",
          correction: { candidateId: manifest.candidateId },
        };
        const deliver = {
          title: "Review checkout",
          summary: "Add the banner and paragraph",
          correlationId: correlation.correlationId,
          decisionId: gate.decisionId,
          expectedHeadSha: manifest.headSha,
          expectedBuildId: manifest.buildId,
          expectedIntentRevision: gate.intentRevision,
          baseBranch: "main",
        };
        return { manifest, gate, command, deliver };
      });
      const first = yield* review;
      const fix = {
        ...first.command,
        commandId: CommandId.make("fix-1"),
        action: "send_back" as const,
      };
      if (action === "reject") {
        const { correction: _correction, ...command } = first.command;
        const stop = { ...command, action, commandId: CommandId.make("stop") };
        const result = yield* admin["factory.decisions.decide"](stop);
        assert.strictEqual(result.decision.action, "reject");
        yield* waitForCommit(server.home, "failedCorrection", accepted.workItem.workItemId);
        const stopped = yield* ticket(admin);
        assert.deepStrictEqual(stopped?.reviewStopped, { note: stop.rationale });
        assert.isUndefined(stopped?.reviewOpen);
        assert.deepStrictEqual((yield* ticket(pm))?.reviewStopped, { note: null });
        const { client } = yield* connect(yield* server.restart(), owner);
        assert.isTrue((yield* client["factory.decisions.decide"](stop)).duplicate);
        yield* Effect.flip(client["factory.decisions.decide"](fix));
        yield* Effect.flip(client["factory.execution.addLocal"](first.deliver));
        assert.lengthOf(server.providerReceipts(), 1);
        return;
      }
      const builder = stepThread(server.home, "build");
      const lateSend = yield* Effect.flip(
        admin["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("late-message"),
          messageId: MessageId.make("late-message"),
          threadId: builder,
          text: "One more thing",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.strictEqual(lateSend.message, FACTORY_STEP_ENDED);
      const { task: scheduled } = yield* admin["scheduledTasks.upsert"]({
        title: "Check the build",
        prompt: "Check the build",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId,
        threadId: builder,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { task: fired } = yield* admin["scheduledTasks.runNow"]({ id: scheduled.id });
      assert.strictEqual(fired.lastRunError, FACTORY_STEP_ENDED);
      assert.lengthOf(server.providerReceipts(), 1);
      yield* Effect.flip(pm["factory.decisions.decide"](fix));
      yield* Effect.flip(
        admin["factory.decisions.decide"]({ ...fix, rationale: "x".repeat(1001) }),
      );
      const cap = (turns: number) =>
        admin["factory.org.setBudgetCap"]({
          projectId,
          scopeKind: "request",
          requestId: FactoryRequestId.make(requestId),
          scopeId: TrimmedNonEmptyString.make(requestId),
          cap: { maxCostUsd: 10, maxTurns: PositiveInt.make(turns) },
        });
      yield* cap(1);
      const blocked = yield* admin["factory.decisions.listForRequest"]({ requestId });
      assert.isOk(
        blocked.decisions.find((d) => d.decisionId === fix.decisionId)?.sendBack?.blocked,
      );
      yield* Effect.flip(admin["factory.decisions.decide"](fix));
      yield* cap(10);
      if (action === "restart between corrections")
        NodeFS.writeFileSync(NodePath.join(server.home, "stall-turn.no-commit"), "");
      const sent = yield* admin["factory.decisions.decide"](fix);
      assert.isFalse(sent.duplicate);
      // The phone still decodes the original decision fields and action literals.
      assert.strictEqual(sent.decision.sentBackNote, fix.rationale);
      const afterNote = yield* ticket(pm);
      assert.isTrue(afterNote?.revising);
      assert.strictEqual(afterNote?.fixesRequested, 1);
      assert.strictEqual(sent.decision.commandId, fix.commandId);
      assert.strictEqual(sent.decision.decidedBy, owner);
      const {
        sendBack: _sendBack,
        sentBackNote: _sentBackNote,
        ...legacyFields
      } = DecisionRecordView.fields;
      const legacyDecision = Schema.Struct({
        ...legacyFields,
        permittedActions: Schema.NonEmptyArray(Schema.Literals(["approve", "reject"])),
        action: Schema.NullOr(Schema.Literals(["approve", "reject", "superseded"])),
      });
      const decoded = yield* Schema.decodeEffect(legacyDecision)(sent.decision);
      assert.strictEqual(decoded.action, "superseded");
      assert.strictEqual(decoded.state, "closed");
      assert.isFalse(decoded.approvalValid);
      assert.isTrue((yield* admin["factory.decisions.decide"](fix)).duplicate);
      const lost = yield* Effect.flip(
        admin["factory.decisions.decide"]({
          ...fix,
          commandId: CommandId.make("race"),
          action: "approve",
        }),
      );
      assert.include(lost.message, "requested changes");
      yield* Effect.flip(admin["factory.execution.addLocal"](first.deliver));
      yield* Effect.flip(
        admin["factory.execution.addLocal"]({ ...first.deliver, undoPaths: ["index.html"] }),
      );
      const workItemId = accepted.workItem.workItemId;
      if (action === "restart between corrections") {
        yield* waitForCommit(server.home, "failedCorrection", workItemId);
        const retry = yield* admin["factory.intake.restartWorkItem"]({ projectId, workItemId });
        assert.strictEqual(retry.restarted, "run");
      }
      const second = yield* review;
      assert.notStrictEqual(second.manifest.headSha, first.manifest.headSha);
      assert.strictEqual(second.manifest.baseSha, server.baseSha);
      assert.notStrictEqual(second.manifest.runId, first.manifest.runId);
      const reviewedDiff = server.git(
        "diff",
        second.manifest.baseSha,
        second.manifest.headSha,
        "--",
        "index.html",
      );
      assert.include(reviewedDiff, "Secure checkout");
      assert.include(reviewedDiff, "Weekly shopping");
      assert.strictEqual(second.gate.sendBack?.version, 2);
      assert.strictEqual(second.gate.sendBack?.previousNote, fix.rationale);
      if (action === "restart between corrections") {
        const restarted = yield* admin["factory.intake.listWorkItems"]({ projectId });
        assert.strictEqual(
          restarted.workItems.find((w) => w.workItemId === workItemId)?.idempotencyKey,
          accepted.workItem.idempotencyKey + "#send-back-2#restart-1",
        );
        yield* admin["factory.decisions.decide"]({
          ...second.command,
          commandId: CommandId.make("fix-2"),
          action: "send_back",
          rationale: "Add a footer.",
        });
        const third = yield* review;
        assert.strictEqual(third.gate.sendBack?.version, 3);
        assert.strictEqual(third.manifest.baseSha, server.baseSha);
        const diff = server.git("diff", server.baseSha, third.manifest.headSha, "--", "index.html");
        assert.include(diff, "Secure checkout");
        assert.include(diff, "Weekly shopping");
        assert.include(diff, "<footer>Shopping list</footer>");
        const final = yield* admin["factory.intake.listWorkItems"]({ projectId });
        assert.strictEqual(
          final.workItems.find((w) => w.workItemId === workItemId)?.idempotencyKey,
          accepted.workItem.idempotencyKey + "#send-back-3",
        );
        return;
      }
      yield* admin["factory.decisions.decide"]({
        ...second.command,
        commandId: CommandId.make("approve-2"),
        action: "approve",
      });
      const late = {
        ...second.command,
        commandId: CommandId.make("late"),
        action: "send_back" as const,
      };
      yield* Effect.flip(admin["factory.decisions.decide"](late));
      yield* admin["factory.execution.addLocal"](second.deliver);
      yield* Effect.flip(admin["factory.decisions.decide"](late));
      const page = NodeFS.readFileSync(NodePath.join(server.repoPath, "index.html"), "utf8");
      assert.include(page, "Secure checkout");
      assert.include(page, "Weekly shopping");
      yield* admin["factory.execution.addLocal"]({ ...second.deliver, undoPaths: ["index.html"] });
      assert.isTrue(
        (yield* admin["factory.execution.getCorrelation"]({ requestId })).localUndo?.completed,
      );
      yield* Effect.flip(
        admin["factory.decisions.decide"]({ ...late, commandId: CommandId.make("after-undo") }),
      );
      const { client } = yield* connect(yield* server.restart(), owner);
      assert.isTrue((yield* client["factory.decisions.decide"](fix)).duplicate);
      assert.lengthOf(server.providerReceipts(), 2);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("requires reopening a settled local change before a replacement can start", ({ task }) =>
  Effect.gen(function* () {
    const context = yield* setup("local-delivery", task.meta);
    const { server, admin, requestId } = context;
    const { manifest, workItemId } = yield* approveRelease(context, "Secure checkout", requestId);
    server.git("commit", "--allow-empty", "-m", "Another change");
    const read = admin["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.strictEqual((yield* read).movedBase?.workItemId, workItemId);
    const settled = yield* postJson(
      server.origin + "/api/factory/collaboration",
      server.sessionFor(owner),
      {
        action: "settle",
        expectedStarted: true,
        projectId,
        requestId,
        workItemId,
        expectedActorId: owner,
        revision: 0,
      },
    );
    assert.strictEqual(settled.status, 204);
    const held = (yield* read).movedBase;
    assert.strictEqual(held?.restartStatus, "settled");
    assert.isNull(held?.workItemId);
    const refused = yield* Effect.flip(
      admin["factory.intake.restartWorkItem"]({
        projectId,
        workItemId,
        movedCandidateId: TrimmedNonEmptyString.make(manifest.candidateId),
      }),
    );
    assert.include(refused.message, "Reopen");
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("rebuilds a second approved local change once on the new project version", ({ task }) =>
  Effect.gen(function* () {
    const context = yield* setup("local-delivery", task.meta);
    const { server, admin, pm, openChat, requestId } = context;
    const first = yield* approveRelease(context, "Secure checkout", requestId);
    const other = yield* openChat(ThreadId.make("second-checkout"));
    const second = yield* approveRelease(context, "Protected checkout", other);
    const { manifest, workItemId } = second;
    const retry = {
      projectId,
      workItemId,
      movedCandidateId: TrimmedNonEmptyString.make(manifest.candidateId),
    };
    yield* Effect.flip(admin["factory.intake.restartWorkItem"](retry));
    yield* admin["factory.execution.addLocal"]({ ...first.input, baseBranch: "main" });
    const read = admin["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    const before = yield* read;
    assert.strictEqual(before.movedBase?.workItemId, workItemId, JSON.stringify(before.movedBase));
    assert.strictEqual(before.movedBase?.title, "Add a checkout banner");
    yield* Effect.flip(
      admin["factory.execution.addLocal"]({ ...second.input, baseBranch: "main" }),
    );
    yield* Effect.flip(pm["factory.intake.restartWorkItem"](retry));
    assert.lengthOf(server.providerReceipts(), 2);
    yield* admin["factory.steering.setControl"]({
      mode: "freeze",
      reason: "Hold the replacement in the queue",
    });
    const results = yield* Effect.forEach(
      [0, 1],
      () => Effect.result(admin["factory.intake.restartWorkItem"](retry)),
      { concurrency: "unbounded" },
    );
    assert.lengthOf(
      results.filter((r) => r._tag === "Success"),
      1,
      JSON.stringify(results),
    );
    const queued = (yield* read).movedBase;
    assert.strictEqual(queued?.restartStatus, "queued");
    assert.isNull(queued?.workItemId);
    const otherView = yield* pm["factory.execution.getCandidateManifest"]({
      correlationId: manifest.correlationId,
    });
    assert.deepStrictEqual(otherView.movedBase, queued);
    assert.lengthOf(server.providerReceipts(), 2);
    yield* admin["factory.steering.setControl"]({ mode: "open", reason: "Start the replacement" });
    yield* waitForCommit(server.home, "intake", workItemId);
    const next = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: manifest.correlationId,
    });
    assert.strictEqual(next.manifest.baseSha, first.manifest.headSha);
    yield* waitForCommit(server.home, "verification", next.manifest.candidateId);
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId: other });
    assert.isTrue(
      decisions.some((d) => d.state === "open" && d.headRevision === next.manifest.headSha),
    );
    assert.isTrue(
      decisions.some((d) => d.action === "approve" && d.headRevision === manifest.headSha),
    );
    assert.strictEqual((yield* read).manifest.headSha, manifest.headSha);
    const previous = yield* admin["factory.evidence.getRunReport"]({
      requestId: other,
      runId: FactoryRunId.make(manifest.runId),
    });
    assert.strictEqual(previous.accounting.passed, 1);
    yield* Effect.flip(
      admin["factory.execution.addLocal"]({ ...second.input, baseBranch: "main" }),
    );
    assert.lengthOf(server.providerReceipts(), 3);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("adds the approved local build to the project folder without a remote", ({ task }) =>
  Effect.gen(function* () {
    const context = yield* setup("local-delivery", task.meta);
    const { server, admin, pm, requestId } = context;
    const { manifest, input } = yield* approveRelease(context, "Secure checkout", requestId);
    const review = yield* admin["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.strictEqual(review.checkoutFolder, NodePath.basename(server.repoPath));
    const request = { ...input, baseBranch: "main" };
    yield* Effect.flip(pm["factory.execution.addLocal"](request));
    yield* Effect.flip(
      admin["factory.execution.addLocal"]({ ...request, expectedHeadSha: server.baseSha }),
    );
    const { correlation } = yield* admin["factory.execution.addLocal"](request);
    assert.strictEqual(correlation.mergeCommitSha, manifest.headSha);
    assert.isTrue(correlation.localDelivery);
    yield* deliveredReview(admin, manifest);
    const undo = { ...request, undoPaths: ["index.html"] };
    yield* Effect.flip(pm["factory.execution.addLocal"](undo));
    yield* Effect.flip(admin["factory.execution.addLocal"]({ ...undo, undoPaths: ["other"] }));
    yield* Effect.flip(admin["factory.execution.openPr"](input));
    const { client } = yield* connect(yield* server.restart(), owner);
    yield* deliveredReview(client, manifest);
    const scope = { requestId, runId: FactoryRunId.make(manifest.runId) };
    const files = proofFiles(server.home);
    for (const damage of ["changed", "missing"] as const) {
      for (const { path, bytes } of files) {
        if (damage === "missing") NodeFS.rmSync(path);
        else NodeFS.writeFileSync(path, Buffer.alloc(bytes.length));
      }
      const report = yield* client["factory.evidence.getRunReport"](scope);
      assert.isFalse(report.acceptance.accepted, damage);
      assert.strictEqual(report.accounting.blocked, 1, damage);
      assert.strictEqual(report.verdicts[0]?.blockedCause, "missing_artifact", damage);
    }
    assert.isNull(correlation.prNumber);
    assert.strictEqual(
      NodeChildProcess.execFileSync("git", ["rev-parse", "main"], {
        cwd: server.repoPath,
        encoding: "utf8",
      }).trim(),
      manifest.headSha,
    );
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch()),
      (b) => Effect.promise(() => b.close()),
    );
    yield* Effect.promise(async () => {
      const page = await browser.newPage();
      await page.goto(new URL("file://" + server.repoPath + "/index.html").href);
      assert.include(await page.locator("body").innerText(), "Secure checkout");
    });
    const read = client["factory.execution.getCorrelation"]({ requestId });
    assert.deepStrictEqual((yield* read).localUndo?.paths, undo.undoPaths);
    yield* client["factory.execution.addLocal"](undo);
    yield* client["factory.execution.addLocal"](undo);
    assert.isTrue((yield* read).localUndo?.completed);
    const git = (ref: string) =>
      NodeChildProcess.execFileSync("git", ["rev-parse", ref], {
        cwd: server.repoPath,
        encoding: "utf8",
      }).trim();
    assert.strictEqual(git("main^"), manifest.headSha);
    assert.strictEqual(git("main^{tree}"), git(server.baseSha + "^{tree}"));
    const board = yield* client["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    const operation = board.operations?.find((o) => o.requestId === requestId);
    assert.isTrue(operation?.deliveryUndone);
    const { deliveryUndone: _flag, ...oldFields } = FactoryWorkItemOperation.fields;
    const oldList = Schema.Struct({
      ...FactoryIntakeListWorkItemsResult.fields,
      operations: Schema.optional(
        Schema.Array(
          Schema.Struct({
            ...oldFields,
            deliveryKind: Schema.optional(Schema.NullOr(Schema.Literal("local"))),
          }),
        ),
      ),
    });
    const old = yield* Schema.decodeEffect(oldList)(board);
    assert.strictEqual(
      old.operations?.find((o) => o.requestId === requestId)?.deliveryKind,
      "local",
    );
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const approveAndOpenPr = Effect.fn("PublicPath.approveAndOpenPr")(function* (
  context: Effect.Success<ReturnType<typeof setup>>,
  text: string,
  requestId: ThreadId,
  platform: "web" | "android" = "web",
) {
  const { manifest, input } = yield* approveRelease(context, text, requestId, platform);
  const { correlation: opened } = yield* context.admin["factory.execution.openPr"](input);
  assert.isNotNull(opened.prNumber);
  const checkInput = { ...input, expectedPrNumber: opened.prNumber ?? 0 };
  const check = () => context.admin["factory.execution.checkPr"](checkInput);
  // The fixture's first PR carries one review conversation that the first check resolves.
  const ready = yield* check().pipe(Effect.catch(check));
  assert.strictEqual(ready.correlation.status, "pr_opened");
  return { manifest, checkInput };
});

it.live.each(["create-timeout", "create-429", "duplicate"] as const)(
  "recovers the existing PR after %s without another create",
  (hold, { task }) =>
    Effect.gen(function* () {
      const context = yield* setup("default", task.meta);
      const { server, admin, requestId } = context;
      const { input } = yield* approveRelease(context, "Secure checkout", requestId);
      server.setPrHold(hold);
      const opened = yield* Effect.result(admin["factory.execution.openPr"](input));
      if (hold === "duplicate") {
        assert.strictEqual(opened._tag, "Success");
        if (opened._tag === "Success") assert.strictEqual(opened.success.correlation.prNumber, 1);
      } else {
        assert.strictEqual(opened._tag, "Failure");
        assert.strictEqual(
          (yield* admin["factory.execution.getCorrelation"]({ requestId })).correlation
            .pendingDelivery,
          "create",
        );
        server.setPrHold("empty");
        const read = yield* Deferred.make<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(NodePath.dirname(server.emptyRead), () => {
              if (NodeFS.existsSync(server.emptyRead)) Deferred.doneUnsafe(read, Effect.void);
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );
        const { client } = yield* connect(yield* server.restart(), owner);
        yield* Deferred.await(read).pipe(Effect.timeout("15 seconds"));
        server.setPrHold("none");
        const checked = yield* Effect.result(
          client["factory.execution.checkPr"]({ ...input, expectedPrNumber: null }),
        );
        const saved = (yield* client["factory.execution.getCorrelation"]({ requestId }))
          .correlation;
        assert.strictEqual(saved.prNumber, 1, JSON.stringify(checked));
        assert.strictEqual(saved.status, hold === "create-timeout" ? "pr_closed" : "pr_opened");
        if (hold === "create-timeout")
          yield* Effect.flip(client["factory.execution.openPr"](input));
      }
      assert.strictEqual(server.createCount(), 1);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["before checks", "at merge"] as const)(
  "preserves an independent release pushed %s",
  (when, { task }) =>
    Effect.gen(function* () {
      const context = yield* setup("default", task.meta);
      const { server, admin, requestId } = context;
      const { checkInput, manifest } = yield* approveAndOpenPr(
        context,
        "Secure checkout",
        requestId,
      );
      const race = when === "at merge";
      const release = server.addReleaseNote(race ? "release" : "main");
      if (race) server.setPrHold("advance");
      const result = yield* Effect.result(admin["factory.execution.deliverMergedPr"](checkInput));
      assert.deepStrictEqual(server.remoteParents(), [release]);
      assert.strictEqual(server.changedSince(release), manifest.changedPaths.join("\n"));
      assert.strictEqual(server.changedSince(manifest.headSha), "release.txt");
      if (race) {
        assert.strictEqual(result._tag, "Failure");
        yield* admin["factory.execution.checkPr"](checkInput);
      } else assert.strictEqual(result._tag, "Success");
      const saved = (yield* admin["factory.execution.getCorrelation"]({ requestId })).correlation;
      assert.strictEqual(saved.mergeCommitSha, server.mergedHead());
      assert.strictEqual(saved.status, "merged");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("merges the pull request of a verified Android build at its head", ({ task }) =>
  Effect.gen(function* () {
    const context = yield* setup("android", task.meta);
    const { server, admin, requestId } = context;
    const { manifest, checkInput } = yield* approveAndOpenPr(
      context,
      "Secure checkout",
      requestId,
      "android",
    );
    const verified = yield* context.pm["factory.execution.getCandidateManifest"]({
      candidateId: manifest.candidateId,
    });
    assert.strictEqual(
      verified.verification?.status,
      "verified",
      verified.verification?.detail ?? undefined,
    );
    const { delivery } = yield* admin["factory.execution.deliverMergedPr"](checkInput);
    assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
    assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "verifies a web-only change with web criteria in a project with an Android binding",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, admin, requestId, manifest, verified, shown, adbCalls } = yield* verifyMobile(
        "android",
        task.meta,
        "web",
      );
      assert.deepStrictEqual(manifest.changedPaths, ["index.html"], shown);
      assert.strictEqual(verified.verification?.status, "verified", shown);
      assert.strictEqual(
        verified.verification?.detail,
        "Android was not checked: no changed file is under apps/mobile/. Shared code outside it is not covered.",
        shown,
      );
      // The Android binding has no criterion to check, so the emulator is never touched.
      assert.isEmpty(adbCalls(), shown);
      yield* waitForCommit(server.home, "comparison", manifest.candidateId);
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((decision) => decision.state === "open");
      assert.isDefined(gate, shown);
      const approved = yield* admin["factory.decisions.decide"]({
        decisionId: gate.decisionId,
        commandId: CommandId.make("approve-web-in-android-project"),
        action: "approve",
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "The web change showed the approved checkout text",
        alternativesConsidered: ["Hold"],
      });
      assert.strictEqual(approved.decision.state, "closed");
      assert.strictEqual(server.mergedHead(), server.baseSha);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("does not verify a change to the Android app that has only web criteria", ({ task }) =>
  Effect.gen(function* () {
    const { manifest, verified, shown, adbCalls, refuseApproval } = yield* verifyMobile(
      "android-touch",
      task.meta,
      "web",
    );
    assert.deepStrictEqual(
      [...manifest.changedPaths].sort(),
      ["apps/mobile/android/app/src/main/res/values/strings.xml", "index.html"],
      shown,
    );
    assert.strictEqual(verified.verification?.status, "blocked", shown);
    assert.strictEqual(
      verified.verification?.detail,
      "Android was not checked: this change touches the Android app in apps/mobile/, but the request has no Android checks. Add an Android acceptance criterion, then verify again.",
      shown,
    );
    assert.isEmpty(adbCalls(), shown);
    yield* refuseApproval();
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "does not open a pull request for an approved change to the Android app once Android is bound",
  ({ task }) =>
    Effect.gen(function* () {
      const context = yield* setup("android-late", task.meta);
      const { server, admin, requestId } = context;
      const { manifest, input } = yield* approveRelease(context, "Secure checkout", requestId);
      assert.include(
        manifest.changedPaths,
        "apps/mobile/android/app/src/main/res/values/strings.xml",
      );
      // Bound after the web approval: the change touches the app and nothing checked it.
      yield* context.bindAndroid();
      const refusal = yield* Effect.flip(admin["factory.execution.openPr"](input));
      assert.strictEqual(refusal._tag, "FactoryExecutionError", refusal.message);
      if (refusal._tag === "FactoryExecutionError")
        assert.strictEqual(refusal.reason, "eligibility_failed", refusal.message);
      assert.include(refusal.message, "mobile_not_checked:android");
      assert.include(
        refusal.message,
        "Android was not checked: this change touches the Android app in apps/mobile/, but the request has no Android checks. Add an Android acceptance criterion, then verify again.",
      );
      const pulls = NodePath.join(server.home, "origin.git", "pr.json");
      assert.isFalse(NodeFS.existsSync(pulls), "A pull request was opened");
      assert.strictEqual(server.mergedHead(), server.baseSha);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("refuses a PM who calls deliverMergedPr (pending owner decision)", ({ task }) =>
  Effect.gen(function* () {
    const context = yield* setup("default", task.meta);
    const { server, pm, admin, requestId } = context;
    const { manifest, checkInput } = yield* approveAndOpenPr(context, "Secure checkout", requestId);
    const merge = yield* pm["factory.execution.deliverMergedPr"](checkInput).pipe(Effect.result);
    assert.strictEqual(server.mergedHead(), server.baseSha, "The requesting PM merged the PR");
    assert.strictEqual(merge._tag, "Failure", "The requesting PM reached deliverMergedPr");
    if (merge._tag === "Failure" && merge.failure._tag === "FactoryExecutionError")
      assert.strictEqual(merge.failure.reason, "not_permitted", merge.failure.message);
    const { delivery } = yield* admin["factory.execution.deliverMergedPr"](checkInput);
    assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
    yield* deliveredReview(admin, manifest);
    assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("builds the next request on the merged head of the one before it", ({ task }) =>
  Effect.gen(function* () {
    const context = yield* setup("default", task.meta);
    const { server, admin, openChat, requestId } = context;
    const first = yield* approveAndOpenPr(context, "Secure checkout", requestId);
    const { delivery } = yield* admin["factory.execution.deliverMergedPr"](first.checkInput);
    assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
    const other = yield* openChat(ThreadId.make("next-checkout-chat"));
    const next = yield* approveAndOpenPr(context, "Protected checkout", other);
    assert.strictEqual(
      next.manifest.baseSha,
      delivery.mergeCommitSha,
      "The next request was built on the base from before the previous merge",
    );
    const { delivery: second } = yield* admin["factory.execution.deliverMergedPr"](next.checkInput);
    assert.strictEqual(second.mergeCommitSha, server.mergedHead());
    assert.deepStrictEqual(server.remoteParents(), [delivery.mergeCommitSha]);
    assert.strictEqual(server.remoteTree(), server.treeAt(next.manifest.headSha));
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "holds a merge while the branch requires fewer approvals than when its PR opened",
  ({ task }) =>
    Effect.gen(function* () {
      const context = yield* setup("default", task.meta);
      const { server, admin, pm, requestId } = context;
      server.setReviewRules(2, 2);
      const { manifest, checkInput } = yield* approveAndOpenPr(
        context,
        "Secure checkout",
        requestId,
      );
      server.setReviewRules(1, 2);
      const loosened = yield* Effect.flip(admin["factory.execution.deliverMergedPr"](checkInput));
      assert.strictEqual(server.mergedHead(), server.baseSha, "Merged after the rule was loosened");
      assert.strictEqual(loosened._tag, "FactoryExecutionError", loosened.message);
      if (loosened._tag === "FactoryExecutionError") {
        assert.strictEqual(loosened.reason, "eligibility_failed", loosened.message);
        assert.deepStrictEqual(loosened.reviewRequirement, { required: 2, live: 1 });
      }
      const blocked = (yield* pm["factory.execution.getCorrelation"]({ requestId })).correlation;
      assert.strictEqual(blocked.status, "pr_blocked");
      server.setReviewRules(2, 2);
      const { delivery } = yield* admin["factory.execution.deliverMergedPr"](checkInput);
      assert.strictEqual(delivery.mergeCommitSha, server.mergedHead());
      assert.strictEqual(server.remoteTree(), server.treeAt(manifest.headSha));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "refuses to merge after the base branch was rewritten behind the verified base",
  ({ task }) =>
    Effect.gen(function* () {
      const context = yield* setup("default", task.meta);
      const { server, admin, pm, openChat, requestId } = context;
      const first = yield* approveAndOpenPr(context, "Secure checkout", requestId);
      const { delivery } = yield* admin["factory.execution.deliverMergedPr"](first.checkInput);
      const verifiedBase = delivery.mergeCommitSha ?? "";
      const other = yield* openChat(ThreadId.make("rewritten-checkout-chat"));
      const next = yield* approveAndOpenPr(context, "Protected checkout", other);
      assert.strictEqual(next.manifest.baseSha, verifiedBase);
      // Force-push main back to before the first merge. The host would still merge the PR here.
      server.putBranchBack("main", server.baseSha, verifiedBase);
      const rewritten = yield* Effect.flip(
        admin["factory.execution.deliverMergedPr"](next.checkInput),
      );
      assert.strictEqual(server.mergedHead(), server.baseSha, "Merged onto a rewritten base");
      assert.strictEqual(
        rewritten.message,
        `main was rewritten since this build was verified on ${verifiedBase.slice(0, 7)}, so it no longer contains the commit this build was made from. Restore main on GitHub and retry delivery, or start a new request to build this change on the current main.`,
      );
      const blocked = (yield* pm["factory.execution.getCorrelation"]({ requestId: other }))
        .correlation;
      assert.strictEqual(blocked.status, "pr_blocked");
      server.putBranchBack("main", verifiedBase, server.baseSha);
      const { delivery: second } = yield* admin["factory.execution.deliverMergedPr"](
        next.checkInput,
      );
      assert.strictEqual(second.mergeCommitSha, server.mergedHead());
      assert.deepStrictEqual(server.remoteParents(), [verifiedBase]);
      assert.strictEqual(server.remoteTree(), server.treeAt(next.manifest.headSha));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("starts a request that failed to start again exactly once, for an owner only", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, pmActorId, submit, requestId } = yield* setup("default", task.meta);
    // Freeze holds the queued start; revoking the PM meanwhile makes the held start fail for good.
    yield* admin["factory.steering.setControl"]({ mode: "freeze", reason: "Hold new builds" });
    const { accepted } = yield* submit("Secure checkout");
    const { workItemId } = accepted.workItem;
    yield* admin["factory.roles.revokeProjectRole"]({ projectId, actorId: pmActorId, role: "pm" });
    yield* admin["factory.steering.setControl"]({ mode: "open", reason: "Resume builds" });
    yield* waitForCommit(server.home, "intake", workItemId);
    const row = (client: PublicClient) =>
      client["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
        Effect.map(({ operations }) => operations?.find((op) => op.workItemId === workItemId)),
      );
    const failed = yield* row(admin);
    assert.strictEqual(failed?.intake, "failed", JSON.stringify(failed));
    assert.strictEqual(failed?.restartable, "start");
    assert.isEmpty(server.providerReceipts(), "A start that failed launched a builder");
    yield* admin["factory.roles.setProjectRole"]({ projectId, actorId: pmActorId, role: "pm" });
    const { client: pm } = yield* connect(server, actorId);
    const pmView = yield* row(pm);
    assert.isNotOk(pmView?.restartable, "A PM was offered Try starting again");
    const denied = yield* Effect.flip(
      pm["factory.intake.restartWorkItem"]({ projectId, workItemId }),
    );
    assert.strictEqual(denied._tag, "FactoryIntakeError", denied.message);
    if (denied._tag === "FactoryIntakeError") assert.strictEqual(denied.reason, "not_permitted");
    const restarted = yield* admin["factory.intake.restartWorkItem"]({ projectId, workItemId });
    assert.strictEqual(restarted.restarted, "start");
    const twice = yield* Effect.flip(
      admin["factory.intake.restartWorkItem"]({ projectId, workItemId }),
    );
    assert.strictEqual(twice._tag, "FactoryIntakeError", twice.message);
    if (twice._tag === "FactoryIntakeError") assert.strictEqual(twice.reason, "invalid_input");
    yield* waitForCommit(server.home, "intake", workItemId);
    const started = yield* row(admin);
    assert.strictEqual(started?.intake, "dispatched", JSON.stringify(started));
    const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const trace = yield* admin["factory.execution.getRunTrace"]({ projectId, requestId });
    assert.lengthOf(trace.dispatches, 1, JSON.stringify(trace.dispatches));
    assert.lengthOf(server.providerReceipts(), 1, "Starting again launched more than one build");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "refuses to approve a verified build after its verifier settings change until it is verified again",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, admin, binding, submit, requestId } = yield* setup("default", task.meta);
      const { accepted } = yield* submit("Secure checkout");
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      const { candidateId } = manifest;
      yield* waitForCommit(server.home, "verification", candidateId);
      yield* waitForCommit(server.home, "comparison", candidateId);
      const readVerification = () =>
        admin["factory.execution.getCandidateManifest"]({ candidateId }).pipe(
          Effect.map(({ verification }) => verification),
        );
      assert.strictEqual((yield* readVerification())?.status, "verified");
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha);
      assert.isDefined(gate);
      const approve = (commandId: string) =>
        admin["factory.decisions.decide"]({
          decisionId: gate.decisionId,
          commandId: CommandId.make(commandId),
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Checked the banner on the verified checkout page.",
          alternativesConsidered: ["Hold"],
        });
      let updatedAtMs = binding.updatedAtMs;
      const bind = (enabled: boolean, config: typeof binding.config) =>
        admin["factory.plugins.bindProject"]({
          projectId,
          pluginName: "factory.verifier.web",
          enabled,
          expectedUpdatedAtMs: updatedAtMs,
          config,
          secretBindings: {},
        }).pipe(
          Effect.tap((saved) => Effect.sync(() => (updatedAtMs = saved.binding.updatedAtMs))),
        );
      const edited = { ...binding.config, buildOutputDir: "dist" };
      yield* bind(true, edited);
      assert.strictEqual((yield* readVerification())?.reverify, "settings_changed");
      const changed = yield* Effect.flip(approve("approve-after-edit"));
      assert.strictEqual(changed._tag, "FactoryDecisionError", changed.message);
      if (changed._tag === "FactoryDecisionError") {
        assert.strictEqual(changed.reason, "stale_binding");
        assert.strictEqual(
          changed.message,
          "Verifier settings changed since this build was verified. Verify the build again before approving.",
        );
      }
      const stillOpen = yield* admin["factory.decisions.listForRequest"]({ requestId });
      assert.strictEqual(
        stillOpen.decisions.find((d) => d.decisionId === gate.decisionId)?.state,
        "open",
      );
      const again = { candidateId, commandId: "verify-again-after-edit" };
      const rerun = yield* admin["factory.execution.rerunCandidateVerification"](again);
      assert.isFalse(rerun.replayed);
      assert.isTrue((yield* admin["factory.execution.rerunCandidateVerification"](again)).replayed);
      yield* waitForCommit(server.home, "verification", candidateId);
      yield* waitForCommit(server.home, "comparison", candidateId);
      const reverified = yield* readVerification();
      assert.strictEqual(reverified?.status, "verified");
      assert.isUndefined(reverified?.reverify);

      yield* bind(false, edited);
      assert.strictEqual((yield* readVerification())?.reverify, "verifier_off");
      const off = yield* Effect.flip(approve("approve-while-off"));
      assert.strictEqual(off._tag, "FactoryDecisionError", off.message);
      const noRerun = yield* Effect.flip(
        admin["factory.execution.rerunCandidateVerification"]({
          candidateId,
          commandId: "verify-again-while-off",
        }),
      );
      assert.match(noRerun.message, /Web verification is turned off/);
      yield* bind(true, edited);
      assert.isUndefined((yield* readVerification())?.reverify);
      const { decision } = yield* approve("approve-after-verify-again");
      assert.strictEqual(decision.state, "closed");
      assert.lengthOf(server.providerReceipts(), 1, "Verifying again rebuilt the change");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const postJson = (url: string, token: string, body: unknown) =>
  HttpClient.execute(
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  ).pipe(
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((text) => ({
          status: response.status,
          body: (text ? JSON.parse(text) : null) as Record<string, unknown> | null,
        })),
      ),
    ),
    Effect.provide(FetchHttpClient.layer),
  );

const checkWorker = Effect.fn("PublicPath.checkWorker")(function* (
  server: () => { readonly origin: string },
  admin: Effect.Success<ReturnType<typeof setup>>["admin"],
) {
  const { worker, enrollmentToken } = yield* admin["factory.fleet.enrollWorker"]({
    hostName: "checkout-runner",
    os: "linux",
    labels: { dispatch: "distributed" },
    allowedProjectIds: [projectId],
    capabilities: [checkAction],
    interactiveSlotsTotal: 0,
    headlessSlotsTotal: 1,
    isolationMode: "one_worker_per_project",
  });
  const jobs = (operation: string, body: unknown) =>
    Effect.suspend(() =>
      postJson(
        `${server().origin}/api/factory/workers/${encodeURIComponent(worker.workerId)}/jobs/${operation}`,
        enrollmentToken,
        body,
      ),
    );
  const pin = {
    projectId,
    actionId: checkAction,
    version: 1,
    contentSha256: sha256Hex(checkScript),
  };
  const pull = jobs("pull", { actions: [pin] });
  /** Takes the next check and its files, as a worker does before it runs one. */
  const take = Effect.gen(function* () {
    const claim = yield* pull.pipe(
      Effect.repeat({
        until: (reply) => reply.status !== 204,
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The worker protocol is pull-only; a real worker polls the same way.
        schedule: Schedule.spaced("250 millis"),
      }),
      Effect.timeout("90 seconds"),
    );
    assert.strictEqual(claim.status, 200, JSON.stringify(claim.body));
    const { job, leaseToken } = claim.body as {
      job: { jobId: string; requestId: string; revision: string };
      leaseToken: string;
    };
    const lease = { jobId: job.jobId, leaseToken };
    const snapshot = yield* jobs("snapshot", lease);
    assert.strictEqual(snapshot.status, 200, "The coordinator sent no project snapshot");
    return { job, lease };
  });
  return { jobs, pull, take };
});
const remoteCheckList = Effect.fn("PublicPath.remoteCheckList")(function* (server: {
  readonly origin: string;
  readonly sessionFor: (subject: typeof owner) => string;
}) {
  const listed = yield* postJson(
    server.origin + "/api/factory/remote-checks",
    server.sessionFor(owner),
    { projectId, action: "list" },
  );
  assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
  return (listed.body?.jobs ?? []) as ReadonlyArray<Record<string, unknown>>;
});
type BoardOperation = Effect.Success<
  ReturnType<Effect.Success<ReturnType<typeof setup>>["admin"]["factory.intake.listWorkItems"]>
>["operations"];
const boardUntil = (
  client: Effect.Success<ReturnType<typeof setup>>["admin"],
  requestId: string,
  until: (operation: NonNullable<BoardOperation>[number] | undefined) => boolean,
) =>
  client["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
    Effect.map(({ operations }) => operations?.find((op) => op.requestId === requestId)),
    Effect.repeat({
      until,
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The board has no change stream; the run polls the job every 500 ms.
      schedule: Schedule.spaced("250 millis"),
      times: 120,
    }),
  );

it.live("shows that nothing ran when a worker reports snapshot_integrity", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, submit, requestId } = yield* setup("remote-check", task.meta);
    const { jobs, take } = yield* checkWorker(() => server, admin);
    yield* submit("Secure checkout");
    const { lease } = yield* take;
    const report = { ...lease, reason: "snapshot_integrity" };
    assert.deepStrictEqual(yield* jobs("abandon", report), {
      status: 200,
      body: { accepted: true },
    });
    assert.strictEqual((yield* jobs("abandon", report)).status, 409);
    const [job] = yield* remoteCheckList(server);
    assert.strictEqual(job?.state, "indeterminate", JSON.stringify(job));
    assert.deepInclude(job, { indeterminateReason: "snapshot_integrity" });
    assert.isNull(job?.receipt ?? null, "A check that did not run recorded a result");
    const board = yield* boardUntil(
      admin,
      requestId,
      (operation) =>
        (Boolean(operation?.restartable) || operation?.run === "failed") &&
        (operation?.runError ?? operation?.startError) != null &&
        !operation?.finishing,
    );
    const shown = JSON.stringify(board);
    assert.match(
      board?.runError ?? board?.startError ?? "",
      /did not run: the project snapshot failed its integrity check/,
      shown,
    );
    // The message says retrying will not help and to start a new run, so the board must agree.
    assert.notStrictEqual(board?.intake, "retry_pending", "Retried a check that never ran");
    assert.isOk(board?.restartable, `The owner was told to start a new run but cannot: ${shown}`);
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    assert.isUndefined(
      decisions.find((decision) => decision.state === "open"),
      "A check that never ran reached the release gate",
    );
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("runs a check that did not run again on the same build, without a new build", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, submit, openChat, requestId } = yield* setup("remote-check", task.meta);
    let current: Pick<typeof server, "origin" | "sessionFor"> = server;
    const { jobs, pull, take } = yield* checkWorker(() => current, admin);
    yield* submit("Secure checkout");
    const first = yield* take;
    const report = { reason: "check_tool_missing", program: "bwrap" };
    assert.deepStrictEqual(yield* jobs("abandon", { ...first.lease, ...report }), {
      status: 200,
      body: { accepted: true },
    });
    assert.strictEqual((yield* jobs("abandon", { ...first.lease, ...report })).status, 409);
    const [reported] = yield* remoteCheckList(server);
    assert.deepInclude(reported, { state: "indeterminate", checkNotRun: report });
    assert.isNull(reported?.receipt ?? null, "A check that did not run recorded a result");
    const paused = yield* boardUntil(admin, requestId, (op) => op?.checkPause?.waiting === true);
    const pause = paused?.checkPause;
    if (!pause) return assert.fail(`The build did not wait: ${JSON.stringify(paused)}`);
    assert.include(pause, {
      check: checkAction,
      hostName: "checkout-runner",
      ...report,
      presses: 0,
      canRerun: true,
      approvalWaiting: false,
    });
    assert.include(paused, { run: "running", pendingApprovals: 0 });
    assert.isNull(paused?.runError ?? null);
    assert.notStrictEqual(paused?.intake, "retry_pending", "Retried a check that never ran");
    const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
    assert.isUndefined(
      decisions.find((decision) => decision.state === "open"),
      "A check that never ran reached the release gate",
    );
    assert.lengthOf(server.providerReceipts(), 1);

    // The paused request holds nothing: another request of the project builds and is checked.
    const second = yield* openChat(ThreadId.make("second-chat"));
    yield* submit("Order total", undefined, second);
    const other = yield* take;
    assert.notStrictEqual(other.job.requestId, requestId);
    const passed = { receipt: { ok: true, exitCode: 0, outputSha256: "a".repeat(64) } };
    assert.strictEqual((yield* jobs("finish", { ...other.lease, ...passed })).status, 200);

    const restarted = yield* server.restart();
    current = restarted;
    const { client } = yield* connect(restarted, owner);
    // Longer than one round of everything the server resumes after a start.
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Proves an absence: nothing may be queued, and no event says so.
    yield* Effect.sleep("7 seconds");
    assert.strictEqual((yield* pull).status, 204, "A restart queued the check again");
    const kept = yield* boardUntil(client, requestId, (op) => op?.checkPause !== undefined);
    assert.deepStrictEqual(kept?.checkPause, pause);

    const press = { runId: pause.runId, nodeId: pause.nodeId, presses: pause.presses };
    // Two people press at the same moment.
    const answers = yield* Effect.all(
      [
        client["factory.execution.rerunWorkerCheck"](press),
        client["factory.execution.rerunWorkerCheck"](press),
      ],
      { concurrency: 2 },
    );
    assert.deepStrictEqual(answers, [{}, {}]);
    const queued = yield* boardUntil(client, requestId, (op) => op?.checkPause?.waiting === false);
    assert.strictEqual(queued?.checkPause?.presses, 1);
    const again = yield* take;
    assert.strictEqual(again.job.requestId, requestId);
    assert.notStrictEqual(again.job.jobId, first.job.jobId);
    assert.strictEqual(again.job.revision, first.job.revision);
    const queue = yield* remoteCheckList(current);
    assert.lengthOf(
      queue.filter(({ job }) => (job as typeof again.job).requestId === requestId),
      2,
      `Two presses queued two checks: ${JSON.stringify(queue)}`,
    );
    assert.strictEqual((yield* jobs("finish", { ...again.lease, ...passed })).status, 200);
    const review = yield* boardUntil(client, requestId, (op) => (op?.pendingApprovals ?? 0) > 0);
    assert.strictEqual(review?.pendingApprovals, 1, JSON.stringify(review));
    assert.isUndefined(review?.checkPause);
    // One build for each request. The second try started none.
    assert.lengthOf(server.providerReceipts(), 2);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("refuses every answer to an approval opened beside a check that did not run", ({ task }) =>
  Effect.gen(function* () {
    const { server, admin, submit, requestId } = yield* setup(
      "remote-check-beside-review",
      task.meta,
    );
    const { jobs, take } = yield* checkWorker(() => server, admin);
    const { accepted } = yield* submit("Secure checkout");
    const first = yield* take;
    const report = { ...first.lease, reason: "check_tool_missing", program: "bwrap" };
    assert.strictEqual((yield* jobs("abandon", report)).status, 200);
    const paused = yield* boardUntil(
      admin,
      requestId,
      (op) => op?.checkPause?.waiting === true && op.checkPause.approvalWaiting,
    );
    const pause = paused?.checkPause;
    if (!pause?.approvalWaiting) return assert.fail(JSON.stringify(paused));
    yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
    const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
    const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
      correlationId: correlation.correlationId,
    });
    // The build passed its own verification, so only the waiting check stands in the way.
    yield* waitForCommit(server.home, "verification", manifest.candidateId);
    const readGate = admin["factory.decisions.listForRequest"]({ requestId }).pipe(
      Effect.map(({ decisions }) =>
        decisions.find((d) => d.state === "open" && d.headRevision === manifest.headSha),
      ),
    );
    const gate = yield* readGate;
    if (!gate) return assert.fail("The approval beside the check did not open");
    const command = {
      decisionId: gate.decisionId,
      seenBinding: {
        intentRevision: gate.intentRevision,
        headRevision: gate.headRevision,
        build: gate.build,
      },
      alternativesConsidered: [],
      rationale: "Looks good.",
    };
    const refuseAll = Effect.fn("PublicPath.refuseAll")(function* (when: string) {
      for (const [name, answer] of [
        ["approve", { action: "approve" }],
        ["approve without a note", { action: "approve", rationale: "" }],
        ["reject", { action: "reject" }],
        ["send back", { action: "send_back", correction: { candidateId: manifest.candidateId } }],
      ] as const) {
        const refused = yield* Effect.flip(
          admin["factory.decisions.decide"]({
            ...command,
            ...answer,
            commandId: CommandId.make(`${name}-${when}`.replaceAll(" ", "-")),
          }),
        );
        assert.deepInclude(refused, { reason: "stale_binding" }, `${name} while it ${when}`);
      }
      const open = yield* readGate;
      assert.strictEqual(open?.decisionId, gate.decisionId);
      assert.isUndefined(open?.sendBack);
      const shown = yield* boardUntil(admin, requestId, () => true);
      assert.strictEqual(shown?.pendingApprovals, 0);
      assert.isUndefined(shown?.reviewOpen);
    });
    yield* refuseAll("waits");

    const { runId, nodeId, presses } = pause;
    assert.deepStrictEqual(
      yield* admin["factory.execution.rerunWorkerCheck"]({ runId, nodeId, presses }),
      {},
    );
    const again = yield* take;
    yield* refuseAll("runs again");
    const passed = { receipt: { ok: true, exitCode: 0, outputSha256: "a".repeat(64) } };
    assert.strictEqual((yield* jobs("finish", { ...again.lease, ...passed })).status, 200);
    const review = yield* boardUntil(admin, requestId, (op) => (op?.pendingApprovals ?? 0) > 0);
    assert.strictEqual(review?.pendingApprovals, 1, JSON.stringify(review));
    assert.isDefined((yield* readGate)?.sendBack);
    yield* waitForCommit(server.home, "comparison", manifest.candidateId);
    const { decision } = yield* admin["factory.decisions.decide"]({
      ...command,
      action: "approve",
      commandId: CommandId.make("approve-checked"),
    });
    assert.isTrue(decision.approvalValid);
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

const offersTicketRebuild = (feature: FactoryFeatureProgress | undefined, id: string) =>
  !!feature?.canRebuild && feature.tickets.some((t) => t.id === id && t.rebuilds?.includes(id));

it.live.each(["feature", "feature-clash"] as const)(
  "integrates approved tickets after restart through production intake (%s)",
  (scenario, { task }) =>
    Effect.gen(function* () {
      const { server, submit, requestId } = yield* setup(scenario, task.meta);
      const { accepted } = yield* submit("Secure checkout");
      if (scenario === "feature") yield* waitForCommit(server.home, "featureStarted", requestId);
      const { client } = yield* connect(
        scenario === "feature" ? yield* server.restart() : server,
        owner,
      );
      if (scenario === "feature-clash") {
        yield* waitForCommit(server.home, "featureBlocked", requestId);
        assert.isFalse(server.hasPr());
      } else {
        yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
        const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
        const { manifest } = yield* client["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        yield* waitForCommit(server.home, "verification", manifest.candidateId);
        const verified = yield* client["factory.execution.getCandidateManifest"]({
          candidateId: manifest.candidateId,
        });
        assert.strictEqual(verified.verification?.status, "verified");
        const combined = yield* client["factory.evidence.getRunReport"]({
          requestId,
          runId: FactoryRunId.make(manifest.runId),
        });
        assert.deepStrictEqual(
          combined.verdicts
            .filter((v) => v.executed && v.verdict === "pass" && v.buildId === manifest.buildId)
            .map((v) => v.criterionId.split(":").at(-1))
            .toSorted(),
          ["A", "B", "C"],
        );
        assert.lengthOf(combined.verdicts, 3);
        assert.match(manifest.branchName, /^factory\/feature-/);
        const tree = server.indexAt(manifest.headSha).toString();
        for (const text of ["Secure checkout", "Order total", "Shipping address"])
          assert.include(tree, "<h1>" + text + "</h1>");
        assert.isFalse(server.hasPr());
        const preview = yield* client["factory.preview.publish"]({
          requestId,
          verifiedCandidateId: manifest.candidateId,
        });
        assert.strictEqual(preview.card.state, "ready", preview.card.edgeDetail ?? "");
        assert.strictEqual(preview.card.testedHead, manifest.headSha);
        const { decisions } = yield* client["factory.decisions.listForRequest"]({ requestId });
        const open = decisions.filter((d) => d.state === "open");
        assert.lengthOf(open, 1);
        const gate = open[0]!;
        assert.strictEqual(gate.headRevision, manifest.headSha);
        yield* client["factory.decisions.decide"]({
          decisionId: gate.decisionId,
          commandId: CommandId.make("release-feature"),
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Reviewed the combined checkout.",
          alternativesConsidered: ["Hold for changes"],
        });
        yield* client["factory.execution.openPr"]({
          correlationId: correlation.correlationId,
          title: "Update checkout",
          expectedPrHost: "fixture.invalid",
          summary: "Update checkout",
          decisionId: gate.decisionId,
          expectedHeadSha: manifest.headSha,
          expectedBuildId: manifest.buildId,
          expectedIntentRevision: gate.intentRevision,
        });
        assert.isTrue(server.hasPr());
      }
      const receipts = server.providerReceipts().map((r) => r.criterionId.split(":").at(-1));
      assert.deepStrictEqual(receipts.toSorted(), ["A", "B", "C"]);
      assert.isBelow(receipts.indexOf("A"), receipts.indexOf("B"));
      const progress = yield* client["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map(
          (board) =>
            board.operations?.find((op) => op.workItemId === accepted.workItem.workItemId)?.feature,
        ),
        Effect.repeat({
          until: (feature) => scenario !== "feature-clash" || offersTicketRebuild(feature, "A"),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The Board has no stream for ticket rebuild offers.
          schedule: Schedule.spaced("250 millis"),
          times: 32,
        }),
      );
      assert.lengthOf(progress?.tickets ?? [], 3);
      if (scenario === "feature-clash") {
        assert.isTrue(offersTicketRebuild(progress, "A"));
        assert.strictEqual(progress?.notice?.check, "Unique headings");
        assert.isDefined(progress);
        const correction = {
          projectId,
          workItemId: accepted.workItem.workItemId,
          feature: {
            id: progress.id,
            generation: progress.generation,
            ticketId: "A",
            note: "Use a paragraph for the title.",
          },
        };
        yield* client["factory.intake.restartWorkItem"](correction);
        assert.isTrue(
          yield* Effect.isFailure(client["factory.intake.restartWorkItem"](correction)),
        );
        yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
        assert.deepStrictEqual(
          server
            .providerReceipts()
            .map((r) => r.criterionId.split(":").at(-1))
            .toSorted(),
          ["A", "A", "B", "B", "C"],
        );
        const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
        const { manifest } = yield* client["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        assert.include(server.indexAt(manifest.headSha).toString(), "<p>Secure checkout</p>");
      }
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("skips blocked and superseded ticket checks without reserving a review", ({ task }) =>
  Effect.gen(function* () {
    const { server, submit, requestId, admin } = yield* setup("feature-opinion", task.meta);
    const db = new NodeSqlite.DatabaseSync(
      NodePath.join(server.home, "userdata", "statev2.sqlite"),
      { timeout: 5000 },
    );
    try {
      db.exec(`CREATE TRIGGER end_check AFTER INSERT ON factory_candidate_jobs
        BEGIN UPDATE factory_candidate_jobs SET status=CASE WHEN EXISTS (
          SELECT 1 FROM factory_candidate_manifests m JOIN factory_feature_children t USING(request_id)
          WHERE m.candidate_id=NEW.candidate_id AND t.ticket_id='A'
        ) THEN 'blocked' ELSE 'superseded' END WHERE candidate_id=NEW.candidate_id; END;`);
      const { accepted } = yield* submit("Secure checkout");
      yield* waitForCommit(server.home, "skippedTickets", requestId);
      const board = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      const tickets = board.operations?.find((o) => o.workItemId === accepted.workItem.workItemId)
        ?.feature?.tickets;
      assert.deepStrictEqual(
        tickets
          ?.filter((t) => t.reviewSkipped)
          .map((t) => t.id)
          .toSorted(),
        ["A", "C"],
      );
      assert.isUndefined(
        db
          .prepare("SELECT 1 FROM factory_dispatch_outbox WHERE node_id='factory-second-review'")
          .get(),
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(server.home, "opinions")));

      const candidateId = tickets?.find((ticket) => ticket.id === "A")?.candidateId;
      assert.isDefined(candidateId);
      yield* admin["factory.execution.rerunCandidateVerification"]({
        candidateId,
        commandId: "retry-blocked-ticket",
      });
      yield* waitForCommit(server.home, "verification", candidateId);
      const rerun = yield* admin["factory.execution.getCandidateManifest"]({ candidateId });
      assert.strictEqual(rerun.verification?.status, "verified");
      assert.deepInclude(rerun.secondReviews?.[0], {
        status: "skipped",
        text: "No second review was started because the ticket check had not passed yet.",
      });
    } finally {
      db.close();
    }
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each([false, true])(
  "reviews each feature ticket once and only the rebuilt ticket after integration restart (legacy %s)",
  (legacy, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup(
        "feature-opinion",
        task.meta,
        legacy,
      );
      const db = new NodeSqlite.DatabaseSync(
        NodePath.join(server.home, "userdata", "statev2.sqlite"),
        { timeout: 5000 },
      );
      let workItemId: WorkItemId;
      try {
        // Keep B's check in flight while the other tickets finish.
        db.exec(`CREATE TRIGGER hold_last_check AFTER INSERT ON factory_candidate_jobs
          WHEN EXISTS (SELECT 1 FROM factory_candidate_manifests m JOIN factory_feature_children t USING(request_id)
            WHERE m.candidate_id=NEW.candidate_id AND t.ticket_id='B')
          BEGIN UPDATE factory_candidate_jobs SET status='running',claimed_at_ms=9999999999999 WHERE candidate_id=NEW.candidate_id; END;`);
        const { accepted } = yield* submit("Secure checkout");
        workItemId = accepted.workItem.workItemId;
        yield* waitForCommit(server.home, "reviewedTickets", requestId);
        if (legacy) yield* waitForCommit(server.home, "legacyTickets", requestId);
        else yield* waitForCommit(server.home, "reviewHold", "%Waiting for the ticket check%");
        assert.strictEqual(
          db
            .prepare(
              "SELECT count(*) AS n FROM factory_dispatch_outbox WHERE node_id='factory-second-review'",
            )
            .get()?.n,
          legacy ? 3 : 2,
        );
        const board = yield* admin["factory.intake.listWorkItems"]({
          projectId,
          includeOperations: true,
        });
        const inbox = yield* admin["factory.intake.listWorkItems"]({
          inboxActorId: SteeringAuthorId.make(owner),
          includeOperations: true,
        });
        for (const result of [board, inbox]) {
          const parent = result.operations?.find((o) => o.workItemId === workItemId);
          assert.isDefined(parent);
          assert.strictEqual(parent.intake, "claimed", JSON.stringify(parent));
          assert.isNull(parent.runId);
          assert.isNull(parent.startError);
          assert.isNull(parent.needsYou);
        }
        const ticket = board.operations
          ?.find((o) => o.workItemId === workItemId)
          ?.feature?.tickets.find((t) => t.id === "B");
        assert.isDefined(ticket);
        assert.notStrictEqual(ticket.state, "verified");
        assert.isUndefined(ticket.checks?.[0]?.result);
        assert.isUndefined(db.prepare("SELECT 1 FROM factory_feature_integrations").get());
        if (!legacy) {
          assert.isUndefined(
            db
              .prepare(
                "SELECT 1 FROM factory_fleet_leases WHERE active=1 AND step_id='factory-second-review'",
              )
              .get(),
          );
          NodeFS.writeFileSync(NodePath.join(server.home, "pause"), "");
        }
        db.exec("DROP TRIGGER hold_last_check");
        assert.strictEqual(
          db
            .prepare(
              "UPDATE factory_candidate_jobs SET status='pending',claimed_at_ms=NULL WHERE claimed_at_ms=9999999999999",
            )
            .run().changes,
          1,
        );
      } finally {
        db.close();
      }
      yield* waitForCommit(server.home, "featureStarted", requestId);
      if (!legacy) {
        yield* waitForCommit(server.home, "reviewHold", "%Sign in to Claude%");
        yield* waitForCommit(server.home, "featureHoldReleased", requestId);
      }
      const { client } = yield* connect(yield* server.restart(), owner);
      if (!legacy) NodeFS.unlinkSync(NodePath.join(server.home, "pause"));
      const check = Effect.fn("ticket.review")(function* (count: number) {
        yield* waitForCommit(server.home, "intake", workItemId);
        const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
        const { manifest } = yield* client["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        yield* waitForCommit(server.home, "verification", manifest.candidateId);
        const calls = NodeFS.readFileSync(NodePath.join(server.home, "opinions"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.deepStrictEqual(
          calls.map((call) => call.model),
          Array(count).fill("claude-opus-5-5"),
        );
        return yield* client["factory.execution.getCandidateManifest"]({
          candidateId: manifest.candidateId,
        });
      });
      const before = yield* check(3);
      const report = yield* client["factory.evidence.getRunReport"]({
        requestId,
        runId: FactoryRunId.make(before.manifest.runId),
      });
      assert.deepStrictEqual(
        report.verdicts
          .filter((v) => v.verdict !== "pass")
          .map((v) => v.criterionId.split(":").at(-1)),
        ["whole-feature"],
      );
      assert.lengthOf(report.verdicts, 4);
      assert.strictEqual(before.verification?.status, "failed");
      const { operations } = yield* client["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      const feature = operations?.find((o) => o.workItemId === workItemId)?.feature;
      assert.isDefined(feature);
      yield* client["factory.intake.restartWorkItem"]({
        projectId,
        workItemId,
        feature: {
          id: feature.id,
          generation: feature.generation,
          ticketId: "C",
          note: "Use a paragraph for the title.",
        },
      });
      const after = yield* check(4);
      assert.deepStrictEqual(after.secondReviews?.map((r) => r.ticket).toSorted(), ["A", "B", "C"]);
      for (const ticket of ["A", "B", "C"]) {
        const row = after.secondReviews?.find((r) => r.ticket === ticket);
        assert.strictEqual(row?.status, "opinion");
        assert.strictEqual(row?.builder, "gpt-5.4");
        assert.strictEqual(row?.reviewer, "claude-opus-5-5");
        assert.strictEqual(
          row?.head === before.secondReviews?.find((r) => r.ticket === ticket)?.head,
          ticket !== "C",
        );
      }
      assert.strictEqual(after.verification?.status, "verified");
      assert.deepStrictEqual(
        server
          .providerReceipts()
          .map((r) => r.criterionId.split(":").at(-1))
          .toSorted(),
        ["A", "B", "C", "C"],
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Two complete feature builds and their verification can exceed 120s even with commit notifications.
it.live(
  "replaces the failed combined candidate and gate while reusing the independent ticket",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, binding, admin, submit, requestId } = yield* setup(
        "feature-verification",
        task.meta,
      );
      const { accepted } = yield* submit("Secure checkout");
      const workItemId = accepted.workItem.workItemId;
      yield* waitForCommit(server.home, "intake", workItemId);
      const candidate = () =>
        Effect.gen(function* () {
          const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
          const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
            correlationId: correlation.correlationId,
          });
          yield* waitForCommit(server.home, "verification", manifest.candidateId);
          return yield* admin["factory.execution.getCandidateManifest"]({
            candidateId: manifest.candidateId,
          });
        });
      const before = yield* candidate();
      assert.strictEqual(before.verification?.status, "failed");
      const report = yield* admin["factory.evidence.getRunReport"]({
        requestId,
        runId: FactoryRunId.make(before.manifest.runId),
      });
      assert.deepStrictEqual(
        report.verdicts
          .filter((v) => v.verdict !== "pass")
          .map((v) => v.criterionId.split(":").at(-1)),
        ["whole-feature"],
      );
      assert.deepStrictEqual(
        report.verdicts
          .filter(
            (v) => v.verdict === "pass" && v.executed && v.buildId === before.manifest.buildId,
          )
          .map((v) => v.criterionId.split(":").at(-1))
          .toSorted(),
        ["A", "B", "C"],
      );
      assert.lengthOf(report.verdicts, 4);
      const { decisions: pending } = yield* admin["factory.decisions.listForRequest"]({
        requestId,
      });
      const gate = pending.find((d) => d.state === "open");
      assert.isDefined(gate);
      const refused = yield* Effect.flip(
        admin["factory.decisions.decide"]({
          decisionId: gate.decisionId,
          commandId: CommandId.make("refuse-failed-whole-feature"),
          action: "approve",
          seenBinding: {
            intentRevision: gate.intentRevision,
            headRevision: gate.headRevision,
            build: gate.build,
          },
          rationale: "Review the combined checkout.",
          alternativesConsidered: ["Rebuild"],
        }),
      );
      assert.match(refused.message, /cannot be approved/);
      assert.isFalse(server.hasPr());
      const { operations } = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      const feature = operations?.find((o) => o.workItemId === workItemId)?.feature;
      assert.isDefined(feature);
      assert.strictEqual(feature.notice?.code, "verification");
      const blocked = yield* Effect.flip(
        admin["factory.intake.restartWorkItem"]({ projectId, workItemId }),
      );
      assert.include(blocked.message, "rebuild one ticket");
      assert.isTrue(feature.canRebuild);
      yield* admin["factory.intake.restartWorkItem"]({
        projectId,
        workItemId,
        feature: {
          id: feature.id,
          generation: feature.generation,
          ticketId: "A",
          note: "Keep the address available after continuing.",
        },
      });
      yield* waitForCommit(server.home, "intake", workItemId);
      const after = yield* candidate();
      assert.notStrictEqual(after.manifest.runId, before.manifest.runId);
      assert.strictEqual(after.verification?.status, "verified");
      assert.deepStrictEqual(
        server
          .providerReceipts()
          .map((r) => r.criterionId.split(":").at(-1))
          .toSorted(),
        ["A", "A", "B", "B", "C"],
      );
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      assert.deepStrictEqual(
        decisions.filter((d) => d.state === "open").map((d) => d.headRevision),
        [after.manifest.headSha],
      );
      yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: "factory.verifier.web",
        enabled: true,
        expectedUpdatedAtMs: binding.updatedAtMs,
        config: { ...binding.config, buildOutputDir: "dist" },
        secretBindings: {},
      });
      const stale = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map((r) => r.operations?.find((o) => o.workItemId === workItemId)?.feature),
        Effect.repeat({
          until: (f) => f?.notice?.code === "proof",
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The scheduler checks the saved proof on its next tick.
          schedule: Schedule.spaced("500 millis"),
          times: 32,
        }),
      );
      assert.strictEqual(stale?.notice?.code, "proof");
      assert.isDefined(stale?.notice?.ticket);
      assert.strictEqual(stale?.tickets.find((t) => t.id === stale.notice?.ticket)?.state, "proof");
      assert.isTrue(stale?.canRebuild);
      assert.lengthOf(server.providerReceipts(), 5);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
  240_000,
);

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Building the combined change and rechecking it after a ticket revision can exceed 120s on CI.
it.live(
  "sends a failed combined review back to one ticket and rechecks the new integration",
  ({ task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup("feature-verification", task.meta);
      const { accepted } = yield* submit("Secure checkout");
      const read = Effect.gen(function* () {
        yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
        const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId });
        const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        yield* waitForCommit(server.home, "verification", manifest.candidateId);
        const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
        const gate = decisions.find((d) => d.state === "open");
        assert.isDefined(gate);
        assert.strictEqual(gate.headRevision, manifest.headSha);
        return { gate, manifest };
      });
      const { gate, manifest } = yield* read;
      assert.strictEqual(gate.sendBack?.tickets.find((t) => t.id === "A")?.rebuilds, 2);
      const fix = {
        decisionId: gate.decisionId,
        commandId: CommandId.make("fix-combined"),
        action: "send_back" as const,
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Keep the address available after continuing.",
        alternativesConsidered: [],
        correction: { candidateId: manifest.candidateId, ticketId: "A" },
      };
      yield* Effect.flip(
        admin["factory.decisions.decide"]({
          ...fix,
          correction: { candidateId: manifest.candidateId },
        }),
      );
      yield* admin["factory.decisions.decide"](fix);
      assert.isTrue((yield* admin["factory.decisions.decide"](fix)).duplicate);
      const after = yield* read;
      assert.notStrictEqual(after.manifest.runId, manifest.runId);
      assert.strictEqual(after.gate.sendBack?.version, 2);
      const report = yield* admin["factory.evidence.getRunReport"]({
        requestId,
        runId: FactoryRunId.make(after.manifest.runId),
      });
      assert.strictEqual(report.accounting.passed, 4);
      assert.deepStrictEqual(
        server
          .providerReceipts()
          .map((r) => r.criterionId.split(":").at(-1))
          .toSorted(),
        ["A", "A", "B", "B", "C"],
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
  240_000,
);

it.live("does not send a paid child twice after losing its provider acceptance reply", ({ task }) =>
  Effect.gen(function* () {
    const { server, submit, requestId } = yield* setup("feature-lost", task.meta);
    const hold = NodePath.join(server.home, "hold-turn");
    NodeFS.writeFileSync(hold, "");
    yield* submit("Secure checkout");
    yield* Effect.sync(() => NodeFS.existsSync(hold + ".seen")).pipe(
      Effect.repeat({
        until: Boolean,
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Only the external provider observes the accepted request before its reply.
        schedule: Schedule.spaced("250 millis"),
        times: 160,
      }),
    );
    assert.isTrue(NodeFS.existsSync(hold + ".seen"));
    const { client } = yield* connect(yield* server.restart(), owner);
    const result = yield* client["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    }).pipe(
      Effect.map((r) => r.operations?.[0]?.feature?.tickets[0]?.state),
      Effect.repeat({
        until: (state) => state === "unknown" || state === "failed",
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The Board is a polling projection of the restarted scheduler.
        schedule: Schedule.spaced("500 millis"),
        times: 60,
      }),
    );
    assert.include(["unknown", "failed"], result);
    // Wait for the restarted scheduler to reclaim and release the expired hold.
    yield* waitForCommit(server.home, "featureHoldReleased", requestId);
    // A pause and resume makes each new scheduler pass observable even when the ticket stays uncertain.
    for (const mode of ["drain", "open", "drain", "open", "drain", "open"] as const) {
      yield* client["factory.steering.setControl"]({ mode, reason: "Confirm receipt recovery" });
      const progress = yield* client["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map((r) => r.operations?.[0]?.feature),
        Effect.repeat({
          until: (f) => !!f && (f.notice?.code === "paused") === (mode === "drain"),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The scheduler publishes controls on each pass.
          schedule: Schedule.spaced("500 millis"),
          times: 32,
        }),
      );
      assert.strictEqual(progress?.notice?.code === "paused", mode === "drain");
      assert.include(["unknown", "failed"], progress?.tickets[0]?.state);
      assert.strictEqual(NodeFS.readFileSync(hold + ".calls", "utf8"), "1");
    }
    assert.strictEqual(NodeFS.readFileSync(hold + ".calls", "utf8"), "1");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live(
  "refuses to remove or replace the pinned reviewer while a feature has tickets left",
  ({ task }) =>
    Effect.gen(function* () {
      const { admin, submit, published } = yield* setup("feature-opinion", task.meta);
      const off = yield* prepareStarterChange(admin, [], { baseVersion: 1, pin: null });
      yield* admin["factory.authoring.publishDraft"](off.publish);
      const rollback = {
        projectId,
        workflowId: published.definition.workflowId,
        reason: "Restore the reviewer",
      };
      yield* admin["factory.authoring.rollbackVersion"]({
        ...rollback,
        expectedActiveVersion: 2,
        targetVersion: 1,
      });
      yield* admin["factory.org.setBudgetCap"]({
        projectId,
        scopeKind: "project",
        scopeId: TrimmedNonEmptyString.make(projectId),
        cap: { maxCostUsd: 100, maxTurns: PositiveInt.make(1) },
      });
      yield* submit("Secure checkout");
      const feature = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map((r) => r.operations?.[0]?.feature),
        Effect.repeat({
          until: (f) => !!f?.tickets.some((t) => t.state === "budget"),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The Board has no stream for ticket budget changes.
          schedule: Schedule.spaced("500 millis"),
          times: 100,
        }),
      );
      assert.isDefined(feature);
      const target = { ...rollback, expectedActiveVersion: 1, targetVersion: 2 };
      const warning = yield* Effect.flip(admin["factory.authoring.rollbackVersion"](target));
      if (warning._tag !== "FactoryAuthoringError") return assert.fail(warning.message);
      const denied = yield* Effect.flip(
        admin["factory.authoring.rollbackVersion"]({
          ...target,
          confirmedFeatures: warning.runningFeatures!.map((f) => f.key),
        }),
      );
      assert.include(denied.message, "finishes or is stopped");
      for (const pin of [null, { model: "claude-sonnet-4-6", effort: "high" }]) {
        const draft = yield* prepareStarterChange(admin, [], { baseVersion: 2, pin });
        const blocked = yield* Effect.flip(
          admin["factory.authoring.publishDraft"]({ ...draft.publish, reviewStarterVersion: 1 }),
        );
        if (blocked._tag !== "FactoryAuthoringError") return assert.fail(blocked.message);
        const direct = yield* Effect.flip(
          admin["factory.authoring.publishDraft"]({
            ...draft.publish,
            confirmedFeatures: blocked.runningFeatures!.map((f) => f.key),
          }),
        );
        assert.include(direct.message, "finishes or is stopped");
        assert.include(blocked.message, "Checkout title");
        assert.include(blocked.message, "finishes or is stopped");
      }
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps the next project turn for a ticket waiting on its check", ({ task }) =>
  Effect.gen(function* () {
    const { admin, server, submit, requestId } = yield* setup("feature-opinion", task.meta);
    yield* admin["factory.org.setBudgetCap"]({
      projectId,
      scopeKind: "project",
      scopeId: TrimmedNonEmptyString.make(projectId),
      cap: { maxCostUsd: 100, maxTurns: PositiveInt.make(2) },
    });
    const db = new NodeSqlite.DatabaseSync(
      NodePath.join(server.home, "userdata", "statev2.sqlite"),
      { timeout: 5000 },
    );
    try {
      // A and C are independent. Give the scheduler another full pass to try starting the sibling.
      db.exec(`CREATE TRIGGER hold_check AFTER INSERT ON factory_candidate_jobs
        BEGIN UPDATE factory_candidate_jobs SET status='running',claimed_at_ms=9999999999999 WHERE candidate_id=NEW.candidate_id; END;
        CREATE TRIGGER saw_retry AFTER UPDATE OF last_error ON factory_feature_children
        WHEN OLD.last_error LIKE '%Waiting for the ticket check%' AND NEW.last_error=OLD.last_error
        BEGIN UPDATE factory_candidate_jobs SET claimed_at_ms=9999999999998 WHERE claimed_at_ms=9999999999999; END;`);
      yield* submit("Secure checkout");
      yield* waitForCommit(server.home, "checkRetried", requestId);
      const turns = () =>
        db
          .prepare("SELECT request_id,node_id FROM factory_dispatch_outbox ORDER BY created_at_ms")
          .all();
      const first = turns();
      assert.lengthOf(first, 1);
      assert.strictEqual(first[0]?.node_id, "build");
      assert.strictEqual(
        db
          .prepare("SELECT count(*) AS n FROM factory_feature_children WHERE start_attempted=1")
          .get()?.n,
        1,
      );
      db.exec(
        "DROP TRIGGER hold_check; DROP TRIGGER saw_retry; UPDATE factory_candidate_jobs SET status='pending',claimed_at_ms=NULL WHERE claimed_at_ms=9999999999998",
      );
      yield* waitForCommit(server.home, "secondTurn", projectId);
      assert.deepStrictEqual(
        turns().map((t) => [t.request_id, t.node_id]),
        [
          [first[0]?.request_id, "build"],
          [first[0]?.request_id, "factory-second-review"],
        ],
      );
    } finally {
      db.close();
    }
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("reserves the last feature turn once even for independent tickets", ({ task }) =>
  Effect.gen(function* () {
    const { admin, server, submit, requestId } = yield* setup("feature-budget", task.meta);
    yield* admin["factory.org.setBudgetCap"]({
      projectId,
      scopeKind: "project",
      scopeId: TrimmedNonEmptyString.make(projectId),
      cap: { maxCostUsd: 100, maxTurns: PositiveInt.make(1) },
    });
    yield* submit("Secure checkout");
    const board = () =>
      admin["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
        Effect.map((r) => r.operations?.[0]?.feature),
      );
    const progress = yield* board().pipe(
      Effect.repeat({
        until: (f) =>
          !!f?.tickets.some((t) => t.state === "verified") &&
          f.tickets.some((t) => t.state === "budget"),
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The Board has no stream for budget or verification changes.
        schedule: Schedule.spaced("500 millis"),
        times: 100,
      }),
    );
    assert.isTrue(
      progress?.tickets.some((t) => t.state === "budget"),
      JSON.stringify(progress),
    );
    const on = yield* prepareStarterChange(admin, [], {
      baseVersion: 2,
      pin: { model: "claude-opus-5-5", effort: "high" },
    });
    const reviewChange = { ...on.publish, reviewStarterVersion: 1 };
    const blocked = yield* Effect.flip(admin["factory.authoring.publishDraft"](reviewChange));
    assert.include(blocked.message, "Checkout title");
    assert.include(blocked.message, "finishes or is stopped");
    if (blocked._tag !== "FactoryAuthoringError") return assert.fail(blocked.message);
    const confirmedFeatures = blocked.runningFeatures!.map((feature) => feature.key);
    const stillBlocked = yield* Effect.flip(
      admin["factory.authoring.publishDraft"]({ ...reviewChange, confirmedFeatures }),
    );
    assert.include(stillBlocked.message, "finishes or is stopped");
    assert.lengthOf(server.providerReceipts(), 1);
    yield* admin["factory.steering.setControl"]({
      mode: "drain",
      reason: "Wait for the current build",
    });
    yield* admin["factory.org.setBudgetCap"]({
      projectId,
      scopeKind: "project",
      scopeId: TrimmedNonEmptyString.make(projectId),
      cap: { maxCostUsd: 100, maxTurns: PositiveInt.make(5) },
    });
    const held = yield* board().pipe(
      Effect.repeat({
        until: (f) => f?.notice?.code === "paused",
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The Board receives the control state on the next scheduler tick.
        schedule: Schedule.spaced("500 millis"),
        times: 36,
      }),
    );
    assert.strictEqual(held?.notice?.code, "paused");
    assert.isUndefined(held?.canRebuild);
    const off = yield* server.restart({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" });
    const { client } = yield* connect(off, owner);
    yield* client["factory.steering.setControl"]({ mode: "open", reason: "Resume" });
    const disabled = yield* client["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    }).pipe(
      Effect.map((r) => r.operations?.[0]),
      Effect.repeat({
        until: (o) => o?.feature?.notice?.code === "builds_off",
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Switch changes are visible on the next scheduler tick.
        schedule: Schedule.spaced("500 millis"),
        times: 40,
      }),
    );
    assert.strictEqual(disabled?.feature?.notice?.code, "builds_off");
    assert.isUndefined(disabled?.feature?.canRebuild);
    const stopped = yield* postJson(
      off.origin + "/api/factory/collaboration",
      off.sessionFor(owner),
      {
        action: "settle",
        expectedStarted: true,
        projectId,
        requestId,
        workItemId: disabled?.workItemId,
        expectedActorId: owner,
        revision: 0,
      },
    );
    assert.strictEqual(stopped.status, 204);
    yield* waitForCommit(server.home, "featureRetired", requestId);
    yield* client["factory.roles.setProjectRole"]({ projectId, actorId: coOwner, role: "owner" });
    const { client: other } = yield* connect(off, coOwner);
    const choice = { baseVersion: 2, pin: { model: "claude-opus-5-5", effort: "high" } };
    const again = yield* prepareStarterChange(client, [], choice);
    assert.strictEqual(again.draft.draftId, on.draft.draftId);
    const same = yield* prepareStarterChange(other, [], choice, coOwner);
    assert.notStrictEqual(same.draft.draftId, on.draft.draftId);
    assert.notInclude(same.draft.draftId, coOwner);
    const enabled = yield* other["factory.authoring.publishDraft"]({
      ...same.publish,
      reviewStarterVersion: 1,
    });
    assert.strictEqual(enabled.published.definition.version, 3);
    assert.lengthOf(server.providerReceipts(), 1);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["feature-child", "feature-child-opinion"] as const)(
  "holds a failed ticket and its dependent until a builder requests a new revision (%s)",
  (scenario, { task }) =>
    Effect.gen(function* () {
      const { admin, server, submit, readProof } = yield* setup(scenario, task.meta);
      const { accepted } = yield* submit("Secure checkout");
      const workItemId = accepted.workItem.workItemId;
      const feature = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      }).pipe(
        Effect.map((r) => r.operations?.find((o) => o.workItemId === workItemId)?.feature),
        Effect.repeat({
          until: (f) =>
            offersTicketRebuild(f, "A") &&
            !!f?.tickets.some((t) => t.id === "A" && t.state === "failed") &&
            f.tickets.some((t) => t.id === "C" && t.state === "verified"),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The Board has no change stream for child checks.
          schedule: Schedule.spaced("500 millis"),
          times: 100,
        }),
      );
      assert.isDefined(feature);
      assert.isTrue(offersTicketRebuild(feature, "A"));
      const failed = feature.tickets.find((t) => t.id === "A");
      assert.strictEqual(failed?.state, "failed");
      assert.match(failed?.checks?.[0]?.expectation ?? "", /Continue.*reload/);
      assert.strictEqual(failed?.checks?.[0]?.result, "fail");
      if (scenario === "feature-child-opinion") {
        assert.isDefined(failed?.candidateId);
        const proof = yield* admin["factory.execution.getCandidateManifest"]({
          candidateId: failed.candidateId,
        });
        assert.deepInclude(proof.secondReviews?.[0], {
          status: "skipped",
          text: "No second review was started because the ticket check had not passed yet.",
        });
        assert.isTrue(failed.reviewSkipped);
        const db = new NodeSqlite.DatabaseSync(
          NodePath.join(server.home, "userdata", "statev2.sqlite"),
          { readOnly: true },
        );
        try {
          assert.isUndefined(
            db
              .prepare(
                "SELECT 1 FROM factory_dispatch_outbox WHERE request_id=? AND node_id='factory-second-review'",
              )
              .get(failed.requestId!),
          );
        } finally {
          db.close();
        }
      }
      assert.isNotEmpty(failed?.checks?.[0]?.artifactId);
      const passed = feature.tickets.find((t) => t.id === "C");
      assert.strictEqual(passed?.checks?.[0]?.result, "pass");
      assert.isNotEmpty(passed?.candidateId);
      assert.isNotEmpty(passed?.requestId);
      assert(passed?.requestId && passed.candidateId && failed?.candidateId);
      const opinions = NodePath.join(server.home, "opinions");
      const recorded =
        scenario === "feature-child-opinion" ? NodeFS.readFileSync(opinions, "utf8") : undefined;
      const open = {
        requestId: FactoryRequestId.make(passed.requestId),
        candidateId: TrimmedNonEmptyString.make(passed.candidateId),
      };
      assert.strictEqual(
        yield* admin["factory.preview.openBuild"]({
          ...open,
          candidateId: TrimmedNonEmptyString.make(failed.candidateId),
        }),
        "stale",
      );
      const saved = NodePath.join(server.home, "caches", "review-builds");
      NodeFS.rmSync(saved, { recursive: true, force: true });
      assert.strictEqual(yield* admin["factory.preview.openBuild"](open), "missing");
      if (recorded !== undefined)
        assert.strictEqual(NodeFS.readFileSync(opinions, "utf8"), recorded);
      for (const ticket of [failed, passed]) {
        const artifact = ticket?.checks?.[0]?.artifactId;
        assert.isDefined(artifact);
        const bytes = yield* readProof(
          `/api/factory/evidence/${encodeURIComponent(artifact)}/content`,
        );
        assert.isAbove(bytes.byteLength, 0);
      }
      assert.deepStrictEqual(feature.tickets.find((t) => t.id === "B")?.waitingFor, ["A"]);
      assert.lengthOf(server.providerReceipts(), 2);
      yield* admin["factory.intake.restartWorkItem"]({
        projectId,
        workItemId,
        feature: {
          id: feature.id,
          generation: feature.generation,
          ticketId: "A",
          note: "Keep the result after reload.",
        },
      });
      yield* waitForCommit(server.home, "intake", workItemId);
      const board = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      const replacement = board.operations
        ?.find((o) => o.workItemId === workItemId)
        ?.feature?.tickets.find((t) => t.id === "A");
      assert.strictEqual(replacement?.checks?.[0]?.result, "pass");
      assert.notStrictEqual(replacement?.candidateId, failed?.candidateId);
      if (recorded !== undefined) {
        assert.lengthOf(recorded.trim().split("\n"), 1);
        assert.lengthOf(NodeFS.readFileSync(opinions, "utf8").trim().split("\n"), 3);
      }
      assert.notStrictEqual(replacement?.checks?.[0]?.artifactId, failed?.checks?.[0]?.artifactId);
      assert.deepStrictEqual(
        server
          .providerReceipts()
          .map((r) => r.criterionId.split(":").at(-1))
          .toSorted(),
        ["A", "A", "B", "C"],
      );
      assert.isFalse(server.hasPr());
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["feature-unknown", "feature-conflict", "feature-prerequisites"] as const)(
  "preserves both edits to one line with no extra provider calls (%s)",
  (scenario, { task }) =>
    Effect.gen(function* () {
      const { server, submit, admin, requestId } = yield* setup(scenario, task.meta);
      const { accepted } = yield* submit("Secure checkout");
      const workItemId = accepted.workItem.workItemId;
      const receipts = () => server.providerReceipts().map((r) => r.criterionId.split(":").at(-1));
      const conflict = scenario !== "feature-unknown";
      const dependent = scenario === "feature-prerequisites";
      const board = (client: typeof admin) =>
        client["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
          Effect.map((r) => r.operations?.find((o) => o.workItemId === workItemId)?.feature),
        );
      if (conflict) {
        const feature = yield* board(admin).pipe(
          Effect.repeat({
            until: (f) => f?.notice?.code === "conflict",
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- No stream signals an integration conflict.
            schedule: Schedule.spaced("500 millis"),
            times: 100,
          }),
        );
        assert.isDefined(feature);
        assert.strictEqual(feature.notice?.code, "conflict");
        assert.isTrue(feature.canRebuild, JSON.stringify(feature));
        assert.strictEqual(feature.notice?.ticket, "C");
        assert.deepStrictEqual(feature.notice?.tickets, ["A"]);
        assert.deepStrictEqual(
          feature.tickets.find((t) => t.id === "A")?.rebuilds,
          dependent ? ["A", "B"] : ["A"],
        );
        assert.deepStrictEqual(receipts().toSorted(), ["A", "C"]);
        assert.isFalse(server.hasPr());
        yield* admin["factory.intake.restartWorkItem"]({
          projectId,
          workItemId,
          feature: { id: feature.id, generation: feature.generation, ticketId: "C" },
        });
      }
      const client = conflict ? (yield* connect(yield* server.restart(), owner)).client : admin;
      yield* waitForCommit(server.home, "intake", workItemId);
      const { correlation } = yield* client["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* client["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      const result = yield* client["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(result.verification?.status, "verified");
      assert.include(
        server.indexAt(manifest.headSha).toString(),
        "<h1>Secure checkout</h1><h1>Shipping address</h1>",
      );
      assert.deepStrictEqual(
        receipts().toSorted(),
        dependent ? ["A", "B", "C", "C"] : conflict ? ["A", "C", "C"] : ["A", "C"],
      );
      const progress = yield* board(client);
      assert.deepStrictEqual(
        progress?.tickets.find((t) => t.id === "A")?.rebuilds,
        dependent ? ["A", "C", "B"] : ["A", "C"],
      );
      assert.isFalse(server.hasPr());
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["rollback", "resubmit"] as const)(
  "reports a workflow change between feature tickets and recovers after %s",
  (recovery, { task }) =>
    Effect.gen(function* () {
      const { admin, server, submit, published, requestId, openChat } = yield* setup(
        "feature-budget",
        task.meta,
      );
      const cap = (turns: number) =>
        admin["factory.org.setBudgetCap"]({
          projectId,
          scopeKind: "project",
          scopeId: TrimmedNonEmptyString.make(projectId),
          cap: { maxCostUsd: 100, maxTurns: PositiveInt.make(turns) },
        });
      yield* cap(2);
      const { accepted } = yield* submit("Secure checkout");
      const workItemId = accepted.workItem.workItemId;
      const board = (state: string, generation = 0) =>
        admin["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
          Effect.map((r) => r.operations?.find((o) => o.workItemId === workItemId)?.feature),
          Effect.repeat({
            until: (f) =>
              !!f &&
              f.generation >= generation &&
              f.tickets.filter((t) => t.state === "verified").length === 2 &&
              f.tickets.some((t) => t.state === state),
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Board progress arrives on scheduler ticks.
            schedule: Schedule.spaced("500 millis"),
            times: 60,
          }),
          Effect.map((f) => {
            assert.isDefined(f);
            assert.isAtLeast(f.generation, generation);
            assert.lengthOf(
              f.tickets.filter((t) => t.state === "verified"),
              2,
            );
            assert.isTrue(
              f.tickets.some((t) => t.state === state),
              JSON.stringify(f),
            );
            return f;
          }),
        );
      const original = yield* board("budget");
      assert.lengthOf(server.providerReceipts(), 2);
      const next = yield* prepareRevision(admin, published.definition, 2, "Updated workflow");
      const warning = yield* Effect.flip(admin["factory.authoring.publishDraft"](next.publish));
      if (warning._tag !== "FactoryAuthoringError") return assert.fail(warning.message);
      assert.strictEqual(warning.reason, "running_features");
      assert.isDefined(warning.runningFeatures);
      assert.lengthOf(warning.runningFeatures, 1);
      assert.isNotEmpty(warning.runningFeatures[0]!.title);
      const stale = yield* Effect.flip(
        admin["factory.authoring.publishDraft"]({
          ...next.publish,
          confirmedFeatures: ["another feature"],
        }),
      );
      if (stale._tag !== "FactoryAuthoringError") return assert.fail(stale.message);
      assert.strictEqual(stale.reason, "running_features");
      yield* admin["factory.authoring.publishDraft"]({
        ...next.publish,
        confirmedFeatures: warning.runningFeatures.map((f) => f.key),
      });
      yield* cap(10);
      const failed = yield* board("failed");
      const ticketId = failed.tickets.find((t) => t.state === "failed")!.id;
      assert.strictEqual(failed.tickets.find((t) => t.id === ticketId)?.workflowChangedFrom, 1);
      const rebuild = (generation: number) =>
        admin["factory.intake.restartWorkItem"]({
          projectId,
          workItemId,
          feature: { id: original.id, generation, ticketId },
        });
      yield* rebuild(failed.generation);
      const again = yield* board("failed", failed.generation + 1);
      assert.lengthOf(server.providerReceipts(), 2);
      const completed = Effect.fn("PublicPath.recovered")(function* (
        id: typeof requestId,
        item: string,
      ) {
        yield* waitForCommit(server.home, "intake", item);
        const { correlation } = yield* admin["factory.execution.getCorrelation"]({ requestId: id });
        const { manifest } = yield* admin["factory.execution.getCandidateManifest"]({
          correlationId: correlation.correlationId,
        });
        assert.match(manifest.branchName, /^factory\/feature-/);
        const tree = server.indexAt(manifest.headSha).toString();
        for (const text of ["Secure checkout", "Order total", "Shipping address"])
          assert.include(tree, "<h1>" + text + "</h1>");
      });
      if (recovery === "resubmit") {
        const stopped = yield* postJson(
          server.origin + "/api/factory/collaboration",
          server.sessionFor(owner),
          {
            action: "settle",
            expectedStarted: true,
            projectId,
            requestId,
            workItemId,
            expectedActorId: owner,
            revision: 0,
          },
        );
        assert.strictEqual(stopped.status, 204);
        yield* waitForCommit(server.home, "featureRetired", requestId);
        const other = yield* openChat(ThreadId.make("resubmitted-feature"));
        const fresh = yield* submit("Secure checkout", undefined, other);
        yield* completed(other, fresh.accepted.workItem.workItemId);
        assert.lengthOf(server.providerReceipts(), 5);
        return;
      }
      yield* admin["factory.authoring.rollbackVersion"]({
        projectId,
        workflowId: published.definition.workflowId,
        expectedActiveVersion: 3,
        targetVersion: 1,
        reason: "Resume the approved feature",
      });
      yield* rebuild(again.generation);
      yield* completed(requestId, workItemId);
      assert.lengthOf(server.providerReceipts(), 3);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each([
  "passed",
  "failed",
  "no settings",
  "missing script",
  "pull request",
  "phone first",
  "phone later",
  "no sandbox",
] as const)("uses only frozen project commands for a scripts request: %s", (outcome, { task }) =>
  Effect.gen(function* () {
    const remote = outcome === "pull request";
    const { server, pm, admin, submit, requestId, bindAndroid } = yield* setup(
      outcome === "no sandbox" ? "isolation-at-start" : remote ? "default" : "local-delivery",
      task.meta,
    );
    const write = (name: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(server.repoPath, name), text);
    server.git("rm", "index.html", "build.mjs");
    write(
      "cli.mjs",
      outcome === "missing script" ? "// remove test script\n// output: " : "// output: ",
    );
    write(
      "package.json",
      JSON.stringify({
        scripts: {
          test:
            outcome === "failed" ? "echo expected-usage-output && exit 1" : "node --check cli.mjs",
          lint: "node --check cli.mjs",
        },
      }),
    );
    write("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }));
    server.git("add", ".");
    server.git("commit", "-qm", "Use a command line tool");
    if (remote) server.git("push", "origin", "main");
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(NodePath.dirname(process.execPath), "npm")),
      NodePath.join(server.home, "bin/npm"),
    );
    const db = new NodeSqlite.DatabaseSync(
      NodePath.join(server.home, "userdata", "statev2.sqlite"),
      { timeout: 5000 },
    );
    try {
      const bind = db.prepare(
        "INSERT OR REPLACE INTO factory_plugin_project_bindings(project_id,plugin_name,config_json,secret_bindings_json,updated_at_ms) VALUES(?,?,?,'{}',1)",
      );
      // The owner must acknowledge that there will be no app check.
      const product = db.prepare(
        "SELECT * FROM factory_plugin_project_bindings WHERE project_id=? AND plugin_name=?",
      );
      const before = product.get(projectId, FACTORY_PRODUCTS_PLUGIN);
      if (outcome === "phone first") yield* bindAndroid();
      const rejection = yield* Effect.flip(
        admin["factory.plugins.bindProject"]({
          projectId,
          pluginName: FACTORY_PRODUCTS_PLUGIN,
          config: { choice: "other" },
          expectedUpdatedAtMs: null,
        }),
      );
      assert.equal(rejection._tag, "FactoryPluginError");
      if (rejection._tag === "FactoryPluginError") assert.equal(rejection.reason, "invalid_config");
      assert.deepEqual(product.get(projectId, FACTORY_PRODUCTS_PLUGIN), before);
      if (outcome === "phone first") {
        assert.match(rejection.message, /Android verification/);
        return;
      }
      assert.match(rejection.message, /no app check/i);
      const choose = {
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        config: { choice: "other", acknowledgeNoAppCheck: true },
        expectedUpdatedAtMs: null,
      };
      yield* Effect.flip(pm["factory.plugins.bindProject"](choose));
      yield* admin["factory.plugins.bindProject"](choose);
      if (outcome !== "no settings")
        yield* admin["factory.plugins.bindProject"]({
          projectId,
          pluginName: "factory.project-checks",
          config: { test: true, lint: true },
          enabled: true,
          expectedUpdatedAtMs: null,
        });
      db.prepare(
        "DELETE FROM factory_plugin_project_bindings WHERE plugin_name='factory.verifier.web'",
      ).run();
      if (outcome === "no sandbox") {
        const computer = yield* checkComputerSetup(server);
        assert.propertyVal(computer, "isolationProblem", isolationProblem);
        assert.notProperty(computer, "browserReady");
        const refused = yield* Effect.flip(submit("Secure checkout"));
        assert.include(String(refused), isolationProblem);
        assert.isEmpty(server.providerReceipts());
        assert.isEmpty(db.prepare("SELECT 1 FROM factory_project_admissions").all());
        return;
      }
      if (outcome === "phone later") {
        yield* bindAndroid();
        const refused = yield* Effect.flip(submit("Secure checkout"));
        assert.match(String(refused), /Android verification/);
        assert.isEmpty(server.providerReceipts());
        assert.isEmpty(db.prepare("SELECT 1 FROM factory_project_admissions").all());
        return;
      }
      if (outcome === "no settings") {
        const error = yield* Effect.flip(submit("Secure checkout"));
        assert.match(String(error), /project check/i);
        assert.isEmpty(server.providerReceipts());
        return;
      }
      const { accepted, submission } = yield* submit("Secure checkout");
      if (outcome === "passed") yield* bindAndroid();
      bind.run(projectId, "factory.project.products", '{"choice":"web"}');
      bind.run(projectId, "factory.project-checks", "{}");
      if (outcome === "passed") {
        const replay = yield* pm["factory.intake.submitManualPush"](submission);
        assert.isTrue(replay.deduplicated);
        assert.equal(replay.workItem.workItemId, accepted.workItem.workItemId);
      }
      yield* waitForCommit(server.home, "intake", accepted.workItem.workItemId);
      const { correlation } = yield* pm["factory.execution.getCorrelation"]({ requestId });
      const { manifest } = yield* pm["factory.execution.getCandidateManifest"]({
        correlationId: correlation.correlationId,
      });
      yield* waitForCommit(server.home, "verification", manifest.candidateId);
      const review = yield* admin["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(
        review.verification?.status,
        outcome === "failed" || outcome === "missing script" ? "blocked" : "project_checks_passed",
        JSON.stringify(review),
      );
      assert.isEmpty(db.prepare("SELECT 1 FROM factory_evidence_verdicts").all());
      const { decisions } = yield* admin["factory.decisions.listForRequest"]({ requestId });
      const gate = decisions.find((d) => d.state === "open")!;
      const approval = {
        decisionId: gate.decisionId,
        commandId: CommandId.make("judge"),
        action: "approve" as const,
        seenBinding: {
          intentRevision: gate.intentRevision,
          headRevision: gate.headRevision,
          build: gate.build,
        },
        rationale: "Read the change",
        alternativesConsidered: ["Hold"],
      };
      yield* Effect.flip(admin["factory.decisions.decide"](approval));
      const delivery = {
        correlationId: correlation.correlationId,
        title: "CLI",
        summary: "CLI",
        decisionId: gate.decisionId,
        expectedHeadSha: manifest.headSha,
        expectedBuildId: manifest.buildId,
        expectedIntentRevision: gate.intentRevision,
        baseBranch: "main",
      };
      yield* Effect.flip(admin["factory.execution.addLocal"](delivery));
      if (outcome === "failed" || outcome === "missing script") {
        assert.deepEqual(
          review.projectJudgment?.commands.map((c) => c.status),
          [outcome === "failed" ? "failed" : "missing", "passed"],
        );
        if (outcome === "failed") {
          assert.include(review.projectJudgment?.commands[0]?.log ?? "", "expected-usage-output");
          db.prepare(
            "UPDATE factory_project_results SET commands=json_remove(commands, '$[0].log', '$[1].log') WHERE candidate_id=?",
          ).run(manifest.candidateId);
          const legacy = yield* admin["factory.execution.getCandidateManifest"]({
            candidateId: manifest.candidateId,
          });
          assert.equal(legacy.projectJudgment?.commands[0]?.status, "failed");
          assert.isUndefined(legacy.projectJudgment?.commands[0]?.log);
        }
        return;
      }
      const judgment = review.projectJudgment!;
      assert.equal(judgment.criteria[0]?.expectation, "Secure checkout");
      assert.deepEqual(
        judgment.commands.map((c) => c.command),
        ["npm test", "npm run lint"],
      );
      const confirmations = judgment.criteria.map((c) => c.id);
      assert.isNotEmpty(confirmations);
      const judge = (candidateId: string, criterionIds: string[]) =>
        admin["factory.decisions.decide"]({
          ...approval,
          projectJudgment: { candidateId, criterionIds },
        });
      yield* Effect.flip(judge("another", confirmations));
      yield* Effect.flip(judge(manifest.candidateId, []));
      yield* Effect.flip(judge(manifest.candidateId, [...confirmations, ...confirmations]));
      yield* Effect.flip(
        pm["factory.decisions.decide"]({
          ...approval,
          projectJudgment: { candidateId: manifest.candidateId, criterionIds: confirmations },
        }),
      );
      yield* Effect.flip(
        admin["factory.preview.publish"]({
          requestId,
          verifiedCandidateId: manifest.candidateId,
        }),
      );
      const replaceHead = db.prepare(
        "UPDATE factory_project_results SET head=? WHERE candidate_id=?",
      );
      replaceHead.run(server.baseSha, manifest.candidateId);
      const stale = yield* admin["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(stale.verification?.status, "stale");
      assert.isUndefined(stale.projectJudgment);
      yield* Effect.flip(judge(manifest.candidateId, confirmations));
      replaceHead.run(manifest.headSha, manifest.candidateId);
      // A person judged these criteria instead of a check, so the approval needs its reason.
      const unexplained = yield* Effect.flip(
        admin["factory.decisions.decide"]({
          ...approval,
          rationale: "",
          projectJudgment: { candidateId: manifest.candidateId, criterionIds: confirmations },
        }),
      );
      assert.propertyVal(unexplained, "reason", "rationale_required");
      const judged = yield* judge(manifest.candidateId, confirmations);
      assert.strictEqual(judged.decision.decidedBy, owner);
      assert.isTrue((yield* judge(manifest.candidateId, confirmations)).duplicate);
      yield* Effect.flip(judge(manifest.candidateId, []));
      const recorded = yield* admin["factory.execution.getCandidateManifest"]({
        candidateId: manifest.candidateId,
      });
      assert.strictEqual(recorded.projectJudgment?.confirmed?.actor, owner);
      assert.isAbove(recorded.projectJudgment?.confirmed?.atMs ?? 0, 0);
      yield* waitForCommit(server.home, "approval", gate.decisionId);
      assert.isEmpty(db.prepare("SELECT 1 FROM factory_run_outcomes").all());
      replaceHead.run(server.baseSha, manifest.candidateId);
      yield* Effect.flip(admin["factory.execution.addLocal"](delivery));
      replaceHead.run(manifest.headSha, manifest.candidateId);
      if (remote) {
        const { correlation: opened } = yield* admin["factory.execution.openPr"]({
          ...delivery,
          expectedPrHost: "fixture.invalid",
        });
        assert.strictEqual(opened.prHeadSha, manifest.headSha);
        const body = NodeFS.readFileSync(NodePath.join(server.home, "origin.git/pr.json"), "utf8");
        assert.include(body, "npm test, npm run lint");
        assert.include(body, "A person judged the criteria individually");
        assert.notInclude(body, "Verified Evidence");
        return;
      }
      const added = yield* admin["factory.execution.addLocal"](delivery);
      assert.strictEqual(added.correlation.mergeCommitSha, manifest.headSha);
    } finally {
      db.close();
    }
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["web", "phone"] as const)(
  "refuses a human criterion switched to %s before queueing",
  (choice, { task }) =>
    Effect.gen(function* () {
      const { server, admin, submit, requestId } = yield* setup("default", task.meta);
      const { binding } = yield* admin["factory.plugins.bindProject"]({
        projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        expectedUpdatedAtMs: null,
        config: { choice: "other", acknowledgeNoAppCheck: true },
      });
      const refused = yield* Effect.flip(
        submit("Secure checkout", undefined, requestId, "web", {
          choice,
          updatedAtMs: binding.updatedAtMs,
        }),
      );
      if (!isIntakeError(refused)) return yield* Effect.fail(refused);
      assert.equal(refused.reason, "invalid_input");
      assert.match(refused.message, /project type changed.*start a new request/i);
      assert.isEmpty(server.providerReceipts());
      const board = yield* admin["factory.intake.listWorkItems"]({
        projectId,
        includeOperations: true,
      });
      assert.isEmpty(board.workItems);
      assert.isEmpty(board.operations ?? []);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("keeps paid tickets after restoring the original workflow", ({ task }) =>
  Effect.gen(function* () {
    const { admin, pm, server, submit, published } = yield* setup("feature-budget", task.meta);
    const cap = (turns: number) =>
      admin["factory.org.setBudgetCap"]({
        projectId,
        scopeKind: "project",
        scopeId: TrimmedNonEmptyString.make(projectId),
        cap: { maxCostUsd: 100, maxTurns: PositiveInt.make(turns) },
      });
    yield* cap(2);
    const { accepted } = yield* submit("Secure checkout");
    const workItemId = accepted.workItem.workItemId;
    const board = admin["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    }).pipe(Effect.map((r) => r.operations?.find((o) => o.workItemId === workItemId)));
    const progress = (state: string) =>
      board.pipe(
        Effect.repeat({
          until: (op) =>
            op?.feature?.tickets.filter((t) => t.state === "verified").length === 2 &&
            op.feature.tickets.some((t) => t.state === state),
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- No stream reports feature ticket progress.
          schedule: Schedule.spaced("500 millis"),
          times: 100,
        }),
      );
    const first = yield* progress("budget");
    assert.isDefined(first?.feature);
    const charges = () => {
      const db = new NodeSqlite.DatabaseSync(
        NodePath.join(server.home, "userdata", "statev2.sqlite"),
        { readOnly: true },
      );
      try {
        return db
          .prepare(
            "SELECT dispatch_id,cost_usd FROM factory_dispatch_outbox WHERE settled_at_ms IS NOT NULL AND cost_usd>0 ORDER BY dispatch_id",
          )
          .all();
      } finally {
        db.close();
      }
    };
    const paid = charges();
    assert.lengthOf(paid, 2);
    const next = yield* prepareRevision(admin, published.definition, 2, "Updated workflow");
    const warning = yield* Effect.flip(admin["factory.authoring.publishDraft"](next.publish));
    if (warning._tag !== "FactoryAuthoringError") return assert.fail(warning.message);
    assert.strictEqual(warning.reason, "running_features");
    assert.isDefined(warning.runningFeatures);
    assert.deepStrictEqual(
      warning.runningFeatures.map((f) => f.title),
      [accepted.workItem.redactedSummary],
    );
    yield* admin["factory.authoring.publishDraft"]({
      ...next.publish,
      confirmedFeatures: warning.runningFeatures.map((f) => f.key),
    });
    yield* cap(10);
    const stopped = yield* progress("failed");
    assert.strictEqual(stopped?.stoppedStartAction, "resubmit");
    assert.strictEqual(stopped?.restoreWorkflow, "owner");
    const member = yield* pm["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    assert.strictEqual(member.operations?.[0]?.restoreWorkflow, "ask");
    const ticketId = stopped?.feature?.tickets.find((t) => t.state === "failed")?.id;
    assert.isDefined(ticketId);
    yield* admin["factory.authoring.rollbackVersion"]({
      projectId,
      workflowId: published.definition.workflowId,
      expectedActiveVersion: 3,
      targetVersion: 1,
      reason: "Restore the approved feature",
    });
    const restored = yield* board;
    assert.isUndefined(restored?.stoppedStartAction);
    assert.isTrue(restored?.feature?.canRebuild);
    yield* admin["factory.intake.restartWorkItem"]({
      projectId,
      workItemId,
      feature: { id: first.feature.id, generation: first.feature.generation, ticketId },
    });
    yield* waitForCommit(server.home, "intake", workItemId);
    assert.deepEqual(
      server
        .providerReceipts()
        .map((r) => r.criterionId.split(":").at(-1))
        .toSorted(),
      ["A", "B", "C"],
    );
    const final = charges();
    assert.lengthOf(final, 3);
    assert.deepEqual(
      final.filter((row) => paid.some((p) => p.dispatch_id === row.dispatch_id)),
      paid,
    );
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live.each(["before", "after"] as const)(
  "revives the same exhausted feature parent %s integration",
  (stage, { task }) =>
    Effect.gen(function* () {
      const before = stage === "before";
      const { server, submit, admin, pm, requestId, published } = yield* setup(
        before ? "feature-conflict" : "feature-budget",
        task.meta,
      );
      const db = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new NodeSqlite.DatabaseSync(NodePath.join(server.home, "userdata", "statev2.sqlite"), {
              timeout: 5000,
            }),
        ),
        (db) => Effect.sync(() => db.close()),
      );
      db.exec(`CREATE TRIGGER fail_parent AFTER UPDATE OF ${before ? "failure" : "ready_head"} ON factory_feature_runs
      WHEN ${before ? "NEW.failure IS NOT NULL" : "NEW.ready_head IS NOT NULL"}
      BEGIN UPDATE factory_intake_outbox SET status='failed',attempts=5,last_error='Receipt storage unavailable'
      WHERE idempotency_key=(SELECT idempotency_key FROM factory_workflow_starter_runs WHERE run_id=NEW.active_run_id); END`);
      const { accepted } = yield* submit("Secure checkout");
      const workItemId = accepted.workItem.workItemId;
      yield* waitForCommit(server.home, "intake", workItemId);
      db.exec("DROP TRIGGER fail_parent");
      const identity = () =>
        db
          .prepare(
            "SELECT o.idempotency_key,o.outbox_id,f.active_run_id FROM factory_intake_outbox o JOIN factory_workflow_starter_runs s ON s.idempotency_key=o.idempotency_key JOIN factory_feature_runs f ON f.active_run_id=s.run_id WHERE o.work_item_id=?",
          )
          .get(workItemId);
      const original = identity();
      assert.isDefined(original);
      const board = (client: typeof admin) =>
        client["factory.intake.listWorkItems"]({ projectId, includeOperations: true }).pipe(
          Effect.map((r) => r.operations?.find((o) => o.workItemId === workItemId)),
        );
      let currentOwner = admin;
      const restart = { projectId, workItemId };
      const stopped = yield* board(admin).pipe(
        Effect.repeat({
          until: (o) => o?.stoppedStartAction === "retry",
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The scheduler releases its advance hold after writing progress.
          schedule: Schedule.spaced("250 millis"),
          times: 20,
        }),
      );
      assert.deepInclude(stopped, {
        intake: "failed",
        restartable: "start",
        stoppedStartAction: "retry",
        execution: "failed",
      });
      assert.isDefined(stopped?.feature);
      assert.isUndefined(stopped.feature.canRebuild);
      assert.deepInclude(yield* board(pm), { restartable: null, stoppedStartAction: "retry" });
      assert.isTrue(yield* Effect.isFailure(pm["factory.intake.restartWorkItem"](restart)));
      const rebuild = {
        ...restart,
        feature: { id: stopped.feature.id, generation: stopped.feature.generation, ticketId: "C" },
      };
      if (before)
        assert.isTrue(yield* Effect.isFailure(admin["factory.intake.restartWorkItem"](rebuild)));
      if (!before) {
        const refused = Effect.gen(function* () {
          assert.isNull((yield* board(admin))?.restartable);
          const error = yield* Effect.flip(admin["factory.intake.restartWorkItem"](restart));
          assert.strictEqual(error._tag, "FactoryIntakeError");
          assert.deepEqual(identity(), original);
        });
        db.exec(
          "INSERT INTO factory_feature_advance_holds SELECT feature_id,'owner',9000000000000,0 FROM factory_feature_runs",
        );
        yield* refused;
        db.exec("DELETE FROM factory_feature_advance_holds WHERE holder='owner'");
        for (const state of ["building", "unknown", "queued"]) {
          db.prepare(
            "UPDATE factory_feature_runs SET progress_json=json_set(progress_json,'$[0].state',?)",
          ).run(state);
          yield* refused;
        }
        db.exec(
          "UPDATE factory_feature_runs SET progress_json=json_set(progress_json,'$[0].state','verified')",
        );
        for (const field of ["pmActorId", "specId", "criteriaHash", "intentRevision"]) {
          db.exec("CREATE TEMP TABLE saved AS SELECT payload_json FROM factory_intake_outbox");
          db.prepare(
            "UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,?,'stale')",
          ).run("$." + field);
          yield* refused;
          db.exec(
            "UPDATE factory_intake_outbox SET payload_json=(SELECT payload_json FROM saved); DROP TABLE saved",
          );
        }
        db.exec("UPDATE factory_dispatch_outbox SET debit_pending=1");
        yield* refused;
        db.exec(
          "UPDATE factory_dispatch_outbox SET debit_pending=0; CREATE TEMP TABLE settlements AS SELECT dispatch_id,settled_at_ms FROM factory_dispatch_outbox; UPDATE factory_dispatch_outbox SET settled_at_ms=NULL",
        );
        yield* refused;
        db.exec(
          "UPDATE factory_dispatch_outbox AS d SET settled_at_ms=(SELECT settled_at_ms FROM settlements s WHERE d.dispatch_id=s.dispatch_id)",
        );
        yield* publishVersion(admin, published.definition, 2);
        assert.deepInclude(yield* board(admin), {
          stoppedStartAction: "resubmit",
          restoreWorkflow: "owner",
        });
        assert.deepInclude(yield* board(pm), {
          stoppedStartAction: "resubmit",
          restoreWorkflow: "ask",
        });
        db.exec("UPDATE factory_dispatch_outbox SET debit_pending=1");
        assert.isUndefined((yield* board(admin))?.stoppedStartAction);
        db.exec("UPDATE factory_dispatch_outbox SET debit_pending=0");
        yield* refused;
        yield* admin["factory.authoring.rollbackVersion"]({
          projectId,
          workflowId: published.definition.workflowId,
          expectedActiveVersion: 3,
          targetVersion: 1,
          reason: "Restore the approved version",
        });
        assert.deepInclude(yield* board(admin), {
          restartable: "start",
          stoppedStartAction: "retry",
        });
        const checkBlocked = Effect.fn("test.checkBlocked")(function* (client: typeof admin) {
          const error = yield* Effect.flip(client["factory.intake.restartWorkItem"](restart));
          assert.strictEqual(error._tag, "FactoryIntakeError");
          const op = yield* board(client);
          assert.isNull(op?.restartable);
          assert.isUndefined(op?.stoppedStartAction);
          assert.deepEqual(
            db
              .prepare("SELECT attempts FROM factory_intake_outbox WHERE work_item_id=?")
              .get(workItemId)?.attempts,
            5,
          );
        });
        yield* admin["factory.steering.setControl"]({ mode: "freeze", reason: "Hold new builds" });
        yield* checkBlocked(admin);
        yield* admin["factory.steering.setControl"]({ mode: "open", reason: "Resume builds" });
        const off = yield* server.restart({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" });
        yield* checkBlocked((yield* connect(off, owner)).client);
        const on = yield* server.restart({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" });
        currentOwner = (yield* connect(on, owner)).client;
      }
      const attempts = yield* Effect.forEach(
        [1, 2],
        () => Effect.result(currentOwner["factory.intake.restartWorkItem"](restart)),
        { concurrency: "unbounded" },
      );
      assert.sameMembers(
        attempts.map((a) => a._tag),
        ["Success", "Failure"],
      );
      if (before) {
        const revived = yield* board(currentOwner).pipe(
          Effect.repeat({
            until: (o) => !!o?.feature?.canRebuild,
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- No stream reports rebuild availability.
            schedule: Schedule.spaced("250 millis"),
            times: 32,
          }),
        );
        assert.isTrue(revived?.feature?.canRebuild);
        yield* currentOwner["factory.intake.restartWorkItem"](rebuild);
      }
      yield* waitForCommit(server.home, "intake", workItemId);
      assert.strictEqual((yield* board(currentOwner))?.intake, "dispatched");
      assert.deepEqual(identity(), original);
      assert.deepEqual(
        server
          .providerReceipts()
          .map((r) => r.criterionId.split(":").at(-1))
          .toSorted(),
        before ? ["A", "C", "C"] : ["A", "B", "C"],
      );
      assert.strictEqual(
        (yield* currentOwner["factory.execution.getCorrelation"]({ requestId })).correlation
          .outerRunId,
        original.active_run_id,
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);

it.live("shows recovery while the previous builder lease keeps verification queued", ({ task }) =>
  Effect.gen(function* () {
    const { server, submit, requestId } = yield* setup("owner-selected", task.meta);
    const stall = NodePath.join(server.home, "stall-turn");
    NodeFS.writeFileSync(stall, "");
    yield* submit("Secure checkout");
    yield* Effect.sync(() => NodeFS.existsSync(stall + ".seen")).pipe(
      Effect.repeat({
        until: (seen) => seen,
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The fake provider signals only through a file.
        schedule: Schedule.spaced("250 millis"),
        times: 240,
      }),
    );
    assert.isTrue(NodeFS.existsSync(stall + ".seen"), "The builder turn never started");

    const { client } = yield* connect(yield* server.restart(), owner);
    const board = yield* client["factory.intake.listWorkItems"]({
      projectId,
      includeOperations: true,
    });
    const operation = board.operations?.find((op) => op.requestId === requestId);
    assert.strictEqual(operation?.resuming, true);
    assert.strictEqual(operation?.pendingApprovals, 0);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Net.layer])),
);
