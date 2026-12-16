// T3 Connect's public configuration, compiled in from the build environment by
// bundler/publicConfig.ts. There are no built-in values: unset leaves Connect off.
declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3CODE_BUILD_CLERK_JWT_TEMPLATE__: string | undefined;
declare const __T3CODE_BUILD_HOSTED_APP_URL__: string | undefined;
declare const __T3CODE_BUILD_MARKETING_SITE_URL__: string | undefined;

export const CLERK_PUBLISHABLE_KEY =
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? ""
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__;
export const CLERK_RELAY_JWT_TEMPLATE =
  typeof __T3CODE_BUILD_CLERK_JWT_TEMPLATE__ === "undefined"
    ? ""
    : __T3CODE_BUILD_CLERK_JWT_TEMPLATE__;
export const RELAY_URL =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined" ? "" : __T3CODE_BUILD_RELAY_URL__;
/** The hosted web app copied links open through; unset builds copy Anduril's own links. */
export const HOSTED_APP_URL =
  (typeof __T3CODE_BUILD_HOSTED_APP_URL__ === "undefined" ? "" : __T3CODE_BUILD_HOSTED_APP_URL__) ||
  undefined;

/** The site serving /legal and the pages it links to; the legal screen is hidden without one. */
export const MARKETING_SITE_URL =
  (typeof __T3CODE_BUILD_MARKETING_SITE_URL__ === "undefined"
    ? ""
    : __T3CODE_BUILD_MARKETING_SITE_URL__) || undefined;

export const CLOUD_CONFIGURED = Boolean(
  CLERK_PUBLISHABLE_KEY && CLERK_RELAY_JWT_TEMPLATE && RELAY_URL,
);
