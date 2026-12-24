import { projectChecks } from "../workspace/projectChecks";
import { RegistryContext } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  FactoryAuthoringError,
  type DryRunId,
  type WorkflowDraftRecord,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import {
  type ReviewPin,
  intakeStarterDraftId,
  prepareIntakeStarter,
} from "@t3tools/shared/factoryWorkflowProposals";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useGT, useMessages } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { webToolProblemMessage } from "../../components/onboarding/ComputerChecks";
import { Button } from "../../components/ui/button";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAccessUnanswered } from "../../state/session";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { factoryLocation } from "../workspace/factoryLocation";
import { noWebBuildMessage, offeredWebRecipe } from "../workspace/PlainWebsite";
import {
  createAuthoringQueries,
  publishWorkflowDraft,
  runWorkflowDryRun,
  saveWorkflowDraft,
  validateWorkflowDefinition,
} from "./authoringRpc";
import { canonicalizeForSemanticDiff, workflowDefinitionDigest } from "./GraphSerializer";
import type { SaveOrPublishOutcome } from "./WorkflowCanvasEditor";

const isAuthoringError = Schema.is(FactoryAuthoringError);

export type StarterReview = Extract<
  Effect.Success<ReturnType<typeof prepareIntakeStarter>>,
  { status: "review" }
>;
interface Props {
  writable: boolean;
  visible: boolean;
  onCustomize: (customizing: boolean) => void;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  actorId: string;
  draft: WorkflowDraftRecord | null;
  review: StarterReview | "conflict" | undefined;
  setReview: (review: StarterReview | "conflict" | undefined) => void;
  error: string | undefined;
  setError: (error: string | undefined) => void;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onSaved: (draft: WorkflowDraftRecord) => void;
  onReload: () => void;
  onPublish: (
    draft: WorkflowDraftRecord,
    expectedCanonicalSha256: StarterReview["publish"]["expectedCanonicalSha256"],
    reviewedDryRunId: StarterReview["publish"]["reviewedDryRunId"],
  ) => Promise<SaveOrPublishOutcome>;
}

function projectSetup(
  data: FactoryRolesListProjectMembersResult | null | undefined,
  projectId: ProjectId,
  actorId: string,
) {
  if (!data) return;
  const { readiness } = data;
  if (readiness?.actorId !== actorId || readiness.projectId !== projectId) return;
  const owner = data.members.some(
    (member) =>
      member.projectId === projectId &&
      member.actorId === actorId &&
      member.roles.includes("owner"),
  );
  return { ...readiness, owner, ...projectChecks(data) };
}

type StarterSetup = NonNullable<ReturnType<typeof projectSetup>>;

function setupAnchor(setup: StarterSetup) {
  if (!setup.repository || !setup.worktree) return "factory-repository";
  if (!setup.choice) return "factory-products";
  if (setup.other) return "factory-project-checks";
  return setup.phone && !setup.phoneReady ? "factory-phone-verifier" : "factory-web-verifier";
}

function starterProblem(setup: StarterSetup, gt: ReturnType<typeof useGT>) {
  if (!setup.repository || !setup.worktree) {
    const issue =
      setup.repositoryIssue === "origin"
        ? gt`Use a single origin push URL matching the repository.`
        : setup.repositoryIssue === "branch"
          ? gt`Choose a local base branch with a commit.`
          : null;
    if (setup.repositoryManaged) {
      const help = gt`Ask the server administrator to check the repository, base branch and worktree directory.`;
      return issue ? `${help} ${issue}` : help;
    }
    return issue ?? gt`Confirm the repository and base branch to detect the build command.`;
  }
  if (!setup.choice) return gt`Choose what this project makes in project setup.`;
  if (setup.other && setup.isolationProblem) return setup.isolationProblem;
  if (setup.other && setup.webToolProblem) return webToolProblemMessage(setup.webToolProblem, gt);
  if (setup.other && !setup.commandsReady)
    return setup.owner
      ? gt`Turn on a project command in project setup.`
      : gt`Ask a project owner to choose a project command.`;
  if (setup.phone && !setup.phoneReady)
    return gt`Set up the phone check in project setup before publishing.`;
  if (!setup.web) return null;
  if (!setup.webVerifier)
    return gt`Ask the server administrator to turn on the browser check and restart the server.`;
  switch (setup.webBuild) {
    case "configured":
      return null;
    case "missing":
    case "disabled":
      return setup.webBuild === "missing" && !offeredWebRecipe(setup)
        ? noWebBuildMessage(setup.plainSiteRefusal, gt)
        : gt`A project owner must turn on the browser check in project setup.`;
    case "review":
      return gt`Review the updated browser check settings in project setup before approving them.`;
    case "invalid":
      return gt`Repair the web preset in project setup. Check the build command and preview URL.`;
    default:
      return gt`Could not check the web preset. Refresh or contact the server administrator.`;
  }
}

