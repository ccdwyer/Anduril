import {
  NonNegativeInt,
  Sha256Hex,
  TrimmedNonEmptyString,
  type CompatibilityMatrixRow,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  CompatibilityMatrixPanel,
  ConnectedCompatibilityMatrixPanel,
  compatibilityRowKey,
} from "./CompatibilityMatrixPanel";
import { factoryProvidersEnvironment, setDeploymentProviderEnabled } from "./compatibilityRpc";

const DIGEST = Sha256Hex.make("f".repeat(64));

const SAMPLE_ROWS: ReadonlyArray<CompatibilityMatrixRow> = [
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
      unsupportedNotes: ["Native mid-turn steering unsupported; interactive builder forbidden."],
      qualifiedAtMs: NonNegativeInt.make(1_700_000_000_000),
      evidenceDigestSha256: DIGEST,
    },
    updatedAtMs: NonNegativeInt.make(1_700_000_000_000),
  },
  {
    family: "google_gemini",
    harnessName: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
    os: "macos",
    status: "qualified",
    enabledForDeployment: false,
    profile: {
      family: "google_gemini",
      harnessName: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
      os: "macos",
      track: "interactive",
      supportedRoles: ["refiner", "builder", "reviewer", "verifier", "planner"],
      nativeSteering: "verified",
      safeFallback: true,
      interruption: "verified",
      evidenceAccess: true,
      recovery: true,
      modelId: TrimmedNonEmptyString.make("gemini-2.5-pro"),
      unsupportedNotes: [],
      qualifiedAtMs: NonNegativeInt.make(1_700_000_000_000),
      evidenceDigestSha256: DIGEST,
    },
    updatedAtMs: NonNegativeInt.make(1_700_000_000_000),
  },
  {
    family: "openai_codex",
    harnessName: TrimmedNonEmptyString.make("Codex"),
    os: "windows",
    status: "untested",
    enabledForDeployment: false,
    profile: null,
    updatedAtMs: NonNegativeInt.make(0),
  },
];

describe("CompatibilityMatrixPanel (E-13 Tested-Only Matrix UI)", () => {
  it("renders tested-only rows, highlights untested cells, shows noninteractive builder warning & unsupported notes, and handles deployment toggles", async () => {
    const onToggle = vi.fn();

    await using screen = await render(
      <CompatibilityMatrixPanel
        rows={SAMPLE_ROWS}
        canToggleDeployment={true}
        onToggleEnabled={onToggle}
      />,
    );

    expect(screen.getByTestId("compat-summary-counts").element().textContent).toContain(
      "3 tested · 1 untested · 2 enabled",
    );

    // Untested row explicitly displays `untested` status and `Not yet tested` placeholder.
    await expect
      .element(screen.getByTestId("compat-status-openai_codex-windows"))
      .toHaveTextContent("untested");
    await expect
      .element(screen.getByTestId("compat-untested-cell-openai_codex-windows"))
      .toHaveTextContent("Not yet tested");

    // Noninteractive Meta Muse Code shows `builder forbidden` badge and explicit unsupported capability notes.
    await expect
      .element(screen.getByTestId("compat-track-meta_muse_code-linux"))
      .toHaveTextContent("noninteractive");
    await expect
      .element(screen.getByTestId("compat-no-builder-badge-meta_muse_code-linux"))
      .toHaveTextContent("builder forbidden");
    await expect
      .element(screen.getByTestId("compat-unsupported-meta_muse_code-linux"))
      .toHaveTextContent("Native mid-turn steering unsupported; interactive builder forbidden.");

    // Google Gemini shows recorded exact modelId and Disabled toggle -> clicking requests enable=true.
    await expect
      .element(screen.getByTestId("compat-model-google_gemini-macos"))
      .toHaveTextContent("gemini-2.5-pro");
    const geminiToggle = screen.getByTestId("compat-toggle-enabled-google_gemini-macos");
    await expect.element(geminiToggle).toHaveTextContent("Disabled");
    await geminiToggle.click();

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle.mock.calls[0]?.[0]?.family).toBe("google_gemini");
    expect(onToggle.mock.calls[0]?.[1]).toBe(true);

    // Filter to Windows OS -> only the untested Codex Windows row remains visible.
    await screen.getByTestId("compat-filter-os-windows").click();
    await expect.element(screen.getByTestId("compat-row-openai_codex-windows")).toBeVisible();
    expect(screen.getByTestId("compat-row-anthropic_claude_code-macos").query()).toBeNull();

    // Unchecking "Show untested" while filtered to Windows shows empty state cleanly.
    await screen.getByTestId("compat-toggle-show-untested").click();
    await expect.element(screen.getByTestId("compat-empty-state")).toBeVisible();

    // Keep Wave 2 connected container & RPC exports referenced for knip verification.
    expect(typeof ConnectedCompatibilityMatrixPanel).toBe("function");
    expect(typeof factoryProvidersEnvironment.listCompatibilityMatrix).toBe("function");
    expect(typeof factoryProvidersEnvironment.getHarnessProfile).toBe("function");
    expect(typeof setDeploymentProviderEnabled).toBe("function");
    expect(compatibilityRowKey(SAMPLE_ROWS[0]!)).toBe("anthropic_claude_code:macos:Claude Code");
  });
});
