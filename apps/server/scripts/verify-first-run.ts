// oxlint-disable effecttsgo/node-builtin-import -- Exercise the packaged CLI and Git in a disposable OS home.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTest from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  handleWorkerInstallFile,
  isWorkerInstallFile,
} from "../src/factory/distributed/WorkerInstall.ts";
import { chromium, type Page } from "playwright-core";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";

const server = NodePath.resolve(import.meta.dirname, "..");
async function freePort() {
  const probe = NodeNet.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  NodeAssert.ok(address && typeof address !== "string");
  NodeAssert.ok(![3773, 4773, 8443].includes(address.port));
  return String(address.port);
}

const recommendedModel = (page: Page) =>
  page.getByLabel("Model", { exact: true }).locator("option:checked").innerText();

type Shop = ReturnType<typeof shop>;
/** A disposable home with a fake Codex and a Git project named Shop with a web build. */
function shop(t: NodeTest.TestContext) {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "first-run-")),
  );
  const bin = NodePath.join(home, "bin");
  const cwd = NodePath.join(home, "Shop");
  const remote = NodePath.join(home, "origin.git");
  const receipts = NodePath.join(home, "receipts");
  const env = {
    HOME: home,
    TMPDIR: NodePath.join(home, "tmp"),
    SHELL: NodePath.join(bin, "sh"),
    LANG: "en_US.UTF-8",
    PATH: [bin, "/usr/bin", "/bin"].join(NodePath.delimiter),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    PLAYWRIGHT_BROWSERS_PATH: NodePath.join(home, "browsers"),
    PLAYWRIGHT_DOWNLOAD_HOST: "http://127.0.0.1:1",
  };
  t.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  NodeFS.mkdirSync(bin);
  NodeFS.mkdirSync(env.TMPDIR);
  NodeFS.mkdirSync(cwd);
  NodeFS.symlinkSync(process.execPath, NodePath.join(bin, "node"));
  // Keep a login shell from selecting a host provider ahead of the fixture.
  NodeFS.writeFileSync(
    env.SHELL,
    '#!/bin/sh\nif [ "$1" = "-ilc" ]; then exec /bin/sh -c "$2"; fi\nexec /bin/sh "$@"\n',
    { mode: 0o755 },
  );
  const peer = NodeFS.readFileSync(
    NodePath.join(server, "src/factory/execution/PublicPathCodex.fixture.mjs"),
    "utf8",
  );
  writeFakeCli({
    directory: bin,
    name: "codex",
    source: peer,
    env: { FIXTURE_RECEIPTS: receipts, FIXTURE_WORKTREES: NodePath.join(home, "worktrees") },
  });
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  git("init", "-b", "main");
  git("init", "--bare", "-b", "main", remote);
  NodeFS.writeFileSync(NodePath.join(cwd, "index.html"), "<!doctype html><h1>Shop</h1>");
  NodeFS.writeFileSync(
    NodePath.join(cwd, "check.test.cjs"),
    'require("node:assert")(require("node:fs").readFileSync("index.html","utf8").includes("<h1>"))',
  );
  NodeFS.writeFileSync(
    NodePath.join(cwd, "build.mjs"),
    'import fs from "node:fs";import "./check.test.cjs";fs.mkdirSync("dist",{recursive:true});fs.copyFileSync("index.html","dist/index.html")',
  );
  git("add", ".");
  git("-c", "user.name=Shop", "-c", "user.email=fixture", "commit", "-m", "Start shop");
  const base = git("rev-parse", "main");
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "main");
  return { home, bin, cwd, remote, receipts, env, git, base };
}

