import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIntakeListWorkItemsInput } from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import { buildNoticeText, settledBuildText } from "@t3tools/shared/factoryInbox";
import { msg, t } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { factoryWork } from "../../state/factoryDecisions.ts";
import { factoryDeliveryStatusesAtom } from "../../state/factoryDelivery.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { workflowQueryError } from "../workflows/WorkflowStepCard.tsx";
import { type DeliveryStatusView, presentDeliveryStatus } from "./deliveryStatus.ts";
import { accessRefusal, readFactoryAccess } from "./factoryAccess.ts";
import { type InboxGroup, type InboxRow, inboxRows, type RequestStatus } from "./inbox.ts";

/** The steering state of a request in plain words, for the inbox and the request header. */
export function requestStatusText(status: RequestStatus, m: MessageResolver): string {
  switch (status.kind) {
    case "update":
      return m(msg("Update required"));
    case "settled":
      return settledBuildText(t);
    case "notice":
      return buildNoticeText(status.operation, t) ?? m(msg("Update required"));
    case "decision":
      return status.count === 1
        ? m(msg("1 decision waiting"))
        : m(msg`${{ count: status.count }} decisions waiting`);
    case "paused":
      switch (status.hold) {
        case "drain":
          return m(msg("Paused: the project is finishing current work before it stops"));
        case "freeze":
          return m(msg("Paused: the project is frozen"));
        case "worker":
          return m(msg("Paused: this computer's worker is paused"));
      }
    case "held":
      return m(msg("Held for a person to look at"));
    case "budget":
      return m(msg("Stopped: over its budget"));
    case "failed":
      return m(msg("Failed"));
    case "checkNotRun":
      return status.waiting
        ? m(msg("Check couldn’t run. Run it again from the Factory board on a computer."))
        : m(msg("Check couldn’t run"));
    case "stuck":
      return m(msg("Needs attention on the computer"));
    case "verifying":
      return m(msg("Checking the build"));
    case "pullRequestReview":
      return m(msg("Pull request waiting for review"));
    case "running":
      return m(msg("Working"));
    case "queued":
      if (status.wait && "building" in status.wait)
        return m(
          msg`“${{ title: status.wait.building }}” is building in this project. This waits its turn and starts automatically.`,
        );
      if (status.wait?.workerSlotsFull)
        return m(
          msg`All worker slots on this computer are in use (${{ count: status.wait.running }}). This request starts automatically when one is free.`,
        );
      if (status.wait)
        return m(
          msg`This computer is already running ${{ count: status.wait.running }} builds. This waits its turn and starts automatically.`,
        );
      return m(msg("Queued"));
    case "done":
      return m(msg("Done"));
    case "unknown":
      return m(msg("Status not known yet"));
  }
}

function groupTitle(group: InboxGroup, m: MessageResolver): string {
  switch (group) {
    case "decision":
      return m(msg("Waiting for a decision"));
    case "blocked":
      return m(msg("Stopped or held"));
    case "active":
      return m(msg("In progress"));
    case "finished":
      return m(msg("Finished"));
  }
}

const GROUP_ICON: Readonly<Record<InboxGroup, string>> = {
  decision: "checkmark.seal",
  blocked: "exclamationmark.triangle",
  active: "hammer",
  finished: "checkmark.circle",
};

const DELIVERY_ICON: Readonly<Record<DeliveryStatusView["tone"], string>> = {
  waiting: "clock",
  problem: "exclamationmark.triangle",
  done: "checkmark.circle",
};

/** Headline, then this app's next step, then the computer's own reason, none cut short. */
function DeliveryRow(props: { readonly view: DeliveryStatusView }) {
  const theme = useTheme();
  const { view } = props;
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 14,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Icon
        name={DELIVERY_ICON[view.tone]}
        size={22}
        color={view.tone === "problem" ? theme.warningForeground : theme.foreground}
      />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {view.headline}
        </Text>
        {view.action === undefined ? null : (
          <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
            {view.action}
          </Text>
        )}
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {view.detail}
        </Text>
      </View>
    </View>
  );
}

