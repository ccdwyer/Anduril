import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  mobilePlatforms,
  readMobileVerifier,
  type MobileHold,
  type MobilePlatform,
} from "../intake/manual/MobileVerifierReadiness.ts";

/**
 * A project with this mobile verifier set up, even one not usable yet, names the app each change
 * is for. The web slot applies the same rule to the statuses it is sent, so the two agree.
 */
const choosesPlatform = (hold: MobileHold | null) =>
  hold !== "missing" && hold !== "disabled" && hold !== "server";

/** The mobile apps a change on this project may be for; empty means it is for web, as before. */
export const mobileChoices = Effect.fn("IdeationPlatforms.mobileChoices")(function* (
  projectId: string,
  sql: SqlClient.SqlClient,
) {
  const choices: Array<MobilePlatform> = [];
  for (const platform of mobilePlatforms) {
    if (choosesPlatform(yield* readMobileVerifier(ProjectId.make(projectId), platform, sql)))
      choices.push(platform);
  }
  return choices;
});

const NAMES = { web: "Web", ios: "iOS", android: "Android" } as const;

export const choosePlatformMessage = (choices: ReadonlyArray<MobilePlatform>) => {
  const names = (["web", ...choices] as const).map((platform) => NAMES[platform]);
  return `Choose the app this change is for: ${names.slice(0, -1).join(", ")} or ${names.at(-1)}.`;
};
