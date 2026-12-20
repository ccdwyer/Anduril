import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { CommandId, type EnvironmentId, type VerificationArtifact } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  reviewMessage,
  inboxTitle,
  comparisonFor,
  comparisonMessage,
  deliveryStop,
  checkReportedProof,
  requestCost,
  type Row,
} from "@t3tools/shared/factoryInbox";
import * as Crypto from "expo-crypto";
import { useGT } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Image, View } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { usePreparedConnection, useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { matchesReceipt, decisionAttempt, reviewActions, type Review } from "./inboxModel";
import { decisionReceipt, decide, proofImage, readReview } from "./inboxRpc";

type ServerRow = Row & { environmentId: EnvironmentId; label: string; projectName: string };

function Proof({
  artifact,
  environmentId,
  onReady,
}: {
  artifact: VerificationArtifact;
  environmentId: EnvironmentId;
  onReady: () => void;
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
      accessibilityLabel={gt`Proof ${{ id: artifact.artifactId }}`}
      onLoad={onReady}
      onError={() => setUri(null)}
    />
  );
}

function Decision({
  review,
  environmentId,
  refresh,
  replace,
}: {
  review: Review;
  environmentId: EnvironmentId;
  refresh: () => void;
  replace: (next: Review | null) => void;
}) {
  const gt = useGT();
  const read = useAtomCommand(readReview, { reportFailure: false });
  const lookup = useAtomCommand(decisionReceipt, { reportFailure: false });
  const send = useAtomCommand(decide, { reportFailure: false });
  const allowed = useAtomValue(decide.permissionAtom(environmentId));
  const [attempt] = useState(decisionAttempt);
  const [note, setNote] = useState("");
  const [submitted, setSubmitted] = useState<"approve" | "reject">();
  const [state, setState] = useState<"ready" | "checking" | "sent" | "unknown">("ready");
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const active = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A native confirmation can outlive the selected run or connection.
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const actions = allowed ? reviewActions(review) : null;
  const { candidate, artifacts } = review;
  const report = review.report && checkReportedProof(review.report, artifacts.artifacts);
  const images = artifacts.artifacts.filter(
    (a) =>
      a.mimeType.startsWith("image/") &&
      report?.verdicts.some((v) => v.artifactIds.includes(a.artifactId)),
  );
  const ready = images.every((a) => loaded.has(a.artifactId));
  const approve = actions?.approve && ready;
  const busy = state === "checking" || state === "sent";
  const approval =
    review.row.operation?.deliveryTarget === "local"
      ? gt`Approval lets a project approver add this build to your project.`
      : gt`A project approver must deliver this build.`;
  const submit = async (action: "approve" | "reject") => {
    if (!active.current || busy) return;
    setState("checking");
    let current: Review | null = null;
    const result = await attempt(
      review,
      action,
      note,
      async () => {
        const next = await read({ environmentId, item: review.row.item });
        if (next._tag !== "Success") throw new Error("Review unavailable");
        current = next.value;
        return active.current ? current : null;
      },
      () => CommandId.make("decide:" + Crypto.randomUUID()),
      async (input) => {
        if (!active.current) return false;
        setSubmitted(action);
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
    ).catch(() => "unknown");
    if (result === "ignored" || !active.current) return;
    if (result === "changed") replace(current);
    setState(result === "sent" ? "sent" : result === "changed" ? "ready" : "unknown");
    refresh();
  };
  const confirm = (action: "approve" | "reject") =>
    void Dialog.confirm({
      title:
        action === "approve"
          ? gt`Approve revision ${{ revision: actions?.decision.intentRevision }}`
          : gt`Send back`,
      message: action === "approve" ? approval : note.trim(),
      confirmText: action === "approve" ? gt`Approve` : gt`Send back`,
      destructive: action === "reject",
      onConfirm: () => void submit(action),
    });
  const statuses = {
    pass: gt`Passed`,
    fail: gt`Failed`,
    blocked: gt`Blocked`,
    exception: gt`Exception`,
  };
  const checks = candidate.projectJudgment?.commands ?? candidate.projectChecks ?? [];
  return (
    <>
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
            {comparison && comparison.result.state !== "not_already_true" && (
              <Text className="font-t3-medium text-warning-foreground">
                {comparisonMessage(comparison, gt)}
              </Text>
            )}
            <Text className="font-t3-medium">
              {verdict ? statuses[verdict.verdict] : gt`Status unavailable`}
            </Text>
            {verdict?.observedSummary ? <Text>{verdict.observedSummary}</Text> : null}
            {images
              .filter((a) => verdict?.artifactIds.includes(a.artifactId))
              .map((a) => (
                <Proof
                  key={a.artifactId}
                  artifact={a}
                  environmentId={environmentId}
                  onReady={() => setLoaded((old) => new Set(old).add(a.artifactId))}
                />
              ))}
          </View>
        );
      })}
      {!report && <Text>{gt`Status unavailable`}</Text>}
      {candidate.projectJudgment?.criteria.map((c) => (
        <Text key={c.id}>
          {c.title} · {c.expectation}
        </Text>
      ))}
      {checks.map((check) => (
        <View key={check.command} className="gap-2">
          <Text>
            {check.command} ·{" "}
            {check.status === "passed"
              ? gt`Passed`
              : check.status === "failed"
                ? gt`Failed`
                : gt`Status unavailable`}
          </Text>
          {check.changed.length > 0 && (
            <Text className="text-warning-foreground">
              {gt`Changed check files`} · {check.changed.join(", ")}
              {"\n"}
              {gt`The commands run files from this build, so changed tests or scripts can change the result.`}
            </Text>
          )}
        </View>
      ))}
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
      {state === "sent" ? (
        <Text accessibilityRole="alert">{gt`Review submitted`}</Text>
      ) : actions && (actions.approve || actions.reject) ? (
        <>
          {actions.approve && <Text>{approval}</Text>}
          <TextInput
            multiline
            editable={!busy && !submitted}
            value={note}
            onChangeText={setNote}
            placeholder={gt`Decision rationale (required)`}
            accessibilityLabel={gt`Decision rationale (required)`}
          />
          {state === "unknown" && (
            <Text accessibilityRole="alert">{gt`Could not confirm the decision. Refresh to check its status before trying again.`}</Text>
          )}
          {actions.approve && (
            <Button
              fullWidth
              tone="primary"
              label={gt`Approve revision ${{ revision: actions.decision.intentRevision }}`}
              disabled={busy || submitted === "reject" || !approve || !note.trim()}
              onPress={() => confirm("approve")}
            />
          )}
          {actions.reject && (
            <Button
              fullWidth
              label={gt`Send back`}
              disabled={busy || submitted === "approve" || !note.trim()}
              onPress={() => confirm("reject")}
            />
          )}
        </>
      ) : null}
    </>
  );
}

