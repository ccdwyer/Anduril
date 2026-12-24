import { Alert, AlertDescription } from "../ui/alert";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { type M, msg, T, useGT, useMessages, Var } from "gt-react";
import React, { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";

import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";

import { connectPairing } from "../../connection/onboarding";
import {
  isPrimaryEnvironmentPairingCredentialRejectedError,
  fetchSessionState,
  isStartupPairing,
  peekPairingTokenFromUrl,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
} from "../../environments/primary";
import { readHostedPairingRequest } from "../../hostedPairing";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { CommandBlock } from "../CommandBlock";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { useAtomCommand } from "../../state/use-atom-command";
import type { MessageResolver } from "../../i18n/messages";
import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";

export function PairingPendingSurface() {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Pairing with this environment`}
        description={gt`Validating the pairing link and preparing your session.`}
      />
    </StandalonePage>
  );
}

export function TeamPairingSurface({ hash, connected }: { hash: string; connected: boolean }) {
  const gt = useGT();
  const parts = new URLSearchParams(hash);
  const credential = parts.get("factory-connect") ?? "";
  const invitation = parts.get("factory-invite") ?? "";
  const valid =
    /^factory-connect-[-_a-zA-Z0-9]{43}$/.test(credential) &&
    /^[-_a-zA-Z0-9]{43}$/.test(invitation);
  const [status, setStatus] = useState<"idle" | "connecting" | "failed">("idle");
  const connect = async () => {
    if (!valid || connected || status === "connecting") return;
    setStatus("connecting");
    try {
      await submitServerAuthCredential(credential);
      // Reload the client with the newly paired cookie before reviewing the project.
      window.location.replace("/settings/access#factory-team=" + invitation);
    } catch {
      setStatus("failed");
    }
  };
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Join a Factory project`}
        description={
          connected
            ? gt`This browser is already connected. Send your invitation ID to the owner so you can keep your current access.`
            : !valid || status === "failed"
              ? gt`This link didn't work. Ask the project owner for a new one.`
              : gt`Connect this browser to ${{ host: window.location.host }} to review your invitation. Continue only if you trust the sender.`
        }
      />
      <div className="mt-5">
        {connected ? (
          <Button
            onClick={() => window.location.replace("/settings/access#factory-join")}
          >{gt`Join a Factory project`}</Button>
        ) : (
          valid && (
            <Button disabled={status === "connecting"} onClick={() => void connect()}>
              {status === "connecting"
                ? gt`Connecting…`
                : status === "failed"
                  ? gt`Retry`
                  : gt`Review invitation`}
            </Button>
          )
        )}
      </div>
    </StandalonePage>
  );
}

