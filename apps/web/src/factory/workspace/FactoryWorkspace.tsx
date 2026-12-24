import { InboxNavigationCount } from "../inbox/InboxBadge";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { AlertChannelNotice } from "./AlertChannelNotice";
import { FactoryIdentity } from "./FactoryIdentity";
import { FactoryAccessIssue, JoinFactoryLink, ProjectOwnerCheck } from "./FactoryEntry";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { Link, useBlocker, useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  ArrowLeftIcon,
  CableIcon,
  FactoryIcon,
  GraduationCapIcon,
  KanbanIcon,
  Maximize2Icon,
  MessageSquareIcon,
  Minimize2Icon,
  UsersIcon,
  WorkflowIcon,
} from "lucide-react";
import { Activity, lazy, Suspense, useEffect, useState } from "react";

import {
  ComputerSetupButton,
  openComputerSetup,
  useCanSetUpComputer,
} from "../../components/onboarding/ComputerSetupHost";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { Button } from "../../components/ui/button";
import { SidebarInset, useSidebar } from "../../components/ui/sidebar";
import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readThreadShell, useProjects, useQuietThreadShell } from "../../state/entities";
import { useEnvironments, useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentShellStatus } from "../../state/shell";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../../state/query";
import {
  environmentSession,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { StartFactoryRequest, StartFactoryRequestLink } from "../ideation/StartFactoryRequest";
import { buildThreadRouteParams } from "../../threadRoutes";
import { isWorkflowAuthoringAdmin } from "../authoring/AdminRouteGuard";
import { useFactoryAccessRemoved } from "../useFactoryAccessRemoved";
import { useFactoryRoleChange } from "../useFactoryRoleChange";
import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";
import { factoryLocation, isFactoryRoot, type FactoryLocation } from "./factoryLocation";

const TeamRequests = lazy(async () => ({ default: (await import("./TeamRequests")).TeamRequests }));
const OperationsBoard = lazy(async () => ({
  default: (await import("./OperationsBoard")).OperationsBoard,
}));
const NeedsYouInbox = lazy(async () => ({
  default: (await import("../inbox/NeedsYouInbox")).NeedsYouInbox,
}));
const RunExplorer = lazy(async () => ({ default: (await import("./RunExplorer")).RunExplorer }));
const ConnectionsPanel = lazy(async () => ({
  default: (await import("./ConnectionsPanel")).ConnectionsPanel,
}));
const TeamPanel = lazy(async () => ({ default: (await import("./TeamPanel")).TeamPanel }));
const LessonsPanel = lazy(async () => ({
  default: (await import("../improvement/LessonsPanel")).LessonsPanelConnected,
}));
const Designer = lazy(async () => ({
  default: (await import("../authoring/FactoryDPanels")).FactoryDPanels,
}));

interface WorkspaceProps {
  env: string;
  project: string;
  location: FactoryLocation;
}

export default function FactoryWorkspace(props: WorkspaceProps) {
  return <WorkspaceSection key={props.location.section} {...props} />;
}

function WorkspaceSection({ env, project, location }: WorkspaceProps) {
  const gt = useGT();
  const environmentId = EnvironmentId.make(env);
  const projectId = ProjectId.make(project);
  const hash = useLocation({ select: (route) => route.hash });
  const requested = location.request ? FactoryRequestId.make(location.request) : undefined;
  const section = location.section ?? "board";
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const connected = connectedIds.includes(environmentId);
  const live = useEnvironmentShellStatus(environmentId) === "live" && connected;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const session = useEnvironmentQueryRefresh(environmentSession.sessionStateAtom(environmentId));
  const projects = useProjects().filter((p) => !p.archivedAt && !p.isScratch);
  const current = projects.find((p) => p.environmentId === environmentId && p.id === projectId);
  const environment = environments.find((item) => item.environmentId === environmentId);
  const environmentName = (item: (typeof environments)[number]) =>
    environments.some(
      (other) => other.environmentId !== item.environmentId && other.label === item.label,
    )
      ? `${item.label} (${item.environmentId})`
      : item.label;
  const groups = environments
    .filter((item) => connectedIds.includes(item.environmentId))
    .map((item) => {
      const options = projects.filter((p) => p.environmentId === item.environmentId);
      const titles = new Map<string, number>();
      for (const option of options) titles.set(option.title, (titles.get(option.title) ?? 0) + 1);
      return { id: item.environmentId, label: environmentName(item), options, titles };
    })
    .filter((group) => group.options.length);
  const thread = useQuietThreadShell(requested ? scopeThreadRef(environmentId, requested) : null);
  const chat =
    requested && isFactoryRoot(thread, environmentId, projectId, requested) ? requested : undefined;
  // A run can exist without a listed chat. Its trace is scoped by both project and request.
  const requestId = thread ? chat : requested;
  const access = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  const sidebar = useSidebar();
  const roles = useResolvedFactoryProjectRoles({ environmentId, projectId, forAuthoring: true });
  const admin = Array.isArray(roles) && isWorkflowAuthoringAdmin(roles);
  // Lessons change what every builder in the project is told; the server lets only owners see them.
  const owner = Array.isArray(roles) && roles.includes("owner");
  const ready =
    live && current && environment && !access.error && Array.isArray(roles) && roles.length > 0;
  const actorId = access.data?.principal?.actorId;
  const accessRemoved = useFactoryAccessRemoved(environmentId, projectId, access.data?.principal);
  const roleChange = useFactoryRoleChange(environmentId, projectId, access.data?.principal);
  const chatRoles = access.data?.principal?.rolesByProject[projectId];
  const startRequestId =
    ready &&
    (section === "board" || section === "designer") &&
    actorId &&
    (chatRoles?.includes("pm") || chatRoles?.includes("owner"))
      ? "factory-new-request"
      : undefined;
  const showRoster = ready && (section === "board" || startRequestId);
  const boardRoster = useEnvironmentQuery(
    showRoster && actorId
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: actorId },
        })
      : null,
  );
  const canSetup = useCanSetUpComputer(environmentId);
  const continuing = section === "board" && hash === "finish-computer-setup";
  const resume =
    continuing &&
    ready &&
    owner &&
    canSetup &&
    !boardRoster.error &&
    boardRoster.data?.readiness?.repository &&
    boardRoster.data.readiness.actorId === actorId;
  const refreshRoster = boardRoster.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consume the setup link once the server confirms ownership and the repository.
  useEffect(() => {
    if (!resume) return;
    void navigate({ ...factoryLocation(environmentId, projectId), replace: true });
    openComputerSetup({ environmentId, projectId, onClose: refreshRoster, onlyIfNeeded: true });
  }, [resume, environmentId, projectId, navigate, refreshRoster]);
  const requestAccess = boardRoster.data?.requestAccess;
  const requestBlocked =
    boardRoster.error ||
    (boardRoster.isPending && !boardRoster.data) ||
    (requestAccess && (requestAccess.steer !== "allowed" || requestAccess.approve !== "allowed"));
  const [editor, setEditor] = useState<{
    actorId: typeof actorId;
    roles: typeof roles;
    dirty: boolean;
  } | null>(null);
  const dirty = editor?.dirty ?? false;
  const denied = live && access.isSuccess && !access.isPending && (!admin || !current);
  // The designer resets its private state on account changes. Release the
  // matching navigation guard only after the new identity has been resolved.
  if (
    editor &&
    (denied ||
      (live &&
        access.isSuccess &&
        !access.isPending &&
        !access.error &&
        actorId !== editor.actorId))
  )
    setEditor(null);
  else if (!editor && section === "designer" && ready && admin)
    setEditor({ actorId, roles, dirty: false });
  // Keep the owner's review and edits hidden while the shell or membership is reloading.
  const editorRoles = ready && admin ? roles : denied ? null : editor?.roles;
  const [unavailableChat, setUnavailableChat] = useState<FactoryRequestId | null>(null);
  const [fullScreen, setFullScreen] = useState(false);
  const expanded = fullScreen && !sidebar.isMobile;
  useBlocker({
    shouldBlockFn: async ({ next }) =>
      dirty &&
      !(
        next.routeId === "/_chat/workflows" &&
        next.search.env === env &&
        next.search.factoryProject === project &&
        next.search.section === "designer"
      ) &&
      !(await (requestConfirmDialog(gt`Leave the designer and discard your unsaved changes?`, {
        variant: "destructive",
        initialFocus: "cancel",
      }) ?? Promise.resolve(false))),
    enableBeforeUnload: () => dirty,
  });
  const openChat = (id: FactoryRequestId, targetProject = projectId, hash?: string) => {
    const ref = scopeThreadRef(environmentId, id);
    if (!ready || !isFactoryRoot(readThreadShell(ref), environmentId, targetProject, id)) {
      setUnavailableChat(id);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      ...(hash ? { hash } : {}),
    });
  };
  const inspect = (id: FactoryRequestId, targetProject = projectId) =>
    void navigate(factoryLocation(environmentId, targetProject, "run", id));
  const tabs = [
    { id: "board", label: gt`Board`, icon: KanbanIcon, show: true },
    { id: "designer", label: gt`Designer`, icon: WorkflowIcon, show: ready && admin },
    { id: "run", label: gt`Run detail`, icon: ActivityIcon, show: ready && Boolean(requestId) },
    { id: "team", label: gt`Team`, icon: UsersIcon, show: ready },
    { id: "connections", label: gt`Connections`, icon: CableIcon, show: ready },
    { id: "lessons", label: gt`Lessons`, icon: GraduationCapIcon, show: ready && owner },
  ] as const;
  const back = factoryLocation(environmentId, projectId, "board", requestId);
  // On the Board, setup scrolls with the page instead of sitting in its own fixed-height pane.
  const ownerCheck = ready && current && section !== "team" && (
    <ProjectOwnerCheck
      environmentId={environmentId}
      projectId={projectId}
      projectTitle={current.title}
      boardRoster={showRoster && actorId ? boardRoster : undefined}
      showSetup={section === "board"}
      readinessFor={
        section === "board" ||
        (section === "designer" &&
          access.data?.principal.globalOperator &&
          !chatRoles?.includes("owner"))
          ? actorId
          : undefined
      }
      startRequestId={startRequestId}
    />
  );
  const workspace = (
    <SidebarInset {...workspaceAreaProps("workflows", 1)} className="h-dvh min-h-0 overflow-hidden">
      <div
        data-testid="factory-workspace"
        className={cn(
          "group/workspace flex min-h-0 min-w-0 flex-1 flex-col bg-background",
          expanded && "fixed inset-0 z-40",
        )}
      >
        <WorkspacePageHeader
          electron={isElectron}
          reserveNativeControls={isElectron}
          className="border-b"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-sm [-webkit-app-region:no-drag]">
            <FactoryIcon className="size-4 shrink-0 text-info" aria-hidden />
            <h1 className="font-semibold">{gt`Factory`}</h1>
            <span className="text-muted-foreground/60">/</span>
            <div className="flex min-w-0 flex-col">
              <span className="truncate px-1 text-2xs text-muted-foreground">
                {environment ? environmentName(environment) : env}
              </span>
              <select
                aria-label={gt`Project`}
                value={JSON.stringify([environmentId, projectId])}
                className="max-w-64 min-w-0 truncate rounded bg-transparent text-xs font-medium hover:bg-muted"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  const target = projects.find(
                    (p) => JSON.stringify([p.environmentId, p.id]) === value,
                  );
                  if (target && connectedIds.includes(target.environmentId)) {
                    void navigate(factoryLocation(target.environmentId, target.id));
                  }
                }}
              >
                {(!connected || !current || !environment) && (
                  <option disabled value={JSON.stringify([environmentId, projectId])}>
                    {current?.title ?? projectId}
                  </option>
                )}
                {groups.map((group) => (
                  <optgroup key={group.id} label={group.label}>
                    {group.options.map((item) => (
                      <option value={JSON.stringify([item.environmentId, item.id])} key={item.id}>
                        {(group.titles.get(item.title) ?? 0) > 1
                          ? `${item.title} (${item.workspaceRoot})`
                          : item.title}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
            {ready && chat ? (
              <Button
                size="compact"
                variant="ghost"
                onClick={() => openChat(chat)}
                aria-label={gt`Back to chat`}
              >
                <MessageSquareIcon />
                <span className="hidden sm:inline">{gt`Back to chat`}</span>
              </Button>
            ) : (
              <Link
                to="/workflows"
                search={{ env }}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                <ArrowLeftIcon className="size-3.5" />
                {gt`Workflows`}
              </Link>
            )}
            {!sidebar.isMobile && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={expanded ? gt`Exit full screen` : gt`Full screen`}
                aria-pressed={expanded}
                onClick={() => setFullScreen(!expanded)}
              >
                {expanded ? <Minimize2Icon /> : <Maximize2Icon />}
              </Button>
            )}
          </div>
        </WorkspacePageHeader>
        {live && canOperate && (
          <FactoryIdentity
            key={JSON.stringify([environmentId, access.error ? null : actorId])}
            environmentId={environmentId}
            dirty={dirty}
            refresh={access.refresh}
          />
        )}
        <nav
          aria-label={gt`Factory workspace`}
          className={cn(
            "flex shrink-0 items-center gap-x-4 overflow-x-auto border-b px-4 sm:gap-x-6 sm:px-6",
            startRequestId && "flex-wrap",
          )}
        >
          {tabs.map(
            ({ id, label, icon: Icon, show }) =>
              show && (
                <Link
                  key={id}
                  {...factoryLocation(environmentId, projectId, id, requestId)}
                  aria-current={section === id ? "page" : undefined}
                  className={cn(
                    "inline-flex h-11 shrink-0 items-center gap-2 border-b-2 px-0.5 text-xs font-medium",
                    section === id
                      ? "border-info text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{label}</span>
                  {id === "board" && ready && access.data && (
                    <InboxNavigationCount
                      environmentId={environmentId}
                      principal={access.data.principal}
                      workspace
                    />
                  )}
                </Link>
              ),
          )}
          {section === "board" && current && connected && (
            <ComputerSetupButton
              environmentId={environmentId}
              projectId={projectId}
              onClose={boardRoster.refresh}
            />
          )}
          {section === "board" && ready && owner && canOperate && (
            <Link
              {...factoryLocation(environmentId, projectId, "team")}
              hash="factory-invite"
              className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-info hover:underline"
            >
              <UsersIcon aria-hidden className="size-3.5" />
              {gt`Invite a teammate`}
            </Link>
          )}
          {section === "board" && current && (
            <div
              id={startRequestId}
              hidden={!startRequestId}
              tabIndex={-1}
              className="ml-auto max-w-full shrink-0 py-2"
            >
              {startRequestId && (
                <StartFactoryRequestLink startRequestId={startRequestId} primary />
              )}
            </div>
          )}
        </nav>
        {section !== "board" && ownerCheck}
        {dirty && (
          <span
            role="status"
            className="shrink-0 bg-warning/10 px-5 py-1 text-xs text-warning"
          >{gt`Unsaved changes`}</span>
        )}
        {((unavailableChat &&
          (section === "board" || section === "team" || unavailableChat === requested)) ||
          (ready && requested && thread && !chat)) && (
          <p
            role="status"
            className="bg-warning/10 px-5 py-2 text-xs text-warning"
          >{gt`This chat is unavailable in this project. Choose a request from the board.`}</p>
        )}
        {roleChange.changedTo && (
          <p role="status" className="flex items-center gap-2 bg-muted px-5 py-1 text-xs">
            <span>{gt`Your project role changed to ${{ roles: roleChange.changedTo }}.`}</span>
            <Button size="compact" variant="ghost" onClick={roleChange.dismiss}>
              {gt`Got it`}
            </Button>
          </p>
        )}
        <div
          key={section}
          className="min-h-0 min-w-0 flex-1 overflow-auto scrollbar-gutter-both overscroll-contain p-3 sm:p-5"
        >
          <Suspense
            fallback={
              <p
                role="status"
                className="p-3 text-sm text-muted-foreground"
              >{gt`Loading project…`}</p>
            }
          >
            {section === "designer" && editorRoles && (
              <Activity mode={ready && admin ? "visible" : "hidden"}>
                <Designer
                  environmentId={environmentId}
                  projectId={projectId}
                  actorRoles={editorRoles}
                  defaultOpen
                  onDirtyChange={(changed) =>
                    setEditor({ actorId, roles: editorRoles, dirty: changed })
                  }
                />
              </Activity>
            )}
            {!ready || (section === "team" && !canOperate) ? (
              <div
                role="status"
                className="mx-auto my-12 max-w-md space-y-3 rounded-xl border p-5 text-sm"
              >
                <p>
                  {!connected && environment && environment.refusedRouteIds.length > 0 ? (
                    gt`Your sign-in to ${{ environment: environment.label }} expired or was revoked. Ask whoever runs it for a new pairing link (they can run ${{ command: `${APP_CLI_NAME} pair` }} on that computer), then open the link in this browser.`
                  ) : !connected ? (
                    gt`Reconnect this environment or choose another project.`
                  ) : !live ? (
                    gt`Syncing projects…`
                  ) : !current || !environment ? (
                    gt`Project unavailable. Choose another project or return to Workflows.`
                  ) : readOnly ? (
                    gt`This is a read-only connection. Ask the administrator for permission to operate.`
                  ) : !canOperate ? (
                    gt`Checking access…`
                  ) : access.error ? (
                    <FactoryAccessIssue
                      environmentId={environmentId}
                      projectId={projectId}
                      failure={access.failure}
                      fallback={gt`Could not verify project access.`}
                    />
                  ) : access.isPending ? (
                    gt`Checking project access…`
                  ) : (
                    <>
                      {accessRemoved
                        ? gt`Your access to this project was removed.`
                        : gt`Ask a project owner for Factory access or choose another project.`}{" "}
                      <JoinFactoryLink environmentId={environmentId} />
                    </>
                  )}
                </p>
                {live && current && !access.isPending && (
                  <Button
                    variant="outline"
                    size="compact"
                    onClick={() => {
                      if (!canOperate) session.refresh();
                      access.refresh();
                    }}
                  >{gt`Check access again`}</Button>
                )}
              </div>
            ) : section === "designer" && admin ? null : section === "run" && requestId ? (
              <RunExplorer
                key={requestId}
                expectedActorId={actorId}
                environmentId={environmentId}
                projectId={projectId}
                requestId={requestId}
                onOpenChat={openChat}
              />
            ) : section === "team" && access.data?.principal ? (
              <>
                <div className="px-3 pt-3">
                  {actorId && (
                    <Suspense fallback={null}>
                      <TeamRequests
                        key={JSON.stringify([environmentId, projectId, actorId])}
                        actorId={actorId}
                        environmentId={environmentId}
                        projectId={projectId}
                      />
                    </Suspense>
                  )}
                </div>
                <TeamPanel
                  key={JSON.stringify([environmentId, projectId, access.data.principal.actorId])}
                  environmentId={environmentId}
                  projectId={projectId}
                  actorId={access.data.principal.actorId}
                  projectName={current.title}
                  operatorProjectTitle={
                    access.data.principal.globalOperator ? current.title : undefined
                  }
                  roles={roles}
                  onInspect={inspect}
                  onOpenChat={openChat}
                />
              </>
            ) : section === "connections" ? (
              <ConnectionsPanel environmentId={environmentId} projectId={projectId} />
            ) : section === "lessons" && owner ? (
              <LessonsPanel environmentId={environmentId} projectId={projectId} />
            ) : section === "board" ? (
              <>
                {continuing &&
                  owner &&
                  canSetup &&
                  boardRoster.data?.readiness?.repository === false && (
                    <h2 className="mb-3 text-sm font-medium">{gt`5. Confirm your repository`}</h2>
                  )}
                {ownerCheck}
                <OperationsBoard
                  linked={!!requested || !!hash}
                  notices={
                    <>
                      {access.data && (
                        <NeedsYouInbox
                          hideEmpty
                          environmentId={environmentId}
                          principal={access.data.principal}
                          projectNames={
                            new Map(
                              projects
                                .filter((p) => p.environmentId === environmentId)
                                .map((p) => [p.id, p.title]),
                            )
                          }
                          onInspect={inspect}
                          onOpenChat={openChat}
                        />
                      )}
                      <AlertChannelNotice environmentId={environmentId} projectId={projectId} />
                    </>
                  }
                  environmentId={environmentId}
                  projectId={projectId}
                  actorId={actorId}
                  startRequestId={startRequestId}
                  projectNames={
                    new Map(
                      projects
                        .filter((p) => p.environmentId === environmentId)
                        .map((p) => [p.id, p.title]),
                    )
                  }
                  onInspect={inspect}
                  onOpenChat={openChat}
                />
              </>
            ) : (
              <div className="mx-auto my-12 max-w-md space-y-3 rounded-xl border p-5 text-sm">
                <p>
                  {section === "run"
                    ? gt`Choose a request from this project to inspect its run.`
                    : section === "lessons"
                      ? gt`Only project owners review builder lessons.`
                      : gt`Ask a project owner for workflow authoring access.`}
                </p>
                <Link {...back} className="text-info">{gt`Return to the board`}</Link>
              </div>
            )}
          </Suspense>
        </div>
      </div>
    </SidebarInset>
  );
  return (section === "board" || section === "designer") && current ? (
    <StartFactoryRequest
      key={JSON.stringify([environmentId, projectId])}
      actorId={startRequestId && !requestBlocked ? actorId : undefined}
      project={current}
      startRequestId={startRequestId}
      onSetupClose={refreshRoster}
    >
      {workspace}
    </StartFactoryRequest>
  ) : (
    workspace
  );
}
