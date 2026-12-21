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
  closeBuilderCheck,
  configuration,
  groupGuard,
  missingProgram,
  once,
  refuseRoot,
  requireGit,
  requireNode,
  requireStoppedBuilder,
  runCheck,
  runsOnCoordinator,
  serviceDefinition,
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
if [ "$*" = "login status" ]; then
  echo "$0" >> "${marker}.checks"
  if [ -f "${marker}.slow" ]; then sleep 10; fi
  exit 0
fi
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
    calls.push({
      builder: req.headers["x-factory-builder"],
      operation,
      body: JSON.parse(data),
      auth: req.headers.authorization,
      present,
    });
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
          leaseDurationMs: fixture.leaseDurationMs,
        }),
      );
    else if (operation === "renew") renew(res, present);
    else if (operation === "snapshot" && fixture.interruptSnapshot) {
      fixture.interruptSnapshot = false;
      res.writeHead(502).end();
    } else if (operation === "snapshot" && fixture.snapshotFaults?.length) {
      const fault = fixture.snapshotFaults[0];
      if (fault !== "always") fixture.snapshotFaults.shift();
      if (fault === "startup") res.writeHead(503, { "Retry-After": "3" }).end();
      else if (fault === "reset") {
        res.write(JSON.stringify({ pack: fixture.pack }).slice(0, 64));
        res.destroy();
      } else if (fault === "missing")
        res.writeHead(404).end(JSON.stringify({ error: "snapshot_missing" }));
      else res.writeHead(fault === "always" ? 503 : 502).end();
    } else if (operation === "snapshot") res.end(JSON.stringify({ pack: fixture.pack }));
    else if (operation === "abandon" && fixture.abandon) fixture.abandon(res);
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
  t.onTestFinished(() => closeBuilderCheck(config));
  return { calls, config };
}

it("ignores stale builder markers but explains when a live process cannot be identified", async (t) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "builder-marker-"));
  t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const file = NodePath.join(home, "profile.json");
  const marker = file + ".running";
  const pid = process.pid;
  const identity = "a".repeat(24);
  await NodeFSP.writeFile(marker, JSON.stringify({ pid, identity }));
  const otherAccount = vi.fn(() => {
    throw Object.assign(new Error("other account"), { code: "EPERM" });
  });
  expect(() => requireStoppedBuilder(file, otherAccount)).not.toThrow();
  expect(otherAccount).toHaveBeenCalledWith(pid, 0);
  expect(() => requireStoppedBuilder(file, process.kill, () => "b".repeat(24))).not.toThrow();

  const unreadable = () => {
    throw new Error("identity unavailable");
  };
  const exited = vi
    .fn()
    .mockReturnValueOnce(true)
    .mockImplementation(() => {
      throw Object.assign(new Error("exited"), { code: "ESRCH" });
    });
  expect(() => requireStoppedBuilder(file, exited, unreadable)).not.toThrow();
  expect(() => requireStoppedBuilder(file, process.kill, unreadable)).toThrow(
    "Could not verify whether this worker is still running",
  );
  const probe = vi.fn();
  for (const damaged of ["{", "null", '{"pid":-1}', JSON.stringify({ pid, identity: 42 })]) {
    await NodeFSP.writeFile(marker, damaged);
    expect(() => requireStoppedBuilder(file, probe)).not.toThrow();
  }
  expect(probe).not.toHaveBeenCalled();
});

