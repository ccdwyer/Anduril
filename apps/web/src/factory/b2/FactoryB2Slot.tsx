import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, FactoryRequestId, ThreadId } from "@t3tools/contracts";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import { factoryActivityEnvironment } from "../activity/state";
import { FactoryB2Panels } from "../preview/FactoryB2Panels";
import type { PreviewRevisionContext } from "../preview/PreviewCardList";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";

export interface FactoryB2SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly activeThreadId: ThreadId;
  readonly composerConnection: FactoryComposerConnection | "checking" | null;
}

const hasFactoryComposerActivity = (
  connection: FactoryComposerConnection | "checking" | null,
): connection is FactoryComposerConnection => {
  if (connection === null || connection === "checking") return false;
  const { snapshot } = connection;
  return (
    snapshot.active ||
    snapshot.targets.length > 0 ||
    snapshot.records.length > 0 ||
    snapshot.intentRevision > 0 ||
    snapshot.stopHolds.length > 0 ||
    snapshot.failedStops.length > 0 ||
    snapshot.unheldSends.length > 0 ||
    snapshot.unrecordedAgentMessages.length > 0
  );
};

const focusComposerInput = (): void => {
  if (typeof document === "undefined") return;
  const factoryTextarea = document.querySelector<HTMLTextAreaElement>(
    '[data-factory-composer="true"] textarea',
  );
  if (factoryTextarea !== null) {
    factoryTextarea.focus();
    const end = factoryTextarea.value.length;
    factoryTextarea.setSelectionRange(end, end);
    return;
  }
  const fallbackInput = document.querySelector<HTMLElement>(
    '[data-testid="composer-editor"], [contenteditable="true"]',
  );
  fallbackInput?.focus();
};

/**
 * Milestone B2 UI integration seam mounted beside `FactoryActivityPanel` in `ChatView`.
 * Stays inert on non-factory threads so stock `ChatView` rendering and tests stay untouched,
 * mounts `<FactoryB2Panels />` once factory activity or composer state is present, and wires
 * "Request revision" directly into `FactoryComposerSlot`'s shared draft and focus.
 */
export function FactoryB2Slot(props: FactoryB2SlotProps) {
  const { environmentId, requestId, activeThreadId, composerConnection } = props;
  const setPrompt = useComposerDraftStore((state) => state.setPrompt);

  // Shared query atom with `FactoryActivityPanel`: zero extra network calls on non-factory threads.
  const { data: activity } = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    factoryActivityEnvironment.activity({
      environmentId,
      input: { requestId },
    }),
  );

  const hasActivity = activity !== null && activity.projection.cursor > 0;
  if (!hasActivity && !hasFactoryComposerActivity(composerConnection)) {
    return null;
  }

  const handleRequestRevision = (context: PreviewRevisionContext) => {
    const target = scopeThreadRef(environmentId, activeThreadId);
    const prompt = `Revision for ${context.artifactKind} (${context.artifactIdentity}, head ${context.testedHead}, intent rev ${context.intentRevision}): `;
    setPrompt(target, prompt);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("factory:b2:request-revision", {
          detail: { environmentId, requestId, activeThreadId, context, prompt },
        }),
      );
    }
    focusComposerInput();
  };

  return (
    <FactoryB2Panels
      environmentId={environmentId}
      requestId={requestId}
      activeThreadId={activeThreadId}
      composerConnection={composerConnection}
      onRequestRevision={handleRequestRevision}
    />
  );
}
