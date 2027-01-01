import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { isCatalogError, make, saveFailedMessage } from "../../connection/catalog-store";
import * as MobileSecureStorage from "../../persistence/mobile-secure-storage";
import { appAtomRegistry } from "../../state/atom-registry";

function retry() {
  environmentCatalog.retryCatalog(appAtomRegistry);
}

export function CatalogRecovery({ children }: { children: ReactNode }) {
  const m = useMessages();
  const gt = useGT();
  const failure = useAtomValue(environmentCatalog.catalogFailureAtom);
  const [saving, setSaving] = useState(false);
  if (!failure) return children;
  const kind = isCatalogError(failure.error) ? failure.error.catalogFailure : "unreadable";
  const message =
    kind === "save"
      ? m(saveFailedMessage)
      : kind === "newer"
        ? gt`Update the app to read connections saved by a newer version.`
        : kind === "damaged"
          ? gt`The saved connections on this device are damaged.`
          : gt`Could not read saved connections. Unlock this device and try again.`;
  const startOver = gt`Start over`;
  function confirmReset() {
    void Dialog.confirm({
      title: startOver,
      message: gt`A secure copy of the damaged data will be kept on this device. You’ll need to connect to your computers again.`,
      confirmText: startOver,
      destructive: true,
      onConfirm: () => {
        setSaving(true);
        // The connection runtime itself failed, so use the secure store directly.
        void make()
          .pipe(
            Effect.flatMap((store) => store.startOver),
            Effect.scoped,
            Effect.provide(MobileSecureStorage.layer),
            Effect.runPromise,
          )
          .then(retry, () => {
            Dialog.alert(gt`Could not start over. Check your device storage and try again.`);
          })
          .finally(() => setSaving(false));
      },
    });
  }
  return (
    <View className="w-full items-center gap-3">
      <AppText
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        className="text-center text-base text-foreground"
      >
        {message}
      </AppText>
      <Button label={gt`Try again`} tone="primary" fullWidth disabled={saving} onPress={retry} />
      {kind === "damaged" ? (
        <Button label={startOver} fullWidth loading={saving} onPress={confirmReset} />
      ) : null}
    </View>
  );
}
