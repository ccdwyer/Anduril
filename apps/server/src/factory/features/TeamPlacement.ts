import type { FactoryTeamCommand } from "@t3tools/contracts/factoryTeamRequests";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import type { ComputerCheckout } from "./TeamComputers.ts";
import type { TeamBinding } from "./TeamStore.ts";

const checkoutId = (
  copy: Pick<TeamBinding, "environmentId" | "projectId" | "repository" | "root">,
): string =>
  sha256Hex(JSON.stringify([copy.environmentId, copy.projectId, copy.repository, copy.root]));

export function teamInventory(current: readonly ComputerCheckout[], saved: readonly TeamBinding[]) {
  const inventory = new Map<
    string,
    { binding: TeamBinding; live?: ComputerCheckout; selected: boolean }
  >();
  for (const binding of saved) inventory.set(checkoutId(binding), { binding, selected: true });
  for (const live of current) {
    const id = checkoutId(live);
    const { environmentId, projectId, computer, root, repository, title } = live;
    // Identical display names never establish that two folders contain the same code.
    const key = repository ? sha256Hex(JSON.stringify(["repository", repository])) : id;
    const existing = inventory.get(id);
    const description =
      existing?.binding.description ??
      saved.find((binding) => binding.key === key)?.description ??
      "";
    inventory.set(id, {
      binding: { environmentId, projectId, computer, root, repository, title, key, description },
      live,
      selected: !!existing,
    });
  }
  return inventory;
}

type Tasks = Extract<FactoryTeamCommand, { action: "start" }>["tasks"];

// Give each project a different computer when possible. Reassign a flexible project
// if its first choice is the only remaining home of another one.
export function placeTeamTasks(
  tasks: Tasks,
  inventory: ReturnType<typeof teamInventory>,
  busy: ReadonlyMap<string, number>,
) {
  if (new Set(tasks.map((task) => task.key)).size !== tasks.length) return null;
  const choices = new Map<string, ComputerCheckout[]>();
  for (const { binding, live, selected } of inventory.values()) {
    if (!selected || !live?.ready) continue;
    const copies = choices.get(binding.key) ?? [];
    if (!copies.some((copy) => copy.environmentId === live.environmentId)) copies.push(live);
    choices.set(binding.key, copies);
  }
  if (tasks.some(({ key }) => !choices.has(key))) return null;
  for (const copies of choices.values())
    copies.sort((a, b) => (busy.get(a.environmentId) ?? 0) - (busy.get(b.environmentId) ?? 0));
  const assigned = new Map<string, ComputerCheckout>();
  const load = new Map(busy);
  const order = tasks.toSorted((a, b) => choices.get(a.key)!.length - choices.get(b.key)!.length);
  while (assigned.size < tasks.length) {
    const slots = new Map<string, string>();
    const left = order.filter(({ key }) => !assigned.has(key));
    const minimum = Math.min(
      ...left.flatMap(({ key }) => choices.get(key)!.map((c) => load.get(c.environmentId) ?? 0)),
    );
    const fit = (key: string, seen: Set<string>): boolean => {
      for (const copy of choices.get(key)!) {
        const machine = copy.environmentId;
        if ((load.get(machine) ?? 0) > minimum || seen.has(machine)) continue;
        seen.add(machine);
        const occupant = slots.get(machine);
        if (!occupant || fit(occupant, seen)) {
          assigned.set(key, copy);
          slots.set(machine, key);
          return true;
        }
      }
      return false;
    };
    for (const { key } of left) fit(key, new Set());
    for (const machine of slots.keys()) load.set(machine, minimum + 1);
  }
  return tasks.map((task) => ({ ...task, checkout: assigned.get(task.key)! }));
}
