import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  slaLabel,
  waited,
  inboxTitle,
  inboxQueue,
  requestCost,
} from "@t3tools/shared/factoryInbox";
import { factoryUpdateMessage } from "@t3tools/client-runtime/connection";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useRef, useState, useEffect, type ReactNode } from "react";
import { Keyboard, TextInput, type ScrollViewInstance, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import * as SecureStore from "expo-secure-store";
import { needsUpdate, updateDetail, inboxCount } from "@t3tools/shared/factoryInboxCount";
import { useAppForeground } from "../../lib/appState";
import { knownServers } from "./inboxModel";
import { homeInboxCountAtom, inboxAccessAtom, inboxAtom, identity } from "./inboxRpc";
import { useOpenedItem } from "./useOpenedItem";
import { AnswerQuestion } from "./BuilderQuestion";
import { FactoryReview } from "./FactoryReview";

function Page({ title, children }: { title: string; children: ReactNode }) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const scroll = useRef<ScrollViewInstance>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reveal the entire rationale field after the keyboard settles.
  useEffect(() => {
    const listener = Keyboard.addListener("keyboardDidShow", () => {
      if (!navigation.isFocused()) return;
      const field = TextInput.State.currentlyFocusedInput();
      if (field)
        scroll.current
          ?.getScrollResponder()
          ?.scrollResponderScrollNativeHandleToKeyboard(field, 120, true);
    });
    return () => listener.remove();
  }, [navigation]);
  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      <AppBar title={title} onBack={() => navigation.goBack()} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        ref={scroll}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-3 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {children}
      </ScreenScrollView>
    </KeyboardAvoidingView>
  );
}

const knownKey = "factory.inbox.access.v1";
export function FactoryInboxEntry() {
  const gt = useGT();
  const navigation = useNavigation();
  const states = useAtomValue(inboxAccessAtom);
  const [saved, setSaved] = useState<readonly string[]>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore only server IDs, never the requests or authority.
  useEffect(() => {
    void SecureStore.getItemAsync(knownKey)
      .then((raw) => {
        const ids: unknown = raw ? JSON.parse(raw) : [];
        setSaved(
          Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
        );
      })
      .catch(() => setSaved([]));
  }, []);
  const known = knownServers(states, saved ?? []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist access changes for offline launches.
  useEffect(() => {
    if (!saved || JSON.stringify(saved) === JSON.stringify(known)) return;
    void SecureStore.setItemAsync(knownKey, JSON.stringify(known))
      .then(() => setSaved(known))
      .catch(() => {});
  }, [known, saved]);
  const total = useAtomValue(homeInboxCountAtom(useIsFocused(), useAppForeground()));
  const count = inboxCount(total, gt);
  const label = total?.uncertain ? gt`May need you` : gt`Needs you`;
  const m = useMessages();
  const update = [...states.values()].includes("update");
  const visible = known.length > 0 || update;
  return visible ? (
    <ListActionRow
      label={label}
      {...(count && {
        detail: count.text,
        accessibilityLabel: total?.uncertain ? label + " · " + count.text : count.label,
      })}
      description={update ? m(factoryUpdateMessage) : gt`Factory`}
      onPress={() => navigation.dispatch(StackActions.push("FactoryInbox"))}
    />
  ) : null;
}

export function FactoryInboxScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const { servers, rows } = useAtomValue(inboxAtom);
  const m = useMessages();
  const complete =
    servers.length > 0 && servers.every((s) => typeof s.answer !== "string" && !s.answer.more);
  return (
    <Page title={gt`Needs you`}>
      {servers.map(({ label, environmentId, answer }) => {
        const message =
          answer === "update"
            ? m(factoryUpdateMessage)
            : answer === "offline"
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
      {complete && !rows.length ? <Text>{gt`Nothing is waiting for you.`}</Text> : null}
      {rows.map((row) => {
        const { item, operation, environmentId, label, needsYou } = row;
        const title = inboxTitle(row, gt);
        const queue = inboxQueue(row, gt);
        const detail = [
          updateDetail(needsYou) ?? (queue !== title && !operation?.question ? queue : null),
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
            {operation?.question && !needsUpdate(needsYou) ? (
              <View className="gap-3 bg-grouped-card px-4 pb-4">
                <AnswerQuestion environmentId={environmentId} question={operation.question} />
              </View>
            ) : null}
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
  const m = useMessages();
  const server = servers.find((s) => s.environmentId === environmentId);
  const { row, note, setNote } = useOpenedItem(
    rows.find((r) => r.environmentId === environmentId && r.item.workItemId === workItemId),
    !!server,
    (opened) => !!opened.operation?.question,
  );
  return (
    <Page title={gt`Review build`}>
      {!server || (server.actor && row && server.actor !== row.actor) ? (
        <Text accessibilityRole="alert">{gt`Access unavailable`}</Text>
      ) : server.answer === "update" ? (
        <Text accessibilityRole="alert">{m(factoryUpdateMessage)}</Text>
      ) : row && needsUpdate(row.needsYou) ? (
        <Text>
          {gt`Update required`} {updateDetail(row.needsYou)}
        </Text>
      ) : row ? (
        <FactoryReview
          row={row}
          connected={!!server.actor}
          note={note}
          setNote={setNote}
          refresh={() => {
            if (server && typeof server.answer !== "string") registry.refresh(server.answer.target);
          }}
        />
      ) : (
        <Text accessibilityRole="alert">
          {server?.answer === "offline"
            ? gt`Offline`
            : typeof server.answer === "string"
              ? gt`Status unavailable`
              : gt`This item is no longer waiting for you.`}
        </Text>
      )}
    </Page>
  );
}