function serve(
  t: NodeTest.TestContext,
  { home, env }: Shop,
  port: string,
  nodeArgs: string[] = [],
) {
  return () => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        ...nodeArgs,
        NodePath.join(server, "dist/bin.mjs"),
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        port,
      ],
      { cwd: home, env, stdio: ["ignore", "pipe", "ignore"] },
    );
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    t.signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    const lines = NodeReadline.createInterface({ input: child.stdout });
    const pairing = new Promise<string>((resolve, reject) => {
      lines.on("line", (line) => {
        const match = /^Pairing URL: (\S+)/.exec(line);
        if (match?.[1]) resolve(match[1]);
      });
      lines.once("close", () => reject(new Error("Server exited before pairing")));
    });
    const stop = async () => {
      child.kill();
      const deadline = AbortSignal.timeout(5000);
      const terminate = () => child.kill("SIGKILL");
      deadline.addEventListener("abort", terminate);
      await closed;
      deadline.removeEventListener("abort", terminate);
    };
    /** Resolves when the server prints a new link, as it does after restarting by itself. */
    const again = () => {
      const printed = new Promise<void>((resolve, reject) => {
        const settle = (then: () => void) => {
          lines.off("line", onLine);
          lines.off("close", onClose);
          then();
        };
        const onLine = (line: string) => {
          if (line.startsWith("Pairing URL: ")) settle(resolve);
        };
        const onClose = () =>
          settle(() => reject(new Error("Server exited instead of restarting")));
        lines.on("line", onLine);
        lines.on("close", onClose);
        if (child.exitCode !== null || child.signalCode !== null) onClose();
      });
      // The walk may fail for its own reason before it waits for this.
      printed.catch(() => undefined);
      return printed;
    };
    return { pairing, stop, again };
  };
}

// The walks share no port, home, temp folder or browser. Each limit stays under the CI step's, so a
// stuck walk still reports its name and steps.
const READY =
  "Your change is built and passed its checks. Try it, then approve it or send it back.";

