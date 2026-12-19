export interface FeatureTicket {
  readonly id: string;
  readonly dependsOn: ReadonlyArray<string>;
}

export function missingTicketCheck(
  tickets: readonly { readonly id: string; readonly title: string }[],
  scopes: readonly string[],
) {
  const covered = new Set(scopes);
  const missing = tickets.find(
    (t) => t.id === "build" || t.id === "whole-feature" || !covered.has(t.id),
  );
  return missing
    ? `“${missing.title || missing.id}” needs its own check. Add something a person can see or run, or join it with the ticket that makes its result visible.`
    : undefined;
}

export type FeaturePlanProblem =
  | { readonly kind: "empty" }
  | { readonly kind: "duplicate_ticket"; readonly ticketId: string }
  | { readonly kind: "missing_parent"; readonly ticketId: string; readonly parentId: string }
  | { readonly kind: "self_dependency"; readonly ticketId: string }
  | { readonly kind: "cycle"; readonly ticketIds: ReadonlyArray<string> }
  | { readonly kind: "unknown_ticket"; readonly ticketId: string }
  | { readonly kind: "duplicate_selection"; readonly ticketId: string }
  | {
      readonly kind: "missing_prerequisite";
      readonly ticketId: string;
      readonly prerequisiteId: string;
    };

export type FeaturePlanResult =
  | {
      readonly ok: true;
      readonly order: ReadonlyArray<string>;
      readonly layers: ReadonlyArray<ReadonlyArray<string>>;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<FeaturePlanProblem> };

/**
 * Validates a whole feature, then the tickets selected to run now (all of them when omitted).
 * A selection must carry every prerequisite of every ticket in it: B alone, without A, is refused.
 */
export function validateFeaturePlan(
  tickets: ReadonlyArray<FeatureTicket>,
  selectedIds?: ReadonlyArray<string>,
): FeaturePlanResult {
  const problems: FeaturePlanProblem[] = [];
  const byId = new Map<string, FeatureTicket>();
  for (const ticket of tickets) {
    if (byId.has(ticket.id)) problems.push({ kind: "duplicate_ticket", ticketId: ticket.id });
    else byId.set(ticket.id, ticket);
  }
  const order = [...byId.keys()];
  const parents = new Map(order.map((id) => [id, uniqueParents(byId.get(id)!)]));

  for (const id of order) {
    for (const parentId of parents.get(id)!) {
      if (parentId === id) problems.push({ kind: "self_dependency", ticketId: id });
      else if (!byId.has(parentId))
        problems.push({ kind: "missing_parent", ticketId: id, parentId });
    }
  }
  for (const ticketIds of findCycles(order, parents)) problems.push({ kind: "cycle", ticketIds });

  const selection = selectedIds ?? order;
  const selected = new Set<string>();
  for (const id of selection) {
    if (!byId.has(id)) problems.push({ kind: "unknown_ticket", ticketId: id });
    else if (selected.has(id)) problems.push({ kind: "duplicate_selection", ticketId: id });
    else selected.add(id);
  }
  if (selection.length === 0) problems.push({ kind: "empty" });
  for (const id of order) {
    if (!selected.has(id)) continue;
    for (const prerequisiteId of parents.get(id)!) {
      if (prerequisiteId !== id && byId.has(prerequisiteId) && !selected.has(prerequisiteId)) {
        problems.push({ kind: "missing_prerequisite", ticketId: id, prerequisiteId });
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const layers: string[][] = [];
  const placed = new Set<string>();
  let remaining = order.filter((id) => selected.has(id));
  while (remaining.length > 0) {
    const layer = remaining.filter((id) => parents.get(id)!.every((p) => placed.has(p)));
    if (layer.length === 0)
      throw new Error("Feature plan validation let an unorderable graph through.");
    for (const id of layer) placed.add(id);
    layers.push(layer);
    remaining = remaining.filter((id) => !placed.has(id));
  }
  return { ok: true, order: layers.flat(), layers };
}

/** Every ticket that depends on `ticketId`, directly or through others, in input order. */
export function dependentsOf(
  tickets: ReadonlyArray<FeatureTicket>,
  ticketId: string,
): ReadonlyArray<string> {
  const reached = new Set<string>([ticketId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const ticket of tickets) {
      if (!reached.has(ticket.id) && ticket.dependsOn.some((p) => reached.has(p))) {
        reached.add(ticket.id);
        grew = true;
      }
    }
  }
  return tickets.map((ticket) => ticket.id).filter((id) => id !== ticketId && reached.has(id));
}

function uniqueParents(ticket: FeatureTicket): ReadonlyArray<string> {
  return [...new Set(ticket.dependsOn)];
}

/**
 * One cycle per strongly connected group of two or more tickets, each listed so that every ticket
 * depends on the one before it, starting from the group's first ticket in input order.
 * Self-dependencies and unknown parents are reported separately and ignored here.
 */
function findCycles(
  order: ReadonlyArray<string>,
  parents: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<string>> {
  const edges = (id: string) => parents.get(id)!.filter((p) => p !== id && parents.has(p));
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>([from]);
    const stack = [from];
    while (stack.length > 0) {
      for (const next of edges(stack.pop()!)) {
        if (next === to) return true;
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  };

  const grouped = new Set<string>();
  const cycles: string[][] = [];
  for (const start of order) {
    if (grouped.has(start) || !reaches(start, start)) continue;
    const group = order.filter((id) => id === start || (reaches(start, id) && reaches(id, start)));
    for (const id of group) grouped.add(id);
    cycles.push(shortestLoop(start, new Set(group), order, edges));
  }
  return cycles;
}

function shortestLoop(
  start: string,
  group: ReadonlySet<string>,
  order: ReadonlyArray<string>,
  edges: (id: string) => ReadonlyArray<string>,
): string[] {
  // Walk from parent to dependent so the loop reads in dependency order.
  const dependents = (id: string) =>
    order.filter((other) => group.has(other) && edges(other).includes(id));
  const previous = new Map<string, string>();
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of dependents(current)) {
      if (next === start) {
        const loop = [current];
        while (loop[0] !== start) loop.unshift(previous.get(loop[0]!)!);
        return loop;
      }
      if (!previous.has(next)) {
        previous.set(next, current);
        queue.push(next);
      }
    }
  }
  return [start];
}

/** One plain sentence for a plan problem, naming tickets by title, for the person who can fix it. */
export function describePlanProblem(
  problem: FeaturePlanProblem,
  titleOf: (ticketId: string) => string,
): string {
  const quoted = (ticketId: string) => `"${titleOf(ticketId)}"`;
  switch (problem.kind) {
    case "missing_prerequisite":
      return `${quoted(problem.ticketId)} depends on ${quoted(problem.prerequisiteId)}. Select ${quoted(problem.prerequisiteId)} too.`;
    case "missing_parent":
      return `${quoted(problem.ticketId)} depends on "${problem.parentId}", which is not in this plan. Ask for a corrected draft.`;
    case "self_dependency":
      return `${quoted(problem.ticketId)} depends on itself. Ask for a corrected draft.`;
    case "cycle":
      return `These tickets have circular dependencies: ${problem.ticketIds.map(quoted).join(", ")}. Ask for a corrected draft.`;
    case "unknown_ticket":
      return `"${problem.ticketId}" is not in this plan.`;
    case "duplicate_selection":
      return "Select each ticket only once.";
    case "duplicate_ticket":
      return "Each ticket needs a unique ID.";
    case "empty":
      return "There are no tickets to schedule.";
  }
}
