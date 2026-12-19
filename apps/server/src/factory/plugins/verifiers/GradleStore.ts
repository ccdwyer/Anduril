// oxlint-disable effecttsgo/node-builtin-import -- Server-owned downloads, streaming checksums and private filesystem clones.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { lock } from "proper-lockfile";

const central = "https://repo.maven.apache.org/maven2";
const google = "https://dl.google.com/dl/android/maven2";
const wrapper = "https://services.gradle.org/distributions";
const react = "com.facebook.react:react-android";
const pairs: ReadonlyArray<readonly [string, string, string]> = [
  [central, react, "-release.aar"],
  [central, "org.jetbrains.kotlin:kotlin-compiler-embeddable", ".jar"],
  [central, "com.facebook.hermes:hermes-android", "-release.aar"],
  [central, "org.jetbrains.kotlin:kotlin-gradle-plugin", "-gradle813.jar"],
  [google, "com.android.tools.external.com-intellij:kotlin-compiler", ".jar"],
  [google, "com.android.tools.external.com-intellij:intellij-core", ".jar"],
  [google, "com.android.tools.build:builder", ".jar"],
  [google, "com.android.tools.build:bundletool", ".jar"],
  [google, "com.android.tools.build:gradle", ".jar"],
  [google, "com.google.prefab:cli", "-all.jar"],
  [google, "com.android.tools.analytics-library:protos", ".jar"],
  [central, "org.jetbrains.kotlin:kotlin-stdlib", ".jar"],
  [central, "org.bouncycastle:bcprov-jdk18on", ".jar"],
  [central, "org.codehaus.groovy:groovy", ".jar"],
  [central, "org.jetbrains.kotlin:kotlin-gradle-plugin-idea-proto", ".jar"],
  [wrapper, "gradle:distribution", "-bin.zip"],
];
const maxFile = 192 * 1024 * 1024;
const modules = "caches/modules-2/files-2.1";
type Request = (url: string, init: RequestInit) => Promise<Response>;
type File = {
  key: string;
  url: string;
  destination: string;
  expected: string;
  redirect?: string;
};
const ignore = () => undefined;

async function get(
  request: Request,
  url: string,
  redirect?: string,
  signal = AbortSignal.timeout(8_000),
) {
  const init = {
    redirect: "manual",
    credentials: "omit",
    signal,
  } as const;
  let response = await request(url, init);
  const distribution = url.startsWith(wrapper);
  if (distribution && response.status !== 307) {
    await response.body?.cancel();
    throw new Error("Unexpected distribution response");
  }
  if (redirect && response.status === (distribution ? 307 : 301)) {
    await response.body?.cancel();
    if (response.headers.get("location") !== redirect) throw new Error("Unexpected redirect");
    response = await request(redirect, init);
    if (distribution) {
      await response.body?.cancel();
      const target = new URL(response.headers.get("location") ?? "");
      if (
        response.status !== 302 ||
        target.hash ||
        target.origin !== "https://release-assets.githubusercontent.com" ||
        target.username ||
        target.password ||
        !target.pathname.startsWith("/github-production-release-asset/")
      )
        throw new Error("Unexpected asset location");
      response = await request(target.href, init);
    }
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Download unavailable");
  }
  return response;
}

async function* chunks(response: Response, limit: number) {
  const reader = response.body!.getReader();
  try {
    if (Number(response.headers.get("content-length")) > limit)
      throw new Error("Oversize download");
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      limit -= value.length;
      if (limit < 0) throw new Error("Oversize download");
      yield value;
    }
  } finally {
    await reader.cancel().catch(ignore);
  }
}

async function text(request: Request, url: string, limit = 1024 * 1024) {
  const data: Uint8Array[] = [];
  for await (const chunk of chunks(await get(request, url), limit)) data.push(chunk);
  return Buffer.concat(data).toString("utf8").trim();
}

// Read directory names only. A repository cannot supply even part of a download URL.
async function names(dir: string, limit: number) {
  const found = new Set<string>();
  if ((await NodeFS.promises.realpath(dir).catch(ignore)) !== dir) return found;
  for await (const entry of await NodeFS.promises.opendir(dir)) {
    if (entry.isDirectory()) found.add(entry.name);
    if (--limit === 0) break;
  }
  return found;
}

const sources = pairs.map(([host, pair, suffix]) => {
  const [group, artifact] = pair.split(":") as [string, string];
  const base = host + "/" + group.replaceAll(".", "/") + "/" + artifact;
  const dist = host === wrapper;
  const root = dist ? "wrapper/dists" : NodePath.join(modules, group, artifact);
  const index = dist ? "https://services.gradle.org/versions/all" : base + "/maven-metadata.xml";
  const key = pair.replace(":", "_") + "@";
  return { pair, suffix, artifact, base, dist, root, index, key };
});

