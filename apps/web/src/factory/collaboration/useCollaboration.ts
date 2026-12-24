import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import * as Schema from "effect/Schema";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { fetchFactoryHttp } from "../factoryHttp";

export interface CollaborationScope {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
  runId?: string;
  expectedActorId?: string | undefined;
}
type Change =
  | { action: "release"; failedSequence: number }
  | { action: "comment"; text: string; mentions: readonly string[] }
  | { action: "assign"; assigneeId: string | null; text: string; revision: number }
  | { action: "note" | "private"; text: string; revision: number }
  | { action: "defer"; through: number; revision: number; snoozed: boolean }
  | { action: "defer_request"; reason: string; untilMs?: number; revision: number }
  | { action: "resume_request"; revision: number }
  | { action: "read"; through: number };
const decode = Schema.decodeUnknownSync(CollaborationSnapshot);

function send(scope: CollaborationScope, data: object, signal: AbortSignal) {
  return fetchFactoryHttp(scope.environmentId, "/api/factory/collaboration", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: scope.projectId,
      requestId: scope.requestId,
      expectedActorId: scope.expectedActorId,
      ...data,
    }),
    signal,
  });
}

export function useCollaboration(scope: CollaborationScope, onInboxChange?: () => void) {
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null);
  const [problem, setProblem] = useState<
    "denied" | "offline" | "conflict" | "invalid" | "paused" | "history" | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [clientId] = useState(randomUUID);
  const pending = useRef<{ controller: AbortController; writing: boolean } | null>(null);
  // Each editor can have one unconfirmed write. An unrelated write or read must not
  // turn a retry into a second notification.
  const retry = useRef(new Map<Change["action"], { key: string; id: string }>());

  const request = async (change?: Change) => {
    if (pending.current?.writing || (pending.current && !change) || (change && !snapshot))
      return false;
    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { controller, writing: !!change };
    const id = (edit: Change) => {
      const key = JSON.stringify([snapshot?.actorId, edit]);
      const previous = retry.current.get(edit.action);
      if (previous?.key === key) return previous.id;
      const mutationId = randomUUID();
      retry.current.set(edit.action, { key, id: mutationId });
      return mutationId;
    };
    if (change) setSaving(true);
    try {
      const response = await send(
        scope,
        change
          ? {
              ...change,
              expectedActorId: snapshot?.actorId,
              ...(change.action === "read" ||
              change.action === "defer" ||
              change.action === "release"
                ? {}
                : { mutationId: id(change) }),
            }
          : {
              action: "sync",
              clientId,
              ...(scope.runId ? { location: "run", runId: scope.runId } : { location: "request" }),
            },
        AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      );
      if (controller.signal.aborted) return false;
      if ([401, 403, 404, 410].includes(response.status)) {
        setSnapshot(null);
        retry.current.clear();
        setProblem("denied");
        return false;
      }
      if (!response.ok && response.status !== 409) {
        if (change?.action === "release" && [422, 423].includes(response.status)) {
          setProblem(response.status === 423 ? "paused" : "history");
        } else {
          setProblem(response.status === 400 ? "invalid" : "offline");
        }
        return false;
      }
      const next = decode(await response.json());
      if (controller.signal.aborted) return false;
      if (
        next.projectId !== scope.projectId ||
        next.requestId !== scope.requestId ||
        (scope.expectedActorId !== undefined && next.actorId !== scope.expectedActorId)
      ) {
        setSnapshot(null);
        retry.current.clear();
        setProblem("denied");
        return false;
      }
      setSnapshot(next);
      if (snapshot && next.actorId !== snapshot.actorId) {
        retry.current.clear();
        setProblem(null);
        return false;
      }
      if (response.status === 409) {
        onInboxChange?.();
        if (
          change?.action === "release" ||
          (change?.action === "defer" && change.snoozed === (next.deferredUntilMs != null))
        ) {
          setProblem(null);
          return false;
        }
        setProblem("conflict");
        return false;
      }
      if (change) retry.current.delete(change.action);
      if (
        change?.action === "read" ||
        change?.action === "private" ||
        change?.action === "assign" ||
        change?.action === "release" ||
        change?.action === "defer" ||
        (snapshot &&
          (snapshot.quarantine?.failedSequence !== next.quarantine?.failedSequence ||
            snapshot.readThrough !== next.readThrough ||
            snapshot.deferredUntilMs !== next.deferredUntilMs ||
            snapshot.privateRevision !== next.privateRevision ||
            snapshot.assigneeId !== next.assigneeId ||
            snapshot.events.at(-1)?.id !== next.events.at(-1)?.id))
      )
        onInboxChange?.();
      setProblem((previous) => {
        if (change) return null;
        if (previous === "conflict" || previous === "invalid") return previous;
        if (
          (previous === "paused" || previous === "history") &&
          next.quarantine &&
          next.quarantine.failedSequence === snapshot?.quarantine?.failedSequence
        )
          return previous;
        return null;
      });
      return true;
    } catch {
      if (!controller.signal.aborted) setProblem("offline");
      return false;
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null;
        if (change) setSaving(false);
      }
    }
  };
  const sync = useEffectEvent(() => {
    if (!document.hidden) void request();
  });
  const leave = useEffectEvent(() => {
    pending.current?.controller.abort();
    pending.current = null;
    void send(scope, { action: "leave", clientId }, AbortSignal.timeout(5000)).catch(() => {});
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- maintain the open request's presence lease, and retire it on unmount
  useEffect(() => {
    const initial = window.setTimeout(sync, 0);
    const timer = window.setInterval(sync, 12000);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
      leave();
    };
  }, []);
  return { snapshot, problem, saving, request, clearProblem: () => setProblem(null) };
}
