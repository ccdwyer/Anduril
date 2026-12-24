import { InboxNavigationCount } from "../inbox/InboxBadge";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import {
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { PLAIN_SITE } from "@t3tools/contracts/factoryPlugins";
import {
  FactoryRolesError,
  type FactoryRolesListProjectMembersResult,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  CheckIcon,
  CircleIcon,
  ClockIcon,
  FactoryIcon,
  RefreshCwIcon,
  WorkflowIcon,
} from "lucide-react";

import { useContext, useEffect, useRef, useState } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { EnableWebChecks, WebToolProblem } from "../../components/onboarding/ComputerChecks";
import {
  openComputerSetup,
  useCanSetUpComputer,
} from "../../components/onboarding/ComputerSetupHost";
import { Button } from "../../components/ui/button";
import { useQuietThreadShell } from "../../state/entities";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useEnvironment, useEnvironmentProviders } from "../../state/environments";
import { isWorkflowAuthoringAdmin } from "../authoring/AdminRouteGuard";
import { PublishRecommendedWorkflow, useRecommendedWorkflow } from "../authoring/IntakeStarter";
import { factoryRolesEnvironment, setFactoryProjectRole } from "../fleet/fleetRpc";
import { mobileVerifierFix } from "../intake/MobileVerifierNotice";
import { StartFactoryRequestLink } from "../ideation/StartFactoryRequest";
import { memberDisplayName, memberName, memberNameWithId } from "../org/memberName";
import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";
import {
  noWebBuildMessage,
  offeredWebRecipe,
  PlainWebsiteNote,
  PlainWebsiteProblem,
} from "./PlainWebsite";
import { RepositorySetup } from "./RepositorySetup";
import { WebReviewLink, WebVerifierRepair, webPreset } from "./WebVerifierRepair";
import { WebVerifierSettings } from "./WebVerifierSettings";
import { phoneCheckMessage, projectChecks } from "./projectChecks";
import { RequiredProjectChecks } from "./ProjectCheckSettings";
import { ProjectProductsSetup } from "./ProjectProductsSetup";
import { WorkerCopy } from "../fleet/WorkerCopy";
import { MobileVerifierSettings } from "./MobileVerifierSettings";
import { connectionQueries, saveConnection } from "./connectionRpc";
import { TechnicalDetails } from "../TechnicalDetails";
import { BuildsSetup } from "./BuildsSetup";
import { ConnectAiAccount } from "./ConnectAiAccount";
import { DefaultModelSetup } from "./DefaultModelSetup";
import { factoryLocation, isFactoryRoot } from "./factoryLocation";
import { IdleBuilderNotice } from "./IdleBuilderNotice";

const isRolesError = Schema.is(FactoryRolesError);

export function MissingProjectOwner() {
  const gt = useGT();
  return (
    <span>{gt`No project owner can receive escalations. Ask a global operator to assign the owner role in Team → Role Policies.`}</span>
  );
}

function OwnerAssignment({
  environmentId,
  projectId,
  source,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  source: "team" | "chat" | "workspace";
}) {
  const gt = useGT();
  const identity = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId, input: {} }),
  );
  const allowed = useAtomValue(
    factoryRolesEnvironment.setProjectRole.permissionAtom(environmentId),
  );
  const operator = !identity.error && identity.data?.principal.globalOperator;
  if (operator && !allowed)
    return gt`This is a read-only connection. Ask the administrator for permission to operate.`;
  return (
    <>
      {operator ? <span>{gt`Assign a project owner first.`}</span> : <MissingProjectOwner />}
      <Link
        {...factoryLocation(environmentId, projectId, "team")}
        hash={operator ? "factory-owner-role" : ""}
        {...(source !== "workspace" ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        className="underline"
      >
        {source === "team" ? gt`Role Policies` : gt`Team`}
      </Link>
    </>
  );
}

function BecomeOwner({ environmentId, setup, refresh, title }: SetupProps & { title: string }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(
    factoryRolesEnvironment.setProjectRole.permissionAtom(environmentId),
  );
  const identity = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId, input: {} }),
  );
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const pending = status === "saving" || status === "saved";
  const { actorId, projectId } = setup;
  if (!allowed || identity.error || identity.data?.principal.actorId !== actorId) return null;
  const claim = async () => {
    if (pending) return;
    setStatus("saving");
    try {
      const result = await setFactoryProjectRole(registry, environmentId, {
        actorId,
        projectId,
        role: "owner",
        becomeOwner: true,
      });
      const member = AsyncResult.isSuccess(result) && result.value.member;
      setStatus(
        member &&
          member.actorId === actorId &&
          member.projectId === projectId &&
          member.roles.includes("owner")
          ? "saved"
          : "failed",
      );
    } catch {
      setStatus("failed");
    }
    identity.refresh();
    refresh();
  };
  return (
    <div className="flex w-full flex-wrap items-center gap-2 border-b py-2">
      <strong className="wrap-anywhere">{title}</strong>
      <span>{gt`As owner, you can manage access, publish workflows and receive escalations.`}</span>
      <Button
        size="compact"
        id="factory-confirm-owner"
        disabled={pending}
        onClick={claim}
      >{gt`Become owner of this project`}</Button>
      {status === "saved" && <span role="status">{gt`Refreshing…`}</span>}
      {status === "failed" && (
        <span role="alert">{gt`Change unconfirmed. Refresh members before retrying.`}</span>
      )}
    </div>
  );
}

