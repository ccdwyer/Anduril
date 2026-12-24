import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { fetchFactoryHttp } from "../factoryHttp";
import { clearUnsentInputEnvironment } from "../ideation/unsentInput";

const cancelled = Symbol("cancelled");
const status = Schema.Struct({
  enabled: Schema.Boolean,
  authenticated: Schema.Boolean,
  actorId: Schema.NullOr(Schema.String),
  expiresAtMs: Schema.NullOr(Schema.Int),
});
const decodeStatus = Schema.decodeUnknownSync(status);
const decodeStart = Schema.decodeUnknownSync(
  Schema.Struct({ authorizationUrl: Schema.String, redirectUri: Schema.String }),
);
const decodeProof = Schema.decodeUnknownSync(
  Schema.Struct({
    code: Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(4096))),
    state: Schema.NonEmptyString,
  }),
);

async function send(environmentId: EnvironmentId, body: object, signal: AbortSignal) {
  const response = await fetchFactoryHttp(environmentId, "/api/factory/identity", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw new Error("Identity unavailable");
  return response.json() as Promise<unknown>;
}

export function authorizationTarget(start: unknown, origin: string) {
  const { authorizationUrl, redirectUri } = decodeStart(start);
  const url = new URL(authorizationUrl);
  const state = url.searchParams.get("state");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !state ||
    state.length > 1024 ||
    url.searchParams.getAll("state").length !== 1 ||
    redirectUri !== origin + "/factory-oidc-callback.html" ||
    url.searchParams.get("redirect_uri") !== redirectUri
  )
    throw new Error("Unexpected identity destination");
  return { url, state };
}

