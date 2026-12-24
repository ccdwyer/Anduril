import { assert, describe, it } from "@effect/vitest";
import type { FactoryNeedsYou, FactorySlaState } from "@t3tools/contracts/factoryInbox";

import { alertDigest } from "./Digest.ts";

const row = (
  requestId: string,
  projectId: string,
  owner: string | null,
  state: FactorySlaState,
  sinceMs: number | null,
) => ({
  requestId,
  projectId,
  needsYou: {
    kind: "hold",
    sinceMs,
    also: [],
    owner,
    sla: { state, ageMs: null, dueAtMs: null, changesAtMs: null },
  } satisfies FactoryNeedsYou,
});

describe("alertDigest", () => {
  it("is empty when nobody is waiting", () => {
    assert.deepStrictEqual(alertDigest([]), {
      total: 0,
      held: 0,
      byState: { overdue: 0, due_soon: 0, on_track: 0, unknown: 0 },
      oldest: null,
      overdue: [],
      owners: [],
    });
  });

  it("counts by SLA state, names the oldest wait and lists overdue requests oldest first", () => {
    const digest = alertDigest([
      row("r-new", "alpha", "olga", "on_track", 300),
      row("r-late", "beta", "ben", "overdue", 200),
      row("r-later", "alpha", "olga", "overdue", 100),
      row("r-unknown", "beta", null, "unknown", null),
      row("r-soon", "beta", "ben", "due_soon", 250),
    ]);
    assert.strictEqual(digest.total, 5);
    assert.deepStrictEqual(digest.byState, { overdue: 2, due_soon: 1, on_track: 1, unknown: 1 });
    assert.strictEqual(digest.oldest?.requestId, "r-later");
    assert.deepStrictEqual(
      digest.overdue.map((entry) => entry.requestId),
      ["r-later", "r-late"],
    );
  });

  it("groups by owner, most overdue first, and keeps waits nobody owns as their own group", () => {
    const digest = alertDigest([
      row("a", "alpha", "olga", "on_track", 50),
      row("b", "beta", "ben", "overdue", 200),
      row("c", "beta", "ben", "overdue", 300),
      row("d", "alpha", "olga", "overdue", 400),
      row("e", "gamma", null, "unknown", null),
    ]);
    assert.deepStrictEqual(digest.owners, [
      {
        owner: "ben",
        total: 2,
        overdue: 2,
        oldestSinceMs: 200,
        projects: ["beta"],
        held: 0,
        heldUntilMs: null,
      },
      {
        owner: "olga",
        total: 2,
        overdue: 1,
        oldestSinceMs: 50,
        projects: ["alpha"],
        held: 0,
        heldUntilMs: null,
      },
      {
        owner: null,
        total: 1,
        overdue: 0,
        oldestSinceMs: null,
        projects: ["gamma"],
        held: 0,
        heldUntilMs: null,
      },
    ]);
  });

  it("keeps quiet-hours waits in every count and shows them as held until the window ends", () => {
    const asleep = (entry: ReturnType<typeof row>) => ({
      ...entry,
      needsYou: { ...entry.needsYou, heldUntilMs: 9_000 },
    });
    const digest = alertDigest([
      asleep(row("b", "beta", "ben", "overdue", 200)),
      asleep(row("c", "beta", "ben", "on_track", 300)),
      row("d", "alpha", "olga", "due_soon", 400),
    ]);
    assert.strictEqual(digest.total, 3);
    assert.strictEqual(digest.held, 2);
    assert.deepStrictEqual(digest.byState, { overdue: 1, due_soon: 1, on_track: 1, unknown: 0 });
    assert.deepStrictEqual(
      digest.overdue.map((entry) => entry.requestId),
      ["b"],
    );
    assert.deepStrictEqual(
      digest.owners.map(({ owner, held, heldUntilMs }) => ({ owner, held, heldUntilMs })),
      [
        { owner: "ben", held: 2, heldUntilMs: 9_000 },
        { owner: "olga", held: 0, heldUntilMs: null },
      ],
    );
  });

  it("does not let an unknown start count as the oldest wait", () => {
    const digest = alertDigest([
      row("u", "alpha", null, "unknown", null),
      row("k", "alpha", "olga", "on_track", 9),
    ]);
    assert.strictEqual(digest.oldest?.requestId, "k");
  });
});
