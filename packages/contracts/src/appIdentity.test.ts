import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { adoptAppEnvironment, APP_ENV_ADOPTED } from "./appIdentity.ts";

describe("adoptAppEnvironment", () => {
  it("ignores T3 Code's variables and reads Anduril's under the internal names", () => {
    const env: Record<string, string | undefined> = {
      T3CODE_HOME: "/Users/dev/.t3",
      t3code_port: "3773",
      ANDURIL_HOME: "/Users/dev/.anduril-work",
      PATH: "/usr/bin",
    };
    adoptAppEnvironment(env);
    expect(env).toEqual({
      ANDURIL_HOME: "/Users/dev/.anduril-work",
      T3CODE_HOME: "/Users/dev/.anduril-work",
      PATH: "/usr/bin",
      [APP_ENV_ADOPTED]: "1",
    });
  });

  it("leaves a child of an adopted Anduril process with what its parent set", () => {
    const env: Record<string, string | undefined> = {
      [APP_ENV_ADOPTED]: "1",
      T3CODE_PORT: "50123",
      ANDURIL_HOME: "/Users/dev/.anduril",
    };
    adoptAppEnvironment(env);
    expect(env).toEqual({
      [APP_ENV_ADOPTED]: "1",
      T3CODE_PORT: "50123",
      ANDURIL_HOME: "/Users/dev/.anduril",
    });
  });
});

describe("APP_RELEASE_REPOSITORY", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  const load = async (built: string | undefined, variable: string) => {
    vi.resetModules();
    if (built !== undefined) vi.stubGlobal("__T3CODE_BUILD_REPOSITORY__", built);
    vi.stubEnv("T3CODE_DESKTOP_UPDATE_REPOSITORY", variable);
    return import("./appIdentity.ts");
  };

  it("keeps what the build compiled in, whatever the variable says", async () => {
    expect((await load("built/app", "other/app")).APP_RELEASE_REPOSITORY).toBe("built/app");
    expect((await load("", "other/app")).APP_RELEASE_REPOSITORY).toBeNull();
  });

  it("reads the variable when run from source", async () => {
    const { appUserDocUrl } = await load(undefined, "source/app");
    expect(appUserDocUrl("a.md")).toBe("https://github.com/source/app/blob/main/docs/user/a.md");
  });

  it("offers no address for a missing or malformed repository", async () => {
    for (const value of ["", "app", "owner/..", "owner/app/more", "https://github.com/owner/app"]) {
      const identity = await load(undefined, value);
      expect(
        [identity.APP_REPOSITORY_URL, identity.APP_INSTALL_SH_URL, identity.appUserDocUrl("a.md")],
        value,
      ).toEqual([null, null, null]);
    }
  });
});
