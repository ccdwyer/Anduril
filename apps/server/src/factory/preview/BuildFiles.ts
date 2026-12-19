// oxlint-disable effecttsgo/node-builtin-import -- Local verifier snapshots never enter the published preview directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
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
const fits = (build: CandidateBuildDigestResult) =>
  build.fileCount <= 4096 &&
  [...build.files.values()].reduce((sum, file) => sum + file.bytes, 0) <= 32 * 1024 * 1024;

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
          request: name.slice(0, 64),
          mtime: (await NodeFSP.lstat(file).catch(() => null))?.mtimeMs ?? 0,
        };
      }),
  );
  const kept = new Set<string>();
  for (const entry of snapshots.sort(
    (a, b) => Number(b.file === newest) - Number(a.file === newest) || b.mtime - a.mtime,
  )) {
    if (now - entry.mtime >= lifetime || kept.size >= 16 || kept.has(entry.request))
      await NodeFSP.rm(entry.file, { recursive: true, force: true });
    else kept.add(entry.request);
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
export const retainBuild = Effect.fn("BuildFiles.retain")(
  function* (base: string, build: VerifiedWebBuild) {
    const info = yield* filesAttempt(() => computeBuildDirectoryDigest(build.buildDir));
    if (!info || !fits(info) || info.digest !== build.buildDigest) return;
    const dir = directory(base, build);
    yield* filesAttempt(() => NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 }));
    yield* stageVerifiedWebBuild(dir, build);
    const now = yield* Clock.currentTimeMillis;
    yield* filesAttempt(async () => {
      await NodeFSP.utimes(dir, now / 1000, now / 1000);
      await pruneBuilds(base, now, dir);
    });
  },
  (effect) => Effect.ignore(effect),
);

export const loadBuild = Effect.fn("BuildFiles.load")(
  function* (base: string, id: Identity) {
    const dir = directory(base, id);
    const stat = yield* filesAttempt(() => NodeFSP.lstat(dir));
    if (!stat.isDirectory() || (yield* Clock.currentTimeMillis) - stat.mtimeMs >= lifetime) return;
    const { digest, route } = yield* readVerifiedBuild(dir, {
      requestId: id.requestId,
      runId: id.runId,
      testedHead: id.headRevision,
      buildId: id.buildId,
    });
    const info = yield* filesAttempt(() => computeBuildDirectoryDigest(NodePath.join(dir, digest)));
    if (!info || info.digest !== digest || !fits(info)) return;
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
