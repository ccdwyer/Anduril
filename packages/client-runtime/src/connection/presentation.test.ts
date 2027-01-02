import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopDiscoveredSshHost } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  connectionStatusText,
  connectionStatusTitle,
  credentialRefusedNotice,
  environmentMcpUrl,
  phoneConnectionStatusText,
  presentConnectionState,
  unsavedSshHosts,
} from "./presentation.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  connectionId: "connection-1",
});

const ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
  ),
  enabled: true,
};

function supervisorState(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return {
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: [],
    ...overrides,
  };
}

describe("connection presentation", () => {
  it("copies the Anduril Connect MCP address first, then the route this device is connected over", () => {
    const route = (connectionId: string, httpBaseUrl: string): ConnectionRoute => {
      const target = new BearerConnectionTarget({ ...TARGET, connectionId });
      return {
        target,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          }),
        ),
      };
    };
    const lan = route("lan", "http://192.168.4.53:3773/");
    const tailnet = route("tailnet", "http://100.115.1.44:3773/");
    const serve = route("serve", "https://machine.tailnet.ts.net/");
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: lan.target,
      profile: lan.profile,
      alternateRoutes: [tailnet, serve],
    };

    expect(environmentMcpUrl({ entry, connectedTarget: tailnet.target })).toBe(
      "http://100.115.1.44:3773/mcp",
    );
    expect(environmentMcpUrl({ entry })).toBe("http://192.168.4.53:3773/mcp");
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: lan.target,
        relayHttpBaseUrl: "https://tunnel.example.test",
      }),
    ).toBe("https://tunnel.example.test/mcp");
  });

  it("distinguishes initial connection, reconnect, and retry errors", () => {
    expect(presentConnectionState(supervisorState({ phase: "connecting", attempt: 1 }))).toEqual({
      phase: "connecting",
      error: null,
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Socket closed.",
            traceId: "trace-previous",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Socket closed.",
      traceId: "trace-previous",
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "backoff",
          attempt: 2,
          retryAt: 1,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
            traceId: "trace-1",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Disconnected.",
      traceId: "trace-1",
    });
    const awaitingApproval = presentConnectionState(
      supervisorState({
        phase: "backoff",
        attempt: 1,
        retryAt: 1,
        lastFailure: new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
          traceId: "trace-2",
        }),
      }),
    );
    expect(awaitingApproval).toEqual({
      phase: "reconnecting",
      error: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      traceId: "trace-2",
      awaitingApproval: true,
    });
    expect(connectionStatusText(awaitingApproval)).toBe(
      "Approve this device on Mac mini. It shows code K7QM-2XFD.",
    );
    expect(connectionStatusTitle(awaitingApproval)).toBe("Waiting for approval");
  });

  it("explains a first-owner sign-out on the phone after connection is blocked", () => {
    const connection = presentConnectionState(
      supervisorState({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "authentication",
          detail: "Session revoked",
          hop: "server",
          failureCause: "session_revoked",
          revocationReason: "first_owner_claimed",
        }),
      }),
    );
    expect(phoneConnectionStatusText(connection)).toBe("You were signed out");
    expect(credentialRefusedNotice(undefined, connection.revocationReason).detail).toContain(
      "Ask the owner for an invitation or a new pairing link",
    );
  });

  it("marks a credential the host refused, and nothing else, as refused by the host", () => {
    const refused = presentConnectionState(
      supervisorState({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "authentication",
          detail: "The environment credential is invalid.",
          hop: "server",
          via: "direct",
        }),
      }),
    );
    expect(refused).toEqual({
      phase: "error",
      error: "The environment credential is invalid.",
      traceId: null,
      credentialRefused: true,
    });
    expect(connectionStatusText(refused)).toBe(
      "Connection failed. Reason: The environment credential is invalid.",
    );

    const dropped = presentConnectionState(
      supervisorState({
        phase: "backoff",
        attempt: 3,
        retryAt: 1,
        lastFailure: new ConnectionTransientError({ reason: "network", detail: "Offline." }),
      }),
    );
    expect(dropped).toEqual({ phase: "reconnecting", error: "Offline.", traceId: null });

    // The host never answered for these: the relay or this device failed, or the clock is off.
    for (const failure of [
      new ConnectionBlockedError({ reason: "authentication", detail: "Relay.", hop: "relay" }),
      new ConnectionBlockedError({ reason: "authentication", detail: "Key.", hop: "device" }),
      new ConnectionBlockedError({
        reason: "authentication",
        detail: "Clock.",
        hop: "server",
        failureCause: "clock_skew",
      }),
    ]) {
      expect(
        presentConnectionState(supervisorState({ phase: "blocked", lastFailure: failure })),
      ).not.toHaveProperty("credentialRefused");
    }
  });

  it("tells a phone in plain words that the computer no longer accepts it, and how to pair again", () => {
    const refused = presentConnectionState(
      supervisorState({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "authentication",
          detail: "The environment credential is invalid.",
          hop: "server",
        }),
      }),
    );
    expect(phoneConnectionStatusText(refused)).toBe("This computer no longer accepts this phone");
    expect(credentialRefusedNotice()).toEqual({
      title: "This computer no longer accepts this phone",
      detail:
        "Its access was revoked or signed out on that computer. Pair this phone again with a new pairing link from the computer.",
    });

    // Everything else reads as before.
    const dropped = presentConnectionState(
      supervisorState({
        phase: "backoff",
        attempt: 2,
        retryAt: 1,
        lastFailure: new ConnectionTransientError({ reason: "network", detail: "Offline." }),
      }),
    );
    expect(phoneConnectionStatusText(dropped)).toBe(connectionStatusText(dropped));
    expect(
      phoneConnectionStatusText({ phase: "unsupported", error: "Update the app.", traceId: null }),
    ).toBe("Update the app.");
  });
});

describe("unsavedSshHosts", () => {
  const base = { alias: "box", hostname: "box", username: null };
  const known = (port: number, configuredPort?: number): DesktopDiscoveredSshHost => ({
    ...base,
    port,
    ...(configuredPort === undefined ? {} : { configuredPort }),
    source: "known-hosts",
  });
  const config = (configuredPort?: number): DesktopDiscoveredSshHost => ({
    ...base,
    hostname: "box.example",
    port: null,
    ...(configuredPort === undefined ? {} : { configuredPort }),
    source: "ssh-config",
  });
  const saved = (port: number | null) => ({
    ...base,
    hostname: "box.example",
    username: "dev",
    port,
  });

  it.each([
    ["a known_hosts sibling", [known(2222), known(2223)], 2222, [known(2223)]],
    ["a sibling of the config port", [config(2222), known(2223)], 2222, [known(2223)]],
    [
      "the config host when its sibling is saved",
      [config(2222), known(2223)],
      2223,
      [config(2222)],
    ],
    [
      "only the sibling when the config port is unknown",
      [config(), known(2223)],
      2222,
      [known(2223)],
    ],
    [
      "only the sibling of a host saved without a port",
      [known(2222, 2222), known(2223, 2222)],
      null,
      [known(2223, 2222)],
    ],
    ["nothing for a portless save when the config port is unknown", [known(2222)], null, []],
  ] as const)("keeps %s", (_name, hosts, port, expected) => {
    expect(unsavedSshHosts(hosts, [saved(port)])).toEqual(expected);
  });
});
