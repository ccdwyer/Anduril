import {
  createHourlyCheck,
  fetchAppStoreUpdate,
  storePageUrl,
  storeReviewUrl,
} from "@t3tools/client-runtime/app-store";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";

import { STORE_PAGES } from "../../cloud/config.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { openUrl, t3Platform } from "../../platform/native.ts";
import { whenLaunchSettled } from "../../platform/startupTrace.ts";
import { appAtomRegistry } from "../../state/registry.ts";

const storePlatform = Platform.OS === "ios" ? "ios" : "android";
const storePage = storePageUrl(storePlatform, STORE_PAGES);
/** Null when this build names no store listing for the platform. */
export const storeReviewPage = storeReviewUrl(storePlatform, STORE_PAGES);

/** The newer store release this device can install, or null. */
export const storeUpdateAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:store-update"),
);

async function readStoreUpdate(): Promise<string | null> {
  if (Platform.OS === "android") {
    const versionCode = await t3Platform().readPlayStoreUpdate();
    return versionCode === undefined ? null : String(versionCode);
  }
  const build = t3Platform().getAppBuild();
  return fetchAppStoreUpdate({
    bundleId: build.bundleId,
    appVersion: build.version,
    osVersion: build.systemVersion,
  });
}

export function installStoreUpdateChecks(): () => void {
  // Without a listing there is no page to offer an update on.
  if (storePage === null) return () => {};
  const check = createHourlyCheck(async () => {
    appAtomRegistry.set(storeUpdateAtom, await readStoreUpdate());
  });
  // The lookup is a network call, so it stays out of cold launch, also when the app turns active
  // before launch has settled.
  const checkAfterLaunch = () => void whenLaunchSettled().then(check);
  checkAfterLaunch();
  return onAppStateChange((state) => {
    if (state === "active") checkAfterLaunch();
  });
}

export function openStorePage(): void {
  if (storePage !== null) openUrl(storePage);
}
