import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  checkRouteSettings,
  configuration,
  once,
  requireGit,
  requireNode,
  runCheck,
} from "./worker.mjs";

const hash = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const failed = { ok: false, exitCode: null, outputSha256: hash("") };
const signal = () => new AbortController().signal;
async function fixture(t, script) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-worker-test-"));
  t.onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const repository = NodePath.join(root, "repo");
  const executable = NodePath.join(root, "check");
  const marker = NodePath.join(root, "ran");
  const manifest = NodePath.join(root, "actions.json");
  await NodeFSP.mkdir(repository);
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: repository,
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  git("init", "-q", "--template=");
  const commit = (file) => {
    git("add", file);
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  await NodeFSP.writeFile(NodePath.join(repository, "file"), "pinned");
  const revision = commit("file");
  await NodeFSP.writeFile(NodePath.join(repository, "file"), "new");
  commit("file");
  const bytes = `#!/bin/sh
set -eu
pwd > "${marker}"
printf x >> "${marker}.runs"
${script}
`;
  await NodeFSP.writeFile(executable, bytes, { mode: 0o700 });
  const action = { projectId: "p", actionId: "check", version: 1, contentSha256: hash(bytes) };
  await NodeFSP.writeFile(
    manifest,
    JSON.stringify({ actions: [{ ...action, executable, repository }] }),
  );
  const env = {
    FACTORY_WORKER_ID: "worker",
    FACTORY_WORKER_TOKEN: "disposable",
    FACTORY_WORKER_MANIFEST: manifest,
    FACTORY_COORDINATOR_URL: "http://127.0.0.1",
  };
  const job = {
    ...action,
    revision,
    timeoutMs: 10000,
    jobId: "job",
    args: ["unexpected"],
    env: { CANARY: "injected" },
  };
  return {
    job,
    env,
    marker,
    action,
    executable,
    repository,
    commit,
    config: await configuration(env),
  };
}

async function coordinator(t, fixture, renew, finish) {
  vi.useFakeTimers({ toFake: ["Date"], now: 100000 });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const calls = [];
  const server = NodeHttp.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const operation = req.url.split("/").at(-1);
    const cwd = (await NodeFSP.readFile(fixture.marker, "utf8").catch(() => "")).trim();
    const present =
      cwd &&
      (await NodeFSP.stat(cwd).then(
        () => true,
        () => false,
      ));
    calls.push({ operation, body: JSON.parse(data), auth: req.headers.authorization, present });
    // An outage starts with the snapshot transfer and ends after the given number of renewals fail.
    if (operation === "snapshot" && fixture.renewOutage) fixture.outage ??= true;
    if (fixture.outage && ["renew", "snapshot"].includes(operation)) {
      if (operation === "renew" && --fixture.renewOutage === 0) fixture.outage = false;
      return res.destroy();
    }
    if (operation === "pull" && fixture.draining) return res.writeHead(204).end();
    if (operation === "pull")
      res.end(
        JSON.stringify({
          job: fixture.job,
          review: fixture.review,
          leaseToken: "lease",
          leaseUntilMs: 100000 + 30000,
        }),
      );
    else if (operation === "renew") renew(res, present);
    else if (operation === "snapshot" && fixture.interruptSnapshot) {
      fixture.interruptSnapshot = false;
      res.writeHead(502).end();
    } else if (operation === "snapshot" && fixture.snapshotFaults?.length) {
      const fault = fixture.snapshotFaults[0];
      if (fault !== "always") fixture.snapshotFaults.shift();
      if (fault === "reset") {
        res.write(JSON.stringify({ pack: fixture.pack }).slice(0, 64));
        res.destroy();
      } else if (fault === "missing")
        res.writeHead(404).end(JSON.stringify({ error: "snapshot_missing" }));
      else res.writeHead(fault === "always" ? 503 : 502).end();
    } else if (operation === "snapshot") res.end(JSON.stringify({ pack: fixture.pack }));
    else if (operation === "abandon") res.end(JSON.stringify({ accepted: true }));
    else if (finish) finish(res);
    else res.end(JSON.stringify({ accepted: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const config = await configuration({
    ...fixture.env,
    FACTORY_COORDINATOR_URL: "http://127.0.0.1:" + server.address().port,
  });
  return { calls, config };
}

it("runs the pasted setup command once and restarts from a private local profile", async (t) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-setup-"));
  t.onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const home = NodePath.join(root, "home");
  const repository = NodePath.join(root, "repo");
  await NodeFSP.mkdir(home);
  await NodeFSP.mkdir(repository);
  const manifest = NodePath.join(root, "actions.json");
  const projectId = "alpha";
  const workerId = "worker:mac";
  const code = "fws1_" + "x".repeat(43);
  const token = "fwt1.fixture.credential";
  const action = { projectId, actionId: "check", version: 1, contentSha256: hash("fixture") };
  const executable = NodePath.join(root, "approved");
  await NodeFSP.writeFile(executable, "different", { mode: 0o700 });
  await NodeFSP.writeFile(
    manifest,
    JSON.stringify({
      actions: [{ ...action, repository, executable }],
    }),
  );
  const calls = [];
  let revoked = false;
  const api = NodeHttp.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.url, req.headers.authorization, JSON.parse(body)]);
    if (req.url.endsWith("/setup")) res.end(JSON.stringify({ token, hostName: "build-mac-02" }));
    else if (req.url.endsWith("/wipe-confirm"))
      res.end(JSON.stringify({ wipe: { workerId: "another", verifiedClean: true } }));
    else if (revoked) {
      // Another process on the same profile has already removed the credential.
      await NodeFSP.unlink(file);
      res.writeHead(401, { "x-factory-worker-wipe": "requested" }).end();
    } else res.writeHead(204).end();
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(
    () =>
      new Promise((resolve) => {
        api.close(resolve);
        api.closeAllConnections();
      }),
  );
  const origin = "http://127.0.0.1:" + api.address().port;
  const setup = Buffer.from(JSON.stringify({ origin, projectId, workerId, code })).toString(
    "base64url",
  );
  const run = (...args) =>
    new Promise((resolve) => {
      NodeChildProcess.execFile(
        process.execPath,
        ["scripts/factory/distributed/worker.mjs", ...args, "--once"],
        {
          cwd: NodePath.resolve(import.meta.dirname, "../../.."),
          env: {
            HOME: home,
            USERPROFILE: home,
            TMPDIR: root,
            TMP: root,
            TEMP: root,
            FACTORY_WORKER_MANIFEST: manifest,
          },
        },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
      );
    });
  const original = await NodeFSP.readFile(manifest, "utf8");
  await NodeFSP.writeFile(manifest, '{"actions":[private-fixture');
  const malformed = await run("--setup", setup);
  expect(malformed.status).toBe(1);
  expect(malformed.output).toContain("valid JSON");
  expect(malformed.output).toContain("same command before it expires");
  expect(malformed.output).not.toContain("private-fixture");
  expect(malformed.output).not.toContain(code);
  expect(calls).toEqual([]);
  await NodeFSP.writeFile(manifest, original);
  const mismatched = await run("--setup", setup);
  expect(mismatched.status).toBe(1);
  expect(mismatched.output).toContain("SHA-256");
  expect(calls).toEqual([]);
  await NodeFSP.writeFile(executable, "fixture");
  const started = await run("--setup", setup);
  expect(started.status).toBe(0);
  expect(started.output).not.toContain(token);
  expect(started.output).not.toContain(code);
  expect(started.output).toContain("Check-in confirmed for " + workerId);
  expect(started.output).toContain("build-mac-02");
  expect(started.output).not.toContain("Keep this terminal open");
  const prefix = "/api/factory/workers/worker%3Amac/jobs/";
  expect(calls).toEqual([
    [prefix + "setup", "Bearer " + code, { projectId }],
    [prefix + "manifest", "Bearer " + token, { projectId }],
    [prefix + "pull", "Bearer " + token, { actions: [action] }],
  ]);
  const profile = started.output.match(/--start ([a-f0-9]+)/)?.[1];
  expect(profile).toBeTruthy();
  const directory = NodePath.join(home, ".anduril-workers");
  const file = NodePath.join(directory, profile + ".json");
  if (NodePath.sep === "/") {
    expect((await NodeFSP.stat(directory)).mode & 0o077).toBe(0);
    expect((await NodeFSP.stat(file)).mode & 0o077).toBe(0);
  }
  expect(await NodeFSP.readFile(file, "utf8")).not.toContain(code);
  expect((await run("--setup", setup)).status).toBe(1);
  if (NodePath.sep === "/") {
    const restart = started.output.match(/Restart with (node .+ --start [a-f0-9]+)/)?.[1];
    expect(restart).toBeTruthy();
    const restarted = await new Promise((resolve) => {
      NodeChildProcess.execFile(
        "/bin/sh",
        ["-c", restart + " --once"],
        {
          cwd: home,
          env: {
            HOME: home,
            TMPDIR: root,
            PATH: NodePath.dirname(process.execPath) + ":/usr/bin:/bin",
          },
        },
        (error, stdout) => resolve({ status: error?.code ?? 0, stdout }),
      );
    });
    expect(restarted.status).toBe(0);
    expect(restarted.stdout).toContain("build-mac-02");
    expect(restarted.stdout).not.toContain(token);
  } else {
    expect((await run("--start", profile)).status).toBe(0);
  }
  expect(calls).toHaveLength(5);
  expect(calls.slice(3)).toEqual(calls.slice(1, 3));
  const approved = await NodeFSP.readFile(manifest, "utf8");
  await NodeFSP.writeFile(manifest, approved.replace('"projectId":"alpha"', '"projectId":"beta"'));
  const wrongProject = await run("--start", profile);
  expect(wrongProject.status).toBe(1);
  expect(wrongProject.output).toContain("only actions for the selected project");
  expect(calls).toHaveLength(5);
  await NodeFSP.writeFile(manifest, approved);
  const interactive = Buffer.from(
    JSON.stringify({ origin, projectId, workerId: "worker:desktop", code, agent: true }),
  ).toString("base64url");
  const stored = await run("--setup", interactive);
  expect(stored.status).toBe(0);
  expect(stored.output).toContain("Start your interactive agent");
  expect(stored.output).not.toContain(token);
  const listed = await run("--list");
  expect(listed.status).toBe(0);
  expect(listed.output).toContain("build-mac-02");
  expect(listed.output).toContain(workerId);
  expect(listed.output).toContain(
    started.output.match(/Restart with (node .+ --start [a-f0-9]+)/)?.[1],
  );
  expect(listed.output).not.toContain("worker:desktop");
  expect(listed.output).not.toContain(token);
  expect(listed.output).not.toContain(code);
  expect(listed.output).not.toContain(manifest);
  expect(calls).toHaveLength(6);
  expect(calls[5][0]).toBe("/api/factory/workers/worker%3Adesktop/jobs/setup");
  const { scratchDirectory } = JSON.parse(await NodeFSP.readFile(file, "utf8"));
  expect(scratchDirectory).toBeDefined();
  await NodeFSP.mkdir(scratchDirectory, { mode: 0o700, recursive: true });
  const abandoned = await NodeFSP.mkdtemp(NodePath.join(scratchDirectory, "factory-check-"));
  const checkout = NodePath.join(abandoned, "checkout");
  await NodeFSP.mkdir(checkout);
  await NodeFSP.writeFile(NodePath.join(checkout, "unfinished"), "interrupted");
  await NodeFSP.chmod(checkout, 0o500);
  t.onTestFinished(() => NodeFSP.chmod(checkout, 0o700).catch(() => {}));
  const unrelated = await NodeFSP.mkdtemp(NodePath.join(root, "factory-check-"));
  revoked = true;
  const removed = await run("--start", profile);
  expect(calls.at(-1)[2]).toEqual({ verifiedClean: true });
  await expect(NodeFSP.stat(scratchDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await NodeFSP.stat(unrelated)).isDirectory()).toBe(true);
  expect(removed.status).toBe(1);
  expect(removed.output).toContain("Worker removed");
  expect(removed.output).toContain("Cleanup could not be confirmed");
  expect(removed.output).not.toContain(token);
  await expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await NodeFSP.readdir(directory)).toHaveLength(1);
  const afterRemoval = await run("--list");
  expect(afterRemoval.output).toContain("No saved distributed workers");
  expect(afterRemoval.output).not.toContain("--start");
  const priorCalls = calls.length;
  const staleRestart = await run("--start", profile);
  expect(staleRestart.status).toBe(1);
  expect(staleRestart.output).toContain("No saved worker profile for this account");
  expect(staleRestart.output).toContain("--list");
  expect(calls).toHaveLength(priorCalls);
  expect(await NodeFSP.readFile(manifest, "utf8")).toContain(repository);
});

