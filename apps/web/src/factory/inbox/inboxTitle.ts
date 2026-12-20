import { Atom } from "effect/reactivity";

export const factoryInboxTitleAtom = Atom.make<string | null>(null);
