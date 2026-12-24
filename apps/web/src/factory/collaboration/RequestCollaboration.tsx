import type { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { memberDisplayName } from "../org/memberName";
import { type CollaborationScope, useCollaboration } from "./useCollaboration";

type WorkspaceProps = { snapshot: CollaborationSnapshot } & Omit<
  ReturnType<typeof useCollaboration>,
  "snapshot"
>;
type Member = CollaborationSnapshot["members"][number];
// Account IDs are internal; a short one tells apart only teammates who share a name.
function memberLabels(members: readonly Member[], gt: ReturnType<typeof useGT>) {
  const named = members.map((member) => ({
    member,
    name:
      memberDisplayName(member) ??
      (member.roles?.includes("owner") ? gt`Project owner` : member.actorId),
  }));
  const short = (id: string) => id.replace(/^member-/, "").slice(0, 8);
  return new Map(
    named.map(({ member, name }) => {
      const same = named.filter((other) => other.name.toLowerCase() === name.toLowerCase());
      if (same.length === 1) return [member.actorId, name];
      const unique = new Set(same.map((other) => short(other.member.actorId))).size === same.length;
      return [member.actorId, `${name} (${unique ? short(member.actorId) : member.actorId})`];
    }),
  );
}

function mentionedActors(text: string, members: readonly Member[], author: string) {
  const recipients = new Set<string>();
  let end = 0;
  for (const match of text.matchAll(/(?:^|\s)@/g)) {
    if (match.index < end) continue;
    const start = match.index + match[0].length;
    // IDs can contain spaces or end in punctuation. Prefer the longest complete match.
    let selected = "";
    for (const { actorId } of members) {
      if (
        actorId.length > selected.length &&
        text.startsWith(actorId, start) &&
        /^[,!?;.]?(?:\s|$)/.test(text.slice(start + actorId.length))
      )
        selected = actorId;
    }
    end = start + selected.length;
    if (selected && selected !== author) recipients.add(selected);
  }
  return [...recipients].sort();
}

export function RequestCollaboration(scope: CollaborationScope) {
  return (
    <RequestPanel
      key={JSON.stringify([
        scope.environmentId,
        scope.projectId,
        scope.requestId,
        scope.runId,
        scope.expectedActorId,
      ])}
      {...scope}
    />
  );
}

function RequestPanel(scope: CollaborationScope) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <section
      className="rounded-md border border-border bg-card/60 text-xs wrap-anywhere"
      aria-label={gt`Team workspace`}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <h3 className="font-medium">{gt`Team workspace`}</h3>
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? gt`Close workspace` : gt`Open workspace`}
        </Button>
      </div>
      {open && <Discussion {...scope} />}
    </section>
  );
}

export function Discussion({
  onInboxChange,
  ...scope
}: CollaborationScope & { onInboxChange?: () => void }) {
  const gt = useGT();
  const { snapshot, ...session } = useCollaboration(scope, onInboxChange);
  const { request, problem, saving } = session;
  return (
    <div className="space-y-3 border-t border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {snapshot ? (
          <span>{gt`Signed in as ${{ actor: memberLabels(snapshot.members, gt).get(snapshot.actorId) ?? snapshot.actorId }}`}</span>
        ) : (
          !problem && <span role="status">{gt`Checking access…`}</span>
        )}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={saving}
          onClick={() => void request()}
        >{gt`Refresh`}</Button>
      </div>
      {problem && (
        <p role="alert" className="text-warning-foreground">
          {problem === "denied"
            ? gt`Access could not be verified. Request data is hidden.`
            : problem === "paused"
              ? gt`Activity is still paused. Wait for the freeze or recovery to end before retrying.`
              : problem === "history"
                ? gt`Repair stopped. Ask the server operator to verify the event history before retrying.`
                : problem === "offline"
                  ? gt`Could not confirm the latest changes. Refresh before retrying. Your draft is kept while this workspace is open.`
                  : problem === "invalid"
                    ? gt`Check your text and selected members before retrying.`
                    : gt`Another change was saved first. Review the latest version before saving your draft.`}
        </p>
      )}
      {snapshot && <Workspace key={snapshot.actorId} snapshot={snapshot} {...session} />}
    </div>
  );
}

