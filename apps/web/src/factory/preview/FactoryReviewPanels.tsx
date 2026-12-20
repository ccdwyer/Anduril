import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { DecisionDraftProvider } from "../decisions/DecisionRecordDrawer";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { FactoryB2Panels, type FactoryB2PanelsProps } from "./FactoryB2Panels";

export function FactoryReviewPanels(props: FactoryB2PanelsProps) {
  const { environmentId, projectId, requestId, runId, reviewOpen } = props;
  const actor = useEnvironmentQuery(
    reviewOpen ? factoryRolesEnvironment.whoami({ environmentId, input: {} }) : null,
  );
  const reviewer = actor.error ? null : actor.data?.principal?.actorId;
  // Keep the draft mounted during a failed lookup, but never use a previous identity to display it.
  const [lastReviewer, setLastReviewer] = useState(reviewer);
  if (reviewer && reviewer !== lastReviewer) setLastReviewer(reviewer);
  if (!reviewOpen) return <FactoryB2Panels {...props} />;
  return (
    <DecisionDraftProvider
      key={JSON.stringify([environmentId, projectId, requestId, runId, reviewer ?? lastReviewer])}
      enabled={!!reviewer}
    >
      <FactoryB2Panels {...props} />
    </DecisionDraftProvider>
  );
}
