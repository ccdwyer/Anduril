import { useAtomValue } from "@effect/atom-react";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useCommandPaletteStore } from "../commandPaletteStore";
import { isElectron } from "../env";
import { CatalogRecovery } from "../components/CatalogRecovery";
import { NoProjectsHero } from "../components/NoProjectsHero";
import { Button } from "../components/ui/button";
import { HostedEmptyState } from "../components/HostedEmptyState";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { factoryRolesEnvironment } from "../factory/fleet/fleetRpc";
import { factoryLocation } from "../factory/workspace/factoryLocation";
import { hasOrdinaryChat, pickHomeProject, seesFactoryBoard } from "../homeDraft";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import {
  readProject,
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useVisibleThreadShells,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironment,
} from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import {
  expectsPrimaryEnvironment,
  liveShellEnvironmentIdsAtom,
  useEnvironmentShellHasSnapshot,
} from "../state/shell";

const PRIMARY_STARTUP_TIMEOUT_MS = 5_000;
/** A slow server opens the chat instead of leaving the page empty. */
const BOARD_TIMEOUT_MS = 1_000;

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const { environments, isReady } = useEnvironments();

  if (authGateState.status === "hosted-static") {
    if (!isReady) return <CatalogRecovery />;
    if (environments.length === 0) return <HostedEmptyState />;
  }

  return (
    <CatalogRecovery>
      <IndexDraftLanding />
    </CatalogRecovery>
  );
}

function IndexDraftLanding() {
  // The new project can reach the sidebar before the folder picker opens its Board.
  const pickingTeamProject = useCommandPaletteStore(
    (state) => state.openIntent?.kind === "team-project",
  );
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const primary = usePrimaryEnvironment();
  const primaryHasSnapshot = useEnvironmentShellHasSnapshot(primary?.environmentId ?? null);
  const connected = useConnectedEnvironmentIds();
  const handleNewThread = useNewThreadHandler();
  const router = useRouter();
  // Read at effect time; this page can stay mounted while the router is already navigating away.
  const isStillOnIndex = useEffectEvent(() => router.state.location.pathname === "/");
  const startedAttemptRef = useRef<number | null>(null);
  const [startState, setStartState] = useState({ failed: false, retryRequest: 0 });

  // A linked machine's cache can beat primary discovery. Bound the wait in case
  // discovery fails before the primary even has a connection state.
  const [deadline] = useState(() => deadlineAfter(PRIMARY_STARTUP_TIMEOUT_MS));
  const phase = primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  const waitingForPrimary =
    !bootstrapped &&
    !primaryHasSnapshot &&
    (starting || phase === "connected") &&
    expectsPrimaryEnvironment();
  const timedOut = useDeadlinePassed(waitingForPrimary ? deadline : null);

  const homeProject = pickHomeProject({
    projects,
    threads,
    connectedEnvironmentIds: connected,
    primary,
  });
  const mostRecentProject =
    pickingTeamProject || (waitingForPrimary && !timedOut) ? null : homeProject;
  const attempt = startState.retryRequest;

  const mayOpenBoard = mostRecentProject !== null && !hasOrdinaryChat(mostRecentProject, threads);
  const identity = useEnvironmentQuery(
    mayOpenBoard
      ? factoryRolesEnvironment.whoami({
          environmentId: mostRecentProject.environmentId,
          input: {},
        })
      : null,
  );
  const [boardDeadline, setBoardDeadline] = useState<number | null>(null);
  if (mayOpenBoard && boardDeadline === null) setBoardDeadline(deadlineAfter(BOARD_TIMEOUT_MS));
  const boardTimedOut = useDeadlinePassed(boardDeadline);
  const opensBoard =
    mayOpenBoard && !boardTimedOut && seesFactoryBoard(identity.data?.principal, mostRecentProject);
  // A saved copy can miss a chat that the server has.
  const liveIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const waitingForBoard =
    (opensBoard && !liveIds.has(mostRecentProject.environmentId)) ||
    (mayOpenBoard && !boardTimedOut && identity.data === null && identity.error === null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the most recent project, on its Board or in a draft thread, while still on the index
  useEffect(() => {
    // Starting a draft after the user has left would replace the page they picked.
    if (
      mostRecentProject === null ||
      waitingForBoard ||
      startedAttemptRef.current === attempt ||
      !isStillOnIndex()
    ) {
      return;
    }
    const projectRef = scopeProjectRef(mostRecentProject.environmentId, mostRecentProject.id);
    if (readProject(projectRef) === null) {
      return;
    }
    startedAttemptRef.current = attempt;
    if (opensBoard) {
      void router.navigate({
        ...factoryLocation(mostRecentProject.environmentId, mostRecentProject.id),
        replace: true,
      });
      return;
    }
    void handleNewThread(readNewThreadProjectRef(projectRef), { replace: true })
      .then((opened) => {
        if (opened === null) {
          setStartState((state) => ({ ...state, retryRequest: state.retryRequest + 1 }));
        }
      })
      .catch(() => {
        setStartState((state) => ({ ...state, failed: true }));
      });
  }, [attempt, handleNewThread, mostRecentProject, opensBoard, router, waitingForBoard]);

  if (mostRecentProject !== null) {
    return startState.failed ? (
      <DraftStartError
        onRetry={() => {
          setStartState((state) => ({
            failed: false,
            retryRequest: state.retryRequest + 1,
          }));
        }}
      />
    ) : null;
  }
  // A pending environment cannot prove the workspace is empty.
  return bootstrapped ? <NoProjectsHero /> : null;
}

function DraftStartError({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  const contentArea = workspaceAreaProps("home", 1, gt({ context: "the home screen" })`Home`);
  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle>
            <T>Couldn’t start a new thread</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>The project is still available. Try opening the draft again.</T>
          </EmptyDescription>
          <div className="mt-5 flex justify-center">
            <Button size="sm" onClick={onRetry}>
              <RefreshIcon size="md" />
              <T>Try again</T>
            </Button>
          </div>
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