function buildSetupProblem(setup: StarterSetup, gt: ReturnType<typeof useGT>) {
  if (!setup.execution) return { anchor: "factory-execution", label: gt`Build switch` };
  if (setup.proofStorage !== "protected")
    return { anchor: "factory-proof-storage", label: gt`Storage for build results` };
  if (setup.web && !setup.webPreview)
    return { anchor: "factory-web-preview", label: gt`Folder for app previews` };
  if (setup.web && setup.previewHost !== "local" && setup.previewHost !== "external")
    return { anchor: "factory-preview-host", label: gt`Preview web address` };
  if (setup.localWorker !== "available" && setup.localWorker !== "on_demand")
    return { anchor: "factory-capacity", label: gt`Machine to run builds` };
  return null;
}

/** Publishes a reviewed draft and confirms the server activated exactly that review. */
export async function publishReviewedDraft(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  actorId: string,
  target: WorkflowDraftRecord,
  expectedCanonicalSha256: Sha256Hex,
  reviewedDryRunId: DryRunId,
  confirmedFeatures?: readonly string[],
  reviewStarterVersion?: number,
) {
  const result = await publishWorkflowDraft(registry, environmentId, {
    ...(confirmedFeatures ? { confirmedFeatures } : {}),
    ...(reviewStarterVersion ? { reviewStarterVersion } : {}),
    projectId: target.projectId,
    draftId: target.draftId,
    expectedBaseVersion: target.baseVersion,
    expectedCanonicalSha256,
    reviewedDryRunId,
    expectedDraftRevision: target.draftRevision,
  });
  if (!AsyncResult.isSuccess(result)) return { status: "failed", result } as const;
  const { published } = result.value;
  const confirmed =
    published.isActive &&
    published.publishedBy === actorId &&
    published.reviewedDryRunId === reviewedDryRunId &&
    published.canonicalSha256 === expectedCanonicalSha256 &&
    published.definition.version === target.baseVersion + 1 &&
    canonicalizeForSemanticDiff(published.definition) ===
      canonicalizeForSemanticDiff(target.definition);
  return confirmed
    ? ({ status: "published", published } as const)
    : ({ status: "unconfirmed" } as const);
}

function unwrapAuthoring<T>(
  result: AsyncResult.AsyncResult<T, unknown>,
  interrupted: boolean,
  gt: ReturnType<typeof useGT>,
  m: MessageResolver,
) {
  if (interrupted || (AsyncResult.isFailure(result) && Cause.hasInterruptsOnly(result.cause))) {
    throw new Error(
      gt`Preparation was interrupted. Prepare the workflow again to finish the checks.`,
    );
  }
  if (AsyncResult.isFailure(result)) {
    const failure = Cause.squash(result.cause);
    if (isAuthoringError(failure)) throw failure;
    throw new Error(formatEnvironmentQueryError(result.cause, m));
  }
  if (!AsyncResult.isSuccess(result)) throw new Error(gt`Action failed`);
  return result.value;
}