it("previews a detected manifest and requires approval before installing a check or polling", async (t) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-defaults-"));
  t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const repository = NodePath.join(home, "my project");
  await NodeFSP.mkdir(repository);
  const executable = NodePath.join(repository, "verify");
  const script = "#!/bin/sh\nexit 0\n";
  await NodeFSP.writeFile(executable, script, { mode: 0o700 });
  const projectId = "demo";
  const workerId = "worker:mac";
  const pin = { projectId, actionId: "verify", version: 2, contentSha256: hash(script) };
  const checks = [{ ...pin, scriptRelPath: "verify", syncFromCoordinator: false }];
  const calls = [];
  let routeReady = false;
  let suppliedManifest;
  let removal;
  const acknowledgments = [];
  const api = NodeHttp.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const operation = req.url.split("/").at(-1);
    calls.push({ operation, body: JSON.parse(body) });
    if (operation === "wipe-confirm") {
      acknowledgments.push({
        url: req.url,
        auth: req.headers.authorization,
        files: await NodeFSP.readdir(NodePath.join(home, ".anduril-workers")),
      });
      res.end(JSON.stringify({ wipe: { workerId, verifiedClean: true } }));
    } else if (removal) {
      res
        .writeHead(401, removal === "requested" ? { "x-factory-worker-wipe": "requested" } : {})
        .end();
    } else if (operation === "setup")
      res.end(JSON.stringify({ token: "fwt1.test.private", hostName: "studio-mac" }));
    else if (operation === "manifest")
      res.end(JSON.stringify(routeReady ? { checks } : { checks: [], reason: "no_routes" }));
    else res.writeHead(204).end();
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(
    () =>
      new Promise((resolve) => {
        api.close(resolve);
        api.closeAllConnections();
      }),
  );
  const origin = "http://127.0.0.1:" + api.address().port;
  const payload = (code) =>
    Buffer.from(JSON.stringify({ origin, projectId, workerId, repository, code })).toString(
      "base64url",
    );
  const run = (answer, ...args) =>
    new Promise((resolve) => {
      const child = NodeChildProcess.execFile(
        process.execPath,
        ["scripts/factory/distributed/worker.mjs", ...args, "--once"],
        {
          cwd: NodePath.resolve(import.meta.dirname, "../../.."),
          env: { HOME: home, USERPROFILE: home, FACTORY_WORKER_MANIFEST: suppliedManifest },
          timeout: answer === null ? 6000 : 0,
        },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
      );
      if (answer !== null) {
        child.stdin.end(answer + "\n");
        return;
      }
      let prompt = "";
      child.stdout.on("data", (chunk) => {
        prompt += chunk;
        if (prompt.includes("Approve this executable?")) removal = "requested";
      });
    });
  const missing = await run("", "--setup", payload("fws1_" + "x".repeat(43)));
  expect(missing.status).toBe(1);
  expect(missing.output).not.toContain("Check-in confirmed");
  expect(missing.output).toContain("ANDURIL_FACTORY_REMOTE_CHECKS");
  expect(calls.map((call) => call.operation)).toEqual(["setup", "manifest"]);
  const profile = missing.output.match(/--start ([a-f0-9]+)/)?.[1];
  const approvedTool = NodePath.join(home, "approved");
  await NodeFSP.writeFile(approvedTool, script, { mode: 0o700 });
  suppliedManifest = NodePath.join(home, "approved.json");
  await NodeFSP.writeFile(
    suppliedManifest,
    JSON.stringify({
      actions: [{ ...pin, repository, executable: approvedTool }],
    }),
  );
  const recovered = await run("", "--start", profile);
  expect(recovered.status).toBe(0);
  expect(calls.map((call) => call.operation)).toEqual(["setup", "manifest", "manifest", "pull"]);
  suppliedManifest = undefined;
  routeReady = true;
  const moved = NodePath.join(home, "local checkout");
  await NodeFSP.rename(repository, moved);
  const alternate = await run("relative\n" + moved + "\nn", "--start", profile);
  expect(alternate.output).toContain("Local project checkout on this worker");
  expect(alternate.output).toContain(NodePath.join(moved, "verify"));
  expect(alternate.output).toContain("No executable approved");
  expect(alternate.status).toBe(1);
  expect(calls.at(-1).operation).toBe("manifest");
  await NodeFSP.mkdir(repository);
  const incomplete = await run("", "--start", profile);
  expect(incomplete.status).toBe(1);
  expect(incomplete.output).toContain(executable);
  expect(incomplete.output).not.toContain("Approve this executable?");
  expect(incomplete.output).toContain("No checkout selected");
  const corrected = await run(moved + "\nn", "--start", profile);
  expect(corrected.output).toContain(NodePath.join(moved, "verify"));
  expect(corrected.output).toContain("No executable approved");
  expect(calls.at(-1).operation).toBe("manifest");
  await NodeFSP.writeFile(executable, "different", { mode: 0o700 });
  const stale = await run(moved + "\nn", "--start", profile);
  expect(stale.output).toContain("registered SHA-256");
  expect(stale.output).toContain(NodePath.join(moved, "verify"));
  expect(stale.output).toContain("No executable approved");
  if (NodePath.sep === "/") {
    await NodeFSP.writeFile(executable, script);
    await NodeFSP.chmod(executable, 0o600);
    const notExecutable = await run("", "--start", profile);
    expect(notExecutable.output).toContain("executable bit");
    expect(notExecutable.output).not.toContain("Approve this executable?");
    expect(calls.at(-1).operation).toBe("manifest");
  }
  await NodeFSP.unlink(executable);
  await NodeFSP.rmdir(repository);
  await NodeFSP.rename(moved, repository);
  const declined = await run("n", "--start", profile);
  expect(declined.output.split("Approve this executable?")[0]).toContain(
    'worker:mac ("studio-mac")',
  );
  expect(declined.output).toContain(pin.contentSha256);
  expect(declined.output).toContain(executable);
  expect(declined.output).not.toContain("fwt1.test.private");
  expect(declined.status).toBe(1);
  expect(declined.output).not.toContain("Check-in confirmed");
  expect(calls.at(-1).operation).toBe("manifest");
  const directory = NodePath.join(home, ".anduril-workers");
  expect(await NodeFSP.readdir(directory)).toEqual([profile + ".json"]);
  await NodeFSP.writeFile(executable, "different");
  expect((await run("y", "--start", profile)).status).toBe(1);
  expect(await NodeFSP.readdir(directory)).toEqual([profile + ".json"]);
  await NodeFSP.writeFile(executable, script);
  const approved = await run("y", "--start", profile);
  expect(approved.status).toBe(0);
  expect(approved.output).toContain("Check-in confirmed for " + workerId);
  expect(calls.at(-1)).toEqual({ operation: "pull", body: { actions: [pin] } });
  expect(calls.filter((call) => call.operation === "setup")).toHaveLength(1);
  expect((await run("", "--start", profile)).status).toBe(0);
  expect(calls.slice(-3).map((call) => call.operation)).toEqual(["pull", "manifest", "pull"]);
  const installed = NodePath.join(directory, profile + ".json.actions", "check");
  const before = calls.length;
  await NodeFSP.chmod(installed, 0o700);
  await NodeFSP.writeFile(installed, "different");
  const changed = await run("", "--start", profile);
  expect(changed.status).toBe(1);
  expect(changed.output).toContain("SHA-256");
  expect(calls).toHaveLength(before);
  await NodeFSP.writeFile(installed, script);

  await NodeFSP.rename(repository, moved);
  const missingCheckout = await run("", "--start", profile);
  expect(missingCheckout.status).toBe(1);
  expect(missingCheckout.output).toContain(repository);
  expect(calls.slice(before).map((call) => call.operation)).toEqual(["manifest"]);
  expect(await NodeFSP.readdir(directory)).toHaveLength(2);
  removal = "denied";
  const rejected = await run("", "--start", profile);
  expect(rejected.status).toBe(1);
  expect(rejected.output).toContain("no longer accepts this worker's credential");
  expect(rejected.output).toContain("Connections → Workers");
  expect(await NodeFSP.readdir(directory)).toHaveLength(2);
  expect(acknowledgments).toEqual([]);

  removal = "requested";
  const removed = await run("", "--start", profile);
  await NodeFSP.rename(moved, repository);
  expect(calls.slice(-2).map((call) => call.operation)).toEqual(["manifest", "wipe-confirm"]);
  expect(removed.output).toContain("Worker removed");
  expect(removed.output).toContain("Cleanup confirmed");
  expect(removed.output).not.toContain("fwt1.test.private");
  expect(removed.status).toBe(0);
  expect(acknowledgments).toEqual([
    {
      url: "/api/factory/fleet/workers/worker%3Amac/wipe-confirm",
      auth: "Bearer fwt1.test.private",
      files: [],
    },
  ]);
  expect(calls.at(-1)).toEqual({ operation: "wipe-confirm", body: { verifiedClean: true } });
  expect(await NodeFSP.readFile(executable, "utf8")).toBe(script);
  removal = undefined;
  const beforeSetup = calls.length;
  const pending = await run(null, "--setup", payload("fws1_" + "y".repeat(43)));
  expect(pending.output).toContain("Approve this executable?");
  expect(pending.output).toContain("Cleanup confirmed");
  expect(pending.status).toBe(0);
  expect(calls.slice(beforeSetup).map((call) => call.operation)).toEqual([
    "setup",
    "manifest",
    "manifest",
    "wipe-confirm",
  ]);
  expect(acknowledgments).toHaveLength(2);
  expect(await NodeFSP.readdir(directory)).toEqual([]);

  removal = undefined;
  const second = { ...pin, actionId: "lint" };
  await NodeFSP.writeFile(NodePath.join(repository, "lint"), script, { mode: 0o700 });
  checks.push({ ...second, scriptRelPath: "lint" });
  const beforeChoice = calls.length;
  const cancelled = await run("y\n", "--setup", payload("fws1_" + "z".repeat(43)));
  expect(cancelled.status).toBe(1);
  expect(cancelled.output).toContain("No executable approved");
  expect(await NodeFSP.readdir(directory)).toEqual([profile + ".json"]);
  const correctedChoice = await run("3\n2", "--start", profile);
  expect(correctedChoice.status).toBe(0);
  expect(calls.slice(beforeChoice).map((call) => call.operation)).toEqual([
    "setup",
    "manifest",
    "manifest",
    "manifest",
    "pull",
  ]);
  expect(calls.at(-1).body).toEqual({ actions: [second] });
});

