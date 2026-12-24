import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type {
  CredentialRecordView,
  FactoryOrgRevokeCredentialInput,
  FactoryOrgRevokeCredentialResult,
  FactoryOrgRotateCredentialInput,
  FactoryOrgRotateCredentialResult,
} from "@t3tools/contracts/factoryOrg";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";

export interface CredentialVaultDrawerProps {
  readonly projectId: ProjectId;
  readonly credentials: ReadonlyArray<CredentialRecordView>;
  readonly includeRevoked?: boolean;
  readonly onToggleIncludeRevoked?: (next: boolean) => void;
  readonly onRotateCredential?: (
    input: FactoryOrgRotateCredentialInput,
  ) => void | Promise<FactoryOrgRotateCredentialResult | undefined>;
  readonly onRevokeCredential?: (
    input: FactoryOrgRevokeCredentialInput,
  ) => void | Promise<FactoryOrgRevokeCredentialResult | undefined>;
}

export function CredentialVaultDrawer(props: CredentialVaultDrawerProps) {
  return <ProjectVault key={props.projectId} {...props} />;
}

function ProjectVault({
  projectId,
  credentials,
  includeRevoked = false,
  onToggleIncludeRevoked,
  onRotateCredential,
  onRevokeCredential,
}: CredentialVaultDrawerProps) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [reference, setReference] = useState("");
  const [grace, setGrace] = useState("0");
  const [reason, setReason] = useState("");
  const [selection, setTarget] = useState<CredentialRecordView | null>(null);
  const [busy, setBusy] = useState<"rotate" | "revoke" | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const visible = credentials
    .filter((c) => c.projectId === projectId && (includeRevoked || c.status !== "revoked"))
    .toSorted((a, b) => a.secretName.localeCompare(b.secretName) || b.version - a.version);
  const target = visible.find(
    (c) => c.credentialId === selection?.credentialId && c.status === selection.status,
  );
  const active = visible.find((c) => c.secretName === name.trim() && c.status === "active");

  function selectTarget(next: CredentialRecordView | null) {
    setTarget(next);
    setReason("");
    setError("");
    setFeedback("");
  }

  async function rotate() {
    if (!onRotateCredential || busy) return;
    setFeedback("");
    const ref = reference.trim();
    if (!name.trim() || !/^(?:env:[A-Za-z_][A-Za-z0-9_]*|(?:file|vault):\S[^\r\n]*)$/.test(ref)) {
      setReference("");
      setError(
        gt`Enter a credential name and an env:, file: or vault: reference. Never paste a secret value.`,
      );
      return;
    }
    const ms = Number(grace);
    if (!/^\d+$/.test(grace) || !Number.isSafeInteger(ms + Date.now())) {
      setError(gt`Use whole milliseconds, starting at zero.`);
      return;
    }
    setBusy("rotate");
    setReference("");
    setError("");
    const failed = gt`Rotation unconfirmed. Check the latest version and the server’s reference permissions before retrying.`;
    try {
      const result = await onRotateCredential({
        projectId,
        secretName: TrimmedNonEmptyString.make(name.trim()),
        secretMaterialRef: TrimmedNonEmptyString.make(ref),
        ...(ms > 0 ? { gracePeriodMs: NonNegativeInt.make(ms) } : {}),
      });
      if (
        !result ||
        result.credential.projectId !== projectId ||
        result.credential.secretName !== name.trim() ||
        result.credential.status !== "active"
      ) {
        setError(failed);
        return;
      }
      setFeedback(
        gt`${result.credential.secretName} v${result.credential.version} is active for new calls.`,
      );
      setName("");
      setGrace("0");
    } catch {
      setError(failed);
    } finally {
      setBusy(null);
    }
  }

  async function revoke(cred: CredentialRecordView) {
    if (!onRevokeCredential || busy || !reason.trim()) return;
    setError("");
    setFeedback("");
    if (reason.trim().startsWith("retired:")) {
      setError(gt`Use a revocation reason without the reserved retirement prefix.`);
      return;
    }
    setBusy("revoke");
    const failed = gt`Revocation unconfirmed. Check revoked versions and active sessions before retrying.`;
    try {
      const result = await onRevokeCredential({
        projectId,
        credentialId: cred.credentialId,
        secretName: cred.secretName,
        reason: TrimmedNonEmptyString.make(reason.trim()),
      });
      if (
        !result ||
        result.credential.projectId !== projectId ||
        result.credential.credentialId !== cred.credentialId ||
        result.credential.status !== "revoked"
      ) {
        setError(failed);
        return;
      }
      selectTarget(null);
      setFeedback(
        gt`Revoked ${cred.secretName} v${cred.version}. Sessions marked terminated: ${result.terminatedSessionsCount}. Reconciliations triggered: ${result.reconciliationTriggeredCount}.`,
      );
    } catch {
      setError(failed);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      data-testid="org-credential-vault-drawer"
      aria-label={gt`Credential vault`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{gt`Credential vault`}</h3>
        <label className="flex items-center gap-2">
          <Checkbox
            checked={includeRevoked}
            disabled={!onToggleIncludeRevoked || !!busy}
            data-testid="org-cred-include-revoked"
            onCheckedChange={(next) => onToggleIncludeRevoked?.(next)}
          />
          {gt`Show revoked`}
        </label>
      </div>
      {onRotateCredential && (
        <fieldset
          disabled={!!busy || !!target}
          className="min-w-0 space-y-2 rounded-md border border-border bg-muted/20 p-3"
        >
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid min-w-0 flex-[1_1_9rem] gap-1">
              {gt`Credential name`}
              <Input
                size="compact"
                font="mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
                data-testid="org-cred-secret-name"
                placeholder={gt`GITHUB_TOKEN`}
              />
            </label>
            <label className="grid min-w-0 flex-[2_1_14rem] gap-1">
              {gt`Server reference`}
              <Input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                size="compact"
                font="mono"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                data-testid="org-cred-secret-ref"
                placeholder="env:T3_FACTORY_TENANT_SECRET_GH"
              />
            </label>
            <label className="grid min-w-0 flex-[1_1_6rem] gap-1">
              {gt`Grace (ms)`}
              <Input
                size="compact"
                inputMode="numeric"
                value={grace}
                onChange={(e) => setGrace(e.target.value)}
                data-testid="org-cred-grace-ms"
              />
            </label>
            <Button
              size="sm"
              disabled={!!busy || !!target}
              onClick={() => void rotate()}
              data-testid="org-cred-rotate-submit"
            >
              {busy === "rotate"
                ? gt`Saving…`
                : active
                  ? gt`Rotate v${active.version}`
                  : gt`Add or rotate`}
            </Button>
          </div>
          <p className="text-muted-foreground">{gt`Use env:, file: or vault: references only. New calls switch immediately. Zero grace ends previous sessions now.`}</p>
        </fieldset>
      )}
      {error && (
        <p role="alert" data-testid="org-cred-error" className="text-destructive">
          {error}
        </p>
      )}
      {feedback && (
        <p role="status" data-testid="org-cred-feedback" className="wrap-anywhere text-success">
          {feedback}
        </p>
      )}
      {!visible.length && (
        <p
          data-testid="org-cred-empty"
          className="text-muted-foreground"
        >{gt`No credentials to display in this view.`}</p>
      )}
      {visible.map((cred) => {
        const confirming =
          target?.credentialId === cred.credentialId && target.status === cred.status;
        const timestamp = cred.revokedAtMs ?? cred.rotatedAtMs;
        return (
          <div
            key={cred.credentialId}
            data-testid={`org-cred-row-${cred.secretName}-v${cred.version}`}
            className="space-y-2 rounded-md border border-border p-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="font-mono wrap-anywhere">
                    {cred.secretName} v{cred.version}
                  </strong>
                  <span
                    data-testid={`org-cred-status-${cred.secretName}-v${cred.version}`}
                    className={
                      cred.status === "active"
                        ? "text-success"
                        : cred.status === "rotated_grace"
                          ? "text-warning"
                          : "text-muted-foreground"
                    }
                  >
                    {cred.status === "active"
                      ? gt`Active`
                      : cred.status === "rotated_grace"
                        ? gt`Grace period`
                        : gt`Revoked`}
                  </span>
                </div>
                <p className="text-muted-foreground">
                  <span className="font-mono">{gt`SHA-256 ${cred.fingerprintSha256?.slice(0, 12)}…`}</span>
                  {timestamp != null &&
                    (cred.revokedAtMs != null
                      ? gt` · Revoked ${new Date(timestamp).toLocaleString()}`
                      : gt` · Rotated ${new Date(timestamp).toLocaleString()}`)}
                </p>
              </div>
              {!confirming && (
                <div className="flex flex-wrap gap-2">
                  {cred.status === "active" && onRotateCredential && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!!busy}
                      onClick={() => {
                        selectTarget(null);
                        setName(cred.secretName);
                        setReference("");
                        setGrace("0");
                      }}
                    >{gt`Rotate`}</Button>
                  )}
                  {cred.status !== "revoked" && onRevokeCredential && (
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={!!busy}
                      aria-label={gt`Revoke ${cred.secretName} v${cred.version}`}
                      onClick={() => {
                        setReference("");
                        selectTarget(cred);
                      }}
                      data-testid={`org-cred-revoke-${cred.secretName}-v${cred.version}`}
                    >{gt`Revoke`}</Button>
                  )}
                </div>
              )}
            </div>
            {confirming && (
              <div className="space-y-2 border-t border-border pt-2">
                <p className="wrap-anywhere">{gt`Revoke only ${cred.secretName} v${cred.version}? This ends its sessions and may block project work. Other versions and the provider key remain unchanged.`}</p>
                <label className="grid gap-1">
                  {gt`Audit reason (required, no secrets)`}
                  <Input
                    size="compact"
                    value={reason}
                    disabled={!!busy}
                    onChange={(e) => setReason(e.target.value)}
                    data-testid="org-cred-revoke-reason"
                  />
                </label>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!!busy}
                    onClick={() => selectTarget(null)}
                  >{gt`Cancel`}</Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={!!busy || !reason.trim()}
                    data-testid="org-cred-confirm"
                    onClick={() => void revoke(cred)}
                  >
                    {busy === "revoke" ? gt`Revoking…` : gt`Revoke v${cred.version} now`}
                  </Button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