it.skipIf(NodePath.sep !== "/")(
  "sets up a dedicated builder and proves sign-in without a turn or copying the account",
  async (t) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "builder-setup-"));
    t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
    const fake = `#!/bin/sh
set -eu
test -z "\${FACTORY_WORKER_TOKEN-}\${OPENAI_API_KEY-}"
test "$CODEX_HOME" != "$HOME/.codex"
case "$*" in
 "login status") test -f "$CODEX_HOME/signed-in";;
 "login --device-auth") echo ok >> "$CODEX_HOME/signed-in";;
 *) exit 22;;
esac
`;
    await NodeFSP.writeFile(NodePath.join(home, "codex"), fake, { mode: 0o700 });
    const reports = [];
    const api = NodeHttp.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.url.endsWith("/setup")) res.end(JSON.stringify({ token: "fwt1.fixture.credential" }));
      else {
        reports.push([req.headers["x-factory-builder"], JSON.parse(body)]);
        res.writeHead(204).end();
      }
    });
    await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
    t.onTestFinished(() => new Promise((resolve) => api.close(resolve)));
    const setup = Buffer.from(
      JSON.stringify({
        origin: "http://127.0.0.1:" + api.address().port,
        workerId: "builder",
        projectId: "demo",
        code: "fws1_" + "z".repeat(43),
      }),
    ).toString("base64url");
    const run = (...args) =>
      new Promise((resolve, reject) =>
        NodeChildProcess.execFile(
          process.execPath,
          [NodePath.join(import.meta.dirname, "worker.mjs"), ...args, "--on-coordinator", "--once"],
          {
            env: { HOME: home, PATH: home + ":/usr/bin:/bin", OPENAI_API_KEY: "disposable" },
            timeout: 10000,
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        ),
      );
    const binary = NodePath.join(home, "codex");
    await NodeFSP.rename(binary, binary + ".js");
    await expect(run("--setup", setup, "--builder", "demo-model")).rejects.toThrow(
      "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    );
    await NodeFSP.symlink("codex.js", binary);
    await expect(run("--setup", setup, "--builder", "demo-model")).rejects.toThrow("npm launcher");
    await NodeFSP.unlink(binary);
    await NodeFSP.rename(binary + ".js", binary);
    const output = await run("--setup", setup, "--builder", "demo-model");
    expect(reports).toEqual([
      [
        "snapshot",
        {
          actions: [
            {
              actionId: "build.codex",
              version: 1,
              projectId: "demo",
              contentSha256: hash(fake),
              model: "demo-model",
            },
          ],
        },
      ],
    ]);
    const profile = output.match(/--start ([a-f0-9]+)/)[1];
    const auth = NodePath.join(home, ".anduril-workers", profile + ".json.codex");
    expect((await NodeFSP.stat(auth)).mode & 0o077).toBe(0);
    const profilePath = NodePath.join(home, ".anduril-workers", profile + ".json");
    const settings = JSON.parse(await NodeFSP.readFile(profilePath, "utf8"));
    const running = await configuration(settings);
    const marker = profilePath + ".running";
    const withLiveBuilder = async (check) => {
      const live = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(import.meta.dirname, "worker.mjs"), "--start", profile],
        { env: { HOME: home, PATH: home + ":/usr/bin:/bin" } },
      );
      const stopped = new Promise((resolve) => live.once("close", resolve));
      try {
        await new Promise((resolve, reject) => {
          live.once("exit", () => reject(new Error("Builder exited before checking in")));
          live.stdout.on("data", (data) => {
            if (data.toString().includes("Check-in confirmed")) resolve();
          });
        });
        await check();
      } finally {
        live.kill();
        await stopped;
      }
    };
    await withLiveBuilder(async () => {
      await expect(run("--repair-builder", profile)).rejects.toThrow("Ctrl+C");
    });
    await expect(NodeFSP.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const replacement = JSON.stringify({ pid: process.pid, identity: "b".repeat(24) });
    await withLiveBuilder(() => NodeFSP.writeFile(marker, replacement));
    expect(await NodeFSP.readFile(marker, "utf8")).toBe(replacement);
    const updated = fake + "# update\n";
    await NodeFSP.writeFile(NodePath.join(home, "codex"), updated);
    await once(running, signal());
    expect(reports.at(-1)[0]).toBe("setup");
    await run("--repair-builder", profile);
    expect(reports.at(-1)[0]).toBe("snapshot");
    await run("--setup", setup, "--builder", "demo-model");
    expect(reports.at(-1)[0]).toBe("snapshot");
    expect(reports.at(-1)[1].actions[0].contentSha256).toBe(hash(updated));
    expect(await NodeFSP.readFile(NodePath.join(auth, "signed-in"), "utf8")).toBe("ok\n");
    await NodeFSP.unlink(NodePath.join(auth, "signed-in"));
    await run("--start", profile);
    expect(reports.at(-1)[0]).toBe("login");
    const missing = await configuration(settings);
    await NodeFSP.rmdir(auth);
    await once(missing, signal());
    expect(reports.at(-1)[0]).toBe("setup");
  },
);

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
        ["scripts/factory/distributed/worker.mjs", ...args, "--on-coordinator", "--once"],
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
  const sameMachine = await new Promise((resolve) => {
    NodeChildProcess.execFile(
      process.execPath,
      ["scripts/factory/distributed/worker.mjs", "--setup", setup, "--once"],
      {
        cwd: NodePath.resolve(import.meta.dirname, "../../.."),
        env: { HOME: home, USERPROFILE: home, TMPDIR: root, FACTORY_WORKER_MANIFEST: manifest },
      },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
    );
  });
  expect(sameMachine.status).toBe(1);
  expect(sameMachine.output).toContain("belongs on a separate computer");
  expect(sameMachine.output).toContain("--on-coordinator");
  expect(calls).toEqual([]);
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
  // The same command again restarts the saved worker without spending another code.
  const again = await run("--setup", setup);
  expect(again.status).toBe(0);
  expect(again.output).toContain("Check-in confirmed for " + workerId);
  expect(calls.splice(3)).toEqual(calls.slice(1, 3));
  if (NodePath.sep === "/") {
    const restart = started.output.match(/Restart with (.+ --start [a-f0-9]+)/)?.[1];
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
            // The restart command names this Node.js itself, so it works without node on PATH.
            PATH: "/usr/bin:/bin",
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
  expect(listed.output).toContain(started.output.match(/Restart with (.+ --start [a-f0-9]+)/)?.[1]);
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

it("installs the owner's registered checks with no questions and needs no checkout for a snapshot check", async (t) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-defaults-"));
  t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const script = "#!/bin/sh\nexit 0\n";
  const projectId = "demo";
  const workerId = "worker:mac";
  const pin = { projectId, actionId: "verify", version: 2, contentSha256: hash(script) };
  const lint = { ...pin, actionId: "lint" };
  const checks = [{ ...pin, scriptRelPath: "verify", syncFromCoordinator: true }];
  let served = "tampered";
  let removal;
  let nextToken = "fwt1.test.private";
  const calls = [];
  const acknowledgments = [];
  const api = NodeHttp.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const operation = req.url.split("/").at(-1);
    calls.push({ operation, body: JSON.parse(body), auth: req.headers.authorization });
    if (operation === "wipe-confirm") {
      acknowledgments.push(await NodeFSP.readdir(NodePath.join(home, ".anduril-workers")));
      res.end(JSON.stringify({ wipe: { workerId, verifiedClean: true } }));
    } else if (removal)
      res
        .writeHead(401, removal === "requested" ? { "x-factory-worker-wipe": "requested" } : {})
        .end();
    else if (operation === "setup")
      res.end(JSON.stringify({ token: nextToken, hostName: "studio-mac" }));
    else if (operation === "manifest") res.end(JSON.stringify({ checks }));
    else if (operation === "script")
      res.end(JSON.stringify({ script: Buffer.from(served).toString("base64") }));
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
    JSON.stringify({ origin, projectId, workerId, code: "fws1_" + "x".repeat(43) }),
  ).toString("base64url");
  const runWith = (env, ...args) =>
    new Promise((resolve) => {
      NodeChildProcess.execFile(
        process.execPath,
        ["scripts/factory/distributed/worker.mjs", ...args, "--once"],
        {
          cwd: NodePath.resolve(import.meta.dirname, "../../.."),
          env: { HOME: home, USERPROFILE: home, ...env },
        },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
      );
    });
  const run = (...args) => runWith({}, ...args);
  const operations = () => calls.splice(0).map((call) => call.operation);
  const directory = NodePath.join(await NodeFSP.realpath(home), ".anduril-workers");

  // Bytes that do not match the registered digest are never installed. The same command retries.
  const refused = await run("--setup", setup, "--on-coordinator");
  expect(refused.status).toBe(1);
  expect(refused.output).toContain("could not send the registered script");
  expect(operations()).toEqual(["setup", "manifest", "script"]);
  const [profileFile] = await NodeFSP.readdir(directory);
  const profile = NodePath.basename(profileFile, ".json");
  served = script;
  const installed = await run("--setup", setup, "--on-coordinator");
  expect(installed.status).toBe(0);
  expect(installed.output).toContain(
    "Installed 1 check:\n  verify v2 · sha256 " + pin.contentSha256.slice(0, 12),
  );
  expect(installed.output).toContain('Check-in confirmed for worker:mac ("studio-mac")');
  expect(installed.output).not.toContain("fwt1.test.private");
  expect(operations()).toEqual(["manifest", "script", "manifest", "pull"]);
  const target = NodePath.join(directory, profile + ".json.actions");
  expect(JSON.parse(await NodeFSP.readFile(NodePath.join(target, "actions.json"), "utf8"))).toEqual(
    {
      actions: [
        {
          ...pin,
          repository: NodePath.join(target, "checkout"),
          executable: NodePath.join(target, "check"),
          syncFrom: "coordinator",
        },
      ],
    },
  );
  expect(await NodeFSP.readFile(NodePath.join(target, "check"), "utf8")).toBe(script);

  // A changed installed check stops the worker before it asks for work.
  await NodeFSP.chmod(NodePath.join(target, "check"), 0o700);
  await NodeFSP.writeFile(NodePath.join(target, "check"), "different");
  const changed = await run("--start", profile);
  expect(changed.status).toBe(1);
  expect(changed.output).toContain("SHA-256");
  expect(operations()).toEqual([]);
  await NodeFSP.writeFile(NodePath.join(target, "check"), script);

  // The service checks again that it is not on the server's own computer before it asks for work.
  const profilePath = NodePath.join(directory, profile + ".json");
  const savedProfile = JSON.parse(await NodeFSP.readFile(profilePath, "utf8"));
  expect(savedProfile.onCoordinator).toBe(true);
  await NodeFSP.writeFile(profilePath, JSON.stringify({ ...savedProfile, onCoordinator: false }));
  const guarded = await run("--start", profile);
  expect(guarded.status).toBe(1);
  expect(guarded.output).toContain("belongs on a separate computer");
  expect(guarded.output).toContain("--start " + profile + " --on-coordinator");
  expect(operations()).toEqual([]);
  expect((await run("--start", profile, "--on-coordinator")).status).toBe(0);
  expect((await run("--start", profile)).status).toBe(0);
  operations();

  removal = "denied";
  const rejected = await run("--start", profile);
  expect(rejected.status).toBe(1);
  expect(rejected.output).toContain("no longer accepts this worker's credential");
  removal = "requested";
  const removed = await run("--start", profile);
  expect(removed.output).toContain("Cleanup confirmed");
  expect(removed.status).toBe(0);
  expect(acknowledgments).toEqual([[]]);
  removal = undefined;
  operations();

  // A check that runs on the worker's own copy needs that copy, and says how to give it.
  checks.splice(0, 1, { ...lint, scriptRelPath: "lint", syncFromCoordinator: false });
  const fresh = Buffer.from(
    JSON.stringify({ origin, projectId, workerId, code: "fws1_" + "y".repeat(43) }),
  ).toString("base64url");
  const unplaced = await run("--setup", fresh, "--on-coordinator");
  expect(unplaced.status).toBe(1);
  expect(unplaced.output).toContain("Send this server’s snapshot of each revision");
  expect(unplaced.output).toContain("--checkout");
  const repository = NodePath.join(home, "my project");
  await NodeFSP.mkdir(repository);
  await NodeFSP.writeFile(NodePath.join(repository, "lint"), script, { mode: 0o600 });
  // The registered version must be an executable file in the checkout.
  const notExecutable = await run("--setup", fresh, "--checkout", repository, "--on-coordinator");
  expect(notExecutable.status).toBe(1);
  expect(notExecutable.output).toContain("does not have the registered version");
  await NodeFSP.chmod(NodePath.join(repository, "lint"), 0o700);
  await NodeFSP.writeFile(NodePath.join(repository, "lint"), "different");
  const stale = await run("--setup", fresh, "--checkout", repository, "--on-coordinator");
  expect(stale.status).toBe(1);
  expect(stale.output).toContain("does not have the registered version");
  await NodeFSP.writeFile(NodePath.join(repository, "lint"), script);
  const placed = await run("--setup", fresh, "--checkout", repository, "--on-coordinator");
  expect(placed.status).toBe(0);
  expect(placed.output).toContain("Installed 1 check:\n  lint v2");
  expect(operations()).toEqual([
    "setup",
    "manifest",
    "manifest",
    "manifest",
    "manifest",
    "manifest",
    "pull",
  ]);

  // With a snapshot check and a checkout check, the first is installed and the same command adds the second.
  checks.push({ ...pin, scriptRelPath: "verify", syncFromCoordinator: true });
  const lintOnly = NodePath.join(directory, profile + ".json.actions");
  await NodeFSP.rm(lintOnly, { recursive: true, force: true });
  const { repository: _saved, ...withoutCheckout } = JSON.parse(
    await NodeFSP.readFile(profilePath, "utf8"),
  );
  await NodeFSP.writeFile(profilePath, JSON.stringify(withoutCheckout));
  const partial = await run("--setup", fresh, "--on-coordinator");
  expect(partial.status).toBe(0);
  expect(partial.output).toContain("Installed 1 check:\n  verify v2");
  expect(partial.output).toContain("run the same setup command again to add them");
  const completed = await run("--setup", fresh, "--checkout", repository, "--on-coordinator");
  expect(completed.status).toBe(0);
  expect(completed.output).toContain("Installed 2 checks:\n  lint v2");
  expect(operations()).toEqual([
    "manifest",
    "script",
    "manifest",
    "pull",
    "manifest",
    "script",
    "manifest",
    "pull",
  ]);
  const unchanged = await run("--setup", fresh, "--checkout", repository, "--on-coordinator");
  expect(unchanged.output).not.toContain("Installed");
  expect(operations()).toEqual(["manifest", "pull"]);

  // A new command for the same worker spends its own code and replaces the saved credential.
  nextToken = "fwt1.test.second";
  const reissued = Buffer.from(
    JSON.stringify({ origin, projectId, workerId, code: "fws1_" + "z".repeat(43) }),
  ).toString("base64url");
  const renewed = await run("--setup", reissued, "--checkout", repository, "--on-coordinator");
  expect(renewed.status).toBe(0);
  expect(renewed.output).toContain("enrolled again");
  expect(renewed.output).not.toContain("fwt1.test.second");
  expect(calls.map((call) => [call.operation, call.auth])).toEqual([
    ["setup", "Bearer fws1_" + "z".repeat(43)],
    ["manifest", "Bearer fwt1.test.second"],
    ["pull", "Bearer fwt1.test.second"],
  ]);
  operations();

  // An empty profile, as a crash during first setup leaves, is replaced by a new command.
  const code = (letter) =>
    Buffer.from(
      JSON.stringify({ origin, projectId, workerId, code: "fws1_" + letter.repeat(43) }),
    ).toString("base64url");
  await NodeFSP.writeFile(profilePath, "");
  const repaired = await run("--setup", code("w"), "--checkout", repository, "--on-coordinator");
  expect(repaired.status).toBe(0);
  expect(operations()).toEqual(["setup", "manifest", "pull"]);
  expect(JSON.parse(await NodeFSP.readFile(profilePath, "utf8")).FACTORY_WORKER_TOKEN).toBe(
    "fwt1.test.second",
  );
  // A profile from before setup codes were recorded never sends a code that may be spent.
  const legacy = JSON.parse(await NodeFSP.readFile(profilePath, "utf8"));
  delete legacy.setupCodeSha256;
  await NodeFSP.writeFile(profilePath, JSON.stringify(legacy));
  const older = await run("--setup", code("v"), "--checkout", repository, "--on-coordinator");
  expect(older.status).toBe(0);
  expect(older.output).toContain("set up by an older version");
  expect(operations()).toEqual(["manifest", "pull"]);

  // Only an explicit flag changes where the worker may run.
  // Checks whose replacement stopped between its two renames come back from the previous set.
  await NodeFSP.rename(profilePath + ".actions", profilePath + ".actions.previous");
  const kept = await run("--start", profile);
  expect(kept.status).toBe(0);
  expect(kept.output).not.toContain("Installed");
  expect(NodeFS.existsSync(profilePath + ".actions.previous")).toBe(false);
  operations();
  const moved = await run("--start", profile, "--not-on-coordinator");
  expect(moved.status).toBe(1);
  expect(moved.output).toContain("This is the computer that runs the Anduril server");
  expect(JSON.parse(await NodeFSP.readFile(profilePath, "utf8")).onCoordinator).toBeUndefined();
  expect((await run("--start", profile)).status).toBe(1);
  expect((await run("--start", profile, "--on-coordinator")).status).toBe(0);
  operations();
  // Only true counts: a hand-edited "false" is not a choice to run here.
  const edited = JSON.parse(await NodeFSP.readFile(profilePath, "utf8"));
  await NodeFSP.writeFile(profilePath, JSON.stringify({ ...edited, onCoordinator: "false" }));
  expect((await run("--start", profile)).status).toBe(1);
  expect((await run("--start", profile, "--on-coordinator")).status).toBe(0);
  expect(JSON.parse(await NodeFSP.readFile(profilePath, "utf8")).onCoordinator).toBe(true);
  operations();

  // Uninstall deletes only folders it made, and says so when a path in the profile was changed.
  const victim = NodePath.join(home, "keep");
  await NodeFSP.mkdir(victim, { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(victim, "file"), "kept");
  const current = JSON.parse(await NodeFSP.readFile(profilePath, "utf8"));
  await NodeFSP.writeFile(profilePath, JSON.stringify({ ...current, scratchDirectory: victim }));
  const contained = await run("--uninstall", profile);
  expect(contained.status).toBe(1);
  expect(contained.output).toContain("nothing was removed");
  expect(await NodeFSP.readFile(NodePath.join(victim, "file"), "utf8")).toBe("kept");
  expect(NodeFS.existsSync(profilePath)).toBe(true);
  // The right folder name somewhere else is still not the folder setup made.
  const lookalike = NodePath.join(victim, NodePath.basename(current.scratchDirectory));
  await NodeFSP.mkdir(lookalike, { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(lookalike, "file"), "kept");
  await NodeFSP.writeFile(profilePath, JSON.stringify({ ...current, scratchDirectory: lookalike }));
  const outside = await run("--uninstall", profile);
  expect(outside.status).toBe(1);
  expect(outside.output).toContain("nothing was removed");
  expect(await NodeFSP.readFile(NodePath.join(lookalike, "file"), "utf8")).toBe("kept");
  await NodeFSP.writeFile(profilePath, JSON.stringify(current));
  await NodeFSP.mkdir(current.scratchDirectory, { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(NodePath.join(current.scratchDirectory, "left"), { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(current.scratchDirectory, "left", "file"), "x");

  const service = serviceDefinition(profile, { home });
  const stopper = NodePath.join(home, "service-tools");
  const stopped = 'case "$0" in *launchctl) exit 113;; *) echo inactive; exit 3;; esac';
  const tools = async (stop, status = stopped) => {
    await NodeFSP.mkdir(stopper, { recursive: true });
    for (const tool of ["launchctl", "systemctl"])
      await NodeFSP.writeFile(
        NodePath.join(stopper, tool),
        `#!/bin/sh\ncase "$*" in *bootout*|*disable*|*stop*) ${stop};; *print*|*is-active*) ${status};; esac\nexit 0\n`,
        { mode: 0o755 },
      );
  };
  if (service) {
    // A service that will not stop keeps everything, and the message says so.
    await NodeFSP.mkdir(NodePath.dirname(service.file), { recursive: true });
    await NodeFSP.writeFile(service.file, "service");
    await tools('echo "stop refused" >&2; exit 1', "exit 0");
    const stuck = await runWith({ PATH: stopper + ":/usr/bin:/bin" }, "--uninstall", profile);
    expect(stuck.status).toBe(1);
    expect(stuck.output).toContain("Could not stop the background worker (stop refused)");
    expect(stuck.output).toContain("nothing was removed");
    expect(NodeFS.existsSync(service.file)).toBe(true);
    expect(NodeFS.existsSync(profilePath)).toBe(true);
    // A stop that returns while the service still reads as running removes nothing either.
    await tools("exit 0", "echo deactivating; exit 3");
    const lingering = await runWith({ PATH: stopper + ":/usr/bin:/bin" }, "--uninstall", profile);
    expect(lingering.status).toBe(1);
    expect(lingering.output).toContain("still reads as running");
    expect(NodeFS.existsSync(service.file)).toBe(true);
    // Not knowing whether it stopped counts as still running.
    await tools('echo "stop refused" >&2; exit 1', 'echo "status unknown" >&2; exit 1');
    const unknown = await runWith({ PATH: stopper + ":/usr/bin:/bin" }, "--uninstall", profile);
    expect(unknown.status).toBe(1);
    expect(unknown.output).toContain("nothing was removed");
    expect(NodeFS.existsSync(service.file)).toBe(true);
    expect(NodeFS.existsSync(profilePath)).toBe(true);
    await tools("exit 0");
  }
  await NodeFSP.mkdir(NodePath.join(directory, "bin"), { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(directory, "bin", "worker.mjs"), "old");
  const uninstalled = await runWith({ PATH: stopper + ":/usr/bin:/bin" }, "--uninstall", profile);
  expect(uninstalled.status).toBe(0);
  expect(uninstalled.output).toContain("Also remove it in Connections → Workers");
  expect(await NodeFSP.readdir(directory)).toEqual([]);
  expect(NodeFS.existsSync(current.scratchDirectory)).toBe(false);
  if (service) expect(NodeFS.existsSync(service.file)).toBe(false);
  expect(await NodeFSP.readFile(NodePath.join(repository, "lint"), "utf8")).toBe(script);
});

it("stops when it can't tell whether it runs on the server's computer, and never as root", async (t) => {
  expect(() => refuseRoot(0)).toThrow("not as root or with sudo");
  expect(() => refuseRoot(501)).not.toThrow();
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-guard-"));
  t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const setup = Buffer.from(
    JSON.stringify({
      origin: "https://worker-guard.invalid",
      projectId: "demo",
      workerId: "worker:mac",
      code: "fws1_" + "x".repeat(43),
    }),
  ).toString("base64url");
  const result = await new Promise((resolve) => {
    NodeChildProcess.execFile(
      process.execPath,
      ["scripts/factory/distributed/worker.mjs", "--setup", setup, "--once"],
      { cwd: NodePath.resolve(import.meta.dirname, "../../.."), env: { HOME: home } },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
    );
  });
  expect(result.status).toBe(1);
  expect(result.output).toContain('Could not look up the server address "worker-guard.invalid"');
  expect(result.output).toContain("the server address in the command is right");
  expect(result.output).not.toContain("--on-coordinator");
  expect(await NodeFSP.readdir(NodePath.join(home, ".anduril-workers"))).toEqual([]);
});

it("treats an empty lookup as a failure and a mapped loopback address as this computer", async () => {
  const answer = (address) => async () => [{ address, family: 6 }];
  await expect(runsOnCoordinator("https://factory.test", async () => [])).rejects.toThrow(
    "no answer",
  );
  expect(await runsOnCoordinator("https://factory.test", answer("::ffff:127.0.0.1"))).toBe(true);
  expect(await runsOnCoordinator("https://factory.test", answer("::FFFF:127.0.0.2"))).toBe(true);
  expect(await runsOnCoordinator("https://factory.test", answer("::ffff:7f00:1"))).toBe(true);
  expect(await runsOnCoordinator("https://factory.test", answer("0:0:0:0:0:ffff:7f00:1"))).toBe(
    true,
  );
  expect(await runsOnCoordinator("https://factory.test", answer("::ffff:c000:20a"))).toBe(false);
  expect(await runsOnCoordinator("https://factory.test", answer("192.0.2.10"))).toBe(false);
});

describe.skipIf(NodePath.sep !== "/")("installer", () => {
  const installer = NodePath.resolve(import.meta.dirname, "install.sh");
  const install = (
    home,
    args,
    path = NodePath.dirname(process.execPath) + ":" + process.env.PATH,
    setup = "x",
  ) =>
    new Promise((resolve) => {
      NodeChildProcess.execFile(
        "/bin/sh",
        [installer, ...args],
        { env: { HOME: home, PATH: path, FACTORY_WORKER_SETUP: setup } },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
      );
    });

  it("refuses root, plain HTTP and redirects, and replaces no running worker's files until setup succeeds", async (t) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-installer-"));
    t.onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
    const fake = NodePath.join(home, "fake");
    await NodeFSP.mkdir(fake);
    await NodeFSP.writeFile(NodePath.join(fake, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
    const asRoot = await install(home, ["https://example.test", "x"], fake + ":/usr/bin:/bin");
    expect(asRoot.status).toBe(1);
    expect(asRoot.output).toContain("not as root or with sudo");
    for (const address of [
      "http://example.test",
      "http://127.0.0.1:80@attacker.example",
      "http://[::1]:80@attacker.example",
      "https://user@example.test",
      "https://example.test/path",
      "https://example.test?x",
      "https://example.test#x",
      "http://127.0.0.1:",
      "http://127.0.0.1",
      "https://:443",
      "https://example.test:",
    ]) {
      const refused = await install(home, [address]);
      expect(refused.status, address).toBe(1);
      expect(refused.output).toContain("must start with https://");
    }
    expect((await install(home, ["https://example.test"], undefined, "")).output).toContain(
      "Copy the full command",
    );

    const script = "#!/bin/sh\nexit 0\n";
    const pin = { projectId: "demo", actionId: "verify", version: 1, contentSha256: hash(script) };
    let redirect = true;
    let accept = false;
    const setups = [];
    const processes = [];
    const api = NodeHttp.createServer(async (req, res) => {
      for await (const _chunk of req);
      const name = req.url.split("/").at(-1);
      if (req.url.startsWith("/api/factory/worker/")) {
        if (name === "worker.mjs")
          processes.push(
            NodeChildProcess.execFileSync("ps", ["-A", "-ww", "-o", "args="], { encoding: "utf8" }),
          );
        if (redirect && name === "builder.mjs")
          return res.writeHead(302, { location: "http://127.0.0.2:9/builder.mjs" }).end();
        return res.end(await NodeFSP.readFile(NodePath.join(import.meta.dirname, name)));
      }
      if (name === "setup") {
        processes.push(
          NodeChildProcess.execFileSync("ps", ["-A", "-ww", "-o", "args="], { encoding: "utf8" }),
        );
        setups.push(req.headers.authorization);
        if (!accept) return res.writeHead(401).end();
        return res.end(JSON.stringify({ token: "fwt1.test.private", hostName: "studio-mac" }));
      }
      if (name === "manifest")
        return res.end(
          JSON.stringify({
            checks: [{ ...pin, scriptRelPath: "verify", syncFromCoordinator: true }],
          }),
        );
      if (name === "script")
        return res.end(JSON.stringify({ script: Buffer.from(script).toString("base64") }));
      res.writeHead(204).end();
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
      JSON.stringify({
        origin,
        projectId: "demo",
        workerId: "worker:mac",
        code: "fws1_" + "x".repeat(43),
      }),
    ).toString("base64url");
    const directory = NodePath.join(await NodeFSP.realpath(home), ".anduril-workers");
    await NodeFSP.mkdir(NodePath.join(directory, "bin"), { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(directory, "bin", "worker.mjs"), "running worker");
    const args = [origin, "--on-coordinator", "--once"];
    const path = NodePath.dirname(process.execPath) + ":" + process.env.PATH;

    const redirected = await install(home, args, path, setup);
    expect(redirected.status).toBe(1);
    expect(redirected.output).toContain("Could not download the worker");
    expect(setups).toEqual([]);
    redirect = false;
    const refused = await install(home, args, path, setup);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain("Setup was not confirmed");
    expect(setups).toEqual(["Bearer fws1_" + "x".repeat(43)]);
    expect(await NodeFSP.readdir(directory)).toEqual(["bin"]);

    accept = true;
    // HOME reached through a link still lets setup move the download into place.
    const linked = home + "-link";
    await NodeFSP.symlink(home, linked);
    t.onTestFinished(() => NodeFSP.rm(linked, { force: true }));
    const installed = await install(linked, args, path, setup);
    expect(installed.status).toBe(0);
    // Other accounts can list arguments, so the setup code never appears in one.
    expect(processes.length).toBeGreaterThan(3);
    for (const listing of processes) {
      expect(listing).toContain(origin);
      expect(listing).not.toContain(setup);
    }
    expect(installed.output).toContain("Installed 1 check:\n  verify v1");
    expect(installed.output).toContain("Check-in confirmed");
    const [version] = await NodeFSP.readdir(NodePath.join(directory, "versions"));
    expect(installed.output).toContain(NodePath.join(directory, "versions", version, "worker.mjs"));
    expect(
      (await NodeFSP.readdir(directory)).filter((name) => name.startsWith("download.")),
    ).toEqual([]);
    expect(await NodeFSP.readFile(NodePath.join(directory, "bin", "worker.mjs"), "utf8")).toBe(
      "running worker",
    );
  });
});

it("defines a background service that runs this Node.js and worker for one profile", () => {
  const profile = "a".repeat(24);
  const paths = {
    home: "/Users/dev",
    node: "/opt/node/bin/node",
    script: "/Users/dev/w & co/worker.mjs",
    uid: 501,
  };
  const mac = serviceDefinition(profile, { os: "darwin", ...paths });
  expect(mac.file).toBe("/Users/dev/Library/LaunchAgents/dev.anduril.worker." + profile + ".plist");
  expect(mac.contents).toContain("<string>/opt/node/bin/node</string>");
  expect(mac.contents).toContain("<key>HOME</key>\n    <string>/Users/dev</string>");
  expect(mac.contents).toContain("<string>/Users/dev/w &amp; co/worker.mjs</string>");
  expect(mac.contents).toContain("<string>--start</string>\n    <string>" + profile + "</string>");
  expect(mac.start).toEqual([["launchctl", ["bootstrap", "gui/501", mac.file]]]);
  expect(mac.stop).toEqual([["launchctl", ["bootout", "gui/501/dev.anduril.worker." + profile]]]);
  const linux = serviceDefinition(profile, {
    os: "linux",
    ...paths,
    script: '/home/dev/50% "w"/worker.mjs',
  });
  expect(linux.file).toBe("/Users/dev/.config/systemd/user/anduril-worker-" + profile + ".service");
  expect(linux.contents).toContain(
    'ExecStart="/opt/node/bin/node" "/home/dev/50%% \\"w\\"/worker.mjs" "--start" "' +
      profile +
      '"',
  );
  expect(linux.contents).toContain("Restart=on-failure");
  // is-active exits 3 while a unit is still starting or stopping, so only its words say stopped.
  for (const stdout of ["activating\n", "deactivating\n", "active\n"])
    expect(linux.stopped({ code: 3, stdout })).toBe(false);
  for (const stdout of ["inactive\n", "failed\n"])
    expect(linux.stopped({ code: 3, stdout })).toBe(true);
  expect(linux.stopped({ code: 4, stdout: "" })).toBe(true);
  expect(linux.stopped({ code: "ENOENT", stdout: "" })).toBe(false);
  expect(mac.stopped({ code: 113, stdout: "" })).toBe(true);
  expect(mac.stopped({ code: 0, stdout: "" })).toBe(false);
  expect(serviceDefinition(profile, { os: "win32", ...paths })).toBeNull();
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
        ["scripts/factory/distributed/worker.mjs", "--setup", setup, "--on-coordinator", "--once"],
        { cwd: NodePath.resolve(import.meta.dirname, "../../.."), env: { HOME: home } },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, output: stdout + stderr }),
      );
      child.stdin.end(answer + "\n");
    });
  const profiles = () => NodeFSP.readdir(NodePath.join(home, ".anduril-workers")).catch(() => []);

  const unrouted = await run("n");
  expect(unrouted.status).toBe(1);
  expect(unrouted.output).toContain("This server has no remote check for this project yet.");
  expect(unrouted.output).toContain("Add a check");
  expect(unrouted.output).not.toMatch(/Prepare coordinator|ANDURIL_FACTORY_REMOTE_CHECKS|restart/);
  expect(unrouted.output).toContain("Your setup code was not used");
  expect(await profiles()).toEqual([]);
  reason = "missing_capability";
  const unmatched = await run("n");
  expect(unmatched.output).toContain("Remove this worker in Connections → Workers");
  expect(unmatched.output).not.toContain("Run this same command again");

  reason = undefined;
  const ready = await run("n");
  expect(ready.output).toContain(
    "Installed 1 check:\n  verify v1 · sha256 " + pin.contentSha256.slice(0, 12),
  );
  expect(ready.output).toContain("Check-in confirmed for " + workerId);
  expect(ready.output).not.toContain("Approve");
  expect(setups).toEqual(["checks", "checks", "checks"]);
});

it.runIf(NodePath.sep === "/")(
  "ignores stale or damaged group markers without signalling unrelated processes",
  async (t) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worker-markers-"));
    vi.stubEnv("HOME", home);
    t.onTestFinished(async () => {
      vi.unstubAllEnvs();
      await NodeFSP.rm(home, { force: true, recursive: true });
    });
    const directory = NodePath.join(home, ".anduril-workers");
    const guard = await groupGuard({ base: "fixture" });
    const unrelated = NodeChildProcess.spawn("/bin/sleep", ["30"], {
      detached: true,
      stdio: "ignore",
    });
    const exit = new Promise((resolve) => unrelated.once("exit", resolve));
    try {
      guard.record(unrelated.pid);
      const [name] = await NodeFSP.readdir(directory);
      const [prefix, pid, boot, start] = name
        .match(/^(.*-)(\d+)-([a-f0-9]+)-([a-f0-9]+)$/)
        .slice(1);
      await NodeFSP.unlink(NodePath.join(directory, name));
      const other = "f".repeat(24);
      for (const marker of [
        pid + "-" + other + "-" + start,
        pid + "-" + boot + "-" + other,
        "malformed",
        pid,
      ]) {
        await NodeFSP.writeFile(NodePath.join(directory, prefix + marker), "bad", { mode: 0 });
      }
      await guard.drain(AbortSignal.timeout(3000));
      expect(await NodeFSP.readdir(directory)).toEqual([]);
      expect(unrelated.exitCode).toBeNull();
      expect(unrelated.signalCode).toBeNull();
      const probe = vi.spyOn(process, "kill").mockImplementation((id, signal) => {
        expect([id, signal]).toEqual([-Number(pid), 0]);
        throw Object.assign(new Error("other user"), { code: "EPERM" });
      });
      try {
        await NodeFSP.writeFile(
          NodePath.join(directory, prefix + pid + "-" + boot + "-" + other),
          "",
        );
        await guard.drain(AbortSignal.timeout(3000));
        expect(probe).toHaveBeenCalledOnce();
        expect(await NodeFSP.readdir(directory)).toEqual([]);
      } finally {
        probe.mockRestore();
      }
    } finally {
      unrelated.kill();
      await exit;
    }
  },
);

it.runIf(NodePath.sep === "/").for(["check", "review.codex"])(
  "stops %s and its descendant when the worker is killed",
  async (actionId, t) => {
    const f = await fixture(t, "exit 0");
    const home = NodePath.dirname(f.repository);
    const script = `#!/bin/sh
sleep 20 &
echo "$$ $!" > "${home}/pids"
pwd > "${f.marker}"
wait
`;
    await NodeFSP.writeFile(f.executable, script);
    const action = { ...f.action, actionId, contentSha256: hash(script) };
    f.job = { ...f.job, ...action };
    const entry = { ...action, repository: f.repository, executable: f.executable };
    if (actionId === "review.codex") {
      entry.codexHome = NodePath.join(home, "auth");
      await NodeFSP.mkdir(entry.codexHome, { mode: 0o700 });
      entry.model = "fixture";
      f.review = { model: entry.model, prompt: "Review" };
    }
    await NodeFSP.writeFile(f.env.FACTORY_WORKER_MANIFEST, JSON.stringify({ actions: [entry] }));
    f.leaseDurationMs = 30000;
    const ready = Promise.withResolvers();
    const { config, calls } = await coordinator(t, f, (res, present) => {
      res.end(JSON.stringify({ leaseUntilMs: 103000, leaseDurationMs: 3000 }));
      if (present) ready.resolve();
    });
    const start = () => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(import.meta.dirname, "worker.mjs"), "--once"],
        {
          env: {
            ...f.env,
            PATH: process.env.PATH,
            HOME: home,
            TMPDIR: home,
            FACTORY_COORDINATOR_URL: new URL(config.base).origin,
          },
        },
      );
      const exit = new Promise((resolve) => child.once("exit", resolve));
      return { child, exit };
    };
    const worker = start();
    let replacement;
    try {
      await Promise.race([ready.promise, worker.exit]);
      const pids = (await NodeFSP.readFile(NodePath.join(home, "pids"), "utf8"))
        .trim()
        .split(" ")
        .map(Number);
      f.draining = true;
      replacement = start();
      const notice = await Promise.race([
        replacement.exit,
        new Promise((resolve) =>
          replacement.child.stderr.once("data", (b) => resolve(b.toString())),
        ),
      ]);
      expect(notice).toMatch(/Waiting for the previous/);
      expect(calls.filter((c) => c.operation === "pull")).toHaveLength(1);
      worker.child.kill("SIGKILL");
      expect(await replacement.exit).toBe(0);
      expect(calls.filter((c) => c.operation === "pull")).toHaveLength(2);
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      expect(calls.some((c) => c.operation === "finish")).toBe(false);
    } finally {
      worker.child.kill("SIGKILL");
      replacement?.child.kill("SIGKILL");
      await Promise.all([worker.exit, replacement?.exit]);
      // SIGKILL bypasses the worker's restore of the read-only checkout.
      NodeChildProcess.execFileSync("chmod", ["-R", "u+w", home]);
    }
  },
);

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
    const relative = NodePath.relative(NodeOS.tmpdir(), root);
    await NodeFSP.writeFile(NodePath.join(root, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await expect(requireGit({ ...env, PATH: relative })).rejects.toThrow("Git is not");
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
  it.for(["renew", "finish", "abandon"])(
    "honors startup Retry-After during %s without replaying work",
    async (operation, t) => {
      const f = await fixture(t, "printf success");
      if (operation === "abandon") {
        await NodeFSP.writeFile(
          f.env.FACTORY_WORKER_MANIFEST,
          JSON.stringify({
            actions: [
              {
                ...f.action,
                executable: f.executable,
                repository: f.repository,
                syncFrom: "coordinator",
              },
            ],
          }),
        );
        f.snapshotFaults = ["missing"];
      }
      let retried = false;
      const reply = (name) => (res) => {
        if (name === operation && !retried) {
          retried = true;
          res.writeHead(503, { "Retry-After": "1" }).end();
        } else
          res.end(JSON.stringify(name === "renew" ? { leaseUntilMs: 130000 } : { accepted: true }));
      };
      f.abandon = reply("abandon");
      const { config, calls } = await coordinator(t, f, reply("renew"), reply("finish"));
      expect(await once(config, signal())).toBe(true);
      const attempts = calls.filter((c) => c.operation === operation);
      expect(attempts).toHaveLength(2);
      expect(attempts[1].body).toEqual(attempts[0].body);
      expect(await NodeFSP.readFile(f.marker + ".runs", "utf8").catch(() => "")).toBe(
        operation === "abandon" ? "" : "x",
      );
    },
  );
  it("does not retry sooner when startup asks for more time than remains", async (t) => {
    const f = await fixture(t, "exit 0");
    f.leaseDurationMs = 900;
    const { config, calls } = await coordinator(t, f, (res) =>
      res.writeHead(503, { "Retry-After": "1" }).end(),
    );
    await expect(once(config, signal())).rejects.toThrow(
      /lease for job job ended before the worker could confirm a result/,
    );
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew"]);
  });
  it.for([401, 409])(
    "reports renewal refusal %i during work without claiming expiry",
    async (status, t) => {
      const f = await fixture(t, "sleep 20");
      const { config, calls } = await coordinator(t, f, (res, present) => {
        if (present)
          res
            .writeHead(status, status === 401 ? { "x-factory-worker-wipe": "requested" } : {})
            .end();
        else res.end(JSON.stringify({ leaseUntilMs: 101500 }));
      });
      await expect(once(config, signal())).rejects.toThrow(status === 401 ? /removed/ : /refused/);
      expect(calls.at(-1)).toMatchObject({ operation: "renew", present: true });
    },
  );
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
  it("reports an unconfirmed result when the lease lapses during a finish outage", async (t) => {
    const f = await fixture(t, "printf success");
    const { calls, config } = await coordinator(
      t,
      f,
      (res) => res.end(JSON.stringify({ leaseUntilMs: 102000, leaseDurationMs: 2000 })),
      (res) => res.destroy(),
    );
    await expect(once(config, signal())).rejects.toThrow(
      /lease for job job ended before the worker could confirm a result/,
    );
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
    await expect(runCheck(f.config, f.job, signal(), review)).rejects.toMatchObject({
      report: { reason: "worker_problem" },
    });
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
    for (const [patch, reason] of [
      [{ projectId: "other" }, "check_changed"],
      [{ version: 2 }, "check_changed"],
      [{ revision: "HEAD" }, "worker_problem"],
      [{ revision: bad }, "source_refused"],
    ]) {
      await expect(runCheck(f.config, { ...f.job, ...patch }, signal())).rejects.toMatchObject({
        report: { reason },
      });
    }
    await NodeFSP.appendFile(f.executable, "# changed");
    await expect(runCheck(f.config, f.job, signal())).rejects.toMatchObject({
      report: { reason: "check_changed" },
    });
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
  const renewed = (res) => res.end(JSON.stringify({ leaseUntilMs: 130000 }));
  const replaceCheck = async (f, bytes) => {
    const action = { ...f.action, contentSha256: hash(bytes) };
    f.job.contentSha256 = action.contentSha256;
    await NodeFSP.writeFile(f.executable, bytes, { mode: 0o700 });
    await NodeFSP.writeFile(
      f.env.FACTORY_WORKER_MANIFEST,
      JSON.stringify({
        actions: [{ ...action, executable: f.executable, repository: f.repository }],
      }),
    );
  };
  it.for([
    [
      "its interpreter is not installed",
      { reason: "check_not_started", program: "no-such-tool" },
      (f) => replaceCheck(f, "#!/opt/no-such-tool\nexit 0\n"),
    ],
    [
      "env cannot find its interpreter",
      { reason: "check_tool_missing", program: "no-such-tool" },
      (f) => replaceCheck(f, "#!/usr/bin/env no-such-tool\nexit 0\n"),
    ],
    [
      "a tool it calls is not installed",
      { reason: "check_tool_missing", program: "no-such-tool" },
      (f) => replaceCheck(f, "#!/bin/sh\nno-such-tool --version\n"),
    ],
    [
      "a tool it calls cannot be executed",
      { reason: "check_tool_missing", program: "file" },
      (f) => replaceCheck(f, "#!/bin/sh\n./file\n"),
    ],
    [
      "the missing program has an unsafe name",
      { reason: "check_tool_missing" },
      (f) => replaceCheck(f, "#!/bin/sh\n'<b>tool'\n"),
    ],
    [
      "a line about a file came before the exit code",
      { reason: "check_tool_missing" },
      (f) => replaceCheck(f, "#!/bin/sh\ncat settings.json\nexit 127\n"),
    ],
    [
      "the missing program was not named last",
      { reason: "check_tool_missing" },
      (f) => replaceCheck(f, "#!/bin/sh\nno-such-tool\necho giving up >&2\nexit 127\n"),
    ],
    [
      "its last line is very long",
      { reason: "check_tool_missing" },
      (f) =>
        replaceCheck(
          f,
          "#!/bin/sh\nprintf 'sh: %060000d: no-such-tool: command not found' 0 >&2\nexit 127\n",
        ),
    ],
    [
      "its file changed after approval",
      { reason: "check_changed" },
      (f) => NodeFSP.appendFile(f.executable, "# changed"),
    ],
    [
      "the revision cannot be fetched",
      { reason: "source_unavailable" },
      (f) => Object.assign(f.job, { revision: "0".repeat(40) }),
    ],
    [
      "the change links outside the project",
      { reason: "source_refused" },
      async (f) => {
        await NodeFSP.symlink(f.executable, NodePath.join(f.repository, "escape"));
        f.job.revision = f.commit("escape");
      },
    ],
    [
      "the project has a link that leads nowhere",
      { reason: "source_refused" },
      async (f) => {
        await NodeFSP.symlink("gone", NodePath.join(f.repository, "dangling"));
        f.job.revision = f.commit("dangling");
      },
    ],
    [
      "its time is up before it can start",
      { reason: "worker_problem" },
      (f) => Object.assign(f.job, { timeoutMs: 1 }),
    ],
  ])("gives a check back without a verdict when %s", async ([, report, arrange], t) => {
    const f = await fixture(t, "exit 0");
    await arrange(f);
    const { config, calls } = await coordinator(t, f, renewed);
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "abandon"]);
    // Every system words this in its own way, so a failure shows what this one said.
    const said =
      report.program &&
      NodeChildProcess.spawnSync(f.executable, { cwd: f.repository, encoding: "utf8" }).stderr;
    expect(calls.at(-1).body, said || undefined).toEqual({
      jobId: "job",
      leaseToken: "lease",
      ...report,
    });
  });
  it.each([
    [
      "GNU env, not found",
      "/usr/bin/env: ‘no-such-tool’: No such file or directory",
      "no-such-tool",
    ],
    [
      "GNU env, C locale",
      "/usr/bin/env: 'no-such-tool': No such file or directory",
      "no-such-tool",
    ],
    ["GNU env, not executable", "/usr/bin/env: ‘./tool’: Permission denied", "tool"],
    ["macOS env, not found", "env: no-such-tool: No such file or directory", "no-such-tool"],
    ["macOS env, not executable", "env: ./tool: Permission denied", "tool"],
    ...["env", "/usr/bin/env"].flatMap((env) =>
      ["'no-such-tool'", "‘no-such-tool’"].map((name) => [
        `Rust ${env}, ${name} and a hint`,
        `${env}: ${name}: No such file or directory\n${env}: use -[v]S to pass options in shebang lines`,
        "no-such-tool",
      ]),
    ),
    [
      "another tool before the hint of env",
      "cat: settings.json: No such file or directory\nenv: use -[v]S to pass options in shebang lines",
      undefined,
    ],
    [
      "env before another hint",
      "env: 'no-such-tool': No such file or directory\nenv: use another option",
      undefined,
    ],
    ["the hint of env alone", "env: use -[v]S to pass options in shebang lines", undefined],
    ["bash, not found", "/work/check: line 2: no-such-tool: command not found", "no-such-tool"],
    ["bash, no such path", "/work/check: line 2: ./tool: No such file or directory", "tool"],
    ["bash, not executable", "/work/check: line 2: ./tool: Permission denied", "tool"],
    [
      "bash 5.2, no interpreter",
      "/work/check: line 2: ./tool: cannot execute: required file not found",
      "tool",
    ],
    ["dash, not found", "/work/check: 2: no-such-tool: not found", "no-such-tool"],
    ["dash, not executable", "/work/check: 2: ./tool: Permission denied", "tool"],
    ["zsh, not found", "/work/check:2: command not found: no-such-tool", "no-such-tool"],
    ["zsh, no such path", "/work/check:2: no such file or directory: ./tool", "tool"],
    ["zsh, not executable", "/work/check:2: permission denied: ./tool", "tool"],
    ["another tool about a file", "cat: settings.json: No such file or directory", undefined],
    ["a tool with a path", "/usr/bin/cat: settings.json: Permission denied", undefined],
    ["a path that only ends like env", "/work/my-env: settings.json: Permission denied", undefined],
    ["zsh words from another tool", "tool: permission denied: settings.json", undefined],
  ])("reads the missing program from %s", (_, line, program) => {
    expect(missingProgram(Buffer.from(`earlier output\n${line}\n`))).toBe(program);
  });
  it("does not call a check failed when its time ends just before the start", async (t) => {
    const f = await fixture(t, "exit 0");
    const stop = new AbortController();
    const lastLook = () => {
      stop.abort();
      return 1;
    };
    await expect(
      runCheck(f.config, f.job, stop.signal, undefined, undefined, lastLook),
    ).rejects.toMatchObject({ report: { reason: "worker_problem" } });
    await expect(NodeFSP.stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.for([
    ["exit 1", 1],
    ["kill -9 $$", null],
  ])("still fails a check that starts and then ends with %s", async ([script, exitCode], t) => {
    const f = await fixture(t, script);
    const { config, calls } = await coordinator(t, f, renewed);
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "finish"]);
    expect(calls.at(-1).body.receipt).toEqual({ ...failed, exitCode });
  });
  it("reports a failure to a coordinator that predates these reasons and keeps working", async (t) => {
    const f = await fixture(t, "exit 0");
    const revision = f.job.revision;
    f.job.revision = "0".repeat(40);
    f.abandon = (res) => res.writeHead(400).end();
    const { config, calls } = await coordinator(t, f, renewed);
    expect(await once(config, signal())).toBe(true);
    expect(calls.map((c) => c.operation)).toEqual(["pull", "renew", "abandon", "finish"]);
    expect(calls.at(-1).body.receipt).toEqual(failed);
    f.job.revision = revision;
    expect(await once(config, signal())).toBe(true);
    expect(calls.at(-1).body.receipt.ok).toBe(true);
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
  it("reuses one verified executable across idle polls and checks changed files immediately", async (t) => {
    const f = await builder(t, "exit 1");
    f.draining = true;
    const { calls, config } = await coordinator(t, f);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    t.onTestFinished(() => clock.mockRestore());
    const checks = async () =>
      (await NodeFSP.readFile(f.marker + ".checks", "utf8")).trim().split("\n");
    for (let n = 0; n < 60; n++) {
      clock.mockReturnValue(n * 15000);
      await once(config, signal());
    }
    const [file] = await checks();
    expect(await checks()).toEqual([file]);
    const staged = await NodeFSP.stat(file, { bigint: true });
    clock.mockReturnValue(900000);
    await once(config, signal());
    expect(await checks()).toEqual([file, file]);
    expect((await NodeFSP.stat(file, { bigint: true })).ctimeNs).toBe(staged.ctimeNs);
    await NodeFSP.writeFile(NodePath.join(f.entry.codexHome, "auth.json"), "{}");
    await once(config, signal());
    expect(await checks()).toHaveLength(3);
    await NodeFSP.utimes(f.executable, 1, 1);
    await once(config, signal());
    expect(await checks()).toHaveLength(4);
    await NodeFSP.appendFile(f.executable, "# changed");
    await once(config, signal());
    expect(calls.at(-1).builder).toBe("setup");
    expect(await checks()).toHaveLength(4);
  });
  it("removes a partial stage and waits before retrying a full disk", async (t) => {
    const f = await builder(t, "exit 1");
    f.draining = true;
    const { calls, config } = await coordinator(t, f);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    t.onTestFinished(() => clock.mockRestore());
    let partial;
    const write = NodeFS.WriteStream.prototype._write;
    const writes = vi
      .spyOn(NodeFS.WriteStream.prototype, "_write")
      .mockImplementationOnce(function (chunk, encoding, done) {
        partial = this.path;
        write.call(this, chunk.subarray(0, 4), encoding, () =>
          done(Object.assign(new Error("full"), { code: "ENOSPC" })),
        );
      });
    t.onTestFinished(() => writes.mockRestore());
    await once(config, signal());
    expect(partial).toBeTruthy();
    expect(NodeFS.existsSync(partial)).toBe(false);
    for (let i = 1; i < 15; i++) {
      clock.mockReturnValue(i * 2000);
      await once(config, signal());
    }
    expect(writes).toHaveBeenCalledOnce();
    expect(calls.every((c) => c.builder === "retry")).toBe(true);
    clock.mockReturnValue(30000);
    await once(config, signal());
    expect(calls.at(-1).builder).toBe("local");
  });
  it("retains sign-in on a timed out poll and executes the admitted repair once", async (t) => {
    const f = await builder(t, "echo repaired > file");
    f.draining = true;
    const { calls, config } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 130000 })),
    );
    await once(config, signal());
    await NodeFSP.writeFile(f.marker + ".slow", "");
    await NodeFSP.writeFile(NodePath.join(f.entry.codexHome, "auth.json"), "{}");
    const timeout = AbortSignal.timeout;
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => timeout(1000));
    t.onTestFinished(() => deadline.mockRestore());
    f.draining = false;
    await once(config, signal());
    expect(deadline).toHaveBeenNthCalledWith(1, 5000);
    expect(calls.filter((c) => c.operation === "pull").map((c) => c.builder)).toEqual([
      "local",
      "local",
    ]);
    expect(calls.at(-1).body.receipt.ok).toBe(true);
    expect(await NodeFSP.readFile(f.marker + ".runs", "utf8")).toBe("x");
    expect((await NodeFSP.readFile(f.marker + ".checks", "utf8")).trim().split("\n")).toHaveLength(
      2,
    );
  });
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
  it("keeps a snapshot retry when the heartbeat renews during Retry-After", async (t) => {
    const f = await builder(t, "echo changed > file", "coordinator");
    await pinnedSnapshot(f);
    f.snapshotFaults = ["startup"];
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 102500, leaseDurationMs: 2500 })),
    );
    expect(await once(config, signal())).toBe(true);
    const operations = calls.map((c) => c.operation);
    expect(operations.filter((op) => op === "snapshot")).toHaveLength(2);
    expect(
      operations.slice(operations.indexOf("snapshot") + 1, operations.lastIndexOf("snapshot")),
    ).toContain("renew");
    expect(calls.at(-1)).toMatchObject({ operation: "finish", body: { receipt: { ok: true } } });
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
  it("reports a build that could not start as failed, so its cost stays open", async (t) => {
    const f = await builder(t, "echo added > file");
    const { config, calls } = await coordinator(t, f, (res) =>
      res.end(JSON.stringify({ leaseUntilMs: 130000 })),
    );
    f.job.revision = "0".repeat(40);
    expect(await once(config, signal())).toBe(true);
    expect(calls.at(-1)).toMatchObject({ operation: "finish", body: { receipt: failed } });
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
