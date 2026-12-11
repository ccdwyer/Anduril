import { RegistryContext } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryIdeationSessionView,
  FactoryProjectRole,
  FactoryRequestId,
  ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";
import {
  acceptFactoryIdeationVersion,
  approveFactoryIdeationDrafts,
  factoryIdeationEnvironment,
  overrideFactoryIdeationAnswer,
  selectFactoryIdeationShortPath,
  setFactoryIdeationYeet,
  setFactoryIdeationYolo,
  startFactoryIdeationSession,
  submitFactoryIdeationAnswers,
} from "./ideationRpc";
import { STAGE_LABELS, type IdeationDraftItem, type IdeationShortPathOffer } from "./ideationTypes";
import { PmDraftApproveCard } from "./PmDraftApproveCard";
import { PmQuestionsCard } from "./PmQuestionsCard";
import { PmVersionAcceptCard } from "./PmVersionAcceptCard";
import { YoloYeetToggleBar } from "./YoloYeetToggleBar";

export interface FactoryIdeationSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
}

const resolveViewerRole = (
  roles: ReadonlyArray<FactoryProjectRole>,
): "owner" | "pm" | "engineer" => {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("developer") || roles.includes("operator")) return "engineer";
  return "pm";
};

const extractDraftItems = (
  session: FactoryIdeationSessionView,
): ReadonlyArray<IdeationDraftItem> => {
  const latestDraftVersion = [...session.versions]
    .filter((version) => version.stage === "draft")
    .toSorted((a, b) => b.versionNumber - a.versionNumber)[0];
  const content = latestDraftVersion?.content;
  if (content === null || typeof content !== "object") return [];
  const draftsRaw = (content as Record<string, unknown>)["drafts"];
  if (!Array.isArray(draftsRaw)) return [];
  const items: Array<IdeationDraftItem> = [];
  for (const raw of draftsRaw) {
    if (raw === null || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
    const title = typeof obj["title"] === "string" ? obj["title"].trim() : "";
    if (id.length === 0 || title.length === 0) continue;
    const summary = typeof obj["summary"] === "string" ? obj["summary"] : undefined;
    const dependsOn = Array.isArray(obj["dependsOn"])
      ? obj["dependsOn"].filter((dep): dep is string => typeof dep === "string")
      : undefined;
    items.push({
      id,
      title,
      ...(summary !== undefined ? { summary } : {}),
      ...(dependsOn !== undefined ? { dependsOn } : {}),
    });
  }
  return items;
};

const extractLatestSummary = (session: FactoryIdeationSessionView): string | undefined => {
  const latest = [...session.versions]
    .filter((version) => version.stage === session.stage)
    .toSorted((a, b) => b.versionNumber - a.versionNumber)[0];
  const content = latest?.content;
  if (content === null || typeof content !== "object") return undefined;
  const summary = (content as Record<string, unknown>)["summary"];
  return typeof summary === "string" && summary.trim().length > 0 ? summary : undefined;
};

interface IdeationPanelConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly actorRoles: ReadonlyArray<FactoryProjectRole>;
}

