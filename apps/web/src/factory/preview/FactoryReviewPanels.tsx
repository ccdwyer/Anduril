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
  if (!reviewOpen || !reviewer) return <FactoryB2Panels {...props} />;
  return (
    <DecisionDraftProvider
      key={JSON.stringify([environmentId, projectId, requestId, runId, reviewer])}
    >
      <FactoryB2Panels {...props} />
    </DecisionDraftProvider>
  );
}
