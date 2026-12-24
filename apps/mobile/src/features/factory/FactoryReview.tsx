import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryDecisionsDecideInput } from "@t3tools/contracts/factoryDecisionsRpc";
import type { VerificationArtifact } from "@t3tools/contracts/factoryEvidence";
import { isPersonLook } from "@t3tools/contracts/factoryExecution";
import { parsePersonLook } from "@t3tools/contracts/factoryIdeation";
import { memberDisplayName } from "@t3tools/client-runtime/state/factory-collaboration";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  lookOnWebText,
  remoteProofText,
  unprovenChangeText,
  needsDecisionNote,
  personLookText,
  reviewDecisionText,
  reviewTicket,
  reviewMessage,
  skippedTicketReview,
  inboxTitle,
  itemName,
  itemText,
  comparisonFor,
  comparisonMessage,
  deliveryStop,
  checkReportedProof,
  requestCost,
  type Row,
} from "@t3tools/shared/factoryInbox";
import * as Crypto from "expo-crypto";
import { useGT } from "gt-react-native";
import { useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Image, Pressable, View } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  answered,
  checkResultText,
  displayableProof,
  proofStatus,
  reviewHeader,
  reviewChanged,
  draftDecisionChanged,
  reviewForActor,
  submissionKey,
  rememberSubmission,
  resumeReview,
  type Submission,
  matchesReceipt,
  decisionAttempt,
  reviewUpdate,
  reviewActions,
  type Review,
} from "./inboxModel";
import { decisionReceipt, decide, proofImage, readReview } from "./inboxRpc";
import { AnswerQuestion } from "./BuilderQuestion";
import { useOpenFactory } from "./useOpenFactory";

type ServerRow = Row & {
  actor: Review["principal"]["actorId"];
  environmentId: EnvironmentId;
  label: string;
  projectName: string;
};

function Proof({
  title,
  artifact,
  environmentId,
  onReady,
}: {
  title: string;
  artifact: VerificationArtifact;
  environmentId: EnvironmentId;
  onReady: (ready: boolean) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [uri, setUri] = useState<string | null>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the authenticated proof read when the reviewer leaves this build.
  useEffect(() => {
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      proofImage,
      { environmentId, input: artifact },
      { signal: controller.signal, reportFailure: false },
    ).then((result) => {
      if (!controller.signal.aborted) setUri(result._tag === "Success" ? result.value : null);
    });
    return () => controller.abort();
  }, [registry, environmentId, artifact]);
  if (!uri)
    return (
      <Text>{uri === null ? gt`Couldn’t load or verify this image.` : gt`Loading proof…`}</Text>
    );
  return (
    <Image
      source={{ uri }}
      resizeMode="contain"
      className="h-80 w-full"
      accessible
      accessibilityLabel={gt`Proof ${{ id: title }}`}
      onLoad={() => onReady(true)}
      onError={() => {
        onReady(false);
        setUri(null);
      }}
    />
  );
}

function Submitted({ submission }: { submission: Submission }) {
  const gt = useGT();
  const navigation = useNavigation();
  const text = reviewDecisionText(gt);
  const { action, rationale } = submission.input;
  return (
    <>
      <Text accessibilityRole="alert" className="font-t3-bold text-lg">
        {action === "send_back"
          ? text.sent
          : action === "reject"
            ? text.rejected
            : gt`Review submitted`}
      </Text>
      <Text>
        {action === "approve"
          ? submission.local
            ? gt`Approval lets a project approver add this build to your project.`
            : gt`A project approver must deliver this build.`
          : action === "send_back"
            ? rationale
            : text.end}
      </Text>
      <Button label={gt`Back to list`} onPress={() => navigation.goBack()} />
    </>
  );
}