function Workspace(props: WorkspaceProps) {
  const gt = useGT();
  const { snapshot, request, saving } = props;
  const { actorId, members, events, locations, readThrough } = snapshot;
  const present = [...new Set([...snapshot.present, ...locations.map((item) => item.actorId)])];
  const names = memberLabels(members, gt);
  const display = (id: string) => names.get(id) ?? id;
  const activity = [...events].sort((a, b) => b.id - a.id);
  const earlier = snapshot.earlierUnread;
  const assignment =
    activity.find((event) => event.kind === "assign") ??
    earlier?.findLast((event) => event.kind === "assign");
  const notified = (event: CollaborationSnapshot["events"][number]) =>
    event.id > readThrough &&
    event.actorId !== actorId &&
    (event.mentions.includes(actorId) ||
      (snapshot.assigneeId === actorId &&
        event.assigneeId === actorId &&
        event.id === assignment?.id));
  const hasEarlier = !!earlier?.length;
  const unread = hasEarlier ? earlier : activity.filter(notified);
  const { deferRevision, deferredUntilMs, quarantine } = snapshot;
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [comment, setComment] = useState("");
  // Roster refreshes must not change who receives an unconfirmed post or its retry ID.
  const [attempt, setAttempt] = useState<{ text: string; mentions: string[] } | null>(null);
  const mentions =
    attempt?.text === comment.trim()
      ? attempt.mentions
      : mentionedActors(comment, members, actorId);
  const tooMany = mentions.length > 16;
  const post = async () => {
    const payload = { text: comment.trim(), mentions };
    setAttempt(payload);
    if (await request({ action: "comment", ...payload })) {
      setAttempt(null);
      setComment("");
    }
  };
  const markRead = async () => {
    const through = hasEarlier ? earlier.at(-1)?.id : activity[0]?.id;
    if (through !== undefined && (await request({ action: "read", through }))) setOnlyUnread(false);
  };
  return (
    <>
      {quarantine && (
        <div className="space-y-2 rounded-md border p-3">
          <p className="text-warning-foreground">
            {quarantine.reason === "repeated_failure" || quarantine.reason === "unbound_request"
              ? gt`An update for this request kept failing to save, so only this request is paused. Other requests continue. A project owner can retry the queued updates.`
              : gt`The activity record is unreadable. A project owner can rebuild it and apply queued updates.`}
          </p>
          {quarantine.canRelease && (
            <Button
              type="button"
              size="xs"
              disabled={saving}
              onClick={() =>
                void request({ action: "release", failedSequence: quarantine.failedSequence })
              }
            >{gt`Repair and release`}</Button>
          )}
        </div>
      )}
      {snapshot.settledStepsLeft && (
        <p className="rounded-md border p-3 text-warning-foreground">
          {snapshot.settledStepsLeft === "merged" ? (
            <>{gt`This build was settled after its changes were merged, before its later workflow steps ran. Reopening keeps the merge as it is and starts no new run, so those steps will not run.`}</>
          ) : (
            <>{gt`This build was settled after it opened its pull request, before its later workflow steps ran. Reopening sends the pull request back to review, and those steps will not run again.`}</>
          )}
        </p>
      )}
      <details>
        <summary className="cursor-pointer font-medium">{gt`Active in this project (${{ count: present.length }})`}</summary>
        <ul className="mt-1 max-h-32 overflow-auto">
          {present.map((id) => {
            const active = new Map(
              locations
                .filter((item) => item.actorId === id)
                .map((item) => [JSON.stringify(item), item]),
            );
            return (
              <li key={id} className="py-1">
                <span className="inline-block size-1.5 rounded-full bg-success" /> {display(id)}
                {[...active.values()].map((item) => (
                  <span className="ms-2 text-muted-foreground" key={JSON.stringify(item)}>
                    {item.runId
                      ? gt`Run ${{ run: item.runId }}`
                      : gt`Request ${{ request: item.requestId }}`}
                  </span>
                ))}
              </li>
            );
          })}
        </ul>
      </details>
      <RequestDeferral {...props} display={display} />
      {deferRevision !== undefined &&
        (deferredUntilMs != null ||
          unread.length > 0 ||
          snapshot.assigneeId === actorId ||
          snapshot.privateNote) && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() =>
                void request({
                  action: "defer",
                  through: activity[0]?.id ?? 0,
                  revision: deferRevision,
                  snoozed: deferredUntilMs == null,
                })
              }
            >
              {deferredUntilMs == null ? gt`Snooze my reminder for 1 hour` : gt`Unsnooze`}
            </Button>
            {deferredUntilMs != null && (
              <span>{gt`Snoozed until ${{ time: new Date(deferredUntilMs).toLocaleString() }}`}</span>
            )}
          </div>
        )}
      <Assignment key={String(snapshot.canEditShared)} {...props} />
      <div className="grid grid-cols-1 gap-2 border-t border-border pt-2">
        <label className="grid gap-1 font-medium">
          {gt`Team comment`}
          <Textarea
            rows={2}
            maxLength={4000}
            disabled={saving}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder={gt`Write to the team or @mention a member`}
          />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <select
            aria-label={gt`Mention a teammate`}
            className="max-w-full rounded border border-border bg-background p-1"
            value=""
            disabled={saving || mentions.length >= 16}
            onChange={(e) => {
              const next = (comment.trimEnd() + " @" + e.target.value + " ").trimStart();
              if (next.length <= 4000) setComment(next);
            }}
          >
            <option value="">{gt`@ Mention`}</option>
            {members
              .filter((member) => member.actorId !== actorId && !mentions.includes(member.actorId))
              .map((member) => (
                <option key={member.actorId} value={member.actorId}>
                  {display(member.actorId)}
                </option>
              ))}
          </select>
          <Button
            type="button"
            size="xs"
            disabled={saving || !comment.trim() || tooMany}
            onClick={() => void post()}
          >{gt`Post comment`}</Button>
        </div>
        {tooMany ? (
          <p role="alert">{gt`Mention up to 16 people per comment.`}</p>
        ) : (
          mentions.length > 0 && (
            <p className="text-muted-foreground">{gt`Notifying ${{ people: mentions.map(display).join(", ") }}`}</p>
          )
        )}
      </div>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="font-medium">{gt`Recent activity`}</h4>
          {unread.length > 0 && (
            <>
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-pressed={onlyUnread}
                onClick={() => setOnlyUnread(!onlyUnread)}
              >
                {onlyUnread
                  ? gt`All activity`
                  : hasEarlier
                    ? gt`Earlier unread (${{ count: unread.length }})`
                    : gt`Unread for you (${{ count: unread.length }})`}
              </Button>
              {(!hasEarlier || onlyUnread) && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void markRead()}
                >{gt`Mark read`}</Button>
              )}
            </>
          )}
        </div>
        {activity.length === 0 && (
          <p className="text-muted-foreground">{gt`No team updates yet.`}</p>
        )}
        <ol className="max-h-56 divide-y divide-border overflow-auto">
          {(onlyUnread && unread.length ? unread : activity).map((event) => (
            <li key={event.id} className="space-y-1 py-2">
              <div className="flex flex-wrap items-baseline gap-1.5">
                {notified(event) && <span className="font-medium text-info">{gt`New`}</span>}
                <strong>{display(event.actorId)}</strong>
                {event.kind === "assign"
                  ? event.assigneeId
                    ? gt`assigned to ${{ person: display(event.assigneeId) }}`
                    : gt`cleared the assignment`
                  : event.kind === "note"
                    ? gt`updated the shared note`
                    : event.kind === "defer"
                      ? gt`deferred the request`
                      : event.kind === "resume"
                        ? gt`resumed the request`
                        : null}
                <time className="ms-auto text-muted-foreground">
                  {new Date(event.atMs).toLocaleString()}
                </time>
              </div>
              {event.text && <p className="whitespace-pre-wrap">{event.text}</p>}
            </li>
          ))}
        </ol>
      </div>
      <Note key={String(snapshot.canEditShared) + "-shared"} {...props} personal={false} />
      <Note {...props} personal />
    </>
  );
}