it("keeps the setup code and says what is missing when the server has no check for it yet", async (t) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-not-ready-"));
  t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const repository = NodePath.join(home, "project");
  await NodeFSP.mkdir(repository);
  const script = "#!/bin/sh\nexit 0\n";
  await NodeFSP.writeFile(NodePath.join(repository, "verify"), script, { mode: 0o700 });
  const projectId = "demo";
  const workerId = "worker:mac";
  const pin = { projectId, actionId: "verify", version: 1, contentSha256: hash(script) };
  let reason = "no_routes";
  const setups = [];
  const api = NodeHttp.createServer(async (req, res) => {
    for await (const _chunk of req);
    const operation = req.url.split("/").at(-1);
    if (operation === "setup") {
      setups.push(req.headers["x-factory-worker-setup"]);
      if (reason) res.writeHead(409).end(JSON.stringify({ error: "worker_not_ready", reason }));
      else res.end(JSON.stringify({ token: "fwt1.test.private", hostName: "studio-mac" }));
    } else if (operation === "manifest")
      res.end(JSON.stringify({ checks: [{ ...pin, scriptRelPath: "verify" }] }));
    else res.writeHead(204).end();
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(
    () =>
      new Promise((resolve) => {
        api.close(resolve);
        api.closeAllConnections();
      }),
  );
  const origin = "http://127.0.0.1:" + api.address().port;
  const setup = Buffer.from(
    JSON.stringify({ origin, projectId, workerId, repository, code: "fws1_" + "x".repeat(43) }),
  ).toString("base64url");
  const run = (answer) =>
    new Promise((resolve) => {
      const child = NodeChildProcess.execFile(
        process.execPath,
        ["scripts/factory/distributed/worker.mjs", "--setup", setup, "--once"],
        { cwd: NodePath.resolve(import.meta.dirname, "../../.."), env: { HOME: home } },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
      );
      child.stdin.end(answer + "\n");
    });
  const profiles = () => NodeFSP.readdir(NodePath.join(home, ".anduril-workers")).catch(() => []);

  const unrouted = await run("n");
  expect(unrouted.status).toBe(1);
  expect(unrouted.output).toContain("This server has no remote check for this project yet.");
  expect(unrouted.output).toContain("Your setup code was not used");
  expect(await profiles()).toEqual([]);
  reason = "missing_capability";
  const unmatched = await run("n");
  expect(unmatched.output).toContain("Remove this worker in Connections → Workers");
  expect(unmatched.output).not.toContain("Run this same command again");

  reason = undefined;
  const ready = await run("n");
  expect(ready.output).toContain("Approve this executable?");
  expect(setups).toEqual(["checks", "checks", "checks"]);
});

it("reports removal of a worker configured from its service environment", async (t) => {
  const { env } = await fixture(t, "exit 0");
  const calls = [];
  const api = NodeHttp.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.url, JSON.parse(body || "null")]);
    if (req.url.endsWith("/wipe-confirm"))
      res.end(JSON.stringify({ wipe: { workerId: "worker", verifiedClean: false } }));
    else res.writeHead(401, { "x-factory-worker-wipe": "requested" }).end();
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(
    () =>
      new Promise((resolve) => {
        api.close(resolve);
        api.closeAllConnections();
      }),
  );
  const removed = await new Promise((resolve) => {
    NodeChildProcess.execFile(
      process.execPath,
      ["scripts/factory/distributed/worker.mjs", "--once"],
      {
        cwd: NodePath.resolve(import.meta.dirname, "../../.."),
        env: {
          PATH: process.env.PATH,
          ...env,
          FACTORY_COORDINATOR_URL: "http://127.0.0.1:" + api.address().port,
        },
      },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
    );
  });
  // It cannot delete a credential it did not save, so it reports in without claiming a clean wipe.
  expect(calls.at(-1)).toEqual([
    "/api/factory/fleet/workers/worker/wipe-confirm",
    { verifiedClean: false },
  ]);
  expect(removed.status).toBe(1);
  expect(removed.output).toContain(
    "Remove FACTORY_WORKER_TOKEN from this worker's service settings and stop the service.",
  );
  expect(removed.output).not.toContain("disposable");
});

