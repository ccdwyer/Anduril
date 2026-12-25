import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { hasPendingKeys } from "./components/chat/pendingKeys";
import { countPreparingComposerImages } from "./components/chat/preparingComposerImages";
import { sortScopedProjectsForSidebar } from "./components/Sidebar.logic";
import { composerDraftHasUserContent, DraftId, useComposerDraftStore } from "./composerDraftStore";
import { factoryRolesEnvironment } from "./factory/fleet/fleetRpc";
import { readFactoryLocation } from "./factory/workspace/factoryLocation";
import { getClientSettings } from "./hooks/useSettings";
import { readNewThreadProject } from "./lib/newThreadProject";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProjects, readThreadShell, readVisibleThreadShells } from "./state/entities";
import { readEnvironment, readPrimaryEnvironmentId } from "./state/environments";
import { environmentSummaries } from "./state/presentation";
import { resolveThreadRouteTarget } from "./threadRoutes";
import { isBuilderThread } from "@t3tools/client-runtime/state/thread-requests";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { type ProjectPrincipal } from "@t3tools/contracts/factoryRoles";

/** The project whose draft the home page opens. */
export function pickHomeProject(input: {
  projects: ReadonlyArray<EnvironmentProject>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  primary: {
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: string };
  } | null;
}): EnvironmentProject | null {
  const recentProjects = sortScopedProjectsForSidebar(
    input.projects.filter((project) => project.archivedAt == null),
    input.threads,
    "updated_at",
  );
  const phase = input.primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  // Keep the primary's cached projects usable while it connects. If every
  // machine is offline, preserve the existing recency order.
  const availableProject = recentProjects.find(
    (project) =>
      input.connectedEnvironmentIds.includes(project.environmentId) ||
      (starting && project.environmentId === input.primary?.environmentId),
  );
  return availableProject ?? recentProjects[0] ?? null;
}

/**
 * A chat somebody wrote in, or text they have not sent yet. Factory's own chats do not count: a
 * request's chat takes its answers outside the conversation, so it holds no message.
 */
export function hasOrdinaryChat(
  project: Pick<EnvironmentProject, "environmentId" | "id">,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): boolean {
  const { draftThreadsByThreadKey, getComposerDraft } = useComposerDraftStore.getState();
  return (
    threads.some(
      (thread) =>
        thread.environmentId === project.environmentId &&
        thread.projectId === project.id &&
        thread.archivedAt === null &&
        isListedThreadLineage(thread.lineage) &&
        !isBuilderThread(thread.id) &&
        (thread.latestUserMessageAt !== null ||
          composerDraftHasUserContent(
            getComposerDraft(scopeThreadRef(thread.environmentId, thread.id)),
          )),
    ) ||
    Object.entries(draftThreadsByThreadKey).some(
      ([key, draft]) =>
        draft.environmentId === project.environmentId &&
        draft.projectId === project.id &&
        draft.promotedTo == null &&
        composerDraftHasUserContent(getComposerDraft(DraftId.make(key))),
    )
  );
}

/** Only a project owner gives out roles, so a role also says that the project has an owner. */
export const seesFactoryBoard = (
  principal: ProjectPrincipal | undefined,
  project: Pick<EnvironmentProject, "id">,
): boolean => (principal?.rolesByProject[project.id]?.length ?? 0) > 0;

/** Whether the open page is the Board or the empty draft that the home page would open. */
export function isHomeOpen(router: AnyRouter): boolean {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const board =
    router.state.location.pathname === "/workflows"
      ? readFactoryLocation(router.state.location.search)
      : null;
  if (target?.kind !== "draft" && board?.section !== "board") return false;
  const primaryId = readPrimaryEnvironmentId();
  const homeProject = pickHomeProject({
    projects: readProjects(),
    threads: readVisibleThreadShells(),
    connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    primary: primaryId === null ? null : readEnvironment(primaryId),
  });
  if (homeProject === null) return false;
  const identity = appAtomRegistry.get(
    factoryRolesEnvironment.whoami({ environmentId: homeProject.environmentId, input: {} }),
  );
  const opensBoard =
    !hasOrdinaryChat(homeProject, readVisibleThreadShells()) &&
    seesFactoryBoard(AsyncResult.getOrElse(identity, () => null)?.principal, homeProject);
  if (target?.kind !== "draft")
    return (
      opensBoard &&
      board?.factoryProject === homeProject.id &&
      router.state.location.search.env === homeProject.environmentId
    );
  if (opensBoard) return false;
  const project = readNewThreadProject(homeProject);
  const { getComposerDraft, getDraftSessionByLogicalProjectKey } = useComposerDraftStore.getState();
  const draft = getDraftSessionByLogicalProjectKey(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
  );
  return (
    draft?.draftId === target.draftId &&
    // Grouped checkouts share a draft, and home moves it to the project it picked.
    draft.environmentId === project.environmentId &&
    draft.projectId === project.id &&
    draft.promotedTo == null &&
    readThreadShell(scopeThreadRef(draft.environmentId, draft.threadId)) === null &&
    !hasPendingKeys(target.draftId) &&
    countPreparingComposerImages(target.draftId) === 0 &&
    !composerDraftHasUserContent(getComposerDraft(target.draftId))
  );
}
