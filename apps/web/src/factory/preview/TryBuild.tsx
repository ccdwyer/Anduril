import { ComparisonNote, comparisonFor } from "../evidence/ComparisonNote";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { FactoryExecutionCandidateManifestView } from "@t3tools/contracts/factoryExecution";
import { parsePersonLook } from "@t3tools/contracts/factoryIdeation";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { projectCommand, projectScripts } from "@t3tools/contracts/factoryPlugins";
import type { OpenBuildResult } from "@t3tools/contracts/factoryPreview";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { pageCheckReport } from "@t3tools/shared/factoryInbox";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { factoryEvidenceEnvironment } from "../evidence/evidenceRpc";
import { factoryIntakeEnvironment } from "../intake/intakeRpc";
import { FeatureTickets } from "../workspace/FeatureTickets";
import { factoryPreviewEnvironment, openFactoryBuild } from "./previewRpc";

export function ticketBuildRenderer(environmentId: EnvironmentId | undefined) {
  return (requestId: string, candidateId: string) =>
    environmentId && (
      <OpenBuild
        key={JSON.stringify([environmentId, requestId, candidateId])}
        environmentId={environmentId}
        requestId={requestId}
        candidateId={candidateId}
      />
    );
}

function useBuildAccess(environmentId: EnvironmentId, requestId: string) {
  const allowed = useAtomValue(factoryPreviewEnvironment.openBuild.permissionAtom(environmentId));
  const previews = useEnvironmentQuery(
    factoryPreviewEnvironment.listByRequest({
      environmentId,
      input: { requestId: FactoryRequestId.make(requestId) },
    }),
  );
  const remote = !previews.error && previews.data?.localViewer === false;
  return { allowed, remote, canOpen: allowed && !!previews.data && !previews.error && !remote };
}

