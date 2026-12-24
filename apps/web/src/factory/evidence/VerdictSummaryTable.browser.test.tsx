import "../../index.css";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  ArtifactId,
  CriterionId,
  ExceptionWaiverId,
  VerdictId,
  type CriterionSpec,
  type RunAcceptance,
  type SuiteAccounting,
  type VerdictRecord,
} from "@t3tools/contracts/factoryEvidence";
import { LOOK_WAITS, lookSentence } from "@t3tools/contracts/factoryIdeation";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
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
  it.each([
    ["waits for a person", "pass", false, [LOOK_WAITS], undefined, LOOK_WAITS],
    ["was judged by name", "pass", true, [], "Judged by Ada", "Judged by Ada"],
    ["was judged", "pass", true, [], undefined, "Judged by a person"],
    ["has a page that failed", "fail", false, ["c:look failed"], undefined, "A check failed."],
    [
      "lost its proof",
      "blocked",
      false,
      ["proof"],
      LOOK_WAITS,
      "The page check has no valid result.",
    ],
  ] as const)(
    "never says that checks passed for a build a person judges (%s)",
    async (_name, verdict, accepted, blockingReasons, lookStatus, words) => {
      const criterion = {
        ...makeCriterion("c:look", "Button", "web"),
        expectationText: TrimmedNonEmptyString.make(lookSentence + "The button is green"),
      };
      const accounting = {
        total: 1,
        executed: 1,
        passed: verdict === "pass" ? 1 : 0,
        failed: verdict === "fail" ? 1 : 0,
        blocked: verdict === "blocked" ? 1 : 0,
        excepted: 0,
      };
      await using screen = await render(
        <VerdictSummaryTable
          criteria={[criterion]}
          verdicts={[
            {
              verdictId: VerdictId.make("v:look"),
              criterionId: criterion.criterionId,
              requestId,
              runId,
              attemptId,
              intentRevision: rev,
              pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
              pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
              verdict,
              valid: true,
              invalidatedAtMs: null,
              executed: true,
              expectedSummary: "",
              observedSummary: "The page opened",
              artifactIds: [ArtifactId.make("art:1")],
              blockedCause: null,
              recordedAtMs: 1,
            } as unknown as VerdictRecord,
          ]}
          accounting={accounting}
          acceptance={{
            requestId,
            runId,
            intentRevision: rev,
            accepted,
            accounting,
            blockingReasons,
          }}
          lookStatus={lookStatus}
        />,
      );
      await expect
        .element(screen.getByTestId("verdict-acceptance-banner").getByText(words, { exact: true }))
        .toBeVisible();
      expect(screen.container.textContent).not.toMatch(/checks passed|Passed:/i);
      expect(screen.getByTestId("verdict-badge-c:look").query() === null).toBe(verdict === "pass");
    },
  );
  it.each(["queued", "building", "resuming", "checking", "revising", "finished"] as const)(
    "distinguishes an unrecorded result while %s from a final missing result",
    async (progress) => {
      const criterion = makeCriterion("c:waiting", "Checkout", "web");
      const accounting = { total: 1, executed: 0, passed: 0, failed: 0, blocked: 1, excepted: 0 };
      const acceptance = {
        requestId,
        runId,
        intentRevision: rev,
        accepted: false,
        accounting,
        blockingReasons: ["No verdict"],
      };
      await using screen = await render(
        <VerdictSummaryTable
          progress={progress}
          criteria={[criterion]}
          verdicts={[]}
          accounting={accounting}
          acceptance={acceptance}
        />,
      );
      const text = screen.container.textContent;
      if (progress === "finished") {
        expect(text).toContain("Not all checks passed");
        expect(text).toContain("Blocked: 1");
        expect(text).toContain("Run verification for this criterion.");
      } else {
        expect(text).toContain("Not checked yet");
        expect(text).toContain("Check results will appear here automatically.");
        expect(text).not.toMatch(
          /Not all checks passed|Blocked: 1|Run verification for this criterion/,
        );
        expect(screen.getByTestId("verdict-badge-c:waiting").element().textContent).not.toContain(
          "blocked",
        );
      }
      expect(acceptance.accepted).toBe(false);
      expect(accounting.blocked).toBe(1);
    },
  );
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
        observedSummary:
          '"Dashboard" was shown. Verified at http://127.0.0.1:1234/ (visible text, HTTP 200, 0 console/network/layout errors, title="Shop"). Not covered: words inside images.',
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
        observedSummary:
          "Observed failure at http://127.0.0.1:1234/: Form submitted invalid email. Build: sandbox-exec, network off.",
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

    const onAskForFix = vi.fn();
    const onGrantException = vi.fn();

    await using screen = await render(
      <VerdictSummaryTable
        criteria={[cPass, cFail, cBlocked, cExc]}
        verdicts={verdicts}
        accounting={accounting}
        acceptance={acceptance}
        canGrantException
        onAskForFix={onAskForFix}
        onGrantException={onGrantException}
      />,
    );

    const passed = screen.getByTestId("verdict-row-c:pass");
    await expect.element(passed.getByText('"Dashboard" was shown.', { exact: true })).toBeVisible();
    const diagnostic = passed.getByText(/Verified at http/);
    await expect.element(diagnostic).not.toBeVisible();
    await userEvent.click(passed.getByText("Technical details"));
    await expect.element(diagnostic).toBeVisible();
    const bannerText = screen.getByTestId("verdict-acceptance-banner").element().textContent;
    expect(bannerText).toContain("Not all checks passed");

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

    await expect
      .element(screen.getByText("No check completed. Review the verifier setup and retry."))
      .toBeVisible();
    await userEvent.click(
      screen.getByTestId("verdict-row-c:pass").getByText("Proof references (1)"),
    );
    await expect.element(screen.getByText("art:1")).toBeVisible();
    const failed = screen.getByTestId("verdict-row-c:fail");
    const text = failed.element().textContent ?? "";
    expect(text.indexOf("Form submitted invalid email")).toBeLessThan(
      text.indexOf("Ask for a fix"),
    );
    expect(text.indexOf("Ask for a fix")).toBeLessThan(text.indexOf("Grant exception waiver"));
    await userEvent.click(failed.getByRole("button", { name: "Ask for a fix" }));
    expect(onAskForFix).toHaveBeenCalledWith(verdicts[1]!.observedSummary);
    await expect
      .element(failed.getByText("Form submitted invalid email.", { exact: true }))
      .toBeVisible();
    await expect.element(failed.getByText(/sandbox-exec/)).not.toBeVisible();
    onGrantException.mockRejectedValueOnce(new Error("private diagnostics"));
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

    expect(screen.getByRole("alert").element().textContent).toContain("Waiver not confirmed");
    await expect
      .element(screen.getByTestId("waiver-rationale-c:fail"))
      .toHaveValue("Known validation edge case tracked in follow-up.");
    await userEvent.click(screen.getByTestId("waiver-submit-c:fail"));
    await expect.element(screen.getByTestId("waiver-form-c:fail")).not.toBeInTheDocument();
    expect(onGrantException).toHaveBeenCalledWith({
      criterionId: cFail.criterionId,
      rationale: "Known validation edge case tracked in follow-up.",
      alternativesConsidered: ["Block preview", "Fix regex immediately"],
    });
    await userEvent.click(screen.getByTestId("grant-exception-button-c:fail"));
    await userEvent.type(screen.getByTestId("waiver-rationale-c:fail"), "First failure only");
    await screen.rerender(
      <VerdictSummaryTable
        criteria={[cPass, cFail, cBlocked, cExc]}
        verdicts={verdicts.map((record) =>
          record.criterionId === cFail.criterionId
            ? { ...record, verdictId: VerdictId.make("v:retry") }
            : record,
        )}
        accounting={accounting}
        acceptance={acceptance}
        canGrantException
        onGrantException={onGrantException}
      />,
    );
    expect(screen.container.querySelector('[data-testid="waiver-form-c:fail"]')).toBeNull();
    await userEvent.click(screen.getByTestId("grant-exception-button-c:fail"));
    await expect.element(screen.getByTestId("waiver-rationale-c:fail")).toHaveValue("");
  });

  it("renders Checks passed banner when all criteria pass", async () => {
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
            observedSummary:
              "Rendered cleanly. Verified at https://example.test/ using a new check.",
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

    await expect
      .element(
        screen.getByText("Rendered cleanly. Verified at https://example.test/ using a new check.", {
          exact: true,
        }),
      )
      .toBeVisible();
    expect(screen.getByTestId("verdict-acceptance-banner").element().textContent).toContain(
      "Checks passed",
    );
  });

  it("says how many criteria were waived when a run is accepted with waivers", async () => {
    const cPass = makeCriterion("c:ok", "Page renders", "web");
    const accounting = (excepted: number): SuiteAccounting => ({
      total: 1 + excepted,
      executed: 1 + excepted,
      passed: 1,
      failed: 0,
      blocked: 0,
      excepted,
    });
    const table = (excepted: number) => (
      <VerdictSummaryTable
        criteria={[cPass]}
        verdicts={[]}
        accounting={accounting(excepted)}
        acceptance={{
          requestId,
          runId,
          intentRevision: rev,
          accepted: true,
          accounting: accounting(excepted),
          blockingReasons: [],
        }}
      />
    );
    await using screen = await render(table(2));
    const banner = screen.getByTestId("verdict-acceptance-banner");
    await expect.element(banner).toBeVisible();
    expect(banner.element().textContent).toContain("Checks passed, 2 waived");
    await screen.rerender(table(1));
    expect(banner.element().textContent).toContain("Checks passed, 1 waived");
    await screen.rerender(table(0));
    expect(banner.element().textContent).not.toContain("waived");
  });

  it("offers no waiver for a check whose proof is lost, since verifying again recovers it", async () => {
    const lost = makeCriterion("c:lost", "Checkout completes", "web");
    const failed = makeCriterion("c:failed", "Banner updates", "web");
    const record = (criterion: CriterionSpec, patch: Partial<VerdictRecord>): VerdictRecord => ({
      verdictId: VerdictId.make(`v:${criterion.criterionId}`),
      criterionId: criterion.criterionId,
      requestId,
      runId,
      attemptId,
      intentRevision: rev,
      pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
      pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
      verdict: "fail",
      executed: true,
      expectedSummary: "",
      observedSummary: "",
      blockedCause: null,
      waiver: null,
      artifactIds: [],
      recordedAtMs: 1_700_000_000_000,
      invalidatedAtMs: null,
      invalidatedByCommandId: null,
      valid: true,
      ...patch,
    });
    const accounting: SuiteAccounting = {
      total: 2,
      executed: 2,
      passed: 0,
      failed: 1,
      blocked: 1,
      excepted: 0,
    };
    await using screen = await render(
      <VerdictSummaryTable
        criteria={[lost, failed]}
        verdicts={[
          record(lost, { verdict: "blocked", blockedCause: "missing_artifact" }),
          record(failed, {}),
        ]}
        accounting={accounting}
        acceptance={{
          requestId,
          runId,
          intentRevision: rev,
          accepted: false,
          accounting,
          blockingReasons: [],
        }}
        canGrantException
        onGrantException={vi.fn()}
        waiverStatus={() => "request"}
        onRequestWaiver={vi.fn()}
      />,
    );

    const lostRow = screen.getByTestId("verdict-row-c:lost");
    await expect
      .element(lostRow.getByText("Run verification again", { exact: false }))
      .toBeVisible();
    expect(lostRow.element().textContent).not.toContain("Request waiver approval");
    await expect
      .element(
        screen
          .getByTestId("verdict-row-c:failed")
          .getByRole("button", { name: "Request waiver approval" }),
      )
      .toBeVisible();
    await screen.rerender(
      <VerdictSummaryTable
        criteria={[lost, failed]}
        verdicts={[
          record(lost, {
            verdict: "blocked",
            executed: false,
            blockedCause: "result_without_click",
          }),
          record(failed, {}),
        ]}
        accounting={{ ...accounting, executed: 1 }}
        acceptance={{
          requestId,
          runId,
          intentRevision: rev,
          accepted: false,
          accounting: { ...accounting, executed: 1 },
          blockingReasons: [],
        }}
      />,
    );
    expect(lostRow.element().textContent).toContain("Send the build back or change the check.");
    expect(lostRow.element().textContent).not.toContain("verifier setup");
  });
});
