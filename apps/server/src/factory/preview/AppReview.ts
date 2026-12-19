// oxlint-disable effecttsgo/node-builtin-import -- Select a checked copy in the local file manager without opening the app.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { Sha256Hex, type OpenBuildResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  mobileArtifactDigest,
  mobileProjectKey,
  restoreReusableBuild,
} from "../plugins/verifiers/MobileBuild.ts";

type Platform = "ios" | "android";
const decode = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      binaryKind: Schema.Literals(["ios_simulator_build", "android_emulator_apk"]),
      headRevision: Schema.String,
      buildRecipe: Schema.Struct({ artifactDigest: Sha256Hex }),
    }),
  ),
);

export function mobileProofDigest(bytes: Uint8Array, platform: Platform, head: string) {
  const proof = Option.getOrUndefined(decode(new TextDecoder().decode(bytes)));
  if (
    proof?.headRevision === head &&
    proof.binaryKind === (platform === "ios" ? "ios_simulator_build" : "android_emulator_apk")
  )
    return proof.buildRecipe.artifactDigest;
}

export function revealCommand(file: string, os: NodeJS.Platform) {
  if (os === "darwin") return ["/usr/bin/open", ["-R", file]] as const;
  if (os === "linux") return ["/usr/bin/xdg-open", [NodePath.dirname(file)]] as const;
  if (os === "win32") return ["explorer.exe", ["/select,", file]] as const;
}

const reveal = async (file: string, os: NodeJS.Platform) => {
  const launch = revealCommand(file, os);
  if (!launch) return false;
  const [program, args] = launch;
  return NodeUtil.promisify(NodeChildProcess.execFile)(program, args, { timeout: 10000 }).then(
    () => true,
    () => false,
  );
};

export const makeAppReviews = Effect.gen(function* () {
  const os = yield* HostProcess.Platform;
  const clock = yield* Clock.Clock;
  const copies = new Map<string, { dir: string; until: number; current: () => Promise<boolean> }>();
  const remove = async (actor: string, dir: string) => {
    if (copies.get(actor)?.dir === dir) copies.delete(actor);
    await NodeFSP.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  };
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const [actor, copy] of copies) await remove(actor, copy.dir);
    }),
  );
  const prune = Effect.promise(async () => {
    for (const [actor, copy] of copies)
      if (
        clock.currentTimeMillisUnsafe() >= copy.until ||
        !(await copy.current().catch(() => false))
      )
        await remove(actor, copy.dir);
  });
  const open = (
    base: string,
    project: string,
    actor: string,
    platform: Platform,
    digest: string,
    current: () => Promise<boolean>,
    show = reveal,
  ) =>
    Effect.promise(async (): Promise<OpenBuildResult> => {
      const old = copies.get(actor);
      if (!old && copies.size >= 3) return "busy";
      const dir = NodePath.join(
        base,
        "review-profiles",
        process.pid + "-" + NodeCrypto.randomUUID(),
      );
      copies.set(actor, { dir, until: clock.currentTimeMillisUnsafe() + 15 * 60 * 1000, current });
      let shown = false;
      try {
        if (old) await remove(actor, old.dir);
        const key = mobileProjectKey(project);
        const kept = NodePath.join(
          await NodeFSP.realpath(base),
          "verifier-mobile-builds",
          key,
          "builds",
          platform,
        );
        if (
          (await NodeFSP.realpath(kept)) !== kept ||
          (await mobileArtifactDigest(kept, 512 * 1024 * 1024)) !== digest
        )
          return "app_missing";
        await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
        const root = await NodeFSP.realpath(dir);
        const file = NodePath.join(root, platform === "ios" ? "Review.app" : "Review.apk");
        if (!(await restoreReusableBuild(kept, file, digest, root))) return "app_missing";
        if (!(await current()) || copies.get(actor)?.dir !== dir) return "stale";
        shown = await show(file, os);
        return shown ? "revealed" : "file_manager";
      } catch (error) {
        return error instanceof RangeError ? "app_large" : "app_missing";
      } finally {
        if (!shown) await remove(actor, dir);
      }
    });
  return { open, prune };
});
