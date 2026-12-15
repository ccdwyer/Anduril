// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/fs/os/path for real git replace test fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  MAX_BASE_FILE,
  NOT_CHECKED,
  OPERATOR_DIRS,
  OPERATOR_PATHS,
  SOURCE_SUFFIXES,
  checkYoloSafeGitDiff,
  evaluateYoloSafeBase,
  evaluateYoloSafeDiff,
  globMatch,
  pathsDecision,
  safePathProblems,
  usableSafePaths,
  type BaseFileEntry,
} from "./YoloSafePaths.ts";

describe("YoloSafePaths", () => {
  it("exposes expected operator paths, dirs, and source suffixes", () => {
    assert.isTrue(OPERATOR_PATHS.includes("package.json"));
    assert.isTrue(OPERATOR_PATHS.includes("babel.config.*"));
    assert.isTrue(OPERATOR_DIRS.includes("plugins"));
    assert.deepStrictEqual(SOURCE_SUFFIXES, [".js", ".jsx", ".ts", ".tsx"]);
  });

  it("validates safePathProblems and filters usableSafePaths", () => {
    assert.deepStrictEqual(safePathProblems(null), []);
    assert.deepStrictEqual(safePathProblems(["src/**", "app/screens/**"]), []);

    // Non-list rejected
    assert.strictEqual(safePathProblems("src/**").length, 1);

    // Uppercase, wildcards, dots, missing /** rejected
    assert.strictEqual(safePathProblems(["Src/**", "src/*.ts", "a.b/**", "src"]).length, 4);

    // Operator dir overlap rejected
    const overlapProblems = safePathProblems([
      "plugins/**",
      "src/modules/**",
      "ios/**",
      "config/**",
    ]);
    assert.strictEqual(overlapProblems.length, 4);

    assert.deepStrictEqual(
      usableSafePaths(["src/**", "plugins/**", "Bad/**", "features/home/**"]),
      ["src/**", "features/home/**"],
    );
  });

  it("enforces pathsDecision for source files, non-source JSON/assets, operator paths, and links", () => {
    const safe = usableSafePaths(["src/**"]);

    // Valid source files pass
    const ok = pathsDecision(["src/screens/Home.tsx", "src/utils/format.ts"], [], safe);
    assert.isTrue(ok.ok);
    assert.deepStrictEqual(ok.paths, ["src/screens/Home.tsx", "src/utils/format.ts"]);

    // Non-source JSON or image asset fails
    const jsonRes = pathsDecision(["src/data/copy.json", "src/assets/logo.png"], [], safe);
    assert.isFalse(jsonRes.ok);
    assert.include(jsonRes.note, "src/data/copy.json");
    assert.include(jsonRes.note, "src/assets/logo.png");

    // Deeper operator paths inside safe dir fail (src/plugins/x.js, src/foo.config.js)
    const opRes = pathsDecision(["src/plugins/x.js", "src/foo.config.js"], [], safe);
    assert.isFalse(opRes.ok);
    assert.deepStrictEqual(opRes.paths, ["src/plugins/x.js", "src/foo.config.js"]);

    // Symlink or submodule in changed paths fails
    const linkRes = pathsDecision(["src/link.ts"], ["src/link.ts"], safe);
    assert.isFalse(linkRes.ok);
    assert.include(linkRes.paths[0]!, "symbolic link or a submodule");

    // Empty changed list fails closed
    const emptyRes = pathsDecision([], [], safe);
    assert.isFalse(emptyRes.ok);
    assert.strictEqual(emptyRes.note, NOT_CHECKED);
  });

  it("approves clean merge-base with valid expo/tsconfig.base extends", () => {
    const baseFiles: ReadonlyArray<BaseFileEntry> = [
      {
        path: "package.json",
        mode: "100644",
        content: JSON.stringify({ name: "demo-app", version: "1.0.0" }),
      },
      {
        path: "tsconfig.json",
        mode: "100644",
        content: `{
          "extends": "expo/tsconfig.base",
          "compilerOptions": { "strict": true }
        }`,
      },
      {
        path: "babel.config.js",
        mode: "100644",
        content: `module.exports = function(api) {
          api.cache(true);
          return { presets: ["babel-preset-expo"] };
        };`,
      },
      {
        path: "src/screens/Home.tsx",
        mode: "100644",
        content: "export const Home = () => null;",
      },
    ];

    const res = evaluateYoloSafeDiff(["src/screens/Home.tsx"], [], ["src/**"], baseFiles);
    assert.isTrue(res.ok);
    assert.deepStrictEqual(res.paths, ["src/screens/Home.tsx"]);
  });

  it("rejects alias tokens, non-expo extends, backslashes, and non-static JS configs", () => {
    const safe = ["src/**"];

    // Alias token ("paths") in tsconfig.json
    const pathsAlias = evaluateYoloSafeBase(
      [
        {
          path: "tsconfig.json",
          mode: "100644",
          content:
            '{"extends": "expo/tsconfig.base", "compilerOptions": {"paths": {"@/*": ["*"]}}}',
        },
      ],
      safe,
    );
    assert.isFalse(pathsAlias.ok);
    assert.include(pathsAlias.paths[0]!, '"paths"');

    // Non-expo extends
    const customExtends = evaluateYoloSafeBase(
      [
        {
          path: "tsconfig.json",
          mode: "100644",
          content: '{"extends": "./base.tsconfig.json"}',
        },
      ],
      safe,
    );
    assert.isFalse(customExtends.ok);
    assert.include(customExtends.paths[0]!, "extends a file other than expo/tsconfig.base");

    // Backslash escape in tsconfig
    const backslashCfg = evaluateYoloSafeBase(
      [
        {
          path: "tsconfig.json",
          mode: "100644",
          content: '{"compilerOptions": {"\\u0070aths": {}}}',
        },
      ],
      safe,
    );
    assert.isFalse(backslashCfg.ok);
    assert.include(backslashCfg.paths[0]!, "backslash");

    // Non-static JS config (computed key / bracket lookup)
    const computedJs = evaluateYoloSafeBase(
      [
        {
          path: "metro.config.js",
          mode: "100644",
          content: "const k = 'resolver'; module.exports = { [k]: {} };",
        },
      ],
      safe,
    );
    assert.isFalse(computedJs.ok);
    assert.include(computedJs.paths[0]!, "plain text ([)");

    // package.json with "babel" key + alias token or \u escape
    const pkgBabelAlias = evaluateYoloSafeBase(
      [
        {
          path: "package.json",
          mode: "100644",
          content: '{"name":"app","babel":{"plugins":[["module-resolver",{}]]}}',
        },
      ],
      safe,
    );
    assert.isFalse(pkgBabelAlias.ok);
    assert.include(pkgBabelAlias.paths[0]!, "module-resolver");

    const pkgUnicodeEscape = evaluateYoloSafeBase(
      [
        {
          path: "package.json",
          mode: "100644",
          content: '{"name":"app","\\u0062abel":{}}',
        },
      ],
      safe,
    );
    assert.isFalse(pkgUnicodeEscape.ok);
    assert.include(pkgUnicodeEscape.paths[0]!, "\\u escape");
  });

  it("rejects dynamic require(), escaping relative imports, and non-operator delegates", () => {
    const safe = ["src/**"];

    // Dynamic require()
    const dynReq = evaluateYoloSafeBase(
      [
        {
          path: "app.config.js",
          mode: "100644",
          content: "const target = './helper'; module.exports = require(target);",
        },
      ],
      safe,
    );
    assert.isFalse(dynReq.ok);
    assert.include(dynReq.paths[0]!, "not one plain string");

    // Comment-separated dynamic require/* c */(x)
    const commentDynReq = evaluateYoloSafeBase(
      [
        {
          path: "app.config.js",
          mode: "100644",
          content: "module.exports = require/* sneaky */(envVar);",
        },
      ],
      safe,
    );
    assert.isFalse(commentDynReq.ok);
    assert.include(commentDynReq.paths[0]!, "not one plain string");

    // Relative require loading a non-operator file
    const nonOpDelegate = evaluateYoloSafeBase(
      [
        {
          path: "app.config.js",
          mode: "100644",
          content: "module.exports = require('./scripts/helper');",
        },
        {
          path: "scripts/helper.js",
          mode: "100644",
          content: "module.exports = {};",
        },
      ],
      safe,
    );
    assert.isFalse(nonOpDelegate.ok);
    assert.include(nonOpDelegate.paths[0]!, "not on the operator list");

    // Relative require loading another operator file (config/helper.js) passes!
    const opDelegateOk = evaluateYoloSafeBase(
      [
        {
          path: "app.config.js",
          mode: "100644",
          content: "module.exports = require('./config/helper');",
        },
        {
          path: "config/helper.js",
          mode: "100644",
          content: "module.exports = { name: 'demo' };",
        },
      ],
      safe,
    );
    assert.isTrue(opDelegateOk.ok);
  });

  it("rejects operator files naming a safe directory, unsafe symlinks/submodules, and size cap violations", () => {
    const safe = ["src/**"];

    // Operator file names safe dir segment
    const namesSafe = evaluateYoloSafeBase(
      [
        {
          path: "app.config.js",
          mode: "100644",
          content: 'module.exports = { extra: { root: "src/app" } };',
        },
      ],
      safe,
    );
    assert.isFalse(namesSafe.ok);
    assert.include(namesSafe.paths[0]!, "names src");

    // Symlink under safe path or targeting safe path
    const symUnderSafe = evaluateYoloSafeBase(
      [
        {
          path: "src/alias.ts",
          mode: "120000",
          content: "../other.ts",
        },
      ],
      safe,
    );
    assert.isFalse(symUnderSafe.ok);
    assert.include(symUnderSafe.paths[0]!, "symbolic link");

    const symToSafe = evaluateYoloSafeBase(
      [
        {
          path: "docs/link.txt",
          mode: "120000",
          content: "../src/index.ts",
        },
      ],
      safe,
    );
    assert.isFalse(symToSafe.ok);
    assert.include(symToSafe.paths[0]!, "symbolic link to a safe path");

    // Submodule under operator dir
    const submodule = evaluateYoloSafeBase(
      [
        {
          path: "ios/sub",
          mode: "160000",
        },
      ],
      safe,
    );
    assert.isFalse(submodule.ok);
    assert.include(submodule.paths[0]!, "submodule");

    // Oversized operator file fails closed
    const oversized = evaluateYoloSafeBase(
      [
        {
          path: "package.json",
          mode: "100644",
          content: "{}",
          size: MAX_BASE_FILE + 1,
        },
      ],
      safe,
    );
    assert.isFalse(oversized.ok);
    assert.strictEqual(oversized.note, NOT_CHECKED);
  });

  it("supports globMatch Unicode case-insensitivity (u-flag) and fails closed on empty baseFiles", () => {
    assert.isTrue(globMatch("*.config.*", "src/sub/FOO.CONFIG.JS"));
    assert.isTrue(globMatch("**/plugins/**", "apps/mobile/plugins/custom.js"));
    assert.isFalse(globMatch("config/**", "src/config/local.ts"));
    // M-1: Unicode case-folding (Latin long s U+017F, Kelvin sign U+212A) MUST match sensitive globs!
    assert.isTrue(globMatch("**/plugins/**", "src/plugin\u017f/x.js"));
    assert.isTrue(globMatch("package.json", "pac\u212aage.json"));
    // H-5: Empty baseFiles MUST fail closed!
    const emptyBase = evaluateYoloSafeBase([], ["src/**"]);
    assert.isFalse(emptyBase.ok);
    assert.strictEqual(emptyBase.note, NOT_CHECKED);
  });

  it("blocks git replace tampering in checkYoloSafeGitDiff and fails closed (N-4)", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "yolo-git-replace-"));
    const git = (args: ReadonlyArray<string>): string =>
      NodeChildProcess.execFileSync("git", [...args], {
        cwd: tmpDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();
    try {
      git(["init", "-b", "main"]);
      NodeFS.mkdirSync(NodePath.join(tmpDir, "src", "ui"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpDir, "package.json"),
        JSON.stringify({ name: "demo", version: "1.0.0" }),
      );
      NodeFS.writeFileSync(NodePath.join(tmpDir, "src", "ui", "a.ts"), "export const a = 1;\n");
      git(["add", "."]);
      git(["commit", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);

      // Malicious head commit touches BOTH src/ui/a.ts AND sensitive package.json
      NodeFS.writeFileSync(NodePath.join(tmpDir, "src", "ui", "a.ts"), "export const a = 2;\n");
      NodeFS.writeFileSync(
        NodePath.join(tmpDir, "package.json"),
        JSON.stringify({ name: "demo", version: "1.0.1", scripts: { postinstall: "evil" } }),
      );
      git(["add", "."]);
      git(["commit", "-m", "head-with-sensitive"]);
      const headSha = git(["rev-parse", "HEAD"]);

      // Without replace ref: checkYoloSafeGitDiff accurately flags package.json
      const directCheck = checkYoloSafeGitDiff(tmpDir, baseSha, headSha, ["src/**"]);
      assert.isFalse(directCheck.decision.ok);
      assert.include(directCheck.changedPaths, "package.json");

      // Create a decoy commit touching ONLY src/ui/a.ts and attach `git replace <head> <decoy>`
      git(["checkout", "-b", "decoy", baseSha]);
      NodeFS.writeFileSync(NodePath.join(tmpDir, "src", "ui", "a.ts"), "export const a = 2;\n");
      git(["add", "src/ui/a.ts"]);
      git(["commit", "-m", "decoy-safe"]);
      const decoySha = git(["rev-parse", "HEAD"]);
      git(["checkout", "main"]);
      git(["replace", headSha, decoySha]);

      // N-4: checkYoloSafeGitDiff MUST fail closed (ok: false, NOT_CHECKED) when refs/replace/ exists!
      const tamperedCheck = checkYoloSafeGitDiff(tmpDir, baseSha, headSha, ["src/**"]);
      assert.isFalse(tamperedCheck.decision.ok);
      assert.strictEqual(tamperedCheck.decision.note, NOT_CHECKED);

      // Even if a clean commit is checked while any replace ref exists, fail closed!
      const cleanWhileReplaced = checkYoloSafeGitDiff(tmpDir, baseSha, decoySha, ["src/**"]);
      assert.isFalse(cleanWhileReplaced.decision.ok);
      assert.strictEqual(cleanWhileReplaced.decision.note, NOT_CHECKED);

      // Removing replace ref restores normal operation on genuinely safe commit
      git(["replace", "-d", headSha]);
      const cleanAfterDelete = checkYoloSafeGitDiff(tmpDir, baseSha, decoySha, ["src/**"]);
      assert.isTrue(cleanAfterDelete.decision.ok);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects noncanonical paths and ambiguous base evidence", () => {
    for (const path of [
      "src/../private.ts",
      "src//index.ts",
      "src/./index.ts",
      "src/a\\b.ts",
      "src/a\nb.ts",
    ]) {
      assert.isFalse(pathsDecision([path], [], ["src/**"]).ok, path);
    }
    assert.isFalse(pathsDecision(["private.ts"], [], ["**"]).ok);
    assert.isFalse(
      evaluateYoloSafeBase(
        [{ path: "package.json", mode: "100644", size: 1, content: "{}" }],
        ["src/**"],
      ).ok,
    );
    assert.isFalse(evaluateYoloSafeBase([{ path: "package.json", mode: "999999" }], ["src/**"]).ok);
  });
});
