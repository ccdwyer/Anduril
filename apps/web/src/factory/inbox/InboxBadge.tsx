import { useAtomSet } from "@effect/atom-react";
import { PositiveInt, type EnvironmentId, type ProjectPrincipal } from "@t3tools/contracts";
import { inboxRows, PAGE } from "@t3tools/shared/factoryInbox";
import { inboxCount, personalWait } from "@t3tools/shared/factoryInboxCount";
import { useGT } from "gt-react";
import { useEffect } from "react";
import { Badge } from "../../components/ui/badge";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { factoryInboxEnvironment } from "./inboxRpc";
import { factoryInboxTitleAtom } from "./inboxTitle";

export function useInboxRows(environmentId: EnvironmentId, principal: ProjectPrincipal) {
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const query = useEnvironmentQuery(
    connected
      ? factoryInboxEnvironment.list({
          environmentId,
          input: {
            inboxActorId: principal.actorId,
            includeOperations: true,
            limit: PositiveInt.make(PAGE + 1),
          },
        })
      : null,
  );
  const rows = query.data && !query.error ? inboxRows(query.data) : [];
  const count = rows.filter((row) =>
    personalWait(row.needsYou, principal, row.item.projectId),
  ).length;
  return { query, rows, count };
}

export function InboxBadge({ count }: { count: number }) {
  const gt = useGT();
  const badge = inboxCount(count, gt);
  return (
    badge && (
      <>
        <span aria-hidden="true">
          <Badge variant="secondary">{badge.text}</Badge>
        </span>
        <span className="sr-only">{badge.label}</span>
      </>
    )
  );
}

export function InboxNavigationCount({
  environmentId,
  principal,
  workspace,
}: {
  environmentId: EnvironmentId;
  principal: ProjectPrincipal;
  workspace?: boolean;
}) {
  const gt = useGT();
  const { count } = useInboxRows(environmentId, principal);
  const setTitle = useAtomSet(factoryInboxTitleAtom);
  const label = inboxCount(count, gt)?.label ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The app owns document.title outside React.
  useEffect(() => {
    if (!workspace) return;
    setTitle(label);
    return () => setTitle(null);
  }, [workspace, label, setTitle]);
  return <InboxBadge count={count} />;
}
