import "../../index.css";
import { describe, expect, it, vi } from "vite-plus/test";

import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { PmDraftApproveCard } from "./PmDraftApproveCard";
import { PmQuestionsCard } from "./PmQuestionsCard";
import { PmVersionAcceptCard } from "./PmVersionAcceptCard";
import { YoloYeetToggleBar } from "./YoloYeetToggleBar";
import type { IdeationQuestionView } from "./ideationTypes";

describe("PM Ideation Cards & YOLO/YEET Toggle Bar", () => {
  it("renders YOLO and YEET toggles, sticky built provenance pills, and override guidance", async () => {
    const onToggleYolo = vi.fn();
    const onToggleYeet = vi.fn();

    await using screen = await render(
      <YoloYeetToggleBar
        yoloEnabled={false}
        yeetEnabled={true}
        yoloBuilt={true}
        yeetBuilt={true}
        clearedSensitivePathsCount={2}
        onToggleYolo={onToggleYolo}
        onToggleYeet={onToggleYeet}
      />,
    );

    const yoloBtn = screen.getByTestId("toggle-yolo-mode");
    const yeetBtn = screen.getByTestId("toggle-yeet-mode");
    await expect.element(yoloBtn).toHaveAttribute("aria-checked", "false");
    await expect.element(yeetBtn).toHaveAttribute("aria-checked", "true");

    // Sticky provenance pills remain visible even when YOLO is toggled off
    await expect
      .element(screen.getByTestId("pill-built-with-yolo"))
      .toHaveTextContent("Built with YOLO");
    await expect
      .element(screen.getByTestId("pill-built-with-yeet"))
      .toHaveTextContent("Built with YEET");
    await expect
      .element(screen.getByTestId("pill-yolo-sensitive-count"))
      .toHaveTextContent("2 clearance records");

    await yoloBtn.click();
    expect(onToggleYolo).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Enable YOLO" }).click();
    expect(onToggleYolo).toHaveBeenCalledWith(true);

    await yeetBtn.click();
    expect(onToggleYeet).toHaveBeenCalledWith(false);
  });

  it("supports recommendations, free-text answers, and human overrides on PmQuestionsCard", async () => {
    const onSubmitAnswers = vi.fn();
    const onOverrideAnswer = vi.fn();

    const questions: ReadonlyArray<IdeationQuestionView> = [
      {
        questionId: "i1",
        text: "Show archive confirmation?",
        audience: "product",
        ownerDecides: true,
        isSetup: false,
        recommended: "Yes, show modal",
        options: ["Yes, show modal", "No, immediate"],
        whyItMatters: "Prevents accidental archival.",
        status: "open",
        answerText: null,
        answeredBy: null,
        answeredRole: null,
        answeredByMode: null,
        answerSeq: 0,
      },
      {
        questionId: "i2",
        text: "Which cache TTL?",
        audience: "engineer",
        ownerDecides: false,
        isSetup: false,
        recommended: "60s",
        status: "answered",
        answerText: "60s",
        answeredBy: "factory-yolo",
        answeredRole: "engineer",
        answeredByMode: "yolo",
        answerSeq: 1,
      },
    ];

    await using screen = await render(
      <PmQuestionsCard
        questions={questions}
        viewerRole="owner"
        onSubmitAnswers={onSubmitAnswers}
        onOverrideAnswer={onOverrideAnswer}
      />,
    );

    // Recommendation is prefilled for open question i1
    await expect
      .element(screen.getByTestId("question-recommended-i1"))
      .toHaveTextContent("Recommended: Yes, show modal");
    await expect
      .element(screen.getByTestId("questions-summary"))
      .toHaveTextContent("All answers are Factory's recommendations.");

    // Edit answer, then restore recommendation, then submit
    const input = screen.getByTestId("question-input-i1");
    await input.fill("Custom answer");
    await expect.element(screen.getByTestId("use-rec-i1")).toBeVisible();
    await screen.getByTestId("use-rec-i1").click();
    await screen.getByTestId("submit-answers-btn").click();
    expect(onSubmitAnswers).toHaveBeenCalledWith([
      { questionId: "i1", answerText: "Yes, show modal" },
    ]);

    await expect
      .element(screen.getByTestId("question-provenance-i2"))
      .toHaveTextContent("Answered by Factory (YOLO mode)");
    await screen.getByTestId("open-override-i2").click();
    await screen.getByTestId("override-input-i2").fill("300s");
    await screen.getByTestId("override-submit-i2").click();
    expect(onOverrideAnswer).toHaveBeenCalledWith("i2", "300s");
  });

  it("reserves technical replies and YOLO overrides for engineers and the request owner", async () => {
    const open: IdeationQuestionView = {
      questionId: "ttl",
      text: "Which cache TTL?",
      recommended: null,
      audience: "engineer",
      ownerDecides: false,
      isSetup: false,
      status: "open",
      answerText: null,
      answeredBy: null,
      answeredRole: null,
      answeredByMode: null,
      answerSeq: 0,
    };
    const card = (viewerRole: "pm" | "owner" | "engineer", ownerDecides = false) => (
      <PmQuestionsCard
        viewerRole={viewerRole}
        canAnswer
        questions={[
          open,
          {
            ...open,
            questionId: "capacity",
            ownerDecides,
            text: "How many entries?",
            status: "answered",
            answerText: "100",
            answeredBy: "factory-yolo",
            answeredRole: "engineer",
            answeredByMode: "yolo",
            answerSeq: 1,
          },
        ]}
        onSubmitAnswers={vi.fn()}
        onOverrideAnswer={vi.fn()}
      />
    );
    await using screen = await render(card("pm"));
    expect(screen.getByTestId("question-input-ttl").query()).toBeNull();
    expect(screen.getByTestId("open-override-capacity").query()).toBeNull();
    await expect
      .element(screen.getByText("Waiting for an engineer or the request author."))
      .toBeVisible();
    for (const role of ["engineer", "owner"] as const) {
      await screen.rerender(card(role));
      await expect.element(screen.getByTestId("question-input-ttl")).toBeVisible();
      await expect.element(screen.getByTestId("open-override-capacity")).toBeVisible();
    }
    await screen.rerender(card("engineer", true));
    expect(screen.getByTestId("open-override-capacity").query()).toBeNull();
    await screen.rerender(card("owner", true));
    await expect.element(screen.getByTestId("open-override-capacity")).toBeVisible();
  });

  it("keeps override drafts independent when editing multiple Factory answers", async () => {
    const onOverrideAnswer = vi.fn();
    const questions = ["archive", "delete"].map<IdeationQuestionView>((questionId) => ({
      questionId,
      text: `Confirm ${questionId}?`,
      audience: "product",
      ownerDecides: true,
      isSetup: false,
      recommended: "No",
      status: "answered",
      answerText: "No",
      answeredBy: "factory-yeet",
      answeredRole: "pm",
      answeredByMode: "yeet",
      answerSeq: 1,
    }));
    await using screen = await render(
      <PmQuestionsCard
        questions={questions}
        viewerRole="owner"
        onSubmitAnswers={vi.fn()}
        onOverrideAnswer={onOverrideAnswer}
      />,
    );

    await screen.getByTestId("open-override-archive").click();
    const archive = screen.getByTestId("override-input-archive");
    await archive.fill("Allow undo");
    await screen.getByTestId("open-override-delete").click();
    const deletion = screen.getByTestId("override-input-delete");
    await expect.element(deletion).toHaveValue("");
    await deletion.fill("Require confirmation");
    await screen
      .getByTestId("override-form-delete")
      .getByRole("button", { name: "Cancel" })
      .click();
    await screen.getByTestId("open-override-delete").click();
    await expect.element(deletion).toHaveValue("");
    await expect.element(archive).toHaveValue("Allow undo");
    await screen.getByTestId("override-submit-archive").click();
    expect(onOverrideAnswer).toHaveBeenCalledExactlyOnceWith("archive", "Allow undo");
  });

  it("shows Short Path only when 0 open questions remain and lets owning PM pick it", async () => {
    const onAcceptVersion = vi.fn();
    const onSelectShortPath = vi.fn();

    // With 1 open question: Short Path box MUST NOT render
    await using blockedScreen = await render(
      <PmVersionAcceptCard
        stage="discuss"
        versionNumber={2}
        openQuestionCount={1}
        isOwner={true}
        shortPathOffer={{ offeredVersion: 2, reason: "Single-component edit" }}
        onAcceptVersion={onAcceptVersion}
        onSelectShortPath={onSelectShortPath}
      />,
    );
    expect(
      blockedScreen.container.querySelector('[data-testid="short-path-offer-box"]'),
    ).toBeNull();

    // With 0 open questions: Short Path box renders and works
    await using readyScreen = await render(
      <PmVersionAcceptCard
        stage="discuss"
        versionNumber={2}
        openQuestionCount={0}
        isOwner={true}
        shortPathOffer={{ offeredVersion: 2, reason: "Single-component edit" }}
        onAcceptVersion={onAcceptVersion}
        onSelectShortPath={onSelectShortPath}
      />,
    );
    await expect
      .element(readyScreen.getByTestId("short-path-reason"))
      .toHaveTextContent("Single-component edit");
    await readyScreen.getByTestId("select-short-path-btn").click();
    expect(onSelectShortPath).toHaveBeenCalledWith(2);

    await readyScreen.getByTestId("accept-version-btn").click();
    expect(onAcceptVersion).toHaveBeenCalledWith(2);
  });

  it("leaves circular and missing ticket dependencies for the server to name", async () => {
    const approve = vi.fn();
    await using screen = await render(
      <PmDraftApproveCard
        versionNumber={2}
        drafts={[
          { id: "ui", title: "Filter chips", dependsOn: ["url"] },
          { id: "url", title: "URL sync", dependsOn: ["ui"] },
          { id: "copy", title: "Heading" },
        ]}
        isOwner
        onApproveDrafts={approve}
      />,
    );
    const button = screen.getByTestId("approve-drafts-btn");
    await button.click();
    expect(approve).toHaveBeenLastCalledWith(["ui", "url", "copy"], 2);
    await screen.getByTestId("draft-checkbox-ui").click();
    expect(screen.getByRole("alert").query()).toBeNull();
    await button.click();
    expect(approve).toHaveBeenLastCalledWith(["url", "copy"], 2);
    await screen.getByTestId("draft-checkbox-url").click();
    await button.click();
    expect(approve).toHaveBeenLastCalledWith(["copy"], 2);
  });

  it("lets PM deselect drafts and prevents approving zero drafts when drafts exist", async () => {
    const onApproveDrafts = vi.fn();

    await using screen = await render(
      <PmDraftApproveCard
        versionNumber={1}
        drafts={[
          { id: "d1", title: "Filter chips UI" },
          { id: "d2", title: "URL sync" },
        ]}
        isOwner={true}
        onApproveDrafts={onApproveDrafts}
      />,
    );

    // Uncheck d2 -> approve sends only ["d1"]
    await screen.getByTestId("draft-checkbox-d2").click();
    await screen.getByTestId("approve-drafts-btn").click();
    expect(onApproveDrafts).toHaveBeenCalledWith(["d1"], 1);

    // Uncheck d1 too -> error shown & button disabled
    await screen.getByTestId("draft-checkbox-d1").click();
    await expect
      .element(screen.getByTestId("draft-selection-error"))
      .toHaveTextContent("Choose one or more tickets.");
    await expect.element(screen.getByTestId("approve-drafts-btn")).toBeDisabled();
  });
});
