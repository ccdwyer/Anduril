import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Link } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";
import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowDefId, WorkflowDefinitionV1 } from "@t3tools/contracts/factoryAuthoring";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon, MessagesSquareIcon, WorkflowIcon } from "lucide-react";
import { useState, useRef, useEffect, useId } from "react";
import { Textarea } from "../../components/ui/textarea";
import { Button } from "../../components/ui/button";
import { MemberSettingsPanel } from "../org/MemberSettingsPanel";
import { goalMarker, parseSetupProposals, setupPrompt } from "./setupProposals";
import { threadSyncLabel } from "../../threadSync";
import { useSetupChat } from "./useSetupChat";

const messageLimit = 8000;

interface Props {
  writable: boolean;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  knownIds: ReadonlySet<string>;
  intakeId: WorkflowDefId;
  conversation: ReturnType<typeof useSetupConversation>;
  onCreate: (definition: WorkflowDefinitionV1) => Promise<string | null>;
  onCancel: () => void;
  onDirtyChange: ((dirty: boolean) => void) | undefined;
  unavailable: boolean;
}
function restore(key: string) {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function persist(key: string, id: string | null) {
  try {
    if (id) window.sessionStorage.setItem(key, id);
    else window.sessionStorage.removeItem(key);
  } catch {
    /* Session storage can be disabled. */
  }
}
// Keep the current conversation with its project while the canvas replaces the
// setup panel. Tab storage is only needed to restore a later workspace mount.
export function useSetupConversation(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  actorId: string | null,
) {
  const key = JSON.stringify(["factory-workflow-setup", environmentId, projectId, actorId]);
  const [thread, setThread] = useState(() => {
    const id = actorId ? restore(key) : null;
    return id ? ThreadId.make(id) : null;
  });
  // Older tabs stored the preceding turn item ID. New receipts track the
  // dispatched message itself, since another device can also post to this chat.
  const receiptKey = (id: ThreadId) => JSON.stringify([key, id, "sentAfter"]);
  const [receipt, setReceipt] = useState(() => (thread ? restore(receiptKey(thread)) : null));
  function remember(result: { threadId: ThreadId; messageId: string } | null) {
    const id = result?.threadId ?? null;
    const marker = result ? "message:" + result.messageId : null;
    setThread(id);
    setReceipt(marker);
    if (actorId) {
      if (id) persist(receiptKey(id), marker);
      else if (thread) persist(receiptKey(thread), null);
      if (id !== thread) persist(key, id);
    }
  }
  function confirm() {
    if (!thread || !receipt) return;
    setReceipt((current) => (current === receipt ? null : current));
    if (actorId && restore(receiptKey(thread)) === receipt) persist(receiptKey(thread), null);
  }
  return { thread, remember, receipt, confirm };
}

function buildsChange(definition: WorkflowDefinitionV1) {
  return definition.nodes.some((n) => n.kind === "step" && n.role === "builder");
}

export function WorkflowSetup({
  writable,
  environmentId,
  projectId,
  knownIds,
  intakeId,
  conversation,
  onCreate,
  onCancel,
  onDirtyChange,
  unavailable,
}: Props) {
  const gt = useGT();
  const resolve = useMessages();
  const composer = useRef<HTMLTextAreaElement>(null);
  const { thread, remember, receipt, confirm } = conversation;
  const chat = useSetupChat(environmentId, projectId, thread);
  const [input, setInput] = useState("");
  const limitId = useId();
  const message = input.trim();
  const tooLong = message.length > messageLimit;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const users = chat.messages.filter((m) => m.role === "user");
  // Acknowledgement can precede both the new run status and its message.
  // Keep the next reply editable without dispatching it against the previous turn.
  const awaitingEcho =
    receipt !== null &&
    (receipt.startsWith("message:")
      ? !users.some((user) => user.messageId === receipt.slice("message:".length))
      : receipt === users.at(-1)?.id);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retire the persisted receipt before transcript pagination can evict the confirmed message.
  useEffect(() => {
    if (receipt?.startsWith("message:") && !awaitingEcho) confirm();
  }, [receipt, awaitingEcho, confirm]);
  const busy = chat.busy || pending || awaitingEcho;
  const log = useRef<HTMLDivElement>(null);
  const latest = chat.messages.at(-1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow the streaming transcript in its scroll container.
  useEffect(() => {
    if (latest?.text && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [latest?.text]);
  function change(value: string) {
    setInput(value);
    onDirtyChange?.(!!value.trim());
    setError(null);
  }
  const answered = users.length >= 2 && !awaitingEcho;
  const response =
    latest?.role === "assistant" && latest.id === chat.currentReplyId ? latest : null;
  const hasEarlierSet = chat.messages.some(
    (m) => m.role === "assistant" && m !== latest && m.text.includes("factory-workflows"),
  );
  let proposals: ReturnType<typeof parseSetupProposals> = [];
  let invalid = false;
  if (thread && !busy && !chat.error && answered && response) {
    try {
      proposals = parseSetupProposals(projectId, response.text, resolve);
      invalid = !proposals.length && /factory-workflows|```json/i.test(response.text);
    } catch {
      invalid = true;
    }
  }
  const stale =
    !busy &&
    !proposals.length &&
    (hasEarlierSet ||
      (!response && latest?.role === "assistant" && latest.text.includes("factory-workflows")));
  function prepare(text: string) {
    if (message || pending) return;
    change(text);
    composer.current?.focus();
  }
  const canDraftIntake =
    !knownIds.has(intakeId) && proposals.some(({ definition }) => buildsChange(definition));
  const canSend = writable && chat.canSend && !tooLong;
  const disabled = busy || !writable || unavailable || !!message;
  const save = async (definition: WorkflowDefinitionV1) => {
    if (disabled || knownIds.has(definition.workflowId)) return;
    setPending(true);
    try {
      setError(await onCreate(definition));
    } catch {
      setError(gt`Could not save this draft. Check the library before retrying.`);
    } finally {
      setPending(false);
    }
  };
  const send = async () => {
    if (busy || !canSend || !message) return;
    setPending(true);
    setError(null);
    try {
      remember(
        thread ? await chat.send(message) : await chat.start(setupPrompt(message, knownIds)),
      );
      change("");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : gt`Could not send your message. Your text is still here.`,
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="rounded-xl border bg-background text-sm" aria-label={gt`Design with agent`}>
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <MessagesSquareIcon className="size-4 text-info" />
        <h2 className="font-semibold">{gt`Design with agent`}</h2>
        <span className="me-auto text-xs text-muted-foreground">{chat.agentLabel}</span>
        {thread && chat.canOpen && (
          <Link
            className="text-xs text-info hover:underline"
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(scopeThreadRef(environmentId, thread))}
          >{gt`Open chat`}</Link>
        )}
        {thread && (
          <Button
            variant="ghost"
            size="compact"
            disabled={pending || !!message}
            onClick={() => {
              remember(null);
              setError(null);
            }}
          >{gt`New conversation`}</Button>
        )}
        <Button
          variant="outline"
          size="compact"
          disabled={pending || !!message}
          onClick={onCancel}
        >{gt`Back to designer`}</Button>
      </header>
      <div className="grid min-w-0 md:grid-cols-[1.1fr_1fr]">
        <div className="flex min-w-0 flex-col gap-4 p-4">
          {!thread ? (
            <div className="space-y-3">
              <h3 className="text-lg font-medium">{gt`What should this repository automate?`}</h3>
              <p className="text-muted-foreground">{gt`The agent shown above will be asked to inspect repository files in planning mode and clarify your checks and approvals. Repository content may reach your provider. Each reply may incur charges. Leave out secrets.`}</p>
              <div className="flex flex-wrap gap-1.5">
                {[
                  gt`Suggest workflows based on this repository’s tests and CI.`,
                  gt`Help us triage bugs and verify fixes before release.`,
                  gt`Review incoming changes without editing code.`,
                ].map((s) => (
                  <button
                    key={s}
                    type="button"
                    className="rounded-lg border px-2.5 py-2 text-left text-xs hover:bg-muted"
                    disabled={pending || !!message}
                    onClick={() => prepare(s)}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div role="log" ref={log} className="max-h-[58vh] space-y-4 overflow-y-auto pe-1">
              {chat.messages.map((m, i) => {
                const user = m.role === "user";
                const body =
                  user && i === 0 && m.text.includes(goalMarker)
                    ? m.text.split(goalMarker).at(-1)
                    : m.role !== "assistant"
                      ? m.text
                      : m.text
                          .replace(
                            /^[ \t]*```factory-workflows[^\n]*\n[\s\S]*?(?:^[ \t]*```[ \t]*\r?$|(?![\s\S]))/gm,
                            "",
                          )
                          .trim();
                return (
                  <div
                    key={m.id}
                    className={user ? "ms-6 space-y-1 rounded-xl bg-muted p-3" : "space-y-1 pe-4"}
                  >
                    <strong className="text-xs text-muted-foreground">
                      {user
                        ? gt`You`
                        : m.role === "external"
                          ? gt`Automated message`
                          : chat.agentLabel}
                    </strong>
                    <p className="whitespace-pre-wrap wrap-anywhere">
                      {body || gt`Workflow proposal`}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
          {awaitingEcho && chat.canOpen ? (
            <div className="flex items-center gap-2">
              <span role="status" className="text-xs text-muted-foreground">
                {threadSyncLabel("syncing", resolve)}
              </span>
              <Button
                type="button"
                size="compact"
                variant="outline"
                onClick={chat.refresh}
              >{gt`Refresh`}</Button>
            </div>
          ) : (
            busy && (
              <span role="status" className="text-xs text-muted-foreground">{gt`Working…`}</span>
            )
          )}
          {(error || chat.error) && (
            <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
              {chat.error || error}
              {chat.settings === "providers" && (
                <Link
                  to="/settings/providers"
                  search={{ environmentId }}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-info underline"
                >{gt`Enable a provider in Settings`}</Link>
              )}
              {chat.retryLookup && (
                <Button size="compact" variant="outline" onClick={chat.retryLookup}>
                  {gt`Retry`}
                </Button>
              )}
            </p>
          )}
          {writable && chat.settings === "member" && (
            <MemberSettingsPanel environmentId={environmentId} projectId={projectId} />
          )}
          {thread && canSend && !busy && !message && (
            <div className="flex flex-wrap gap-2">
              <Button
                size="compact"
                variant="outline"
                onClick={() =>
                  prepare(
                    gt`Which files support each recommendation? Separate observed checks from assumptions and ask me about missing requirements.`,
                  )
                }
              >{gt`Ask for evidence`}</Button>
              <Button
                size="compact"
                variant="outline"
                onClick={() =>
                  prepare(
                    gt`Clarify the remaining decisions about scope, verification and owner approval. Give me recommended answers and wait for my reply.`,
                  )
                }
              >{gt`Clarify requirements`}</Button>
              <Button
                size="compact"
                variant="outline"
                onClick={() =>
                  prepare(
                    gt`Use my latest answers. If anything important is unresolved, ask first. Otherwise resend the complete set of 1–5 workflows with distinct IDs, repository evidence and all steps in one final factory-workflows JSON fence. Include no extra fields or text after the fence.`,
                  )
                }
              >
                {invalid || stale ? gt`Prepare repair request` : gt`Request full set`}
              </Button>
            </div>
          )}
          <form
            className="mt-auto space-y-2 rounded-xl border p-2 focus-within:border-info"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            {tooLong && (
              <p role="alert" id={limitId} className="text-xs text-destructive">
                {gt`Use ${{ max: messageLimit }} characters or fewer.`}
              </p>
            )}
            <Textarea
              ref={composer}
              unstyled
              rows={3}
              aria-label={gt`Message your agent`}
              placeholder={
                thread
                  ? gt`Answer a question or ask for changes…`
                  : gt`Describe your goals, checks and approval rules…`
              }
              aria-invalid={tooLong}
              aria-describedby={tooLong ? limitId : undefined}
              value={input}
              disabled={pending}
              onChange={(e) => change(e.target.value)}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="flex flex-wrap items-center justify-end gap-2">
              {input && (
                <Button
                  type="button"
                  size="compact"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => change("")}
                >{gt`Clear`}</Button>
              )}
              <Button type="submit" size="sm" disabled={busy || !message || !canSend}>
                <ArrowUpIcon />
                {thread ? gt`Send reply` : gt`Start conversation`}
              </Button>
            </div>
          </form>
        </div>
        <div className="min-w-0 space-y-3 border-t bg-muted/20 p-4 md:border-s md:border-t-0">
          <h3 className="flex items-center gap-2 font-semibold">
            <WorkflowIcon className="size-4" />
            {gt`Suggested workflows`}
          </h3>
          <p className="text-xs text-muted-foreground">{gt`Review each proposal before saving. Drafts open in Designer for testing and separate publication. Return here to save another.`}</p>
          {canDraftIntake && (
            <p className="rounded-lg bg-info/10 p-3 text-xs">{gt`Use “Create intake draft” for the workflow PMs should use by default. Publish ${intakeId} to activate it. Owners can select other published workflows.`}</p>
          )}
          {unavailable && (
            <p role="status">{gt`Draft creation is paused until the workflow library is available.`}</p>
          )}
          {proposals.length > 0 && !!message && (
            <p role="status">{gt`Send or clear your unsent reply before creating a draft.`}</p>
          )}
          {invalid ? (
            <p role="alert">{gt`The proposal could not be read. No drafts were created. Prepare a repair request and send it to replace the whole set.`}</p>
          ) : stale ? (
            <p role="status">{gt`Earlier suggestions are out of date. Answer any open questions, then request the complete set again.`}</p>
          ) : (
            !proposals.length &&
            !busy && (
              <p className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">{gt`First review the repository findings and answer the agent’s questions. Then request the full set of workflows. Nothing is saved automatically.`}</p>
            )
          )}
          {proposals.map(({ definition: d, rationale, evidence }) => (
            <article
              key={d.workflowId}
              className="space-y-2 rounded-lg border bg-background p-3 text-xs"
            >
              <h4 className="text-sm font-semibold wrap-anywhere">{d.name}</h4>
              <p className="wrap-anywhere">
                <code>{d.workflowId}</code> ·{" "}
                {buildsChange(d) ? gt`Includes code changes` : gt`Analysis only`}
              </p>
              <p className="wrap-anywhere text-muted-foreground">{rationale}</p>
              <div className="space-y-1">
                <strong>{gt`Repository evidence`}</strong>
                {evidence.length ? (
                  <>
                    <ul className="space-y-1">
                      {evidence.map((path) => (
                        <li key={path} className="wrap-anywhere">
                          <code>{path}</code>
                        </li>
                      ))}
                    </ul>
                    <p className="text-muted-foreground">{gt`Agent citations. Verify these paths and step instructions before publishing.`}</p>
                  </>
                ) : (
                  <p className="text-muted-foreground">{gt`No files cited. Ask for evidence or confirm the assumptions yourself.`}</p>
                )}
              </div>
              {d.nodes.map((n) =>
                n.kind === "step" ? (
                  <details key={n.nodeId} className="border-t pt-2">
                    <summary className="cursor-pointer wrap-anywhere">
                      {n.label} · {n.role}
                    </summary>
                    <p className="mt-2 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                      {String(n.extensions?.prompt)}
                    </p>
                  </details>
                ) : (
                  <p key={n.nodeId} className="border-t pt-2">
                    {n.kind === "approval_gate" ? n.approvalGate.promptTitle : n.label} ·{" "}
                    {gt`Owner`}
                  </p>
                ),
              )}
              <div className="flex flex-wrap items-center gap-2">
                {knownIds.has(d.workflowId) ? (
                  <>
                    <p>{gt`This ID is already in the library. Ask for a new ID to save a variant.`}</p>
                    <Button
                      size="compact"
                      variant="outline"
                      disabled={disabled || !chat.canSend}
                      onClick={() =>
                        prepare(
                          gt`The ID ${d.workflowId} is taken. Give this workflow a new unused ID and return the complete updated set in one factory-workflows JSON fence. Keep the other workflows unchanged.`,
                        )
                      }
                    >{gt`Request new ID for ${d.workflowId}`}</Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    disabled={disabled}
                    onClick={() => void save(d)}
                  >{gt`Create draft`}</Button>
                )}
                {canDraftIntake && buildsChange(d) && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => void save({ ...d, workflowId: intakeId })}
                  >{gt`Create intake draft`}</Button>
                )}
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