// Defer holds the request for everyone; the personal snooze above only quiets one reminder.
function RequestDeferral({
  snapshot,
  request,
  saving,
  display,
}: WorkspaceProps & { display: (id: string) => string }) {
  const gt = useGT();
  const [draft, setDraft] = useState<{ reason: string; until: string } | null>(null);
  const { deferral, canDeferRequest, revision } = snapshot;
  if (deferral) {
    const { reason } = deferral;
    const person = display(deferral.byActorId);
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md border p-3">
        <p className="text-warning-foreground">
          {deferral.untilMs === null
            ? gt`Deferred by ${{ person }}: ${{ reason }}. Held until someone resumes it.`
            : gt`Deferred by ${{ person }} until ${{ time: new Date(deferral.untilMs).toLocaleString() }}: ${{ reason }}. It continues by itself then.`}
        </p>
        {canDeferRequest && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={saving}
            onClick={() => void request({ action: "resume_request", revision })}
          >{gt`Resume request`}</Button>
        )}
      </div>
    );
  }
  if (!canDeferRequest) return null;
  if (draft === null)
    return (
      <div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={saving}
          onClick={() => setDraft({ reason: "", until: "" })}
        >{gt`Defer request`}</Button>
      </div>
    );
  const untilMs = draft.until ? new Date(draft.until).getTime() : undefined;
  const submit = async () => {
    const change = { action: "defer_request" as const, reason: draft.reason.trim(), revision };
    if (await request(untilMs === undefined ? change : { ...change, untilMs })) setDraft(null);
  };
  return (
    <div className="grid gap-2 rounded-md border p-3">
      <p className="text-muted-foreground">{gt`Deferring stops new turns and charges for everyone until then. Open decisions can still be answered.`}</p>
      <label className="grid gap-1 font-medium">
        {gt`Why defer it`}
        <Textarea
          rows={2}
          maxLength={500}
          disabled={saving}
          value={draft.reason}
          onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
        />
      </label>
      <label className="grid gap-1 font-medium">
        {gt`Until (optional)`}
        <Input
          type="datetime-local"
          nativeInput
          disabled={saving}
          value={draft.until}
          onChange={(e) => setDraft({ ...draft, until: e.target.value })}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="xs"
          disabled={saving || draft.reason.trim() === ""}
          onClick={() => void submit()}
        >{gt`Defer for everyone`}</Button>
        <Button type="button" size="xs" variant="ghost" onClick={() => setDraft(null)}>
          {gt`Cancel`}
        </Button>
      </div>
    </div>
  );
}

