import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { APP_RELEASE_REPOSITORY, APP_REPOSITORY_URL } from "@t3tools/contracts/appIdentity";

// The GitHub star prompt's rules, shared by every client: when to ask, what counts as a
// dismissal, and which servers still need one written.

/** Null when this copy was built without a repository, so there is nothing to star. */
export const GITHUB_STAR_PROMPT_URL = APP_REPOSITORY_URL;
// Separate keys so a count written by another tab can never undo a dismissal.
export const GITHUB_STAR_PROMPT_SENT_KEY = "t3code:github-star-prompt:sent";
export const GITHUB_STAR_PROMPT_DISMISSED_KEY = "t3code:github-star-prompt:dismissed";
/** How long the focused page must go without input before asking. */
export const GITHUB_STAR_PROMPT_IDLE_MS = 30_000;
const PROMPTS_BEFORE_ASKING = 5;

/** Whether the prompt may ask once `sent` prompts were counted. */
export const asksAfterPrompts = (sent: number): boolean => sent > PROMPTS_BEFORE_ASKING;

export interface StarPromptServer {
  readonly environmentId: EnvironmentId;
  /** Null while disconnected. */
  readonly generation: number | null;
  /** Null until the server's settings load. */
  readonly dismissed: boolean | null;
  readonly canWriteSettings: boolean;
}

export interface StarPromptDismissals {
  /** Dismissed earlier in this session, where no store could keep it. */
  readonly session: boolean;
  readonly localStorage: boolean;
  readonly clientSettings: boolean;
  readonly servers: ReadonlyArray<StarPromptServer>;
}

export const isStarPromptDismissed = (dismissals: StarPromptDismissals): boolean =>
  dismissals.session ||
  dismissals.localStorage ||
  dismissals.clientSettings ||
  dismissals.servers.some((server) => server.dismissed === true);

/** Asking before a connected server reports its settings could repeat a prompt it dismissed. */
export const isWaitingForServerSettings = (servers: ReadonlyArray<StarPromptServer>): boolean =>
  servers.some((server) => server.generation !== null && server.dismissed === null);

/**
 * The connected servers that can take the dismissal and don't have it, once per connection: a
 * server too old to know the field accepts the patch and drops it.
 */
export const starPromptServersToStamp = (
  servers: ReadonlyArray<StarPromptServer>,
  stamped: ReadonlyMap<EnvironmentId, number>,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly generation: number }> =>
  servers.flatMap(({ environmentId, generation, dismissed, canWriteSettings }) =>
    generation === null ||
    dismissed !== false ||
    !canWriteSettings ||
    stamped.get(environmentId) === generation
      ? []
      : [{ environmentId, generation }],
  );

/** The star check's and star's input. The server's GitHub account stands in for the user's. */
export const githubStarPromptRepository =
  APP_RELEASE_REPOSITORY === null
    ? null
    : {
        provider: SourceControlProviderKind.make("github"),
        host: "github.com" as const,
        repository: APP_RELEASE_REPOSITORY,
      };