export function ProjectOwnerCheck({
  environmentId,
  projectId,
  readinessFor,
  showSetup,
  projectTitle,
  startRequestId,
  submissionFor,
  inChat = false,
  boardRoster,
  refreshTeam,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  readinessFor?: SteeringAuthorId | undefined;
  showSetup?: boolean;
  projectTitle?: string | undefined;
  startRequestId?: string | undefined;
  submissionFor?: SteeringAuthorId | undefined;
  inChat?: boolean;
  boardRoster?: EnvironmentQueryView<FactoryRolesListProjectMembersResult> | undefined;
  refreshTeam?: () => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    boardRoster
      ? null
      : factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: {
            projectId,
            ...(readinessFor ? { readinessFor } : {}),
            ...(submissionFor ? { submissionFor } : {}),
          },
        }),
  );
  const roster = boardRoster ?? query;
  const providers = useEnvironmentProviders().get(environmentId);
  const providersChecking = roster.data?.readiness?.defaultProvider === "checking";
  const seenProviders = useRef(providers);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Readiness is a server snapshot; refetch it when a provider check lands so "checking" clears without Refresh.
  useEffect(() => {
    if (seenProviders.current === providers) return;
    seenProviders.current = providers;
    if (providersChecking) roster.refresh();
  }, [providers, providersChecking, roster]);
  const owner = roster.data?.members.find(
    (member) => member.projectId === projectId && member.roles.includes("owner"),
  );
  const missingOwner = roster.data && !owner;
  const viewerOwns = !!owner && owner.actorId === (submissionFor ?? readinessFor);
  const denied =
    roster.error && isRolesError(roster.failure) && roster.failure.reason === "not_permitted";
  const setup = roster.data?.readiness;
  const offer =
    !roster.error &&
    missingOwner &&
    roster.data?.canBecomeOwner &&
    setup &&
    setup.actorId === readinessFor &&
    setup.projectId === projectId;
  const submission = roster.data?.submission;
  const hasRequestAccessCheck =
    startRequestId && setup && setup.actorId === readinessFor && setup.projectId === projectId;
  const access = hasRequestAccessCheck
    ? setup.actions?.queueBuild
    : submission && submission.actorId === submissionFor && submission.projectId === projectId
      ? submission.access
      : undefined;
  const requestAccess = access && roster.data?.requestAccess;
  const permissions = [
    requestAccess?.steer === "role_required" && gt`Steer work`,
    requestAccess?.approve === "role_required" && gt`Approve decisions`,
  ]
    .filter(Boolean)
    .join(", ");
  const unavailable =
    requestAccess?.steer === "unavailable" || requestAccess?.approve === "unavailable";
  const warn =
    (hasRequestAccessCheck || submissionFor) &&
    !roster.error &&
    (access !== "allowed" || permissions || unavailable);
  if (!roster.error && !missingOwner && !showSetup && !warn) return null;
  return (
    <div
      className={
        showSetup
          ? "mb-3 border-b pb-2 text-xs max-sm:-mx-1.5 [&>*+*]:mt-2"
          : "flex max-h-[40vh] max-w-full shrink-0 flex-wrap items-start gap-2 overflow-auto border-b px-3 py-1.5 text-xs has-[>details]:block has-[>details]:space-y-2"
      }
    >
      {offer && (
        <BecomeOwner
          key={JSON.stringify(["claim", environmentId, projectId, readinessFor])}
          environmentId={environmentId}
          setup={setup}
          title={projectTitle ?? projectId}
          refresh={() => {
            roster.refresh();
            refreshTeam?.();
          }}
        />
      )}
      {(roster.error || (missingOwner && !offer)) && (
        <div
          role="status"
          className="flex min-w-0 basis-full flex-wrap items-center gap-2 text-warning"
        >
          {denied ? (
            gt`Refresh members. If access is still blocked, ask a project owner to check Read requests in Role Policies.`
          ) : roster.error ? (
            <>
              {gt`Membership unavailable.`}
              <Link
                {...factoryLocation(environmentId, projectId, "team")}
                className="underline"
              >{gt`Team`}</Link>
            </>
          ) : (
            <OwnerAssignment
              environmentId={environmentId}
              projectId={projectId}
              source={refreshTeam ? "team" : inChat ? "chat" : "workspace"}
            />
          )}
        </div>
      )}
      {warn && (
        <p role="status" className="min-w-0 basis-full text-warning wrap-anywhere">
          {permissions || (access === "role_required" && !unavailable) ? (
            <>
              {permissions ? (
                <>
                  {gt`To start a request, you need ${{ permissions }}.`}{" "}
                  <Link
                    {...factoryLocation(environmentId, projectId, "team")}
                    hash="factory-request-permissions"
                    {...(submissionFor ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                    className="inline-block max-w-full underline"
                  >
                    {gt`Team`} → {gt`Role Policies`}
                  </Link>
                  {owner && !viewerOwns && <> · {memberDisplayName(owner) && gt`Project owner`}</>}
                </>
              ) : viewerOwns ? (
                gt`You can draft a brief. To submit it, give yourself submission access in Team → Role Policies.`
              ) : owner ? (
                gt`You can draft a brief. Ask a project owner for permission to submit work.`
              ) : (
                gt`You can draft a brief but cannot submit it yet.`
              )}{" "}
              {owner && !viewerOwns && <strong>{memberNameWithId(owner, gt)}</strong>}
            </>
          ) : access === "read_only" ? (
            gt`This is a read-only connection. Ask the administrator for permission to operate.`
          ) : roster.isPending ? (
            gt`Checking project access…`
          ) : (
            gt`Permission check unavailable. Refresh or contact the server administrator.`
          )}
        </p>
      )}
      <Button
        size={showSetup && !inChat ? "icon-sm" : "xs"}
        variant={showSetup && !inChat ? "ghost" : "outline"}
        aria-label={gt`Refresh members`}
        title={gt`Refresh members`}
        className="order-last float-right"
        disabled={roster.isPending}
        onClick={roster.refresh}
      >
        {showSetup && !inChat ? <RefreshCwIcon /> : gt`Refresh members`}
      </Button>
      {showSetup &&
        readinessFor &&
        !roster.error &&
        (roster.isPending && !setup ? (
          <span role="status">{gt`Checking project access…`}</span>
        ) : setup && setup.actorId === readinessFor && setup.projectId === projectId ? (
          <ProjectSetup
            key={JSON.stringify([environmentId, projectId, readinessFor])}
            environmentId={environmentId}
            setup={setup}
            roster={roster.data}
            refreshing={roster.isPending}
            startRequestId={warn ? undefined : startRequestId}
            refresh={roster.refresh}
          />
        ) : (
          <span role="status">{gt`Project setup unavailable. Refresh or check the server version.`}</span>
        ))}
    </div>
  );
}

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;

interface SetupProps {
  environmentId: EnvironmentId;
  setup: Setup;
  refresh: (saved?: boolean) => void;
}

function WebVerifierSetup({
  environmentId,
  setup,
  refresh,
  owner,
}: SetupProps & { owner: boolean }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const canSetUp = useCanSetUpComputer(environmentId);
  const { projectId } = setup;
  const recipe = offeredWebRecipe(setup);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const serverAdmin = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  if (!setup.webVerifier)
    return (
      <div className="space-y-1">
        <p>{gt`Web checks are off. Builds that need them are on hold.`}</p>
        {setup.webChecksOptIn && !setup.webChecksCommand && canSetUp && owner ? (
          <Button
            size="xs"
            onClick={() => openComputerSetup({ environmentId, projectId, onClose: refresh })}
          >{gt`Computer setup`}</Button>
        ) : (
          <EnableWebChecks setup={setup} serverAdmin={serverAdmin} />
        )}
      </div>
    );
  const problem =
    setup.browserReady === false || setup.webToolProblem ? (
      <div className="space-y-1">
        {setup.webToolProblem ? (
          <WebToolProblem tool={setup.webToolProblem} />
        ) : (
          <p>{gt`A browser is needed on this computer before a web build can start.`}</p>
        )}
        {owner && canSetUp ? (
          <Button
            size="xs"
            onClick={() => openComputerSetup({ environmentId, projectId, onClose: refresh })}
          >{gt`Computer setup`}</Button>
        ) : (
          !setup.webToolProblem &&
          gt`Ask the project owner to install the browser in Computer setup.`
        )}
      </div>
    ) : null;
  if (owner && setup.webBindingUpdatedAtMs !== undefined) {
    if (setup.webBuild === "configured")
      return (
        <>
          {problem}
          <WebVerifierSettings environmentId={environmentId} setup={setup} refresh={refresh} />
        </>
      );
    if (
      setup.webBuild === "disabled" ||
      setup.webBuild === "review" ||
      setup.webBuild === "invalid"
    )
      return (
        <>
          {problem}
          <WebVerifierRepair
            key={setup.webBindingUpdatedAtMs}
            environmentId={environmentId}
            setup={setup}
            refresh={refresh}
          />
        </>
      );
  }
  if (problem) return problem;
  if (setup.webBuild !== "missing") {
    if (setup.webBuild === "configured")
      return (
        <>
          {gt`Configured`} {gt`Only a project owner can change the browser check settings.`}
          <PlainWebsiteProblem refusal={setup.plainSiteRefusal} />
        </>
      );
    const status = {
      disabled: gt`Ask a project owner to enable the browser check.`,
      review: (
        <>
          {gt`Ask a project owner to review and save the updated browser check settings.`}
          <WebReviewLink environmentId={environmentId} setup={setup} />
        </>
      ),
      invalid: gt`Ask a project owner to set a supported build command and an HTTP or HTTPS preview URL in the browser check.`,
      configured: gt`Configured`,
      unavailable: gt`Could not check the web preset. Refresh or contact the server administrator.`,
    };
    return status[setup.webBuild ?? "unavailable"];
  }
  if (!owner) return gt`Ask a project owner to configure the browser check for this project.`;
  if (!recipe)
    return (
      <>
        {noWebBuildMessage(setup.plainSiteRefusal, gt)}
        <Button size="xs" variant="outline" onClick={() => refresh()}>{gt`Refresh`}</Button>
      </>
    );
  const busy = status === "saving" || status === "saved";
  const enable = async () => {
    if (busy) return;
    setStatus("saving");
    let confirmed = false;
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
        enabled: true,
        expectedUpdatedAtMs: null,
        secretBindings: {},
        config: webPreset(recipe),
      });
      const saved = AsyncResult.isSuccess(result) && result.value.binding;
      confirmed =
        !!saved &&
        saved.projectId === projectId &&
        saved.pluginName === "factory.verifier.web" &&
        saved.enabled;
    } catch {
      // The write may have landed even if its reply was lost.
    }
    setStatus(confirmed ? "saved" : "failed");
    refresh(confirmed);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <TechnicalDetails>
        <code>factory.verifier.web</code> · <code>{recipe}</code>
      </TechnicalDetails>
      {recipe === PLAIN_SITE && (
        <div className="basis-full">
          <PlainWebsiteNote site={setup.plainSite} />
        </div>
      )}
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={enable}
      >{gt`Turn on the browser check`}</Button>
      {status === "saved" && <span role="status">{gt`Refreshing…`}</span>}
      {status === "failed" && (
        <span role="alert">{gt`Save unconfirmed. Refresh and check the connection before retrying.`}</span>
      )}
    </div>
  );
}