it("names a missing Node or Git prerequisite and how to fix it", async (t) => {
  expect(() => requireNode("18.19.0")).toThrow(
    "Node.js 20 or later is required; this machine has 18.19.0.",
  );
  expect(() => requireNode("20.0.0")).not.toThrow();
  await expect(requireGit()).resolves.toBeUndefined();
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-git-"));
  t.onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const env = { PATH: root, HOME: root };
  await expect(requireGit(env)).rejects.toThrow("Git is not");
  if (NodePath.sep === "/") {
    // macOS ships a git shim that fails until the command line tools are installed.
    await NodeFSP.writeFile(NodePath.join(root, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await expect(requireGit(env)).rejects.toThrow("run the same command again");
  }
});

it("refuses plaintext remote connections and credentials in coordinator URLs", async () => {
  for (const url of [
    "http://example.org",
    "http://127.0.0.1.example.org",
    "https://test@coordinator.example.org",
  ]) {
    await expect(configuration({ FACTORY_COORDINATOR_URL: url })).rejects.toThrow("Invalid worker");
  }
});

it("rejects manifest and worker identifiers the queue cannot accept", async (t) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-manifest-"));
  t.onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const manifest = NodePath.join(root, "actions.json");
  const configure = async ({
    workerId = "worker",
    projectId = "project",
    actionId = "check",
    token = "fixture",
  }) => {
    const action = {
      repository: root,
      executable: import.meta.filename,
      projectId,
      actionId,
      version: 1,
      contentSha256: hash("fixture"),
    };
    await NodeFSP.writeFile(manifest, JSON.stringify({ actions: [action] }));
    return configuration({
      FACTORY_WORKER_MANIFEST: manifest,
      FACTORY_WORKER_ID: workerId,
      FACTORY_WORKER_TOKEN: token,
      FACTORY_COORDINATOR_URL: "http://127.0.0.1",
    });
  };
  await expect(configure({ actionId: "x".repeat(512) })).resolves.toBeDefined();
  const workerId = "工".repeat(512);
  const payload = Buffer.from(JSON.stringify({ wid: workerId })).toString("base64url");
  const token = `fwt1.${payload}.fixture`;
  await expect(configure({ workerId, token })).resolves.toMatchObject({ token });
  for (const invalid of [
    { token: "a".repeat(4097) },
    { token: "bad\u0000header" },
    { workerId: "worker one" },
    { projectId: "x".repeat(513) },
    { actionId: "check\u0080" },
    { actionId: "check\ud800" },
  ]) {
    await expect(configure(invalid)).rejects.toThrow("Invalid worker");
  }
});

it.for([503, 403])(
  "preserves a %i pull status when the error body disconnects",
  async (status, t) => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    t.onTestFinished(() => vi.unstubAllGlobals());
    const config = { base: "http://localhost/", token: "test", actions: [] };
    send.mockResolvedValueOnce(new Response(null, { status }));
    const expected = await once(config, signal()).catch((error) => error);
    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("connection reset"));
      },
    });
    send.mockResolvedValueOnce(new Response(body, { status }));
    await expect(once(config, signal())).rejects.toEqual(expected);
    expect(send).toHaveBeenCalledTimes(2);
  },
);

