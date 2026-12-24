// oxlint-disable effecttsgo/node-builtin-import -- Select a checked copy in the local file manager without opening the app.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { OpenBuildResult } from "@t3tools/contracts/factoryPreview";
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
  type Copy = { dir: string; until: number; current: () => Promise<boolean>; opening: boolean };
  const copies = new Map<string, Copy>();
  const remove = async (actor: string, copy: Copy) => {
    copy.until = 0;
    try {
      await NodeFSP.rm(copy.dir, { recursive: true, force: true, maxRetries: 3 });
      if (copies.get(actor) === copy) copies.delete(actor);
    } catch {
      // Keep the expired copy counted until the next prune can delete it.
    }
  };
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const [actor, copy] of copies) await remove(actor, copy);
    }),
  );
  const prune = Effect.promise(async () => {
    for (const [actor, copy] of copies)
      if (
        !copy.opening &&
        (clock.currentTimeMillisUnsafe() >= copy.until ||
          !(await copy.current().catch(() => false)))
      )
        await remove(actor, copy);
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
      if (os !== "darwin" && os !== "linux") return "file_manager";
      const old = copies.get(actor);
      if (old?.opening) return "busy";
      if (old) await remove(actor, old);
      if (copies.has(actor) || copies.size >= 3) return "busy";
      const dir = NodePath.join(
        base,
        "review-profiles",
        process.pid + "-" + NodeCrypto.randomUUID(),
      );
      const copy = {
        dir,
        until: clock.currentTimeMillisUnsafe() + 15 * 60 * 1000,
        current,
        opening: true,
      };
      copies.set(actor, copy);
      let shown = false;
      try {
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
        if (!shown) await remove(actor, copy);
        copy.opening = false;
      }
    });
  return { open, prune };
});