async function releases(request: Request, source: (typeof sources)[number]) {
  const body = await text(request, source.index);
  const versions = source.dist
    ? (
        JSON.parse(body) as {
          version: string;
          broken: boolean;
          snapshot: boolean;
          nightly: boolean;
        }[]
      )
        .filter((v) => !v.broken && !v.snapshot && !v.nightly)
        .map((v) => v.version)
    : Array.from(body.matchAll(/<version>([^<]+)<\/version>/g), (m) => m[1]!);
  return versions.filter((v) => typeof v === "string" && /^\d{1,10}(?:\.\d{1,10}){1,3}$/.test(v));
}

async function describe(
  request: Request,
  source: (typeof sources)[number],
  version: string,
): Promise<File> {
  const { pair, artifact, base, dist, root, suffix } = source;
  const name = (dist ? "gradle" : artifact) + "-" + version + suffix;
  const key = source.key + version;
  if (dist) {
    const url = wrapper + "/" + name;
    const expected = await text(
      request,
      "https://downloads.gradle.org/distributions/" + name + ".sha256",
      128,
    );
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("Invalid distribution checksum");
    // Gradle uses the base-36 MD5 of the distribution URL as its directory name only.
    const folder = BigInt("0x" + NodeCrypto.createHash("md5").update(url).digest("hex")).toString(
      36,
    );
    return {
      key,
      url,
      expected,
      destination: NodePath.join(root, name.slice(0, -4), folder, name),
      redirect:
        "https://github.com/gradle/gradle-distributions/releases/download/v" + version + "/" + name,
    };
  }
  const url = base + "/" + version + "/" + name;
  const expected = await text(request, url + ".sha1", 128);
  if (!/^[0-9a-f]{40}$/.test(expected)) throw new Error("Invalid artifact checksum");
  return {
    key,
    url,
    expected,
    destination: NodePath.join(root, version, expected.replace(/^0+(?=.)/, ""), name),
    ...(pair === react ? { redirect: "https://repo.reactnative.dev" + new URL(url).pathname } : {}),
  };
}

async function check(file: string, expected: string, digest: string) {
  const sha = NodeCrypto.createHash("sha256"),
    legacy = NodeCrypto.createHash("sha1");
  const stat = await NodeFS.promises.lstat(file);
  if (!stat.isFile() || stat.size > maxFile) throw new Error("Invalid file");
  for await (const chunk of NodeFS.createReadStream(file)) {
    sha.update(chunk);
    legacy.update(chunk);
  }
  return (
    sha.digest("hex") === digest &&
    (expected.length === 64 ? digest : legacy.digest("hex")) === expected
  );
}

async function hasArtifact(gradle: string, item: File) {
  const file = NodePath.join(gradle, item.destination);
  const parent = NodePath.dirname(file);
  const hashes = await names(NodePath.dirname(parent), 8);
  if (!hashes.has(NodePath.basename(parent))) return false;
  return (await NodeFS.promises.lstat(file).catch(ignore))?.isFile() === true;
}

