import { TechnicalDetails } from "../TechnicalDetails";
import { RegistryContext } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  decodeVisibleAnswer,
  FactoryIdeationStoppedChat,
  visibleCriterion,
  projectCriterionQuestion,
  projectCriterion,
} from "@t3tools/contracts/factoryIdeation";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryIdeationSessionView } from "@t3tools/contracts/factoryIdeation";
import type { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { Activity, useContext, useEffect, useEffectEvent, useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useEnvironmentQuery } from "../../state/query";
import {
  useAccessUnanswered,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { ChatIntake, shownQueueRefusal } from "../intake/ChatIntake";
import { submitManualPmPush } from "../intake/intakeRpc";
import { approvedSubmitInput } from "@t3tools/shared/factoryApprovedSubmission";
import { MobileVerifierNotice } from "../intake/MobileVerifierNotice";
import { factoryLocation } from "../workspace/factoryLocation";
import { IdleBuilderNotice } from "../workspace/IdleBuilderNotice";
import { projectChecks } from "../workspace/projectChecks";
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
import { STAGE_LABELS, type IdeationShortPathOffer } from "./ideationTypes";
import {
  followUnsentInput,
  readUnsentInput,
  saveUnsentInput,
  unsentKey as unsentKeyOf,
} from "./unsentInput";
import { factoryOrgEnvironment } from "../org/orgRpc";
import { requestCost } from "../workspace/operationsModel";
import { PmDraftApproveCard } from "./PmDraftApproveCard";
import {
  DisplayOnlyScope,
  isDisplayOnly,
  PmQuestionsCard,
  visibleAnswerText,
} from "./PmQuestionsCard";
import { PmVersionAcceptCard } from "./PmVersionAcceptCard";
import { YoloYeetToggleBar } from "./YoloYeetToggleBar";

export interface FactoryIdeationSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
}

// The chat composer is pinned to the bottom. Keep the collapse control and the other chat actions in reach.
const requestScroll = "max-h-[clamp(10rem,100dvh-27rem,50dvh)] overflow-y-auto overscroll-contain";
const revealWordingStep = (panel: HTMLDivElement | null) => {
  panel?.scrollIntoView({ block: "nearest" });
};
const platforms = ["web", "ios", "android"] as const;

function BuildCost({
  environmentId,
  projectId,
  requestId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
}) {
  const gt = useGT();
  const usage = useEnvironmentQuery(
    factoryOrgEnvironment.getBudgetUsage({
      environmentId,
      input: { projectId, requestId },
    }),
  );
  const project = usage.error ? null : usage.data?.projectBudget;
  const request = usage.error ? null : usage.data?.requestBudget;
  const budgets = [
    project?.projectId === projectId && project.scopeKind === "project" ? project : null,
    request?.projectId === projectId && request.requestId === requestId ? request : null,
  ];
  return (
    <div className="space-y-1 text-xs wrap-anywhere">
      <p>{gt`The cost depends on how much the AI model reads and writes, so it's only known after the build.`}</p>
      {budgets.map(
        (budget) =>
          budget && (
            <p key={budget.budgetId}>
              {budget.scopeKind === "project" ? gt`Project` : gt`Request`} ·{" "}
              {gt`${{ spent: requestCost.format(budget.spentCostUsd) }} spent of ${{ limit: requestCost.format(budget.cap.maxCostUsd) }}`}
            </p>
          ),
      )}
      {usage.error || (project && !budgets[0]) || (request && !budgets[1]) ? (
        <p>{gt`Spending couldn't be loaded.`}</p>
      ) : (
        usage.data &&
        !project &&
        !request && <p>{gt`No spending limit is set for this project.`}</p>
      )}
    </div>
  );
}

const ticketId = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty());
const isDraftContent = Schema.is(
  Schema.Struct({
    wholeFeatureCheck: Schema.optionalKey(Schema.String),
    drafts: Schema.Array(
      Schema.Struct({
        id: ticketId,
        title: Schema.String.check(Schema.isPattern(/\S/)),
        summary: Schema.optionalKey(Schema.String),
        dependsOn: Schema.optionalKey(Schema.Array(ticketId)),
      }),
    ),
  }),
);

const currentVersion = (session: FactoryIdeationSessionView) => {
  const matches = session.versions.filter(
    (version) =>
      version.sessionId === session.sessionId &&
      version.stage === session.stage &&
      version.versionNumber === session.currentVersion,
  );
  return matches.length === 1 ? matches[0] : undefined;
};

const extractSummary = (content: unknown): string | undefined => {
  if (content === null || typeof content !== "object") return undefined;
  const summary = (content as Record<string, unknown>)["summary"];
  return typeof summary === "string" && summary.trim().length > 0 ? summary : undefined;
};

const isRefusal = Schema.is(
  Schema.Struct({
    reason: Schema.String,
    message: Schema.optionalKey(Schema.String),
    stoppedChat: Schema.optionalKey(FactoryIdeationStoppedChat),
  }),
);

/** Which platforms the brief's checks run on, so "web only" is visible before anyone approves it. */
const plannedChecks = (
  covered: ReadonlyArray<string | undefined>,
  gt: ReturnType<typeof useGT>,
): string | null => {
  const names = platforms
    .filter((value) => covered.includes(value))
    .map((value) => (value === "web" ? gt`Web` : value === "ios" ? gt`iOS` : gt`Android`));
  if (names.length === 0) return null;
  return names.length === 1
    ? gt`Planned checks on ${{ platform: names[0] }} only`
    : gt`Planned checks on ${{ platforms: names.join(", ") }}`;
};

