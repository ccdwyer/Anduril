import { describe, expect, it, vi } from "vite-plus/test";

import { parseAppLink } from "./appLinks.ts";
import { factoryLinkTarget } from "./factoryLinks.ts";

// A build configured with a hosted app; src/cloud/config.ts reads this at import.
vi.hoisted(() => {
  Object.assign(globalThis, { __T3CODE_BUILD_HOSTED_APP_URL__: "https://app.example.test" });
});

describe("factory links", () => {
  it("opens the web's request address on the phone, keeping its environment", () => {
    expect(
      parseAppLink(
        "https://app.example.test/workflows?env=env-1&factoryProject=proj-1&section=run&request=req-9",
      ),
    ).toEqual({ kind: "factory", environmentId: "env-1", projectId: "proj-1", requestId: "req-9" });
    expect(parseAppLink("t3nitro://workflows?env=env-1&factoryProject=proj-1")).toEqual({
      kind: "factory",
      environmentId: "env-1",
      projectId: "proj-1",
    });
  });

  it("never turns a malformed address into another project's work", () => {
    expect(
      parseAppLink("https://app.example.test/workflows?env=env-1&factoryProject=%20p"),
    ).toEqual({
      kind: "workflows",
    });
    expect(
      parseAppLink(
        "https://app.example.test/workflows?factoryProject=proj-1&section=run&request=r",
      ),
    ).toEqual({ kind: "workflows" });
    expect(
      parseAppLink(
        "https://app.example.test/workflows?env=env-1&factoryProject=proj-1&section=run",
      ),
    ).toEqual({ kind: "factory", environmentId: "env-1", projectId: "proj-1" });
  });

  it("keeps the forge workflow links as they were", () => {
    expect(parseAppLink("https://app.example.test/workflows")).toEqual({ kind: "workflows" });
    expect(parseAppLink("t3nitro://workflows/env/run")).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
  });

  it("refuses a link for a computer this device does not have", () => {
    const link = { kind: "factory", environmentId: "env-2", projectId: "p" } as const;
    expect(factoryLinkTarget(link, new Set(["env-1"]))).toEqual({ kind: "unknown-environment" });
    expect(factoryLinkTarget(link, new Set(["env-1", "env-2"]))).toEqual({ kind: "open" });
  });
});
