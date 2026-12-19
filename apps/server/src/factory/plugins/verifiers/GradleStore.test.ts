// oxlint-disable effecttsgo/node-builtin-import -- Exercise the actual Gradle layout in throwaway homes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, assert, it, vi } from "@effect/vitest";
import { lock } from "proper-lockfile";
import { makeGradleStore } from "./GradleStore.ts";

const central = "https://repo.maven.apache.org/maven2/com/facebook/react/react-android";
const version = "0.88.2";
const artifact = central + "/" + version + "/react-android-" + version + "-release.aar";
const redirected = artifact.replace("repo.maven.apache.org", "repo.reactnative.dev");
const bytes = "public";
const digest = (algorithm: string) => NodeCrypto.createHash(algorithm).update(bytes).digest("hex");
const sha1 = digest("sha1");
const relative =
  "caches/modules-2/files-2.1/com.facebook.react/react-android/" +
  version +
  "/" +
  sha1 +
  "/react-android-" +
  version +
  "-release.aar";
const distribution = "gradle-9.4.1-bin.zip";
const github =
  "https://github.com/gradle/gradle-distributions/releases/download/v9.4.1/" + distribution;
const asset =
  "https://release-assets.githubusercontent.com/github-production-release-asset/123/abc?signature=temporary";
const zip = "wrapper/dists/gradle-9.4.1-bin/arn2x92ynaizyzdaamcbpbhtj/" + distribution;
const redirect = (location: string, status = 301) =>
  new Response(null, { status, headers: { location } });
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const root of roots.splice(0))
    await NodeFS.promises.rm(root, { force: true, recursive: true });
});

async function fixture(wrapper = false, capacity = 1024) {
  const root = await NodeFS.promises.realpath(
    await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "gradle-test-")),
  );
  roots.push(root);
  const from = NodePath.join(root, "from"),
    to = NodePath.join(root, "to");
  const store = NodePath.join(root, "public-gradle");
  const calls: string[] = [];
  const routes = new Map<string, (signal: AbortSignal) => Response>([
    [
      central + "/maven-metadata.xml",
      () =>
        new Response(
          "<versions><version>0.88.2</version><version>1.0-SNAPSHOT</version></versions>",
        ),
    ],
    [artifact + ".sha1", () => new Response(sha1)],
    [artifact, () => redirect(redirected)],
    [redirected, () => new Response(bytes)],
    ["https://services.gradle.org/versions/all", () => Response.json([{ version: "9.4.1" }])],
    [
      "https://downloads.gradle.org/distributions/" + distribution + ".sha256",
      () => new Response(digest("sha256")),
    ],
    ["https://services.gradle.org/distributions/" + distribution, () => redirect(github, 307)],
    [github, () => redirect(asset, 302)],
    [asset, () => new Response(bytes)],
  ]);
  const request = async (url: string, init: RequestInit) => {
    if (init.redirect !== "manual" || init.credentials !== "omit" || init.headers)
      throw new Error("Unexpected request options");
    calls.push(url);
    const respond = routes.get(url);
    if (!respond) throw new Error("Offline");
    return respond(init.signal!);
  };
  const hint = async (file: string) => {
    const dest = NodePath.join(from, file);
    await NodeFS.promises.mkdir(NodePath.dirname(dest), { recursive: true });
    await NodeFS.promises.writeFile(dest, "candidate data");
  };
  await hint(wrapper ? zip : relative);
  const make = () => makeGradleStore(root, { request, capacity });
  const api = make();
  const fill = async () => {
    await api.learn(from);
    await api.idle();
  };
  return { from, to, store, routes, calls, api, make, hint, fill };
}

it("fills once from public bytes for concurrent builds and isolates every copy", async () => {
  const { from, to, calls, api, hint, make, store } = await fixture();
  await hint(relative.replace(version, "private-version"));
  await hint(relative.replace(version, "1.0-SNAPSHOT"));
  await hint(relative.replace("react-android/", "private-name/"));
  await Promise.all([api.learn(from), api.learn(from)]);
  await api.idle();
  assert.lengthOf(
    calls.filter((url) => url === artifact),
    1,
  );
  assert.isFalse(calls.some((url) => /private|SNAPSHOT/.test(url)));
  await Promise.all([api.seed(to), api.seed(to + "2")]);
  await NodeFS.promises.writeFile(NodePath.join(to, relative), "changed");
  assert.equal(await NodeFS.promises.readFile(NodePath.join(to + "2", relative), "utf8"), bytes);
  await make().seed(to + "3");
  assert.equal(await NodeFS.promises.readFile(NodePath.join(to + "3", relative), "utf8"), bytes);
  const [saved] = await NodeFS.promises.readdir(store);
  await NodeFS.promises.writeFile(NodePath.join(store, saved!), "damaged");
  await api.seed(to + "4");
  assert.isFalse(
    await NodeFS.promises.stat(NodePath.join(to + "4", relative)).then(
      () => true,
      () => false,
    ),
  );
  assert.deepEqual(await NodeFS.promises.readdir(store), []);
});

it.each(["checksum", "redirect", "sha redirect", "offline", "oversize", "private hint"])(
  "fails open on %s",
  async (reason) => {
    const { api, fill, to, routes, calls, from } = await fixture(
      false,
      reason === "oversize" ? 4 : 1024,
    );
    if (reason === "checksum") routes.set(redirected, () => new Response("wrong"));
    if (reason === "redirect") routes.set(artifact, () => redirect(redirected + "?other"));
    if (reason === "sha redirect") routes.set(artifact + ".sha1", () => redirect(redirected));
    if (reason === "offline") routes.clear();
    if (reason === "private hint")
      await NodeFS.promises.rename(
        NodePath.dirname(NodePath.join(from, relative)),
        NodePath.join(
          NodePath.dirname(NodePath.dirname(NodePath.join(from, relative))),
          "untrusted",
        ),
      );
    await fill();
    await api.seed(to);
    assert.deepEqual(await NodeFS.promises.readdir(to).catch(() => []), []);
    if (reason === "private hint" || reason === "sha redirect") assert.notInclude(calls, artifact);
    if (reason === "redirect") assert.notInclude(calls, redirected + "?other");
  },
);