function Decision({
  online,
  previous,
  review,
  note,
  setNote,
  environmentId,
  refresh,
  replace,
  checkStatus,
}: {
  online: boolean;
  previous: Submission | undefined;
  review: Review;
  note: string;
  setNote: (value: string) => void;
  environmentId: EnvironmentId;
  refresh: () => void;
  replace: (next: Review | null, elsewhere: boolean) => void;
  checkStatus: () => void;
}) {
  const gt = useGT();
  const read = useAtomCommand(readReview, { reportFailure: false });
  const lookup = useAtomCommand(decisionReceipt, { reportFailure: false });
  const send = useAtomCommand(decide, { reportFailure: false });
  const allowed = useAtomValue(decide.permissionAtom(environmentId));
  const [attempt] = useState(() => decisionAttempt(previous?.input));
  const [submitted, setSubmitted] = useState<FactoryDecisionsDecideInput | undefined>(
    previous?.input,
  );
  const [state, setState] = useState<"ready" | "checking" | "sent" | "unknown">("ready");
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const active = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A native confirmation can outlive the selected run or connection.
  useEffect(() => {
    active.current = online;
    return () => {
      active.current = false;
    };
  }, [online]);
  const actions = allowed ? reviewActions(review) : null;
  const text = reviewDecisionText(gt);
  const [ticketId, setTicketId] = useState(previous?.input.correction?.ticketId);
  const fix = actions?.sendBack;
  const ticket = reviewTicket(fix, ticketId);
  const { candidate, artifacts } = review;
  const report = review.report && checkReportedProof(review.report, artifacts.artifacts);
  const images = artifacts.artifacts.filter(
    (a) =>
      displayableProof(a.mimeType) &&
      report?.verdicts.some((v) => v.artifactIds.includes(a.artifactId)),
  );
  const ready = images.every((a) => loaded.has(a.artifactId));
  const approve = actions?.approve && ready;
  const busy = !online || state === "checking" || state === "sent";
  const approval =
    review.row.operation?.deliveryTarget === "local"
      ? gt`Approval lets a project approver add this build to your project.`
      : gt`A project approver must deliver this build.`;
  const missingNote = (action: FactoryDecisionsDecideInput["action"]) =>
    !note.trim() && (!actions || needsDecisionNote(actions.decision, action));
  const noteOptional = !!actions?.approve && !needsDecisionNote(actions.decision, "approve");
  const noteLabel = noteOptional
    ? gt`Your note (optional if you approve)`
    : gt`Decision rationale (required)`;
  const disabled = (action: FactoryDecisionsDecideInput["action"]) =>
    busy ||
    missingNote(action) ||
    (!!submitted && (state === "unknown" || submitted.action !== action));
  const submit = async (action: FactoryDecisionsDecideInput["action"]) => {
    if (!active.current || busy || missingNote(action)) return;
    setState("checking");
    let current: Review | null = null;
    const result = await attempt(
      review,
      action,
      note,
      async () => {
        const next = await read({ environmentId, item: review.row.item });
        if (next._tag !== "Success") throw new Error("Review unavailable");
        current = reviewForActor(next.value, review.principal.actorId);
        return active.current ? current : null;
      },
      () => CommandId.make("decide:" + Crypto.randomUUID()),
      async (input) => {
        if (!active.current) return false;
        rememberSubmission(submissionKey(environmentId, review.principal.actorId, review.row), {
          input,
          local: review.row.operation?.deliveryTarget === "local",
        });
        setSubmitted(input);
        const response = await send({ environmentId, input });
        const receipt =
          response._tag === "Success"
            ? response
            : await lookup({ environmentId, input: { decisionId: input.decisionId } });
        return (
          receipt._tag === "Success" &&
          matchesReceipt(input, review.principal.actorId, receipt.value.decision)
        );
      },
      ticket?.id,
    ).catch(() => "unknown");
    if (result === "ignored" || !active.current) return;
    if (result === "changed" && actions && !previous) {
      const { decisionId } = actions.decision;
      const latest = await lookup({ environmentId, input: { decisionId } });
      if (!active.current) return;
      const decision = latest._tag === "Success" ? latest.value.decision : null;
      const elsewhere = decision?.decisionId === decisionId && answered(decision);
      if (elsewhere || draftDecisionChanged(review, current)) setNote("");
      replace(current, elsewhere);
    }
    if (result === "unknown" || (result === "changed" && previous)) checkStatus();
    setState(result === "sent" ? "sent" : result === "changed" ? "ready" : "unknown");
    refresh();
  };
  const confirm = (action: FactoryDecisionsDecideInput["action"]) => {
    const label = action === "approve" ? text.approve : action === "reject" ? text.stop : text.send;
    const message = action === "approve" ? approval : action === "reject" ? text.end : text.cost;
    void Dialog.confirm({
      title: label,
      message: [message, action === "send_back" && ticket?.title, note.trim()]
        .filter(Boolean)
        .join("\n\n"),
      confirmText: label,
      destructive: action === "reject",
      onConfirm: () => void submit(action),
    });
  };
  const update = reviewUpdate(review);
  const judgment = candidate.projectJudgment;
  const look = !!judgment && isPersonLook(judgment);
  const lookStatus = personLookText(
    judgment?.confirmed ? { judgedBy: judgment.confirmed.actor } : {},
    gt,
    (id) => memberDisplayName(review.access.members, id),
  );
  const unproven =
    review.row.operation?.unprovenChange?.candidateId === candidate.manifest.candidateId
      ? review.row.operation.unprovenChange
      : undefined;
  const checks = candidate.projectJudgment?.commands ?? candidate.projectChecks ?? [];
  return (
    <>
      {update !== undefined && (
        <Text>
          {gt`Update required`} {update}
        </Text>
      )}
      {candidate.verification?.status === "stale" && (
        <Text>{candidate.verification.detail ?? gt`Status unavailable`}</Text>
      )}
      {actions && <Text className="font-t3-bold text-lg">{actions.decision.title}</Text>}
      {report?.criteria.map((c) => {
        const op = review.row.operation;
        const comparison = comparisonFor(
          op?.verification === "verified" &&
            (!op.comparisonCandidateId ||
              op.comparisonCandidateId === candidate.manifest.candidateId)
            ? op
            : undefined,
          c.criterionId,
        );
        const verdict = report.verdicts.find((v) => v.criterionId === c.criterionId);
        return (
          <View key={c.criterionId} className="gap-2 rounded-2xl bg-grouped-card p-4">
            <Text className="font-t3-bold">{c.title}</Text>
            <Text>{c.expectationText}</Text>
            {comparison && comparison.state !== "not_already_true" && (
              <Text className="font-t3-medium text-warning-foreground">
                {comparisonMessage(comparison, gt)}
              </Text>
            )}
            <Text className="font-t3-medium">
              {checkResultText(
                verdict,
                candidate.manifest,
                gt,
                parsePersonLook(c.expectationText) === null ? undefined : lookStatus,
              )}
            </Text>
            {verdict?.observedSummary ? <Text>{verdict.observedSummary}</Text> : null}
            {verdict?.artifactIds.some(
              (id) => !images.some((image) => image.artifactId === id),
            ) && (
              <Text className="text-warning-foreground">{gt`Open the web app to see the rest of the proof for this check.`}</Text>
            )}
            {images
              .filter((a) => verdict?.artifactIds.includes(a.artifactId))
              .map((a) => (
                <Proof
                  key={a.artifactId}
                  title={c.title}
                  artifact={a}
                  environmentId={environmentId}
                  onReady={(ok) => setLoaded((old) => proofStatus(old, a.artifactId, ok))}
                />
              ))}
          </View>
        );
      })}
      {!report && <Text>{gt`Status unavailable`}</Text>}
      {look && !judgment.confirmed && (
        <Text className="font-t3-medium">{gt`Open the web app to look at this build. You can tick what you see and approve it there.`}</Text>
      )}
      {unproven && (
        <Text className="font-t3-medium">
          {unproven.judgedBy
            ? unprovenChangeText(unproven, gt, (id) => memberDisplayName(review.access.members, id))
            : lookOnWebText(unproven, gt)}
        </Text>
      )}
      {!look &&
        judgment?.criteria.map((c) => (
          <Text key={c.id}>
            {c.title} · {c.expectation}
          </Text>
        ))}
      {checks.map((check) => {
        const changedCount = "changedCount" in check ? check.changedCount : check.changed.length;
        return (
          <View key={check.command} className="gap-2">
            <Text>
              {check.command} ·{" "}
              {check.status === "passed"
                ? gt`Passed`
                : check.status === "failed"
                  ? gt`Failed`
                  : gt`Status unavailable`}
            </Text>
            {changedCount > 0 && (
              <Text className="text-warning-foreground">
                {gt`Changed check files`} ({changedCount}) · {check.changed.join(", ")}
                {changedCount > check.changed.length && (
                  <> {gt`and ${{ count: changedCount - check.changed.length }} more`}</>
                )}
                {"\n"}
                {gt`The commands run files from this build, so changed tests or scripts can change the result.`}
              </Text>
            )}
          </View>
        );
      })}
      {review.row.operation?.feature?.tickets.map((ticket) =>
        ticket.reviewSkipped &&
        !candidate.secondReviews?.some(
          (review) => review.ticket === ticket.id && review.status === "skipped",
        ) ? (
          <Text key={ticket.id}>
            {ticket.title} · {skippedTicketReview(gt)}
          </Text>
        ) : null,
      )}
      {candidate.secondReviews && (
        <View className="gap-2 rounded-2xl bg-grouped-card p-4">
          <Text className="font-t3-bold">{gt`Second model’s opinion`}</Text>
          {(!candidate.secondReviews.length ||
            candidate.secondReviews.some((r) => r.ticket !== null)) && (
            <Text>{gt`Second reviews cover individual tickets. The combined result was not reviewed by the second model.`}</Text>
          )}
          {!candidate.secondReviews.length && (
            <Text>{gt`The ticket reviews could not be matched to this build.`}</Text>
          )}
          {candidate.secondReviews.map((r) => (
            <View key={r.ticket ?? r.head}>
              {r.ticket && <Text>{r.ticket}</Text>}
              <Text>
                {gt`Built by ${{ builder: r.builder ?? gt`not known` }}`} ·{" "}
                {gt`Reviewed by ${{ reviewer: r.reviewer ?? gt`not known` }}`}
              </Text>
              {["failed", "unknown", "estimated"].includes(r.status) && (
                <Text>{gt`The second review did not finish`}</Text>
              )}
              <Text>{reviewMessage(r, gt)}</Text>
            </View>
          ))}
        </View>
      )}
      {state === "sent" && submitted ? (
        <Submitted
          submission={{ input: submitted, local: review.row.operation?.deliveryTarget === "local" }}
        />
      ) : actions && (actions.approve || actions.reject) ? (
        <>
          {fix?.previousNote && (
            <Text className="font-t3-medium">{gt`Version ${{ version: fix.version }}, after your note: ${{ note: fix.previousNote }}`}</Text>
          )}
          {actions.approve && <Text>{approval}</Text>}
          <Text>
            {noteOptional
              ? gt`Anything other than approving needs a short note first.`
              : gt`Your note: what should change, or why you approve or stop`}
          </Text>
          <TextInput
            multiline
            editable={!busy && !submitted}
            value={note}
            onChangeText={setNote}
            placeholder={noteLabel}
            accessibilityLabel={noteLabel}
          />
          {state === "unknown" && submitted && (
            <>
              <Text accessibilityRole="alert">{gt`Could not confirm the decision. Refresh to check its status before trying again.`}</Text>
              <Button label={gt`Refresh`} disabled={busy} onPress={checkStatus} />
            </>
          )}
          {state === "unknown" && !submitted && (
            <Text accessibilityRole="alert">{gt`Status unavailable`}</Text>
          )}
          {actions.approve && (
            <Button
              fullWidth
              tone="primary"
              label={text.approve}
              disabled={disabled("approve") || !approve}
              onPress={() => confirm("approve")}
            />
          )}
          {fix && (
            <>
              <Text>{text.cost}</Text>
              {fix.blocked !== null ? (
                <Text accessibilityRole="alert">{fix.blocked}</Text>
              ) : (
                <>
                  {fix.tickets.length > 1 && (
                    <Text className="font-t3-medium">{gt`Which ticket needs a fix?`}</Text>
                  )}
                  {fix.tickets.length === 1 ? (
                    <Text>{ticket?.title}</Text>
                  ) : (
                    fix.tickets.map((choice) => (
                      <Pressable
                        key={choice.id}
                        accessibilityRole="radio"
                        accessibilityLabel={choice.title}
                        accessibilityState={{
                          checked: ticket?.id === choice.id,
                          disabled: busy || !!submitted,
                        }}
                        disabled={busy || !!submitted}
                        onPress={() => setTicketId(choice.id)}
                        className="min-h-12 flex-row items-center gap-3 rounded-xl bg-grouped-card px-4 py-2"
                      >
                        <View className="size-5 items-center justify-center rounded-full border border-foreground-muted">
                          {ticket?.id === choice.id && (
                            <View className="size-3 rounded-full bg-primary" />
                          )}
                        </View>
                        <Text className="flex-1">{choice.title}</Text>
                      </Pressable>
                    ))
                  )}
                  {ticket && ticket.rebuilds > 1 && (
                    <Text>{gt`This also rebuilds dependent tickets. Total tickets to rebuild: ${{ count: ticket.rebuilds }}.`}</Text>
                  )}
                  {note.length > 1000 && (
                    <Text accessibilityRole="alert">{gt`Describe the change in 1 to 1,000 characters.`}</Text>
                  )}
                  <Button
                    fullWidth
                    label={text.send}
                    disabled={
                      disabled("send_back") ||
                      note.length > 1000 ||
                      (fix.tickets.length > 0 && !ticket)
                    }
                    onPress={() => confirm("send_back")}
                  />
                </>
              )}
            </>
          )}
          {actions.reject && (
            <>
              <Text>{text.end}</Text>
              <Button
                fullWidth
                tone="danger"
                label={text.stop}
                disabled={disabled("reject")}
                onPress={() => confirm("reject")}
              />
            </>
          )}
        </>
      ) : null}
    </>
  );
}

