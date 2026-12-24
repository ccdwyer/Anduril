import { reviewMessage } from "@t3tools/shared/factoryInbox";
import type { FactoryExecutionGetCandidateManifestResult } from "@t3tools/contracts/factoryExecution";
import { useGT } from "gt-react";

type Reviews = NonNullable<FactoryExecutionGetCandidateManifestResult["secondReviews"]>;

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
