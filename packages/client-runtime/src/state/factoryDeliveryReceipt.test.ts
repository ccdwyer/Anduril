import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryMobileDeliveryError,
  type FactoryMobileDeliveryRecordReceiptInput,
  type FactoryMobileDeliveryStatus,
} from "@t3tools/contracts/factoryMobileDelivery";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { RpcAttempt } from "./factoryDecisionOutbox.ts";
import {
  createFactoryDeliveryReceipts,
  type FactoryDeliveryReceiptsDeps,
  receiptBuildFields,
  type RunningBuild,
} from "./factoryDeliveryReceipt.ts";

const environmentId = EnvironmentId.make("env-host");
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

const embedded: RunningBuild = {
  platform: "ios",
  nativeBuildVersion: "42",
  runtimeVersion: "1.4.0",
  isEmbeddedLaunch: true,
  updateRevision: REVISION,
  updateId: "update-should-not-be-sent",
  appIdentifier: "codes.t3.dev",
};

const fromUpdate: RunningBuild = {
  ...embedded,
  isEmbeddedLaunch: false,
  updateId: "update-7",
};

/** Mirrors factory.mobileDelivery: a receipt id is recorded once, and a resend is idempotent. */
function fakeServer(expectedRevision: string) {
  const receipts = new Map<string, string>();
  const state = {
    online: true,
    dropNextReply: false,
    unknownDelivery: false,
    calls: [] as Array<FactoryMobileDeliveryRecordReceiptInput>,
  };
  const record = async (
    _env: EnvironmentId,
    input: FactoryMobileDeliveryRecordReceiptInput,
  ): Promise<RpcAttempt<FactoryMobileDeliveryStatus>> => {
    if (!state.online)
      return {
        _tag: "Failure",
        error: new EnvironmentRpcUnavailableError({ environmentId, message: "offline" }),
        interrupted: false,
      };
    state.calls.push(input);
    if (state.unknownDelivery)
      return {
        _tag: "Failure",
        error: new FactoryMobileDeliveryError({
          reason: "not_found",
          message: "No such delivery.",
        }),
        interrupted: false,
      };
    const encoded = JSON.stringify(input);
    const prior = receipts.get(input.receiptId);
    if (prior !== undefined && prior !== encoded)
      return {
        _tag: "Failure",
        error: new FactoryMobileDeliveryError({ reason: "invalid_input", message: "Changed." }),
        interrupted: false,
      };
    receipts.set(input.receiptId, encoded);
    const { deliveryId: _deliveryId, ...fields } = input;
    const receipt = { ...fields, receivedAtMs: 5 };
    const status: FactoryMobileDeliveryStatus =
      input.runningRevision === expectedRevision
        ? { state: "installed", reason: "This device runs the delivered build.", receipt }
        : {
            state: "wrong_revision",
            reason: "This device runs a different build than the one delivered.",
            reasonCode: input.runningRevision === null ? "embedded_bundle" : "other_revision",
            receipt,
          };
    if (state.dropNextReply) {
      state.dropNextReply = false;
      return {
        _tag: "Failure",
        error: new EnvironmentRpcUnavailableError({ environmentId, message: "reply lost" }),
        interrupted: false,
      };
    }
    return { _tag: "Success", value: status };
  };
  return { state, record, distinctReceipts: () => receipts.size };
}

function memoryStorage() {
  let saved: string | undefined;
  return {
    load: async () => saved,
    save: async (raw: string) => {
      saved = raw;
    },
  };
}

function launch(
  server: ReturnType<typeof fakeServer>,
  storage: ReturnType<typeof memoryStorage>,
  build: RunningBuild,
  options: { ready?: boolean; launchNumber?: number } = {},
) {
  let ready = options.ready ?? true;
  let ids = 0;
  const timers: Array<() => void> = [];
  const deps: FactoryDeliveryReceiptsDeps = {
    load: storage.load,
    save: storage.save,
    record: server.record,
    readBuild: () => build,
    isReady: () => ready,
    mintReceiptId: () => `receipt-${options.launchNumber ?? 1}-${++ids}`,
    now: () => 1_000,
    schedule: (run) => {
      timers.push(run);
    },
  };
  const receipts = createFactoryDeliveryReceipts(deps);
  return {
    receipts,
    setReady: (value: boolean) => {
      ready = value;
    },
    elapse: async () => {
      for (const run of timers.splice(0)) run();
      await receipts.settled();
    },
  };
}