it.each([
  "valid",
  "extra hop",
  "changed path",
  "changed host",
  "wrong SHA",
  "direct",
  "credentials",
  "checksum redirect",
])("validates the distribution chain: %s", async (reason) => {
  const { routes, api, fill, to, calls } = await fixture(true);
  const start = "https://services.gradle.org/distributions/" + distribution;
  if (reason === "extra hop") routes.set(asset, () => redirect(github, 302));
  if (reason === "changed path") routes.set(start, () => redirect(github + "/extra", 307));
  if (reason === "changed host")
    routes.set(github, () =>
      redirect(asset.replace("githubusercontent.com", "example.invalid"), 302),
    );
  if (reason === "wrong SHA") routes.set(asset, () => new Response("other"));
  if (reason === "direct") routes.set(start, () => new Response(bytes));
  if (reason === "credentials")
    routes.set(github, () => redirect(asset.replace("https://", "https://user@"), 302));
  if (reason === "checksum redirect")
    routes.set("https://downloads.gradle.org/distributions/" + distribution + ".sha256", () =>
      redirect(github),
    );
  await fill();
  await api.seed(to);
  assert.equal(
    await NodeFS.promises.readFile(NodePath.join(to, zip), "utf8").catch(() => null),
    reason === "valid" ? bytes : null,
  );
  assert.isFalse(
    calls.some((url) => url.includes("invalid") || url.includes("user@") || url.endsWith("extra")),
  );
  if (reason === "extra hop")
    assert.lengthOf(
      calls.filter((url) => url === github),
      1,
    );
});

it("does not evict an artifact during a private copy", async () => {
  const { api, from, to, store, hint, fill } = await fixture(false, bytes.length);
  await fill();
  await hint(zip);
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const copy = NodeFS.promises.copyFile;
  vi.spyOn(NodeFS.promises, "copyFile").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return copy(...args);
  });
  const reading = api.seed(to);
  await entered.promise;
  try {
    await api.learn(from);
    assert.lengthOf(
      await NodeFS.promises
        .readdir(store)
        .then((files) => files.filter((f) => f.startsWith("com.facebook"))),
      1,
    );
  } finally {
    resume.resolve();
  }
  await reading;
  await api.idle();
  assert.equal(await NodeFS.promises.readFile(NodePath.join(to, relative), "utf8"), bytes);
  const files = await NodeFS.promises.readdir(store);
  assert.lengthOf(files, 1);
  assert.match(files[0]!, /^gradle_distribution@/);
});

it.each([false, true])(
  "keeps a steady transfer alive and backs off after a stall (stall=%s)",
  async (stall) => {
    const { routes, fill, api, to, calls } = await fixture();
    vi.useFakeTimers();
    // Native AbortSignal.timeout uses an internal clock which fake timers cannot advance.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const ctrl = new AbortController();
      // oxlint-disable-next-line effecttsgo/global-timers -- Advance the fetch deadline on the fake Node clock.
      setTimeout(() => ctrl.abort(), ms);
      return ctrl.signal;
    });
    routes.set(redirected, (signal) => {
      let pos = 0;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (pos === bytes.length) return controller.close();
              vi.advanceTimersByTime(stall ? (pos === 1 ? 31_000 : 1) : 20_000);
              signal.throwIfAborted();
              controller.enqueue(Buffer.from(bytes[pos++]!));
            },
          },
          { highWaterMark: 0 },
        ),
      );
    });
    await fill();
    await api.seed(to);
    assert.equal(
      await NodeFS.promises.readFile(NodePath.join(to, relative), "utf8").catch(() => null),
      stall ? null : bytes,
    );
    if (stall) {
      await fill();
      assert.lengthOf(
        calls.filter((url) => url === artifact),
        1,
      );
      vi.advanceTimersByTime(4 * 60 * 60_000);
      routes.set(redirected, () => new Response(bytes));
      await fill();
      await api.seed(to);
      assert.equal(await NodeFS.promises.readFile(NodePath.join(to, relative), "utf8"), bytes);
    }
  },
);

it("waits for a slow seed copy instead of giving up after 280 ms", async () => {
  const { api, fill, store, to } = await fixture();
  await fill();
  const release = await lock(store);
  vi.useFakeTimers();
  const schedule = globalThis.setTimeout;
  let elapsed = 0;
  const blocked = Promise.withResolvers<void>();
  vi.spyOn(globalThis, "setTimeout").mockImplementation((...args) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- Observe proper-lockfile retries on the fake Node clock.
    const timer = schedule(...args);
    const delay = Number(args[1]);
    if (delay <= 1000) {
      if (elapsed >= 500) blocked.resolve();
      else
        queueMicrotask(() => {
          elapsed += delay;
          vi.advanceTimersByTime(delay);
        });
    }
    return timer;
  });
  const seeding = api.seed(to);
  try {
    await Promise.race([blocked.promise, seeding]);
    assert.isAtLeast(elapsed, 500);
  } finally {
    await release();
  }
  await vi.advanceTimersByTimeAsync(1000);
  await seeding;
  assert.equal(await NodeFS.promises.readFile(NodePath.join(to, relative), "utf8"), bytes);
});
