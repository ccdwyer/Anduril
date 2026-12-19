import "../../index.css";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { PmDraftApproveCard } from "./PmDraftApproveCard";
import { PmVersionAcceptCard } from "./PmVersionAcceptCard";

it("leaves ticket scope to the server and resets exclusions for a new version", async () => {
  const approve = vi.fn();
  const review = (version: number) => (
    <div style={{ width: 340 }} className="space-y-2 bg-background p-2 text-foreground">
      <PmVersionAcceptCard
        stage="discuss"
        versionNumber={version}
        isOwner
        openQuestionCount={1}
        summary={
          'Previous request · Web start screen displays "Pay now".\n\nProposed revision 1 · iOS start screen displays "Confirm payment".'
        }
        onAcceptVersion={vi.fn()}
      />
      <PmDraftApproveCard
        versionNumber={version}
        wholeFeatureCheck="Checkout complete"
        drafts={[
          {
            id: "copy",
            title: "Clarify checkout",
            summary: 'Verify the iOS start screen displays "Confirm payment".',
          },
          {
            id: "test",
            title: "Update the checkout test",
            summary: 'Verify the iOS start screen displays "Confirm payment".',
            dependsOn: ["copy"],
          },
        ]}
        isOwner
        onApproveDrafts={approve}
      />
    </div>
  );
  await using screen = await render(review(1));
  await expect.element(screen.getByTestId("accept-version-btn")).toBeDisabled();
  await expect.element(screen.getByText(/Two tickets use the same check/)).toBeVisible();
  await expect.element(screen.getByText(/Checkout complete/)).toBeVisible();
  await screen.getByTestId("draft-checkbox-copy").click();
  // The server names a missing prerequisite; the card keeps no copy of that check.
  expect(screen.getByRole("alert").query()).toBeNull();
  expect(screen.getByText(/Checkout complete/).query()).toBeNull();
  await screen.getByTestId("approve-drafts-btn").click();
  expect(approve).toHaveBeenLastCalledWith(["test"], 1);
  await screen.rerender(review(2));
  await screen.getByTestId("approve-drafts-btn").click();
  expect(approve).toHaveBeenLastCalledWith(["copy", "test"], 2);
});

it("names the open questions as the reason approval is on hold", async () => {
  await using screen = await render(
    <PmDraftApproveCard
      versionNumber={2}
      drafts={[{ id: "copy", title: "Clarify checkout" }]}
      isOwner
      hold
      onApproveDrafts={vi.fn()}
    />,
  );
  await expect.element(screen.getByTestId("approve-drafts-btn")).toBeDisabled();
  await expect
    .element(screen.getByText("Answer the open questions above before approving."))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("outstanding review");
});

it("requires a revised combined check when only part of a feature remains", async () => {
  const approve = vi.fn();
  await using screen = await render(
    <PmDraftApproveCard
      versionNumber={1}
      drafts={["A", "B", "C"].map((id) => ({ id, title: id }))}
      wholeFeatureCheck="Show the address"
      isOwner
      onApproveDrafts={approve}
    />,
  );
  await screen.getByTestId("draft-checkbox-C").click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Request changes so the whole-feature check fits the remaining tickets.");
  await expect.element(screen.getByTestId("approve-drafts-btn")).toBeDisabled();
  await screen.getByTestId("draft-checkbox-B").click();
  await screen.getByTestId("approve-drafts-btn").click();
  expect(approve).toHaveBeenCalledWith(["A"], 1);
});