it.for(["ahead", "behind"])(
  "accounts for worker clock skew (%s) and response delay",
  async (skew, t) => {
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: skew === "ahead" ? 200_000 : 10_000 });
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    t.onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });
    const config = { base: "http://localhost/", token: "test", actions: [], installed: new Map() };
    const lease = { leaseUntilMs: 101_000, leaseDurationMs: 1_000 };
    send.mockResolvedValueOnce(
      Response.json({ job: { jobId: "local" }, leaseToken: "lease", ...lease }),
    );
    send.mockImplementationOnce(async () => {
      if (skew === "behind") vi.advanceTimersByTime(1_000);
      return Response.json(lease);
    });
    send.mockResolvedValueOnce(Response.json({ accepted: true }));
    if (skew === "ahead") await expect(once(config, signal())).resolves.toBe(true);
    else await expect(once(config, signal())).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(skew === "ahead" ? 3 : 2);
  },
);

it.for(["pull", "renew"])(
  "treats late %s replies as recoverable lease loss",
  async (operation, t) => {
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    t.onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });
    const config = { base: "http://localhost/", token: "test", actions: [] };
    send.mockResolvedValueOnce(new Response(null, { status: 409 }));
    const rejected = await once(config, signal()).catch((error) => error);
    const claim = { job: { jobId: "local" }, leaseToken: "lease", leaseUntilMs: 130_000 };
    if (operation === "renew") send.mockResolvedValueOnce(Response.json(claim));
    send.mockImplementationOnce(async () => {
      vi.setSystemTime(130_000);
      return Response.json(operation === "pull" ? claim : { leaseUntilMs: 160_000 });
    });
    await expect(once(config, signal())).rejects.toBeInstanceOf(rejected.constructor);
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      config.base + "pull",
      config.base + "pull",
      ...(operation === "renew" ? [config.base + "renew"] : []),
    ]);
  },
);

describe("snapshot setting at startup", () => {
  async function started(t, syncFrom, reply) {
    const f = await fixture(t, "exit 0");
    const entry = { ...f.action, executable: f.executable, repository: f.repository };
    if (syncFrom) entry.syncFrom = syncFrom;
    await NodeFSP.writeFile(f.env.FACTORY_WORKER_MANIFEST, JSON.stringify({ actions: [entry] }));
    const send = vi.fn(reply);
    vi.stubGlobal("fetch", send);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    t.onTestFinished(() => {
      vi.unstubAllGlobals();
      warn.mockRestore();
    });
    const config = await configuration(f.env);
    return {
      config,
      send,
      warn,
      check: (extra) => ({ ...f.action, scriptRelPath: "check", ...extra }),
    };
  }

  it("refuses to start a worker that expects a snapshot the server's route does not send", async (t) => {
    let checks;
    const s = await started(t, "coordinator", async () => Response.json({ checks }));
    checks = [s.check({ syncFromCoordinator: false })];
    const refusal = await checkRouteSettings(s.config, signal()).catch((error) => error);
    expect(refusal.message).toContain("syncFrom");
    expect(refusal.message).toContain("Send this server’s snapshot of each revision");
    expect(refusal.message).toContain("No jobs were requested.");
    expect(s.send.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
      [s.config.base + "manifest", { projectId: "p" }],
    ]);
  });

  it("warns and starts when the server sends a snapshot this worker does not use", async (t) => {
    let checks;
    const s = await started(t, undefined, async () => Response.json({ checks }));
    checks = [s.check({ syncFromCoordinator: true })];
    await expect(checkRouteSettings(s.config, signal())).resolves.toBeUndefined();
    expect(s.warn.mock.calls.join(" ")).toContain("its own checkout");
    expect(s.warn.mock.calls.join(" ")).toContain("Send this server’s snapshot of each revision");
  });

  it("starts quietly when both settings agree or the route is for another version", async (t) => {
    let checks;
    const synced = await started(t, "coordinator", async () => Response.json({ checks }));
    checks = [synced.check({ syncFromCoordinator: true })];
    await expect(checkRouteSettings(synced.config, signal())).resolves.toBeUndefined();
    checks = [synced.check({ syncFromCoordinator: false, version: 2 })];
    await expect(checkRouteSettings(synced.config, signal())).resolves.toBeUndefined();
    expect(synced.warn).not.toHaveBeenCalled();
  });

  it("keeps today's behaviour when the server does not report the setting or cannot be reached, but not for a removed worker", async (t) => {
    let checks;
    const old = await started(t, "coordinator", async () => Response.json({ checks }));
    checks = [old.check()];
    await expect(checkRouteSettings(old.config, signal())).resolves.toBeUndefined();
    old.send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(checkRouteSettings(old.config, signal())).resolves.toBeUndefined();
    old.send.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(checkRouteSettings(old.config, signal())).resolves.toBeUndefined();
    old.send.mockResolvedValueOnce(Response.json({ checks: [], reason: "no_routes" }));
    await expect(checkRouteSettings(old.config, signal())).resolves.toBeUndefined();
    expect(old.warn).not.toHaveBeenCalled();
    old.send.mockResolvedValueOnce(
      new Response(null, { status: 401, headers: { "x-factory-worker-wipe": "requested" } }),
    );
    await expect(checkRouteSettings(old.config, signal())).rejects.toThrow();
  });
});

