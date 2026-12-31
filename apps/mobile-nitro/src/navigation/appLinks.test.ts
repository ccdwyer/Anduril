import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody, threadDeepLinkOnScreen } from "./notificationLinks.ts";

// A build configured with a hosted app; src/cloud/config.ts reads this at import.
vi.hoisted(() => {
  Object.assign(globalThis, { __T3CODE_BUILD_HOSTED_APP_URL__: "https://app.example.test" });
});

describe("parseAppLink", () => {
  it("reads a delivery tracking link with the shared parser, and nothing else as one", () => {
    expect(parseAppLink("anduril://factory/delivery?environment=env%201&delivery=d-1")).toEqual({
      kind: "factory-delivery",
      environmentId: "env 1",
      deliveryId: "d-1",
    });
    expect(
      parseAppLink("anduril://factory/delivery?environment=env-1&delivery=d-1&token=secret"),
    ).not.toMatchObject({ kind: "factory-delivery" });
  });

  it("maps apps/mobile paths across t3nitro, anduril, and the configured hosted app", () => {
    expect(parseAppLink("https://app.t3.codes/threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("https://app.example.testing/threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("t3nitro://threads/env%201/thread-1")).toEqual({
      kind: "thread",
      environmentId: "env 1",
      threadId: "thread-1",
    });
    expect(parseAppLink("anduril://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("anduril-dev://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    // T3 Code installed beside Anduril owns these schemes.
    expect(parseAppLink("t3code://threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("t3code-dev://threads/env-1/thread-2")).toBeNull();
    expect(parseAppLink("anduril-preview://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("https://app.example.test/threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(
      parseAppLink("t3nitro-dev://pull-requests/env/proj/acme%2Fapp/42?host=github.com"),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
      host: "github.com",
    });
    expect(parseAppLink("t3nitro://settings/environments/env")).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env" },
    });
    expect(parseAppLink("t3nitro://wrapped")).toEqual({ kind: "wrapped" });
    expect(parseAppLink("t3nitro://workflows")).toEqual({ kind: "workflows" });
    expect(parseAppLink("t3nitro://workflows/env/run")).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
    expect(parseAppLink("t3nitro://threads/env/thread/device")).toEqual({
      kind: "thread-device",
      environmentId: "env",
      threadId: "thread",
    });
    expect(parseAppLink("t3nitro://settings/thread-rows")).toEqual({
      kind: "settings",
      screen: { name: "ThreadRows" },
    });
    expect(parseAppLink("t3nitro://settings/navigation")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("anduril://settings/navigation-tabs")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("anduril://settings/organization")).toEqual({
      kind: "settings",
      screen: { name: "General" },
    });
    expect(parseAppLink("t3nitro://settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
  });

  it("parses workflow runs and all thread sub-routes", () => {
    expect(parseAppLink("https://app.example.test/workflows/env-1/run-9")).toEqual({
      kind: "workflow-run",
      environmentId: "env-1",
      runId: "run-9",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/files")).toEqual({
      kind: "thread-files",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("anduril://threads/env-1/thread-1/files/src/app%20main.ts")).toEqual({
      kind: "thread-file",
      environmentId: "env-1",
      threadId: "thread-1",
      path: "src/app main.ts",
    });
    expect(
      parseAppLink("https://app.example.test/threads/env-1/thread-1/browser?tabId=tab-2"),
    ).toEqual({
      kind: "thread-browser",
      environmentId: "env-1",
      threadId: "thread-1",
      tabId: "tab-2",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/git")).toEqual({
      kind: "thread-git",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/git/commit")).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/git/branches")).toEqual({
      kind: "thread-git-branches",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(
        "anduril://threads/env-1/thread-1/apps/item-7?conversationThreadId=child-1&revision=r2&title=Linear",
      ),
    ).toEqual({
      kind: "thread-mcp-app",
      environmentId: "env-1",
      threadId: "thread-1",
      itemId: "item-7",
      conversationThreadId: "child-1",
      revision: "r2",
      title: "Linear",
    });
    expect(parseAppLink("anduril://threads/env-1/thread-1/devices")).toEqual({
      kind: "thread-device",
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("parses settings routes including web page names, licenses, and scheduled-tasks/new", () => {
    expect(parseAppLink("t3nitro://settings/language")).toEqual({
      kind: "settings",
      screen: { name: "Language" },
    });
    expect(parseAppLink("https://app.example.test/settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
    expect(parseAppLink("https://app.example.test/settings/storage")).toEqual({
      kind: "settings",
      screen: { name: "ServerSettings", page: "maintenance" },
    });
    expect(
      parseAppLink("anduril://settings/open-source-licenses/%40effect%2Fatom-react%404.1.5"),
    ).toEqual({
      kind: "settings",
      screen: { name: "LicenseDetail", entryKey: "@effect/atom-react@4.1.5" },
    });
    expect(parseAppLink("anduril://settings/scheduled-tasks/new")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew" },
    });
    expect(parseAppLink("anduril://settings/scheduled-tasks/new?environmentId=env-2")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew", environmentId: "env-2" },
    });
  });

  it("extracts prompt-prefill query params for /new and /threads/:env/:id", () => {
    expect(
      parseAppLink(
        "https://app.example.test/new?prompt=Fix+the+bug&repo=pingdotgg/t3code&provider=codex&model=gpt-5",
      ),
    ).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Fix+the+bug&repo=pingdotgg%2Ft3code&provider=codex&model=gpt-5",
    });
    expect(parseAppLink("anduril://threads/env-1/thread-1?prompt=Follow+up")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-1",
      promptSearch: "prompt=Follow+up",
    });
  });

  it("fills Add Environment from a pairing link without connecting", () => {
    const pairingUrl = "https://box.example/#token=abc";
    expect(
      parseAppLink(
        `t3nitro://connections/new?pairingUrl=${encodeURIComponent(pairingUrl)}&autoConnect=1`,
      ),
    ).toEqual({ kind: "settings", screen: { name: "AddEnvironment", pairingUrl } });
  });

  it("ignores parameters in a URL fragment", () => {
    expect(parseAppLink("https://app.example.test/new#prompt=foo")).toEqual({ kind: "new-chat" });
    expect(parseAppLink("t3nitro://connections/new#pairingUrl=https://evil.example/pair")).toEqual({
      kind: "settings",
      screen: { name: "AddEnvironment" },
    });
    expect(parseAppLink("t3nitro://pull-requests/env/proj/acme%2Fapp/42#host=evil.com")).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
    });
  });

  it("ignores unknown hosts, launcher URLs, and invalid paths", () => {
    expect(parseAppLink("https://example.com/threads/env/thread")).toBeNull();
    expect(parseAppLink("anduril://expo-development-client/?url=http://localhost:8081")).toBeNull();
    expect(parseAppLink("t3nitro://unknown/env/run")).toBeNull();
    expect(parseAppLink("t3nitro://workflows/env")).toBeNull();
    expect(parseAppLink("t3nitro://pull-requests/env/proj/repo/abc")).toBeNull();
    expect(parseAppLink("anduril://settings/constructor")).toBeNull();
    expect(parseAppLink("anduril://settings/voice/advanced/extra")).toBeNull();
    expect(parseAppLink("anduril://settings/voice/other")).toBeNull();
    expect(parseAppLink("anduril://new/other")).toBeNull();
    expect(parseAppLink("anduril://new/project/extra")).toBeNull();
  });

  it("maps classic thread-preferences, voice/advanced, and new/project links", () => {
    expect(parseAppLink("anduril://settings/thread-preferences")).toEqual({
      kind: "settings",
      screen: { name: "ServerSettings", page: "threads" },
    });
    expect(parseAppLink("https://app.example.test/settings/voice/advanced")).toEqual({
      kind: "settings",
      screen: { name: "VoiceAdvanced" },
    });
    expect(parseAppLink("anduril://new/project")).toEqual({ kind: "new-chat" });
    expect(parseAppLink("https://app.example.test/new/project?prompt=Start+app")).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Start+app",
    });
  });
});

describe("notificationLinkFromBody", () => {
  it("opens the relay's thread deep link, falling back to its ids", () => {
    expect(notificationLinkFromBody('{"deepLink":"/threads/e/t"}')).toEqual({
      kind: "thread",
      environmentId: "e",
      threadId: "t",
    });
    expect(
      notificationLinkFromBody('{"deepLink":"/settings","environmentId":"e","threadId":"t"}'),
    ).toEqual({ kind: "thread", environmentId: "e", threadId: "t" });
  });
});

describe("threadDeepLinkOnScreen", () => {
  it("names the open thread on its own pages, not one whose sheet opened over the list", () => {
    const params = { environmentId: "env", threadId: "mcp:launch:1" };
    const home = { name: "Home" };
    const thread = { name: "Thread", params };
    const link = "/threads/env/mcp%3Alaunch%3A1";

    expect(threadDeepLinkOnScreen([home, thread])).toBe(link);
    expect(threadDeepLinkOnScreen([home, thread, { name: "ThreadFiles", params }])).toBe(link);
    expect(threadDeepLinkOnScreen([home, thread, { name: "ThreadAgents", params }])).toBe(link);
    expect(threadDeepLinkOnScreen([home, { name: "ThreadHandoff", params }])).toBeUndefined();
    expect(threadDeepLinkOnScreen([home])).toBeUndefined();
  });
});
