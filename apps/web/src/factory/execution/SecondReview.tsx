import type { FactoryExecutionGetCandidateManifestResult } from "@t3tools/contracts";
import { useGT } from "gt-react";

type Reviews = NonNullable<FactoryExecutionGetCandidateManifestResult["secondReviews"]>;

function reviewMessage(review: Reviews[number], gt: ReturnType<typeof useGT>) {
  switch (review.status) {
    case "opinion":
      return review.text;
    case "missing":
      return gt`No second review was recorded for this change.`;
    case "skipped":
      if (
        review.text === "No second review was started because the ticket check had not passed yet."
      )
        return gt`No second review was started because the ticket check had not passed yet.`;
      return gt`This change is too large for the second review`;
    case "unknown":
      return gt`The second review may have been charged. Its cost is still being checked.`;
    case "estimated":
      return gt`A project owner settled this turn at its estimated cost.`;
    case "failed":
      switch (review.text) {
        case "The second review could not start. Nothing was charged.":
          return gt`The second review could not start. Nothing was charged.`;
        case "Claude's usage limit was reached.":
          return gt`Claude's usage limit was reached.`;
        case "Claude refused the sign-in.":
          return gt`Claude refused the sign-in.`;
        case "Claude was too busy.":
          return gt`Claude was too busy.`;
        case "Claude declined the second review. Nothing was charged.":
          return gt`Claude declined the second review. Nothing was charged.`;
        case "The recorded change could not be read for the second review.":
          return gt`The recorded change could not be read for the second review.`;
        default:
          return gt`Claude did not return a usable second review.`;
      }
  }
}

export function SecondReview({ reviews }: { reviews: Reviews }) {
  const gt = useGT();
  return (
    <section className="min-w-0 space-y-2 rounded-md border p-3 text-sm [overflow-wrap:anywhere]">
      <h3 className="font-medium">{gt`Second model’s opinion`}</h3>
      {(!reviews.length || reviews.some((r) => r.ticket !== null)) && (
        <p>{gt`Second reviews cover individual tickets. The combined result was not reviewed by the second model.`}</p>
      )}
      {!reviews.length && <p>{gt`The ticket reviews could not be matched to this build.`}</p>}
      {reviews.map((r) => (
        <div className="space-y-1" key={r.ticket ?? r.head}>
          {r.ticket !== null && <strong>{gt`Ticket ${{ ticket: r.ticket }}`}</strong>}
          <p className="text-xs text-muted-foreground">
            {gt`Built by ${{ builder: r.builder ?? gt`not known` }}`} ·{" "}
            {gt`Reviewed by ${{ reviewer: r.reviewer ?? gt`not known` }}`}
          </p>
          {["failed", "unknown", "estimated"].includes(r.status) && (
            <p className="font-medium">{gt`The second review did not finish`}</p>
          )}
          <p dir="auto" className="max-h-64 overflow-auto whitespace-pre-wrap">
            {reviewMessage(r, gt)}
          </p>
        </div>
      ))}
    </section>
  );
}