export function FactoryReview({
  row,
  connected,
  refresh,
  note,
  setNote,
}: {
  row: ServerRow;
  connected: boolean;
  refresh: () => void;
  note: string;
  setNote: (value: string) => void;
}) {
  const gt = useGT();
  const { environmentId, actor } = row;
  const registry = useContext(RegistryContext);
  const openFactory = useOpenFactory(environmentId);
  const sessionId = useEnvironmentSessionId(environmentId);
  const session = useMemo(
    () => (connected && sessionId ? { sessionId } : null),
    [connected, sessionId],
  );
  const [view, setView] = useState<{
    review?: Review | null;
    status: "ready" | "failed" | "sent" | "unknown" | "changed" | "elsewhere";
    saved?: Submission;
    revision: number;
    generation: number;
    session?: { sessionId: string };
  }>({ status: "ready", revision: 0, generation: 0 });
  const { review, revision } = view;
  const header = reviewHeader(row, review);
  const { item, operation } = header;
  const stop = deliveryStop(header, gt);
  const requestId = operation?.requestId ?? item.requestId;
  const hasRun = !!row.operation?.runId && !!requestId;
  // A builder that waits for an answer has no result to review yet.
  const question = row.operation?.question;
  const inspect = hasRun && !question;
  const [opened, setOpened] = useState(row.item);
  const retry = () => setOpened({ ...row.item });
  const key = submissionKey(environmentId, actor, header);
  const reconcileDraft = useEffectEvent((result: Awaited<ReturnType<typeof resumeReview>>) => {
    if (
      ("clearNote" in result && result.clearNote) ||
      (result.review !== undefined && draftDecisionChanged(review, result.review))
    ) {
      setNote("");
    } else if ("draft" in result && result.draft !== undefined && !note) {
      setNote(result.draft);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the previous command before reading a queue which may no longer contain it.
  useEffect(() => {
    if (!inspect || !session) return;
    const controller = new AbortController();
    const options = { signal: controller.signal, reportFailure: false };
    void resumeReview(
      key,
      actor,
      async (input) => {
        const result = await runAtomCommand(
          registry,
          decisionReceipt,
          { environmentId, input: { decisionId: input.decisionId } },
          options,
        );
        return result._tag === "Success" ? result.value.decision : null;
      },
      async () => {
        const result = await runAtomCommand(
          registry,
          readReview,
          { environmentId, item: opened },
          options,
        );
        if (result._tag !== "Success") throw new Error("Review unavailable");
        return reviewForActor(result.value, actor);
      },
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        reconcileDraft(result);
        setView((old) => {
          const changed =
            result.status === "changed" ||
            (result.review !== undefined && reviewChanged(old.review, result.review));
          return {
            ...old,
            ...result,
            saved: result.saved,
            session,
            generation: old.generation + 1,
            revision: old.revision + Number(changed),
          };
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setView((old) => ({ ...old, status: "failed" }));
      });
    return () => controller.abort();
  }, [registry, environmentId, actor, key, opened, inspect, session]);
  const location = remoteProofText(operation, gt);
  return (
    <>
      <Text className="text-foreground-muted">
        {row.label} · {row.projectName}
      </Text>
      <Text className="font-t3-bold text-xl">{itemName(item)}</Text>
      {itemText(item) && <Text className="text-foreground-muted">{itemText(item)}</Text>}
      <Text>{inboxTitle(header, gt)}</Text>
      {question && <AnswerQuestion environmentId={environmentId} question={question} />}
      {stop && <Text>{stop.action}</Text>}
      {location && <Text>{location}</Text>}
      {operation?.builderNote ? <Text>{operation.builderNote}</Text> : null}
      <Text>
        {gt`Request spend`} ·{" "}
        {operation?.spendUsd == null ? gt`Unknown` : requestCost.format(operation.spendUsd)}
      </Text>
      {view.status === "elsewhere" ? (
        <Text accessibilityRole="alert">{gt`This decision was answered elsewhere.`}</Text>
      ) : (
        revision > 0 && (
          <Text accessibilityRole="alert">{gt`This item changed. Review it again before deciding.`}</Text>
        )
      )}
      {inspect &&
        (view.status === "sent" && view.saved ? (
          <Submitted submission={view.saved} />
        ) : view.status === "failed" || view.status === "unknown" ? (
          <>
            <Text accessibilityRole="alert">
              {view.status === "unknown"
                ? gt`Could not confirm the decision. Refresh to check its status before trying again.`
                : gt`Status unavailable`}
            </Text>
            <Button label={gt`Refresh`} disabled={!session} onPress={retry} />
          </>
        ) : review === null ? (
          <Text>{gt`This item is no longer waiting for you.`}</Text>
        ) : review ? (
          <Decision
            key={view.generation}
            online={!!session && view.session === session}
            checkStatus={retry}
            previous={view.saved}
            note={view.saved?.input.rationale ?? note}
            setNote={setNote}
            review={review}
            environmentId={environmentId}
            refresh={refresh}
            replace={(next, elsewhere) => {
              setView((old) => ({
                ...old,
                status: elsewhere ? "elsewhere" : "changed",
                review: next,
                revision: old.revision + 1,
                generation: old.generation + 1,
                saved: undefined,
              }));
            }}
          />
        ) : (
          <Text>{gt`Checking…`}</Text>
        ))}
      <Text className="text-foreground-muted">{gt`Open the web app to try the build or finish a review that needs more steps.`}</Text>
      <Button
        label={gt`Open on the web`}
        disabled={openFactory === null}
        onPress={() => void openFactory?.(item.projectId, hasRun ? "run" : "board", requestId)}
      />
    </>
  );
}
