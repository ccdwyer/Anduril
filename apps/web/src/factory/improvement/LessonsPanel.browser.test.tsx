import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BuilderLessonView } from "@t3tools/contracts/factoryImprovement";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { type LessonAction, LessonsPanel } from "./LessonsPanel";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("alpha");
const lesson = (overrides: Partial<BuilderLessonView> & Pick<BuilderLessonView, "lessonId">) =>
  ({
    projectId,
    signature: "verifier:form-submit",
    text: "Wait for the save button to be enabled before tapping it.",
    status: "proposed",
    proposalId: `lesson:${overrides.lessonId}`,
    createdBy: "factory",
    createdAtMs: 1_000,
    decidedBy: null,
    decidedAtMs: null,
    decisionNote: null,
    flaggedReason: null,
    ...overrides,
  }) satisfies BuilderLessonView;

const LESSONS: BuilderLessonView[] = [
  lesson({
    lessonId: "proposed-1",
    evidence: [
      {
        sourceKind: "verifier_failure",
        failingRunId: "run-a1",
        passingRunId: "run-a2",
        requestId: "req-a",
      },
      { sourceKind: "review_correction", failingRunId: "run-b1", passingRunId: "run-b2" },
    ],
  }),
  lesson({
    lessonId: "approved-1",
    status: "approved",
    text: "Run the formatter before committing.",
    signature: "review:format",
    decidedBy: "olivia",
    decidedAtMs: 2_000,
    decisionNote: "Seen on two tickets.",
  }),
  lesson({
    lessonId: "flagged-1",
    status: "flagged",
    text: "Close the new version dialog first.",
    decidedBy: "olivia",
    decidedAtMs: 2_000,
    decisionNote: "Common setup step.",
    flaggedReason: "The failure came back in 2 independent runs.",
  }),
  lesson({ lessonId: "rejected-1", status: "rejected", text: "Always retry three times." }),
  lesson({ lessonId: "withdrawn-1", status: "withdrawn", text: "Skip the slow suite." }),
];

const panel = (
  onAct = vi.fn<(lessonId: string, action: LessonAction, note: string) => Promise<void>>(
    async () => {},
  ),
) => ({
  onAct,
  element: (
    <LessonsPanel
      environmentId={environmentId}
      projectId={projectId}
      lessons={LESSONS}
      loadError={null}
      loading={false}
      canDecide
      canWithdraw
      onRefresh={vi.fn()}
      onAct={onAct}
    />
  ),
});

it("lists every lesson by status with its evidence, decision and flag", async () => {
  await using screen = await render(panel().element);
  await expect.element(screen.getByRole("heading", { name: "Builder lessons" })).toBeVisible();
  const headings = [...screen.container.querySelectorAll("h3")].map((node) => node.textContent);
  expect(headings).toEqual([
    "Flagged (1)",
    "Waiting for a decision (1)",
    "Approved (1)",
    "Rejected (1)",
    "Withdrawn (1)",
  ]);

  const proposed = screen.getByTestId("lesson-proposed-1");
  await expect.element(proposed.getByText("verifier:form-submit")).toBeVisible();
  await userEvent.click(proposed.getByText("Evidence (2)"));
  await expect.element(proposed.getByText("A verifier check failed")).toBeVisible();
  await expect.element(proposed.getByText("Failed in run-a1, passed in run-a2")).toBeVisible();
  await expect.element(proposed.getByText("Reviewers asked for changes")).toBeVisible();
  const runLinks = proposed.getByRole("link", { name: "Open run" });
  expect(runLinks.elements()).toHaveLength(1);
  expect(runLinks.element().getAttribute("href")).toContain("section=run");
  expect(runLinks.element().getAttribute("href")).toContain("request=req-a");

  const approved = screen.getByTestId("lesson-approved-1");
  await expect.element(approved.getByText("Approved, reaching builders")).toBeVisible();
  await expect.element(approved.getByText(/^olivia · /)).toBeVisible();
  await expect.element(approved.getByText("Seen on two tickets.")).toBeVisible();

  const flagged = screen.getByTestId("lesson-flagged-1");
  await expect.element(flagged.getByText("Flagged, still reaching builders")).toBeVisible();
  await expect
    .element(
      flagged.getByText(
        "The regression check flagged this lesson: The failure came back in 2 independent runs.",
      ),
    )
    .toBeVisible();
  await expect
    .element(flagged.getByText(/Builders still get this lesson until you withdraw it/))
    .toBeVisible();

  const buttons = (id: string) =>
    [...screen.getByTestId(id).element().querySelectorAll("button")].map((b) => b.textContent);
  expect(buttons("lesson-proposed-1")).toEqual(["Approve", "Reject"]);
  expect(buttons("lesson-approved-1")).toEqual(["Withdraw"]);
  expect(buttons("lesson-flagged-1")).toEqual(["Approve again", "Withdraw"]);
  expect(buttons("lesson-rejected-1")).toEqual([]);
  expect(buttons("lesson-withdrawn-1")).toEqual([]);
});

