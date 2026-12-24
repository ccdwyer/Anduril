// oxlint-disable effecttsgo/node-builtin-import -- Local verifier snapshots never enter the published preview directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  computeBuildDirectoryDigest,
  type CandidateBuildDigestResult,
} from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import {
  readVerifiedBuild,
  stageVerifiedWebBuild,
  type VerifiedWebBuild,
} from "./LiveWebPreviewTransport.ts";

const lifetime = 24 * 60 * 60 * 1000;
const root = (base: string) => NodePath.join(base, "review-builds");
const key = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex");
const maxBuildBytes = 128 * 1024 * 1024;
const maxTotalBytes = 512 * 1024 * 1024;
const sizeOf = (build: CandidateBuildDigestResult) => {
  const bytes = [...build.files.values()].reduce((sum, file) => sum + file.bytes, 0);
  return build.fileCount > 4096 || bytes > maxBuildBytes ? "too_large" : bytes;
};
const readSize = async (dir: string): Promise<number | "too_large"> => {
  const size = await NodeFSP.readFile(NodePath.join(dir, ".size"), "utf8");
  return size === "too_large" ? size : Number(size);
};

export const pruneBuilds = async (base: string, now: number, newest?: string) => {
  const dir = root(base);
  const entries = await NodeFSP.readdir(dir).catch(() => []);
  const snapshots = await Promise.all(
    entries
      .filter((name) => /^[a-f0-9]{64}-[a-f0-9]{64}$/.test(name))
      .map(async (name) => {
        const file = NodePath.join(dir, name);
        return {
          file,
          size: await readSize(file).catch(() => maxBuildBytes),
          request: name.slice(0, 64),
          mtime: (await NodeFSP.lstat(file).catch(() => null))?.mtimeMs ?? 0,
        };
      }),
  );
  let total = 0;
  const kept = new Set<string>();
  for (const entry of snapshots.sort(
    (a, b) => Number(b.file === newest) - Number(a.file === newest) || b.mtime - a.mtime,
  )) {
    const bytes = entry.size === "too_large" ? 0 : entry.size;
    const eligible = now - entry.mtime < lifetime && kept.size < 16 && !kept.has(entry.request);
    if (eligible && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= maxBuildBytes) {
      if (total + bytes <= maxTotalBytes) {
        total += bytes;
        kept.add(entry.request);
        continue;
      }
    }
    await NodeFSP.rm(entry.file, { recursive: true, force: true });
  }
};

type Identity = Pick<VerifiedWebBuild, "requestId" | "runId" | "headRevision" | "buildId">;
const directory = (base: string, id: Identity) =>
  NodePath.join(
    root(base),
    key(id.requestId) + "-" + key(JSON.stringify([id.runId, id.headRevision, id.buildId])),
  );

const filesAttempt = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => null });
type BuildSettings = { projectId: string; preset: WebVerifierPresetConfig };
const stamp = ({ projectId, preset }: BuildSettings, digest: string) =>
  key(JSON.stringify([projectId, preset, digest]));

export const retainBuild = Effect.fn("BuildFiles.retain")(
  function* (base: string, build: VerifiedWebBuild & { settings?: BuildSettings }) {
    const info = yield* filesAttempt(() => computeBuildDirectoryDigest(build.buildDir));
    if (!info || info.digest !== build.buildDigest) return;
    const dir = directory(base, build);
    yield* filesAttempt(() => NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 }));
    const size = sizeOf(info);
    yield* filesAttempt(() =>
      NodeFSP.writeFile(NodePath.join(dir, ".size"), String(size), { mode: 0o600 }),
    );
    if (size !== "too_large") yield* stageVerifiedWebBuild(dir, build);
    if (build.settings && size !== "too_large")
      yield* filesAttempt(() =>
        NodeFSP.writeFile(NodePath.join(dir, ".settings"), stamp(build.settings!, info.digest), {
          mode: 0o600,
        }),
      );
    const now = yield* Clock.currentTimeMillis;
    yield* filesAttempt(async () => {
      await NodeFSP.utimes(dir, now / 1000, now / 1000);
      await pruneBuilds(base, now, dir);
    });
  },
  (effect) => Effect.ignore(effect),
);

const inspectBuild = Effect.fn("BuildFiles.inspect")(
  function* (base: string, id: Identity) {
    const dir = directory(base, id);
    const stat = yield* filesAttempt(() => NodeFSP.lstat(dir));
    if (!stat.isDirectory() || (yield* Clock.currentTimeMillis) - stat.mtimeMs >= lifetime) return;
    if ((yield* filesAttempt(() => readSize(dir))) === "too_large") return "too_large" as const;
    const { digest, route } = yield* readVerifiedBuild(dir, {
      requestId: id.requestId,
      runId: id.runId,
      testedHead: id.headRevision,
      buildId: id.buildId,
    });
    const info = yield* filesAttempt(() => computeBuildDirectoryDigest(NodePath.join(dir, digest)));
    if (!info || info.digest !== digest) return;
    if (sizeOf(info) === "too_large") return "too_large" as const;
    return { info, digest, route, dir };
  },
  Effect.orElseSucceed(() => undefined),
);

export const matchingBuild = Effect.fn("BuildFiles.matching")(
  function* (base: string, id: Identity, settings: BuildSettings) {
    const saved = yield* inspectBuild(base, id);
    if (!saved || saved === "too_large") return;
    const receipt = yield* filesAttempt(() =>
      NodeFSP.readFile(NodePath.join(saved.dir, ".settings"), "utf8"),
    );
    if (receipt === stamp(settings, saved.digest)) return saved.info;
  },
  Effect.orElseSucceed(() => undefined),
);

export const loadBuild = Effect.fn("BuildFiles.load")(
  function* (base: string, id: Identity) {
    const saved = yield* inspectBuild(base, id);
    if (!saved || saved === "too_large") return saved;
    const { info, digest, route } = saved;
    const files = new Map<string, Buffer>();
    for (const file of info.files.values()) {
      const bytes = yield* filesAttempt(() =>
        NodeFSP.readFile(NodePath.join(info.realBuildDir, file.relPath)),
      );
      if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== file.sha256) return;
      files.set(file.relPath, bytes);
    }
    return { files, route, digest };
  },
  Effect.orElseSucceed(() => undefined),
);
