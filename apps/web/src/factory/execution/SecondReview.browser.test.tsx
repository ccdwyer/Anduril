import "../../index.css";
import { it, expect } from "vite-plus/test";
import { render } from "../../../test/render";
import { SecondReview } from "./SecondReview";

const row = {
  ticket: null,
  head: "a".repeat(40),
  builder: "gpt-5.4",
  reviewer: "claude-opus-5-5",
  status: "opinion",
  text: '<img src="fake"> [Approve](https://example.com)',
} as const;

it("keeps the opinion plain text with no links, images or actions", async () => {
  await using screen = await render(<SecondReview reviews={[row]} />);
  expect(screen.container.textContent).toContain(row.text);
  expect(screen.container.querySelector('p[dir="auto"]')?.textContent).toBe(row.text);
  expect(screen.container.textContent).toContain(row.builder);
  expect(screen.container.textContent).toContain(row.reviewer);
  expect(screen.container.querySelector("a,img,button")).toBeNull();
  expect(screen.container.textContent).not.toContain("combined result");
});

it("shows each ticket's result and never repeats raw errors or a settled warning", async () => {
  const failed = { ...row, text: "private error", status: "failed" } as const;
  const reviews = [
    { ...row, ticket: "A" },
    { ...failed, ticket: "B" },
    { ...failed, ticket: "C", reviewer: null, status: "missing" },
    { ...failed, ticket: "D", status: "unknown" },
    { ...failed, ticket: "E", status: "skipped" },
    {
      ...failed,
      ticket: "F",
      status: "skipped",
      text: "No second review was started because the ticket check had not passed yet.",
    },
  ] as const;
  await using screen = await render(<SecondReview reviews={reviews} />);
  const text = screen.container.textContent;
  for (const phrase of [
    "Second reviews cover individual tickets. The combined result was not reviewed by the second model.",
    "Ticket A",
    "Ticket B",
    "Ticket C",
    "Ticket D",
    "Ticket E",
    "The second review did not finish",
    "not known",
    "may have been charged",
    "too large",
    "because the ticket check had not passed yet",
    "No second review was recorded",
  ])
    expect(text).toContain(phrase);
  expect(text).not.toContain("private error");
  await screen.rerender(<SecondReview reviews={[{ ...failed, status: "estimated" }]} />);
  expect(screen.container.textContent).toContain("estimated cost");
  expect(screen.container.textContent).not.toContain("may have been charged");
});

it("explains a combined result with no matching ticket records", async () => {
  await using screen = await render(<SecondReview reviews={[]} />);
  expect(screen.container.textContent).toContain("Second reviews cover individual tickets.");
  expect(screen.container.textContent).toContain(
    "The ticket reviews could not be matched to this build.",
  );
  await screen.rerender(
    <SecondReview
      reviews={[
        {
          ...row,
          status: "failed",
          text: "The second review could not start. Nothing was charged.",
        },
      ]}
    />,
  );
  expect(screen.container.textContent).toContain(
    "The second review could not start. Nothing was charged.",
  );
});
