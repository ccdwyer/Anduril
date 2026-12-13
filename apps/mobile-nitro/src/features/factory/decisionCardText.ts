import { memberDisplayName } from "@t3tools/client-runtime/state/factory-collaboration";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { DecisionCardState } from "./decisionCard.ts";

/** A person's display name, or null when the phone has none to show. */
export type MemberNames = (actorId: string) => string | null;

export function memberNames(
  members: ReadonlyArray<{ readonly actorId: string; readonly displayName: string }>,
): MemberNames {
  return (actorId) => memberDisplayName(members, actorId);
}

function roleName(role: string, m: MessageResolver): string {
  switch (role) {
    case "owner":
      return m(msg("a project owner"));
    case "gate_approver":
      return m(msg("a gate approver"));
    case "operator":
      return m(msg("an operator"));
    case "developer":
      return m(msg("a developer"));
    case "pm":
      return m(msg("a project manager"));
    default:
      return role;
  }
}

function decidedLine(
  state: Extract<DecisionCardState, { kind: "decided" }>,
  names: MemberNames,
  m: MessageResolver,
): string {
  const reject = state.action === "reject";
  const who = state.decidedBy === undefined ? undefined : names(state.decidedBy);
  if (state.notThisDevice && state.decidedBy !== undefined) {
    if (who === null)
      return reject
        ? m(
            msg(
              "Another member requested changes before your decision reached this computer, so yours was not recorded.",
            ),
          )
        : m(
            msg(
              "Another member approved this before your decision reached this computer, so yours was not recorded.",
            ),
          );
    return reject
      ? m(
          msg`${{ who }} requested changes before your decision reached this computer, so yours was not recorded.`,
        )
      : m(
          msg`${{ who }} approved this before your decision reached this computer, so yours was not recorded.`,
        );
  }
  if (state.notThisDevice)
    return reject
      ? m(
          msg(
            "Changes were requested before your decision reached this computer, so yours was not recorded.",
          ),
        )
      : m(msg("Approved before your decision reached this computer, so yours was not recorded."));
  if (state.recordedHere)
    return reject
      ? m(msg("Your request for changes from this phone was recorded."))
      : m(msg("Your approval from this phone was recorded."));
  if (state.action === "approve" && !state.approvalValid)
    return m(msg("Approved, but the approval no longer covers the current build."));
  if (state.byViewer)
    return reject ? m(msg("You requested changes.")) : m(msg("You approved this."));
  if (state.decidedBy !== undefined) {
    if (who === null)
      return reject
        ? m(msg("Another member requested changes."))
        : m(msg("Approved by another member."));
    return reject ? m(msg`${{ who }} requested changes.`) : m(msg`Approved by ${{ who }}.`);
  }
  if (reject) return m(msg("Changes requested."));
  return state.approvalValid
    ? m(msg("Approved."))
    : m(msg("Approved, but the approval no longer covers the current build."));
}

/** The card's one-line status, naming people by display name and never by actor id. */
export function decisionCardText(
  state: DecisionCardState,
  names: MemberNames,
  m: MessageResolver,
): string | null {
  switch (state.kind) {
    case "settled":
      return m(msg("This request is settled, so nothing on it can be decided."));
    case "superseded":
      return m(msg("A newer card replaced this one."));
    case "decided":
      return decidedLine(state, names, m);
    case "sending":
      return state.action === "approve"
        ? m(msg("Sending your approval. It goes as soon as this device reconnects."))
        : m(msg("Sending your request for changes. It goes as soon as this device reconnects."));
    case "refused":
      return state.message;
    case "waiting":
      return "role" in state.waitingFor
        ? m(msg`Waiting for ${{ who: roleName(state.waitingFor.role, m) }}.`)
        : m(
            msg`Waiting for ${{ who: names(state.waitingFor.actorId) ?? m(msg("another member")) }}.`,
          );
    case "decide":
      return null;
  }
}
