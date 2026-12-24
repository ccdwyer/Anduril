import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { PreviewCardId, type PreviewCard } from "@t3tools/contracts/factoryPreview";
import { SteeringAuthorId, SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "../../composerDraftStore";
import { render } from "../../../test/render";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";
import { FactoryB2Slot } from "./FactoryB2Slot";

const PREVIEW_QUERY_TOKEN = { __mockQuery: "preview.listByRequest" } as const;

const queryState = vi.hoisted(() => ({
  cards: [] as Array<PreviewCard>,
}));

vi.mock(import("../preview/previewRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    factoryPreviewEnvironment: {
      ...actual.factoryPreviewEnvironment,
      listByRequest: (() => PREVIEW_QUERY_TOKEN) as never,
    },
  };
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => {
    if (query === PREVIEW_QUERY_TOKEN && queryState.cards.length > 0) {
      return {
        data: { cards: queryState.cards },
        failure: null,
        error: null,
        refresh: vi.fn(),
      };
    }
    return {
      data: null,
      failure: null,
      error: null,
      refresh: vi.fn(),
    };
  }) as never,
}));

const ENV_ID = EnvironmentId.make("env:b2-slot");
const REQ_ID = FactoryRequestId.make("req:b2-slot");
const THREAD_ID = ThreadId.make("thread:b2-slot");

const activeConnection: FactoryComposerConnection = {
  snapshot: {
    active: true,
    intentRevision: FactoryIntentRevision.make(2),
    controlMode: "open",
    controlReason: null,
    controlSetAtMs: null,
    liftIncomplete: null,
    unconfirmedContinuations: null,
    targets: [],
    rootNotRunning: false,
    records: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
    stopHolds: [],
    failedStops: [],
  },
  author: SteeringAuthorId.make("environment-owner"),
  transport: {
    send: vi.fn(),
    confirm: vi.fn(),
    withdraw: vi.fn(),
    clarify: vi.fn(),
    stop: vi.fn(),
    escalate: vi.fn(),
    releaseStop: vi.fn(),
  },
  formatServerTime: () => "12:00",
  formatServerDateTime: () => "2026-12-08 12:00:00",
};

describe("FactoryB2Slot (Wave 2 integration)", () => {
  it("stays inert on non-factory threads", async () => {
    queryState.cards = [];
    await using screen = await render(
      <FactoryB2Slot
        environmentId={ENV_ID}
        requestId={REQ_ID}
        activeThreadId={THREAD_ID}
        composerConnection={null}
      />,
    );
    expect(screen.container.querySelector('[data-testid="factory-b2-panels"]')).toBeNull();
  });

  it("mounts FactoryB2Panels on factory threads and wires Request revision to composer draft + focus", async () => {
    const card: PreviewCard = {
      cardId: PreviewCardId.make("card:web-1"),
      requestId: REQ_ID,
      runId: FactoryRunId.make("run:b2-slot"),
      stepId: FactoryStepId.make("step:web"),
      intentRevision: FactoryIntentRevision.make(2),
      artifactKind: "web_preview",
      artifactIdentity: TrimmedNonEmptyString.make("web-deploy-42"),
      testedHead: TrimmedNonEmptyString.make("abc123def456"),
      buildId: TrimmedNonEmptyString.make("build-web-42"),
      binaryProvenance: {
        environment: "web",
        runtimeVersion: null,
        nativeFingerprint: null,
        verifiedOnBinaryId: TrimmedNonEmptyString.make("build-web-42"),
      },
      effectKey: SteeringEffectKey.make("preview.web:req:b2-slot:abc123def456"),
      state: "ready",
      remoteRef: TrimmedNonEmptyString.make("web-deploy-42"),
      previewUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173/previews/web-deploy-42"),
      expiresAtMs: 1_900_000_000_000,
      edgeDetail: null,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    };
    queryState.cards = [card];

    const receivedEvents: Array<unknown> = [];
    const onRevisionEvent = (event: Event) => {
      receivedEvents.push((event as CustomEvent).detail);
    };
    window.addEventListener("factory:b2:request-revision", onRevisionEvent);

    try {
      await using screen = await render(
        <div>
          <FactoryB2Slot
            environmentId={ENV_ID}
            requestId={REQ_ID}
            activeThreadId={THREAD_ID}
            composerConnection={activeConnection}
          />
          <section data-factory-composer="true">
            <textarea aria-label="Steering composer input" />
          </section>
        </div>,
      );

      const revisionBtn = screen.getByRole("button", { name: /Request revision/i });
      await userEvent.click(revisionBtn);

      const targetKey = scopedThreadKey(scopeThreadRef(ENV_ID, THREAD_ID));
      const prompt = useComposerDraftStore.getState().draftsByThreadKey[targetKey]?.prompt ?? "";
      expect(prompt).toContain("web-deploy-42");
      expect(prompt).toContain("abc123def456");
      expect(prompt).toContain("intent rev 2");
      expect(receivedEvents.length).toBe(1);

      const textarea = screen.container.querySelector(
        '[data-factory-composer="true"] textarea',
      ) as HTMLTextAreaElement;
      expect(document.activeElement).toBe(textarea);
    } finally {
      window.removeEventListener("factory:b2:request-revision", onRevisionEvent);
      queryState.cards = [];
    }
  });
});
