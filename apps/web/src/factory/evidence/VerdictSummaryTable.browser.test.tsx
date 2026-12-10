import {
  ArtifactId,
  CriterionId,
  ExceptionWaiverId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringAuthorId,
  SteeringDecisionId,
  TrimmedNonEmptyString,
  VerdictId,
  type CriterionSpec,
  type RunAcceptance,
  type SuiteAccounting,
  type VerdictRecord,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { VerdictSummaryTable } from "./VerdictSummaryTable";

const SHA = "a".repeat(64);
const requestId = FactoryRequestId.make("req:1");
const runId = FactoryRunId.make("run:1");
const stepId = FactoryStepId.make("step:web");
const attemptId = FactoryAttemptId.make("attempt:1");
const rev = FactoryIntentRevision.make(2);

const makeCriterion = (id: string, title: string, platform: "web" | "ios"): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId,
  intentRevision: rev,
  platform,
  title: TrimmedNonEmptyString.make(title),
  expectationText: TrimmedNonEmptyString.make(`Expectation for ${title}`),
  textSha256: SHA,
  scopeStepIds: [stepId],
  createdAtMs: 1_700_000_000_000,
});

describe("VerdictSummaryTable (B2-3)", () => {
  it("renders all four verdict badges, suite accounting, expected vs observed diff, and not-accepted banner", async () => {
    const cPass = makeCriterion("c:pass", "Home heading visible", "web");
    const cFail = makeCriterion("c:fail", "Form validates email", "web");
    const cBlocked = makeCriterion("c:blocked", "Deep link opens screen", "ios");
    const cExc = makeCriterion("c:exc", "Legacy tooltip copy", "web");

    const verdicts: ReadonlyArray<VerdictRecord> = [
      {
        verdictId: VerdictId.make("v:1"),
        criterionId: cPass.criterionId,
        requestId,
        runId,
        attemptId,
        intentRevision: rev,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
        pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
        verdict: "pass",
        executed: true,
        expectedSummary: "Heading displays Dashboard",
        observedSummary: "Found <h1>Dashboard</h1>",
        blockedCause: null,
        waiver: null,
        artifactIds: [ArtifactId.make("art:1")],
        recordedAtMs: 1_700_000_001_000,
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      },
      {
        verdictId: VerdictId.make("v:2"),
        criterionId: cFail.criterionId,
        requestId,
        runId,
        attemptId,
        intentRevision: rev,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
        pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
        verdict: "fail",
        executed: true,
        expectedSummary: "Rejects malformed email",
        observedSummary: "Form submitted invalid email",
        blockedCause: null,
        waiver: null,
        artifactIds: [ArtifactId.make("art:2")],
        recordedAtMs: 1_700_000_002_000,
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      },
      {
        verdictId: VerdictId.make("v:3"),
        criterionId: cBlocked.criterionId,
        requestId,
        runId,
        attemptId,
        intentRevision: rev,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.ios"),
        pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
        verdict: "blocked",
        executed: false,
        expectedSummary: "Deep link opens detail screen",
        observedSummary: "Simulator boot skipped",
        blockedCause: "no_check_executed",
        waiver: null,
        artifactIds: [],
        recordedAtMs: 1_700_000_003_000,
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      },
      {
        verdictId: VerdictId.make("v:4"),
        criterionId: cExc.criterionId,
        requestId,
        runId,
        attemptId,
        intentRevision: rev,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
        pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
        verdict: "exception",
        executed: true,
        expectedSummary: "Old tooltip string",
        observedSummary: "Updated copy approved",
        blockedCause: null,
        waiver: {
          waiverId: ExceptionWaiverId.make("w:1"),
          decisionId: SteeringDecisionId.make("dec:1"),
          intentRevision: rev,
          grantedBy: SteeringAuthorId.make("environment-owner"),
          rationale: TrimmedNonEmptyString.make("Copy change intentionally deferred to rev 3."),
          alternativesConsidered: ["Revert tooltip copy"],
          grantedAtMs: 1_700_000_004_000,
        },
        artifactIds: [],
        recordedAtMs: 1_700_000_004_000,
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      },
    ];

    const accounting: SuiteAccounting = {
      total: 4,
      executed: 3,
      passed: 1,
      failed: 1,
      blocked: 1,
      excepted: 1,
    };
    const acceptance: RunAcceptance = {
      requestId,
      runId,
      intentRevision: rev,
      accepted: false,
      accounting,
      blockingReasons: [
        "Criterion c:fail failed.",
        "Criterion c:blocked blocked (no_check_executed).",
      ],
    };

    const onGrantException = vi.fn();

    await using screen = await render(
      <VerdictSummaryTable
        criteria={[cPass, cFail, cBlocked, cExc]}
        verdicts={verdicts}
        accounting={accounting}
        acceptance={acceptance}
        canGrantException
        onGrantException={onGrantException}
      />,
    );

    const bannerText = screen.getByTestId("verdict-acceptance-banner").element().textContent;
    expect(bannerText).toContain("Run not accepted");

    const accountingText = screen.getByTestId("verdict-suite-accounting").element().textContent;
    expect(accountingText).toContain("Total: 4");
    expect(accountingText).toContain("Executed: 3");
    expect(accountingText).toContain("Passed: 1");
    expect(accountingText).toContain("Failed: 1");
    expect(accountingText).toContain("Blocked: 1");
    expect(accountingText).toContain("Excepted: 1");

    await expect.element(screen.getByTestId("verdict-badge-c:pass")).toHaveTextContent("pass");
    await expect.element(screen.getByTestId("verdict-badge-c:fail")).toHaveTextContent("fail");
    await expect
      .element(screen.getByTestId("verdict-badge-c:blocked"))
      .toHaveTextContent("blocked");
    await expect.element(screen.getByTestId("verdict-badge-c:exc")).toHaveTextContent("exception");
    expect(screen.getByTestId("verdict-row-c:fail").element().textContent).toContain(
      "Form submitted invalid email",
    );
    expect(screen.getByTestId("verdict-waiver-c:exc").element().textContent).toContain(
      "Copy change intentionally deferred to rev 3.",
    );

    // Exercise revision-bound exception waiver submission on the failed criterion.
    await userEvent.click(screen.getByTestId("grant-exception-button-c:fail"));
    await userEvent.type(
      screen.getByTestId("waiver-rationale-c:fail"),
      "Known validation edge case tracked in follow-up.",
    );
    await userEvent.type(
      screen.getByTestId("waiver-alternatives-c:fail"),
      "Block preview\nFix regex immediately",
    );
    await userEvent.click(screen.getByTestId("waiver-submit-c:fail"));

    expect(onGrantException).toHaveBeenCalledWith({
      criterionId: cFail.criterionId,
      rationale: "Known validation edge case tracked in follow-up.",
      alternativesConsidered: ["Block preview", "Fix regex immediately"],
    });
  });

  it("renders Run accepted banner when all criteria pass", async () => {
    const cPass = makeCriterion("c:ok", "Loads fast", "web");
    const accounting: SuiteAccounting = {
      total: 1,
      executed: 1,
      passed: 1,
      failed: 0,
      blocked: 0,
      excepted: 0,
    };
    const acceptance: RunAcceptance = {
      requestId,
      runId,
      intentRevision: rev,
      accepted: true,
      accounting,
      blockingReasons: [],
    };
    await using screen = await render(
      <VerdictSummaryTable
        criteria={[cPass]}
        verdicts={[
          {
            verdictId: VerdictId.make("v:ok"),
            criterionId: cPass.criterionId,
            requestId,
            runId,
            attemptId,
            intentRevision: rev,
            pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
            pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
            verdict: "pass",
            executed: true,
            expectedSummary: "Page renders",
            observedSummary: "Rendered cleanly",
            blockedCause: null,
            waiver: null,
            artifactIds: [ArtifactId.make("art:ok")],
            recordedAtMs: 1_700_000_000_000,
            invalidatedAtMs: null,
            invalidatedByCommandId: null,
            valid: true,
          },
        ]}
        accounting={accounting}
        acceptance={acceptance}
      />,
    );

    expect(screen.getByTestId("verdict-acceptance-banner").element().textContent).toContain(
      "Run accepted",
    );
  });
});
