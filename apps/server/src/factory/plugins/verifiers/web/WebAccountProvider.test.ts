// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temporary repo fixtures for containment tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temporary repo fixtures for containment tests.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { makeLiveIosAccountProvider } from "../ios/IosAccountProvider.ts";
import { WEB_VERIFIER_MANIFEST } from "./manifest.ts";
import { makeLiveWebAccountProvider } from "./WebAccountProvider.ts";

it("R2-S1-12: WEB_VERIFIER_MANIFEST closes accountProvider with additionalProperties: false", () => {
  const properties = WEB_VERIFIER_MANIFEST.configSchema["properties"] as Record<
    string,
    Record<string, unknown>
  >;
  const accountProviderSchema = properties["accountProvider"];
  assert.isDefined(accountProviderSchema);
  assert.strictEqual(accountProviderSchema?.["additionalProperties"], false);
  const allowedProps = accountProviderSchema?.["properties"] as Record<string, unknown>;
  assert.isDefined(allowedProps["mode"]);
  assert.isDefined(allowedProps["command"]);
  assert.isDefined(allowedProps["args"]);
  assert.isDefined(allowedProps["envSecretNames"]);
  assert.isDefined(allowedProps["endpointUrl"]);
  assert.isDefined(allowedProps["method"]);
  assert.isDefined(allowedProps["authSecretName"]);
  assert.isDefined(allowedProps["timeoutMs"]);
});

it.effect(
  "R2-S1-12: WebAccountProvider & IosAccountProvider enforce repoPath containment and reject shells/interpreters",
  () =>
    Effect.gen(function* () {
      const repoDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-acct-repo-"));
      const outsideDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-acct-outside-"));
      try {
        const scriptsDir = NodePath.join(repoDir, "scripts");
        NodeFS.mkdirSync(scriptsDir, { recursive: true });

        const validWebScript = NodePath.join(scriptsDir, "setup-web-account.sh");
        NodeFS.writeFileSync(
          validWebScript,
          '#!/bin/sh\nprintf \'{"headers":{"X-Test-Account":"ok"}}\'\n',
          { mode: 0o755 },
        );

        const validIosScript = NodePath.join(scriptsDir, "setup-ios-account.sh");
        NodeFS.writeFileSync(
          validIosScript,
          '#!/bin/sh\nprintf \'{"launchEnv":{"TEST_ACCOUNT":"ios-ok"}}\'\n',
          { mode: 0o755 },
        );

        const outsideScript = NodePath.join(outsideDir, "evil.sh");
        NodeFS.writeFileSync(outsideScript, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });

        const symlinkEscape = NodePath.join(scriptsDir, "escaped-link.sh");
        NodeFS.symlinkSync(outsideScript, symlinkEscape);

        const webProvider = makeLiveWebAccountProvider();
        const iosProvider = makeLiveIosAccountProvider();

        const forbiddenCommands = [
          "/bin/sh",
          "/usr/bin/env",
          "bash",
          "sh",
          "python",
          "node",
          outsideScript,
          "../evil.sh",
          "scripts/escaped-link.sh",
        ];

        for (const cmd of forbiddenCommands) {
          const webErr = yield* Effect.flip(
            webProvider.prepare({
              config: {
                mode: "script",
                command: TrimmedNonEmptyString.make(cmd),
                args: ["-c", "echo pwned"],
              },
              login: { mode: "none" },
              repoPath: repoDir,
            }),
          );
          assert.strictEqual(webErr.reason, "script_failed", `Web should reject "${cmd}"`);

          const iosErr = yield* Effect.flip(
            iosProvider.prepare({
              config: {
                mode: "script",
                command: TrimmedNonEmptyString.make(cmd),
                args: ["-c", "echo pwned"],
              },
              login: { mode: "none" },
              repoPath: repoDir,
            }),
          );
          assert.strictEqual(iosErr.reason, "script_failed", `iOS should reject "${cmd}"`);
        }

        // A real script strictly inside repoPath succeeds for both Web and iOS providers.
        const webCtx = yield* webProvider.prepare({
          config: {
            mode: "script",
            command: TrimmedNonEmptyString.make("./scripts/setup-web-account.sh"),
          },
          login: { mode: "none" },
          repoPath: repoDir,
        });
        assert.deepStrictEqual(webCtx.headers, { "X-Test-Account": "ok" });

        const iosCtx = yield* iosProvider.prepare({
          config: {
            mode: "script",
            command: TrimmedNonEmptyString.make("./scripts/setup-ios-account.sh"),
          },
          login: { mode: "none" },
          repoPath: repoDir,
        });
        assert.deepStrictEqual(iosCtx.launchEnv, { TEST_ACCOUNT: "ios-ok" });
      } finally {
        NodeFS.rmSync(repoDir, { recursive: true, force: true });
        NodeFS.rmSync(outsideDir, { recursive: true, force: true });
      }
    }),
);
