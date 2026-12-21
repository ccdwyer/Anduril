/**
 * Runtime and install names that would collide with an upstream T3 Code install on one machine.
 * Code keeps reading the upstream `T3CODE_*` names so upstream merges stay clean;
 * `adoptAppEnvironment` maps the user-facing `ANDURIL_*` names onto them at each entry point.
 */

export const APP_DISPLAY_NAME = "Anduril";
/** Lowercase name for CLI binaries, folders, sockets, MCP servers and other machine-facing names. */
export const APP_SLUG = "anduril";
export const APP_CLI_NAME = "anduril";
export const APP_HOME_DIR_NAME = `.${APP_SLUG}`;
/** T3 Code listens on 3773 and scans upward from it; its dev runner uses 5733+ and 13773+. */
export const APP_DEFAULT_PORT = 4773;
/** T3 Code serves HTTPS on 443 through Tailscale Serve, and a host has one route per port. */
export const APP_TAILSCALE_SERVE_PORT = 8443;

declare const __T3CODE_BUILD_REPOSITORY__: string | undefined;

/** A GitHub `owner/name`, or null for anything else. */
export const parseAppRepository = (value: string | undefined): string | null => {
  const repository = value?.trim() ?? "";
  return /^[\w-][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/.test(repository) ? repository : null;
};
const sourceEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  ?.env;
/**
 * The GitHub repository of this copy's releases, source, issues and docs, or null when whoever
 * built it set none: links to it are hidden and updates are off. Builds compile it in, so a
 * variable cannot move an installed copy's updates; only code run from source reads the variable,
 * before `adoptAppEnvironment` runs.
 */
export const APP_RELEASE_REPOSITORY: string | null = parseAppRepository(
  typeof __T3CODE_BUILD_REPOSITORY__ === "undefined"
    ? (sourceEnv?.ANDURIL_DESKTOP_UPDATE_REPOSITORY ?? sourceEnv?.T3CODE_DESKTOP_UPDATE_REPOSITORY)
    : __T3CODE_BUILD_REPOSITORY__,
);
export const APP_REPOSITORY_URL =
  APP_RELEASE_REPOSITORY && `https://github.com/${APP_RELEASE_REPOSITORY}`;
export const appUserDocUrl = (page: string): string | null =>
  APP_REPOSITORY_URL && `${APP_REPOSITORY_URL}/blob/main/docs/user/${page}`;
/** This copy's installers. T3 Code's own installer installs T3 Code's CLI. */
const APP_INSTALL_SCRIPTS =
  APP_RELEASE_REPOSITORY &&
  `https://raw.githubusercontent.com/${APP_RELEASE_REPOSITORY}/main/scripts`;
export const APP_INSTALL_SH_URL = APP_INSTALL_SCRIPTS && `${APP_INSTALL_SCRIPTS}/install.sh`;
export const APP_INSTALL_PS1_URL = APP_INSTALL_SCRIPTS && `${APP_INSTALL_SCRIPTS}/install.ps1`;
export const APP_REVERSE_DNS = "dev.anduril.app";
export const APP_DEV_REVERSE_DNS = `${APP_REVERSE_DNS}.dev`;
export const APP_PREVIEW_REVERSE_DNS = `${APP_REVERSE_DNS}.preview`;

export const APP_URL_SCHEME = "anduril";
export const APP_DEV_URL_SCHEME = `${APP_SLUG}-dev`;
export const APP_PREVIEW_URL_SCHEME = `${APP_SLUG}-preview`;
export const APP_URL_SCHEMES = [
  APP_URL_SCHEME,
  APP_PREVIEW_URL_SCHEME,
  APP_DEV_URL_SCHEME,
] as const;
/** Matches `anduril:`, `anduril-dev:` and `anduril-preview:` (a URL's `protocol`). */
export const APP_URL_PROTOCOL_PATTERN = new RegExp(`^${APP_SLUG}(?:-[a-z]+)?:$`);

export const cliExecutableName = (platform: string): string =>
  platform === "win32" ? `${APP_CLI_NAME}.exe` : APP_CLI_NAME;
export const cliLauncherName = (platform: string): string =>
  platform === "win32" ? `${APP_CLI_NAME}.cmd` : APP_CLI_NAME;

export const APP_ENV_PREFIX = "ANDURIL_";
const UPSTREAM_ENV_PREFIX = "T3CODE_";
/** Set once an Anduril process has adopted its environment, so its own children keep it. */
export const APP_ENV_ADOPTED = `${APP_ENV_PREFIX}ENV_ADOPTED`;

/** The variable a user sets for the internal `T3CODE_*` name, e.g. `ANDURIL_HOME` for `T3CODE_HOME`. */
export const appEnvName = (upstreamName: string): string =>
  upstreamName.startsWith(UPSTREAM_ENV_PREFIX)
    ? APP_ENV_PREFIX + upstreamName.slice(UPSTREAM_ENV_PREFIX.length)
    : upstreamName;

/**
 * Run first in every Anduril entry point. Drops inherited `T3CODE_*` variables (a shell set up
 * for T3 Code must not steer Anduril) and copies each `ANDURIL_*` variable onto the internal
 * `T3CODE_*` name. A process started by an adopted Anduril process keeps what its parent set.
 */
export function adoptAppEnvironment(env: Record<string, string | undefined>): void {
  if (env[APP_ENV_ADOPTED] === "1") return;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith(UPSTREAM_ENV_PREFIX)) delete env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (key === APP_ENV_ADOPTED || value === undefined) continue;
    if (key.startsWith(APP_ENV_PREFIX)) {
      env[UPSTREAM_ENV_PREFIX + key.slice(APP_ENV_PREFIX.length)] = value;
    }
  }
  env[APP_ENV_ADOPTED] = "1";
}
