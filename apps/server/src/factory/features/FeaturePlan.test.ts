import { assert, describe, it } from "@effect/vitest";

import {
  dependentsOf,
  describePlanProblem,
  validateFeaturePlan,
  type FeatureTicket,
} from "./FeaturePlan.ts";

const t = (id: string, ...dependsOn: string[]): FeatureTicket => ({ id, dependsOn });

// The roadmap case: A → B, and C independent of both.
const ABC = [t("A"), t("B", "A"), t("C")];

describe("validateFeaturePlan", () => {
  it("orders A → B with independent C into dependency layers", () => {
    const result = validateFeaturePlan(ABC);
    assert.deepStrictEqual(result, {
      ok: true,
      order: ["A", "C", "B"],
      layers: [["A", "C"], ["B"]],
    });
  });

  it("rejects B alone because its prerequisite A is not scheduled", () => {
    const result = validateFeaturePlan(ABC, ["B"]);
    assert.deepStrictEqual(result, {
      ok: false,
      problems: [{ kind: "missing_prerequisite", ticketId: "B", prerequisiteId: "A" }],
    });
  });

  it("accepts C alone and A with B, but not B with C", () => {
    assert.deepStrictEqual(validateFeaturePlan(ABC, ["C"]), {
      ok: true,
      order: ["C"],
      layers: [["C"]],
    });
    assert.deepStrictEqual(validateFeaturePlan(ABC, ["B", "A"]), {
      ok: true,
      order: ["A", "B"],
      layers: [["A"], ["B"]],
    });
    assert.deepStrictEqual(validateFeaturePlan(ABC, ["B", "C"]), {
      ok: false,
      problems: [{ kind: "missing_prerequisite", ticketId: "B", prerequisiteId: "A" }],
    });
  });

  it("rejects a parent that is not part of the feature", () => {
    const result = validateFeaturePlan([t("A"), t("B", "A", "Z")]);
    assert.deepStrictEqual(result, {
      ok: false,
      problems: [{ kind: "missing_parent", ticketId: "B", parentId: "Z" }],
    });
  });

  it("rejects a cycle and names the tickets on it in dependency order", () => {
    const result = validateFeaturePlan([t("A", "C"), t("B", "A"), t("C", "B"), t("D")]);
    assert.deepStrictEqual(result, {
      ok: false,
      problems: [{ kind: "cycle", ticketIds: ["A", "B", "C"] }],
    });
  });

  it("rejects a ticket that depends on itself", () => {
    const result = validateFeaturePlan([t("A", "A"), t("B")]);
    assert.deepStrictEqual(result, {
      ok: false,
      problems: [{ kind: "self_dependency", ticketId: "A" }],
    });
  });

  it("rejects a cycle that only the unselected part of the feature contains", () => {
    const result = validateFeaturePlan([t("A", "B"), t("B", "A"), t("C")], ["C"]);
    assert.deepStrictEqual(result, {
      ok: false,
      problems: [{ kind: "cycle", ticketIds: ["A", "B"] }],
    });
  });

  it("rejects duplicate tickets, unknown or repeated selections, and an empty schedule", () => {
    assert.deepStrictEqual(validateFeaturePlan([t("A"), t("A")]), {
      ok: false,
      problems: [{ kind: "duplicate_ticket", ticketId: "A" }],
    });
    assert.deepStrictEqual(validateFeaturePlan(ABC, ["C", "X"]), {
      ok: false,
      problems: [{ kind: "unknown_ticket", ticketId: "X" }],
    });
    assert.deepStrictEqual(validateFeaturePlan(ABC, ["C", "C"]), {
      ok: false,
      problems: [{ kind: "duplicate_selection", ticketId: "C" }],
    });
    assert.deepStrictEqual(validateFeaturePlan(ABC, []), {
      ok: false,
      problems: [{ kind: "empty" }],
    });
    assert.deepStrictEqual(validateFeaturePlan([]), {
      ok: false,
      problems: [{ kind: "empty" }],
    });
  });

  it("reports every problem, in ticket order, instead of stopping at the first", () => {
    const result = validateFeaturePlan([t("A", "Q"), t("B", "B"), t("C", "A")], ["C"]);
    assert.deepStrictEqual(result, {
      ok: false,
      problems: [
        { kind: "missing_parent", ticketId: "A", parentId: "Q" },
        { kind: "self_dependency", ticketId: "B" },
        { kind: "missing_prerequisite", ticketId: "C", prerequisiteId: "A" },
      ],
    });
  });

  it("keeps a diamond's shared parent in the first layer and orders ties by input", () => {
    const result = validateFeaturePlan([t("D", "B", "C"), t("C", "A"), t("B", "A"), t("A")]);
    assert.deepStrictEqual(result, {
      ok: true,
      order: ["A", "C", "B", "D"],
      layers: [["A"], ["C", "B"], ["D"]],
    });
  });

  it("does not care about the order dependsOn lists its parents or repeated parents", () => {
    const left = validateFeaturePlan([t("A"), t("B"), t("C", "A", "B", "A")]);
    const right = validateFeaturePlan([t("A"), t("B"), t("C", "B", "A")]);
    assert.deepStrictEqual(left, right);
  });
});

describe("dependentsOf", () => {
  it("returns everything downstream of a changed ticket, and nothing independent", () => {
    const tickets = [t("A"), t("B", "A"), t("C"), t("D", "B"), t("E", "C", "D")];
    assert.deepStrictEqual(dependentsOf(tickets, "A"), ["B", "D", "E"]);
    assert.deepStrictEqual(dependentsOf(tickets, "C"), ["E"]);
    assert.deepStrictEqual(dependentsOf(tickets, "E"), []);
    assert.deepStrictEqual(dependentsOf(ABC, "A"), ["B"]);
    assert.deepStrictEqual(dependentsOf(ABC, "C"), []);
  });
});

describe("describePlanProblem", () => {
  const titles: Record<string, string> = { A: "Filter chips", B: "URL sync", C: "Read link" };
  const titleOf = (id: string) => titles[id] ?? id;
  const first = (tickets: FeatureTicket[], selected?: string[]) => {
    const result = validateFeaturePlan(tickets, selected);
    assert.isFalse(result.ok);
    return result.ok ? "" : describePlanProblem(result.problems[0]!, titleOf);
  };

  it("names every problem by ticket title, with the way out", () => {
    assert.strictEqual(
      first(ABC, ["B"]),
      '"URL sync" depends on "Filter chips". Select "Filter chips" too.',
    );
    assert.strictEqual(
      first([t("B", "ghost")]),
      '"URL sync" depends on "ghost", which is not in this plan. Ask for a corrected draft.',
    );
    assert.strictEqual(
      first([t("A", "A")]),
      '"Filter chips" depends on itself. Ask for a corrected draft.',
    );
    assert.strictEqual(
      first([t("A", "C"), t("C", "A")]),
      'These tickets have circular dependencies: "Filter chips", "Read link". Ask for a corrected draft.',
    );
    assert.strictEqual(first(ABC, ["Z"]), '"Z" is not in this plan.');
    assert.strictEqual(first(ABC, ["A", "A"]), "Select each ticket only once.");
    assert.strictEqual(first([t("A"), t("A")]), "Each ticket needs a unique ID.");
    assert.strictEqual(first([]), "There are no tickets to schedule.");
  });
});
