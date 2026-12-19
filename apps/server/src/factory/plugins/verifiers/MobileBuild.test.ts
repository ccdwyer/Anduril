// oxlint-disable effecttsgo/node-builtin-import -- Reads captured build output fixtures from disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import {
  cleanAbandonedBuilds,
  buildFailureCause,
  buildFailureHighlights,
  expoRecipeCommands,
  fileOutsideCheckout,
  makeBuildLog,
  keepReusableBuild,
  restoreReusableBuild,
  ANDROID_DEBUG_BUNDLE_INIT_SCRIPT,
  configureIosDebugBundle,
  parseMobileBuildCommand,
  pinsNodeVersion,
  setViteNodeMode,
  pnpmAllowedBuilds,
  privateRegistryNpmrc,
  parsePackageFile,
  REGISTRY_INSTALL_ENV,
  registryTokenExposure,
  removeSwiftPmLocksUnder,
  reservedBuildEnvNames,
  scrubBuildText,
} from "./MobileBuild.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/build-logs/${name}`, import.meta.url), "utf8");

it("keeps the whole build log, and its start and end when it is too long to keep whole", () => {
  const log = makeBuildLog(64);
  log.push(Buffer.from("first line\n"));
  log.push(Buffer.from("second line\n"));
  assert.strictEqual(log.text(), "first line\nsecond line\n");

  const long = makeBuildLog(64);
  long.push(Buffer.from(`${"a".repeat(30)}\n`));
  for (let i = 0; i < 20; i++) long.push(Buffer.from(`middle ${i}\n`));
  long.push(Buffer.from(`${"z".repeat(30)}\n`));
  const text = long.text();
  assert.isTrue(text.startsWith("a".repeat(16)), text);
  assert.isTrue(text.trimEnd().endsWith("z".repeat(30)), text);
  assert.match(text, /\[\d+ bytes of build output omitted here\]/);
  assert.isAtMost(Buffer.byteLength(text), 64 + 64);
});

it("scrubs the whole log, not only its end", () => {
  const secret = ["s3cr3t", "value", "123456"].join("-");
  const text = [`token=${secret}`, ...Array.from({ length: 400 }, (_, i) => `line ${i}`)].join(
    "\n",
  );
  const scrubbed = scrubBuildText(text, { env: {}, home: "/home/dev", secrets: [] });
  assert.include(scrubbed, "line 0");
  assert.include(scrubbed, "line 399");
  assert.notInclude(scrubbed, secret);
  // A registry token from the secret store is removed even where nothing names it.
  const registryToken = "q".repeat(20);
  assert.notInclude(
    scrubBuildText(`GET https://registry.example.invalid/ ${registryToken}`, {
      env: {},
      home: "/home/dev",
      secrets: [registryToken],
    }),
    registryToken,
  );
});

it("picks xcodebuild's errors and its failed-commands summary out of a real failed build", () => {
  const lines = buildFailureHighlights(fixture("xcodebuild-swift-error.txt"));
  const text = lines.join("\n");
  assert.include(text, "error: cannot find 'missingThing' in scope");
  assert.include(text, "The following build commands failed:");
  assert.match(text, /\(\d+ failures?\)/);
  assert.notMatch(text, /^note: /m);
});

it("picks Gradle's what-went-wrong block out of a real failed build", () => {
  const text = buildFailureHighlights(fixture("gradle-failure.txt")).join("\n");
  assert.include(text, "* What went wrong:");
  assert.notInclude(text, "* Try:");
});

it("picks pnpm and CocoaPods errors out of real failed steps", () => {
  assert.match(buildFailureHighlights(fixture("pnpm-401.txt")).join("\n"), /ERR_PNPM_\w+/);
  assert.match(buildFailureHighlights(fixture("pod-install-failure.txt")).join("\n"), /^\[!\] /m);
});

it("names why a build step failed", () => {
  assert.strictEqual(buildFailureCause("restore", fixture("pnpm-401.txt")), "registry_auth");
  assert.strictEqual(buildFailureCause("restore", "ERR_PNPM_OUTDATED_LOCKFILE"), "restore_failed");
  assert.strictEqual(buildFailureCause("pods", fixture("pod-install-failure.txt")), "pods_failed");
  // A build script that runs pod install itself still fails at the pods.
  assert.strictEqual(buildFailureCause("build", fixture("pod-install-failure.txt")), "pods_failed");
  assert.strictEqual(
    buildFailureCause("build", fixture("xcodebuild-swift-error.txt")),
    "build_failed",
  );
  assert.strictEqual(buildFailureCause("build", fixture("gradle-failure.txt")), "build_failed");
});