function CenteredMessage(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingLeft: insets.left + 24,
        paddingRight: insets.right + 24,
      }}
      style={{ background: theme.screen }}
    >
      <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
        {props.title}
      </Text>
      <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
        {props.detail}
      </Text>
    </View>
  );
}

/** Factory requests on one computer, the ones waiting on people first and oldest first. */
export function FactoryInboxScreen() {
  const m = useMessages();
  const { environmentId, projectId } = useRoute().params as DetailRoutes["FactoryInbox"];
  const whoami = useAtomValue(factoryWork.whoami({ environmentId, input: {} }));
  const access = readFactoryAccess([whoami]);
  if (access.kind === "denied") return <DeniedMessage message={access.message} />;
  if (whoami._tag !== "Success") {
    return (
      <CenteredMessage
        title={
          whoami._tag === "Failure"
            ? m(msg("Could not load the inbox"))
            : m(msg("Loading the inbox…"))
        }
        detail={
          whoami._tag === "Failure" ? workflowQueryError(whoami.cause, m) : m(msg("One moment."))
        }
      />
    );
  }
  return (
    <InboxList
      environmentId={environmentId}
      input={
        projectId === undefined
          ? { inboxActorId: whoami.value.principal.actorId, includeOperations: true }
          : { projectId, includeOperations: true }
      }
    />
  );
}

function DeniedMessage(props: { readonly message: string }) {
  const m = useMessages();
  return (
    <CenteredMessage
      title={m(msg("You no longer have access to this work"))}
      detail={props.message || m(msg("This computer refused this device's Factory access."))}
    />
  );
}

function InboxList(props: {
  readonly environmentId: EnvironmentId;
  readonly input: FactoryIntakeListWorkItemsInput;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId } = props;
  const work = useAtomValue(factoryWork.listWorkItems({ environmentId, input: props.input }));
  const deliveryStatuses = useAtomValue(factoryDeliveryStatusesAtom);
  const refusal = work._tag === "Failure" ? accessRefusal(Cause.squash(work.cause)) : null;
  if (refusal !== null) return <DeniedMessage message={refusal} />;
  if (work._tag !== "Success") {
    return (
      <CenteredMessage
        title={
          work._tag === "Failure"
            ? m(msg("Could not load the inbox"))
            : m(msg("Loading the inbox…"))
        }
        detail={work._tag === "Failure" ? workflowQueryError(work.cause, m) : m(msg("One moment."))}
      />
    );
  }
  const rows = inboxRows(work.value);
  const deliveries = deliveryStatuses.filter((entry) => entry.environmentId === environmentId);
  if (rows.length === 0 && deliveries.length === 0) {
    return (
      <CenteredMessage
        title={m(msg("Nothing here yet"))}
        detail={m(msg("Requests you can see on this computer show up here."))}
      />
    );
  }
  const groups = (["decision", "blocked", "active", "finished"] as const).flatMap((group) => {
    const inGroup = rows.filter((row) => row.group === group);
    return inGroup.length === 0 ? [] : [{ group, rows: inGroup }];
  });
  const open = (row: InboxRow) =>
    navigation.push("FactoryRequest", {
      environmentId,
      projectId: row.projectId,
      requestId: row.requestId,
      title: row.title,
    });
  return (
    <ScrollPage
      gap={20}
      paddingTop={12}
      paddingBottom={28}
      paddingHorizontal={16}
      background={theme.screen}
    >
      {deliveries.length === 0 ? null : (
        <GroupedSection key="deliveries" title={m(msg("Builds delivered to this phone"))}>
          {deliveries.map((entry) => {
            return (
              <DeliveryRow key={entry.deliveryId} view={presentDeliveryStatus(entry.status, m)} />
            );
          })}
        </GroupedSection>
      )}
      {groups.map(({ group, rows: inGroup }) => (
        <GroupedSection key={group} title={groupTitle(group, m)}>
          {inGroup.map((row) => (
            <GroupedRow
              key={row.workItemId}
              icon={GROUP_ICON[group]}
              title={row.title}
              subtitle={requestStatusText(row.status, m)}
              subtitleLines={row.status.kind === "queued" ? 0 : 2}
              chevron
              onPress={() => open(row)}
            />
          ))}
        </GroupedSection>
      ))}
    </ScrollPage>
  );
}
