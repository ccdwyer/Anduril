import { describe, expect, it } from "vite-plus/test";

import {
  formatPreflightHuman,
  runPreflight,
  type CommandRunResult,
  type PreflightProbe,
} from "./preflight.ts";

function makeHealthyProbe(overrides?: {
  readonly platform?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly files?: ReadonlySet<string>;
  readonly writable?: boolean;
  readonly commands?: Readonly<Record<string, CommandRunResult>>;
}): PreflightProbe {
  const defaultCommands: Record<string, CommandRunResult> = {
    "sw_vers -productVersion": { exitCode: 0, stdout: "15.2\n", stderr: "" },
    "node -v": { exitCode: 0, stdout: "v25.1.0\n", stderr: "" },
    "pnpm --version": { exitCode: 0, stdout: "10.12.0\n", stderr: "" },
    "vp --version": { exitCode: 0, stdout: "vite-plus 1.8.0\n", stderr: "" },
    "git --version": { exitCode: 0, stdout: "git version 2.47.0\n", stderr: "" },
    "python3 --version": { exitCode: 0, stdout: "Python 3.12.7\n", stderr: "" },
    "xcode-select -p": {
      exitCode: 0,
      stdout: "/Applications/Xcode.app/Contents/Developer\n",
      stderr: "",
    },
    "xcodebuild -version": {
      exitCode: 0,
      stdout: "Xcode 16.2\nBuild version 16C5032a\n",
      stderr: "",
    },
    "pod --version": { exitCode: 0, stdout: "1.16.2\n", stderr: "" },
    "xcrun simctl list runtimes --json": {
      exitCode: 0,
      stdout: JSON.stringify({
        runtimes: [
          {
            name: "iOS 18.2",
            identifier: "com.apple.CoreSimulator.SimRuntime.iOS-18-2",
            platform: "iOS",
            isAvailable: true,
          },
        ],
      }),
      stderr: "",
    },
    "security find-identity -v -p codesigning": {
      exitCode: 0,
      stdout:
        '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Operator (TEAMID)"\n     1 valid identities found\n',
      stderr: "",
    },
    "eas --version": { exitCode: 0, stdout: "eas-cli/16.0.0 darwin-arm64\n", stderr: "" },
    "eas whoami": { exitCode: 0, stdout: "pilot-operator\n", stderr: "" },
    "claude --version": { exitCode: 0, stdout: "1.0.30 (Claude Code)\n", stderr: "" },
    "claude auth status": { exitCode: 0, stdout: "Logged in\n", stderr: "" },
    "codex --version": { exitCode: 0, stdout: "codex-cli 0.30.0\n", stderr: "" },
    "codex login status": { exitCode: 0, stdout: "Logged in\n", stderr: "" },
    ...overrides?.commands,
  };

  const files =
    overrides?.files ?? new Set(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]);

  return {
    platform: overrides?.platform ?? "darwin",
    env: overrides?.env ?? {},
    homeDir: overrides?.homeDir ?? "/tmp/pilot-home",
    runCommand: (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      return defaultCommands[key] ?? { exitCode: 127, stdout: "", stderr: `${cmd}: not found` };
    },
    fileExists: (targetPath) => files.has(targetPath),
    isWritableDir: (dirPath) =>
      overrides?.writable === false
        ? { ok: false, detail: `EACCES: permission denied on ${dirPath}` }
        : { ok: true, detail: `Writable directory: ${dirPath}` },
  };
}

