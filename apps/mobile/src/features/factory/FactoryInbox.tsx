import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  slaLabel,
  waited,
  inboxTitle,
  inboxQueue,
  requestCost,
} from "@t3tools/shared/factoryInbox";
import { useGT } from "gt-react-native";
import { useContext, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { inboxVisibleAtom, inboxAtom, identity } from "./inboxRpc";
import { FactoryReview } from "./FactoryReview";

function Page({ title, children }: { title: string; children: ReactNode }) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={title} onBack={() => navigation.goBack()} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-3 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {children}
      </ScreenScrollView>
    </View>
  );
}

export function FactoryInboxEntry() {
  const gt = useGT();
  const navigation = useNavigation();
  const visible = useAtomValue(inboxVisibleAtom);
  return visible ? (
    <ListActionRow
      label={gt`Needs you`}
      description={gt`Factory`}
      onPress={() => navigation.dispatch(StackActions.push("FactoryInbox"))}
    />
  ) : null;
}

export function FactoryInboxScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const { servers, rows } = useAtomValue(inboxAtom);
  const complete =
    servers.length > 0 && servers.every((s) => typeof s.answer !== "string" && !s.answer.more);
  return (
    <Page title={gt`Needs you`}>
      {servers.map(({ label, environmentId, answer }) => {
        const message =
          answer === "offline"
            ? gt`Offline`
            : answer === "loading"
              ? gt`Checking…`
              : typeof answer === "string"
                ? gt`Could not check this server.`
                : answer.more
                  ? gt`More than 200 open requests. Blocked builds past the first 200 are not listed.`
                  : null;
        return message ? (
          <Text key={environmentId} className="text-warning-foreground">
            {label} · {message}
          </Text>
        ) : null;
      })}
      {!servers.length ? <Text>{gt`Access unavailable`}</Text> : null}
      {complete && !rows.length ? <Text>{gt`No open alerts.`}</Text> : null}
      {rows.map((row) => {
        const { item, operation, environmentId, label, needsYou } = row;
        const title = inboxTitle(row, gt);
        const queue = inboxQueue(row, gt);
        const detail = [
          queue !== title ? queue : null,
          label,
          row.projectName,
          slaLabel(needsYou.sla.state, gt),
          waited(needsYou.sla.ageMs, gt),
          needsYou.heldUntilMs !== undefined ? gt`Quiet hours` : null,
          operation?.spendUsd != null ? requestCost.format(operation.spendUsd) : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <View
            key={JSON.stringify([environmentId, item.workItemId])}
            className="overflow-hidden rounded-2xl"
          >
            <ListActionRow
              label={title}
              description={item.redactedSummary + " · " + detail}
              onPress={() =>
                navigation.dispatch(
                  StackActions.push("FactoryInboxItem", {
                    environmentId,
                    workItemId: item.workItemId,
                  }),
                )
              }
            />
          </View>
        );
      })}
      <Button
        label={gt`Refresh`}
        onPress={() => {
          for (const { answer, environmentId } of servers) {
            registry.refresh(identity({ environmentId, input: {} }));
            if (typeof answer !== "string") registry.refresh(answer.target);
          }
        }}
      />
    </Page>
  );
}

export function FactoryItemScreen({
  route,
}: StaticScreenProps<{ environmentId: string; workItemId: string }>) {
  const gt = useGT();
  const { servers, rows } = useAtomValue(inboxAtom);
  const { environmentId, workItemId } = route.params;
  const registry = useContext(RegistryContext);
  const row = rows.find(
    (r) => r.environmentId === environmentId && r.item.workItemId === workItemId,
  );
  const server = servers.find((s) => s.environmentId === environmentId);
  return (
    <Page title={gt`Review build`}>
      {row && server && typeof server.answer !== "string" ? (
        <FactoryReview
          row={row}
          key={JSON.stringify([
            environmentId,
            row.item.workItemId,
            row.operation?.runId,
            row.operation?.updatedAtMs,
          ])}
          refresh={() => {
            if (typeof server.answer !== "string") registry.refresh(server.answer.target);
          }}
        />
      ) : (
        <Text accessibilityRole="alert">
          {server?.answer === "offline"
            ? gt`Offline`
            : !server || typeof server.answer === "string"
              ? gt`Status unavailable`
              : gt`This item is no longer waiting for you.`}
        </Text>
      )}
    </Page>
  );
}