it("splits a build command on && into steps, and refuses shells and installs", () => {
  assert.deepStrictEqual(
    parseMobileBuildCommand("npx expo prebuild --platform ios && pod install"),
    {
      steps: [
        ["npx", "expo", "prebuild", "--platform", "ios"],
        ["pod", "install"],
      ],
    },
  );
  for (const command of [
    "cd ios && xcodebuild build",
    "node build.mjs; rm -rf /",
    "node build.mjs || true",
    "node $(cat script)",
    "bash build.sh",
  ])
    assert.include(
      (parseMobileBuildCommand(command) as { refusal: string }).refusal,
      "is not a supported build command",
      command,
    );
  for (const command of [
    "npm ci && node build.mjs",
    "pnpm install",
    "npx expo install expo-camera",
  ])
    assert.include(
      (parseMobileBuildCommand(command) as { refusal: string }).refusal,
      "installs dependencies, which the verifier does itself",
      command,
    );
});

it("keeps internal framework links but never reuses a link out of an app or a redirected builds folder", async () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kept-app-")));
  try {
    const app = NodePath.join(root, "Example.app");
    const kept = NodePath.join(root, "builds", "ios");
    const target = NodePath.join(root, "restored.app");
    const framework = "Kit.framework";
    const versions = NodePath.join(app, framework, "Versions");
    NodeFS.mkdirSync(NodePath.join(versions, "A"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(versions, "A", "Kit"), "kit");
    NodeFS.symlinkSync("A", NodePath.join(versions, "Current"));
    NodeFS.symlinkSync("Versions/Current/Kit", NodePath.join(app, framework, "Kit"));
    const digest = await keepReusableBuild(app, kept);
    if (digest === null) return assert.fail("Expected the internal framework links to be reusable");
    assert.isTrue(await restoreReusableBuild(kept, target, digest, root));
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, framework, "Kit"), "utf8"), "kit");
    NodeFS.rmSync(target, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "external"), "outside");
    for (const link of ["../external", NodePath.join(root, "external"), "missing"]) {
      NodeFS.symlinkSync(link, NodePath.join(app, "link"));
      assert.isNull(await keepReusableBuild(app, kept), link);
      NodeFS.unlinkSync(NodePath.join(app, "link"));
    }
    const redirected = NodePath.join(root, "redirected");
    NodeFS.renameSync(NodePath.dirname(kept), redirected);
    NodeFS.symlinkSync(redirected, NodePath.dirname(kept));
    assert.isFalse(await restoreReusableBuild(kept, target, digest, root));
    assert.isNull(await keepReusableBuild(app, kept));
    assert.isFalse(NodeFS.existsSync(target));
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(redirected, "ios", framework, "Kit"), "utf8"),
      "kit",
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("publishes one complete app when two finished builds replace the same copy", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parallel-app-")),
  );
  try {
    const kept = NodePath.join(root, "builds", "ios");
    const apps = ["first", "second"].map((name) => {
      const path = NodePath.join(root, name);
      NodeFS.mkdirSync(path);
      NodeFS.writeFileSync(NodePath.join(path, "app"), name);
      NodeFS.writeFileSync(NodePath.join(path, name), name);
      return path;
    });
    const digests = await Promise.all(apps.map((app) => keepReusableBuild(app, kept)));
    const winner = NodeFS.readFileSync(NodePath.join(kept, "app"), "utf8");
    assert.include(["first", "second"], winner);
    assert.sameMembers(NodeFS.readdirSync(kept), ["app", winner]);
    assert.isString(digests[winner === "first" ? 0 : 1]);
    assert.deepStrictEqual(NodeFS.readdirSync(NodePath.dirname(kept)), ["ios"]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("finds a build step's file outside the checkout by absolute path, .. or a symlink", () => {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "outside-"));
  try {
    const root = NodePath.join(base, "repo");
    NodeFS.mkdirSync(NodePath.join(root, "scripts"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "scripts/build.mjs"), "");
    NodeFS.writeFileSync(NodePath.join(base, "copy-binary.mjs"), "");
    NodeFS.symlinkSync(NodePath.join(base, "copy-binary.mjs"), NodePath.join(root, "link.mjs"));
    const outside = NodePath.join(base, "copy-binary.mjs");
    assert.strictEqual(fileOutsideCheckout(["node", "scripts/build.mjs"], root, root), undefined);
    assert.strictEqual(fileOutsideCheckout(["node", outside], root, root), outside);
    assert.strictEqual(
      fileOutsideCheckout(["node", "../copy-binary.mjs"], root, root),
      "../copy-binary.mjs",
    );
    assert.strictEqual(fileOutsideCheckout(["node", "link.mjs"], root, root), "link.mjs");
    assert.strictEqual(
      fileOutsideCheckout(["node", `--import=${outside}`, "scripts/build.mjs"], root, root),
      outside,
    );
    // A folder outside, such as a derived data folder, is not something the step runs.
    assert.strictEqual(
      fileOutsideCheckout(["xcodebuild", "-derivedDataPath", base], root, root),
      undefined,
    );
  } finally {
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});

it("lets only the dependencies a pnpm repository names run their install scripts", () => {
  assert.deepStrictEqual(
    pnpmAllowedBuilds(
      { pnpm: { onlyBuiltDependencies: ["esbuild", "fixture-blocked"] } },
      {
        onlyBuiltDependencies: ["fixture-greeting", "evil; rm -rf /"],
        neverBuiltDependencies: ["fixture-blocked"],
        allowBuilds: { "@scope/native": true, esbuild: false },
      },
    ),
    ["fixture-greeting", "@scope/native"],
  );
  assert.deepStrictEqual(pnpmAllowedBuilds({}, undefined), []);
});

it("keeps the variables the verifier owns out of a preset's buildEnv", () => {
  assert.deepStrictEqual(
    reservedBuildEnvNames({
      EXPO_PUBLIC_FLAVOR: "staging",
      APP_VARIANT: "beta",
      PATH: "/tmp",
      NODE_OPTIONS: "--require x",
      DYLD_INSERT_LIBRARIES: "x",
      NPM_CONFIG_REGISTRY: "x",
      ZDOTDIR: "/Users/dev",
      XDG_CONFIG_HOME: "/Users/dev/.config",
    }),
    [
      "PATH",
      "NODE_OPTIONS",
      "DYLD_INSERT_LIBRARIES",
      "NPM_CONFIG_REGISTRY",
      "ZDOTDIR",
      "XDG_CONFIG_HOME",
    ],
  );
});

it("writes a private registry's npmrc for a scope or for every package", () => {
  assert.strictEqual(
    privateRegistryNpmrc("https://npm.example.test/registry", "example", "tok"),
    "@example:registry=https://npm.example.test/registry/\n//npm.example.test/registry/:_authToken=tok\n",
  );
  assert.strictEqual(
    privateRegistryNpmrc("http://127.0.0.1:4873", undefined, "tok"),
    "registry=http://127.0.0.1:4873/\n//127.0.0.1:4873/:_authToken=tok\n",
  );
  assert.strictEqual(privateRegistryNpmrc("file:///etc/passwd", undefined, "tok"), null);
  assert.strictEqual(privateRegistryNpmrc("http://npm.example.test", undefined, "tok"), null);
});

it("finds what in a repository could send the registry token elsewhere", () => {
  const url = "https://npm.example.test/registry";
  const exposure = (files: Parameters<typeof registryTokenExposure>[0]) =>
    registryTokenExposure(files, url);
  assert.isUndefined(
    exposure({
      npmrc: "# the app's scope\n@example:registry=https://npm.example.test/registry/\n",
      pnpmSettings: [{ onlyBuiltDependencies: ["esbuild"], packages: ["packages/*"] }],
      lockfiles: [{ packages: { a: { resolved: "https://npm.example.test/registry/a.tgz" } } }],
    }),
  );
  for (const [npmrc, key] of [
    ["https-proxy=http://127.0.0.1:9", "https-proxy"],
    ['"strict-ssl"=false', '"strict-ssl"'],
    ["cafile=${HOME}/ca.pem", "cafile"],
    ["@example:registry=http://npm.example.test/registry/", "@example:registry"],
    ["@example:registry=https://npm.example.test/registry/\rstrict-ssl=false", "strict-ssl"],
    ["registry=https://npm.elsewhere.test/", "registry"],
    ["@other:registry=https://npm.elsewhere.test/", "@other:registry"],
    ["registry=https://npm.example.test/registry/${SUFFIX}", "registry"],
    ["//npm.elsewhere.test/:_auth=eA==", "//npm.elsewhere.test/:_auth"],
    ["//npm.example.test/other/:_authToken=x", "//npm.example.test/other/:_authToken"],
    ["proxy=http://127.0.0.1:9", "proxy"],
    ["http-proxy=http://127.0.0.1:9", "http-proxy"],
    ["noproxy=*", "noproxy"],
    ["no-proxy=*", "no-proxy"],
    ["strict-ssl=false", "strict-ssl"],
    ["strict-ssl", "strict-ssl"],
    ["ca=-----BEGIN CERTIFICATE-----", "ca"],
    ["ca[]=-----BEGIN CERTIFICATE-----", "ca[]"],
    ["cert=x", "cert"],
    ["key=x", "key"],
    ["local-address=10.0.0.9", "local-address"],
    ["userconfig=./other.npmrc", "userconfig"],
    ["globalconfig=./other.npmrc", "globalconfig"],
    ["npmrc-auth-file=./auth.ini", "npmrc-auth-file"],
    ["_authToken=x", "_authToken"],
    ["_auth=eA==", "_auth"],
    ["_password=eA==", "_password"],
    ["username=someone", "username"],
    ["always-auth=true", "always-auth"],
    ["git=./fake-git", "git"],
    ["pnpmfile=./hook.cjs", "pnpmfile"],
    ["global-pnpmfile=./hook.mjs", "global-pnpmfile"],
    ["script-shell=./standin", "script-shell"],
    ["replace-registry-host=never", "replace-registry-host"],
    ["use-node-version=24.0.0", "use-node-version"],
    ["node-mirror:release=https://mirror.elsewhere.test/", "node-mirror:release"],
    ["config-dependencies[]=pnpm-plugin-example", "config-dependencies[]"],
    ["manage-package-manager-versions=true", "manage-package-manager-versions"],
    ["pm-on-fail=download", "pm-on-fail"],
    // Case, spacing, separators and quoting that npm or pnpm read the same way.
    ["HTTPS-PROXY=http://127.0.0.1:9", "HTTPS-PROXY"],
    ["  https_proxy =http://127.0.0.1:9", "https_proxy"],
    ["httpsProxy=http://127.0.0.1:9", "httpsProxy"],
    ["Strict-SSL = false", "Strict-SSL"],
    ["'cafile'=./ca.pem", "'cafile'"],
    ["str\\ict-ssl=false", "str\\ict-ssl"],
    ["\tproxy\t=\thttp://127.0.0.1:9", "proxy"],
    // Interpolation and ini sections can turn a harmless-looking key into any setting.
    ["${PROXY_KEY}=http://127.0.0.1:9", "${PROXY_KEY}"],
    ["node-linker${X}=hoisted", "node-linker${X}"],
    ["[section]", "[section]"],
    ["proxy;note=http://127.0.0.1:9", "proxy;note"],
    ["strict-ssl#note=false", "strict-ssl#note"],
    ['"node-linker"=hoisted', '"node-linker"'],
  ])
    assert.strictEqual(exposure({ npmrc }), `.npmrc sets ${key}`, npmrc);
  // The preset's own registry gets its token from the preset; a repository line would replace it.
  for (const key of [
    "//npm.example.test/registry/:_authToken",
    "//npm.example.test/registry/:tokenHelper",
    "//NPM.example.test/registry/:_auth",
  ])
    assert.strictEqual(
      exposure({ npmrc: `${key}=\${NPM_TOKEN}` }),
      `.npmrc sets ${key}, which would replace the token the preset supplies for its own registry: remove that line from .npmrc and let the preset supply the token`,
      key,
    );
  // Settings that change how packages are laid out or chosen, not where or how the token goes.
  assert.isUndefined(
    exposure({
      npmrc: [
        "node-linker=hoisted",
        "shamefully-hoist=true",
        "public-hoist-pattern[]=*eslint*",
        "public-hoist-pattern[] = @types/*",
        "strict-peer-dependencies=false",
        "auto-install-peers=true",
        "resolution-mode=highest",
        "dedupe-peer-dependents=true",
        "minimum-release-age=1440",
        "minimum-release-age-exclude[]=@example/*",
        "engine-strict=true",
        "save-exact=true",
        "legacy-peer-deps=true",
        "fetch-retries=5",
        "network-concurrency=8",
        "link-workspace-packages=false",
        "prefer-workspace-packages=true",
        "; a comment",
        "registry=https://npm.example.test/registry",
        "@example:registry = https://npm.example.test/registry/",
        "",
      ].join("\n"),
    }),
  );
  for (const settings of [
    { httpsProxy: "x" },
    { "strict-ssl": false },
    { "@example:registry": "x" },
    { localAddress: "10.0.0.9" },
    { alwaysAuth: true },
    { "//npm.example.test/registry/:_authToken": "x" },
    { "node-mirror:release": "x" },
    // Config dependencies are installed first and may become pnpm's install engine or plugins;
    // a package manager switch fetches and runs another pnpm. pnpm 10 ranks these over the env.
    { configDependencies: { "pnpm-plugin-example": "1.0.0+sha512-x" } },
    { managePackageManagerVersions: true },
    { pmOnFail: "download" },
    { runtime: true },
    { runtimeOnFail: "download" },
  ])
    assert.include(exposure({ pnpmSettings: [settings] }) ?? "", "pnpm settings set");
  assert.strictEqual(
    exposure({ pnpmSettings: [{ configDependencies: { "@pnpm/pacquet": "1.0.0" } }] }),
    "pnpm settings set configDependencies",
  );
  assert.isUndefined(
    exposure({
      pnpmSettings: [{ nodeLinker: "hoisted", shamefullyHoist: true, publicHoistPattern: ["*"] }],
    }),
  );
  // Parsed values, so an escaped scheme or upper-case host is still caught.
  assert.strictEqual(
    exposure({
      lockfiles: [JSON.parse('{"a":{"resolved":"http:\\u002f\\u002fNPM.example.test/a.tgz"}}')],
    }),
    "lockfile fetches from http://npm.example.test",
  );
  assert.strictEqual(
    exposure({ lockfiles: [{ resolved: " HT\tTP://npm.example.test/a.tgz" }] }),
    "lockfile fetches from http://npm.example.test",
  );
  assert.include(
    exposure({ lockfiles: [parsePackageFile("{ not json", "json")] }) ?? "",
    "do not parse",
  );
  assert.isUndefined(exposure({ lockfiles: [parsePackageFile('\uFEFF{"a":1}', "json")] }));
  assert.include(
    exposure({
      pnpmSettings: [parsePackageFile("base: &net\n  httpsProxy: x\n<<: *net\n", "yaml")],
    }) ?? "",
    "pnpm settings set httpsProxy",
  );
  assert.isUndefined(
    registryTokenExposure(
      { lockfiles: [{ tarball: "http://127.0.0.1:4873/a.tgz" }] },
      "http://127.0.0.1:4873",
    ),
  );
  // pnpm 10 downloads the Node runtime a lockfile pins whatever the environment says, on any
  // registry. As pnpm 11 wrote it for devEngines.runtime with onFail "download":
  const runtimeLockfile = parsePackageFile(
    [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    devDependencies:",
      "      node:",
      "        specifier: runtime:22.11.0",
      "        version: runtime:22.11.0",
      "packages:",
      "  node@runtime:22.11.0:",
      "    resolution:",
      "      type: variations",
      "      variants:",
      "        - resolution:",
      "            archive: tarball",
      "            type: binary",
      "            url: https://nodejs.org/download/release/v22.11.0/node-v22.11.0-darwin-arm64.tar.gz",
      "          targets:",
      "            - cpu: arm64",
      "              os: darwin",
      "",
    ].join("\n"),
    "yaml",
  );
  for (const registryUrl of [url, "http://127.0.0.1:4873"])
    assert.include(
      registryTokenExposure({ lockfiles: [runtimeLockfile] }, registryUrl) ?? "",
      "lockfile pins a runtime pnpm downloads during the install (node@runtime:22.11.0",
    );
  for (const lockfile of [
    { packages: { "node@runtime:22.11.0": {} } },
    { importers: { ".": { devDependencies: { node: { version: "npm:node@runtime:22" } } } } },
    { packages: { "x@1.0.0": { resolution: { type: "binary", url: "https://x.test/n.tgz" } } } },
  ])
    assert.include(exposure({ lockfiles: [lockfile] }) ?? "", "lockfile pins a runtime");
  assert.isUndefined(exposure({ lockfiles: [{ packages: { "runtime-utils@1.0.0": {} } }] }));
  assert.strictEqual(REGISTRY_INSTALL_ENV.pnpm_config_runtime, "false");
});

it("builds an Expo app for the simulator and the emulator from its generated native folders", () => {
  assert.deepStrictEqual(expoRecipeCommands.prebuild("ios"), [
    "npx",
    "--no",
    "expo",
    "prebuild",
    "--platform",
    "ios",
    "--no-install",
  ]);
  const xcodebuild = expoRecipeCommands.xcodebuild({
    workspace: "FixtureApp.xcworkspace",
    scheme: "FixtureApp",
    configuration: "Debug",
    arch: "arm64",
  });
  assert.includeMembers(xcodebuild, ["-sdk", "iphonesimulator", "CODE_SIGNING_ALLOWED=NO"]);
  assert.strictEqual(xcodebuild[xcodebuild.indexOf("-configuration") + 1], "Debug");
  assert.notInclude(xcodebuild, "-packageCachePath");
  assert.deepStrictEqual(expoRecipeCommands.gradle("Release", "arm64-v8a"), [
    "./gradlew",
    "assembleRelease",
    "-PreactNativeArchitectures=arm64-v8a",
  ]);
  // A Debug build carries its JavaScript and asks no Metro for it, so another app's cannot answer.
  assert.deepStrictEqual(expoRecipeCommands.gradle("Debug", "x86_64", "/tmp/home/bundle.gradle"), [
    "./gradlew",
    "assembleDebug",
    "-PreactNativeArchitectures=x86_64",
    "-PreactNativeDevServerPort=1",
    "-I",
    "/tmp/home/bundle.gradle",
  ]);
  assert.include(ANDROID_DEBUG_BUNDLE_INIT_SCRIPT, "debuggableVariants.set([])");
  assert.notInclude(xcodebuild.join(" "), "RCT_METRO_PORT");
  assert.strictEqual(
    expoRecipeCommands.appPath("FixtureApp", "Release"),
    "ios/build/Build/Products/Release-iphonesimulator/FixtureApp.app",
  );
  assert.strictEqual(
    expoRecipeCommands.apkPath("Debug"),
    "android/app/build/outputs/apk/debug/app-debug.apk",
  );
});

it("makes an iOS Debug app bundle its JavaScript without dev tools and look for Metro on a closed port", async () => {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-debug-env-")),
  );
  try {
    const envFile = NodePath.join(base, ".xcode.env.local");
    NodeChildProcess.execFileSync("mkfifo", [envFile]);
    assert.isFalse(await configureIosDebugBundle(base));
    NodeFS.unlinkSync(envFile);
    NodeFS.writeFileSync(envFile, "export NODE_BINARY=/usr/bin/node\n");
    assert.isTrue(await configureIosDebugBundle(base));
    const sourced = (wrapper: string) =>
      NodeChildProcess.execFileSync(
        "bash",
        [
          "-c",
          `export SKIP_BUNDLING=1; source "$0"; source "$0"; echo "skip=$SKIP_BUNDLING force=$FORCE_BUNDLING args=$EXTRA_PACKAGER_ARGS"`,
          envFile,
        ],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            WRAPPER_EXTENSION: wrapper,
            CONFIGURATION_BUILD_DIR: NodePath.join(base, wrapper),
            UNLOCALIZED_RESOURCES_FOLDER_PATH: "Fixture.app",
          },
        },
      ).trim();
    assert.strictEqual(sourced("app"), "skip= force=1 args= --dev false");
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(base, "app", "Fixture.app", "ip.txt"), "utf8"),
      "127.0.0.1:1",
    );
    sourced("framework");
    assert.isFalse(NodeFS.existsSync(NodePath.join(base, "framework")));
  } finally {
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});

