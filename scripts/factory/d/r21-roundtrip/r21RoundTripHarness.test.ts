import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { describe, expect, it } from "vite-plus/test";

import {
  R21_TRUSTED_ACTIONS,
  buildNoCodeAdminWorkflowSpecs,
  convertC2PilotWorkflowToDefinitionV1,
  loadC2PilotWorkflowsFile,
  renderR21GateEvidenceMarkdown,
  runR21RoundTripQualification,
  validateDeclarativeWorkflow,
} from "./r21RoundTripHarness.ts";

describe("Milestone D R21 3-Graph Reference Round-Trip Harness", () => {
  it("validates and losslessly round-trips all 3 frozen C2 pilot reference graphs with 100% execution-semantics equality (0 drift)", () => {
    const report = runR21RoundTripQualification();

    expect(report.passed).toBe(true);
    expect(report.referenceGraphsTotal).toBe(3);
    expect(report.referenceGraphsPassed).toBe(3);
    expect(report.referenceGraphsZeroDrift).toBe(true);

    const refIds = report.referenceResults.map((r) => r.workflowId);
    expect(refIds).toEqual([
      "feature-verified-preview",
      "incident-triage-verify",
      "timeout-cancel-recovery",
    ]);

    for (const result of report.referenceResults) {
      expect(result.passed).toBe(true);
      expect(result.validationPassed).toBe(true);
      expect(result.validationIssues).toEqual([]);
      expect(result.semanticEquivalent).toBe(true);
      expect(result.opaqueRefsPreserved).toBe(true);
      expect(result.extensionsPreserved).toBe(true);
      expect(result.layoutPreserved).toBe(true);
      expect(result.drifts).toEqual([]);
      expect(result.beforeSha256).toBe(result.afterSha256);
      expect(result.callNodeCount).toBeGreaterThanOrEqual(1);
      expect(result.approvalGateCount).toBeGreaterThanOrEqual(1);
      expect(result.fanOutPairCount).toBeGreaterThanOrEqual(1);
      expect(result.opaqueTrustedActionCount).toBeGreaterThanOrEqual(1);
      expect(result.extensionKeyCount).toBeGreaterThanOrEqual(4);
    }
  });

  it("validates both no-code admin-authored workflows (Call + detached Send Task) and verifies D-9 publish/rollback in-flight pinning", () => {
    const report = runR21RoundTripQualification();

    expect(report.adminWorkflowsTotal).toBe(2);
    expect(report.adminWorkflowsPassed).toBe(2);

    const callSpec = report.adminWorkflowResults.find(
      (r) => r.workflowId === "admin-nocode-feature-call",
    );
    expect(callSpec?.passed).toBe(true);
    expect(callSpec?.callNodeCount).toBe(1);
    expect(callSpec?.approvalGateCount).toBe(1);
    expect(callSpec?.opaqueTrustedActionCount).toBe(1);

    const sendSpec = report.adminWorkflowResults.find(
      (r) => r.workflowId === "admin-nocode-detached-rollback",
    );
    expect(sendSpec?.passed).toBe(true);
    expect(sendSpec?.sendTaskNodeCount).toBe(1);
    expect(sendSpec?.opaqueTrustedActionCount).toBe(1);

    expect(report.rollbackDrill.passed).toBe(true);
    expect(report.rollbackDrill.activeVersionAfterV2Publish).toBe(2);
    expect(report.rollbackDrill.activeVersionAfterRollback).toBe(1);
    expect(report.rollbackDrill.inFlightV1CompletedUnderV1).toBe(true);
    expect(report.rollbackDrill.v1Sha256).not.toBe(report.rollbackDrill.v2Sha256);
  });

  it("detects opaque trusted_action hash drift, inline code attempts, and interactive slot deadlocks", () => {
    const pilotFile = loadC2PilotWorkflowsFile();
    const def = convertC2PilotWorkflowToDefinitionV1(pilotFile.workflows[0]!, pilotFile);

    // Tamper trusted_action SHA-256 -> validator must reject with trusted_action_hash_mismatch.
    const tamperedHash = {
      ...def,
      nodes: def.nodes.map((node) =>
        node.kind === "trusted_action"
          ? {
              ...node,
              trustedAction: {
                ...node.trustedAction,
                contentSha256: Sha256Hex.make("0".repeat(64)),
              },
            }
          : node,
      ),
    };
    const hashCheck = validateDeclarativeWorkflow(tamperedHash, R21_TRUSTED_ACTIONS);
    expect(hashCheck.valid).toBe(false);
    expect(hashCheck.issues.some((i) => i.code === "trusted_action_hash_mismatch")).toBe(true);

    // Inline code attempt in extensions -> validator must reject with inline_code_forbidden.
    const inlineAttempt = {
      ...def,
      nodes: def.nodes.map((node) =>
        node.nodeId === def.entryNodeId
          ? {
              ...node,
              extensions: { ...node.extensions, scriptSource: "console.log('nope')" },
            }
          : node,
      ),
    };
    const inlineCheck = validateDeclarativeWorkflow(inlineAttempt, R21_TRUSTED_ACTIONS);
    expect(inlineCheck.valid).toBe(false);
    expect(inlineCheck.issues.some((i) => i.code === "inline_code_forbidden")).toBe(true);

    // Call requiring interactive slot with slotHandoff: "none" -> interactive_slot_deadlock.
    const { callWorkflow } = buildNoCodeAdminWorkflowSpecs();
    const deadlockedCall = {
      ...callWorkflow,
      nodes: callWorkflow.nodes.map((node) =>
        node.kind === "call"
          ? {
              ...node,
              slotHandoff: "none" as const,
              childRequiresInteractiveSlot: true,
            }
          : node,
      ),
    };
    const deadlockCheck = validateDeclarativeWorkflow(deadlockedCall, R21_TRUSTED_ACTIONS);
    expect(deadlockCheck.valid).toBe(false);
    expect(deadlockCheck.issues.some((i) => i.code === "interactive_slot_deadlock")).toBe(true);

    // Round-trip adapter that drops an extension must fail R21 qualification cleanly.
    const driftingReport = runR21RoundTripQualification({
      canvasRoundTrip: (input) => ({
        ...input,
        extensions: undefined,
        layout: {
          ...input.layout,
          [WorkflowNodeId.make("ghost")]: { x: 1, y: 1 },
        },
        version: PositiveInt.make(input.version),
      }),
    });
    expect(driftingReport.passed).toBe(false);
    expect(driftingReport.referenceGraphsZeroDrift).toBe(false);
  });

  it("emits a sanitized § 3.8 Gate Evidence Markdown report with D-11 marked PENDING_EXTERNAL and zero local paths", () => {
    const report = runR21RoundTripQualification();
    const markdown = renderR21GateEvidenceMarkdown(report);

    expect(markdown).toContain("§ 3.8 Gate Evidence Report");
    expect(markdown).toContain("`feature-verified-preview`");
    expect(markdown).toContain("`incident-triage-verify`");
    expect(markdown).toContain("`timeout-cancel-recovery`");
    expect(markdown).toContain("`admin-nocode-feature-call`");
    expect(markdown).toContain("`admin-nocode-detached-rollback`");
    expect(markdown).toContain("PASS (LOCAL_ONLY)");
    expect(markdown).toContain("PENDING_EXTERNAL");
    expect(markdown).toContain("docs/factory/d/admin-pilot-guide.md");
    expect(markdown).toContain("docs/factory/d/role-list-handoff-to-e.md");
    // Ensure zero local machine paths leak into gate evidence.
    expect(markdown).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
  });
});