describe("device receipt fields", () => {
  it("never reports a revision the app is not running", () => {
    expect(receiptBuildFields(embedded)).toEqual({
      platform: "ios",
      runningRevision: null,
      nativeBuildVersion: "42",
      runtimeVersion: "1.4.0",
      updateId: null,
      appIdentifier: "codes.t3.dev",
    });
    expect(receiptBuildFields(fromUpdate)).toMatchObject({
      runningRevision: REVISION,
      updateId: "update-7",
    });
    // An update built without a revision, or with a malformed one, reports none.
    expect(receiptBuildFields({ ...fromUpdate, updateRevision: undefined }).runningRevision).toBe(
      null,
    );
    expect(receiptBuildFields({ ...fromUpdate, updateRevision: "main" }).runningRevision).toBe(
      null,
    );
    expect(
      receiptBuildFields({ ...fromUpdate, updateRevision: REVISION.toUpperCase() }).runningRevision,
    ).toBe(null);
  });

  it("names the running app, or says it could not be read, never sending a value the computer refuses", () => {
    expect(receiptBuildFields({ ...embedded, appIdentifier: " codes.t3 " }).appIdentifier).toBe(
      "codes.t3",
    );
    for (const appIdentifier of [null, "", "   ", "a".repeat(257)])
      expect(receiptBuildFields({ ...embedded, appIdentifier }).appIdentifier).toBeNull();
    expect(receiptBuildFields({ ...embedded, appIdentifier: "a".repeat(256) }).appIdentifier).toBe(
      "a".repeat(256),
    );
  });
});

describe("device receipts", () => {
  it("records nothing when a delivery link opens, only on the next launch or resume", async () => {
    const server = fakeServer(REVISION);
    const storage = memoryStorage();
    const first = launch(server, storage, fromUpdate);
    await first.receipts.start();

    await first.receipts.track(environmentId, "delivery-1");
    await first.receipts.settled();
    expect(server.state.calls).toHaveLength(0);

    first.receipts.report();
    await first.receipts.settled();
    expect(server.state.calls).toHaveLength(1);
  });

  it("resends with the same receipt id after a lost reply", async () => {
    const server = fakeServer(REVISION);
    const storage = memoryStorage();
    const first = launch(server, storage, fromUpdate);
    await first.receipts.start();
    await first.receipts.track(environmentId, "delivery-1");

    server.state.dropNextReply = true;
    first.receipts.report();
    await first.receipts.settled();
    expect(first.receipts.statuses()).toEqual([]);

    await first.elapse();

    expect(server.state.calls).toHaveLength(2);
    expect(new Set(server.state.calls.map((call) => call.receiptId)).size).toBe(1);
    expect(server.state.calls[0]).toEqual(server.state.calls[1]);
    expect(first.receipts.statuses()[0]?.status.state).toBe("installed");
  });

  it("reports once per launch however often the app resumes", async () => {
    // Still the wrong build, so the delivery stays remembered across the resumes.
    const server = fakeServer(OTHER);
    const first = launch(server, memoryStorage(), fromUpdate);
    await first.receipts.start();
    await first.receipts.track(environmentId, "delivery-1");

    first.receipts.report();
    first.receipts.report();
    await first.receipts.settled();
    first.receipts.report();
    await first.receipts.settled();

    expect(server.state.calls).toHaveLength(1);
  });

  it("keeps a wrong-revision delivery pending and reports again with a new receipt on the next launch", async () => {
    const server = fakeServer(OTHER);
    const storage = memoryStorage();
    const first = launch(server, storage, fromUpdate);
    await first.receipts.start();
    await first.receipts.track(environmentId, "delivery-1");
    first.receipts.report();
    await first.receipts.settled();
    expect(first.receipts.statuses()[0]?.status.state).toBe("wrong_revision");

    const second = launch(
      server,
      storage,
      { ...fromUpdate, updateRevision: OTHER },
      {
        launchNumber: 2,
      },
    );
    await second.receipts.start();
    second.receipts.report();
    await second.receipts.settled();

    expect(server.state.calls.map((call) => call.receiptId)).toEqual([
      "receipt-1-1",
      "receipt-2-1",
    ]);
    expect(server.state.calls[1]?.runningRevision).toBe(OTHER);
    expect(second.receipts.statuses()[0]?.status.state).toBe("installed");
  });

  it("stops tracking a delivery once this device runs it", async () => {
    const server = fakeServer(REVISION);
    const storage = memoryStorage();
    const first = launch(server, storage, fromUpdate);
    await first.receipts.start();
    await first.receipts.track(environmentId, "delivery-1");
    first.receipts.report();
    await first.receipts.settled();

    const second = launch(server, storage, fromUpdate, { launchNumber: 2 });
    await second.receipts.start();
    second.receipts.report();
    await second.receipts.settled();

    expect(server.state.calls).toHaveLength(1);
  });

  it("waits while the computer is unreachable and sends when it is back", async () => {
    const server = fakeServer(REVISION);
    const first = launch(server, memoryStorage(), fromUpdate, { ready: false });
    await first.receipts.start();
    await first.receipts.track(environmentId, "delivery-1");
    first.receipts.report();
    await first.receipts.settled();
    expect(server.state.calls).toHaveLength(0);

    first.setReady(true);
    first.receipts.report();
    await first.receipts.settled();
    expect(server.state.calls).toHaveLength(1);
  });

  it("drops a delivery the computer does not know, without retrying", async () => {
    const server = fakeServer(REVISION);
    server.state.unknownDelivery = true;
    const first = launch(server, memoryStorage(), fromUpdate);
    await first.receipts.start();
    await first.receipts.track(environmentId, "delivery-1");
    first.receipts.report();
    await first.receipts.settled();
    await first.elapse();

    expect(server.state.calls).toHaveLength(1);
    expect(first.receipts.pending()).toEqual([]);
  });
});