export function FactoryReview({ row, refresh }: { row: ServerRow; refresh: () => void }) {
  const gt = useGT();
  const { environmentId, item, operation } = row;
  const registry = useContext(RegistryContext);
  const prepared = usePreparedConnection(environmentId);
  const sessionId = useEnvironmentSessionId(environmentId);
  const [review, setReview] = useState<Review | null | "failed">();
  const [revision, setRevision] = useState(0);
  const stop = deliveryStop(row, gt);

  const requestId = operation?.requestId ?? item.requestId;
  const inspect = !!operation?.runId && !!requestId;
  const [opened, setOpened] = useState(item);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read a fresh review when opening the item or reconnecting.
  useEffect(() => {
    if (!inspect || !sessionId) return;
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      readReview,
      { environmentId, item: opened },
      { signal: controller.signal, reportFailure: false },
    ).then((result) => {
      if (!controller.signal.aborted)
        setReview(result._tag === "Success" ? result.value : "failed");
    });
    return () => controller.abort();
  }, [registry, environmentId, opened, inspect, sessionId]);
  const open = async () => {
    if (prepared._tag !== "Some") return;
    const url = new URL("/workflows", prepared.value.httpBaseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    url.searchParams.set("env", environmentId);
    url.searchParams.set("factoryProject", item.projectId);
    url.searchParams.set("section", inspect ? "run" : "board");
    if (requestId) url.searchParams.set("request", requestId);
    if (!(await tryOpenExternalUrl(url.href))) Dialog.alert(gt`Could not open the link`);
  };
  return (
    <>
      <Text className="text-foreground-muted">
        {row.label} · {row.projectName}
      </Text>
      <Text className="font-t3-bold text-xl">{item.redactedSummary}</Text>
      <Text>{inboxTitle(row, gt)}</Text>
      {stop && <Text>{stop.action}</Text>}
      {operation?.builderNote ? <Text>{operation.builderNote}</Text> : null}
      <Text>
        {gt`Request spend`} ·{" "}
        {operation?.spendUsd == null ? gt`Unknown` : requestCost.format(operation.spendUsd)}
      </Text>
      {revision > 0 && (
        <Text accessibilityRole="alert">{gt`This item changed. Review it again before deciding.`}</Text>
      )}
      {inspect &&
        (review === "failed" ? (
          <>
            <Text>{gt`Status unavailable`}</Text>
            <Button
              label={gt`Retry`}
              onPress={() => {
                setReview(undefined);
                setOpened({ ...item });
              }}
            />
          </>
        ) : review === null ? (
          <Text>{gt`This item is no longer waiting for you.`}</Text>
        ) : review && sessionId ? (
          <Decision
            key={JSON.stringify([sessionId, revision])}
            review={review}
            environmentId={environmentId}
            refresh={refresh}
            replace={(next) => {
              setRevision((value) => value + 1);
              setReview(next);
            }}
          />
        ) : (
          <Text>{gt`Checking…`}</Text>
        ))}
      <Text className="text-foreground-muted">{gt`Open the web app to try the build or finish a review that needs more steps.`}</Text>
      <Button
        label={gt`Open on the web`}
        disabled={prepared._tag !== "Some"}
        onPress={() => void open()}
      />
    </>
  );
}
