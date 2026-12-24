import { assert, describe, it } from "@effect/vitest";
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { CompatibilityMatrixRow } from "@t3tools/contracts/factoryProviders";

import {
  renderCompatibilityMatrixMarkdown,
  summarizeCompatibilityMatrix,
} from "./CompatibilityMatrix.ts";

const DIGEST = Sha256Hex.make("c".repeat(64));

describe("CompatibilityMatrix (E-13 tested-only Markdown generator)", () => {
  it("renders tested-only rows, keeps untested cells explicitly marked untested, and lists unsupported notes", () => {
    const rows: ReadonlyArray<CompatibilityMatrixRow> = [
      {
        family: "anthropic_claude_code",
        harnessName: TrimmedNonEmptyString.make("Claude Code"),
        os: "macos",
        status: "qualified",
        enabledForDeployment: true,
        profile: {
          family: "anthropic_claude_code",
          harnessName: TrimmedNonEmptyString.make("Claude Code"),
          os: "macos",
          track: "interactive",
          supportedRoles: ["refiner", "builder", "reviewer", "verifier", "planner"],
          nativeSteering: "verified",
          safeFallback: true,
          interruption: "verified",
          evidenceAccess: true,
          recovery: true,
          modelId: TrimmedNonEmptyString.make("claude-sonnet-4-6"),
          unsupportedNotes: [],
          qualifiedAtMs: NonNegativeInt.make(1_700_000_000_000),
          evidenceDigestSha256: DIGEST,
        },
        updatedAtMs: NonNegativeInt.make(1_700_000_000_000),
      },
      {
        family: "meta_muse_code",
        harnessName: TrimmedNonEmptyString.make("Muse Code"),
        os: "linux",
        status: "partial",
        enabledForDeployment: true,
        profile: {
          family: "meta_muse_code",
          harnessName: TrimmedNonEmptyString.make("Muse Code"),
          os: "linux",
          track: "noninteractive",
          supportedRoles: ["reviewer", "verifier", "planner"],
          nativeSteering: "unsupported",
          safeFallback: true,
          interruption: "bounded_wait_only",
          evidenceAccess: true,
          recovery: true,
          modelId: TrimmedNonEmptyString.make("muse-code-v1"),
          unsupportedNotes: ["Native mid-turn steering unsupported; noninteractive only."],
          qualifiedAtMs: NonNegativeInt.make(1_700_000_000_000),
          evidenceDigestSha256: DIGEST,
        },
        updatedAtMs: NonNegativeInt.make(1_700_000_000_000),
      },
      {
        family: "google_gemini",
        harnessName: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
        os: "windows",
        status: "untested",
        enabledForDeployment: false,
        profile: null,
        updatedAtMs: NonNegativeInt.make(0),
      },
    ];

    const summary = summarizeCompatibilityMatrix(rows);
    assert.strictEqual(summary.totalRows, 3);
    assert.strictEqual(summary.qualifiedCount, 1);
    assert.strictEqual(summary.partialCount, 1);
    assert.strictEqual(summary.failedCount, 0);
    assert.strictEqual(summary.untestedCount, 1);
    assert.strictEqual(summary.enabledCount, 2);
    assert.deepStrictEqual(summary.testedFamilies, ["anthropic_claude_code", "meta_muse_code"]);
    assert.deepStrictEqual(summary.untestedFamilies, ["google_gemini"]);

    const md = renderCompatibilityMatrixMarkdown(rows, {
      generatedAtIso: "2026-12-08T00:00:00.000Z",
    });

    assert.include(md, "Provider & Platform Compatibility Matrix (E-13)");
    assert.include(md, "| `anthropic_claude_code` | Claude Code | `macos` | `qualified` |");
    assert.include(
      md,
      "| `meta_muse_code` | Muse Code | `linux` | `partial` | enabled | `noninteractive` |",
    );
    assert.include(
      md,
      "| `google_gemini` | Gemini (Antigravity / ACP) | `windows` | `untested` | disabled | - | - | - | - | - | - | - | - | - |",
    );
    assert.include(md, "Native mid-turn steering unsupported; noninteractive only.");
  });
});
