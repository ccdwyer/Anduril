// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- Test creates executable temp scripts and sets a test secret env var to verify scrubbing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  FactoryAuthoringError,
  type Sha256Hex,
  TrustedActionId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { TrustedActionRegistryPort } from "../d/ports/TrustedActionRegistryPort.ts";
import * as FactoryTrustedScriptExecutor from "./FactoryTrustedScriptExecutor.ts";

const sha256File = (path: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex") as Sha256Hex;

const writeExecutable = (
  dir: string,
  relPath: string,
  content: string,
): { path: string; sha: Sha256Hex } => {
  const full = NodePath.join(dir, relPath);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, { mode: 0o755 });
  NodeFS.chmodSync(full, 0o755);
  return { path: full, sha: sha256File(full) };
};

const makeRegistryLayer = (
  entries: ReadonlyArray<{
    readonly actionId: string;
    readonly version: number;
    readonly scriptRelPath: string;
    readonly contentSha256: Sha256Hex;
  }>,
) =>
  Layer.succeed(
    TrustedActionRegistryPort,
    TrustedActionRegistryPort.of({
      register: () => Effect.die("unused"),
      resolveVerified: (actionId, contentSha256) => {
        const hit = entries.find(
          (e) => e.actionId === actionId && e.contentSha256 === contentSha256,
        );
        if (!hit) {
          return Effect.fail(
            new FactoryAuthoringError({
              reason: "trusted_action_mismatch",
              message: `Unknown or unverified action ${actionId}`,
            }),
          );
        }
        return Effect.succeed({
          actionId: TrustedActionId.make(hit.actionId),
          version: hit.version,
          scriptRelPath: TrimmedNonEmptyString.make(hit.scriptRelPath),
          contentSha256: hit.contentSha256,
          displayLabel: TrimmedNonEmptyString.make(hit.actionId),
          description: "test action",
          registeredAtMs: 1_000,
        });
      },
      list: () => Effect.succeed([]),
    }),
  );

describe("FactoryTrustedScriptExecutor", () => {
  it.effect(
    "verifies pinned SHA-256, scrubs env, caps stdout at 64 KiB, and propagates nonzero exit & timeouts",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-script-test-"));
        try {
          const okScript = writeExecutable(
            tempDir,
            "scripts/ok.sh",
            '#!/bin/sh\necho "arg1=$1"\necho "secret=$SECRET_TOKEN"\necho "action=$FACTORY_ACTION_ID"\n',
          );
          const loudScript = writeExecutable(
            tempDir,
            "scripts/loud.sh",
            "#!/bin/sh\nhead -c 100000 /dev/zero | tr '\\0' 'A'\n",
          );
          const failScript = writeExecutable(
            tempDir,
            "scripts/fail.sh",
            "#!/bin/sh\necho 'boom' >&2\nexit 7\n",
          );
          const slowScript = writeExecutable(tempDir, "scripts/slow.sh", "#!/bin/sh\nsleep 2\n");

          const prevSecret = process.env.SECRET_TOKEN;
          process.env.SECRET_TOKEN = "top-secret-must-be-scrubbed";

          const registry = makeRegistryLayer([
            {
              actionId: "act-ok",
              version: 1,
              scriptRelPath: "scripts/ok.sh",
              contentSha256: okScript.sha,
            },
            {
              actionId: "act-loud",
              version: 1,
              scriptRelPath: "scripts/loud.sh",
              contentSha256: loudScript.sha,
            },
            {
              actionId: "act-fail",
              version: 1,
              scriptRelPath: "scripts/fail.sh",
              contentSha256: failScript.sha,
            },
            {
              actionId: "act-slow",
              version: 1,
              scriptRelPath: "scripts/slow.sh",
              contentSha256: slowScript.sha,
            },
          ]);
          const executorLayer = FactoryTrustedScriptExecutor.layer.pipe(Layer.provide(registry));

          try {
            yield* Effect.gen(function* () {
              const exec = yield* FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor;

              // 1. Happy path with fixed args & scrubbed env (no host secrets leaked!)
              const ok = yield* exec.executeTrustedAction({
                actionId: TrustedActionId.make("act-ok"),
                version: 1,
                contentSha256: okScript.sha,
                workspaceRoot: tempDir,
                args: ["hello; echo injected"],
              });
              assert.strictEqual(ok.exitCode, 0);
              assert.include(ok.stdout, "arg1=hello; echo injected");
              assert.notInclude(ok.stdout, "top-secret-must-be-scrubbed");
              assert.include(ok.stdout, "action=act-ok");

              // 2. Bounded 64 KiB stdout cap
              const loud = yield* exec.executeTrustedAction({
                actionId: TrustedActionId.make("act-loud"),
                version: 1,
                contentSha256: loudScript.sha,
                workspaceRoot: tempDir,
              });
              assert.isTrue(loud.stdoutTruncated);
              assert.strictEqual(
                Buffer.byteLength(loud.stdout, "utf8"),
                FactoryTrustedScriptExecutor.MAX_TRUSTED_SCRIPT_OUTPUT_BYTES,
              );

              // 3. Nonzero exit propagates cleanly
              const failExit = yield* Effect.exit(
                exec.executeTrustedAction({
                  actionId: TrustedActionId.make("act-fail"),
                  version: 1,
                  contentSha256: failScript.sha,
                  workspaceRoot: tempDir,
                }),
              );
              assert.isTrue(Exit.isFailure(failExit));

              // 4. Timeout terminates child cleanly
              const timeoutExit = yield* Effect.exit(
                exec.executeTrustedAction({
                  actionId: TrustedActionId.make("act-slow"),
                  version: 1,
                  contentSha256: slowScript.sha,
                  workspaceRoot: tempDir,
                  timeoutMs: 120,
                }),
              );
              assert.isTrue(Exit.isFailure(timeoutExit));

              // 5. On-disk tamper after registration is caught BEFORE spawning
              NodeFS.writeFileSync(okScript.path, "#!/bin/sh\necho tampered\n", { mode: 0o755 });
              const tamperExit = yield* Effect.exit(
                exec.executeTrustedAction({
                  actionId: TrustedActionId.make("act-ok"),
                  version: 1,
                  contentSha256: okScript.sha,
                  workspaceRoot: tempDir,
                }),
              );
              assert.isTrue(Exit.isFailure(tamperExit));
            }).pipe(Effect.provide(Layer.mergeAll(registry, executorLayer)));
          } finally {
            if (prevSecret === undefined) {
              delete process.env.SECRET_TOKEN;
            } else {
              process.env.SECRET_TOKEN = prevSecret;
            }
          }
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
