import { type GT as Translate } from "gt-i18n";
import type { RequestProgress } from "./factoryBoardStatus.ts";

export function requestProgressText(progress: RequestProgress | undefined, gt: Translate) {
  switch (progress) {
    case "resuming":
      return gt`Picking up where it left off, up to 5 minutes.`;
    case "revising":
      return gt`Updating the build after the review note`;
    case "added":
      return gt`Added to your project`;
    case "undone":
      return gt`Undone in your project`;
    default:
      return null;
  }
}
