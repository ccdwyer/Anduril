import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  FACTORY_INBOX_WS_METHODS,
  FACTORY_INTAKE_WS_METHODS,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import * as Layer from "effect/Layer";
import { createInboxLists } from "./inboxLists";

it.effect(
  "reads only on focused foreground Home, on changes and after a minute, with the same fallback in the open inbox",
  () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const registry = AtomRegistry.make();
      try {
        const reads = vi.fn(() => Effect.succeed({ workItems: [], operations: [] }));
        const ticks = yield* Queue.unbounded<{ serverNow: number }>();
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("server"),
            label: "Server",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            desired: true,
            network: "online",
            generation: 1,
            attempt: 1,
          }),
          session: yield* SubscriptionRef.make(
            Option.some({
              ready: Effect.void,
              client: {
                [FACTORY_INTAKE_WS_METHODS.listWorkItems]: reads,
                [FACTORY_INBOX_WS_METHODS.subscribeChanges]: () => Stream.fromQueue(ticks),
              },
            } as unknown as RpcSession),
          ),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const environment = {
          run: (_, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          stateChanges: () => SubscriptionRef.changes(supervisor.state),
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "run" | "followStream" | "stateChanges"
        > as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environment),
        );
        const id = EnvironmentId.make("server");
        const access = Atom.make(
          new Map([
            [
              id,
              {
                actorId: SteeringAuthorId.make("reader"),
                displayName: TrimmedNonEmptyString.make("Reader"),
                globalOperator: true,
                rolesByProject: {},
              },
            ],
          ]),
        );
        const { perServer, homeInboxCountAtom } = createInboxLists(runtime, access);
        yield* Effect.promise(async () => {
          const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
          const blur = registry.mount(homeInboxCountAtom(false, true));
          const background = registry.mount(homeInboxCountAtom(true, false));
          await advance(60_000);
          expect(reads).not.toHaveBeenCalled();
          const leave = registry.mount(homeInboxCountAtom(true, true));
          await advance(10_000);
          expect(reads).toHaveBeenCalledTimes(1);
          Queue.offerUnsafe(ticks, { serverNow: 1 });
          await advance(0);
          expect(reads).toHaveBeenCalledTimes(2);
          await advance(60_000);
          expect(reads).toHaveBeenCalledTimes(3);
          leave();
          await advance(60_000);
          expect(reads).toHaveBeenCalledTimes(3);
          const close = registry.mount(perServer(id));
          await advance(10_000);
          expect(reads).toHaveBeenCalledTimes(4);
          await advance(50_000);
          expect(reads).toHaveBeenCalledTimes(5);
          Queue.offerUnsafe(ticks, { serverNow: 2 });
          await advance(0);
          expect(reads).toHaveBeenCalledTimes(6);
          close();
          await advance(0);
          const back = registry.mount(homeInboxCountAtom(true, true));
          await advance(0);
          expect(reads).toHaveBeenCalledTimes(7);
          back();
          await advance(1_000);
          const quickReturn = registry.mount(homeInboxCountAtom(true, true));
          await advance(0);
          expect(reads).toHaveBeenCalledTimes(8);
          quickReturn();
          background();
          blur();
        });
      } finally {
        registry.dispose();
        vi.useRealTimers();
      }
    }),
);