function Assignment({ snapshot, request, saving, clearProblem }: WorkspaceProps) {
  const gt = useGT();
  const { members, assigneeId, revision } = snapshot;
  const names = memberLabels(members, gt);
  const [draft, setDraft] = useState<{
    assigneeId: string | null;
    text: string;
    revision: number;
  } | null>(null);
  const current = draft ?? { assigneeId, text: "", revision };
  const stale = current.revision !== revision;
  const former =
    current.assigneeId !== null && !members.some((member) => member.actorId === current.assigneeId);
  const assign = async () => {
    if (await request({ action: "assign", ...current })) setDraft(null);
  };
  return (
    <div className="grid grid-cols-1 gap-2">
      <label className="grid grid-cols-1 gap-1">
        {gt`Assigned to`}
        <select
          className="max-w-full rounded border border-border bg-background p-1"
          value={current.assigneeId ?? ""}
          disabled={saving || !snapshot.canEditShared}
          onChange={(e) => setDraft({ ...current, assigneeId: e.target.value || null })}
        >
          <option value="">{gt`Unassigned`}</option>
          {current.assigneeId && former && (
            <option
              value={current.assigneeId}
              disabled
            >{gt`Former member ${{ id: current.assigneeId }}`}</option>
          )}
          {members.map((member) => (
            <option key={member.actorId} value={member.actorId}>
              {names.get(member.actorId)}
            </option>
          ))}
        </select>
      </label>
      {draft && (
        <>
          <label className="grid gap-1">
            {gt`Handoff message`}
            <Textarea
              rows={2}
              value={draft.text}
              maxLength={4000}
              disabled={saving}
              onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            />
          </label>
          {stale && (
            <p role="alert">{gt`Current assignment is ${{ owner: assigneeId ? (names.get(assigneeId) ?? assigneeId) : gt`Unassigned` }}. Check the activity before reapplying.`}</p>
          )}
          <div className="flex flex-wrap gap-2">
            {stale ? (
              <Button
                type="button"
                size="xs"
                disabled={saving}
                onClick={() => {
                  setDraft({ ...draft, revision });
                  clearProblem();
                }}
              >{gt`Reapply handoff`}</Button>
            ) : (
              <Button
                type="button"
                size="xs"
                disabled={saving || former || draft.assigneeId === assigneeId}
                onClick={() => void assign()}
              >{gt`Save assignment`}</Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setDraft(null);
                clearProblem();
              }}
            >{gt`Cancel handoff`}</Button>
          </div>
        </>
      )}
    </div>
  );
}

