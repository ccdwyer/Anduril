// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 content & lockfile hashing plus temp patch UUIDs.
import * as NodeCrypto from "node:crypto";

import type { CheckpointManifest } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { CheckpointPortError } from "../../c1/ports/CheckpointPort.ts";
import * as CheckpointSecretScanner from "./CheckpointSecretScanner.ts";

const LOCKFILE_CANDIDATES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "Podfile.lock",
] as const;

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export interface CapturedWorkspaceState {
  readonly sourceCommit: string;
  readonly dependencyLockHash: string;
  readonly uncommittedDiffBytes: Uint8Array;
}

export interface RestoreWorkspaceInput {
  readonly manifest: CheckpointManifest;
  readonly diffBytes: Uint8Array;
  readonly targetWorkspacePath: string;
}

export interface VerifiedWorkspaceRestore {
  readonly verifiedCommit: string;
  readonly verifiedDependencyLockHash: string;
  readonly appliedDiffBytes: number;
}

/**
 * C1-4 cross-host git workspace checkpoint capture & restore service.
 * Verifies exact commit checkout, dependency lockfile SHA-256 parity, diff SHA-256 integrity,
 * clean `git apply`, and zero credentials present in the restored workspace.
 */
export class CheckpointRestorer extends Context.Service<
  CheckpointRestorer,
  {
    readonly computeDependencyLockHash: (
      workspacePath: string,
    ) => Effect.Effect<string, CheckpointPortError>;
    readonly captureWorkspaceState: (
      workspacePath: string,
    ) => Effect.Effect<CapturedWorkspaceState, CheckpointPortError>;
    readonly restoreWorkspace: (
      input: RestoreWorkspaceInput,
    ) => Effect.Effect<VerifiedWorkspaceRestore, CheckpointPortError>;
  }