function prepareRecommended(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  gt: ReturnType<typeof useGT>,
  m: MessageResolver,
  options: {
    projectId: ProjectId;
    actorId: string;
    change?: { baseVersion: number; pin: ReviewPin | null };
    savedDraft: WorkflowDraftRecord | null;
    interrupted: () => boolean;
    onSaved?: (draft: WorkflowDraftRecord) => void;
  },
) {
  const { projectId, actorId, savedDraft, interrupted, onSaved } = options;
  return prepareIntakeStarter({
    projectId,
    actorId,
    savedDraft,
    ...(options.change ? { change: options.change } : {}),
    digest: workflowDefinitionDigest,
    validate: (input) =>
      Effect.promise(
        async () =>
          unwrapAuthoring(
            await validateWorkflowDefinition(registry, environmentId, input),
            interrupted(),
            gt,
            m,
          ).result,
      ),
    save: (input) =>
      Effect.promise(
        async () =>
          unwrapAuthoring(
            await saveWorkflowDraft(registry, environmentId, input),
            interrupted(),
            gt,
            m,
          ).draft,
      ),
    dryRun: (input, saved) =>
      Effect.promise(async () => {
        onSaved?.(saved);
        return unwrapAuthoring(
          await runWorkflowDryRun(registry, environmentId, input),
          interrupted(),
          gt,
          m,
        ).report;
      }),
  });
}

export async function publishSecondReview(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  gt: ReturnType<typeof useGT>,
  m: MessageResolver,
  setup: NonNullable<FactoryRolesListProjectMembersResult["readiness"]>,
  pin: ReviewPin | null,
) {
  const { projectId, actorId, workflowVersion } = setup;
  if (typeof workflowVersion !== "number")
    throw new Error(gt`The workflow changed. Your request was blocked.`);
  const prepared = await Effect.runPromise(
    prepareRecommended(registry, environmentId, gt, m, {
      projectId,
      actorId,
      savedDraft: null,
      interrupted: () => false,
      change: { baseVersion: setup.latestWorkflowVersion ?? workflowVersion, pin },
    }),
  );
  if (prepared.status !== "review") throw new Error(gt`This workflow did not pass validation.`);
  const { expectedCanonicalSha256, reviewedDryRunId } = prepared.publish;
  const outcome = await publishReviewedDraft(
    registry,
    environmentId,
    actorId,
    prepared.draft,
    expectedCanonicalSha256,
    reviewedDryRunId,
    undefined,
    workflowVersion,
  );
  if (outcome.status === "failed") {
    const error = AsyncResult.isFailure(outcome.result)
      ? Cause.squash(outcome.result.cause)
      : undefined;
    if (isAuthoringError(error) && error.runningFeatures?.length)
      throw new Error(
        gt`Wait until each of these features finishes or is stopped before changing the second review. ${{ features: error.runningFeatures.map((f) => f.title).join(", ") }}`,
      );
    if (isAuthoringError(error) && error.pendingReviewRequests?.length) {
      throw new Error(
        gt`Wait until these builds reach approval or stop them. If a review receipt was lost, settle the turn on the Board. ${{ requests: error.pendingReviewRequests.join(", ") }}`,
      );
    }
    unwrapAuthoring(outcome.result, false, gt, m);
  }
  if (outcome.status !== "published")
    throw new Error(
      gt`Could not confirm the version change. Check the active version before retrying.`,
    );
}