it("approves a proposed lesson only with a note", async () => {
  const { element, onAct } = panel();
  await using screen = await render(element);
  const card = screen.getByTestId("lesson-proposed-1");
  await userEvent.click(card.getByRole("button", { name: "Approve" }));
  const confirm = card.getByRole("button", { name: "Approve" });
  await expect.element(confirm).toBeDisabled();
  const note = card.getByRole("textbox", {
    name: "Why should every builder in this project follow this lesson?",
  });
  await userEvent.fill(note, "   ");
  await expect.element(confirm).toBeDisabled();
  await userEvent.fill(note, "  Seen on two tickets.  ");
  await userEvent.click(confirm);
  await vi.waitFor(() =>
    expect(onAct).toHaveBeenCalledWith("proposed-1", "approve", "Seen on two tickets."),
  );
  await expect.element(card.getByRole("textbox")).not.toBeInTheDocument();
});

it.each([
  [
    "rejects a proposed lesson",
    "proposed-1",
    "Reject",
    "Why is this lesson wrong or not worth teaching?",
    "reject",
  ],
  [
    "withdraws an approved lesson",
    "approved-1",
    "Withdraw",
    "Why should builders stop getting this lesson?",
    "withdraw",
  ],
  [
    "withdraws a flagged lesson",
    "flagged-1",
    "Withdraw",
    "Why should builders stop getting this lesson?",
    "withdraw",
  ],
  [
    "approves a flagged lesson again to clear the flag",
    "flagged-1",
    "Approve again",
    "Why should builders keep this lesson? Approving again clears the flag.",
    "approve",
  ],
] as const)("%s with a note", async (_, lessonId, button, prompt, action) => {
  const { element, onAct } = panel();
  await using screen = await render(element);
  const card = screen.getByTestId(`lesson-${lessonId}`);
  await userEvent.click(card.getByRole("button", { name: button }));
  await userEvent.fill(card.getByRole("textbox", { name: prompt }), "Owner's reason.");
  await userEvent.click(card.getByRole("button", { name: button }));
  await vi.waitFor(() => expect(onAct).toHaveBeenCalledWith(lessonId, action, "Owner's reason."));
  expect(onAct).toHaveBeenCalledTimes(1);
});

it.each([
  ["en", "Approve", "The server refused this decision: "],
  ["de", "Genehmigen", "Der Server hat diese Entscheidung abgelehnt: "],
] as const)(
  "shows the server's refusal and keeps the note (%s)",
  async (locale, approve, prefix) => {
    const message = "olivia proposed this lesson and cannot approve it. Another owner must decide.";
    const { element } = panel(vi.fn(async () => Promise.reject(new Error(message))));
    await using screen = await render(element, { locale });
    const card = screen.getByTestId("lesson-proposed-1");
    await userEvent.click(card.getByRole("button", { name: approve, exact: true }));
    await userEvent.fill(card.getByRole("textbox"), "Seen twice.");
    await userEvent.click(card.getByRole("button", { name: approve, exact: true }));
    await expect.element(card.getByRole("alert")).toHaveTextContent(prefix + message);
    await expect.element(card.getByRole("textbox")).toHaveValue("Seen twice.");
  },
);

it("labels statuses and flagged lessons in another locale", async () => {
  await using screen = await render(panel().element, { locale: "de" });
  await expect.element(screen.getByRole("heading", { name: "Builder-Lektionen" })).toBeVisible();
  const headings = [...screen.container.querySelectorAll("h3")].map((node) => node.textContent);
  expect(headings).toEqual([
    "Markiert (1)",
    "Wartet auf Entscheidung (1)",
    "Genehmigt (1)",
    "Abgelehnt (1)",
    "Zurückgezogen (1)",
  ]);
  const flagged = screen.getByTestId("lesson-flagged-1");
  await expect.element(flagged.getByText("Markiert, erreicht weiterhin Builder")).toBeVisible();
  await expect
    .element(flagged.getByText(/Builder erhalten diese Lektion weiterhin, bis du sie zurückziehst/))
    .toBeVisible();
  await expect.element(flagged.getByRole("button", { name: "Erneut genehmigen" })).toBeVisible();
});