describe.skipIf(NodePath.sep !== "/")("POSIX trusted worker", () => {
  it("stays idle during drain and accepts work on the next poll after resume", async (t) => {
    const f = { ...(await fixture(t, "printf success")), draining: true };
    const { calls, config } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 130000 })),
    );
    expect(await once(config, signal())).toBe(false);
    expect(calls.map((call) => call.operation)).toEqual(["pull"]);
    f.draining = false;
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((call) => call.operation)).toEqual(["pull", "pull", "renew", "finish"]);
    expect(calls.at(-1).body.receipt.ok).toBe(true);
  });

  it("renews the same claim after a transient failure before starting local work", async (t) => {
    const f = await fixture(t, "printf success");
    let attempt = 0;
    const { calls, config } = await coordinator(t, f, (res) => {
      attempt++;
      if (attempt === 1) res.destroy();
      else if (attempt === 2) res.writeHead(502).end();
      else res.end(JSON.stringify({ leaseUntilMs: 130000 }));
    });
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "renew", "renew", "finish"]);
    for (const call of calls.slice(1, 4)) {
      expect(call.body).toEqual({ jobId: f.job.jobId, leaseToken: "lease" });
      expect(call.present).toBeFalsy();
    }
    expect(calls.at(-1).body.receipt.ok).toBe(true);
  });
  it.for(["expired", "throttled", "denied", "late success"])(
    "does not launch after a %s renewal",
    async (mode, t) => {
      const f = await fixture(t, "printf success");
      const { calls, config } = await coordinator(t, f, (res) => {
        if (mode === "late success") {
          vi.setSystemTime(130001);
          res.end(JSON.stringify({ leaseUntilMs: 160000 }));
          return;
        }
        if (mode === "expired") vi.setSystemTime(129900);
        if (mode === "throttled") res.setHeader("Retry-After", "10");
        res.writeHead(mode === "denied" ? 403 : 503).end();
      });
      await expect(once(config, signal())).rejects.toThrow();
      expect(calls.map((c) => c.operation)).toEqual(["pull", "renew"]);
      await expect(NodeFSP.stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
  it("recovers receipt delivery after a disconnected response and a short outage without relaunching", async (t) => {
    const f = await fixture(t, "printf success");
    let attempt = 0;
    const { calls, config } = await coordinator(
      t,
      f,
      (res) => res.end(JSON.stringify({ leaseUntilMs: 130000 })),
      (res) => {
        attempt++;
        if (attempt === 1) res.destroy();
        else if (attempt === 2) res.writeHead(503).end();
        else res.end(JSON.stringify({ accepted: true }));
      },
    );
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "finish", "finish", "finish"]);
    expect(calls[2].body.receipt.outputSha256).toBe(hash("success"));
    expect(await NodeFSP.readFile(f.marker + ".runs", "utf8")).toBe("x");
    expect(calls.slice(2).every((c) => !c.present)).toBe(true);
    expect(calls[3].body).toEqual(calls[2].body);
    expect(calls[4].body).toEqual(calls[2].body);
  });
  it.for([401, 403, 409, 429, 503])(
    "bounds receipt delivery retries on HTTP %i",
    async (code, t) => {
      const f = await fixture(t, "printf success");
      // A 2 s lease leaves room for exactly three attempts before it would lapse.
      const { calls, config } = await coordinator(
        t,
        f,
        (res) => res.end(JSON.stringify({ leaseUntilMs: 102000, leaseDurationMs: 2000 })),
        (res) => res.writeHead(code).end(),
      );
      await expect(once(config, signal())).rejects.toThrow();
      expect(calls.filter((c) => c.operation === "finish")).toHaveLength(code === 503 ? 3 : 1);
    },
  );
  it("keeps the result through a finish outage and delivers it once while the lease holds", async (t) => {
    const f = await fixture(t, "printf success");
    let attempt = 0;
    const { calls, config } = await coordinator(
      t,
      f,
      (res) => res.end(JSON.stringify({ leaseUntilMs: 130000 })),
      (res) => {
        attempt++;
        if (attempt === 2) res.writeHead(503).end();
        else if (attempt < 4) res.destroy();
        else res.end(JSON.stringify({ accepted: true }));
      },
    );
    expect(await once(config, signal())).toBe(true);
    const finishes = calls.filter((c) => c.operation === "finish");
    expect(finishes).toHaveLength(4);
    expect(finishes.every((c) => JSON.stringify(c.body) === JSON.stringify(finishes[0].body))).toBe(
      true,
    );
    expect(await NodeFSP.readFile(f.marker + ".runs", "utf8")).toBe("x");
  });
  it("says the result was not delivered when the lease lapses during a finish outage", async (t) => {
    const f = await fixture(t, "printf success");
    const { calls, config } = await coordinator(
      t,
      f,
      (res) => res.end(JSON.stringify({ leaseUntilMs: 102000, leaseDurationMs: 2000 })),
      (res) => res.destroy(),
    );
    await expect(once(config, signal())).rejects.toThrow(/before its lease expired/);
    expect(calls.filter((c) => c.operation === "finish").length).toBeGreaterThanOrEqual(3);
    expect(await NodeFSP.readFile(f.marker + ".runs", "utf8")).toBe("x");
  });
  it.for(["late", "throttled"])("stops receipt delivery on %s service errors", async (mode, t) => {
    const f = await fixture(t, "printf success");
    const { calls, config } = await coordinator(
      t,
      f,
      (res) => res.end(JSON.stringify({ leaseUntilMs: 130000 })),
      (res) => {
        if (mode === "late") vi.setSystemTime(129900);
        else res.setHeader("Retry-After", "10");
        res.writeHead(503).end();
      },
    );
    await expect(once(config, signal())).rejects.toThrow();
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "finish"]);
  });
  it("checks the pinned commit with private metadata, wipes before returning a digest-only receipt", async (t) => {
    vi.stubEnv("CANARY", "host-secret");
    t.onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const f = await fixture(
      t,
      `test "$(cat file)" = pinned
test "$#" = 0
test -z "\${FACTORY_WORKER_TOKEN-}\${CANARY-}\${FACTORY_WORKER_MANIFEST-}"
test -z "$(find file -perm -200)"
git rev-parse HEAD`,
    );
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 100000 + 30000 })),
    );
    await expect(once(config, signal())).resolves.toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "finish"]);
    expect(calls.every((c) => c.auth === "Bearer disposable")).toBe(true);
    expect(calls[0].body).toEqual({ actions: [f.action] });
    expect(calls[2].present).toBe(false);
    expect(calls[2].body).toEqual({
      jobId: "job",
      leaseToken: "lease",
      receipt: { ok: true, exitCode: 0, outputSha256: hash(f.job.revision + "\n") },
    });
  });
  it("sends a pinned read-only review via stdin and returns only the final answer and usage", async (t) => {
    const f = await fixture(
      t,
      `test "$(cat file)" = pinned
test -z "\${FACTORY_WORKER_TOKEN-}\${FACTORY_WORKER_MANIFEST-}\${CANARY-}"
test -n "$CODEX_HOME"
test "$CODEX_HOME" != "$HOME"
test "$(cat)" = "Review the pinned commit"
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Looks good"}}' '{"type":"turn.completed","usage":{"input_tokens":12,"cached_input_tokens":3,"output_tokens":5}}'`,
    );
    const codexHome = NodePath.join(NodePath.dirname(f.repository), "auth");
    await NodeFSP.mkdir(codexHome, { mode: 0o700 });
    const model = "gpt-5.3-codex";
    const action = { ...f.action, actionId: "review.codex" };
    const entry = {
      ...action,
      executable: f.executable,
      repository: f.repository,
      model,
      codexHome,
    };
    await NodeFSP.writeFile(f.env.FACTORY_WORKER_MANIFEST, JSON.stringify({ actions: [entry] }));
    const job = { ...f.job, ...action };
    const review = { model, prompt: "Review the pinned commit" };
    const { config, calls } = await coordinator(t, { ...f, job, review }, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 100000 + 30000 })),
    );
    await expect(once(config, signal())).resolves.toBe(true);
    expect(calls[0].body).toEqual({ actions: [{ ...action, model }] });
    expect(calls.at(-1)).toMatchObject({ operation: "finish", present: false });
    expect(calls.at(-1).body).toEqual({
      jobId: "job",
      leaseToken: "lease",
      receipt: {
        ok: true,
        exitCode: 0,
        outputSha256: hash("Looks good"),
        review: {
          text: "Looks good",
          usage: { inputTokens: 12, cachedInputTokens: 3, outputTokens: 5 },
        },
      },
    });
  });
  it("rejects cross-mode or mismatched claims and untrusted review homes before launching", async (t) => {
    const f = await fixture(t, "exit 0");
    const root = NodePath.dirname(f.repository);
    const codexHome = NodePath.join(root, "auth");
    await NodeFSP.mkdir(codexHome, { mode: 0o700 });
    const model = "gpt-5.3-codex";
    const review = { model, prompt: "review" };
    const action = {
      ...f.action,
      actionId: "review.codex",
      model,
      executable: f.executable,
      repository: f.repository,
      codexHome,
    };
    const configure = async (patch = {}) => {
      await NodeFSP.writeFile(
        f.env.FACTORY_WORKER_MANIFEST,
        JSON.stringify({ actions: [{ ...action, ...patch }] }),
      );
      return configuration(f.env);
    };
    const inside = NodePath.join(f.repository, "auth");
    await NodeFSP.mkdir(inside, { mode: 0o700 });
    const alias = NodePath.join(root, "alias");
    await NodeFSP.symlink(inside, alias);
    for (const patch of [
      { codexHome: alias },
      { codexHome: root },
      { model: "--bad" },
      { version: 2 },
      { actionId: "check" },
    ]) {
      await expect(configure(patch)).rejects.toThrow("Invalid worker");
    }
    for (const second of [
      { ...action, projectId: "other" },
      { ...f.action, executable: f.executable, repository: f.repository },
    ]) {
      await NodeFSP.writeFile(
        f.env.FACTORY_WORKER_MANIFEST,
        JSON.stringify({ actions: [action, second] }),
      );
      await expect(configuration(f.env)).rejects.toThrow("Invalid worker");
    }
    const config = await configure();
    const job = { ...f.job, actionId: "review.codex" };
    for (const input of [
      undefined,
      { ...review, model: "another" },
      { ...review, prompt: "" },
      { ...review, prompt: "x".repeat(32001) },
    ]) {
      expect(await runCheck(config, job, signal(), input)).toEqual(failed);
    }
    expect(await runCheck(f.config, f.job, signal(), review)).toEqual(failed);
    await NodeFSP.appendFile(f.executable, "# replaced");
    expect(await runCheck(config, job, signal(), review)).toEqual(failed);
    await expect(NodeFSP.stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("does not follow a redirect with the enrollment token", async (t) => {
    const f = await fixture(t, "exit 0");
    const { config, calls } = await coordinator(t, f, (res) => {
      res.writeHead(307, { location: "/other" }).end();
    });
    await expect(once(config, signal())).rejects.toThrow();
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew"]);
    await expect(NodeFSP.stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("terminates on local shutdown, removes the checkout and withholds the receipt", async (t) => {
    const f = await fixture(t, "sleep 20");
    const stop = new AbortController();
    const { config, calls } = await coordinator(t, f, (res, present) => {
      if (present) stop.abort();
      res.end(JSON.stringify({ leaseUntilMs: 100900 }));
    });
    await expect(once(config, stop.signal)).rejects.toThrow();
    expect(stop.signal.aborted).toBe(true);
    expect(calls.at(-1)).toMatchObject({ operation: "renew", present: true });
    const cwd = (await NodeFSP.readFile(f.marker, "utf8")).trim();
    await expect(NodeFSP.stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects unknown pins, untrusted revisions, escaping symlinks and replaced tools", async (t) => {
    const f = await fixture(t, "exit 0");
    await NodeFSP.symlink(f.executable, NodePath.join(f.repository, "escape"));
    const bad = f.commit("escape");
    for (const patch of [
      { projectId: "other" },
      { version: 2 },
      { revision: "HEAD" },
      { revision: bad },
    ]) {
      expect(await runCheck(f.config, { ...f.job, ...patch }, signal())).toEqual(failed);
    }
    await NodeFSP.appendFile(f.executable, "# changed");
    expect(await runCheck(f.config, f.job, signal())).toEqual(failed);
    await expect(NodeFSP.stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("interrupts a running check on renewal denial without finishing", async (t) => {
    const f = await fixture(t, "sleep 20");
    let heartbeats = 0;
    const { config, calls } = await coordinator(t, f, (res, present) => {
      if (present) res.writeHead(++heartbeats === 1 ? 503 : 409).end();
      else res.end(JSON.stringify({ leaseUntilMs: 100000 + 900 }));
    });
    await expect(once(config, signal())).rejects.toThrow();
    expect(heartbeats).toBe(2);
    expect(calls.at(-1)).toMatchObject({ operation: "renew", present: true });
    const cwd = (await NodeFSP.readFile(f.marker, "utf8")).trim();
    await expect(NodeFSP.stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.for([
    ["yes noise >&2", 10000],
    ["sleep 20", 1500],
  ])("fails closed on resource limits for %s", async ([script, timeoutMs], t) => {
    const f = await fixture(t, script);
    expect(await runCheck(f.config, { ...f.job, timeoutMs }, signal())).toEqual(failed);
    const cwd = (await NodeFSP.readFile(f.marker, "utf8")).trim();
    await expect(NodeFSP.stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe.skipIf(NodePath.sep !== "/")("isolated builds", () => {
  async function builder(t, body, syncFrom) {
    const f = await fixture(
      t,
      `
case "$*" in *"--sandbox workspace-write"*) ;; *) exit 3;; esac
test "$(cat)" = "Implement"
test -z "\${FACTORY_WORKER_TOKEN-}"
test "$(cat file)" = pinned
${body}
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Built"}}' '{"type":"turn.completed","usage":{"input_tokens":12,"cached_input_tokens":3,"output_tokens":5}}'
`,
    );
    const root = NodePath.dirname(f.repository);
    const codexHome = NodePath.join(root, "auth");
    const empty = NodePath.join(root, "empty");
    await NodeFSP.mkdir(codexHome, { mode: 0o700 });
    await NodeFSP.mkdir(empty);
    const model = "gpt-5.3-codex";
    const action = { ...f.action, actionId: "build.codex" };
    const entry = {
      ...action,
      executable: f.executable,
      model,
      codexHome,
      repository: empty,
      syncFrom: syncFrom ?? f.repository,
    };
    await NodeFSP.writeFile(f.env.FACTORY_WORKER_MANIFEST, JSON.stringify({ actions: [entry] }));
    return {
      ...f,
      entry,
      config: await configuration(f.env),
      job: { ...f.job, ...action },
      review: { model, prompt: "Implement" },
    };
  }
  it("fetches a worker-pinned mirror into a disposable writable tree and returns only its patch", async (t) => {
    const f = await builder(t, "echo changed > file; echo added > new.txt");
    const result = await runCheck(f.config, f.job, signal(), f.review);
    expect(result).toMatchObject({
      ok: true,
      outputSha256: hash("Built"),
      review: { text: "Built" },
    });
    expect(result.review.patch).toContain("diff --git a/file b/file");
    expect(result.review.patch).toContain("diff --git a/new.txt b/new.txt");
    expect(result.review.patch).toContain("+added");
    expect(await NodeFSP.readFile(NodePath.join(f.repository, "file"), "utf8")).toBe("new");
    expect(await NodeFSP.readdir(f.entry.repository)).toEqual([]);
  });
  it("includes new binary files without exporting ignored worker artifacts", async (t) => {
    const f = await builder(t, "printf '\\000\\001' > blob; echo hidden > ignored");
    await NodeFSP.writeFile(NodePath.join(f.repository, "file"), "pinned");
    f.commit("file");
    await NodeFSP.writeFile(NodePath.join(f.repository, ".gitignore"), "ignored\n");
    f.job.revision = f.commit(".gitignore");
    const result = await runCheck(f.config, f.job, signal(), f.review);
    expect(result.ok).toBe(true);
    expect(result.review.patch).toContain("GIT binary patch");
    expect(result.review.patch).not.toContain("ignored");
  });
  it("requests a private pack only with explicit opt-in and a lease, and rejects other revisions", async (t) => {
    const f = await builder(t, "echo changed > file", "coordinator");
    await NodeFSP.writeFile(NodePath.join(f.repository, "file"), "pinned");
    const next = f.commit("file");
    const oid = NodeChildProcess.execFileSync("git", ["rev-parse", next + "^{tree}"], {
      cwd: f.repository,
      encoding: "utf8",
    }).trim();
    const blob = NodeChildProcess.execFileSync("git", ["rev-parse", next + ":file"], {
      cwd: f.repository,
      encoding: "utf8",
    }).trim();
    const pack = NodeChildProcess.execFileSync("git", ["pack-objects", "--stdout"], {
      cwd: f.repository,
      input: [next, oid, blob, ""].join("\n"),
    }).toString("base64");
    f.pack = pack;
    f.interruptSnapshot = true;
    f.job.revision = next;
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 130000 })),
    );
    await once(config, signal());
    expect(calls.filter((c) => c.operation === "snapshot")).toHaveLength(2);
    expect(calls.filter((c) => c.operation === "pull")).toHaveLength(1);
    expect(calls.find((c) => c.operation === "snapshot")).toMatchObject({
      auth: "Bearer disposable",
      body: { jobId: "job", leaseToken: "lease" },
    });
    expect(calls.at(-1).body.receipt.ok).toBe(true);
    f.job.revision = "0".repeat(40);
    await once(config, signal());
    expect(calls.at(-1)).toMatchObject({
      operation: "abandon",
      body: { jobId: "job", leaseToken: "lease", reason: "snapshot_integrity" },
    });
  });
  const packOf = (cwd, commit) => {
    const objects = NodeChildProcess.execFileSync(
      "git",
      ["ls-tree", "-r", "-t", "--format=%(objectname)", commit],
      { cwd, encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    const tree = NodeChildProcess.execFileSync("git", ["rev-parse", commit + "^{tree}"], {
      cwd,
      encoding: "utf8",
    }).trim();
    return NodeChildProcess.execFileSync("git", ["pack-objects", "--stdout"], {
      cwd,
      input: [commit, tree, ...objects, ""].join("\n"),
    });
  };
  async function pinnedSnapshot(f) {
    await NodeFSP.writeFile(NodePath.join(f.repository, "file"), "pinned");
    f.job.revision = f.commit("file");
    f.pack = packOf(f.repository, f.job.revision).toString("base64");
  }
  async function expectAbandoned(t, f, reason) {
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 130000 })),
    );
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "snapshot", "abandon"]);
    expect(calls.at(-1).body).toEqual({ jobId: "job", leaseToken: "lease", reason });
    await expect(NodeFSP.stat(f.marker + ".runs")).rejects.toMatchObject({ code: "ENOENT" });
  }
  it.for(["a flipped byte", "another commit"])(
    "reports a snapshot with %s as failing its integrity check, with no verdict",
    async (tamper, t) => {
      const f = await builder(t, "echo changed > file", "coordinator");
      const first = NodeChildProcess.execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], {
        cwd: f.repository,
        encoding: "utf8",
      }).trim();
      await pinnedSnapshot(f);
      const pack = Buffer.from(f.pack, "base64");
      if (tamper === "a flipped byte") pack[Math.floor(pack.length / 2)] ^= 0xff;
      f.pack = (tamper === "a flipped byte" ? pack : packOf(f.repository, first)).toString(
        "base64",
      );
      await expectAbandoned(t, f, "snapshot_integrity");
    },
  );
  it("refuses a snapshot whose paths differ only in letter case on a disk that ignores case", async (t) => {
    const probe = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "case-probe-"));
    t.onTestFinished(() => NodeFSP.rm(probe, { recursive: true, force: true }));
    await NodeFSP.writeFile(NodePath.join(probe, "A"), "");
    // On a case-sensitive disk both paths check out as written.
    if (!NodeFS.existsSync(NodePath.join(probe, "a"))) return t.skip();
    const f = await builder(t, "echo changed > file", "coordinator");
    await pinnedSnapshot(f);
    const git = (args, input) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        { cwd: f.repository, input, encoding: "utf8" },
      ).trim();
    const blob = (text) => git(["hash-object", "-w", "--stdin"], text);
    const listing = git(["ls-tree", f.job.revision]);
    const tree = git(
      ["mktree"],
      `${listing}\n100644 blob ${blob("upper")}\tREADME\n100644 blob ${blob("lower")}\treadme\n`,
    );
    f.job.revision = git(["commit-tree", tree, "-p", f.job.revision, "-m", "case"]);
    f.pack = packOf(f.repository, f.job.revision).toString("base64");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    t.onTestFinished(() => errors.mockRestore());
    await expectAbandoned(t, f, "snapshot_integrity");
    expect(errors.mock.calls.flat().join("\n")).toContain(
      'The paths "README" and "readme" differ only in letter case',
    );
  });
  it("refuses a snapshot that would check out more than 256 MiB before writing it", async (t) => {
    const f = await builder(t, "echo changed > file", "coordinator");
    // Sparse zeros: a few hundred KiB packed, 300 MiB once checked out.
    const handle = await NodeFSP.open(NodePath.join(f.repository, "zeros"), "w");
    await handle.truncate(300 * 1024 * 1024);
    await handle.close();
    await NodeFSP.writeFile(NodePath.join(f.repository, "file"), "pinned");
    NodeChildProcess.execFileSync("git", ["add", "zeros"], { cwd: f.repository });
    f.job.revision = f.commit("file");
    await NodeFSP.rm(NodePath.join(f.repository, "zeros"));
    f.pack = packOf(f.repository, f.job.revision).toString("base64");
    expect(f.pack.length).toBeLessThan(4 * 1024 * 1024);
    await expectAbandoned(t, f, "snapshot_too_large");
  });
  it("gives a snapshot the coordinator no longer has its own reason", async (t) => {
    const f = await builder(t, "echo changed > file", "coordinator");
    await pinnedSnapshot(f);
    f.snapshotFaults = ["missing"];
    await expectAbandoned(t, f, "snapshot_missing");
  });
  it("keeps fetching an interrupted snapshot while the lease holds instead of failing the check", async (t) => {
    const f = await builder(t, "echo changed > file", "coordinator");
    await NodeFSP.writeFile(NodePath.join(f.repository, "file"), "pinned");
    const next = f.commit("file");
    const objects = [next, next + "^{tree}", next + ":file"].map((spec) =>
      NodeChildProcess.execFileSync("git", ["rev-parse", spec], {
        cwd: f.repository,
        encoding: "utf8",
      }).trim(),
    );
    f.pack = NodeChildProcess.execFileSync("git", ["pack-objects", "--stdout"], {
      cwd: f.repository,
      input: [...objects, ""].join("\n"),
    }).toString("base64");
    f.job.revision = next;
    f.snapshotFaults = ["reset", "502", "reset"];
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 130000 })),
    );
    expect(await once(config, signal())).toBe(true);
    expect(calls.filter((c) => c.operation === "snapshot")).toHaveLength(4);
    expect(calls.at(-1).body.receipt.ok).toBe(true);

    // A snapshot that never arrives is not a check result: no receipt, so the run sees no verdict.
    f.snapshotFaults = ["always"];
    f.job.timeoutMs = 1500;
    await expect(once(config, signal())).rejects.toThrow();
    expect(calls.filter((c) => c.operation === "finish")).toHaveLength(1);
  });
  it("rides out a coordinator outage during snapshot transfer while the lease is still valid", async (t) => {
    const f = await builder(t, "echo changed > file", "coordinator");
    await NodeFSP.writeFile(NodePath.join(f.repository, "file"), "pinned");
    const next = f.commit("file");
    const objects = [next, next + "^{tree}", next + ":file"].map((spec) =>
      NodeChildProcess.execFileSync("git", ["rev-parse", spec], {
        cwd: f.repository,
        encoding: "utf8",
      }).trim(),
    );
    f.pack = NodeChildProcess.execFileSync("git", ["pack-objects", "--stdout"], {
      cwd: f.repository,
      input: [...objects, ""].join("\n"),
    }).toString("base64");
    f.job.revision = next;
    // Outlasts the three quick renewal attempts, well inside the 6 s lease.
    f.renewOutage = 3;
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 106000, leaseDurationMs: 6000 })),
    );
    expect(await once(config, signal())).toBe(true);
    expect(calls.filter((c) => c.operation === "renew").length).toBeGreaterThan(4);
    expect(calls.at(-1).body.receipt.ok).toBe(true);
  });
  it.for([
    "true",
    "echo hidden > .env.local",
    "ln -s file link",
    "mkdir -p inner/.git && echo changed > file",
    "chmod u+w .git && echo changed > .git",
    "git config user.name changed; echo changed > file",
    "head -c 300000 /dev/zero | tr '\\000' A > large",
  ])("refuses unsafe or empty candidate %s", async (body, t) => {
    const f = await builder(t, body);
    expect(await runCheck(f.config, f.job, signal(), f.review)).toEqual(failed);
  });
  it("rejects unsecured and credential-bearing mirrors", async (t) => {
    const f = await builder(t, "echo added > file");
    for (const syncFrom of [
      "http://example.invalid/repo",
      "https://token@example.invalid/repo",
      "https://example.invalid/repo?secret",
      "../repo",
      "ssh://git@example.invalid/repo",
    ]) {
      await NodeFSP.writeFile(
        f.env.FACTORY_WORKER_MANIFEST,
        JSON.stringify({ actions: [{ ...f.entry, syncFrom }] }),
      );
      await expect(configuration(f.env)).rejects.toThrow();
    }
  });
});