/** A chat created while Factory was stopped is excluded for good; only a new request can queue. */
const stoppedChatMessage = (stopped: FactoryIdeationStoppedChat, gt: ReturnType<typeof useGT>) => {
  if (stopped.mode === "open")
    return gt`This chat was created while Factory was stopped, so it can never be queued. Start a new request.`;
  const stop = stopped.mode === "freeze" ? gt`Factory frozen` : gt`New requests paused`;
  const by = stopped.setBy ? ` · ${gt`Set by ${{ name: stopped.setBy }}`}` : "";
  return `${stop}${by}. ${gt`This chat can never be queued. A global operator can lift the stop. Then start a new request.`}`;
};

/** Says why the server refused a request change and who can act on it. */
const refusalMessage = (result: unknown, gt: ReturnType<typeof useGT>) => {
  const error =
    AsyncResult.isAsyncResult(result) && AsyncResult.isFailure(result)
      ? Option.getOrNull(Cause.findErrorOption(result.cause))
      : null;
  const refusal = isRefusal(error) ? error : null;
  if (refusal?.stoppedChat) return stoppedChatMessage(refusal.stoppedChat, gt);
  switch (refusal?.reason) {
    case "stale_version":
      return gt`Someone else changed this request. Refresh request to see the latest version, then try again.`;
    case "not_permitted":
      return gt`Your account cannot make this change. Ask the person who started this request or a project owner.`;
    case "invalid_state":
    case "short_path_unavailable":
      return gt`This step no longer applies. Refresh request to see what is needed now.`;
    case "noop_revision":
      return gt`Nothing changed. Edit the request first.`;
    case "store":
      return gt`The server could not save this change. Try again. If it keeps failing, tell the server administrator.`;
    case "invalid_input":
      if (refusal?.message) return gt`Not saved: ${refusal.message}`;
  }
  return gt`The change was not confirmed. Refresh the request before retrying.`;
};

interface IdeationPanelConnectedProps {
  readonly focusBrief: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly actorRoles: ReadonlyArray<FactoryProjectRole>;
  readonly actorId: string;
}

