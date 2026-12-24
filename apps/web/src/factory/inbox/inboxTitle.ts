import * as Atom from "effect/reactivity/Atom";

export const factoryInboxTitleAtom = Atom.make<string | null>(null);
