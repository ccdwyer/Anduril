import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createEnvironmentCatalogAtoms } from "./connections.ts";

const ENVIRONMENT_ID = EnvironmentId.make("catalog-environment");

const connectionState = (
  overrides: Partial<SupervisorConnectionState>,
): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  ...overrides,
});

const makeCatalogHarness = Effect.fn("TestCatalog.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make(
    connectionState({ phase: "connected", attempt: 1, generation: 1 }),
  );
  const session = yield* SubscriptionRef.make(Option.some({} as RpcSession.RpcSession));
  const supervisor = {
    state,
    session,
  } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const catalog = createEnvironmentCatalogAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
  );
  const atom = catalog.sessionGenerationAtom(ENVIRONMENT_ID);
  const atoms = AtomRegistry.make();
  const unmount = atoms.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      atoms.dispose();
    }),
  );
  yield* Effect.yieldNow;
  /** Moves the supervisor to `next`, with a new session object when one is established. */
  const generationAfter = (
    next: SupervisorConnectionState,
    nextSession: Option.Option<RpcSession.RpcSession> = Option.none(),
  ) =>
    SubscriptionRef.set(session, nextSession).pipe(
      Effect.andThen(SubscriptionRef.set(state, next)),
      Effect.andThen(Effect.yieldNow),
      Effect.map(() => atoms.get(atom)),
    );
  return { generation: () => atoms.get(atom), generationAfter };
});

const lastFailure = new ConnectionTransientError({ reason: "transport", detail: "Down." });
const newSession = () => Option.some({} as RpcSession.RpcSession);

describe("environment catalog atoms", () => {
  it.effect("distinguishes a failed catalog from loading and retries the failed runtime once", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const entries = yield* SubscriptionRef.make(new Map());
      const runtime = Atom.runtime(
        Layer.effect(
          EnvironmentRegistry.EnvironmentRegistry,
          Effect.suspend(() => {
            attempts++;
            if (attempts < 3) return Effect.fail(lastFailure);
            return Effect.succeed({
              entries,
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          }),
        ),
      );
      const catalog = createEnvironmentCatalogAtoms(runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.mount(catalog.catalogAtom);
      yield* Effect.yieldNow;
      expect(registry.get(catalog.catalogFailureAtom)?.error).toBe(lastFailure);
      expect(attempts).toBe(1);
      catalog.retryCatalog(registry);
      yield* Effect.yieldNow;
      expect(attempts).toBe(2);
      expect(registry.get(catalog.catalogFailureAtom)?.error).toBe(lastFailure);
      catalog.retryCatalog(registry);
      yield* Effect.yieldNow;
      expect(registry.get(catalog.catalogValueAtom).isReady).toBe(true);
      expect(registry.get(catalog.catalogFailureAtom)).toBeNull();
      catalog.retryCatalog(registry);
      expect(attempts).toBe(3);
    }),
  );

  it.effect("changes the session generation only when a new session comes up", () =>
    Effect.gen(function* () {
      const { generation, generationAfter } = yield* makeCatalogHarness();
      const first = generation();
      // A retry reports the generation it is attempting before it is established.
      expect(
        yield* generationAfter(
          connectionState({ phase: "connecting", stage: "opening", generation: 2, lastFailure }),
        ),
      ).toBe(first);
      expect(
        yield* generationAfter(
          connectionState({ phase: "backoff", generation: 1, lastFailure, retryAt: 1 }),
        ),
      ).toBe(first);
      expect(
        yield* generationAfter(
          connectionState({ phase: "connected", attempt: 2, generation: 2 }),
          newSession(),
        ),
      ).not.toBe(first);
    }),
  );
});
