import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { createConnectionsQuery } from "./connectionRpc";
import { factoryLocation } from "./factoryLocation";

/** Says on the board when budget breaches and blocked verifications reach no one. */
export function AlertChannelNotice({
  emptyProject,
  environmentId,
  projectId,
}: {
  emptyProject: boolean;
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const [list] = useState(createConnectionsQuery);
  const query = useEnvironmentQuery(list({ environmentId, input: { projectId, kind: "action" } }));
  const channel = query.data?.alertChannel;
  if (!channel || (channel.configured && channel.undeliveredAlerts === 0)) return null;
  if (emptyProject && !channel.hasApprovedBuild && channel.undeliveredAlerts === 0) {
    return (
      <Link
        {...factoryLocation(environmentId, projectId, "connections")}
        className="text-xs text-info underline"
      >{gt`Choose where alerts go`}</Link>
    );
  }
  return (
    <div
      role="alert"
      className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground wrap-anywhere"
    >
      <strong>
        {channel.configured ? gt`Some alerts were not delivered` : gt`Alerts go nowhere`}
      </strong>
      <span>
        {channel.configured
          ? gt`Alerts not delivered in the last 7 days: ${channel.undeliveredAlerts}. Check the delivery history.`
          : gt`Budget breaches and blocked verifications reach no one. Add an active “Failed or over budget” rule without filters and a working destination.`}
      </span>
      <Link
        {...factoryLocation(environmentId, projectId, "connections")}
        className="ml-auto text-info"
      >{gt`Open notification settings`}</Link>
    </div>
  );
}
