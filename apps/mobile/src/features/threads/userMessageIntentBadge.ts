import type {
  OrchestrationV2TurnItemStatus,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface UserMessageIntentBadgePresentation {
  readonly label: string;
  readonly accessibilityLabel: string;
}

export function resolveUserMessageIntentBadge(
  intent: OrchestrationV2UserMessageInputIntent | undefined,
  status?: OrchestrationV2TurnItemStatus,
  resolve: MessageResolver = mSource,
): UserMessageIntentBadgePresentation | null {
  // The turn ended first: Stop dropped it, or factory routing carries it to a later turn.
  if (status === "cancelled" && (intent === "steer" || intent === "promoted_queued_to_steer")) {
    return {
      label: resolve(msg("Steer · not read in this turn")),
      accessibilityLabel: resolve(msg("The turn ended before the agent read this steer.")),
    };
  }
  if (status === "pending" && (intent === "steer" || intent === "promoted_queued_to_steer")) {
    return {
      label: resolve(msg("Steer · waiting to be read")),
      accessibilityLabel: resolve(
        msg("Steer waiting for the agent to read it after the running command finishes"),
      ),
    };
  }
  switch (intent) {
    case "steer":
      return {
        label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
        accessibilityLabel: resolve(msg("Steered the active turn")),
      };
    case "promoted_queued_to_steer":
      return {
        label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
        accessibilityLabel: resolve(
          msg("Originally queued, then promoted to steer the active turn"),
        ),
      };
    case "queued_turn":
    case "turn_start":
    case undefined:
      return null;
  }
}
