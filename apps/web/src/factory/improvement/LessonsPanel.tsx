import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { BuilderLessonStatus, BuilderLessonView } from "@t3tools/contracts/factoryImprovement";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useId, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { formatFullTimestamp } from "../../timestampFormat";
import { factoryLocation } from "../workspace/factoryLocation";
import {
  decideBuilderLesson,
  factoryImprovementEnvironment,
  withdrawBuilderLesson,
} from "./improvementRpc";

export type LessonAction = "approve" | "reject" | "withdraw";

const STATUS_ORDER: ReadonlyArray<BuilderLessonStatus> = [
  "flagged",
  "proposed",
  "approved",
  "rejected",
  "withdrawn",
];

const ACTIONS: Record<BuilderLessonStatus, ReadonlyArray<LessonAction>> = {
  proposed: ["approve", "reject"],
  approved: ["withdraw"],
  flagged: ["approve", "withdraw"],
  rejected: [],
  withdrawn: [],
};

// The server writes refusals (self-approval, wrong state, not an owner) for a person to read.
function refusalMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.trim().length > 0
  ) {
    return error.message;
  }
  return String(error);
}

interface LessonsPanelConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export function LessonsPanelConnected({ environmentId, projectId }: LessonsPanelConnectedProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const lessons = useEnvironmentQuery(
    factoryImprovementEnvironment.listLessons({ environmentId, input: { projectId } }),
  );
  const canDecide = useAtomValue(
    factoryImprovementEnvironment.decideLesson.permissionAtom(environmentId),
  );
  const canWithdraw = useAtomValue(
    factoryImprovementEnvironment.withdrawLesson.permissionAtom(environmentId),
  );
  const act = async (lessonId: string, action: LessonAction, note: string) => {
    const base = { projectId, lessonId, note };
    const result =
      action === "withdraw"
        ? await withdrawBuilderLesson(registry, environmentId, base)
        : await decideBuilderLesson(registry, environmentId, { ...base, decision: action });
    if (AsyncResult.isSuccess(result)) {
      lessons.refresh();
      return;
    }
    throw new Error(
      AsyncResult.isFailure(result)
        ? refusalMessage(result.cause)
        : gt`The request did not finish. Refresh and try again.`,
    );
  };
  return (
    <LessonsPanel
      environmentId={environmentId}
      projectId={projectId}
      lessons={lessons.data?.lessons ?? []}
      loadError={lessons.error}
      loading={lessons.isPending && !lessons.data}
      canDecide={canDecide}
      canWithdraw={canWithdraw}
      onRefresh={lessons.refresh}
      onAct={act}
    />
  );
}

export interface LessonsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly lessons: ReadonlyArray<BuilderLessonView>;
  readonly loadError: string | null;
  readonly loading: boolean;
  readonly canDecide: boolean;
  readonly canWithdraw: boolean;
  readonly onRefresh: () => void;
  /** Rejects with the server's refusal as the error message. */
  readonly onAct: (lessonId: string, action: LessonAction, note: string) => Promise<void>;
}

/** A project owner's review of the lessons Factory proposes to every builder in the project. */
export function LessonsPanel(props: LessonsPanelProps) {
  const gt = useGT();
  const all = props.lessons;
  const heading = (status: BuilderLessonStatus) =>
    ({
      flagged: gt`Flagged`,
      proposed: gt`Waiting for a decision`,
      approved: gt`Approved`,
      rejected: gt`Rejected`,
      withdrawn: gt`Withdrawn`,
    })[status];

  return (
    <section
      data-testid="lessons-panel"
      aria-labelledby="factory-lessons-title"
      className="mx-auto max-w-3xl space-y-4"
    >
      <header className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <h2 id="factory-lessons-title" className="text-base font-semibold">
            {gt`Builder lessons`}
          </h2>
          <Button size="xs" variant="outline" onClick={props.onRefresh}>
            {gt`Refresh`}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {gt`Factory proposes a lesson when builders were corrected the same way in independent runs. Approved and flagged lessons are added to every builder prompt in this project.`}
        </p>
      </header>
      {props.loadError ? (
        <p
          role="alert"
          className="rounded border border-destructive/40 p-3 text-sm text-destructive"
        >
          {gt`Could not load lessons: ${{ error: props.loadError }}`}
        </p>
      ) : props.loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {gt`Loading lessons…`}
        </p>
      ) : all.length === 0 ? (
        <p role="status" className="rounded border p-3 text-sm text-muted-foreground">
          {gt`No lessons yet. Factory proposes one after builders are corrected the same way in two independent runs.`}
        </p>
      ) : (
        STATUS_ORDER.map((status) => {
          const group = all.filter((lesson) => lesson.status === status);
          if (group.length === 0) return null;
          return (
            <section key={status} aria-label={heading(status)} className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {heading(status)} ({group.length})
              </h3>
              <ul className="space-y-2">
                {group.map((lesson) => (
                  <LessonCard key={lesson.lessonId} lesson={lesson} {...props} />
                ))}
              </ul>
            </section>
          );
        })
      )}
    </section>
  );
}

interface LessonCardProps extends LessonsPanelProps {
  readonly lesson: BuilderLessonView;
}

