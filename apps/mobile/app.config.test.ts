import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
const publicEnv = vi.hoisted((): Record<string, string> => ({}));
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, ...publicEnv }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of Object.keys(publicEnv)) delete publicEnv[key];
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "dev.anduril.app"],
  ["production", "dev.anduril.app"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).not.toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(assetLinks.map((link) => link.target.package_name)).not.toContain(identifier);
});

it("claims no web domains and sends no traces when no hosted app or Clerk instance is configured", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.associatedDomains).toEqual([]);
  expect(config.android?.intentFilters).toEqual([]);
  expect(config.extra?.observability?.tracesUrl).toBeNull();
});

it("claims the configured hosted app and Clerk instance domains", async () => {
  publicEnv.EXPO_PUBLIC_HOSTED_APP_URL = "https://app.example.test";
  // Encodes the Clerk frontend API host clerk.example.test.
  publicEnv.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==";
  const config = await loadConfig("production");
  expect(config.ios?.associatedDomains).toEqual([
    "applinks:clerk.example.test",
    "webcredentials:clerk.example.test",
    "applinks:app.example.test",
  ]);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host: "app.example.test", pathPrefix: "/threads/" },
  ]);
});