/** Dry-runs the recommended workflow and publishes it if it passes. */
export function useRecommendedWorkflow(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  actorId: string,
  enabled = true,
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [queries] = useState(createAuthoringQueries);
  const drafts = useEnvironmentQuery(
    enabled ? queries.listDrafts({ environmentId, input: { projectId } }) : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stop a publish whose caller has left the page.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const publish = async () => {
    if (busy || drafts.isPending) return false;
    setBusy(true);
    setError(undefined);
    const published = await (async () => {
      const starter = createIntakeWorkflow(projectId);
      const digest = workflowDefinitionDigest(starter);
      const existing = (drafts.data?.drafts ?? []).filter(
        (draft) => draft.projectId === projectId && draft.workflowId === starter.workflowId,
      );
      const savedDraft =
        existing.find(
          (draft) =>
            draft.draftId === intakeStarterDraftId(projectId) &&
            draft.baseVersion === 0 &&
            workflowDefinitionDigest(draft.definition) === digest,
        ) ?? null;
      if (existing.some((draft) => draft !== savedDraft)) {
        setError(
          gt`A draft of this workflow is open in Designer. Review it there before publishing.`,
        );
        return;
      }
      const prepared = await Effect.runPromise(
        prepareRecommended(registry, environmentId, gt, m, {
          projectId,
          actorId,
          savedDraft,
          interrupted: () => !mounted.current,
        }),
      );
      switch (prepared.status) {
        case "invalid":
          setError(
            prepared.issues.map((issue) => issue.message).join(" ") ||
              gt`This workflow did not pass validation.`,
          );
          return;
        case "conflict":
          setError(gt`The workflow changed. Your request was blocked.`);
          return;
        case "unverified":
          setError(gt`The dry run did not match this workflow. Reload the draft and try again.`);
          return;
      }
      const { expectedCanonicalSha256, reviewedDryRunId } = prepared.publish;
      const outcome = await publishReviewedDraft(
        registry,
        environmentId,
        actorId,
        prepared.draft,
        expectedCanonicalSha256,
        reviewedDryRunId,
      );
      drafts.refresh();
      if (outcome.status === "published") return true;
      else if (outcome.status === "unconfirmed")
        setError(
          gt`Could not confirm the version change. Check the active version before retrying.`,
        );
      else unwrapAuthoring(outcome.result, false, gt, m);
    })().catch((cause: unknown) => {
      if (isAuthoringError(cause) && cause.reason === "draft_conflict")
        setError(gt`The workflow changed. Your request was blocked.`);
      else setError(cause instanceof Error ? cause.message : gt`Action failed`);
    });
    setBusy(false);
    return !!published;
  };
  return { publish, busy, error, pending: drafts.isPending };
}

/** One action from project setup: dry-run the recommended workflow and publish it if it passes. */
export function PublishRecommendedWorkflow({
  workflow: { publish: run, busy, error, pending },
  onPublished,
  onFailed,
}: {
  workflow: ReturnType<typeof useRecommendedWorkflow>;
  onPublished: () => void;
  onFailed?: () => void;
}) {
  const gt = useGT();
  const publish = async () => {
    if (await run()) onPublished();
    else onFailed?.();
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button size="xs" disabled={busy || pending} onClick={() => void publish()}>
        {busy ? gt`Working…` : gt`Publish recommended workflow`}
      </Button>
      {error && (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      )}
    </span>
  );
}

export function PublishedStarterStatus({
  environmentId,
  projectId,
  actorId,
  version,
  onReload,
  children,
}: Pick<Props, "environmentId" | "projectId" | "actorId" | "onReload"> & {
  version: number;
  children: ReactNode;
}) {
  const gt = useGT();
  const access = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({
      environmentId,
      input: { projectId, readinessFor: SteeringAuthorId.make(actorId) },
    }),
  );
  const current = access.error ? undefined : projectSetup(access.data, projectId, actorId);
  if (useAccessUnanswered(environmentId, JSON.stringify([projectId, actorId]), [access]))
    return <p role="status">{gt`Checking project access…`}</p>;
  if (current?.workflowVersion !== version)
    return (
      <div role="status" className="space-y-2">
        <p>{gt`Could not confirm the version change. Check the active version before retrying.`}</p>
        <Button
          size="compact"
          variant="outline"
          onClick={() => {
            onReload();
            access.refresh();
          }}
        >{gt`Reload latest version`}</Button>
      </div>
    );
  const checks = starterProblem(current, gt);
  const build = checks ? null : buildSetupProblem(current, gt);
  const problem = checks ?? build?.label;
  if (!problem && current.defaultProvider === "configured" && current.defaultPricing)
    return (
      <>
        {children}
        {current.phone && (
          <p>{gt`Phone settings checked. The tools and device on this computer have not been checked.`}</p>
        )}
        <p role="status">{gt`Default workflow published. PMs with intake access can queue approved work from chat.`}</p>
      </>
    );
  const reason =
    problem ??
    {
      configured:
        current.defaultPricing === null
          ? gt`Ask a project owner to choose a default model that has a price, under Board → Project setup → Default model.`
          : gt`Project setup unavailable. Refresh or check the server version.`,
      unassigned: gt`Ask the server administrator to assign your project account in ANDURIL_FACTORY_MEMBER_PROVIDERS.`,
      ambiguous: gt`Several providers match. Ask the server administrator to select one in ANDURIL_FACTORY_MEMBER_PROVIDERS.`,
      unsupported: gt`Ask the server administrator to connect a provider that supports the default model and full access.`,
      unavailable: gt`Provider list unavailable. Refresh or contact the server administrator.`,
      checking: gt`Checking providers…`,
    }[current.defaultProvider ?? "unavailable"];
  return (
    <>
      {children}
      <div role="status" className="space-y-1 rounded-md bg-muted p-3 wrap-anywhere">
        {!problem && <div className="font-medium">{gt`Your AI provider account`}</div>}
        <p className={build ? "font-medium" : undefined}>{reason}</p>
        {build && (
          <p>
            {build.anchor === "factory-capacity" && current.localWorker === "busy"
              ? gt`All local build slots are busy. Refresh after a build finishes.`
              : gt`Ask the server administrator to finish project setup before the first build.`}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {problem && (
            <Link
              {...factoryLocation(environmentId, projectId, "board")}
              hash={build?.anchor ?? setupAnchor(current)}
              className="text-info underline"
            >{gt`Open project setup`}</Link>
          )}
          {!problem && current.defaultProvider === "unsupported" && (
            <Link
              to="/settings/providers"
              search={{ environmentId }}
              className="text-info underline"
            >
              {gt`Enable a provider in Settings`}
            </Link>
          )}
          <Button
            size="compact"
            variant="outline"
            disabled={access.isPending}
            onClick={access.refresh}
          >{gt`Refresh`}</Button>
        </div>
      </div>
    </>
  );
}

export function IntakeStarter({
  writable,
  visible,
  onCustomize,
  environmentId,
  projectId,
  actorId,
  draft,
  review,
  setReview,
  error,
  setError,
  busy,
  onBusy,
  onSaved,
  onReload,
  onPublish,
}: Props) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const root = useRef<HTMLElement>(null);
  const members = factoryRolesEnvironment.listProjectMembers({
    environmentId,
    input: { projectId, readinessFor: SteeringAuthorId.make(actorId) },
  });
  const access = useEnvironmentQuery(members);
  const setup = access.error ? undefined : projectSetup(access.data, projectId, actorId);
  const hasActiveVersion = writable && typeof setup?.workflowVersion === "number";
  const needsReload = review === "conflict" || hasActiveVersion;
  function setupProblem(currentSetup: typeof setup) {
    if (!writable)
      return gt`This is a read-only connection. Ask the administrator for permission to operate.`;
    const activeVersion = currentSetup?.workflowVersion;
    if (typeof activeVersion === "number") return gt`Active version · v${activeVersion}`;
    if (!currentSetup || currentSetup.workflowVersion !== null)
      return gt`Project setup unavailable. Refresh or check the server version.`;
    if (!currentSetup.owner)
      return currentSetup.other && !currentSetup.commandsReady
        ? gt`Ask a project owner to choose a project command.`
        : gt`Project owner review required`;
    return starterProblem(currentSetup, gt);
  }
  const problem = setupProblem(setup);
  const current =
    review &&
    review !== "conflict" &&
    draft &&
    draft.draftId === review.draft.draftId &&
    draft.draftRevision === review.draft.draftRevision &&
    workflowDefinitionDigest(draft.definition) === review.publish.expectedCanonicalSha256
      ? review
      : null;
  const proceed = async () => {
    if (busy || problem || access.isPending) return;
    onBusy(true);
    setError(undefined);
    await (async () => {
      // Roles and project settings can change in another session between setup actions.
      registry.refresh(members);
      const fresh = await Effect.runPromise(
        AtomRegistry.getResult(registry, members, { suspendOnWaiting: true }).pipe(
          Effect.timeout("10 seconds"),
          Effect.orElseSucceed(() => null),
        ),
      );
      if (!root.current) return;
      if (!fresh) {
        setError(gt`Project setup unavailable. Refresh or check the server version.`);
        return;
      }
      if (setupProblem(projectSetup(fresh, projectId, actorId))) return;
      const publish = async (reviewed: StarterReview) => {
        const { expectedCanonicalSha256, reviewedDryRunId } = reviewed.publish;
        const result = await onPublish(reviewed.draft, expectedCanonicalSha256, reviewedDryRunId);
        if (result.conflict) setReview("conflict");
        else if (result.activeVersion) registry.refresh(members);
        else
          setError(
            gt`Could not confirm the version change. Check the active version before retrying.`,
          );
      };
      if (current) {
        await publish(current);
        return;
      }
      const prepared = await Effect.runPromise(
        prepareRecommended(registry, environmentId, gt, m, {
          projectId,
          actorId,
          savedDraft: draft,
          interrupted: () => !root.current,
          onSaved,
        }),
      );
      switch (prepared.status) {
        case "invalid":
          setError(
            prepared.issues.map((issue) => issue.message).join(" ") ||
              gt`This workflow did not pass validation.`,
          );
          break;
        case "conflict":
          setReview("conflict");
          break;
        case "unverified":
          setError(gt`The dry run did not match this workflow. Reload the draft and try again.`);
          break;
        case "review":
          setReview(prepared);
          await publish(prepared);
          break;
      }
    })().catch((cause: unknown) => {
      if (isAuthoringError(cause) && cause.reason === "draft_conflict") setReview("conflict");
      else setError(cause instanceof Error ? cause.message : gt`Action failed`);
    });
    onBusy(false);
  };
  return (
    <>
      {!visible && (
        <div className="mb-3">
          <Button size="compact" variant="outline" onClick={() => onCustomize(false)}>
            {gt`Use recommended workflow`}
          </Button>
        </div>
      )}
      <section
        hidden={!visible}
        ref={root}
        data-testid="intake-starter"
        className="mx-auto mt-6 max-w-2xl space-y-4 rounded-xl border bg-card p-5 text-sm sm:mt-12 sm:p-6"
      >
        <h2 className="text-lg font-semibold">{gt`Recommended workflow for PM requests`}</h2>
        <p>
          {setup?.other
            ? gt`Factory runs the project’s commands. A person judges the criteria.`
            : setup?.phone
              ? gt`Build the approved change, run the checks in the brief, then ask a project owner to approve delivery.`
              : gt`Build the approved change, test the web page, then ask a project owner to approve delivery.`}
        </p>
        {review === "conflict" ? (
          <p
            role="alert"
            className="text-destructive"
          >{gt`The workflow changed. Your request was blocked.`}</p>
        ) : current && !hasActiveVersion ? (
          <div role="status" className="space-y-2 rounded-md bg-success/10 p-3 text-sm">
            <p>{gt`Revision ${{ revision: current.draft.draftRevision }} passed the dry run. Publishing makes this the default for new PM requests.`}</p>
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">{gt`SHA-256`}</summary>
              <code className="break-all">{current.publish.expectedCanonicalSha256}</code>
            </details>
          </div>
        ) : (
          !problem && (
            <p className="text-xs text-muted-foreground">{gt`Factory checks the workflow with a dry run that starts no provider, then publishes it if the run passes.`}</p>
          )
        )}
        {access.isPending && !setup ? (
          <p role="status">{gt`Checking project access…`}</p>
        ) : (
          problem && (
            <p role="status" className="rounded-md bg-muted p-3">
              {problem}
            </p>
          )
        )}
        <div className="flex flex-wrap items-center gap-2">
          {(needsReload || error) && (
            <Button
              size="compact"
              variant="outline"
              disabled={access.isPending || busy}
              onClick={() => {
                setError(undefined);
                setReview(undefined);
                onReload();
                access.refresh();
              }}
            >{gt`Reload latest version`}</Button>
          )}
          {!needsReload && problem && writable && setup?.workflowVersion === null && (
            <Button
              size="compact"
              render={
                setup.owner ? (
                  <Link
                    {...factoryLocation(environmentId, projectId, "board")}
                    hash={setupAnchor(setup)}
                  />
                ) : (
                  <Link
                    {...factoryLocation(environmentId, projectId, "team")}
                    hash="factory-submit-access"
                  />
                )
              }
            >
              {setup.owner ? gt`Open project setup` : gt`Project members`}
            </Button>
          )}
          {!needsReload && !problem && (
            <Button
              size="sm-multiline"
              className="max-w-full"
              disabled={access.isPending || busy}
              onClick={() => void proceed()}
            >
              {busy ? gt`Working…` : gt`Publish recommended workflow`}
            </Button>
          )}
          <Button
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={() => onCustomize(true)}
          >{gt`Customize workflow`}</Button>
          {problem && !needsReload && !error && (
            <Button
              variant="ghost"
              size="compact"
              disabled={access.isPending || busy}
              onClick={access.refresh}
            >{gt`Refresh`}</Button>
          )}
        </div>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </section>
    </>
  );
}