function LessonCard({
  environmentId,
  projectId,
  lesson,
  canDecide,
  canWithdraw,
  onAct,
}: LessonCardProps) {
  const gt = useGT();
  const noteId = useId();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [action, setAction] = useState<LessonAction | null>(null);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const when = (ms: number) => formatFullTimestamp(new Date(ms).toISOString(), timestampFormat);
  const flagged = lesson.status === "flagged";
  const actionLabel = (value: LessonAction) =>
    value === "approve"
      ? flagged
        ? gt`Approve again`
        : gt`Approve`
      : value === "reject"
        ? gt`Reject`
        : gt`Withdraw`;
  const notePrompt =
    action === "approve"
      ? flagged
        ? gt`Why should builders keep this lesson? Approving again clears the flag.`
        : gt`Why should every builder in this project follow this lesson?`
      : action === "reject"
        ? gt`Why is this lesson wrong or not worth teaching?`
        : gt`Why should builders stop getting this lesson?`;

  const submit = async (chosen: LessonAction) => {
    const trimmed = note.trim();
    if (trimmed.length === 0) return;
    setPending(true);
    setRefusal(null);
    const failure = await onAct(lesson.lessonId, chosen, trimmed).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    setPending(false);
    if (failure === null) {
      setAction(null);
      setNote("");
    } else {
      setRefusal(failure);
    }
  };

  const statusBadge = (
    <Badge
      size="sm"
      variant={
        flagged
          ? "warning"
          : lesson.status === "approved"
            ? "success"
            : lesson.status === "proposed"
              ? "info"
              : "secondary"
      }
    >
      {
        {
          flagged: gt`Flagged, still reaching builders`,
          proposed: gt`Proposed`,
          approved: gt`Approved, reaching builders`,
          rejected: gt`Rejected`,
          withdrawn: gt`Withdrawn`,
        }[lesson.status]
      }
    </Badge>
  );

  return (
    <li
      data-testid={`lesson-${lesson.lessonId}`}
      className="space-y-2 rounded-md border bg-card/60 p-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        {statusBadge}
        <code className="truncate text-2xs text-muted-foreground">{lesson.signature}</code>
      </div>
      <p className="whitespace-pre-wrap">{lesson.text}</p>
      {flagged && (
        <div
          role="note"
          className="space-y-1 rounded border border-warning/40 bg-warning/10 p-2 text-xs"
        >
          {lesson.flaggedReason && (
            <p>{gt`The regression check flagged this lesson: ${{ reason: lesson.flaggedReason }}`}</p>
          )}
          <p className="font-medium">
            {gt`Builders still get this lesson until you withdraw it. Approve it again to keep it and clear the flag.`}
          </p>
        </div>
      )}
      <dl className="grid gap-x-3 gap-y-0.5 text-xs text-muted-foreground sm:grid-cols-[auto_1fr]">
        <dt>{gt`Proposed by`}</dt>
        <dd>
          {lesson.createdBy} · {when(lesson.createdAtMs)}
        </dd>
        {lesson.decidedBy && lesson.decidedAtMs !== null && (
          <>
            <dt>{gt`Last decided by`}</dt>
            <dd>
              {lesson.decidedBy} · {when(lesson.decidedAtMs)}
            </dd>
          </>
        )}
        {lesson.decisionNote && (
          <>
            <dt>{gt`Note`}</dt>
            <dd className="whitespace-pre-wrap text-foreground">{lesson.decisionNote}</dd>
          </>
        )}
      </dl>
      {lesson.evidence && lesson.evidence.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">
            {gt`Evidence (${{ count: lesson.evidence.length }})`}
          </summary>
          <ul className="mt-1 space-y-1">
            {lesson.evidence.map((item) => (
              <li
                key={`${item.failingRunId}\n${item.passingRunId}`}
                className="flex flex-wrap gap-x-2"
              >
                <span>
                  {item.sourceKind === "review_correction"
                    ? gt`Reviewers asked for changes`
                    : item.sourceKind === "verifier_failure"
                      ? gt`A verifier check failed`
                      : item.sourceKind}
                </span>
                <span className="text-muted-foreground">
                  {gt`Failed in ${{ failing: item.failingRunId }}, passed in ${{ passing: item.passingRunId }}`}
                </span>
                {item.requestId && (
                  <Link
                    {...factoryLocation(
                      environmentId,
                      projectId,
                      "run",
                      FactoryRequestId.make(item.requestId),
                    )}
                    className="text-info hover:underline"
                  >
                    {gt`Open run`}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {ACTIONS[lesson.status].length > 0 && (
        <div className="space-y-2">
          {action === null ? (
            <div className="flex flex-wrap gap-1.5">
              {ACTIONS[lesson.status].map((value) => (
                <Button
                  key={value}
                  size="xs"
                  variant={value === "approve" ? "default" : "outline"}
                  disabled={value === "withdraw" ? !canWithdraw : !canDecide}
                  onClick={() => {
                    setAction(value);
                    setRefusal(null);
                  }}
                >
                  {actionLabel(value)}
                </Button>
              ))}
            </div>
          ) : (
            <form
              className="space-y-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void submit(action);
              }}
            >
              <label htmlFor={noteId} className="block text-xs font-medium">
                {notePrompt}
              </label>
              <Textarea
                id={noteId}
                value={note}
                required
                onChange={(event) => setNote(event.currentTarget.value)}
              />
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="submit"
                  size="xs"
                  variant={action === "approve" ? "default" : "destructive-outline"}
                  disabled={pending || note.trim().length === 0}
                >
                  {actionLabel(action)}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => {
                    setAction(null);
                    setRefusal(null);
                  }}
                >
                  {gt`Cancel`}
                </Button>
              </div>
            </form>
          )}
          {refusal && (
            <p
              role="alert"
              className="rounded border border-destructive/40 p-2 text-xs text-destructive"
            >
              {gt`The server refused this decision: ${{ reason: refusal }}`}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