export function makeGradleStore(
  parent: string,
  options: { request?: Request; capacity?: number } = {},
) {
  const request = options.request ?? fetch;
  const capacity = options.capacity ?? 2 * 1024 * 1024 * 1024;
  const dir = NodePath.join(parent, "public-gradle");
  const verified = new Map<string, File>();
  const pending = new Set<string>();
  const retryAfter = new Map<string, number>();
  let tail = Promise.resolve();
  const withStoreLock = async <A>(action: () => Promise<A>) => {
    await NodeFS.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await NodeFS.promises.lstat(dir)).isDirectory()) throw new Error("Invalid store");
    const release = await lock(dir, {
      stale: 120_000,
      onCompromised: ignore,
      retries: { retries: 34, minTimeout: 40, maxTimeout: 1_000 },
    });
    try {
      return await action();
    } finally {
      await release();
    }
  };
  const inventory = async () => {
    const files = [];
    let scanned = 0;
    for await (const entry of await NodeFS.promises.opendir(dir)) {
      if (++scanned > 256) throw new Error("Full store");
      if (!entry.isFile() || !/@[a-f0-9]{64}$/.test(entry.name)) continue;
      const file = NodePath.join(dir, entry.name);
      const { size, mtimeMs } = await NodeFS.promises.lstat(file);
      files.push({ file, size, mtimeMs, name: entry.name });
    }
    return files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  };
  // Serialize downloads, but hold the inter-process lock only while copying or replacing
  // completed files. A slow network must never keep a verifier waiting on the lock.
  const publish = async (item: File, budget: { remaining: number }) => {
    if (budget.remaining <= 0) return;
    await NodeFS.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await NodeFS.promises.lstat(dir)).isDirectory()) return;
    const stage = await NodeFS.promises.mkdtemp(NodePath.join(dir, `.stage-${process.pid}-`));
    try {
      const temp = NodePath.join(stage, "file");
      const sha = NodeCrypto.createHash("sha256"),
        legacy = NodeCrypto.createHash("sha1");
      const output = await NodeFS.promises.open(temp, "wx", 0o600);
      let size = 0;
      const stalled = new AbortController();
      // oxlint-disable-next-line effecttsgo/global-timers -- Node fetch streams run outside Effect and refresh the same timer on each chunk.
      const timer = setTimeout(() => stalled.abort(), 30_000);
      try {
        const signal = AbortSignal.any([stalled.signal, AbortSignal.timeout(15 * 60_000)]);
        const response = await get(request, item.url, item.redirect, signal);
        for await (const chunk of chunks(response, Math.min(budget.remaining, maxFile))) {
          if (chunk.length) timer.refresh();
          size += chunk.length;
          budget.remaining -= chunk.length;
          sha.update(chunk);
          legacy.update(chunk);
          await output.writeFile(chunk);
        }
      } finally {
        clearTimeout(timer);
        await output.close();
      }
      const digest = sha.digest("hex");
      if (!size || (item.expected.length === 64 ? digest : legacy.digest("hex")) !== item.expected)
        throw new Error("Invalid download checksum");
      await withStoreLock(async () => {
        const files = await inventory();
        let total = files.reduce((sum, f) => sum + f.size, size);
        let count = files.length;
        for (const f of files) {
          if (total <= capacity && count < 127) break;
          count--;
          await NodeFS.promises.unlink(f.file);
          verified.delete(f.name);
          total -= f.size;
        }
        const name = item.key + "@" + digest;
        await NodeFS.promises.rename(temp, NodePath.join(dir, name));
        verified.set(name, item);
      });
    } finally {
      await NodeFS.promises.rm(stage, { recursive: true, force: true });
    }
  };
  const enqueue = (item: File, budget: { remaining: number }) => {
    if (
      pending.has(item.key) ||
      retryAfter.has(item.key) ||
      pending.size >= 40 ||
      [...verified.values()].some((x) => x.key === item.key)
    )
      return;
    pending.add(item.key);
    tail = tail
      .then(() => publish(item, budget))
      .catch(() => {
        retryAfter.set(item.key, performance.now() + 3 * 60 * 60_000);
      })
      .finally(() => pending.delete(item.key));
  };
  // Only versions supplied independently by public indexes become paths. Checksum hints
  // establish demand, never authenticity. Revalidate persisted entries after restart.
  const discover = async (gradle: string | undefined, stored: ReadonlyArray<string>) => {
    const budget = { remaining: capacity };
    const deadline = AbortSignal.timeout(8_000);
    const lookup: Request = (url, init) => request(url, { ...init, signal: deadline });
    const known = new Set([...pending, ...Array.from(verified.values(), (item) => item.key)]);
    for (const [key, until] of retryAfter) {
      if (until > performance.now()) known.add(key);
      else retryAfter.delete(key);
    }
    await Promise.allSettled(
      sources.map(async (source) => {
        const root = gradle && NodePath.join(gradle, source.root);
        const hints = root ? await names(root, 32) : new Set<string>();
        for (const key of known) {
          if (key.startsWith(source.key)) {
            const version = key.slice(source.key.length);
            hints.delete(source.dist ? "gradle-" + version + "-bin" : version);
          }
        }
        const saved = stored.filter((name) => name.startsWith(source.key));
        if (!hints.size && !saved.length) return;
        const versions = await releases(lookup, source);
        const matches = versions.filter((v) =>
          root
            ? hints.has(source.dist ? "gradle-" + v + "-bin" : v)
            : saved.some((n) => n.startsWith(source.key + v + "@")),
        );
        for (const version of matches.slice(0, 6)) {
          const key = source.key + version;
          if (pending.has(key) || [...verified.values()].some((x) => x.key === key)) continue;
          const item = await describe(lookup, source, version).catch(ignore);
          if (!item) continue;
          if (!root) {
            for (const name of saved) if (name.startsWith(item.key + "@")) verified.set(name, item);
          } else if (source.dist || (gradle && (await hasArtifact(gradle, item)))) {
            enqueue(item, budget);
          }
        }
      }),
    );
  };
  const seed = async (gradle: string) => {
    const files = await withStoreLock(inventory);
    const onDisk = new Set(files.map((f) => f.name));
    for (const name of verified.keys()) if (!onDisk.has(name)) verified.delete(name);
    await discover(
      undefined,
      files.map((f) => f.name).filter((n) => !verified.has(n)),
    );
    await withStoreLock(async () => {
      for (const { name, file } of await inventory()) {
        const item = verified.get(name);
        if (!item) continue;
        const dest = NodePath.join(gradle, item.destination);
        const tmp = dest + ".part";
        try {
          await NodeFS.promises.mkdir(NodePath.dirname(dest), { recursive: true });
          await NodeFS.promises.copyFile(
            file,
            tmp,
            NodeFS.constants.COPYFILE_FICLONE | NodeFS.constants.COPYFILE_EXCL,
          );
          if (await check(tmp, item.expected, name.slice(-64)))
            await NodeFS.promises.rename(tmp, dest);
          else {
            verified.delete(name);
            await NodeFS.promises.unlink(file);
          }
        } finally {
          await NodeFS.promises.rm(tmp, { force: true });
        }
      }
    });
  };
  return {
    seed: (gradle: string) => seed(gradle).catch(ignore),
    learn: (gradle: string) => discover(gradle, []).catch(ignore),
    idle: () => tail,
  };
}