function OpenBuild({
  environmentId,
  requestId,
  candidateId,
  runId,
  platform = "web",
  firstPlatform = true,
}: {
  environmentId: EnvironmentId;
  requestId: string;
  candidateId: string;
  runId?: string;
  platform?: CriterionSpec["platform"];
  firstPlatform?: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { allowed, remote } = useBuildAccess(environmentId, requestId);
  const report = useEnvironmentQuery(
    remote && firstPlatform && runId
      ? factoryEvidenceEnvironment.getRunReport({
          environmentId,
          input: { requestId: FactoryRequestId.make(requestId), runId: FactoryRunId.make(runId) },
        })
      : null,
  );
  const [status, setStatus] = useState<OpenBuildResult | "opening" | null>(null);
  const messages = {
    revealed: gt`Use the selected file within 15 minutes. Opening another app copy replaces it.`,
    app_missing: gt`This build’s app file is no longer saved. Ask the owner to verify this build again.`,
    app_large: gt`This app is too large to copy here. Ask the owner for a smaller test build.`,
    file_manager: gt`Ask the server owner to sign in to the desktop and check that the file manager opens.`,
    opening: gt`Opening this build…`,
    opened: gt`Opened in a separate window. Close it when you’re done.`,
    remote: gt`On the computer running Anduril, open its localhost address to try this build.`,
    too_large: gt`This site is too large to open here. The limit is 128 MiB and 4,096 files.`,
    stale: gt`This build is no longer current. Refresh the board.`,
    missing: gt`The saved files are missing. Rebuild locally without an agent? Only an exact match will open.`,
    different: gt`The verified files are unavailable. Ask the project owner to verify the build again.`,
    browser: gt`Ask the server owner to sign in to the desktop and install Chrome or Edge.`,
    busy: gt`Close the other build window or try again later.`,
    unavailable: gt`Ask the project owner to check your access and the build’s verification.`,
  };
  async function open() {
    if (status === "opening") return;
    setStatus("opening");
    const result = await openFactoryBuild(registry, environmentId, {
      requestId: FactoryRequestId.make(requestId),
      candidateId: TrimmedNonEmptyString.make(candidateId),
      ...(platform === "web" ? {} : { platform }),
      ...(status === "missing" ? { reproduce: true as const } : {}),
    }).catch(() => null);
    setStatus(result && AsyncResult.isSuccess(result) ? result.value : "unavailable");
  }
  const feedback = status && (
    <p role="status">
      {typeof status === "object" ? (
        <>
          {messages.remote}{" "}
          <a
            className="underline"
            href={`http://localhost:${status.localhostPort}`}
            target="_blank"
            rel="noreferrer"
          >
            http://localhost:{status.localhostPort}
          </a>
        </>
      ) : (
        messages[status]
      )}
    </p>
  );
  if (remote) {
    if (!firstPlatform) return null;
    const proof =
      !report.error &&
      report.data &&
      pageCheckReport(report.data).acceptance.accepted &&
      report.data.acceptance.runId === runId &&
      report.data.acceptance.requestId === requestId
        ? [
            ...new Set(
              report.data.verdicts.flatMap((v) =>
                v.valid && v.invalidatedAtMs === null ? v.artifactIds : [],
              ),
            ),
          ]
        : [];
    return (
      <div className="space-y-1">
        <p>{gt`This build only opens on the server computer. You can review the recorded proof on this device.`}</p>
        <div className="flex flex-wrap gap-3">
          {proof.map((id, index) => (
            <a
              key={id}
              className="underline"
              href={`/api/factory/evidence/${encodeURIComponent(id)}/content`}
              target="_blank"
              rel="noreferrer"
            >{gt`View recorded proof ${{ number: index + 1 }}`}</a>
          ))}
        </div>
        {allowed && (
          <Button
            variant="outline"
            size="compact"
            disabled={status === "opening"}
            onClick={() => void open()}
          >
            {gt`I’m at the server computer`}
          </Button>
        )}
        {feedback}
      </div>
    );
  }
  if (!allowed) return <p>{messages.unavailable}</p>;
  return (
    <div className="space-y-1">
      <Button size="compact" disabled={status === "opening"} onClick={() => void open()}>
        {platform === "ios"
          ? gt`Show iOS app`
          : platform === "android"
            ? gt`Show Android app`
            : status === "missing"
              ? gt`Rebuild and open`
              : gt`Open this build`}
      </Button>
      {platform === "web" ? (
        <p className="text-muted-foreground">{gt`Opens on the server computer. This window has no internet. Styles, fonts, images and services from other sites are missing here.`}</p>
      ) : (
        <ol className="list-decimal pl-5 text-muted-foreground">
          <li>{gt`Use a test device without personal data. Installing can replace an existing app.`}</li>
          <li>
            {platform === "ios"
              ? gt`On the server Mac, open Xcode → Open Developer Tool → Simulator. If Xcode or the simulated iPhone is missing, ask the owner to set it up.`
              : gt`On the server computer, open Android Studio → Device Manager. Press Play beside a virtual phone. If Android Studio or the virtual phone is missing, ask the owner to set it up.`}
          </li>
          <li>
            {platform === "ios"
              ? gt`Drag Review.app from Finder onto the simulated iPhone. Tap the app’s icon on the Home Screen. This file cannot run on a real iPhone.`
              : gt`Drag Review.apk from the folder onto the virtual phone. Swipe up and tap the app’s icon. This file was checked only on an emulator. Ask the owner for a phone build.`}
          </li>
        </ol>
      )}
      {feedback}
    </div>
  );
}

export function TryBuild({
  onAskForFix,
  environmentId,
  projectId,
  requestId,
  candidate,
  criteria,
  preview,
  warnedBelow,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
  candidate: Pick<FactoryExecutionCandidateManifestView, "runId" | "candidateId">;
  criteria: readonly CriterionSpec[];
  preview: React.ReactNode;
  /** Checks whose comparison the decision below explains, so it is not said twice. */
  warnedBelow?: readonly string[];
  onAskForFix?: TryStepsProps["onAskForFix"];
}) {
  const { canOpen } = useBuildAccess(environmentId, requestId);
  const query = useEnvironmentQuery(
    factoryIntakeEnvironment.listWorkItems({
      environmentId,
      input: { projectId, requestId, includeOperations: true },
    }),
  );
  const operation = query.error
    ? undefined
    : query.data?.operations?.find(
        (op) =>
          op.projectId === projectId &&
          op.requestId === requestId &&
          op.runId === candidate.runId &&
          (!op.comparisonCandidateId || op.comparisonCandidateId === candidate.candidateId),
      );
  return (
    <TrySteps
      canOpen={canOpen}
      warnedBelow={warnedBelow}
      onAskForFix={onAskForFix}
      unavailable={!query.isSuccess}
      environmentId={environmentId}
      operation={operation}
      refresh={query.refresh}
      criteria={criteria.filter((c) => parsePersonLook(c.expectationText) === null)}
    >
      {[...new Set(criteria.map((c) => c.platform))].map((platform, index) => (
        <OpenBuild
          key={platform}
          runId={candidate.runId}
          platform={platform}
          firstPlatform={index === 0}
          environmentId={environmentId}
          requestId={requestId}
          candidateId={candidate.candidateId}
        />
      ))}
      {preview}
    </TrySteps>
  );
}

interface TryStepsProps {
  warnedBelow?: readonly string[] | undefined;
  canOpen?: boolean;
  onAskForFix?: ((note: string, ticket?: string) => void) | undefined;
  unavailable?: boolean;
  restart?: React.ComponentProps<typeof FeatureTickets>["restart"];
  environmentId: EnvironmentId;
  operation: FactoryWorkItemOperation | undefined;
  refresh: () => void;
  criteria: readonly {
    criterionId: string;
    scopeStepIds: readonly string[];
    expectationText: string;
  }[];
  children: React.ReactNode;
}

export function TrySteps(props: TryStepsProps) {
  const [previous, setPrevious] = useState(props.operation);
  if (!props.unavailable && previous !== props.operation) setPrevious(props.operation);
  const operation = props.unavailable ? previous : props.operation;
  return (
    <Checklist
      {...props}
      key={JSON.stringify([operation?.feature?.id, operation?.feature?.generation])}
      operation={operation}
    />
  );
}

function Checklist({
  warnedBelow,
  canOpen = false,
  onAskForFix,
  environmentId,
  operation,
  refresh,
  criteria,
  children,
  unavailable = false,
  restart,
}: TryStepsProps) {
  const gt = useGT();
  const feature = operation?.feature;
  const [done, setDone] = useState<string[]>([]);
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [selected, setSelected] = useState("");
  const [confirm, setConfirm] = useState(false);
  function edit(id: string) {
    setProblem(id);
    setNote("");
    setSelected("");
    setConfirm(false);
  }
  return (
    <section className="space-y-3 rounded-lg border p-3 text-sm wrap-anywhere">
      <h4 className="font-semibold">{feature ? gt`Try the whole feature` : gt`Try this build`}</h4>
      {children}
      {unavailable && feature && (
        <div role="status">
          {gt`Refresh the board. If status stays unavailable, ask a project operator to check this request on the board.`}{" "}
          <Button size="compact" variant="outline" onClick={refresh}>{gt`Refresh`}</Button>
        </div>
      )}
      {criteria.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{gt`These marks are just for you. They don’t approve the build or change verification.`}</p>
          <ol className="list-decimal space-y-3 pl-5">
            {criteria.map(({ criterionId: id, expectationText, scopeStepIds }) => {
              const comparison = comparisonFor(operation, id);
              const scoped =
                feature?.tickets.filter((t) => scopeStepIds.some((step) => step === t.id)) ?? [];
              const choices = scoped.length ? scoped : (feature?.tickets ?? []);
              const ticket =
                choices.length === 1 ? choices[0] : choices.find((t) => t.id === selected);
              const canRebuild =
                feature?.canRebuild &&
                ticket?.rebuilds?.includes(ticket.id) &&
                !ticket.workflowChangedFrom &&
                ["verified", "failed", "proof"].includes(ticket.state);
              return (
                <li key={id} className="space-y-2">
                  {feature && scopeStepIds.includes("whole-feature") ? (
                    <strong>{gt`Whole feature`}</strong>
                  ) : (
                    scoped.length === 1 && <strong>{scoped[0]?.title}</strong>
                  )}
                  <p>{expectationText}</p>
                  {!unavailable &&
                    !warnedBelow?.includes(id) &&
                    comparison?.state === "already_true" && (
                      <ComparisonNote result={comparison} canOpen={canOpen} />
                    )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="compact"
                      variant={done.includes(id) ? "default" : "outline"}
                      aria-pressed={done.includes(id)}
                      onClick={() => {
                        setDone((previous) =>
                          previous.includes(id)
                            ? previous.filter((key) => key !== id)
                            : [...previous, id],
                        );
                        if (problem === id) edit("");
                      }}
                    >{gt`Works`}</Button>
                    <Button
                      size="compact"
                      variant="outline"
                      aria-pressed={problem === id}
                      onClick={() => {
                        setDone((previous) => previous.filter((key) => key !== id));
                        edit(problem === id ? "" : id);
                      }}
                    >{gt`Something’s wrong`}</Button>
                  </div>
                  {problem === id &&
                    (confirm && operation && ticket && canRebuild ? (
                      <FeatureTickets
                        environmentId={environmentId}
                        operation={operation}
                        refresh={refresh}
                        restart={restart}
                        report={{ ticketId: ticket.id, note, close: () => edit(""), unavailable }}
                      />
                    ) : (
                      <div className="space-y-2">
                        {choices.length > 1 && (
                          <div className="flex flex-wrap gap-2">
                            <span>{gt`Which ticket needs a change?`}</span>
                            {choices.map((t) => (
                              <Button
                                key={t.id}
                                size="compact"
                                variant={selected === t.id ? "default" : "outline"}
                                aria-pressed={selected === t.id}
                                onClick={() => setSelected(t.id)}
                              >
                                {t.title}
                              </Button>
                            ))}
                          </div>
                        )}
                        <label>
                          {gt`What happened?`}
                          <Input
                            value={note}
                            maxLength={1000}
                            onChange={(e) => setNote(e.currentTarget.value)}
                          />
                        </label>
                        {onAskForFix && (
                          <Button
                            size="compact"
                            disabled={!note.trim() || unavailable}
                            onClick={() => onAskForFix(note, ticket?.id)}
                          >{gt`Ask for a fix`}</Button>
                        )}
                        {!onAskForFix && canRebuild && note.trim() && (
                          <Button
                            size="compact"
                            disabled={unavailable}
                            onClick={() => setConfirm(true)}
                          >{gt`Review rebuild`}</Button>
                        )}
                        {!onAskForFix && (!feature || (ticket && !canRebuild)) && (
                          <p>{gt`Share this note with the project owner before approval.`}</p>
                        )}
                      </div>
                    ))}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

export function TryCommands({
  candidate,
  commands,
}: {
  candidate: FactoryExecutionCandidateManifestView;
  commands: readonly { command: string }[];
}) {
  const gt = useGT();
  const [copied, setCopied] = useState<boolean>();
  const { workspacePath, headSha, baseSha } = candidate;
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  const scripts = commands.map(({ command }) =>
    projectScripts.find((script) => projectCommand(script) === command),
  );
  if (
    !sha.test(headSha) ||
    !sha.test(baseSha) ||
    !workspacePath?.startsWith("/") ||
    /[\x00-\x1f\x7f]/.test(workspacePath) ||
    scripts.includes(undefined)
  )
    return <p>{gt`Ask the owner to check the project folder and the original project checks.`}</p>;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const text = scripts
    .map(
      (script) =>
        APP_CLI_NAME +
        " factory try-check --repo " +
        quote(workspacePath) +
        " --base " +
        quote(baseSha) +
        " --head " +
        quote(headSha) +
        " --script " +
        quote(String(script)),
    )
    .join(" &&\n");
  return (
    <details>
      <summary className="cursor-pointer font-medium">{gt`Run the project checks yourself`}</summary>
      <p>{gt`On the server computer, paste these commands into Terminal and press Enter. If anduril is missing, ask the owner to install the Anduril command line tools.`}</p>
      <p>{gt`Each check runs AI-written code in a disposable copy. Setup can download packages. The sandbox blocks network access during the check and protects your project files. Without it the check stops.`}</p>
      <pre className="whitespace-pre-wrap wrap-anywhere">{text}</pre>
      <Button
        size="compact"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
          } catch {
            setCopied(false);
          }
        }}
      >{gt`Copy commands`}</Button>
      {copied !== undefined && (
        <p role="status">
          {copied ? gt`Copied` : gt`Select the commands above and copy them manually.`}
        </p>
      )}
    </details>
  );
}