export function PairingRouteSurface({
  auth,
  initialErrorMessage,
  initialCredentialRejected = false,
  onAuthenticated,
}: {
  auth: AuthSessionState["auth"] | undefined;
  initialErrorMessage?: string;
  initialCredentialRejected?: boolean;
  onAuthenticated: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [link, setLink] = useState(() => ({
    token: peekPairingTokenFromUrl(),
    startup: isStartupPairing(),
  }));
  const autoPairToken = link.token;
  const [choice, setChoice] = useState<"checking" | "viewer" | "member" | "unknown" | null>(
    link.startup && autoPairToken ? "checking" : null,
  );
  const [credential, setCredential] = useState("");
  const [errorMessage, setErrorMessage] = useState(initialErrorMessage ?? "");
  const [credentialRejected, setCredentialRejected] = useState(initialCredentialRejected);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const activeLink = useRef<typeof link | null>(null);

  const submitCredential = async (nextCredential: string) => {
    setIsSubmitting(true);
    setErrorMessage("");

    let rejected = false;
    const submitError = await submitServerAuthCredential(nextCredential).then(
      () => null,
      (error) => {
        rejected = isPrimaryEnvironmentPairingCredentialRejectedError(error);
        return errorMessageFromUnknown(error, messages);
      },
    );

    setIsSubmitting(false);
    setCredentialRejected(rejected);
    setCredential(rejected ? "" : nextCredential);

    if (submitError) {
      setErrorMessage(submitError);
      return;
    }

    startTransition(() => {
      onAuthenticated();
    });
  };

  const handleSubmit = async (event?: React.SubmitEvent<HTMLFormElement>) => {
    event?.preventDefault();
    await submitCredential(credential);
  };

  const autoSubmit = useEffectEvent(async (request: typeof link) => {
    if (!request.token) return;
    if (request.startup) {
      const session = await fetchSessionState().catch(() => null);
      if (request !== activeLink.current) return;
      if (!session) return setChoice("unknown");
      if (session.authenticated) {
        if (AuthAdministrativeClientScopes.every((scope) => sessionGrantsScope(session, scope))) {
          onAuthenticated();
          return;
        }
        setChoice(sessionGrantsScope(session, AuthOrchestrationOperateScope) ? "member" : "viewer");
        return;
      }
    }
    setChoice(null);
    await submitCredential(request.token);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Strip the fragment before any session request and handle each incoming link once.
  useEffect(() => {
    if (!link.token || activeLink.current === link) return;
    activeLink.current = link;
    stripPairingTokenFromUrl();
    void autoSubmit(link);
  }, [link]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pairing link opened in this tab changes only the hash, which does not reload the page
  useEffect(() => {
    const takeLinkedToken = () => {
      const next = peekPairingTokenFromUrl();
      if (!next) return;
      const startup = isStartupPairing();
      activeLink.current = null;
      setChoice(startup ? "checking" : null);
      setCredential("");
      setLink({ token: next, startup });
    };
    window.addEventListener("hashchange", takeLinkedToken);
    return () => window.removeEventListener("hashchange", takeLinkedToken);
  }, []);

  if (choice === "checking") return <PairingPendingSurface />;
  if (choice && autoPairToken) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={
            choice === "unknown"
              ? gt`We couldn’t check your current sign-in.`
              : choice === "viewer"
                ? gt`You’re signed in as a viewer.`
                : gt`You’re signed in as a member with limited access.`
          }
          description={gt`Using this link instead signs you in as someone new on this browser, and your current access won’t carry over.`}
        />
        <div className="mt-5 flex flex-wrap gap-2">
          <Button onClick={onAuthenticated}>{gt`Continue`}</Button>
          <Button
            variant="outline"
            onClick={() => {
              setChoice(null);
              void submitCredential(autoPairToken);
            }}
          >{gt`Use this link instead`}</Button>
        </div>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={credentialRejected ? gt`Get a fresh link` : gt`Pair with this environment`}
        description={
          credentialRejected
            ? gt`This link or token wasn’t accepted. To connect, ask the owner for a new link. If you run Anduril yourself, open “On the server computer” below.`
            : describeAuthGate(auth?.bootstrapMethods ?? ["one-time-token"], messages)
        }
      />

      {window.location.search === "?cleanup=incomplete" && (
        <Alert variant="error">
          <AlertDescription>{gt`You’re signed out, but some chats or drafts may still be saved in this browser. Clear this site’s data in your browser settings.`}</AlertDescription>
        </Alert>
      )}

      {credentialRejected && (
        <details className="mt-4 space-y-3 text-sm">
          <summary className="cursor-pointer font-medium">{gt`On the server computer`}</summary>
          <p>{gt`Look for a fresh link in the terminal where Anduril started. To make one, run one of these commands in a second terminal. Use the same --base-dir if you set one.`}</p>
          <p>{gt`Connect a new browser`}</p>
          <CommandBlock command={`${APP_CLI_NAME} pair`} />
          <p>{gt`Become the first owner if nobody has claimed access`}</p>
          <CommandBlock command={`${APP_CLI_NAME} pair --first-owner`} />
          <p>{gt`If you lost access as an owner, confirm your name and follow the recovery prompts. Keep this link private.`}</p>
          <CommandBlock command={`${APP_CLI_NAME} pair --recover-owner`} />
        </details>
      )}

      <form className="mt-6 space-y-4" onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="pairing-token">
            <T>Pairing token</T>
          </label>
          <Input
            id="pairing-token"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            disabled={isSubmitting}
            nativeInput
            onChange={(event) => setCredential(event.currentTarget.value)}
            placeholder={gt`Paste a one-time token or pairing secret`}
            spellCheck={false}
            data-broadcast-field
            value={credential}
          />
        </div>

        {errorMessage && !credentialRejected ? (
          <Alert variant="error">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Button disabled={isSubmitting} size="sm" type="submit">
            {isSubmitting ? gt`Pairing...` : gt`Continue`}
          </Button>
          <Button
            disabled={isSubmitting}
            onClick={() => window.location.reload()}
            size="sm"
            variant="outline"
          >
            <T>Reload app</T>
          </Button>
        </div>
      </form>

      <div className="mt-6 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
        {describeSupportedMethods(auth?.bootstrapMethods ?? ["one-time-token"], messages)}
      </div>
    </StandalonePage>
  );
}

export function HostedPairingRouteSurface() {
  const m = useMessages();
  const connectPairingEnvironment = useAtomCommand(connectPairing, {
    reportFailure: false,
  });
  const [request] = useState(readHostedPairingRequest);
  // The origin shows the scheme along with the host.
  const [origin] = useState(() => {
    if (!request) return null;
    try {
      return new URL(
        resolveRemotePairingTarget({ host: request.host, pairingCode: request.token }).httpBaseUrl,
      ).origin;
    } catch {
      return null;
    }
  });
  const gt = useGT();
  const [status, setStatus] = useState<"confirm" | "pairing" | "paired" | "error">(
    origin ? "confirm" : "error",
  );
  const [message, setMessage] = useState(() =>
    origin
      ? m(msg("This link adds a backend to this browser. Continue only if you trust it."))
      : request
        ? m(msg("This pairing link has an invalid backend host."))
        : m(msg("This pairing link is missing its backend host or token.")),
  );
  const [canRetry, setCanRetry] = useState(false);
  // Nothing is sent to the link's host until the user confirms.
  // The token stays in the URL until then: the root route picks this page from it.
  const tokenSubmittedRef = useRef(false);

  const submitHostedPairingRequest = async () => {
    if (!request) {
      setStatus("error");
      setMessage(gt`This pairing link is missing its backend host or token.`);
      setCanRetry(false);
      return;
    }

    if (tokenSubmittedRef.current) {
      setStatus("error");
      setMessage(
        gt`This one-time pairing token was already submitted. Request a new pairing link.`,
      );
      setCanRetry(false);
      return;
    }

    setStatus("pairing");
    setMessage(gt`Connecting to this backend.`);
    setCanRetry(false);
    tokenSubmittedRef.current = true;
    stripPairingTokenFromUrl();

    const result = await connectPairingEnvironment({
      host: request.host,
      pairingCode: request.token,
    });
    if (result._tag === "Success") {
      setStatus("paired");
      setMessage(
        request.label
          ? gt`${{ environment: request.label }} is saved in this browser.`
          : gt`The environment is saved in this browser.`,
      );
      return;
    }

    tokenSubmittedRef.current = false;
    setStatus("error");
    setCanRetry(true);
    setMessage(
      gt`${{ error: errorMessageFromUnknown(squashAtomCommandFailure(result), m) }} If the backend accepted this one-time token, request a new pairing link before retrying.`,
    );
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={
          status === "paired"
            ? gt`Backend paired`
            : status === "error"
              ? gt`Pairing failed`
              : status === "confirm"
                ? gt`Add this backend?`
                : gt`Pairing backend`
        }
        description={message}
      />

      {request ? (
        <div className="mt-5 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
          <T>
            Host:{" "}
            <span className="font-mono text-foreground/80">
              <Var>{origin ?? request.host}</Var>
            </span>
          </T>
        </div>
      ) : null}

      {status === "error" ? (
        <Alert variant="error" className="mt-5">
          <AlertDescription>
            <T>
              Verify the backend is reachable from this browser, supports CORS for hosted clients,
              and is served over HTTPS when opening this page from HTTPS.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="mt-6 flex flex-wrap gap-2">
        {status === "confirm" ? (
          <>
            <Button size="sm" onClick={() => void submitHostedPairingRequest()}>
              <T>Add backend</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                stripPairingTokenFromUrl();
                window.location.href = "/";
              }}
            >
              <T>Cancel</T>
            </Button>
          </>
        ) : status === "pairing" ? (
          <Button disabled size="sm">
            <T>Pairing...</T>
          </Button>
        ) : canRetry ? (
          <Button size="sm" onClick={() => void submitHostedPairingRequest()}>
            <T>Try again</T>
          </Button>
        ) : null}
        {status === "paired" ? (
          <Button size="sm" variant="outline" onClick={() => (window.location.href = "/")}>
            <T>Open app</T>
          </Button>
        ) : null}
      </div>
    </StandalonePage>
  );
}

function errorMessageFromUnknown(error: unknown, m: M): string {
  const detail = errorDisplayMessage(error, m);
  if (detail !== null) return detail;

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return m(msg("Authentication failed."));
}

function describeAuthGate(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: MessageResolver,
): string {
  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg("This environment expects a trusted pairing credential before the app can connect."),
    );
  }

  return resolve(msg("Enter a pairing token to start a session with this environment."));
}

function describeSupportedMethods(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: MessageResolver,
): string {
  if (
    bootstrapMethods.includes("desktop-bootstrap") &&
    bootstrapMethods.includes("one-time-token")
  ) {
    return resolve(
      msg(
        "Desktop-managed pairing and one-time pairing tokens are both accepted for this environment.",
      ),
    );
  }

  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg(
        "This environment is desktop-managed. Open it from the desktop app or paste a bootstrap credential if one was issued explicitly.",
      ),
    );
  }

  return resolve(
    msg(
      "This environment accepts one-time pairing tokens. Pairing links can open this page directly, or you can paste the token here.",
    ),
  );
}
