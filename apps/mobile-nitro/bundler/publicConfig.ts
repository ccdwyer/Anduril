import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/**
 * Compiles T3 Connect's public settings into the bundle from the build environment. Each is
 * empty when unset, which leaves Connect and hosted links off (see src/cloud/config.ts).
 */
export default function publicConfig() {
  const env = loadRepoEnv();
  const define = {
    __T3CODE_BUILD_REPOSITORY__: env.T3CODE_DESKTOP_UPDATE_REPOSITORY,
    __T3CODE_BUILD_RELAY_URL__: env.T3CODE_RELAY_URL,
    __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY,
    __T3CODE_BUILD_CLERK_JWT_TEMPLATE__: env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE,
    __T3CODE_BUILD_HOSTED_APP_URL__: env.EXPO_PUBLIC_HOSTED_APP_URL,
    __T3CODE_BUILD_MARKETING_SITE_URL__: env.EXPO_PUBLIC_MARKETING_SITE_URL,
    __T3CODE_BUILD_APP_STORE_URL__: env.EXPO_PUBLIC_APP_STORE_URL,
    __T3CODE_BUILD_GOOGLE_PLAY_URL__: env.EXPO_PUBLIC_GOOGLE_PLAY_URL,
  };
  return {
    name: "t3-public-config",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            ...Object.fromEntries(
              Object.entries(define).map(([key, value]) => [
                key,
                JSON.stringify(value?.trim() ?? ""),
              ]),
            ),
          },
        },
      };
    },
  };
}