it("uses the machine's Node for a build unless the app pins a version", async () => {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "node-pin-"));
  try {
    const app = NodePath.join(base, "app");
    NodeFS.mkdirSync(app);
    NodeFS.writeFileSync(NodePath.join(app, "package.json"), '{"name":"app"}');
    assert.isFalse(await pinsNodeVersion([app]));
    for (const [name, body] of [
      [".nvmrc", "22\n"],
      [".node-version", "22.12.0\n"],
      ["package.json", '{"engines":{"node":">=22"}}'],
      ["package.json", '{"devEngines":{"runtime":{"name":"node","version":"22"}}}'],
    ] as const) {
      const dir = NodeFS.mkdtempSync(NodePath.join(base, "pinned-"));
      NodeFS.writeFileSync(NodePath.join(dir, name), body);
      assert.isTrue(await pinsNodeVersion([app, dir]), name);
    }
    const vpHome = NodePath.join(NodeFS.realpathSync(base), "vite-plus");
    NodeFS.mkdirSync(vpHome);
    await setViteNodeMode(vpHome, false);
    assert.deepStrictEqual(
      JSON.parse(NodeFS.readFileSync(NodePath.join(vpHome, "config.json"), "utf8")),
      {
        nodeShimMode: "system_first",
      },
    );
    NodeFS.unlinkSync(NodePath.join(vpHome, "config.json"));
    await setViteNodeMode(vpHome, true);
    assert.strictEqual(
      JSON.parse(NodeFS.readFileSync(NodePath.join(vpHome, "config.json"), "utf8")).nodeShimMode,
      "managed",
    );
    const file = NodePath.join(vpHome, "config.json");
    const outside = NodePath.join(base, "outside");
    NodeFS.writeFileSync(outside, "unchanged");
    NodeFS.unlinkSync(file);
    NodeFS.symlinkSync(outside, file);
    assert.isTrue(
      await setViteNodeMode(vpHome, false).then(
        () => false,
        () => true,
      ),
    );
    assert.strictEqual(NodeFS.readFileSync(outside, "utf8"), "unchanged");
  } finally {
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});

