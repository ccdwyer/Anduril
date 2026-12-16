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
/** Where Anduril's own releases live. The CLI and desktop updaters never read T3 Code's. */
export const APP_RELEASE_REPOSITORY = "ccdwyer/Anduril";
/** Anduril's own source, issues and docs. In-app links never point at T3 Code's. */
export const APP_REPOSITORY_URL = `https://github.com/${APP_RELEASE_REPOSITORY}`;
export const appUserDocUrl = (page: string): string =>
  `${APP_REPOSITORY_URL}/blob/main/docs/user/${page}`;
/** Anduril's installers. T3 Code's own installer installs T3 Code's CLI. */
const APP_INSTALL_SCRIPTS = `https://raw.githubusercontent.com/${APP_RELEASE_REPOSITORY}/main/scripts`;
export const APP_INSTALL_SH_URL = `${APP_INSTALL_SCRIPTS}/install.sh`;
export const APP_INSTALL_PS1_URL = `${APP_INSTALL_SCRIPTS}/install.ps1`;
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