function IdeationPanelConnected(props: IdeationPanelConnectedProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, requestId, actorRoles } = props;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionQuery = useEnvironmentQuery(
    factoryIdeationEnvironment.getSession({
      environmentId,
      input: { requestId },
    }),
  );

  const session = sessionQuery.data?.session ?? null;
  const viewerRole = resolveViewerRole(actorRoles);
  const isOwner =
    actorRoles.includes("owner") || actorRoles.includes("operator") || actorRoles.includes("pm");
  const canToggleMode =
    actorRoles.includes("owner") ||
    actorRoles.includes("operator") ||
    actorRoles.includes("developer") ||
    actorRoles.includes("pm");

  const runAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      sessionQuery.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Ideation action failed.`);
    } finally {
      setBusy(false);
    }
  };

  if (session === null) {
    return (
      <div data-testid="factory-ideation-empty" className="space-y-2 text-xs">
        <p className="text-muted-foreground">
          {gt`No ideation session started for this request yet.`}
        </p>
        {error !== null ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          data-testid="factory-ideation-start-btn"
          disabled={busy}
          onClick={() =>
            void runAction(() =>
              startFactoryIdeationSession(registry, environmentId, {
                projectId,
                requestId,
              }),
            )
          }
          className="rounded bg-primary px-2.5 py-1 text-2xs font-medium text-primary-foreground disabled:opacity-50"
        >
          {busy ? gt`Starting…` : gt`Start ideation session`}
        </button>
      </div>
    );
  }

  const openQuestionCount = session.questions.filter((q) => q.status === "open").length;
  const shortPathOffer: IdeationShortPathOffer | null =
    session.shortPathOfferedVersion !== null
      ? {
          offeredVersion: session.shortPathOfferedVersion,
          reason: session.shortPathReason ?? gt`Scope is clear enough to go straight to build.`,
        }
      : null;
  const drafts = extractDraftItems(session);
  const summary = extractLatestSummary(session);
  const showVersionAccept =
    session.currentVersion >= 1 && session.stage !== "draft" && session.stage !== "ready_for_build";
  const showDraftApprove = session.currentVersion >= 1 && session.stage === "draft";

  return (
    <div data-testid="factory-ideation-panel" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <span>
          {gt`Stage: ${{ stage: STAGE_LABELS[session.stage] }}`} · v{session.currentVersion} ·{" "}
          {gt`Intent rev ${{ rev: session.intentRevision }}`}
        </span>
        <span className="font-mono">{session.sessionId}</span>
      </div>

      {error !== null ? (
        <p role="alert" data-testid="factory-ideation-error" className="text-destructive">
          {error}
        </p>
      ) : null}

      <YoloYeetToggleBar
        yoloEnabled={session.yoloEnabled}
        yeetEnabled={session.yeetEnabled}
        yoloBuilt={session.yoloBuilt}
        yeetBuilt={session.yeetBuilt}
        clearedSensitivePathsCount={session.yoloSensitive.length}
        canToggleYolo={canToggleMode}
        canToggleYeet={canToggleMode}
        busy={busy}
        onToggleYolo={(enabled) =>
          runAction(() =>
            setFactoryIdeationYolo(registry, environmentId, {
              sessionId: session.sessionId,
              enabled,
            }),
          )
        }
        onToggleYeet={(enabled) =>
          runAction(() =>
            setFactoryIdeationYeet(registry, environmentId, {
              sessionId: session.sessionId,
              enabled,
            }),
          )
        }
      />

      {session.questions.length > 0 ? (
        <PmQuestionsCard
          questions={session.questions}
          viewerRole={viewerRole}
          busy={busy}
          onSubmitAnswers={(answers) =>
            runAction(() =>
              submitFactoryIdeationAnswers(registry, environmentId, {
                sessionId: session.sessionId,
                answers: [...answers],
              }),
            )
          }
          onOverrideAnswer={(questionId, answerText) =>
            runAction(() =>
              overrideFactoryIdeationAnswer(registry, environmentId, {
                sessionId: session.sessionId,
                questionId,
                answerText,
              }),
            )
          }
        />
      ) : null}

      {showVersionAccept ? (
        <PmVersionAcceptCard
          stage={session.stage}
          versionNumber={session.currentVersion}
          {...(summary !== undefined ? { summary } : {})}
          openQuestionCount={openQuestionCount}
          isOwner={isOwner}
          shortPathOffer={shortPathOffer}
          busy={busy}
          onAcceptVersion={(versionNumber) =>
            runAction(() =>
              acceptFactoryIdeationVersion(registry, environmentId, {
                sessionId: session.sessionId,
                stage: session.stage,
                versionNumber,
              }),
            )
          }
          onSelectShortPath={(offeredVersion) =>
            runAction(() =>
              selectFactoryIdeationShortPath(registry, environmentId, {
                sessionId: session.sessionId,
                offeredVersion,
              }),
            )
          }
        />
      ) : null}

      {showDraftApprove ? (
        <PmDraftApproveCard
          versionNumber={session.currentVersion}
          drafts={drafts}
          isOwner={isOwner}
          busy={busy}
          onApproveDrafts={(selectedDraftIds, versionNumber) =>
            runAction(() =>
              approveFactoryIdeationDrafts(registry, environmentId, {
                sessionId: session.sessionId,
                versionNumber,
                selectedDraftIds: [...selectedDraftIds],
              }),
            )
          }
        />
      ) : null}
    </div>
  );
}

function IdeationPanelWithResolvedRoles(
  props: Omit<FactoryIdeationSlotProps, "actorRoles" | "defaultOpen">,
) {
  const resolvedRoles = useResolvedFactoryProjectRoles({
    environmentId: props.environmentId,
    projectId: props.projectId,
  });
  return (
    <IdeationPanelConnected
      environmentId={props.environmentId}
      projectId={props.projectId}
      requestId={props.requestId}
      actorRoles={resolvedRoles}
    />
  );
}

/**
 * Factory PM Ideation & YOLO/YEET slot mounted in `ChatView`.
 * Collapsed by default (zero RPCs until opened); auto-resolves project roles via
 * `useResolvedFactoryProjectRoles` when `actorRoles` is omitted.
 */
export function FactoryIdeationSlot(props: FactoryIdeationSlotProps) {
  const gt = useGT();
  const { environmentId, projectId, requestId, actorRoles, defaultOpen = false } = props;
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div
      data-testid="factory-ideation-slot"
      className="rounded-md border border-border/70 bg-card/60 text-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-foreground">{gt`PM Ideation & YOLO/YEET`}</span>
          <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {gt`Spec & Modes`}
          </span>
        </div>
        <button
          type="button"
          data-testid="factory-ideation-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="rounded border border-border px-2 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          {open ? gt`Hide` : gt`Open`}
        </button>
      </div>

      {open ? (
        <div data-testid="factory-ideation-body" className="border-t border-border/60 p-2.5">
          {actorRoles === undefined ? (
            <IdeationPanelWithResolvedRoles
              environmentId={environmentId}
              projectId={projectId}
              requestId={requestId}
            />
          ) : (
            <IdeationPanelConnected
              environmentId={environmentId}
              projectId={projectId}
              requestId={requestId}
              actorRoles={actorRoles}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}