type CompactSetup = (step?: {
  id: string;
  label: string;
  responsible?: string | undefined;
}) => React.ReactNode;

function ProjectSetup({
  compact,
  environmentId,
  setup,
  refresh: reload,
  refreshing,
  roster,
  startRequestId,
  inChat = false,
}: SetupProps & {
  compact?: CompactSetup | undefined;
  refreshing?: boolean;
  roster: FactoryRolesListProjectMembersResult;
  startRequestId: string | undefined;
  /** In a request chat: shown only while unfinished setup blocks queueing, and never opened for the viewer. */
  inChat?: boolean;
}) {
  const submitter = roster.members.find(
    (m) => m.projectId === setup.projectId && m.actorId === roster.submitterId,
  );
  const projectOwner = roster.members.find(
    (m) => m.projectId === setup.projectId && m.roles.includes("owner"),
  );
  const gt = useGT();
  const onWindows =
    useEnvironment(environmentId)?.serverConfig?.environment.platform.os === "windows";
  const windowsNote = onWindows && (
    <p className="text-warning">
      {gt`Factory can't build on Windows yet. You can still chat with agents here. For builds, run Anduril on a Mac or Linux computer.`}
    </p>
  );
  const hash = useLocation({ select: (location) => location.hash });
  const access = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  const principal = access.error ? undefined : access.data?.principal;
  const roles =
    principal?.actorId === setup.actorId ? (principal.rolesByProject[setup.projectId] ?? []) : [];
  const owner = roles.includes("owner");
  const canSetBuilds = useAtomValue(connectionQueries.setBuilds.permissionAtom(environmentId));
  const canSaveConnection = useAtomValue(connectionQueries.save.permissionAtom(environmentId));
  // Whoever can maintain the server is the administrator: tell them what to set, not whom to ask.
  const serverAdmin = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canSetUp = useCanSetUpComputer(environmentId);
  const verifierUnavailable =
    !setup.webVerifier || !setup.webBuild || setup.webBuild === "unavailable";
  const verifierReadOnly =
    owner && !canSaveConnection && !verifierUnavailable && setup.webBuild !== "configured";
  const globalOperator = principal?.actorId === setup.actorId && principal.globalOperator;
  const author = globalOperator || isWorkflowAuthoringAdmin(roles);
  // Shared by the repository and workflow steps: guided setup hides the first once it is saved.
  const recommended = useRecommendedWorkflow(
    environmentId,
    setup.projectId,
    setup.actorId,
    author && setup.workflowVersion === null,
  );
  const pendingOwnership = !projectOwner && roster.canBecomeOwner;
  const confirmFirst = gt`Confirm ownership first.`;
  const assignOwner = projectOwner ? undefined : gt`Assign a project owner first.`;
  const panel = useRef<HTMLDetailsElement>(null);
  const activated = useRef<{ id: string; control: HTMLElement } | null>(null);
  const finished = useRef<{ id: string; control: HTMLElement; saved: boolean } | null>(null);
  const refresh = (saved?: boolean) => {
    if (saved !== undefined && activated.current) {
      finished.current = { ...activated.current, saved };
      activated.current = null;
    }
    reload();
  };
  const [showAll, setShowAll] = useState(false);
  const linked = [
    "factory-products",
    "factory-project-checks",
    "factory-phone-verifier",
    "factory-web-verifier",
    "factory-ios-verifier",
    "factory-android-verifier",
    "factory-execution",
    "factory-proof-storage",
    "factory-web-preview",
    "factory-preview-host",
    "factory-capacity",
    "factory-default-model",
    "factory-repository",
    "factory-submit-access",
  ].includes(hash);
  const guideOwner = owner && serverAdmin && !pendingOwnership && !inChat && !linked;
  const simplified = guideOwner && !showAll;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The asynchronous roster can mount after router hash scrolling.
  useEffect(() => {
    if (!panel.current) return;
    if (linked || pendingOwnership) panel.current.open = true;
    if (pendingOwnership) panel.current.scrollIntoView({ block: "nearest" });
    else if (linked) panel.current.querySelector("#" + hash)?.scrollIntoView({ block: "start" });
  }, [hash, linked, pendingOwnership]);
  const permissions = [
    [gt`Queue a build`, setup.actions?.queueBuild],
    [gt`Publish a preview`, setup.actions?.publishPreview],
    [gt`Open a pull request`, setup.actions?.openPr],
    [gt`Deliver a pull request`, setup.actions?.deliverPr],
  ] as const;
  const permissionStatus = {
    allowed: gt`Allowed`,
    read_only: gt`This is a read-only connection. Ask the administrator for permission to operate.`,
    role_required: pendingOwnership
      ? confirmFirst
      : (assignOwner ??
        (owner
          ? gt`Your roles don't include this yet. Grant it in Team → Role Policies.`
          : gt`Ask a project owner to grant this permission.`)),
    unavailable: gt`Permission check unavailable. Refresh or contact the server administrator.`,
  };
  const storageStatus = {
    protected: gt`Configured`,
    permissions: serverAdmin
      ? gt`Restrict the server state directory to its owner.`
      : gt`Ask the administrator to restrict the server state directory to its owner.`,
    inaccessible: serverAdmin
      ? gt`Restore a writable factory/evidence directory inside server state, without symbolic links.`
      : gt`Ask the administrator to restore a writable factory/evidence directory inside server state, without symbolic links.`,
    unavailable: serverAdmin
      ? gt`Check that the proof storage is private and writable.`
      : gt`Ask the administrator to verify that the proof storage is private and writable.`,
  };
  const previewStatus = {
    local: serverAdmin
      ? gt`Previews open only on the server. For remote access, set ANDURIL_FACTORY_WEB_PREVIEW_BASE_URL, then restart the server.`
      : gt`Previews open only on the server. For remote access, ask the administrator to configure ANDURIL_FACTORY_WEB_PREVIEW_BASE_URL.`,
    external: gt`External preview URL configured. Reachability was not tested.`,
    invalid: serverAdmin
      ? gt`Set ANDURIL_FACTORY_WEB_PREVIEW_BASE_URL to an HTTPS directory without a query or fragment, then restart the server.`
      : gt`Ask the administrator to set ANDURIL_FACTORY_WEB_PREVIEW_BASE_URL to an HTTPS directory without a query or fragment.`,
  };
  const workerStatus = {
    on_demand: gt`The local worker registers on the first build with free build slots. No need to add a worker.`,
    available: gt`A local build slot is available. This check does not reserve it.`,
    busy: gt`All local build slots are busy. Refresh after a build finishes.`,
    inactive: serverAdmin
      ? gt`Restore an active local worker with a headless build slot.`
      : gt`Ask the server administrator to restore an active local worker with a headless build slot.`,
    restricted: serverAdmin
      ? gt`Allow this project on the local worker.`
      : gt`Ask the server administrator to allow this project on the local worker.`,
    unavailable: gt`Could not check worker capacity. Refresh or contact the server administrator.`,
  };
  const providerStatus = {
    configured: gt`Configured`,
    unassigned: serverAdmin
      ? gt`Assign your project account in ANDURIL_FACTORY_MEMBER_PROVIDERS, then restart the server.`
      : gt`Ask the server administrator to assign your project account in ANDURIL_FACTORY_MEMBER_PROVIDERS.`,
    ambiguous: serverAdmin
      ? gt`Several providers match. Select one in ANDURIL_FACTORY_MEMBER_PROVIDERS, then restart the server.`
      : gt`Several providers match. Ask the server administrator to select one in ANDURIL_FACTORY_MEMBER_PROVIDERS.`,
    unsupported: serverAdmin
      ? gt`Connect a provider that supports the default model and full access in Settings → Providers.`
      : gt`Ask the server administrator to connect a provider that supports the default model and full access.`,
    unavailable: gt`Provider list unavailable. Refresh or contact the server administrator.`,
    checking: gt`Checking providers…`,
  };
  const pricing = setup.defaultPricing;
  const administrator = gt`Server administrator`;
  const ownerLabel = projectOwner ? memberNameWithId(projectOwner, gt) : gt`Unassigned`;
  const operator = gt`Global operator`;
  const ownerName = !projectOwner
    ? operator
    : memberDisplayName(projectOwner)
      ? ownerLabel
      : gt`Project owner`;
  const configured = gt`Configured`;
  const repositoryFix = setup.repositoryHistoryConflict
    ? gt`Ask the project owner to combine any changes and bring this computer and the shared branch up to date with each other. Then check again.`
    : setup.repositoryIssue === "origin"
      ? gt`Use a single origin push URL matching the repository.`
      : setup.repositoryIssue === "branch"
        ? gt`Choose a local base branch with a commit.`
        : undefined;
  const repositoryLink = (
    <Link
      {...factoryLocation(environmentId, setup.projectId)}
      hash="factory-repository"
      className="underline"
    >
      {gt`Review repository settings`}
    </Link>
  );
  const needsBuildRepository =
    setup.webVerifier &&
    setup.webBuild === "missing" &&
    !offeredWebRecipe(setup) &&
    !setup.plainSiteRefusal &&
    !setup.repository;
  const browserReady = setup.browserReady === undefined || setup.browserReady === true;
  const webReady =
    setup.webVerifier && browserReady && !setup.webToolProblem && setup.webBuild === "configured";
  const checks = projectChecks(roster);
  const commandsReady = checks.commandsReady && !setup.isolationProblem && !setup.webToolProblem;
  const offeredWebBuild =
    checks.web &&
    canSaveConnection &&
    setup.webVerifier &&
    browserReady &&
    setup.webBuild === "missing"
      ? offeredWebRecipe(setup)
      : undefined;
  const otherChecksReady =
    !!checks.choice && (!checks.other || commandsReady) && (!checks.phone || checks.phoneReady);
  const workflowChecks = otherChecksReady && (!checks.web || webReady);
  const products = (
    <ProjectProductsSetup
      environmentId={environmentId}
      roster={roster}
      refresh={refresh}
      webHold={hash === "factory-web-verifier" && checks.choice === "phone"}
      editable={owner && canSaveConnection}
    />
  );
  const settingsLink = (id: string, label: string) => (
    <Link
      {...factoryLocation(environmentId, setup.projectId, "board")}
      hash={id}
      className="underline"
    >
      {label}
    </Link>
  );
  const choosingPhone = hash === "factory-ios-verifier" || hash === "factory-android-verifier";
  const mobileRows =
    !pendingOwnership &&
    roster.mobileVerifiers &&
    (["ios", "android"] as const).map((platform) => {
      const hold = roster.mobileVerifiers?.[platform] ?? null;
      const result = roster.phoneChecks?.[platform];
      const command = setup.phoneChecksCommands?.[platform];
      const selected = hash === "factory-" + platform + "-verifier";
      if (checks.phone && !selected && !checks.phones.includes(platform)) return null;
      const serverHold = hold === "server" || hold === "unavailable";
      return (
        <div
          key={platform}
          id={`factory-${platform}-verifier`}
          className="grid min-w-0 basis-full gap-x-3 py-2 sm:grid-cols-[minmax(7rem,1fr)_3fr]"
        >
          <dt>{platform === "ios" ? gt`iOS` : gt`Android`}</dt>
          <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {hold && (
              <strong className="text-muted-foreground">
                {serverHold ? administrator : ownerName}
              </strong>
            )}
            {owner && canSaveConnection && hold !== "server" && hold !== "unavailable" ? (
              <MobileVerifierSettings
                environmentId={environmentId}
                projectId={setup.projectId}
                platform={platform}
                hold={hold}
                refresh={refresh}
                suggest={selected || checks.phone}
              />
            ) : hold === "server" && serverAdmin && command ? (
              <>
                <span className="basis-full">
                  {command.includes(" up ")
                    ? gt`Run this on the server computer. Restarting the background service stops running agent turns.`
                    : gt`Stop the server in its terminal, then run this command to turn on phone checks.`}
                </span>
                <div className="flex min-w-0 basis-full flex-wrap items-center gap-2 [&_code]:break-normal [&_code]:wrap-anywhere [&_code]:text-balance">
                  <WorkerCopy text={command} subject={platform === "ios" ? gt`iOS` : gt`Android`} />
                </div>
              </>
            ) : hold === "server" && serverAdmin ? (
              gt`Set this in the server environment, then restart the server.`
            ) : hold && !serverHold && assignOwner ? (
              assignOwner
            ) : hold ? (
              mobileVerifierFix(platform, hold, gt)
            ) : (
              configured
            )}
            {owner &&
              canSaveConnection &&
              serverHold &&
              setup.mobileVerifierBindings?.includes(platform) && (
                <MobileVerifierSettings
                  environmentId={environmentId}
                  projectId={setup.projectId}
                  platform={platform}
                  hold={hold}
                  refresh={refresh}
                />
              )}
            {hold === "server" && !command && (
              <code>
                {(setup.webVerifierDisabledBy === "all" ||
                  setup.webVerifierDisabledBy === "both") &&
                  "ANDURIL_FACTORY_VERIFIERS_ENABLED=1 · "}
                ANDURIL_FACTORY_{platform.toUpperCase()}_VERIFIER=1
              </code>
            )}
            <span className="basis-full text-muted-foreground">
              {result === null
                ? gt`Passed`
                : result !== undefined
                  ? phoneCheckMessage(result, gt)
                  : platform === "ios"
                    ? gt`Simulator · Not checked`
                    : gt`Emulator · Not checked`}
            </span>
          </dd>
        </div>
      );
    });
  const required = [
    {
      id: "factory-repository",
      label: gt`Project folder and branch`,
      why: gt`The code Factory changes, and the branch each change starts from.`,
      blocksQueue: true,
      ready: setup.repository,
      responsible: setup.repositoryManaged ? administrator : undefined,
      detail: owner ? (
        <>
          {(setup.repositoryManaged || setup.repositoryHistoryConflict) && repositoryFix}
          <RepositorySetup
            environmentId={environmentId}
            projectId={setup.projectId}
            actorId={setup.actorId}
            canManage={owner}
            requiredChecks={checks.other}
            simplified={simplified && !setup.repository}
            refresh={refresh}
            webBuildCommand={offeredWebBuild}
            plainSite={setup.plainSite}
            publishWorkflow={
              author &&
              setup.workflowVersion === null &&
              otherChecksReady &&
              !recommended.pending &&
              (!checks.web || webReady || !!offeredWebBuild)
                ? recommended.publish
                : undefined
            }
          />
        </>
      ) : setup.repository ? (
        configured
      ) : repositoryFix ? (
        repositoryFix
      ) : !setup.repositoryManaged ? (
        (assignOwner ??
        gt`Ask a project owner to confirm the repository and base branch on the Board.`)
      ) : (
        <>
          <code>ANDURIL_FACTORY_PROJECT_REPOS_JSON</code>{" "}
          {gt`Set repoPath to the absolute path to the repository root and check baseBranch.`}
        </>
      ),
    },
    {
      id: "factory-worktree",
      label: gt`Folder for build copies`,
      why: gt`Each build works on its own copy of the code in this folder, so your own checkout is never touched.`,
      blocksQueue: true,
      ready: setup.worktree,
      needs: setup.repository,
      responsible: setup.repositoryManaged ? administrator : undefined,
      detail: setup.worktree ? (
        configured
      ) : owner && !setup.repositoryManaged ? (
        repositoryLink
      ) : !setup.repositoryManaged ? (
        (assignOwner ??
        gt`Ask a project owner to confirm the worktree directory in the repository settings.`)
      ) : (
        <>
          <code>ANDURIL_FACTORY_WORKTREE_ROOT</code>{" "}
          {gt`Use an absolute path to a dedicated directory outside the repository.`}{" "}
          {gt`The worktreeRoot setting in ANDURIL_FACTORY_PROJECT_REPOS_JSON takes precedence over the server default.`}
        </>
      ),
    },
    ...(!checks.choice
      ? [
          {
            id: "factory-products",
            label: gt`Project type`,
            why: gt`This decides which checks to set up. Existing requests stay the same.`,
            ready: false,
            detail: products,
          },
        ]
      : []),
    ...(checks.other
      ? [
          {
            id: "factory-project-checks",
            label: gt`Project checks`,
            why: gt`Factory runs the project’s commands. A person judges the criteria.`,
            blocksQueue: true,
            ready: commandsReady,
            needs: setup.repository,
            detail: checks.phones.length ? (
              <p>{gt`Choose Phone app or Both, or turn off phone verification first.`}</p>
            ) : setup.isolationProblem ? (
              <p role="status">{setup.isolationProblem}</p>
            ) : setup.webToolProblem ? (
              <WebToolProblem tool={setup.webToolProblem} />
            ) : owner ? (
              <RequiredProjectChecks
                environmentId={environmentId}
                projectId={setup.projectId}
                refresh={refresh}
              />
            ) : checks.commandsReady ? (
              configured
            ) : (
              gt`Ask a project owner to choose a project command.`
            ),
          },
        ]
      : []),
    ...(checks.phone
      ? [
          {
            id: "factory-phone-verifier",
            label: gt`Phone check`,
            why: gt`Set up iOS, Android, or both for the apps you build.`,
            ready: checks.phoneReady,
            blocksQueue: true,
            detail: (
              <>
                {!choosingPhone && (
                  <span className="basis-full">
                    {checks.phoneReady
                      ? gt`Passed`
                      : checks.phoneConfigured &&
                          checks.phones.some((os) => roster.phoneChecks?.[os] === undefined)
                        ? gt`Phone settings checked. The tools and device on this computer have not been checked.`
                        : gt`Finish setting up your phone checks below.`}
                  </span>
                )}
                <dl className="min-w-0 basis-full">{mobileRows}</dl>
                {(["ios", "android"] as const)
                  .filter(
                    (os) => !checks.phones.includes(os) && hash !== "factory-" + os + "-verifier",
                  )
                  .map((os) => (
                    <span key={os}>
                      {settingsLink(
                        "factory-" + os + "-verifier",
                        os === "ios" ? gt`iOS settings` : gt`Android settings`,
                      )}
                    </span>
                  ))}
              </>
            ),
          },
        ]
      : []),
    {
      id: "factory-web-verifier",
      label: gt`Browser check`,
      why: gt`Factory builds the app and opens it in a browser to check each change before you see it.`,
      blocksQueue: true,
      needs: !needsBuildRepository,
      ready: webReady,
      responsible:
        verifierUnavailable || verifierReadOnly || (needsBuildRepository && setup.repositoryManaged)
          ? administrator
          : undefined,
      detail:
        setup.browserReady === null ? (
          <span role="status">{gt`Checking the browser…`}</span>
        ) : verifierReadOnly ? (
          <>
            {permissionStatus.read_only}
            {setup.webBuild === "review" && (
              <WebReviewLink environmentId={environmentId} setup={setup} />
            )}
          </>
        ) : assignOwner && !verifierUnavailable && setup.webBuild !== "configured" ? (
          assignOwner
        ) : needsBuildRepository ? (
          repositoryLink
        ) : (
          <WebVerifierSetup
            key={setup.webBuild}
            owner={owner && canSaveConnection}
            environmentId={environmentId}
            setup={setup}
            refresh={refresh}
          />
        ),
    },
    {
      id: "factory-workflow",
      label: gt`Default workflow`,
      why: gt`The steps every request follows, from plan to build to review.`,
      blocksQueue: true,
      ready: typeof setup.workflowVersion === "number",
      needs: workflowChecks || (checks.web && verifierUnavailable),
      detail: (
        <>
          {typeof setup.workflowVersion === "number" ? (
            <code>factory.intake.triage v{setup.workflowVersion}</code>
          ) : setup.workflowVersion === null ? (
            author ? null : (
              (assignOwner ?? gt`Ask a project owner to publish the recommended workflow.`)
            )
          ) : (
            gt`Could not check the published workflow. Refresh or contact the server administrator.`
          )}
          {setup.workflowVersion === null && checks.choice === "both" && (
            <>
              {!webReady && settingsLink("factory-web-verifier", gt`Finish the browser check`)}
              {!checks.phoneReady &&
                settingsLink("factory-phone-verifier", gt`Finish the phone check`)}
            </>
          )}
          {author && workflowChecks && setup.workflowVersion === null && (
            <PublishRecommendedWorkflow
              workflow={recommended}
              onPublished={() => refresh(true)}
              onFailed={() => refresh(false)}
            />
          )}
          {author && (
            <Link
              {...factoryLocation(environmentId, setup.projectId, "designer")}
              hash="factory-default-workflow"
              className="underline"
            >
              {setup.workflowVersion !== null
                ? gt`Designer`
                : workflowChecks
                  ? gt`Customize workflow`
                  : gt`Publish the recommended workflow in Designer`}
            </Link>
          )}
        </>
      ),
    },
    {
      id: "factory-capacity",
      label: gt`Machine to run builds`,
      why: gt`A computer with a free slot that runs the builds.`,
      // On one machine the coordinator enrolls itself with free headless slots at the first build.
      ready:
        !onWindows &&
        !setup.isolationProblem &&
        (setup.localWorker === "available" || setup.localWorker === "on_demand"),
      waiting:
        setup.localWorker === "busy" && !onWindows ? gt`Waiting for a build slot` : undefined,
      responsible: setup.localWorker === "busy" && !onWindows ? gt`Waiting` : administrator,
      detail: onWindows ? (
        gt`Builds need a Mac or Linux computer.`
      ) : (
        <>
          {setup.isolationProblem ?? workerStatus[setup.localWorker ?? "unavailable"]}
          {(owner || globalOperator || roles.includes("operator")) && (
            <Link
              {...factoryLocation(environmentId, setup.projectId, "connections")}
              hash="factory-workers"
              className="underline"
            >
              {setup.localWorker === "on_demand" ? gt`Workers for remote checks` : gt`Workers`}
            </Link>
          )}
        </>
      ),
    },
    {
      id: "factory-provider",
      label: gt`Your AI provider account`,
      why: gt`The AI account your builds run on and charge.`,
      ready: setup.defaultProvider === "configured",
      responsible: setup.defaultProvider === "checking" ? gt`Waiting` : administrator,
      detail:
        canSetUp && setup.defaultProvider === "unsupported" ? (
          <ConnectAiAccount
            environmentId={environmentId}
            projectId={setup.projectId}
            onClose={refresh}
          />
        ) : (
          <>
            {providerStatus[setup.defaultProvider ?? "unavailable"]}
            {serverAdmin &&
              setup.defaultProvider !== "configured" &&
              setup.defaultProvider !== "checking" && (
                <>
                  {" "}
                  <Link
                    to="/settings/providers"
                    search={{ environmentId }}
                    className="text-info underline"
                  >{gt`Enable a provider in Settings`}</Link>
                </>
              )}
          </>
        ),
    },
    {
      id: "factory-default-model",
      label: gt`Default model`,
      why: gt`The AI model that writes the code for each build.`,
      ready: !!pricing,
      detail:
        owner && !canSaveConnection ? (
          permissionStatus.read_only
        ) : !owner && !pricing && assignOwner ? (
          assignOwner
        ) : (
          <DefaultModelSetup
            environmentId={environmentId}
            setup={setup}
            owner={owner}
            refresh={refresh}
          />
        ),
    },
    {
      id: "factory-owner",
      label: gt`Project owner`,
      why: gt`The person who sets up this project and decides who can do what.`,
      blocksQueue: true,
      ready: !!projectOwner,
      responsible: roster.canBecomeOwner ? setup.actorId : operator,
      detail: ownerLabel,
    },
    {
      id: "factory-submit-access",
      label: gt`Someone can submit work`,
      why: gt`At least one person must be allowed to send requests to Factory.`,
      blocksQueue: true,
      ready: !!submitter,
      detail: (
        <>
          {submitter ? (
            <span>
              {submitter.actorId === projectOwner?.actorId ? ownerName : memberName(submitter, gt)}
            </span>
          ) : roster.submitterId === null ? (
            owner && !pendingOwnership && !assignOwner ? (
              gt`No one can submit work yet.`
            ) : (
              permissionStatus.role_required
            )
          ) : (
            gt`Permission check unavailable. Refresh or contact the server administrator.`
          )}
          {!owner && setup.actions?.queueBuild === "role_required" && projectOwner && submitter && (
            <span>
              {gt`Ask a project owner to grant this permission.`}{" "}
              {submitter.actorId !== projectOwner.actorId && ownerName}
            </span>
          )}
          {(owner || setup.actions?.queueBuild === "role_required") && (
            <Link
              {...factoryLocation(environmentId, setup.projectId, "team")}
              hash="factory-submit-access"
              className="underline"
            >
              {owner ? (
                gt`Review PM submission access`
              ) : (
                <>
                  {gt`Team`} → {gt`Role Policies`}
                </>
              )}
            </Link>
          )}
        </>
      ),
    },
    {
      id: "factory-execution",
      label: gt`Build switch`,
      why: gt`When builds are on, AI agents run and edit code in this project's working copies. Turning them off stops new builds and checks, and refuses further messages from people, agents and scheduled tasks in chats that belong to this project's Factory work. A chat's or a workflow's first turn still runs. Work that already started may finish.`,
      ready: setup.execution,
      responsible:
        setup.executionPinned ||
        setup.executionUnreadable ||
        (!setup.executionServerAllowed && !serverAdmin)
          ? administrator
          : undefined,
      detail:
        (owner || serverAdmin) &&
        !canSetBuilds &&
        !setup.executionPinned &&
        !setup.executionUnreadable ? (
          permissionStatus.read_only
        ) : !owner && !setup.execution && !setup.executionPinned && assignOwner ? (
          assignOwner
        ) : (
          <BuildsSetup
            environmentId={environmentId}
            setup={setup}
            owner={owner}
            serverAdmin={serverAdmin}
            refresh={refresh}
          />
        ),
    },
    {
      id: "factory-proof-storage",
      label: gt`Storage for build results`,
      why: gt`Where Factory keeps the screenshots and logs that show each build worked.`,
      ready: setup.proofStorage === "protected",
      responsible: administrator,
      detail: storageStatus[setup.proofStorage ?? "unavailable"],
    },
  ].filter(
    ({ id }) =>
      (checks.web || id !== "factory-web-verifier") &&
      !(onWindows && id === "factory-proof-storage"),
  );
  const previewSteps = [
    {
      id: "factory-web-preview",
      label: gt`Folder for app previews`,
      why: gt`Where Factory puts each build's app so you can try it.`,
      ready: setup.webPreview,
      responsible: administrator,
      detail: setup.webPreview ? (
        configured
      ) : (
        <>
          <code>ANDURIL_FACTORY_WEB_PREVIEW_DIR</code>{" "}
          {serverAdmin
            ? gt`Set it to a directory the server can write to, then restart the server. Check the path for files or broken links.`
            : gt`Ask the server administrator to choose a directory the server can write to. Check the path for files or broken links.`}
        </>
      ),
    },
    {
      id: "factory-preview-host",
      label: gt`Preview web address`,
      why: gt`The address you open to try a build's app.`,
      ready: setup.previewHost === "local" || setup.previewHost === "external",
      responsible: administrator,
      detail: setup.previewHost
        ? previewStatus[setup.previewHost]
        : gt`Project setup unavailable. Refresh or check the server version.`,
    },
  ];
  const remaining = required.filter((item) => !item.ready);
  const lastWait = remaining.length === 1 && remaining[0]?.waiting;
  const nextStep =
    owner &&
    !pendingOwnership &&
    remaining.find((item) => !item.responsible && !item.waiting && item.needs !== false);
  const guided = simplified && !!nextStep;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consume only the refresh requested by this save. Disabling its button can leave focus on the document.
  useEffect(() => {
    if (!finished.current || refreshing) return;
    const { control, saved, id } = finished.current;
    finished.current = null;
    if (
      !panel.current?.open ||
      (document.activeElement !== document.body && document.activeElement !== control)
    )
      return;
    if (!saved || !required.some((item) => item.id === id && item.ready)) {
      control.focus();
      return;
    }
    const request =
      !remaining.length && startRequestId
        ? document
            .getElementById(startRequestId)
            ?.querySelector<HTMLButtonElement>("button:enabled")
        : null;
    (request || panel.current.querySelector<HTMLElement>(guided ? "h3" : "summary"))?.focus();
  });
  const manages = owner || globalOperator;
  const startable =
    !manages &&
    remaining.length === 0 &&
    !!startRequestId &&
    setup.actions?.queueBuild === "allowed";
  const finishers = manages
    ? []
    : [
        ...new Set(
          remaining.filter((item) => !item.waiting).map((i) => i.responsible ?? ownerName),
        ),
      ];
  const opensForOwner = !!nextStep;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opens the native details once for an owner with a step to take.
  useEffect(() => {
    if (!inChat && opensForOwner && panel.current) panel.current.open = true;
  }, [opensForOwner, inChat]);
  const nothingLeft = simplified && remaining.every((item) => item.waiting);
  const wasGuided = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Closes the native details after the last guided step, instead of unfolding every setting.
  useEffect(() => {
    if (nothingLeft && wasGuided.current && panel.current) panel.current.open = false;
    wasGuided.current = guided;
  }, [guided, nothingLeft]);
  const optional = [
    [gt`Pull requests (optional)`, setup.pullRequests, "ANDURIL_FACTORY_GITHUB_PR_ENABLED=1"],
    [
      gt`Pull request destination (optional)`,
      setup.pullRequestTarget,
      "ANDURIL_FACTORY_PROJECT_REPOS_JSON · repo = owner/repository",
    ],
  ] as const;
  if (compact) {
    if (!projectOwner)
      return compact({ id: "", label: gt`Ask a global operator to assign a project owner.` });
    const step = nextStep || remaining.find((item) => !item.waiting) || remaining[0];
    if (step)
      return compact({
        id: step.id,
        label: step.label,
        responsible: step.responsible ?? (!owner ? gt`Project owner` : undefined),
      });
    if (
      setup.actions?.queueBuild === "role_required" ||
      roster.requestAccess?.steer === "role_required" ||
      roster.requestAccess?.approve === "role_required"
    )
      return compact({
        id: "",
        label: gt`You can draft a brief. Ask a project owner for permission to submit work.`,
      });
    return compact();
  }
  if (inChat && (!projectOwner || remaining.every((item) => item.waiting))) return null;
  const checklist = (
    <details
      ref={panel}
      // A build never starts on Windows, so New request must not promise that.
      data-setup-required={remaining.length && !inChat ? (onWindows ? "windows" : "") : undefined}
      className="group/setup leading-5 wrap-anywhere"
    >
      <summary className="cursor-pointer font-medium">
        {remaining.length === 0 && !startable && <>{gt`Ready to build`} · </>}
        {startable && <>{gt`Ready to start a request`} · </>}
        <span className={startable ? "font-normal text-muted-foreground" : undefined}>
          {gt`Project setup`}
        </span>{" "}
        <span className="text-muted-foreground">
          <span>
            {required.length - remaining.length}/{required.length}
          </span>
          {lastWait ? (
            <> · {lastWait}</>
          ) : nextStep && !inChat ? (
            <span className={guided ? "group-open/setup:hidden" : undefined}>
              {" "}
              · {gt`Next: ${{ step: nextStep.label }}`}
            </span>
          ) : (
            finishers.length > 0 && <> · {gt`Waiting on ${{ people: finishers.join(", ") }}`}</>
          )}
        </span>
      </summary>
      {guideOwner && nextStep && (
        <div className="clear-both flex items-center justify-between gap-2 pt-2">
          {guided ? (
            <h3 tabIndex={-1} className="text-sm font-semibold">
              {nextStep.label}
            </h3>
          ) : (
            <span />
          )}
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            {showAll ? gt`Show less` : gt`Show all`}
          </Button>
        </div>
      )}
      <p hidden={guided} className="clear-both my-1 text-muted-foreground">
        {serverAdmin
          ? gt`This checks configuration without running a build. Restart the server after changing server settings.`
          : gt`This checks configuration without running a build. Ask the server administrator to restart the server after changing server settings.`}
      </p>
      {checks.choice && (
        <div id="factory-products" className="flex flex-wrap items-center gap-2 py-1">
          <strong>{gt`Project type`}</strong>
          {products}
        </div>
      )}
      <h3 hidden={guided} className="mt-2 font-medium">{gt`Required`}</h3>
      <dl className={guided ? undefined : "divide-y"}>
        {required.map((item) => {
          const { id, label, why, ready, detail, responsible, waiting } = item;
          return (
            <div
              key={label}
              id={id}
              onClickCapture={(event) => {
                const control =
                  event.target instanceof Element &&
                  event.target.closest<HTMLElement>("button,[role=switch]");
                if (guided && control) {
                  activated.current = { id, control };
                }
              }}
              className={
                guided
                  ? item === nextStep
                    ? "grid gap-y-1 pb-3"
                    : "hidden"
                  : "grid gap-x-3 py-2 sm:grid-cols-[minmax(9rem,1fr)_3fr]"
              }
            >
              <dt className={guided ? "sr-only" : "flex items-start gap-1.5 font-medium"}>
                {guided ? null : ready ? (
                  <CheckIcon
                    className="mt-1 size-3 shrink-0 text-success"
                    aria-label={configured}
                  />
                ) : waiting ? (
                  <ClockIcon className="mt-1 size-3 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <CircleIcon
                    className="mt-1 size-3 shrink-0 text-warning"
                    aria-label={gt`Setup required`}
                  />
                )}
                {label}
              </dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="basis-full text-muted-foreground">{why}</span>
                {!guided && !ready && id !== "factory-phone-verifier" && (
                  <strong className="text-muted-foreground">{responsible ?? ownerName}</strong>
                )}
                {pendingOwnership && !ready && !responsible ? confirmFirst : detail}
              </dd>
            </div>
          );
        })}
      </dl>
      {startRequestId &&
        setup.actions?.queueBuild === "allowed" &&
        required.every((item) => item.ready) && (
          <StartFactoryRequestLink startRequestId={startRequestId} />
        )}
      <div hidden={guided}>
        <h3 className="mt-2 font-medium">{gt`Optional`}</h3>
        <dl className="divide-y">
          {checks.web &&
            previewSteps.map(({ id, label, why, ready, detail, responsible }) => (
              <div
                key={id}
                id={id}
                className="grid gap-x-3 py-2 sm:grid-cols-[minmax(9rem,1fr)_3fr]"
              >
                <dt className="font-medium">{label}</dt>
                <dd className="min-w-0">
                  <p className="text-muted-foreground">{why}</p>
                  {!ready && <strong>{responsible} </strong>}
                  {detail}
                </dd>
              </div>
            ))}
          {!checks.phone && (!checks.other || checks.phones.length > 0) && mobileRows}
          {optional.map(([label, enabled, fix]) => (
            <div key={fix} className="flex flex-wrap justify-between gap-x-3 py-1">
              <dt>{label}</dt>
              <dd>
                {enabled ? (
                  configured
                ) : (
                  <>
                    {administrator} · <code>{fix}</code>
                  </>
                )}
              </dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 font-medium">{gt`Your project permissions`}</p>
        <p className="text-muted-foreground">{gt`Individual requests can require further approval. GitHub access was not tested.`}</p>
        <dl className="divide-y">
          {permissions.map(([label, status]) => (
            <div key={label} className="flex flex-wrap justify-between gap-x-3 py-1">
              <dt>{label}</dt>
              <dd>{permissionStatus[status ?? "unavailable"]}</dd>
            </div>
          ))}
        </dl>
      </div>
    </details>
  );
  if (!inChat)
    return (
      <>
        {windowsNote}
        {checklist}
        {roster.idleBuilder && (
          <IdleBuilderNotice
            environmentId={environmentId}
            projectId={setup.projectId}
            computer={roster.idleBuilder}
          />
        )}
        {setup.repository && setup.localRepository && (
          <p className="text-muted-foreground">{gt`After approval, choose “Add to my project” to update this folder.`}</p>
        )}
      </>
    );
  const missing = remaining.find((item) => !item.waiting);
  return (
    <div className="max-h-[40vh] min-w-0 basis-full overflow-auto text-xs">
      {windowsNote}
      <p role="status" className="text-warning">
        {remaining.some((item) => item.blocksQueue)
          ? gt`Work can't be queued until setup is finished.`
          : gt`You can queue work, but builds won't complete until setup is finished.`}
      </p>
      {missing && (
        <a
          className="underline"
          href={"#" + missing.id}
          onClick={(event) => {
            event.preventDefault();
            if (!panel.current) return;
            panel.current.open = true;
            panel.current.querySelector("#" + missing.id)?.scrollIntoView({ block: "nearest" });
          }}
        >{gt`Next: ${{ step: missing.label }}`}</a>
      )}
      {checklist}
    </div>
  );
}

/** The setup checklist in a request chat, so a member learns what blocks queueing before writing a brief. */
export function ChatProjectSetup({
  compact,
  environmentId,
  projectId,
  actorId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  actorId: SteeringAuthorId;
  compact?: CompactSetup | undefined;
}) {
  const gt = useGT();
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({
      environmentId,
      input: { projectId, readinessFor: actorId },
    }),
  );
  const setup = roster.error ? undefined : roster.data?.readiness;
  if (!roster.data || !setup || setup.actorId !== actorId || setup.projectId !== projectId)
    return compact
      ? compact({
          id: "",
          label: roster.isPending
            ? gt`Checking project access…`
            : gt`Project setup unavailable. Refresh or check the server version.`,
        })
      : null;
  return (
    <ProjectSetup
      compact={compact}
      key={JSON.stringify([environmentId, projectId, actorId])}
      environmentId={environmentId}
      setup={setup}
      roster={roster.data}
      startRequestId={undefined}
      refresh={roster.refresh}
      inChat
    />
  );
}

export function JoinFactoryLink({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  return (
    <Link
      to="/settings/access"
      search={{ machine: environmentId }}
      hash="factory-join"
      className="underline"
    >
      {gt`Join a Factory project`}
    </Link>
  );
}

function ClaimFirstOwner({
  environmentId,
  projectId,
  desktopHost,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  desktopHost: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const identity = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId, input: {} }),
  );
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const claim = async () => {
    if (status === "saving") return;
    setStatus("saving");
    try {
      const result = await setFactoryProjectRole(registry, environmentId, {
        projectId,
        actorId: SteeringAuthorId.make("owner"),
        role: "owner",
        becomeOwner: true,
      });
      setStatus(
        AsyncResult.isSuccess(result) && result.value.member.roles.includes("owner")
          ? "idle"
          : "failed",
      );
    } catch {
      setStatus("failed");
    }
    identity.refresh();
  };
  return (
    <>
      {desktopHost
        ? gt`Factory has no owner yet. You opened Anduril in the desktop app that runs this server, so you can take ownership. You become the owner of this project and an administrator of this server who can manage every project on it.`
        : gt`Factory has no owner yet. This browser signed in with a link made on the computer running this server, so you can take ownership. You become the owner of this project and an administrator of this server who can manage every project on it.`}
      <span className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="compact" disabled={status === "saving"} onClick={claim}>
          {gt`Become the first owner of this project`}
        </Button>
        {status === "failed" && (
          <span role="alert">{gt`Change unconfirmed. Refresh members before retrying.`}</span>
        )}
      </span>
    </>
  );
}

export function FactoryAccessIssue({
  environmentId,
  projectId,
  chat,
  failure,
  fallback,
}: {
  environmentId: EnvironmentId;
  projectId?: ProjectId;
  chat?: { projectId: ProjectId; requestId: FactoryRequestId };
  failure: unknown;
  fallback: string;
}) {
  const gt = useGT();
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  if (!isRolesError(failure) || failure.reason !== "not_found") return fallback;
  if (readOnly || failure.signInRequired)
    return (
      <>
        {readOnly
          ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
          : gt`Sign in with SSO to check your project access.`}{" "}
        {chat && (
          <Link
            {...factoryLocation(environmentId, chat.projectId, "board", chat.requestId)}
            className="underline"
          >
            {gt`Open Factory workspace`}
          </Link>
        )}
      </>
    );
  const desktopHost = failure.initialOwnerOnDesktopHost === true;
  const claimProject = projectId ?? chat?.projectId;
  if (failure.initialOwnerRequired && failure.initialOwnerClaim && claimProject)
    return (
      <ClaimFirstOwner
        environmentId={environmentId}
        projectId={claimProject}
        desktopHost={desktopHost}
      />
    );
  return failure.initialOwnerRequired ? (
    failure.initialOwnerRefused ? (
      desktopHost ? (
        gt`The server refused ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT because it names a shared sign-in, not a person. Set it to the first owner’s identity provider subject, or remove it, restart the desktop app and open this project there.`
      ) : (
        gt`The server refused ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT because it names a shared sign-in, not a person. Ask the server administrator to set it to the first owner’s identity provider subject, or to remove it and open Factory from the server’s startup link, then restart the server.`
      )
    ) : desktopHost ? (
      gt`Factory has no owner yet. To take ownership, open this project in the Anduril desktop app on the computer running this server.`
    ) : failure.initialOwnerPairable ? (
      gt`Factory has no owner yet. To take ownership, run ${{ command: `${APP_CLI_NAME} pair --first-owner` }} on the computer running this server, then open the link it prints in this browser.`
    ) : failure.initialOwnerSetup === "identity_provider" ? (
      gt`Factory has no owner yet. This server signs people in with an identity provider, so ask the server administrator to name the first owner in ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT and restart the server.`
    ) : failure.initialOwnerSetup === "initial_owner" ? (
      gt`Factory has no owner yet, although this server's ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT setting names one. Ask the server administrator to restart the server so the setting takes effect, or to remove it and run ${{ command: `${APP_CLI_NAME} pair --first-owner` }} instead.`
    ) : (
      gt`Factory has no owner yet. Ask the server administrator to run ${{ command: `${APP_CLI_NAME} pair --first-owner` }} on the computer running this server. If this server can't use that link, the command says what to do instead.`
    )
  ) : (
    <>
      {gt`Ask a project owner for an invitation. Find your invitation ID in Settings → Access.`}{" "}
      <JoinFactoryLink environmentId={environmentId} />
      <span className="mt-3 block">
        {gt`If this is your server and you lost access, run this command on the computer running the server.`}
        <code className="mt-1 block select-all text-xs">{APP_CLI_NAME} pair --recover-owner</code>
      </span>
    </>
  );
}

export function FactoryEntry({
  environmentId,
  projectId,
  requestId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
}) {
  const gt = useGT();
  const roles = useResolvedFactoryProjectRoles({ environmentId, projectId, forAuthoring: true });
  const identity = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId, input: {} }),
  );
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, requestId));
  const request = isFactoryRoot(thread, environmentId, projectId, requestId)
    ? requestId
    : undefined;
  if (!Array.isArray(roles) || !roles.length) return null;
  return (
    <nav aria-label={gt`Factory`} className="flex flex-wrap items-center gap-2 py-1 text-xs">
      <ProjectOwnerCheck
        environmentId={environmentId}
        projectId={projectId}
        inChat
        submissionFor={roles.includes("pm") ? identity.data?.principal.actorId : undefined}
      />
      {(roles.includes("pm") || roles.includes("owner")) && identity.data && (
        <ChatProjectSetup
          environmentId={environmentId}
          projectId={projectId}
          actorId={identity.data.principal.actorId}
        />
      )}
      <Link
        {...factoryLocation(environmentId, projectId, "board", request)}
        className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 font-medium hover:bg-accent"
      >
        <FactoryIcon className="size-3.5 text-info" />
        <span>{gt`Factory board`}</span>
        {identity.isSuccess && identity.data && (
          <InboxNavigationCount environmentId={environmentId} principal={identity.data.principal} />
        )}
      </Link>
      {request && (
        <Link
          {...factoryLocation(environmentId, projectId, "run", request)}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ActivityIcon className="size-3.5" />
          {gt`Run detail`}
        </Link>
      )}
      {isWorkflowAuthoringAdmin(roles) ? (
        <Link
          {...factoryLocation(environmentId, projectId, "designer", request)}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <WorkflowIcon className="size-3.5" />
          {gt`Workflow designer`}
        </Link>
      ) : null}
    </nav>
  );
}
