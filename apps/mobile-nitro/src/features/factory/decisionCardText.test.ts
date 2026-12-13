import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import { decisionCardText, memberNames } from "./decisionCardText.ts";

const names = memberNames([
  { actorId: "actor-ada", displayName: "Ada Lovelace" },
  { actorId: "actor-blank", displayName: "  " },
  { actorId: "actor-echo", displayName: "actor-echo" },
]);

const decided = (decidedBy: string, extra: { notThisDevice?: true } = {}) =>
  ({ kind: "decided", action: "approve", approvalValid: true, decidedBy, ...extra }) as const;

describe("decision card wording", () => {
  it("names the person who decided by their display name", () => {
    expect(decisionCardText(decided("actor-ada"), names, mFallback)).toBe(
      "Approved by Ada Lovelace.",
    );
    expect(decisionCardText(decided("actor-ada", { notThisDevice: true }), names, mFallback)).toBe(
      "Ada Lovelace approved this before your decision reached this computer, so yours was not recorded.",
    );
    expect(
      decisionCardText({ kind: "waiting", waitingFor: { actorId: "actor-ada" } }, names, mFallback),
    ).toBe("Waiting for Ada Lovelace.");
  });

  it("never shows a raw actor id when no name is known", () => {
    for (const who of ["actor-missing", "actor-blank", "actor-echo"]) {
      const lines = [
        decisionCardText(decided(who), names, mFallback),
        decisionCardText({ ...decided(who), action: "reject" }, names, mFallback),
        decisionCardText(decided(who, { notThisDevice: true }), names, mFallback),
        decisionCardText(
          { ...decided(who, { notThisDevice: true }), action: "reject" },
          names,
          mFallback,
        ),
        decisionCardText({ kind: "waiting", waitingFor: { actorId: who } }, names, mFallback),
      ];
      for (const line of lines) expect(line).not.toContain(who);
      expect(lines).toEqual([
        "Approved by another member.",
        "Another member requested changes.",
        "Another member approved this before your decision reached this computer, so yours was not recorded.",
        "Another member requested changes before your decision reached this computer, so yours was not recorded.",
        "Waiting for another member.",
      ]);
    }
  });

  it("still speaks to the viewer about their own decision", () => {
    expect(decisionCardText({ ...decided("actor-ada"), byViewer: true }, names, mFallback)).toBe(
      "You approved this.",
    );
  });
});
