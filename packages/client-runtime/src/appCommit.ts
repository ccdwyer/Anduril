import { APP_REPOSITORY_URL } from "@t3tools/contracts/appIdentity";

/** Taps on the version that show the commit. Fewer than the 5 that check for an update. */
export const COMMIT_TAP_COUNT = 3;

/** The commit on this copy's repository, or null when the build names no repository. */
export const appCommitUrl = (commit: string): string | null =>
  APP_REPOSITORY_URL && `${APP_REPOSITORY_URL}/commit/${commit}`;