describe("B2-12 starter preflight checker", () => {
  it("passes cleanly when all required and device-preview prerequisites are healthy", () => {
    const report = runPreflight({
      probe: makeHealthyProbe(),
      stateDir: "/tmp/pilot-home/.local/state/software-factory",
      requireDevicePreview: true,
    });

    expect(report.ok).toBe(true);
    expect(report.missingRequired).toEqual([]);
    expect(report.missingDevicePreview).toEqual([]);
    expect(formatPreflightHuman(report)).toContain("Preflight PASSED");
  });

  it("keeps EAS / Apple signing checks optional for local simulator runs while labelling them clearly", () => {
    const report = runPreflight({
      probe: makeHealthyProbe({
        commands: {
          "security find-identity -v -p codesigning": {
            exitCode: 0,
            stdout: "     0 valid identities found\n",
            stderr: "",
          },
          "eas --version": { exitCode: 127, stdout: "", stderr: "eas: command not found" },
          "eas whoami": { exitCode: 127, stdout: "", stderr: "eas: command not found" },
        },
      }),
      requireDevicePreview: false,
    });

    expect(report.ok).toBe(true);
    expect(report.missingRequired).toEqual([]);
    expect(report.missingDevicePreview).toEqual(
      expect.arrayContaining([
        expect.stringContaining("apple_signing_identity"),
        expect.stringContaining("eas_cli"),
        expect.stringContaining("expo_auth"),
      ]),
    );

    // Promoting to --require-device-preview turns those exact items into failures.
    const strict = runPreflight({
      probe: makeHealthyProbe({
        commands: {
          "security find-identity -v -p codesigning": {
            exitCode: 0,
            stdout: "     0 valid identities found\n",
            stderr: "",
          },
          "eas --version": { exitCode: 127, stdout: "", stderr: "eas: command not found" },
        },
      }),
      requireDevicePreview: true,
    });
    expect(strict.ok).toBe(false);
    expect(formatPreflightHuman(strict)).toContain("apple_signing_identity");
    expect(formatPreflightHuman(strict)).toContain("eas_cli");
    expect(formatPreflightHuman(strict)).toContain("expo_auth");
  });

  it("explicitly names every missing required prerequisite and provides remediation commands", () => {
    const probe = makeHealthyProbe({
      files: new Set(),
      writable: false,
      commands: {
        "sw_vers -productVersion": { exitCode: 0, stdout: "13.6\n", stderr: "" },
        "node -v": { exitCode: 0, stdout: "v20.11.0\n", stderr: "" },
        "pnpm --version": { exitCode: 127, stdout: "", stderr: "not found" },
        "vp --version": { exitCode: 127, stdout: "", stderr: "not found" },
        "pnpm exec vp --version": { exitCode: 127, stdout: "", stderr: "not found" },
        "git --version": { exitCode: 127, stdout: "", stderr: "not found" },
        "python3 --version": { exitCode: 127, stdout: "", stderr: "not found" },
        "xcode-select -p": { exitCode: 2, stdout: "", stderr: "no developer directory" },
        "xcodebuild -version": { exitCode: 1, stdout: "", stderr: "xcodebuild missing" },
        "pod --version": { exitCode: 127, stdout: "", stderr: "pod not found" },
        "xcrun simctl list runtimes --json": {
          exitCode: 0,
          stdout: JSON.stringify({ runtimes: [] }),
          stderr: "",
        },
        "claude --version": { exitCode: 0, stdout: "1.0.30\n", stderr: "" },
        "claude auth status": { exitCode: 1, stdout: "", stderr: "not logged in" },
        "codex --version": { exitCode: 127, stdout: "", stderr: "codex not found" },
      },
    });

    const report = runPreflight({
      probe,
      stateDir: "/readonly/state-dir",
    });

    expect(report.ok).toBe(false);
    const expectedIds = [
      "macos",
      "node",
      "pnpm",
      "vp",
      "git",
      "python3",
      "xcode",
      "cocoapods",
      "chromium",
      "ios_simulator_runtime",
      "harness_claude",
      "harness_codex",
      "state_dir",
    ];
    for (const id of expectedIds) {
      const check = report.checks.find((c) => c.id === id);
      expect(check, `Expected check ${id}`).toBeDefined();
      expect(check?.status, `Expected ${id} to fail`).toBe("fail");
      expect(check?.remediation, `Expected remediation for ${id}`).toBeTruthy();
      expect(report.missingRequired.join("\n")).toContain(id);
    }

    const human = formatPreflightHuman(report);
    expect(human).toContain("Preflight FAILED");
    for (const id of expectedIds) {
      expect(human).toContain(id);
    }
  });

  it("flags non-portable machine-specific user paths configured in environment variables", () => {
    const report = runPreflight({
      probe: makeHealthyProbe({
        homeDir: "/Users/pilot-user",
        env: {
          FACTORY_TOOL_DIR: "/Users/other-machine-owner/custom-tools",
        },
      }),
      stateDir: "/Users/pilot-user/.local/state/software-factory",
    });

    expect(report.ok).toBe(false);
    const portability = report.checks.find((c) => c.id === "host_portability");
    expect(portability?.status).toBe("fail");
    expect(portability?.detail).toContain("FACTORY_TOOL_DIR");
  });
});
