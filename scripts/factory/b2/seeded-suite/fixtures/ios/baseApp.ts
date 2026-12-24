// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic Expo iOS simulator .app fixture buildId digests.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

import type { FixtureAppProbeSnapshot } from "../../schema.ts";

/**
 * Reproducible Expo (`blank-typescript`) local iOS Simulator reference fixture for the 20 iOS
 * cases in B2-7 ($0 EAS credits). Every case resets cleanly from this baseline state.
 */
export const IOS_BASE_TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify(
    {
      name: "b2-ios-reference-fixture",
      private: true,
      version: "1.0.0",
      main: "index.ts",
      scripts: {
        start: "expo start",
        ios: "expo run:ios",
      },
      dependencies: {
        expo: "~53.0.0",
        react: "19.0.0",
        "react-native": "0.79.0",
      },
    },
    null,
    2,
  ),
  "app.json": JSON.stringify(
    {
      expo: {
        name: "FactoryMobileFixture",
        slug: "factory-mobile-fixture",
        scheme: "expofixture",
        ios: {
          bundleIdentifier: "com.example.expofixture",
        },
      },
    },
    null,
    2,
  ),
  "Info.plist": `<plist><dict>
  <key>CFBundleIdentifier</key><string>com.example.expofixture</string>
  <key>CFBundleExecutable</key><string>FactoryMobileFixture</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
</dict></plist>`,
  "App.tsx": `import { Text, View } from "react-native";
export default function App() {
  return (
    <View>
      <Text>Factory Mobile Ready</Text>
    </View>
  );
}
`,
};

export interface IosFixtureState {
  readonly files: Readonly<Record<string, string>>;
  readonly probe: FixtureAppProbeSnapshot;
}

export const computeIosFixtureBuildId = (
  files: Readonly<Record<string, string>>,
  patchTag: string,
): typeof TrimmedNonEmptyString.Type => {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(patchTag);
  for (const key of Object.keys(files).sort()) {
    hash.update(key);
    hash.update(files[key] ?? "");
  }
  return TrimmedNonEmptyString.make(`ios-sim-fixture:${hash.digest("hex").slice(0, 24)}`);
};

/** Returns a fresh, clean baseline Expo iOS Simulator fixture state (idempotent reset). */
export const createCleanIosFixtureState = (): IosFixtureState => {
  const files = { ...IOS_BASE_TEMPLATE_FILES };
  return {
    files,
    probe: {
      buildId: computeIosFixtureBuildId(files, "base"),
      patchSummary: "clean-base",
      routeAfterNav: "expofixture://settings",
      visibleText: "Factory Mobile Ready Balance: $48.75",
      elements: {
        "home-header": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Factory Mobile Ready",
          inViewport: true,
        },
        "primary-cta": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Confirm order",
          inViewport: true,
        },
        "filter-chip": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Filter items",
          inViewport: true,
        },
        "sync-button": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Sync now",
          inViewport: true,
        },
      },
      counterAfterClick: 3,
      invalidFormRejected: true,
      validFormAccepted: true,
      calculatedValue: "$48.75",
      runtimeExceptions: [],
      horizontalOverflowPx: 0,
      persistedAfterReload: "mobile-draft-v1",
    },
  };
};
