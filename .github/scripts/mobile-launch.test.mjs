import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { clientApps, expoDevClientUrl } from "../../scripts/mobile-native-client.ts";
import { ANDROID_PACKAGE, APP_SCHEME, IOS_APP_PATH } from "../../scripts/mobile-showcase.ts";
import mobile from "../../apps/mobile/package.json" with { type: "json" };

const cwd = NodeURL.fileURLToPath(new URL("../../apps/mobile/", import.meta.url));
// Run the real package scripts with stand-ins for Metro and EAS.
const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-launch-"));
NodeTest.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
const bin = NodePath.join(root, "node_modules/.bin");
NodeFS.mkdirSync(bin, { recursive: true });
NodeFS.writeFileSync(NodePath.join(root, "package.json"), JSON.stringify(mobile));
NodeFS.symlinkSync(NodePath.join(cwd, "app.config.ts"), NodePath.join(root, "app.config.ts"));
NodeFS.writeFileSync(NodePath.join(bin, "expo"), '#!/bin/sh\nprintf "%s\\n" "$@"', { mode: 0o755 });
NodeFS.writeFileSync(NodePath.join(bin, "eas"), '#!/bin/sh\nexec sh -c "$3"', { mode: 0o755 });

for (const [variant, commands] of Object.entries({
  development: ["dev:client", "dev:client:reset", "dev:client:preview-env"],
  preview: ["dev:client:preview"],
  production: ["showcase"],
})) {
  const env = { ...process.env, APP_VARIANT: variant, EXPO_NO_DOTENV: "1" };
  const config = JSON.parse(
    NodeChildProcess.execFileSync(
      "node_modules/.bin/expo",
      ["config", "--type", "public", "--json"],
      {
        cwd,
        env,
        encoding: "utf8",
      },
    ),
  );
  if (variant !== "preview") {
    NodeTest.test(`${variant} native tooling targets the Expo build`, () => {
      const dev = variant === "development";
      const app = clientApps.expo;
      NodeAssert.equal(
        dev ? app.artifactNames.ios : NodePath.basename(IOS_APP_PATH),
        config.name.replaceAll(" ", "") + ".app",
      );
      NodeAssert.equal(dev ? app.bundleId.ios : ANDROID_PACKAGE, config.ios.bundleIdentifier);
      NodeAssert.equal(dev ? app.bundleId.android : ANDROID_PACKAGE, config.android.package);
      const scheme = dev
        ? new URL(expoDevClientUrl("http://localhost")).protocol.slice(0, -1)
        : APP_SCHEME;
      NodeAssert.equal(scheme, config.scheme);
    });
  }
  for (const name of commands) {
    NodeTest.test(`${name} opens the ${variant} URL scheme`, () => {
      const args = NodeChildProcess.execFileSync(process.execPath, ["--run", name], {
        cwd: root,
        env: { ...env, APP_VARIANT: undefined },
        encoding: "utf8",
      })
        .trim()
        .split("\n");
      NodeAssert.equal(args[args.indexOf("--scheme") + 1], config.scheme);
    });
  }
}
