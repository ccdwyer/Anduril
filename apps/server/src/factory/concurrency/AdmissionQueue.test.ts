import { assert, describe, it } from "@effect/vitest";
import { FactoryWaitClass } from "@t3tools/contracts/factory";
import { FACTORY_WAIT_THRESHOLDS } from "@t3tools/shared/factoryActivity";
import * as Schema from "effect/Schema";

import {
  decideAdmissions,
  type AdmissionCandidate,
  type AdmissionDecision,
} from "./AdmissionQueue.ts";

const decodeWaitClass = Schema.decodeSync(FactoryWaitClass);

const request = (
  requestId: string,
  paths: AdmissionCandidate["paths"],
  overrides: Partial<AdmissionCandidate> = {},
): AdmissionCandidate => ({
  requestId,
  title: `Request ${requestId}`,
  projectId: "project-a",
  requesterId: "pm-1",
  paths,
  ...overrides,
});

const byId = (decisions: ReadonlyArray<AdmissionDecision>) =>
  Object.fromEntries(decisions.map((decision) => [decision.requestId, decision]));

const admitted = (decisions: ReadonlyArray<AdmissionDecision>) =>
  decisions.filter((decision) => decision._tag === "Admit").map((decision) => decision.requestId);

describe("decideAdmissions: overlapping writers", () => {
  it("holds an overlapping request with a plain reason and starts a disjoint one", () => {
    const decisions = byId(
      decideAdmissions({
        capacity: 4,
        running: [request("r1", ["src/components"])],
        waiting: [request("r2", ["src/components/Button.tsx"]), request("r3", ["docs/guide.md"])],
      }),
    );
    assert.strictEqual(decisions.r3?._tag, "Admit");
    const held = decisions.r2;
    assert.strictEqual(held?._tag, "Wait");
    if (held?._tag !== "Wait") return;
    assert.deepStrictEqual(held.waitingFor, {
      kind: "overlap",
      requestId: "r1",
      title: "Request r1",
      blockerState: "running",
      left: "src/components/Button.tsx",
      right: "src/components",
    });
    assert.strictEqual(
      held.reason,
      "Waiting for Request r1, which is running and also changes src/components.",
    );
  });

  it("says a finished request that has not landed yet is landing, not running", () => {
    const decisions = byId(
      decideAdmissions({
        capacity: 4,
        running: [
          request("r1", ["src/a.ts"], { landing: true }),
          request("r2", [], { landing: true }),
        ],
        waiting: [request("r3", ["src/a.ts"]), request("r4", ["docs/x.md"])],
      }),
    );
    const held = decisions.r3;
    assert.strictEqual(held?._tag, "Wait");
    if (held?._tag !== "Wait") return;
    assert.strictEqual(
      held.waitingFor.kind === "overlap" && held.waitingFor.blockerState,
      "landing",
    );
    assert.strictEqual(
      held.reason,
      "Waiting for Request r1, which also changes src/a.ts and has not landed yet.",
    );
    assert.strictEqual(held.unblocker, "Request r1 (also changes src/a.ts)");
    const unknown = decisions.r4;
    assert.strictEqual(
      unknown?._tag === "Wait" && unknown.reason,
      "Waiting for Request r2, which has not landed yet. That request has not said which files it changes.",
    );
  });

  it("never treats requests in different projects as overlapping", () => {
    const decisions = decideAdmissions({
      capacity: 4,
      running: [request("r1", ["src/a.ts"], { projectId: "project-a" })],
      waiting: [request("r2", ["src/a.ts"], { projectId: "project-b" })],
    });
    assert.deepStrictEqual(admitted(decisions), ["r2"]);
  });

  it("holds a request with no known paths behind all work in its project, and work behind it", () => {
    const decisions = byId(
      decideAdmissions({
        capacity: 4,
        running: [request("r1", ["src/a.ts"])],
        waiting: [request("r2", []), request("r3", ["docs/b.md"])],
      }),
    );
    assert.strictEqual(decisions.r2?._tag, "Wait");
    assert.strictEqual(
      decisions.r2?._tag === "Wait" && decisions.r2.reason,
      "Waiting for Request r1, which is running. This request has not said which files it changes.",
    );
    assert.strictEqual(decisions.r3?._tag, "Wait");
    assert.strictEqual(
      decisions.r3?._tag === "Wait" && decisions.r3.reason,
      "Waiting for Request r2, queued earlier. That request has not said which files it changes.",
    );
  });

  it("serves a queue of three overlapping writers in order, without starving the oldest", () => {
    const first = request("first", ["src/a.ts"]);
    const second = request("second", ["src/a.ts", "src/b.ts"]);
    const third = request("third", ["src/b.ts"]);
    const disjoint = request("disjoint", ["docs/readme.md"]);

    // Round 1: `first` runs; `second` waits on it; `third` must queue behind `second`, not jump it.
    let decisions = byId(
      decideAdmissions({ capacity: 4, running: [first], waiting: [second, third, disjoint] }),
    );
    assert.strictEqual(decisions.second?._tag, "Wait");
    assert.strictEqual(decisions.third?._tag, "Wait");
    assert.strictEqual(
      decisions.third?._tag === "Wait" && decisions.third.waitingFor.kind === "overlap"
        ? decisions.third.waitingFor.requestId
        : undefined,
      "second",
    );
    assert.strictEqual(decisions.disjoint?._tag, "Admit");

    // Round 2: `first` finished. `second` starts; `third` still waits, now on running `second`.
    const late = request("late", ["src/b.ts"]);
    decisions = byId(
      decideAdmissions({ capacity: 4, running: [disjoint], waiting: [second, third, late] }),
    );
    assert.strictEqual(decisions.second?._tag, "Admit");
    assert.strictEqual(decisions.third?._tag, "Wait");
    assert.strictEqual(decisions.late?._tag, "Wait");
    assert.strictEqual(
      decisions.late?._tag === "Wait" && decisions.late.waitingFor.kind === "overlap"
        ? decisions.late.waitingFor.requestId
        : undefined,
      "second",
      "names the oldest overlapping request it is behind",
    );

    // Round 3: `second` finished. `third` starts before the later arrival on the same file.
    decisions = byId(decideAdmissions({ capacity: 4, running: [], waiting: [third, late] }));
    assert.strictEqual(decisions.third?._tag, "Admit");
    assert.strictEqual(decisions.late?._tag, "Wait");
  });

  it("returns one decision per waiting request, in queue order", () => {
    const decisions = decideAdmissions({
      capacity: 1,
      running: [],
      waiting: [request("a", ["x"]), request("b", ["x"]), request("c", ["y"])],
    });
    assert.deepStrictEqual(
      decisions.map((decision) => decision.requestId),
      ["a", "b", "c"],
    );
  });
});

