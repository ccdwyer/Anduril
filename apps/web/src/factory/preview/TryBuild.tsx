import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  FactoryRequestId,
  TrimmedNonEmptyString,
  type CriterionSpec,
  type EnvironmentId,
  type FactoryExecutionCandidateManifestView,
  type FactoryWorkItemOperation,
  type OpenBuildResult,
  type ProjectId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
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

function OpenBuild({
  environmentId,
  requestId,
  candidateId,
}: {
  environmentId: EnvironmentId;
  requestId: string;
  candidateId: string;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(factoryPreviewEnvironment.openBuild.permissionAtom(environmentId));
  const [status, setStatus] = useState<OpenBuildResult | "opening" | null>(null);
  const messages = {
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
      ...(status === "missing" ? { reproduce: true as const } : {}),
    }).catch(() => null);
    setStatus(result && AsyncResult.isSuccess(result) ? result.value : "unavailable");
  }
  if (!allowed) return <p>{messages.unavailable}</p>;
  return (
    <div className="space-y-1">
      <Button size="compact" disabled={status === "opening"} onClick={() => void open()}>
        {status === "missing" ? gt`Rebuild and open` : gt`Open this build`}
      </Button>
      <p className="text-muted-foreground">{gt`Opens on the server computer. Outside sites are blocked, so some images or services may be missing.`}</p>
      {status && (
        <p role="status">
          {typeof status === "object" ? (
            <>
              {messages.remote} <code>http://localhost:{status.localhostPort}</code>
            </>
          ) : (
            messages[status]
          )}
        </p>
      )}
    </div>
  );
}

export function TryBuild({
  environmentId,
  projectId,
  requestId,
  candidate,
  criteria,
  preview,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
  candidate: Pick<FactoryExecutionCandidateManifestView, "runId" | "candidateId">;
  criteria: readonly CriterionSpec[];
  preview: React.ReactNode;
}) {
  const query = useEnvironmentQuery(
    factoryIntakeEnvironment.listWorkItems({
      environmentId,
      input: { projectId, includeOperations: true },
    }),
  );
  const operation = query.error
    ? undefined
    : query.data?.operations?.find(
        (op) =>
          op.projectId === projectId && op.requestId === requestId && op.runId === candidate.runId,
      );
  return (
    <TrySteps
      unavailable={!query.isSuccess}
      environmentId={environmentId}
      operation={operation}
      refresh={query.refresh}
      criteria={criteria}
    >
      <OpenBuild
        environmentId={environmentId}
        requestId={requestId}
        candidateId={candidate.candidateId}
      />
      {preview}
    </TrySteps>
  );
}

interface TryStepsProps {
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
      <p className="text-xs text-muted-foreground">{gt`These marks are just for you. They don’t approve the build or change verification.`}</p>
      <ol className="list-decimal space-y-3 pl-5">
        {criteria.map(({ criterionId: id, expectationText, scopeStepIds }) => {
          const scoped =
            feature?.tickets.filter((t) => scopeStepIds.some((step) => step === t.id)) ?? [];
          const choices = scoped.length ? scoped : (feature?.tickets ?? []);
          const ticket = choices.length === 1 ? choices[0] : choices.find((t) => t.id === selected);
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
                    {canRebuild && note.trim() && (
                      <Button
                        size="compact"
                        disabled={unavailable}
                        onClick={() => setConfirm(true)}
                      >{gt`Review rebuild`}</Button>
                    )}
                    {(!feature || (ticket && !canRebuild)) && (
                      <p>{gt`Share this note with the project owner before approval.`}</p>
                    )}
                  </div>
                ))}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