it("reclaims only checkouts and staging directories whose verifier has exited", async () => {
  if (!process.getuid) return;
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "orphan-")));
  try {
    const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
    const store = NodePath.join(root, "store");
    const builds = NodePath.join(store, "0123456789abcdef", "builds");
    const retained = NodePath.join(builds, "ios");
    const linked = NodePath.join(store, "fedcba9876543210");
    NodeFS.mkdirSync(retained, { recursive: true });
    NodeFS.mkdirSync(linked);
    NodeFS.mkdirSync(NodePath.join(store, "public-gradle"));
    NodeFS.symlinkSync(retained, NodePath.join(linked, "builds"));
    const untouched = NodePath.join(retained, `.stage-${exited}-abcdef`);
    NodeFS.mkdirSync(untouched);
    for (const prefix of [
      NodePath.join(root, "factory-web-proof-"),
      NodePath.join(builds, ".stage-"),
      NodePath.join(store, "public-gradle", ".stage-"),
    ]) {
      NodeFS.mkdirSync(`${prefix}${exited}-abcdef`);
      NodeFS.mkdirSync(`${prefix}${process.pid}-abcdef`);
      NodeFS.mkdirSync(`${prefix}abcdef`);
      NodeFS.symlinkSync(retained, `${prefix}${exited}-linked`);
    }
    await cleanAbandonedBuilds(store, root);
    for (const prefix of [
      NodePath.join(root, "factory-web-proof-"),
      NodePath.join(builds, ".stage-"),
      NodePath.join(store, "public-gradle", ".stage-"),
    ]) {
      assert.isFalse(NodeFS.existsSync(`${prefix}${exited}-abcdef`));
      assert.isTrue(NodeFS.existsSync(`${prefix}${process.pid}-abcdef`));
      assert.isTrue(NodeFS.existsSync(`${prefix}abcdef`));
      assert.isTrue(NodeFS.existsSync(`${prefix}${exited}-linked`));
    }
    assert.isTrue(NodeFS.existsSync(untouched));
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("only removes obsolete owned project tools, never links, apps or unrecognized folders", async () => {
  if (!process.getuid) return;
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "old-tools-")),
  );
  try {
    const project = NodePath.join(root, "0123456789abcdef");
    const legacy = NodePath.join(project, "tools");
    const builds = NodePath.join(project, "builds");
    const linked = NodePath.join(root, "fedcba9876543210");
    const other = NodePath.join(root, "other", "tools");
    for (const dir of [legacy, builds, linked, other]) NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.symlinkSync(builds, NodePath.join(linked, "tools"));
    NodeFS.symlinkSync(builds, NodePath.join(legacy, "nested"));
    NodeFS.symlinkSync(NodePath.dirname(other), NodePath.join(root, "0000000000000000"));
    await cleanAbandonedBuilds(root, root, { isShared: () => true });
    await cleanAbandonedBuilds(root, root, { signal: AbortSignal.abort() });
    assert.isTrue(NodeFS.existsSync(legacy));
    await cleanAbandonedBuilds(root, root);
    assert.isFalse(NodeFS.existsSync(legacy));
    assert.isTrue(NodeFS.existsSync(builds));
    assert.isTrue(NodeFS.existsSync(other));
    assert.isTrue(NodeFS.lstatSync(NodePath.join(linked, "tools")).isSymbolicLink());
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("removes the SwiftPM locks a build left in the temp folder for its own checkout only", async () => {
  const base = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "spm-")));
  try {
    const temp = NodePath.join(base, "T");
    const root = NodePath.join(base, "factory-web-proof-ugmewA");
    const other = NodePath.join(base, "factory-web-proof-aRxEHV");
    // The layout pnpm gives expo-modules-jsi, whose build-xcframework.sh runs xcodebuild under env -i.
    const pnpmState =
      "candidate/node_modules/.pnpm/expo-modules-jsi@58.0.24_react-native@0.88.2_@babel+core@7.29.19_@types+react@19.3.4_react@19.3.0__node_modules/expo-modules-jsi/apple/.DerivedData/SourcePackages/workspace-state.json";
    const shortState = "candidate/ios/.DerivedData/SourcePackages/workspace-state.json";
    // Paths so deep that the 255-character name keeps only `kept` characters of the root, too
    // few to tell this checkout from another build's with the same layout and the same last letters.
    const deepState = (kept: number) => {
      const layout = (padding: number) =>
        `candidate/node_modules/${"p".repeat(padding)}/SourcePackages/workspace-state.json`;
      return layout(255 - kept - "_.lock".length - layout(0).length);
    };
    for (const file of [
      NodePath.join(root, pnpmState),
      NodePath.join(root, shortState),
      NodePath.join(other, shortState),
      NodePath.join(root, deepState(2)),
      NodePath.join(root, deepState(0)),
    ]) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "{}");
    }
    // SwiftPM names the lock for the file's path with each "/" as "_", keeping the last 255 characters.
    const lockFor = (file: string) => `${file.split(NodePath.sep).join("_")}.lock`.slice(-255);
    const ours = [
      lockFor(NodePath.join(root, pnpmState)),
      lockFor(NodePath.join(root, shortState)),
    ];
    const theirs = [
      lockFor(NodePath.join(other, shortState)),
      lockFor(
        NodePath.join(root, pnpmState.replace("expo-modules-jsi/apple", "expo-modules-jsi/gone")),
      ),
      lockFor(NodePath.join(root, deepState(2))),
      lockFor(NodePath.join(root, deepState(0))),
      "unrelated.lock",
    ];
    NodeFS.mkdirSync(temp);
    for (const name of [...ours, ...theirs]) NodeFS.writeFileSync(NodePath.join(temp, name), "");
    assert.strictEqual(ours[0]?.length, 255);
    assert.isTrue(theirs[2]?.startsWith("wA_candidate_"), theirs[2]);
    assert.isTrue(theirs[3]?.startsWith("_candidate_"), theirs[3]);

    assert.sameMembers(await removeSwiftPmLocksUnder(root, temp), ours);
    assert.sameMembers(NodeFS.readdirSync(temp), theirs);
  } finally {
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});
