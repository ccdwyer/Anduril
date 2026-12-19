// oxlint-disable effecttsgo/node-builtin-import -- Exercise the packaged CLI and Git in a disposable OS home.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTest from "node:test";
import { chromium } from "playwright-core";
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

NodeTest.test(
  "a first owner can request a checked change and review it before delivery",
  { timeout: 150_000 },
  async (t) => {
    const home = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "first-run-")),
    );
    const bin = NodePath.join(home, "bin");
    const cwd = NodePath.join(home, "Shop");
    const remote = NodePath.join(home, "origin.git");
    const receipts = NodePath.join(home, "receipts");
    const env = {
      HOME: home,
      SHELL: NodePath.join(bin, "sh"),
      LANG: "en_US.UTF-8",
      PATH: [bin, "/usr/bin", "/bin"].join(NodePath.delimiter),
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_NOSYSTEM: "1",
      PLAYWRIGHT_BROWSERS_PATH: chromium.executablePath().replace(/[/\\]chromium-\d+[/\\].*$/, ""),
    };
    t.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
    NodeFS.mkdirSync(bin);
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
      NodeChildProcess.execFileSync("git", args, { cwd, env, stdio: "ignore" });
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
    git("remote", "add", "origin", remote);
    git("push", "-u", "origin", "main");

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        locale: "en-US",
      });
      page.setDefaultTimeout(30_000);
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          NodePath.join(server, "dist/bin.mjs"),
          "serve",
          "--web-checks",
          "--host",
          "127.0.0.1",
          "--port",
          await freePort(),
        ],
        { cwd: home, env, stdio: ["ignore", "pipe", "ignore"] },
      );
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      t.signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
      try {
        const lines = NodeReadline.createInterface({ input: child.stdout });
        const pairing = await new Promise<string>((resolve, reject) => {
          lines.on("line", (line) => {
            const match = /^Pairing URL: (\S+)/.exec(line);
            if (match?.[1]) resolve(match[1]);
          });
          lines.once("close", () => reject(new Error("Server exited before pairing")));
        });
        await page.goto(pairing);
        const text = (value: string) => page.getByText(value, { exact: true }).first();
        await text("Ready").waitFor();
        await text("Choose folder").click();
        await text("Shop").click();
        await text("Use folder").click();
        await text("This computer is ready for this project.").waitFor();
        await text("Done").click();
        await text("Become the first owner of this project").click();
        await text("Use this folder and check builds").click();
        await text("Publish recommended workflow").click();
        await page
          .locator("select")
          .filter({ hasText: "gpt-5.4" })
          .selectOption({ label: "gpt-5.4" });
        await text("Use this model").click();
        await page.getByRole("switch", { checked: false }).click();
        await page.getByRole("switch", { checked: true }).waitFor();
        await text("New request").click();
        await page.getByPlaceholder(/Example: Add/).fill("Show Secure checkout on the home page");
        await text("Continue to questions").click();
        await page.getByPlaceholder("Write your answer…").fill("Secure checkout");
        await text("Accept and queue").click();
        await text("Review this build for delivery?").waitFor({ timeout: 60_000 });
        await text("Review build").click();
        await text("Verified").waitFor({ timeout: 60_000 });
        await text("Passed: 1").waitFor();
        await page.getByText(/Local builds only\. Configure origin for pull requests\./).waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        NodeAssert.equal(await text("No messages yet").count(), 0);
        await page
          .getByPlaceholder("Record why this action is chosen")
          .fill("Checked the new heading.");
        NodeAssert.ok(await page.getByRole("button", { name: "Approve revision 0" }).isEnabled());
        NodeAssert.equal(NodeFS.readFileSync(receipts, "utf8").trim().split("\n").length, 1);
        git("diff", "--exit-code", "HEAD");
      } finally {
        child.kill();
        const deadline = AbortSignal.timeout(5000);
        const terminate = () => child.kill("SIGKILL");
        deadline.addEventListener("abort", terminate);
        await closed;
        deadline.removeEventListener("abort", terminate);
      }
    } finally {
      await browser.close();
    }
  },
);