export function FactoryIdentity({
  environmentId,
  dirty,
  refresh,
}: {
  environmentId: EnvironmentId;
  dirty: boolean;
  refresh: () => void;
}) {
  const gt = useGT();
  const [identity, setIdentity] = useState<typeof status.Type>();
  const [busy, setBusy] = useState<"waiting" | "submitted" | null>(null);
  const [error, setError] = useState<"incomplete" | "failed" | "popup">();
  const pending = useRef<AbortController | null>(null);
  const checking = useRef<AbortController | null>(null);
  const shouldCheck = useEffectEvent(() => identity?.enabled || error);
  const applyStatus = useEffectEvent((next: typeof status.Type, initial: boolean) => {
    setIdentity(next);
    if (error !== "incomplete" || !next.enabled || next.authenticated) setError(undefined);
    if (
      !initial &&
      (identity?.actorId !== next.actorId ||
        identity?.authenticated !== next.authenticated ||
        identity?.enabled !== next.enabled)
    )
      refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The paired server session can change in another tab while this workspace is inactive.
  useEffect(() => {
    const checkStatus = async (initial: boolean) => {
      if (pending.current || (!initial && !shouldCheck())) return;
      checking.current?.abort();
      const abort = new AbortController();
      checking.current = abort;
      try {
        const next = decodeStatus(await send(environmentId, { action: "status" }, abort.signal));
        if (!abort.signal.aborted) applyStatus(next, initial);
      } catch {
        if (abort.signal.aborted) return;
        setIdentity(undefined);
        setError("failed");
      }
    };
    void checkStatus(true);
    let left = false;
    const onBlur = () => {
      left = true;
    };
    const onFocus = () => {
      if (!left) return;
      left = false;
      void checkStatus(false);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      checking.current?.abort();
      pending.current?.abort();
    };
  }, [environmentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate the cached role query when the server-issued session timer expires.
  useEffect(() => {
    if (!identity?.authenticated || !identity.expiresAtMs) return;
    const timer = setTimeout(
      () => {
        checking.current?.abort();
        setIdentity({ ...identity, authenticated: false, actorId: null, expiresAtMs: null });
        refresh();
      },
      Math.max(0, identity.expiresAtMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [identity, refresh]);
  if (!identity?.enabled && !error && !busy) return null;
  const perform = async () => {
    if (pending.current) return;
    const abort = new AbortController();
    const { signal } = abort;
    checking.current?.abort();
    pending.current = abort;
    setBusy(identity ? "waiting" : "submitted");
    setError(undefined);
    const login = identity?.enabled && !identity.authenticated;
    let popup: Window | null = null;
    let channel: BroadcastChannel | undefined;
    const timer = setTimeout(() => abort.abort(), 180000);
    // After dispatch, only a status read can resolve a lost response. Aborting
    // the request cannot undo a proof exchange or logout on the coordinator.
    const submit = async (
      body: { action: "logout" } | { action: "finish"; code: string; state: string },
    ) => {
      signal.throwIfAborted();
      clearTimeout(timer);
      setBusy("submitted");
      try {
        return decodeStatus(await send(environmentId, body, signal));
      } catch {
        signal.throwIfAborted();
        try {
          const confirmed = decodeStatus(await send(environmentId, { action: "status" }, signal));
          signal.throwIfAborted();
          if (confirmed.authenticated !== (body.action === "finish")) setError("failed");
          return confirmed;
        } catch (cause) {
          signal.throwIfAborted();
          setIdentity(undefined);
          refresh();
          throw cause;
        }
      }
    };
    try {
      let next: typeof status.Type;
      if (login) {
        const loginWindow = window.open("about:blank", "_blank", "popup,width=520,height=680");
        if (!loginWindow) throw new Error("Popup required");
        popup = loginWindow;
        loginWindow.opener = null;
        const start = await send(environmentId, { action: "start" }, signal);
        signal.throwIfAborted();
        const { url, state } = authorizationTarget(start, location.origin);
        const receiver = new BroadcastChannel("factory-oidc-" + state);
        channel = receiver;
        const reply = await new Promise<unknown>((resolve, reject) => {
          receiver.onmessage = (e) => resolve(e.data);
          signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
          loginWindow.location.replace(url.href);
        });
        const proof = decodeProof(reply);
        if (proof.state !== state) throw new Error("Unknown challenge");
        if (proof.code === null) {
          setError("incomplete");
          return;
        }
        next = await submit({ action: "finish", state, code: proof.code });
      } else if (identity?.authenticated) {
        // Without a reply the sign-out may still have happened, so the text goes then too.
        next = await submit({ action: "logout" }).catch((cause: unknown) => {
          clearUnsentInputEnvironment(environmentId);
          throw cause;
        });
        if (!next.authenticated) clearUnsentInputEnvironment(environmentId);
      } else {
        next = decodeStatus(await send(environmentId, { action: "status" }, signal));
      }
      signal.throwIfAborted();
      setIdentity(next);
      refresh();
    } catch {
      if (signal.reason !== cancelled) setError(login && !popup ? "popup" : "failed");
    } finally {
      clearTimeout(timer);
      channel?.close();
      popup?.close();
      pending.current = null;
      setBusy(null);
    }
  };
  return (
    <div
      className="flex flex-wrap items-center gap-3 border-b px-4 py-2 text-sm wrap-anywhere"
      data-testid="factory-identity"
    >
      {error === "incomplete" ? (
        <span role="alert">{gt`Organization sign-in was not completed. Try again or ask your organization administrator for access.`}</span>
      ) : error === "popup" ? (
        <span role="alert">{gt`Could not verify organization sign-in. Check the connection and allow pop-ups in your browser.`}</span>
      ) : identity?.authenticated ? (
        <span role={error ? "alert" : undefined}>
          {gt`Signed in as ${{ actor: identity.actorId ?? "" }}`}
          {error && <> · {gt`Check the connection and try signing out again.`}</>}
        </span>
      ) : error ? (
        <span role="alert">{gt`Could not verify organization sign-in. Check the connection and try again.`}</span>
      ) : (
        <span>{gt`Organization sign-in`}</span>
      )}
      {busy === "submitted" ? (
        <span role="status">{gt`Checking session…`}</span>
      ) : busy ? (
        <Button
          size="compact"
          variant="outline"
          onClick={() => pending.current?.abort(cancelled)}
        >{gt`Cancel`}</Button>
      ) : (
        <Button
          size="compact"
          variant="outline"
          disabled={dirty && !!identity}
          onClick={() => void perform()}
        >
          {!identity ? gt`Retry` : identity.authenticated ? gt`Sign out` : gt`Sign in with SSO`}
        </Button>
      )}
      {dirty && <span>{gt`Save or discard workflow edits before changing accounts.`}</span>}
    </div>
  );
}