>()("t3/factory/fleet/checkpoints/CheckpointRestorer") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scanner = yield* CheckpointSecretScanner.CheckpointSecretScanner;

  const runGit = (
    cwd: string,
    args: ReadonlyArray<string>,
    checkpointId?: string,
  ): Effect.Effect<
    { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
    CheckpointPortError
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: 3 },
        );
        return { stdout, stderr, exitCode };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new CheckpointPortError({
            reason: "store",
            ...(checkpointId === undefined ? {} : { checkpointId }),
            message: `git ${args[0] ?? ""} failed in ${cwd}: ${String(cause)}`,
          }),
      ),
    );

  const runGitOrFail = Effect.fn("CheckpointRestorer.runGitOrFail")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    reason: "invalid_manifest" | "store",
    checkpointId?: string,
  ) {
    const res = yield* runGit(cwd, args, checkpointId);
    if (res.exitCode !== 0) {
      return yield* new CheckpointPortError({
        reason,
        ...(checkpointId === undefined ? {} : { checkpointId }),
        message: `git ${args.join(" ")} exited with code ${res.exitCode}: ${res.stderr.trim()}`,
      });
    }
    return res.stdout;
  });

  const computeDependencyLockHash: CheckpointRestorer["Service"]["computeDependencyLockHash"] =
    Effect.fn("CheckpointRestorer.computeDependencyLockHash")(function* (workspacePath) {
      const hash = NodeCrypto.createHash("sha256");
      let matchedAny = false;

      for (const candidate of LOCKFILE_CANDIDATES) {
        const fullPath = path.join(workspacePath, candidate);
        const exists = yield* fs.exists(fullPath).pipe(Effect.orElseSucceed(() => false));
        if (!exists) continue;
        const content = yield* fs.readFile(fullPath).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointPortError({
                reason: "store",
                message: `Failed reading lockfile ${candidate}: ${String(cause)}`,
              }),
          ),
        );
        hash.update(candidate);
        hash.update("\0");
        hash.update(content);
        hash.update("\0");
        matchedAny = true;
      }

      if (!matchedAny) {
        const pkgJsonPath = path.join(workspacePath, "package.json");
        const hasPkgJson = yield* fs.exists(pkgJsonPath).pipe(Effect.orElseSucceed(() => false));
        if (hasPkgJson) {
          const content = yield* fs.readFile(pkgJsonPath).pipe(
            Effect.mapError(
              (cause) =>
                new CheckpointPortError({
                  reason: "store",
                  message: `Failed reading package.json: ${String(cause)}`,
                }),
            ),
          );
          hash.update("package.json\0");
          hash.update(content);
          hash.update("\0");
        } else {
          hash.update("<no-lockfile>");
        }
      }

      return hash.digest("hex");
    });

  const captureWorkspaceState: CheckpointRestorer["Service"]["captureWorkspaceState"] = Effect.fn(
    "CheckpointRestorer.captureWorkspaceState",
  )(function* (workspacePath) {
    const headRaw = yield* runGitOrFail(workspacePath, ["rev-parse", "HEAD"], "store");
    const sourceCommit = headRaw.trim();
    const dependencyLockHash = yield* computeDependencyLockHash(workspacePath);
    const diffRaw = yield* runGitOrFail(workspacePath, ["diff", "--binary", "HEAD"], "store");
    return {
      sourceCommit,
      dependencyLockHash,
      uncommittedDiffBytes: new TextEncoder().encode(diffRaw),
    };
  });

  const restoreWorkspace: CheckpointRestorer["Service"]["restoreWorkspace"] = Effect.fn(
    "CheckpointRestorer.restoreWorkspace",
  )(function* (input) {
    const { manifest, diffBytes, targetWorkspacePath } = input;
    const checkpointId = manifest.checkpointId;

    // 1. Verify diff SHA-256 matches manifest before touching target workspace.
    const actualDiffSha = sha256Hex(diffBytes);
    if (actualDiffSha !== manifest.uncommittedDiffSha256) {
      return yield* new CheckpointPortError({
        reason: "sha256_mismatch",
        checkpointId,
        message: `Checkpoint ${checkpointId} diff SHA-256 mismatch (expected ${manifest.uncommittedDiffSha256}, got ${actualDiffSha}).`,
      });
    }

    // 2. Defense-in-depth secret scan before restoring onto target host.
    yield* scanner.assertSecretFree(
      {
        sourceCommit: manifest.sourceCommit,
        turnSummary: manifest.turnSummary,
        openWaits: manifest.openWaits,
        uncommittedDiffBytes: diffBytes,
      },
      checkpointId,
    );

    // 3. Verify target workspace is a valid git repository.
    const isGitRepo = (yield* runGitOrFail(
      targetWorkspacePath,
      ["rev-parse", "--is-inside-work-tree"],
      "store",
      checkpointId,
    )).trim();
    if (isGitRepo !== "true") {
      return yield* new CheckpointPortError({
        reason: "store",
        checkpointId,
        message: `Target workspace ${targetWorkspacePath} is not a git work tree.`,
      });
    }

    // 4. Verify `sourceCommit` exists and check it out cleanly.
    const resolvedCommit = (yield* runGitOrFail(
      targetWorkspacePath,
      ["rev-parse", "--verify", `${manifest.sourceCommit}^{commit}`],
      "invalid_manifest",
      checkpointId,
    )).trim();

    yield* runGitOrFail(
      targetWorkspacePath,
      ["checkout", "--force", "--detach", resolvedCommit],
      "store",
      checkpointId,
    );
    yield* runGitOrFail(targetWorkspacePath, ["clean", "-fd"], "store", checkpointId);

    const headAfterCheckout = (yield* runGitOrFail(
      targetWorkspacePath,
      ["rev-parse", "HEAD"],
      "store",
      checkpointId,
    )).trim();
    if (
      headAfterCheckout !== resolvedCommit ||
      !headAfterCheckout.startsWith(manifest.sourceCommit)
    ) {
      return yield* new CheckpointPortError({
        reason: "invalid_manifest",
        checkpointId,
        message: `Target workspace HEAD ${headAfterCheckout} does not match expected commit ${manifest.sourceCommit}.`,
      });
    }

    // 5. Verify dependency lockfile hash matches exactly.
    const verifiedDependencyLockHash = yield* computeDependencyLockHash(targetWorkspacePath);
    if (verifiedDependencyLockHash !== manifest.dependencyLockHash) {
      return yield* new CheckpointPortError({
        reason: "sha256_mismatch",
        checkpointId,
        message: `Dependency lock hash mismatch restoring ${checkpointId} (expected ${manifest.dependencyLockHash}, got ${verifiedDependencyLockHash}).`,
      });
    }

    // 6. Apply uncommitted diff cleanly (if non-empty) via a temporary patch file inside `.git/`.
    if (diffBytes.byteLength > 0) {
      const gitDirRaw = (yield* runGitOrFail(
        targetWorkspacePath,
        ["rev-parse", "--git-dir"],
        "store",
        checkpointId,
      )).trim();
      const gitDirAbs = path.isAbsolute(gitDirRaw)
        ? gitDirRaw
        : path.resolve(targetWorkspacePath, gitDirRaw);
      const patchFile = path.join(gitDirAbs, `factory-restore-${NodeCrypto.randomUUID()}.patch`);

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* fs.writeFile(patchFile, diffBytes).pipe(
            Effect.mapError(
              (cause) =>
                new CheckpointPortError({
                  reason: "store",
                  checkpointId,
                  message: `Failed writing temporary restore patch: ${String(cause)}`,
                }),
            ),
          );
          yield* runGitOrFail(
            targetWorkspacePath,
            ["apply", "--whitespace=nowarn", patchFile],
            "store",
            checkpointId,
          );
        }),
        fs.remove(patchFile, { force: true }).pipe(Effect.ignore),
      );

      // 7. Re-verify restored working tree diff contains zero credentials.
      const appliedDiff = yield* runGitOrFail(
        targetWorkspacePath,
        ["diff", "--binary", "HEAD"],
        "store",
        checkpointId,
      );
      yield* scanner.assertSecretFree(
        {
          sourceCommit: manifest.sourceCommit,
          turnSummary: manifest.turnSummary,
          openWaits: manifest.openWaits,
          uncommittedDiffBytes: new TextEncoder().encode(appliedDiff),
        },
        checkpointId,
      );
    }

    return {
      verifiedCommit: manifest.sourceCommit,
      verifiedDependencyLockHash,
      appliedDiffBytes: diffBytes.byteLength,
    };
  });

  return CheckpointRestorer.of({
    computeDependencyLockHash,
    captureWorkspaceState,
    restoreWorkspace,
  });
});

export const layer = Layer.effect(CheckpointRestorer, make);