function Note({
  snapshot,
  personal,
  request,
  saving,
  clearProblem,
}: WorkspaceProps & { personal: boolean }) {
  const gt = useGT();
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(null);
  const writable = personal || snapshot.canEditShared;
  const text = personal ? snapshot.privateNote : snapshot.note;
  const revision = personal ? snapshot.privateRevision : snapshot.revision;
  const stale = draft !== null && draft.revision !== revision;
  const save = async () => {
    if (draft && (await request({ action: personal ? "private" : "note", ...draft })))
      setDraft(null);
  };
  return (
    <details className="space-y-2 border-t border-border pt-2">
      <summary className="cursor-pointer font-medium">
        {personal ? gt`Private note` : gt`Shared note`}
        {draft && <span className="ms-2 text-muted-foreground">{gt`Unsaved`}</span>}
      </summary>
      <p className="text-muted-foreground">
        {personal
          ? gt`Only you can see this note in the workspace.`
          : gt`Team members can see this note and its history.`}
      </p>
      <Textarea
        aria-label={personal ? gt`Your private note` : gt`Team note`}
        value={draft?.text ?? text}
        readOnly={!writable}
        rows={3}
        disabled={saving}
        maxLength={4000}
        onChange={(e) => setDraft({ text: e.target.value, revision: draft?.revision ?? revision })}
      />
      {stale && (
        <div role="alert" className="space-y-1 rounded border border-border p-2">
          <p className="font-medium">{gt`Latest saved version`}</p>
          <p className="whitespace-pre-wrap">{text || gt`Empty note`}</p>
          <p>{gt`Merge any changes into your draft, then review it before saving.`}</p>
        </div>
      )}
      {writable && (
        <div className="flex flex-wrap gap-2">
          {stale ? (
            <Button
              type="button"
              size="xs"
              disabled={saving}
              onClick={() => {
                setDraft({ ...draft, revision });
                clearProblem();
              }}
            >{gt`Review merged draft`}</Button>
          ) : (
            <Button
              type="button"
              size="xs"
              disabled={saving || !draft || draft.text === text}
              onClick={() => void save()}
            >
              {personal ? gt`Save private note` : gt`Save team note`}
            </Button>
          )}
          {draft && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setDraft(null);
                clearProblem();
              }}
            >{gt`Use saved version`}</Button>
          )}
        </div>
      )}
    </details>
  );
}
