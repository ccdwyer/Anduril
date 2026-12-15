// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs bash script in an isolated temp directory for S2-26 verification.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verifies Xauthority file permissions and teardown cleanup.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves paths inside temporary test directory.
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const SCRIPT_PATH = NodePath.resolve(import.meta.dirname, "linux-web-display.sh");

describe("linux-web-display.sh (S2-26 per-project Xauthority)", () => {
  it("passes -auth with a per-project 0600 Xauthority file to Xvfb and cleans it on teardown", () => {
    const script = NodeFS.readFileSync(SCRIPT_PATH, "utf8");
    expect(script).toContain('-auth "${XAUTH_FILE}"');
    expect(script).toContain('chmod 0600 "${XAUTH_FILE}"');

    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-xauth-test-"));
    const fakeBin = NodePath.join(tmpRoot, "bin");
    const stateDir = NodePath.join(tmpRoot, "state-proj-alpha");
    const argsLog = NodePath.join(tmpRoot, "xvfb-args.log");
    NodeFS.mkdirSync(fakeBin, { recursive: true });

    try {
      // Stub Xvfb, xauth, and chromium so the script runs cleanly without requiring X11/Chromium.
      NodeFS.writeFileSync(
        NodePath.join(fakeBin, "Xvfb"),
        ["#!/usr/bin/env bash", `printf '%s\n' "$@" > "${argsLog}"`, "sleep 30 &", "wait $!"].join(
          "\n",
        ),
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(fakeBin, "xauth"),
        [
          "#!/usr/bin/env bash",
          'if [[ "${1:-}" == "-f" ]]; then',
          '  touch "$2"',
          "fi",
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(fakeBin, "chromium"), "#!/usr/bin/env bash\nexit 0\n", {
        mode: 0o755,
      });

      const env = {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };

      const startOut = NodeChildProcess.execFileSync(
        "bash",
        [
          SCRIPT_PATH,
          "--display",
          ":177",
          "--state-dir",
          stateDir,
          "--chromium-bin",
          NodePath.join(fakeBin, "chromium"),
        ],
        { env, encoding: "utf8" },
      );
      const parsed = JSON.parse(startOut.trim()) as {
        readonly ok: boolean;
        readonly xauthFile: string;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.xauthFile).toBe(NodePath.join(stateDir, "Xauthority"));
      expect(NodeFS.existsSync(parsed.xauthFile)).toBe(true);
      expect(NodeFS.statSync(parsed.xauthFile).mode & 0o777).toBe(0o600);

      // Wait briefly for the background Xvfb stub to flush its args log.
      for (let i = 0; i < 20 && !NodeFS.existsSync(argsLog); i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
      const recordedArgs = NodeFS.readFileSync(argsLog, "utf8");
      expect(recordedArgs).toContain("-auth");
      expect(recordedArgs).toContain(parsed.xauthFile);

      // Teardown stops Xvfb and removes the per-project Xauthority file cleanly.
      const teardownOut = NodeChildProcess.execFileSync(
        "bash",
        [SCRIPT_PATH, "--display", ":177", "--state-dir", stateDir, "--teardown"],
        { env, encoding: "utf8" },
      );
      const teardownParsed = JSON.parse(teardownOut.trim()) as {
        readonly ok: boolean;
        readonly xauthWiped: boolean;
      };
      expect(teardownParsed.ok).toBe(true);
      expect(teardownParsed.xauthWiped).toBe(true);
      expect(NodeFS.existsSync(parsed.xauthFile)).toBe(false);
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