NodeTest.describe("first web build", { concurrency: true }, () => {
  NodeTest.test(
    "a first owner can request, review and add a checked change to the project",
    { timeout: 150_000 },
    async (t) => {
      const fixture = shop(t);
      const { home, cwd, remote, receipts, env, git, base } = fixture;
      // Redirect only the install command. The verifier still launches the real pinned browser.
      const preload = NodePath.join(home, "installer.mjs");
      NodeFS.writeFileSync(
        preload,
        `import { registerHooks } from "node:module";
      registerHooks({ resolve(name, context, next) {
        if (name === "playwright-core/package.json") return {shortCircuit:true,url:new URL("./package.json",import.meta.url).href};
        return next(name,context);
      }});`,
      );
      const cache = chromium.executablePath().replace(/[/\\]chromium-\d+[/\\].*$/, "");
      NodeFS.writeFileSync(
        NodePath.join(home, "cli.js"),
        `
      const fs = require("node:fs");
      if (process.argv.slice(2).join(" ") !== "install --only-shell chromium") process.exit(2);
      if (!fs.existsSync("attempted")) { fs.writeFileSync("attempted",""); process.exit(1); }
      fs.symlinkSync(${JSON.stringify(cache)}, "browsers","dir");`,
      );

      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: { width: 1280, height: 800 },
          locale: "en-US",
        });
        page.setDefaultTimeout(30_000);
        let visiblePage = page;
        let step = "Start the server";
        const enter = (name: string, current = page) => {
          step = name;
          visiblePage = current;
          t.diagnostic(name);
        };
        const port = await freePort();
        const start = serve(t, fixture, port, ["--import", preload]);
        let running = start();
        try {
          const pairing = await running.pairing;
          enter("Download the same worker files as a source server");
          const endpoint = `http://127.0.0.1:${port}/api/factory/worker/`;
          const directory = NodePath.resolve(server, "../../scripts/factory/distributed");
          const scripts = NodeFS.readdirSync(directory).filter(
            (name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"),
          );
          const download = NodePath.join(home, "worker-download");
          NodeFS.mkdirSync(download);
          for (const name of ["install.sh", ...scripts]) {
            NodeAssert.ok(isWorkerInstallFile(name));
            const source = HttpServerResponse.toWeb(
              await Effect.runPromise(
                handleWorkerInstallFile(name).pipe(Effect.provide(NodeServices.layer)),
              ),
            );
            const packaged = await page.request.get(endpoint + name, { maxRedirects: 0 });
            NodeAssert.equal(source.status, 200);
            NodeAssert.equal(packaged.status(), 200);
            for (const header of ["content-type", "cache-control", "x-content-type-options"]) {
              NodeAssert.equal(packaged.headers()[header], source.headers.get(header));
            }
            const bytes = new Uint8Array(await packaged.body());
            NodeFS.writeFileSync(NodePath.join(download, name), bytes);
            NodeAssert.deepEqual(bytes, await source.bytes());
            if (name === "install.sh") {
              const downloads = /for file in (.+); do/.exec(new TextDecoder().decode(bytes))?.[1];
              NodeAssert.deepEqual(downloads?.split(" ").sort(), scripts.sort());
            }
          }
          // Import from the download alone so a missing transitive module also fails the walk.
          NodeChildProcess.execFileSync(
            process.execPath,
            ["--input-type=module", "-e", 'import "./worker.mjs"'],
            { cwd: download, env, stdio: "ignore" },
          );
          NodeAssert.equal((await page.request.get(endpoint + "worker.test.mjs")).status(), 404);
          enter("Pair the first browser");
          await page.goto(pairing);
          const text = (value: string) => page.getByText(value, { exact: true }).first();
          await text("Ready").waitFor();
          const reused = await browser.newPage({ locale: "en-US" });
          enter("Refuse the used link", reused);
          await reused.goto(pairing);
          await reused.getByText(/ask the owner for a new link/).waitFor();
          await reused.close();
          enter("Turn on building while the server restarts by itself");
          await text("Turn on and choose a folder").click();
          await text("Waiting for the server to come back").waitFor();
          enter("Choose the Shop folder without refreshing the page");
          await text("Building and web checks are on").waitFor({ timeout: 90_000 });
          await text("Shop").click();
          await text("Use folder").click();
          await text("Continue to ownership").waitFor();
          NodeAssert.equal(await text("Install browser").count(), 0);
          await text("Continue to ownership").click();
          await page
            .getByText(/administrator of this server who can manage every project/)
            .waitFor();
          enter("Take ownership of the project");
          await text("Become the first owner of this project").click();
          await text("Use this repository").waitFor();
          enter("Keep the owner session after restarting the server");
          const setupBoard = page.url();
          const board = new URL(setupBoard);
          board.hash = "";
          NodeAssert.equal(board.pathname, "/workflows");
          NodeAssert.ok(board.searchParams.get("factoryProject"));
          await running.stop();
          running = start();
          const freshLink = await running.pairing;
          await page.goto(freshLink);
          // Pairing replaces the URL with "/" before reloading. Let that reload open the owner's
          // Board so it cannot interrupt the navigation below.
          await page.waitForURL((url) => url.href === board.href);
          await text("Use this repository").waitFor();
          enter("Return to the unfinished setup on the Board");
          await page.goto(setupBoard);
          await text("Use this repository").waitFor();
          NodeAssert.ok(!page.url().includes("token="));
          const other = await browser.newPage({ locale: "en-US" });
          enter("Use the untouched startup link in another browser", other);
          await other.goto(freshLink);
          await other.waitForURL((url) => url.pathname !== "/pair" && !url.hash.includes("token="));
          enter("Refuse server changes from another startup link after ownership", other);
          const changeChecks = (client: typeof page) =>
            client.request.post(`http://127.0.0.1:${port}/api/factory/computer-setup`, {
              data: { action: "web-checks", enabled: false },
            });
          NodeAssert.equal((await changeChecks(other)).status(), 403);
          enter("Show the owner referral to the other browser after pairing finishes", other);
          await other.waitForURL((url) => url.pathname.startsWith("/draft/"));
          await other.goto(board.href);
          await other.getByRole("button", { name: "Computer setup" }).click();
          await other.getByText(/Ask the project owner to install it/).waitFor();
          NodeAssert.equal(await other.getByText("Continue to ownership").count(), 0);
          await other.close();
          const replay = await browser.newPage({ locale: "en-US" });
          enter("Refuse a second use after restart", replay);
          await replay.goto(freshLink);
          await replay.getByText(/ask the owner for a new link/).waitFor();
          await replay.close();
          enter("Select the repository and install the browser");
          const guidance = text(
            "After approval, choose “Add to my project” to update this folder.",
          );
          NodeAssert.equal(await guidance.count(), 0);
          await text("Use this repository").click();
          await guidance.waitFor();
          enter("Return to Computer setup automatically");
          await text("Install browser").click();
          await page.getByText(/The browser could not start/).waitFor();
          await text("Try again").click();
          await text("This computer is ready for this project.").waitFor();
          await text("Done").click();
          enter("Enable checks and publish the workflow");
          await text("Turn on the browser check").click();
          await text("Publish recommended workflow").click();
          enter("Accept the recommended build model");
          await page.getByText(/^Builds are charged to (the )?Codex/).waitFor();
          NodeAssert.equal(await recommendedModel(page), "gpt-5.4 (Recommended)");
          await text("Use this model").click();
          await page.getByRole("switch", { checked: false }).waitFor();
          enter("Open a request before setup finishes");
          await text("New request").click();
          const draft = page.getByPlaceholder(/^Example:/);
          const shortcut = page.getByRole("link", { name: "Next: Build switch" });
          await shortcut.waitFor();
          await draft.fill("Show Secure checkout on the home page");
          enter("Finish setup without losing the draft");
          await shortcut.click();
          await page.getByRole("switch", { checked: false }).click();
          await shortcut.waitFor({ state: "hidden" });
          NodeAssert.equal(await draft.inputValue(), "Show Secure checkout on the home page");
          enter("Confirm required steps on the Board");
          await text("Factory board").click();
          await page
            .locator("summary")
            .filter({ hasText: "Ready to build" })
            .filter({ hasText: "11/11" })
            .waitFor();
          await page.goBack();
          await draft.waitFor();
          NodeAssert.equal(await draft.inputValue(), "Show Secure checkout on the home page");
          enter("Answer and queue the request");
          await text("Continue to questions").click();
          await page.getByPlaceholder("Write your answer…").fill("Secure checkout");
          await text("Accept and queue").click();
          enter("Review the verified change");
          await text(READY).waitFor({ timeout: 60_000 });
          await text("Review build").click();
          await text("Verified").waitFor({ timeout: 60_000 });
          const review = page.getByTestId("candidate-review");
          NodeAssert.equal(await text("Passed: 1").isVisible(), false);
          await text("Check details").click();
          await text("Passed: 1").waitFor();
          await text("Check details").click();
          const approve = review.getByRole("button", { name: "Approve this build", exact: true });
          await approve.waitFor();
          const details = review.getByText("Technical details", { exact: true }).last();
          await details.click();
          const approvedHead = await review
            .locator("p")
            .filter({ hasText: /^Head / })
            .locator("code")
            .innerText();
          NodeAssert.notEqual(approvedHead, base);
          await details.click();
          enter("Check phone approval controls and provider receipts");
          await page.setViewportSize({ width: 390, height: 844 });
          NodeAssert.equal(await text("No messages yet").count(), 0);
          NodeAssert.ok(await approve.isEnabled());
          const sendBack = review.getByRole("button", { name: "Send back", exact: true });
          await sendBack.click();
          NodeAssert.ok(
            await review.getByRole("button", { name: "Stop here", exact: true }).isDisabled(),
          );
          await sendBack.click();
          NodeAssert.equal(NodeFS.readFileSync(receipts, "utf8").trim().split("\n").length, 1);
          git("diff", "--exit-code", "HEAD");
          enter("Approve and add the checked build from the phone");
          await approve.click();
          const add = review.getByRole("button", { name: "Add to my project" });
          await add.waitFor();
          NodeAssert.equal(git("rev-parse", "main"), base);
          git("diff", "--exit-code", "HEAD");
          await add.click();
          await review.getByText("Added to your project", { exact: true }).waitFor();
          enter("Check the approved commit and files in Shop");
          NodeAssert.equal(git("rev-parse", "main"), approvedHead);
          NodeAssert.equal(git("--git-dir", remote, "rev-parse", "main"), base);
          NodeAssert.match(
            NodeFS.readFileSync(NodePath.join(cwd, "index.html"), "utf8"),
            /Secure checkout/,
          );
          git("diff", "--exit-code", "HEAD");
          NodeAssert.equal(NodeFS.readFileSync(receipts, "utf8").trim().split("\n").length, 1);
          enter("Undo the local change from the phone without rewriting history");
          await review.getByRole("button", { name: "Undo this change" }).click();
          await page
            .getByTestId("build-decision")
            .getByText("index.html", { exact: true })
            .waitFor();
          await review.getByRole("button", { name: "Confirm undo" }).click();
          await review.getByText("Undone in your project", { exact: true }).waitFor();
          NodeAssert.equal(git("rev-parse", "main^"), approvedHead);
          NodeAssert.equal(git("rev-parse", "main^{tree}"), git("rev-parse", base + "^{tree}"));
          git("diff", "--exit-code", "HEAD");
          enter("Turn off web checks and keep the owner and project settings");
          const restarted = running.again();
          const disabled = await changeChecks(page);
          NodeAssert.equal(disabled.status(), 200);
          NodeAssert.deepEqual((await disabled.json()).webChecks, {
            enabled: true,
            saved: false,
            building: true,
            managed: false,
            restarting: true,
            restarts: true,
            restartPending: true,
            canTurnOff: true,
          });
          await restarted;
          await page.goto(board.href);
          const setup = page.locator("summary").filter({ hasText: "Project setup" });
          await setup.waitFor();
          if (!(await page.locator("#factory-web-verifier").isVisible())) await setup.click();
          await page
            .getByText(/Web checks are off. Builds that need them are on hold/)
            .first()
            .waitFor();
          await page.locator("#factory-web-verifier").getByText("Computer setup").click();
          await text("Turn on web checks").waitFor();
        } catch (error) {
          // Pairing URLs appear in Playwright call logs. Only report known, visible UI copy.
          const shown = await visiblePage
            .locator("body")
            .innerText({ timeout: 1000 })
            .catch(() => "");
          const labels = [
            "Pair with this environment",
            "ask the owner for a new link",
            "Ready",
            "Choose folder",
            "Use folder",
            "Become the first owner of this project",
            "Computer setup",
            "Install browser",
            "Try again",
            "Done",
            "Use this repository",
            "Checking the browser…",
            "Ask a project owner for an invitation",
            "New thread",
            "Turn on and choose a folder",
            "Waiting for the server to come back",
            "Turn on the browser check",
            "Publish recommended workflow",
            "Model to price",
            "Use this model",
            "Build switch",
            "Ready to build",
            "New request",
            "Continue to questions",
            "Accept and queue",
            READY,
            "Review build",
            "Verified",
            "Passed: 1",
            "Approve this build",
            "Add to my project",
            "Added to your project",
            "Not all checks passed",
            "Setup required",
            "Sign in",
            "Check again",
          ].filter((label) => shown.includes(label));
          const reason =
            error instanceof Error && error.message.includes("strict mode violation")
              ? "multiple controls matched"
              : error instanceof Error && error.name === "TimeoutError"
                ? "timed out"
                : "unexpected result";
          NodeAssert.fail(
            `${step} failed (${reason}). Visible page labels: ${labels.join(", ") || "none recognized"}.`,
          );
        } finally {
          await running.stop();
        }
      } finally {
        await browser.close();
      }
    },
  );

  NodeTest.test(
    "a server that cannot start with building on goes back and can be asked again",
    { skip: HostProcess.Platform.defaultValue() === "win32", timeout: 200_000 },
    async (t) => {
      const fixture = shop(t);
      const { home, env } = fixture;
      const preload = NodePath.join(home, "fail-once.mjs");
      // The first restart finds its address in use. The port search uses a plain net server.
      NodeFS.writeFileSync(
        preload,
        `import fs from "node:fs";
      import http from "node:http";
      const failed = process.env.HOME + "/failed";
      if (process.env.ANDURIL_RESTART && !fs.existsSync(failed)) {
        fs.writeFileSync(failed, "");
        http.Server.prototype.listen = function () {
          setImmediate(() => this.emit("error", Object.assign(new Error("in use"), { code: "EADDRINUSE" })));
          return this;
        };
      }`,
      );
      const running = serve(t, fixture, await freePort(), ["--import", preload])();
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ locale: "en-US" });
        page.setDefaultTimeout(90_000);
        await page.goto(await running.pairing);
        const turnOn = page.getByText("Turn on and choose a folder", { exact: true });
        await turnOn.click();
        await page.getByText(/^Building could not be turned on\./).waitFor();
        NodeAssert.equal(NodeFS.readdirSync(env.HOME).includes("failed"), true);
        await turnOn.click();
        await page.getByText("Shop", { exact: true }).first().waitFor();
      } catch (error) {
        // Playwright call logs can hold the pairing URL.
        NodeAssert.fail(
          error instanceof Error && error.name === "TimeoutError"
            ? "timed out"
            : "unexpected result",
        );
      } finally {
        await running.stop();
        await browser.close();
      }
    },
  );

  NodeTest.test(
    "a first owner chooses a second computer and its first build runs there",
    { skip: HostProcess.Platform.defaultValue() === "win32", timeout: 200_000 },
    async (t) => {
      const fixture = shop(t);
      const { home, receipts, env } = fixture;
      // An installed browser lets the repository step turn on the browser check too.
      const cache = chromium.executablePath().replace(/[/\\]chromium-\d+[/\\].*$/, "");
      NodeFS.symlinkSync(cache, env.PLAYWRIGHT_BROWSERS_PATH, "dir");
      const builder = NodePath.join(home, "builder");
      const builderBin = NodePath.join(builder, "bin");
      const builderReceipts = NodePath.join(builder, "receipts");
      NodeFS.mkdirSync(builderBin, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(builder, "tmp"));
      NodeFS.symlinkSync(process.execPath, NodePath.join(builderBin, "node"));
      // The other computer's Codex signs in on first use, then makes the requested edit.
      const events = [
        { type: "thread.started", thread_id: "fixture" },
        { type: "turn.started" },
        {
          type: "item.completed",
          item: { id: "item_0", type: "agent_message", text: "Committed the checkout banner." },
        },
        {
          type: "turn.completed",
          usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 12 },
        },
      ];
      NodeFS.writeFileSync(
        NodePath.join(builderBin, "codex"),
        `#!/usr/bin/env node
      const fs = require("node:fs");
      const args = process.argv.slice(2).join(" ");
      const signedIn = require("node:path").join(process.env.CODEX_HOME ?? ".", "signed-in");
      if (args === "--version") { console.log("codex-cli 0.200.0"); process.exit(0); }
      if (args === "login status") process.exit(fs.existsSync(signedIn) ? 0 : 1);
      if (args === "login --device-auth") { fs.writeFileSync(signedIn, ""); process.exit(0); }
      try { fs.readFileSync(0); } catch {}
      fs.appendFileSync(${JSON.stringify(builderReceipts)}, args + "\\n");
      const page = fs.readFileSync("index.html", "utf8");
      fs.writeFileSync("index.html", page.replace(/<h1>[^<]*<\\/h1>/, "<h1>Secure checkout</h1>"));
      for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));`,
        { mode: 0o755 },
      );
      const port = await freePort();
      const running = serve(t, fixture, port)();
      let worker: NodeChildProcess.ChildProcess | undefined;
      t.after(() => worker?.kill("SIGKILL"));
      const browser = await chromium.launch();
      let step = "Start the server";
      const enter = (name: string) => {
        step = name;
        t.diagnostic(name);
      };
      try {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
          locale: "en-US",
        });
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: `http://127.0.0.1:${port}`,
        });
        const page = await context.newPage();
        page.setDefaultTimeout(30_000);
        const text = (value: string) => page.getByText(value, { exact: true }).first();
        enter("Pair and turn on building");
        await page.goto(await running.pairing);
        await text("Turn on and choose a folder").click();
        enter("Choose the folder and become the first owner");
        await text("Shop").click({ timeout: 90_000 });
        await text("Use folder").click();
        await text("Continue to ownership").click();
        await text("Become the first owner of this project").click();
        enter("Confirm the repository, browser check and recommended workflow in one action");
        await text(
          "Also turns on the recommended build steps. You can change them later.",
        ).waitFor();
        await text("Use this folder and check builds").click();
        enter("Accept the recommended model without reopening Computer setup");
        await page.getByText(/^Builds are charged to (the )?Codex/).waitFor();
        NodeAssert.equal(await recommendedModel(page), "gpt-5.4 (Recommended)");
        NodeAssert.equal(await text("Publish recommended workflow").count(), 0);
        await text("Use this model").click();
        await page.getByRole("switch", { checked: false }).click();
        NodeAssert.equal(await page.getByRole("dialog").count(), 0);
        enter("Add a builder and copy its command");
        await page.getByRole("link", { name: "Connections", exact: true }).click();
        await page.getByTestId("enroll-on-server-checkbox").click();
        await text("Add builder and copy command").click();
        const clipboard = () =>
          (
            globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }
          ).navigator.clipboard.readText();
        await page.waitForFunction(clipboard);
        const command = await page.evaluate(clipboard);
        enter("Run the command on the other computer");
        worker = NodeChildProcess.spawn("/bin/sh", ["-c", command + " --foreground"], {
          cwd: builder,
          env: {
            HOME: builder,
            PATH: [builderBin, "/usr/bin", "/bin"].join(NodePath.delimiter),
            LANG: "en_US.UTF-8",
            TMPDIR: NodePath.join(builder, "tmp"),
          },
          stdio: "ignore",
        });
        enter("See on the Board that builds still run here while the other computer is ready");
        const board = page.url().replace("section=connections", "section=board");
        await page.goto(board);
        const idle = page.getByText(
          /^Builds run on this server\. \S+ is ready to build this project\./,
        );
        await idle.waitFor({ timeout: 90_000 });
        await page.getByRole("link", { name: "Choose where builds run" }).click();
        enter("Choose the other computer after reading what leaves this server and who pays");
        await page
          .getByText(
            /^Each build sends the files of Shop from this server to (\S+) and uses gpt-5\.4 with the Codex sign-in on \1, which pays for it\.$/,
          )
          .waitFor();
        const choose = page.getByRole("button", { name: /^Build on \S+$/ });
        await choose.click();
        await choose.waitFor({ state: "hidden" });
        await page.goto(board);
        await text("New request").waitFor();
        NodeAssert.equal(await idle.count(), 0);
        enter("Ask for quoted text and find it already answered");
        await text("New request").click();
        await page.getByPlaceholder(/^Example:/).fill('Show "Secure checkout" on the home page');
        await text("Continue to questions").click();
        const answer = page.getByPlaceholder("Write your answer…");
        await answer.waitFor();
        NodeAssert.equal(await answer.inputValue(), "Secure checkout");
        await text("Accept and queue").click();
        enter("Build on the chosen computer");
        await text(READY).waitFor({ timeout: 120_000 });
        NodeAssert.equal(NodeFS.readFileSync(builderReceipts, "utf8").trim().split("\n").length, 1);
        NodeAssert.equal(NodeFS.existsSync(receipts), false);
      } catch (error) {
        // Playwright call logs can hold the pairing URL, so report only assertions and timeouts.
        const reason =
          error instanceof NodeAssert.AssertionError
            ? error.message
            : error instanceof Error && error.name === "TimeoutError"
              ? "timed out"
              : "unexpected result";
        NodeAssert.fail(`${step} failed (${reason}).`);
      } finally {
        worker?.kill();
        await running.stop();
        await browser.close();
      }
    },
  );
});
