import { toolLookup, resolveGit, gitEnvironment } from "../../verification/TrustedTools.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 content & lockfile hashing plus temp patch UUIDs.
import * as NodeCrypto from "node:crypto";

import type { CheckpointManifest } from "@t3tools/contracts/factoryCheckpoints";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CheckpointPortError } from "./CheckpointPort.ts";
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

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const diffTouchesLockfile = (diffBytes: Uint8Array): boolean => {
  if (diffBytes.byteLength === 0) return false;
  const text = new TextDecoder().decode(diffBytes);
  const lockNames: ReadonlyArray<string> = [...LOCKFILE_CANDIDATES, "package.json"];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("diff --git ") && !line.startsWith("+++ ") && !line.startsWith("--- ")) {
      continue;
    }
    for (const candidate of lockNames) {
      if (
        line.includes(` a/${candidate}`) ||
        line.includes(` b/${candidate}`) ||
        line.includes(`"a/${candidate}"`) ||
        line.includes(`"b/${candidate}"`)
      ) {
        return true;
      }
    }
  }
  return false;
};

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
    env?: Readonly<Record<string, string>>,
  ): Effect.Effect<
    { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
    CheckpointPortError
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const gitPath = yield* toolLookup(() => resolveGit([cwd]));
        const handle = yield* spawner.spawn(
          ChildProcess.make(gitPath, [...args], {
            cwd,
            env: { ...gitEnvironment, ...env },
            extendEnv: false,
          }),
        );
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

  const runGitBytes = (
    cwd: string,
    args: ReadonlyArray<string>,
    checkpointId?: string,
    env?: Readonly<Record<string, string>>,
  ): Effect.Effect<
    { readonly stdout: Uint8Array; readonly stderr: string; readonly exitCode: number },
    CheckpointPortError
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const gitPath = yield* toolLookup(() => resolveGit([cwd]));
        const handle = yield* spawner.spawn(
          ChildProcess.make(gitPath, [...args], {
            cwd,
            env: { ...gitEnvironment, ...env },
            extendEnv: false,
          }),
        );
        const [chunks, stderr, exitCode] = yield* Effect.all(
          [
            Stream.runCollect(handle.stdout),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: 3 },
        );
        const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { stdout: merged, stderr, exitCode };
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
    env?: Readonly<Record<string, string>>,
  ) {
    const res = yield* runGit(cwd, args, checkpointId, env);
    if (res.exitCode !== 0) {
      return yield* new CheckpointPortError({
        reason,
        ...(checkpointId === undefined ? {} : { checkpointId }),
        message: `git ${args.join(" ")} exited with code ${res.exitCode}: ${res.stderr.trim()}`,
      });
    }
    return res.stdout;
  });

  const computeDependencyLockHashAtCommit = Effect.fn(
    "CheckpointRestorer.computeDependencyLockHashAtCommit",
  )(function* (workspacePath: string, commit: string, checkpointId?: string) {
    const hash = NodeCrypto.createHash("sha256");
    let matchedAny = false;

    for (const candidate of LOCKFILE_CANDIDATES) {
      const res = yield* runGitBytes(
        workspacePath,
        ["show", `${commit}:${candidate}`],
        checkpointId,
      );
      if (res.exitCode !== 0) continue;
      hash.update(candidate);
      hash.update("\0");
      hash.update(res.stdout);
      hash.update("\0");
      matchedAny = true;
    }

    if (!matchedAny) {
      const pkgRes = yield* runGitBytes(
        workspacePath,
        ["show", `${commit}:package.json`],
        checkpointId,
      );
      if (pkgRes.exitCode === 0) {
        hash.update("package.json\0");
        hash.update(pkgRes.stdout);
        hash.update("\0");
      } else {
        hash.update("<no-lockfile>");
      }
    }

    return hash.digest("hex");
  });

  const captureDiffIncludingUntracked = Effect.fn(
    "CheckpointRestorer.captureDiffIncludingUntracked",
  )(function* (workspacePath: string, checkpointId?: string) {
    const gitDirRaw = (yield* runGitOrFail(
      workspacePath,
      ["rev-parse", "--git-dir"],
      "store",
      checkpointId,
    )).trim();
    const gitDirAbs = path.isAbsolute(gitDirRaw)
      ? gitDirRaw
      : path.resolve(workspacePath, gitDirRaw);
    const realIndexPath = path.join(gitDirAbs, "index");
    const tempIndexPath = path.join(gitDirAbs, `factory-ckpt-index-${NodeCrypto.randomUUID()}`);
    const tempEnv = { GIT_INDEX_FILE: tempIndexPath } as const;

    return yield* Effect.ensuring(
      Effect.gen(function* () {
        const hasRealIndex = yield* fs
          .exists(realIndexPath)
          .pipe(Effect.orElseSucceed(() => false));
        if (hasRealIndex) {
          yield* fs.copyFile(realIndexPath, tempIndexPath).pipe(
            Effect.mapError(
              (cause) =>
                new CheckpointPortError({
                  reason: "store",
                  ...(checkpointId === undefined ? {} : { checkpointId }),
                  message: `Failed copying git index to temporary index: ${String(cause)}`,
                }),
            ),
          );
        } else {
          yield* runGitOrFail(workspacePath, ["read-tree", "HEAD"], "store", checkpointId, tempEnv);
        }
        // Mark untracked files intent-to-add on the temporary index ONLY (never mutating real .git/index).
        yield* runGitOrFail(
          workspacePath,
          ["add", "-A", "--intent-to-add"],
          "store",
          checkpointId,
          tempEnv,
        );
        const diffRes = yield* runGitBytes(
          workspacePath,
          ["diff", "--binary", "HEAD"],
          checkpointId,
          tempEnv,
        );
        if (diffRes.exitCode !== 0) {
          return yield* new CheckpointPortError({
            reason: "store",
            ...(checkpointId === undefined ? {} : { checkpointId }),
            message: `git diff --binary HEAD exited with code ${diffRes.exitCode}: ${diffRes.stderr.trim()}`,
          });
        }
        return diffRes.stdout;
      }),
      fs.remove(tempIndexPath, { force: true }).pipe(Effect.ignore),
    );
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
    const uncommittedDiffBytes = yield* captureDiffIncludingUntracked(workspacePath);
    return {
      sourceCommit,
      dependencyLockHash,
      uncommittedDiffBytes,
    };
  });

  const restoreWorkspace: CheckpointRestorer["Service"]["restoreWorkspace"] = Effect.fn(
    "CheckpointRestorer.restoreWorkspace",
  )(function* (input) {
    const { manifest, diffBytes, targetWorkspacePath } = input;
    const checkpointId = manifest.checkpointId;

    // 0. R2-S2-11: Validate `sourceCommit` is a full 40-char hex SHA BEFORE running any git command.
    if (!FULL_COMMIT_SHA_RE.test(manifest.sourceCommit)) {
      return yield* new CheckpointPortError({
        reason: "invalid_manifest",
        checkpointId,
        message: `Checkpoint ${checkpointId} sourceCommit must be a full 40-character hex commit SHA (got "${manifest.sourceCommit}").`,
      });
    }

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
        dependencyLockHash: manifest.dependencyLockHash,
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

    // 4. Verify `sourceCommit` exists and lockfile hash + bundle applyability BEFORE any destructive command.
    const resolvedCommit = (yield* runGitOrFail(
      targetWorkspacePath,
      ["rev-parse", "--verify", `${manifest.sourceCommit}^{commit}`],
      "invalid_manifest",
      checkpointId,
    )).trim();
    if (resolvedCommit.toLowerCase() !== manifest.sourceCommit.toLowerCase()) {
      return yield* new CheckpointPortError({
        reason: "invalid_manifest",
        checkpointId,
        message: `Resolved commit ${resolvedCommit} does not match expected full commit ${manifest.sourceCommit}.`,
      });
    }

    const patchTouchesLockfile = diffTouchesLockfile(diffBytes);
    if (!patchTouchesLockfile) {
      const commitLockHash = yield* computeDependencyLockHashAtCommit(
        targetWorkspacePath,
        resolvedCommit,
        checkpointId,
      );
      if (commitLockHash !== manifest.dependencyLockHash) {
        return yield* new CheckpointPortError({
          reason: "sha256_mismatch",
          checkpointId,
          message: `Dependency lock hash mismatch at commit ${manifest.sourceCommit} restoring ${checkpointId} (expected ${manifest.dependencyLockHash}, got ${commitLockHash}).`,
        });
      }
    }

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
    const checkIndexFile = path.join(
      gitDirAbs,
      `factory-restore-check-index-${NodeCrypto.randomUUID()}`,
    );

    return yield* Effect.ensuring(
      Effect.gen(function* () {
        if (diffBytes.byteLength > 0) {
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
          // R2-S2-11: Run `git apply --check --cached` against a temporary index populated from
          // `resolvedCommit` BEFORE any destructive `checkout --force` / `clean -fd`.
          const checkEnv = { GIT_INDEX_FILE: checkIndexFile } as const;
          yield* runGitOrFail(
            targetWorkspacePath,
            ["read-tree", resolvedCommit],
            "store",
            checkpointId,
            checkEnv,
          );
          yield* runGitOrFail(
            targetWorkspacePath,
            ["apply", "--check", "--cached", "--whitespace=nowarn", patchFile],
            "invalid_manifest",
            checkpointId,
            checkEnv,
          );
        }

        // 5. All pre-flight checks passed: now safely check out sourceCommit and clean worktree.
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
        if (headAfterCheckout.toLowerCase() !== resolvedCommit.toLowerCase()) {
          return yield* new CheckpointPortError({
            reason: "invalid_manifest",
            checkpointId,
            message: `Target workspace HEAD ${headAfterCheckout} does not match expected commit ${manifest.sourceCommit}.`,
          });
        }

        // 6. Apply validated uncommitted diff cleanly (restoring both tracked edits and untracked files).
        if (diffBytes.byteLength > 0) {
          yield* runGitOrFail(
            targetWorkspacePath,
            ["apply", "--whitespace=nowarn", patchFile],
            "store",
            checkpointId,
          );

          // 7. Re-verify restored working tree (including untracked files) contains zero credentials.
          const appliedDiffBytes = yield* captureDiffIncludingUntracked(
            targetWorkspacePath,
            checkpointId,
          );
          yield* scanner.assertSecretFree(
            {
              sourceCommit: manifest.sourceCommit,
              dependencyLockHash: manifest.dependencyLockHash,
              turnSummary: manifest.turnSummary,
              openWaits: manifest.openWaits,
              uncommittedDiffBytes: appliedDiffBytes,
            },
            checkpointId,
          );
        }

        // 8. Verify post-apply working-tree lockfile hash matches manifest (works for both unchanged and diff-modified lockfiles).
        const verifiedDependencyLockHash = yield* computeDependencyLockHash(targetWorkspacePath);
        if (verifiedDependencyLockHash !== manifest.dependencyLockHash) {
          return yield* new CheckpointPortError({
            reason: "sha256_mismatch",
            checkpointId,
            message: `Dependency lock hash mismatch restoring ${checkpointId} (expected ${manifest.dependencyLockHash}, got ${verifiedDependencyLockHash}).`,
          });
        }

        return {
          verifiedCommit: manifest.sourceCommit,
          verifiedDependencyLockHash,
          appliedDiffBytes: diffBytes.byteLength,
        };
      }),
      Effect.all([
        fs.remove(patchFile, { force: true }).pipe(Effect.ignore),
        fs.remove(checkIndexFile, { force: true }).pipe(Effect.ignore),
      ]),
    );
  });

  return CheckpointRestorer.of({
    computeDependencyLockHash,
    captureWorkspaceState,
    restoreWorkspace,
  });
});

export const layer = Layer.effect(CheckpointRestorer, make);
