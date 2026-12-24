import type { FactoryQueueProblem } from "@t3tools/contracts/factory";
import { useGT } from "gt-react";

export function QueueWarning({ problem }: { problem: FactoryQueueProblem }) {
  const gt = useGT();
  return (
    <p role="alert" className="text-destructive">
      {problem === "restart"
        ? gt`Remote work is stopped until this server restarts. The results of running jobs may be unknown.`
        : gt`The remote job queue is unavailable. Check the database connection before retrying any work.`}
    </p>
  );
}
