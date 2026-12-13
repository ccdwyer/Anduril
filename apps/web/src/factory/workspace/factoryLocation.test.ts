import { expect, it } from "vite-plus/test";
import { readFactoryLocation } from "./factoryLocation";

it("clears invalid Factory parameters when the router merges validated search over raw input", () => {
  const address = { env: "local", factoryProject: "checkout", section: "run", request: "root" };
  for (const raw of [
    { ...address, env: "a".repeat(201) },
    { ...address, factoryProject: ["checkout", "other"] },
    { ...address, factoryProject: "checkout\nother" },
  ]) {
    const merged = { ...raw, ...readFactoryLocation(raw) };
    expect(merged.factoryProject).toBeUndefined();
    expect(merged.request).toBeUndefined();
  }
  const raw = { ...address, request: ["root", "other"] };
  expect({ ...raw, ...readFactoryLocation(raw) }).toEqual({
    ...address,
    section: "board",
    request: undefined,
  });
});
