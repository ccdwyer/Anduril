import { describe, expect, it } from "vite-plus/test";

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
