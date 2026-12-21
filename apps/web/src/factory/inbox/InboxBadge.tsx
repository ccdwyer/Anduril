import { useAtomSet } from "@effect/atom-react";
import { PositiveInt, type EnvironmentId, type ProjectPrincipal } from "@t3tools/contracts";
import { inboxRows, PAGE } from "@t3tools/shared/factoryInbox";
import { inboxCount, personalWait, type InboxTotal } from "@t3tools/shared/factoryInboxCount";
import { useGT } from "gt-react";
import { useEffect } from "react";
import { Badge } from "../../components/ui/badge";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { factoryInboxEnvironment } from "./inboxRpc";
import { factoryInboxTitleAtom } from "./inboxTitle";

/** One read for the badge, the list and the notifications. */
export const inboxQuery = (
  environmentId: EnvironmentId,
  inboxActorId: ProjectPrincipal["actorId"],
) =>
  factoryInboxEnvironment.list({
    environmentId,
    input: { inboxActorId, includeOperations: true, limit: PositiveInt.make(PAGE + 1) },
  });

export function useInboxRows(environmentId: EnvironmentId, principal: ProjectPrincipal) {
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const query = useEnvironmentQuery(
    connected ? inboxQuery(environmentId, principal.actorId) : null,
  );
  const rows = query.data && !query.error ? inboxRows(query.data) : [];
  const count = rows.filter((row) =>
    personalWait(row.needsYou, principal, row.item.projectId),
  ).length;
  return { query, rows, total: { count, partial: (query.data?.workItems.length ?? 0) > PAGE } };
}

export function InboxBadge({ total }: { total: InboxTotal }) {
  const gt = useGT();
  const badge = inboxCount(total, gt);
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
  const { total } = useInboxRows(environmentId, principal);
  const setTitle = useAtomSet(factoryInboxTitleAtom);
  const label = inboxCount(total, gt)?.label ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The app owns document.title outside React.
  useEffect(() => {
    if (!workspace) return;
    setTitle(label);
    return () => setTitle(null);
  }, [workspace, label, setTitle]);
  return <InboxBadge total={total} />;
}