function IdeationPanelConnected(props: IdeationPanelConnectedProps) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, requestId, actorRoles } = props;
  const writable = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);

  const unsentKey = unsentKeyOf(environmentId, requestId, props.actorId);
  const [unsent] = useState(() => readUnsentInput(unsentKey));
  const [{ text: brief, fromApproval }, setInput] = useState(
    unsent?.input ?? { text: "", fromApproval: false },
  );
  const setBrief = (text: string) => setInput({ text, fromApproval: false });
  const briefErrorId = useId();
  const trimmedBrief = brief.trim();
  const briefTooLong = trimmedBrief.length > 2048;
  // A first brief has no base version (null). Undefined means no edit is open.
  const [editingVersion, setEditingVersion] = useState(unsent?.editingVersion);
  const [wording, setWording] = useState(unsent?.wording);
  const [answers, setAnswers] = useState(unsent?.answers);
  const editing = editingVersion !== undefined;
  const [selectedPlatform, setPlatform] = useState(unsent?.platform);
  const [saving, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionQuery = useEnvironmentQuery(
    factoryIdeationEnvironment.getSession({
      environmentId,
      input: { requestId },
    }),
  );

  const current = sessionQuery.error ? null : (sessionQuery.data?.session ?? null);
  const failure = sessionQuery.failure;
  const reason =
    failure && typeof failure === "object" && "reason" in failure ? failure.reason : null;
  const [previous, setPrevious] = useState(unsent ? unsent.previous : current);
  // After a reload only the revision is known until the session loads again.
  const [restoredBase, setRestoredBase] = useState(unsent?.base ?? null);
  const { sessionId: baseId, intentRevision: baseRevision } = previous ?? restoredBase ?? {};
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep unsent input in the store that outlives this chat's panel
  useEffect(() => {
    saveUnsentInput(
      unsentKey,
      !brief && editingVersion === undefined && wording === undefined && !answers
        ? undefined
        : {
            projectId,
            input: { text: brief, fromApproval },
            editingVersion,
            wording,
            platform: selectedPlatform,
            previous,
            base:
              baseId === undefined || baseRevision === undefined
                ? null
                : { sessionId: baseId, intentRevision: baseRevision },
            answers,
          },
    );
  }, [
    unsentKey,
    projectId,
    brief,
    fromApproval,
    editingVersion,
    wording,
    selectedPlatform,
    previous,
    baseId,
    baseRevision,
    answers,
  ]);
  const applyUnsent = useEffectEvent((next: typeof unsent) => {
    if (
      saving ||
      (next && (next.base?.sessionId !== baseId || next.base?.intentRevision !== baseRevision))
    )
      return false;
    setInput(next?.input ?? { text: "", fromApproval: false });
    setEditingVersion(next?.editingVersion);
    setWording(next?.wording);
    setAnswers(next?.answers);
    setPlatform(next?.platform);
    // Text goes away when the other tab sent it, so show where the request is now.
    if (!next) sessionQuery.refresh();
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- another tab can change or send the same unsent text
  useEffect(() => followUnsentInput(unsentKey, (next) => applyUnsent(next)), [unsentKey]);
  const unavailable = !current && reason !== "not_found" && reason !== "not_permitted";
  const session = unavailable ? previous : current;
  const visibleQuestion = session?.questions.find((q) =>
    new RegExp(`^visible-(web|ios|android)-${session.intentRevision}$`).test(q.questionId),
  );
  const reviewPlatform = platforms.find(
    (value) => visibleQuestion?.questionId === `visible-${value}-${session?.intentRevision}`,
  );
  const originalBrief = visibleQuestion?.whyItMatters;
  // A platform edit moves an open question to its new ID. Answered questions stay in history.
  function priorPlatformQuestion(source: FactoryIdeationSessionView) {
    if (
      !session ||
      source.sessionId !== session.sessionId ||
      source.ownerActorId !== props.actorId ||
      session.intentRevision < 1 ||
      visibleQuestion?.status !== "open" ||
      !originalBrief ||
      !reviewPlatform
    )
      return;
    return source.questions.find(
      (question) =>
        question.whyItMatters === originalBrief &&
        platforms.some(
          (target) =>
            target !== reviewPlatform &&
            question.questionId === `visible-${target}-${session.intentRevision - 1}`,
        ),
    );
  }
  const revisionChanged =
    !unavailable && (session?.sessionId !== baseId || session?.intentRevision !== baseRevision);
  if (revisionChanged || session?.updatedAtMs !== previous?.updatedAtMs) {
    setPrevious(session);
    setRestoredBase(null);
  }
  if (wording !== undefined) {
    const moved =
      previous &&
      session?.intentRevision === previous.intentRevision + 1 &&
      priorPlatformQuestion(previous)?.status === "open";
    if ((revisionChanged && !moved) || visibleQuestion?.answerText === wording.trim())
      setWording(undefined);
  }
  if (
    baseId === undefined &&
    session?.ownerActorId === props.actorId &&
    visibleQuestion &&
    trimmedBrief &&
    (visibleQuestion.whyItMatters !== trimmedBrief ||
      visibleQuestion.questionId !==
        `visible-${selectedPlatform ?? "web"}-${session.intentRevision}`)
  ) {
    setEditingVersion(null);
    setError(null);
  } else if (
    (revisionChanged && (!editing || session?.sessionId !== baseId)) ||
    (reason === "not_permitted" && (brief || selectedPlatform || editing))
  ) {
    setEditingVersion(undefined);
    setBrief("");
    setPlatform(undefined);
    setError(null);
  }
  const pending = saving || sessionQuery.isPending;
  const busy = pending || !writable;
  const readOnlyNotice = !writable && (
    <p role="status">
      {readOnly
        ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
        : gt`Checking access…`}
    </p>
  );
  const isOwner = session?.ownerActorId === props.actorId;
  const canStart = actorRoles.includes("owner") || actorRoles.includes("pm");
  const freshBrief = !session && reason === "not_found" && canStart && writable;
  // Also read for the brief's owner while discussing: "Accept and queue" needs queue permission.
  // A revision from screenshot feedback reads it for the project's mobile verifiers.
  const roster = useEnvironmentQuery(
    freshBrief ||
      (isOwner &&
        canStart &&
        writable &&
        (session?.stage === "discuss" || session?.stage === "revise"))
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, submissionFor: SteeringAuthorId.make(props.actorId) },
        })
      : null,
  );
  const accessUnanswered = useAccessUnanswered(
    environmentId,
    JSON.stringify([projectId, requestId, props.actorId]),
    [roster],
  );
  // The Board reads the same answer, so its rule decides here whether this project is a website.
  const setup = useEnvironmentQuery(
    freshBrief
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: SteeringAuthorId.make(props.actorId) },
        })
      : null,
  );
  const readiness = setup.error ? undefined : setup.data?.readiness;
  const type =
    setup.data && readiness?.actorId === props.actorId && readiness.projectId === projectId
      ? projectChecks(setup.data)
      : undefined;
  // "early": someone typed before the type was known, so the choices must not move under them.
  const [keepChoices, setKeepChoices] = useState<"early" | "asked">();
  const member = roster.data?.submission;
  const access = roster.data?.requestAccess;
  // Same rule as the server (IdeationPlatforms.choosesPlatform): with a mobile verifier set up,
  // the PM names the app each change is for, and web is never assumed.
  const verifiers =
    !roster.error && member?.actorId === props.actorId && member.projectId === projectId
      ? roster.data?.mobileVerifiers
      : undefined;
  const mobileChoices = (["ios", "android"] as const).filter((value) => {
    const hold = verifiers?.[value];
    return !!verifiers && hold !== "missing" && hold !== "disabled" && hold !== "server";
  });
  const mayQueue =
    isOwner &&
    member?.actorId === props.actorId &&
    member.projectId === projectId &&
    member.access === "allowed";
  const [submission, setSubmission] = useState<{
    sessionId: string;
    revision: number;
    hash: string;
    failure?: FactoryIntakeError | "unknown";
    workItemId?: string;
  }>();
  const receipt =
    submission &&
    submission.sessionId === session?.sessionId &&
    submission.revision === session.intentRevision &&
    submission.hash === session.frozenCriteriaSha256
      ? submission
      : undefined;
  // Queue permission is separate. A PM can plan work without permission to submit it.
  const requestHold = !freshBrief
    ? undefined
    : roster.error || member?.actorId !== props.actorId || member.projectId !== projectId
      ? "unavailable"
      : [access?.steer, access?.approve].find((permission) => permission !== "allowed");
  if (error && (requestHold === "role_required" || requestHold === "read_only")) setError(null);
  const canToggleMode = canStart || actorRoles.includes("developer");
  const viewerRole = isOwner ? "owner" : actorRoles.includes("developer") ? "engineer" : "pm";
  const wrongRequest =
    session &&
    (session.projectId !== projectId ||
      session.requestId !== requestId ||
      (session.ownerActorId !== props.actorId &&
        session.questions.some((q) => /^visible-(web|ios|android)-[0-9]+$/.test(q.questionId))));
  const stoppedChat = !current && isRefusal(failure) ? failure.stoppedChat : undefined;
  const status =
    !current && sessionQuery.isPending ? (
      <p role="status">{gt`Checking for unanswered questions…`}</p>
    ) : stoppedChat ? (
      <p role="alert" className="text-xs wrap-anywhere">
        {stoppedChatMessage(stoppedChat, gt)}{" "}
        {stoppedChat.mode === "open" && (
          <Link
            className="underline"
            {...factoryLocation(environmentId, projectId, "board")}
            hash="factory-new-request"
          >
            {gt`New request`}
          </Link>
        )}
      </p>
    ) : (!current && reason !== "not_found") || wrongRequest ? (
      <div className="space-y-2">
        <p role="alert">
          {reason === "not_permitted" || wrongRequest
            ? gt`Open the original project chat with the account that started this request.`
            : gt`Could not load this request. Check your connection and try again.`}
        </p>
        <Button size="compact" onClick={sessionQuery.refresh}>{gt`Retry`}</Button>
      </div>
    ) : null;
  if (wrongRequest || (!session && status)) return status;
  if (wording?.trim() && visibleQuestion?.answerText && visibleQuestion.status === "answered") {
    if (status) return status;
    return (
      <div className={`${requestScroll} space-y-2 text-xs wrap-anywhere`}>
        <p role="alert">{gt`A different answer was saved. Copy your wording before discarding it.`}</p>
        <div>
          <strong>{gt`Unsent draft`}</strong>
          <p className="whitespace-pre-wrap select-text">{visibleAnswerText(wording)}</p>
        </div>
        <div>
          <strong>{gt`Saved wording`}</strong>
          <p className="select-text">{visibleAnswerText(visibleQuestion.answerText)}</p>
        </div>
        <Button
          type="button"
          size="compact"
          variant="outline"
          onClick={() => setWording(undefined)}
        >{gt`Discard changes`}</Button>
      </div>
    );
  }
  const retry = (
    <Button
      type="button"
      size="compact"
      variant="outline"
      disabled={pending}
      onClick={() => {
        setError(null);
        sessionQuery.refresh();
      }}
    >{gt`Refresh request`}</Button>
  );

  /** `saved` reports a first step that went through before a later one was refused. */
  const runAction = async (fn: () => Promise<unknown>, saved?: () => string | null) => {
    if (!writable) return;
    setBusy(true);
    setError(null);
    try {
      const result = await fn();
      if (!AsyncResult.isAsyncResult(result) || !AsyncResult.isSuccess(result)) {
        if (freshBrief) roster.refresh();
        const partial = saved?.();
        if (partial) sessionQuery.refresh();
        setError(partial ?? refusalMessage(result, gt));
      } else {
        setBrief("");
        setEditingVersion(undefined);
        sessionQuery.refresh();
      }
    } catch {
      setError(gt`The change was not confirmed. Refresh the request before retrying.`);
    }
    setBusy(false);
  };

  const approved = session?.stage === "ready_for_build" ? session.frozenCriteriaSha256 : null;
  const annotation =
    session?.stage === "revise"
      ? session.annotations.find(
          (item) => !item.historical && item.intentRevision + 1 === session.intentRevision,
        )
      : undefined;
  const needsRevision = annotation !== undefined;
  const markedPlatform =
    annotation &&
    platforms.find((value) =>
      session?.questions.some(
        (question) => question.questionId === `visible-${value}-${annotation.intentRevision}`,
      ),
    );
  const products = freshBrief && verifiers ? roster.data?.projectProducts : undefined;
  const manual = visibleQuestion
    ? visibleQuestion.text === projectCriterionQuestion
    : products?.choice === "other";
  const phones = products?.choice === "phone" ? products.phones : undefined;
  const choosePlatform = !!phones || mobileChoices.length > 0;
  const website =
    !manual &&
    !!verifiers &&
    type?.choice === "web" &&
    !mobileChoices.length &&
    !keepChoices &&
    !selectedPlatform;
  const platform =
    manual || website
      ? "web"
      : (selectedPlatform ??
        session?.frozenCriteria?.[0]?.platform ??
        markedPlatform ??
        (phones?.length === 1 ? phones[0] : choosePlatform ? undefined : "web"));
  const offeredPlatforms =
    manual || website
      ? []
      : choosePlatform
        ? platforms.filter(
            (value) =>
              value === "web" ||
              value === platform ||
              phones?.includes(value) ||
              mobileChoices.some((choice) => choice === value),
          )
        : platforms;
  const version = session ? currentVersion(session) : undefined;
  const pendingQuestionId =
    session?.stage === "discuss" &&
    session.currentVersion === 0 &&
    visibleQuestion?.status === "open"
      ? visibleQuestion.questionId
      : undefined;
  const reviewId = approved ?? pendingQuestionId ?? version?.versionId;
  const reviseFrom = editingVersion ?? approved ?? annotation?.annotationId;
  const outdated = editing && editingVersion !== reviewId;
  // Keep the unsent answer mounted while the request or membership is being rechecked.
  const suspendEdit = pendingQuestionId && (status || !canStart);
  let editBrief = null;
  if (
    session === null ||
    session.stage === "ready_for_build" ||
    needsRevision ||
    (editing && !suspendEdit) ||
    (session.stage === "discuss" && session.currentVersion === 0 && !session.questions.length)
  ) {
    if (status) return status;
    if (!canStart || (session && !isOwner))
      return <p>{gt`Ask the request author or a project PM to continue in the original chat.`}</p>;
    if (
      session?.stage === "ready_for_build" &&
      (!approved || !/^[a-f0-9]{64}$/.test(approved) || !session.frozenCriteria?.length)
    )
      return (
        <p role="alert">
          {gt`Refresh to verify the brief.`} {retry}
        </p>
      );
    const correctingApproval = !!approved && editingVersion === approved;
    const approvedPlatform = session?.frozenCriteria?.[0]?.platform ?? "web";
    const trackCorrection = (text: string, target: typeof platform) => {
      if (!approved || outdated) return;
      const changed = text.trim() || target !== approvedPlatform;
      setEditingVersion(changed ? approved : undefined);
    };
    const changePlatform = (target: (typeof platforms)[number]) => {
      setPlatform(target);
      if (approved && !outdated && visibleQuestion?.whyItMatters) {
        if (!brief && target !== approvedPlatform)
          setInput({ text: visibleQuestion.whyItMatters, fromApproval: true });
        if (fromApproval && target === approvedPlatform) {
          setBrief("");
          setEditingVersion(undefined);
          return;
        }
      }
      trackCorrection(brief, target);
    };
    const cancel = (
      <Button
        variant="outline"
        size="compact"
        type="button"
        disabled={saving}
        onClick={() => {
          setEditingVersion(undefined);
          setPlatform(undefined);
          setBrief("");
          setError(null);
        }}
      >
        {correctingApproval ? gt`Discard changes` : gt`Cancel`}
      </Button>
    );
    const verifierNotice = !requestHold && platform && platform !== "web" && (
      <MobileVerifierNotice
        environmentId={environmentId}
        projectId={projectId}
        actorId={props.actorId}
        platform={platform}
      />
    );
    const form = (
      <>
        {readOnlyNotice}
        {briefTooLong ? (
          <p role="alert" id={briefErrorId} className="text-destructive">
            {gt`Shorten the brief to 2,048 characters or fewer.`}
          </p>
        ) : !approved ? (
          <p className="text-muted-foreground">
            {manual
              ? gt`Factory runs the project’s commands. A person judges the criteria.`
              : website
                ? gt`Put the exact words you want to see in quotes. Then you don't have to type them again on the next page. For more changes, choose “Add ticket” for each one.`
                : gt`Choose a platform. Put the exact words you want to see in quotes. Then you don't have to type them again on the next page. For more changes, choose “Add ticket” for each one.`}
          </p>
        ) : null}
        <label className="block space-y-1">
          <span>
            {reviseFrom
              ? gt`Describe the correction`
              : manual
                ? gt`Describe the change`
                : gt`Describe the first text change on the start screen`}
          </span>
          <Textarea
            data-testid="factory-ideation-brief"
            autoFocus={props.focusBrief && (!session || editing)}
            placeholder={
              manual
                ? gt`Example: Show usage when I run the tool without arguments.`
                : gt`Example: Show “Free shipping” above the cart.`
            }
            rows={2}
            size="sm"
            disabled={busy}
            value={brief}
            aria-invalid={briefTooLong}
            aria-describedby={briefTooLong ? briefErrorId : undefined}
            onChange={(event) => {
              if (freshBrief && !(type && verifiers)) setKeepChoices("early");
              setBrief(event.target.value);
              trackCorrection(event.target.value, platform);
            }}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          {offeredPlatforms.map((value) => (
            <label key={value} className="flex items-center gap-1">
              <input
                type="radio"
                disabled={busy}
                name={JSON.stringify([environmentId, projectId, requestId])}
                value={value}
                checked={platform === value}
                autoFocus={keepChoices === "asked" && platform === value}
                onChange={() => changePlatform(value)}
              />
              {value === "web" ? gt`Web` : value === "ios" ? gt`iOS` : gt`Android`}
            </label>
          ))}
          {website && !setup.data?.projectProducts && (
            <>
              <span>{gt`This will be built as a website.`}</span>
              {actorRoles.includes("owner") ? (
                <Link
                  {...factoryLocation(environmentId, projectId)}
                  hash="factory-products"
                  className="text-info underline"
                >{gt`Change`}</Link>
              ) : (
                <button
                  type="button"
                  className="text-info underline"
                  onClick={() => setKeepChoices("asked")}
                >{gt`Change`}</button>
              )}
            </>
          )}
        </div>
        {!platform && (
          <p role="status" className="text-muted-foreground">
            {phones?.length === 0
              ? gt`Ask a project owner to set up an iOS or Android check on the Board.`
              : gt`This project verifies its mobile app. Choose which app the change is for.`}
          </p>
        )}
        {(!approved || editing) && verifierNotice}
        {error !== null && !requestHold ? (
          <p role="alert" className="text-destructive">
            {error} {retry}
          </p>
        ) : null}
        {outdated && (
          <p role="alert">{gt`This version changed. Cancel to review the latest version.`}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="compact"
            type="button"
            data-testid="factory-ideation-start-btn"
            disabled={
              !writable ||
              !trimmedBrief ||
              briefTooLong ||
              outdated ||
              !!requestHold ||
              accessUnanswered ||
              !platform
            }
            // Disabling the pressed button would drop keyboard focus.
            aria-disabled={pending || undefined}
            onClick={() => {
              if (pending) return;
              void runAction(() =>
                startFactoryIdeationSession(registry, environmentId, {
                  projectId,
                  requestId,
                  brief: trimmedBrief,
                  ...(platform ? { platform } : {}),
                  ...(reviseFrom ? { reviseFrom } : {}),
                }),
              );
            }}
          >
            {pending
              ? gt`Starting…`
              : reviseFrom
                ? gt`Change the request`
                : gt`Continue to questions`}
          </Button>
          {requestHold && (
            <div role="status" className="flex flex-wrap items-center gap-2 text-warning">
              {roster.isPending ? (
                gt`Checking project access…`
              ) : (
                <>
                  {requestHold === "role_required"
                    ? gt`Ask a project owner to grant this permission.`
                    : requestHold === "read_only"
                      ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
                      : gt`Permission check unavailable. Refresh or contact the server administrator.`}
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={roster.refresh}
                  >{gt`Refresh`}</Button>
                </>
              )}
            </div>
          )}
          {editing && !correctingApproval && cancel}
        </div>
      </>
    );
    const briefPanel = (
      <div data-testid="factory-ideation-empty" className={`${requestScroll} space-y-2 text-xs`}>
        {approved && session && !outdated ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-1">
              <strong>{gt`Approved for build`}</strong>
              {correctingApproval && cancel}
            </div>
            <ChatIntake
              editingBrief={correctingApproval}
              beforeQueue={
                !correctingApproval && (
                  <>
                    {verifierNotice}
                    <p>{gt`Choose “Queue this work” to send it for building.`}</p>
                  </>
                )
              }
              environmentId={environmentId}
              projectId={projectId}
              requestId={requestId}
              quick={{
                sessionId: session.sessionId,
                revision: session.intentRevision,
                hash: approved,
                queueFailure: receipt?.failure,
                queuedWorkItemId: receipt?.workItemId,
              }}
            />
            {session.frozenCriteria?.map((c) => (
              <div className="wrap-anywhere" key={c.criterionId}>
                <p>
                  {c.title} · {!manual && c.platform + " · "} {c.expectedObservations.join(" · ")}
                </p>
                {isDisplayOnly(c) && <DisplayOnlyScope testId="frozen-criteria-scope" />}
              </div>
            ))}
            <p className="font-medium">
              {manual
                ? gt`Factory runs the project’s commands. A person judges the criteria.`
                : plannedChecks(session.frozenCriteria?.map((c) => c.platform) ?? [], gt)}
            </p>
            <TechnicalDetails>{gt`Revision ${{ revision: session.intentRevision }}`}</TechnicalDetails>
            <details key={approved} className="space-y-2">
              <summary className="cursor-pointer text-muted-foreground">{gt`Change the request`}</summary>
              <p>{gt`Revising this brief invalidates the previous approval.`}</p>
              {form}
            </details>
          </>
        ) : (
          form
        )}
      </div>
    );
    if (!session || !pendingQuestionId || !editing) return briefPanel;
    editBrief = briefPanel;
  }

  const guided = visibleQuestion !== undefined;
  const revision = JSON.stringify([session.sessionId, session.intentRevision]);
  const questions = visibleQuestion ? [visibleQuestion] : session.questions;
  const openQuestionCount = questions.filter((q) => q.status === "open").length;
  const shortPathOffer: IdeationShortPathOffer | null =
    !guided && session.shortPathOfferedVersion !== null
      ? {
          offeredVersion: session.shortPathOfferedVersion,
          reason: session.shortPathReason ?? gt`Scope is clear enough to go straight to build.`,
        }
      : null;
  const content = version?.content;
  const prior =
    pendingQuestionId && wording === undefined ? priorPlatformQuestion(session) : undefined;
  const previousWording =
    prior?.status === "answered" &&
    prior.answeredBy === props.actorId &&
    prior.answeredByMode === null
      ? prior.answerText
      : undefined;
  const oneStepCriterion =
    guided &&
    visibleQuestion?.status === "open" &&
    reviewPlatform &&
    originalBrief &&
    !session.engineerNotes.some((note) => note.sessionId === session.sessionId && note.text.trim())
      ? { title: originalBrief, platform: reviewPlatform }
      : undefined;
  // Text the brief already quotes starts the wording; the PM still confirms it.
  const quotedWording =
    visibleQuestion?.status === "open" ? (visibleQuestion.recommended ?? undefined) : undefined;
  const requestChanges =
    isOwner &&
    canStart &&
    reviewPlatform &&
    originalBrief &&
    reviewId &&
    (session.stage === "discuss" || session.stage === "draft")
      ? () => {
          setBrief(originalBrief);
          if (previousWording) setWording(previousWording);
          setPlatform(reviewPlatform);
          setEditingVersion(reviewId);
          setError(null);
        }
      : undefined;
  const drafts =
    session.stage === "draft" &&
    isDraftContent(content) &&
    (content.drafts.length > 0 ||
      session.engineerNotes.some(
        (note) => note.sessionId === session.sessionId && note.text.trim(),
      ))
      ? content.drafts
      : null;
  const summary = extractSummary(content);
  const missingDiscussion =
    guided && session.stage === "discuss" && openQuestionCount === 0 && !summary;
  const showVersionAccept =
    !missingDiscussion &&
    openQuestionCount === 0 &&
    session.currentVersion >= 1 &&
    session.stage !== "draft";
  const showDraftApprove = session.currentVersion >= 1 && session.stage === "draft";
  const showQuestions =
    !guided ||
    (session.stage === "discuss" && (!showVersionAccept || !!visibleQuestion.answeredByMode));

  const panel = (
    <div
      key={
        guided && (showVersionAccept || showDraftApprove)
          ? JSON.stringify([session.intentRevision, session.stage, session.currentVersion])
          : undefined
      }
      data-testid="factory-ideation-panel"
      ref={pendingQuestionId ? revealWordingStep : undefined}
      className={`${requestScroll} space-y-2.5`}
    >
      {readOnlyNotice}
      {reviewPlatform && (
        <p className="text-xs font-medium">
          {manual
            ? gt`Factory runs the project’s commands. A person judges the criteria.`
            : plannedChecks([reviewPlatform], gt)}
        </p>
      )}
      {reviewPlatform && reviewPlatform !== "web" && (
        <MobileVerifierNotice
          environmentId={environmentId}
          projectId={projectId}
          actorId={props.actorId}
          platform={reviewPlatform}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <TechnicalDetails>
          {gt`Stage: ${{ stage: m(STAGE_LABELS[session.stage]) }}`} · v{session.currentVersion} ·{" "}
          {gt`Intent rev ${{ rev: session.intentRevision }}`}
        </TechnicalDetails>
        <div className="flex flex-wrap gap-2">
          {pendingQuestionId && requestChanges && (
            <Button
              size="compact"
              type="button"
              variant="outline"
              data-testid="edit-brief-btn"
              disabled={busy}
              onClick={requestChanges}
            >{gt`Edit brief`}</Button>
          )}
          {error === null && retry}
        </div>
      </div>

      {error !== null ? (
        <p role="alert" data-testid="factory-ideation-error" className="text-destructive">
          {error} {retry}
        </p>
      ) : null}

      {!guided && (
        <YoloYeetToggleBar
          yoloEnabled={session.yoloEnabled}
          yeetEnabled={session.yeetEnabled}
          yoloBuilt={session.yoloBuilt}
          yeetBuilt={session.yeetBuilt}
          clearedSensitivePathsCount={session.yoloSensitive.length}
          canToggleYolo={canToggleMode}
          canToggleYeet={canToggleMode && isOwner}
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
      )}

      {questions.length > 0 && showQuestions ? (
        <PmQuestionsCard
          cost={
            <>
              <BuildCost
                environmentId={environmentId}
                projectId={projectId}
                requestId={requestId}
              />
              {roster.data?.idleBuilder && (
                <IdleBuilderNotice
                  environmentId={environmentId}
                  projectId={projectId}
                  computer={roster.data.idleBuilder}
                />
              )}
            </>
          }
          key={revision}
          questions={questions}
          guided={guided}
          guidedAnswer={{
            value: wording ?? previousWording ?? quotedWording ?? "",
            onChange: setWording,
          }}
          answerDrafts={{
            value: answers?.revision === revision ? answers.values : {},
            onChange: (values) =>
              setAnswers(
                Object.values(values).some((value) => value.trim())
                  ? { revision, values }
                  : undefined,
              ),
          }}
          {...(oneStepCriterion ? { guidedCriterion: oneStepCriterion } : {})}
          acceptQueues={mayQueue}
          focusAnswer={props.focusBrief && !!pendingQuestionId}
          canAnswer={canToggleMode}
          requireExplicitAnswers
          viewerRole={viewerRole}
          busy={busy}
          onSubmitAnswers={(answers, tickets, wholeFeatureCheck) => {
            let frozenRefused = false;
            return runAction(
              async () => {
                const result = await submitFactoryIdeationAnswers(registry, environmentId, {
                  sessionId: session.sessionId,
                  answers: [...answers],
                });
                const sent = AsyncResult.isAsyncResult(result) && AsyncResult.isSuccess(result);
                // Sent: nothing is left to restore when this chat is opened again.
                if (sent) {
                  setWording(undefined);
                  setAnswers(undefined);
                }
                const [answer] = answers;
                const check = answer && decodeVisibleAnswer(answer.answerText);
                if (!sent || !oneStepCriterion || !check || answers.length !== 1) return result;
                if (tickets)
                  return acceptFactoryIdeationVersion(registry, environmentId, {
                    sessionId: session.sessionId,
                    stage: "discuss",
                    versionNumber: result.value.session.currentVersion,
                    tickets,
                    ...(wholeFeatureCheck ? { wholeFeatureCheck } : {}),
                  });
                frozenRefused = true;
                // If this fails, the answered discussion still offers today's Accept step.
                const accepted = await acceptFactoryIdeationVersion(registry, environmentId, {
                  sessionId: session.sessionId,
                  stage: "discuss",
                  versionNumber: result.value.session.currentVersion,
                  shownCriterion: {
                    ...oneStepCriterion,
                    ...(manual ? projectCriterion(check.text) : visibleCriterion(check)),
                  },
                });
                const frozen =
                  AsyncResult.isAsyncResult(accepted) && AsyncResult.isSuccess(accepted)
                    ? accepted.value.session
                    : undefined;
                // Queue only what was frozen. A refusal or lost reply waits at the Queue step.
                const queued =
                  mayQueue &&
                  frozen?.stage === "ready_for_build" &&
                  frozen.frozenCriteriaSha256 &&
                  frozen.frozenCriteria?.length
                    ? approvedSubmitInput(projectId, frozen.sessionId, {
                        revision: frozen.intentRevision,
                        hash: frozen.frozenCriteriaSha256,
                        criteria: frozen.frozenCriteria,
                      })
                    : null;
                if (frozen && queued) {
                  const hash = frozen.frozenCriteriaSha256!;
                  const outcome = await submitManualPmPush(registry, environmentId, {
                    ...queued,
                    requestId,
                  }).catch(() => undefined);
                  const key = {
                    sessionId: frozen.sessionId,
                    revision: frozen.intentRevision,
                    hash,
                  };
                  setSubmission(
                    outcome && AsyncResult.isSuccess(outcome)
                      ? { ...key, workItemId: outcome.value.workItem.workItemId }
                      : {
                          ...key,
                          failure:
                            shownQueueRefusal(
                              outcome && AsyncResult.isFailure(outcome)
                                ? Option.getOrNull(Cause.findErrorOption(outcome.cause))
                                : null,
                            ) ?? "unknown",
                        },
                  );
                }
                return accepted;
              },
              () =>
                frozenRefused
                  ? gt`Your wording was saved but not frozen. Check it below, then accept it.`
                  : null,
            );
          }}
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

      {missingDiscussion && (
        <p role="alert" className="text-destructive">
          {gt`The current discussion is unavailable. Refresh the request before accepting it.`}
        </p>
      )}
      {showVersionAccept ? (
        <PmVersionAcceptCard
          stage={session.stage}
          versionNumber={session.currentVersion}
          {...(summary !== undefined ? { summary } : {})}
          openQuestionCount={openQuestionCount}
          isOwner={isOwner && canStart}
          shortPathOffer={shortPathOffer}
          busy={busy}
          {...(requestChanges ? { onRequestChanges: requestChanges } : {})}
          onAcceptVersion={(versionNumber) =>
            runAction(async () => {
              const accepted = await acceptFactoryIdeationVersion(registry, environmentId, {
                sessionId: session.sessionId,
                stage: session.stage,
                versionNumber,
              });
              // Guided wording yields one ticket restating it, so approving it is no new decision.
              // If approval fails, the accepted draft still shows its own Approve button.
              const next =
                guided && AsyncResult.isSuccess(accepted) ? accepted.value.session : null;
              const derived = next?.stage === "draft" ? currentVersion(next)?.content : undefined;
              if (
                !next ||
                !isDraftContent(derived) ||
                derived.drafts.length !== 1 ||
                next.engineerNotes.some(
                  (note) => note.sessionId === next.sessionId && note.text.trim(),
                )
              )
                return accepted;
              const approved = await approveFactoryIdeationDrafts(registry, environmentId, {
                sessionId: next.sessionId,
                versionNumber: next.currentVersion,
                selectedDraftIds: derived.drafts.map((draft) => draft.id),
              });
              return AsyncResult.isSuccess(approved) ? approved : accepted;
            })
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

      {showDraftApprove && !drafts && (
        <p
          role="alert"
          className="text-destructive"
        >{gt`This draft is incomplete or out of date. Refresh the request before approving it.`}</p>
      )}
      {showDraftApprove && drafts ? (
        <PmDraftApproveCard
          cost={
            <BuildCost environmentId={environmentId} projectId={projectId} requestId={requestId} />
          }
          versionNumber={session.currentVersion}
          hold={openQuestionCount > 0}
          drafts={drafts}
          {...(isDraftContent(content) && content.wholeFeatureCheck
            ? { wholeFeatureCheck: visibleAnswerText(content.wholeFeatureCheck) }
            : {})}
          isOwner={isOwner && canStart}
          busy={busy}
          {...(requestChanges ? { onRequestChanges: requestChanges } : {})}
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
  return (
    <>
      {status}
      {editBrief}
      <Activity mode={unavailable || editBrief ? "hidden" : "visible"}>{panel}</Activity>
    </>
  );
}

function IdeationPanelWithResolvedRoles(props: FactoryIdeationSlotProps & { focusBrief: boolean }) {
  const gt = useGT();
  const identity = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId: props.environmentId, input: {} }),
  );
  const principal = identity.error ? undefined : identity.data?.principal;
  const [actorId, setActorId] = useState(principal?.actorId);
  if (principal && principal.actorId !== actorId) setActorId(principal.actorId);
  const roles = props.actorRoles ?? principal?.rolesByProject[props.projectId] ?? [];
  return (
    <>
      {!principal &&
        (identity.isPending ? (
          <p role="status">{gt`Checking project access…`}</p>
        ) : (
          <div className="space-y-2">
            <p role="alert">{gt`Could not confirm your Factory account. Check project access and retry.`}</p>
            <Button size="compact" onClick={identity.refresh}>{gt`Retry`}</Button>
          </div>
        ))}
      {actorId && (
        <Activity mode={principal ? "visible" : "hidden"}>
          <IdeationPanelConnected
            {...props}
            key={JSON.stringify([props.environmentId, props.projectId, props.requestId, actorId])}
            actorId={actorId}
            actorRoles={roles}
          />
        </Activity>
      )}
    </>
  );
}

/**
 * Factory PM Ideation & YOLO/YEET slot mounted in `ChatView`.
 * Fetch on first open and retain unsent answers while collapsed in this chat.
 */
export function FactoryIdeationSlot(props: FactoryIdeationSlotProps) {
  const gt = useGT();
  const fromBoard = useLocation({ select: (location) => location.hash === "factory-plan-change" });
  const touch = useMediaQuery({ pointer: "coarse" });
  const [expanded, setExpanded] = useState<boolean | null>(
    props.defaultOpen || fromBoard ? true : null,
  );
  const open = expanded === true;

  return (
    <div
      id="factory-plan-change"
      data-testid="factory-ideation-slot"
      className="rounded-md border border-border/70 bg-card/60 text-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-foreground">{gt`Plan a change`}</span>
          <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {gt`Brief and questions`}
          </span>
        </div>
        <button
          type="button"
          data-testid="factory-ideation-toggle"
          aria-expanded={open}
          onClick={() => setExpanded(!open)}
          className="rounded border border-border px-2 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          {open ? gt`Hide` : gt`Open`}
        </button>
      </div>

      {expanded !== null ? (
        <div
          hidden={!open}
          data-testid="factory-ideation-body"
          className="border-t border-border/60 p-2.5"
        >
          <IdeationPanelWithResolvedRoles {...props} focusBrief={fromBoard && open && !touch} />
        </div>
      ) : null}
    </div>
  );
}