describe("decideAdmissions: fair slots", () => {
  it("does not let one project take every slot while another project waits", () => {
    const flood = Array.from({ length: 6 }, (_, i) =>
      request(`a${i}`, [`src/a${i}.ts`], { projectId: "project-a" }),
    );
    const decisions = decideAdmissions({
      capacity: 4,
      running: [],
      waiting: [...flood, request("b0", ["src/b.ts"], { projectId: "project-b" })],
    });
    assert.deepStrictEqual(admitted(decisions).toSorted(), ["a0", "a1", "a2", "b0"]);
    const held = byId(decisions).a3;
    assert.strictEqual(held?._tag === "Wait" && held.waitingFor.kind, "slot");
    assert.strictEqual(
      held?._tag === "Wait" && held.reason,
      "Waiting for a free slot. All 4 are in use, 3 of them by this project.",
    );
  });

  it("gives the next free slot to the project with the least running, even over older work", () => {
    const running = Array.from({ length: 3 }, (_, i) =>
      request(`a${i}`, [`src/a${i}.ts`], { projectId: "project-a" }),
    );
    const decisions = decideAdmissions({
      capacity: 4,
      running,
      waiting: [
        request("a-old", ["src/old.ts"], { projectId: "project-a" }),
        request("b-new", ["src/new.ts"], { projectId: "project-b" }),
      ],
    });
    assert.deepStrictEqual(admitted(decisions), ["b-new"]);
  });

  it("shares a project's slots between its requesters", () => {
    const decisions = decideAdmissions({
      capacity: 2,
      running: [],
      waiting: [
        request("p1-a", ["src/1.ts"], { requesterId: "pm-1" }),
        request("p1-b", ["src/2.ts"], { requesterId: "pm-1" }),
        request("p2-a", ["src/3.ts"], { requesterId: "pm-2" }),
      ],
    });
    assert.deepStrictEqual(admitted(decisions), ["p1-a", "p2-a"]);
  });

  it("uses every slot when only one project has work", () => {
    const decisions = decideAdmissions({
      capacity: 3,
      running: [],
      waiting: Array.from({ length: 4 }, (_, i) => request(`a${i}`, [`src/${i}.ts`])),
    });
    assert.deepStrictEqual(admitted(decisions), ["a0", "a1", "a2"]);
  });

  it("admits nothing when capacity is already used or not positive", () => {
    for (const capacity of [0, -1, 1]) {
      const decisions = decideAdmissions({
        capacity,
        running: capacity === 1 ? [request("r", ["src/r.ts"], { projectId: "other" })] : [],
        waiting: [request("w", ["src/w.ts"])],
      });
      assert.deepStrictEqual(admitted(decisions), [], `capacity ${capacity}`);
    }
  });

  it("holds a request behind an overlap even when a slot is free and its project is least loaded", () => {
    const decisions = decideAdmissions({
      capacity: 8,
      running: [request("r1", ["src/a.ts"], { projectId: "project-b" })],
      waiting: [request("w1", ["src/a.ts"], { projectId: "project-b" })],
    });
    assert.deepStrictEqual(admitted(decisions), []);
  });
});

describe("path_overlap wait class", () => {
  it("is a wait class with no deadline, because it ends when the other request does", () => {
    assert.strictEqual(decodeWaitClass("path_overlap"), "path_overlap");
    assert.deepStrictEqual(FACTORY_WAIT_THRESHOLDS.path_overlap, {
      warnMs: FACTORY_WAIT_THRESHOLDS.unclassified.warnMs,
      deadlineMs: null,
    });
  });
});
