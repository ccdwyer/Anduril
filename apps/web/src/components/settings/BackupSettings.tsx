import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type BackupCommand, BackupStatus } from "@t3tools/contracts/computerSetup";
import { appUserDocUrl } from "@t3tools/contracts/appIdentity";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEffect, useRef, useState } from "react";
import { fetchFactoryHttp } from "../../factory/factoryHttp";
import { WorkerCopy } from "../../factory/fleet/WorkerCopy";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const RESTORE_GUIDE_URL = appUserDocUrl("restore.md");
const decode = Schema.decodeUnknownSync(BackupStatus);
async function requestBackup(environmentId: EnvironmentId, command: BackupCommand) {
  const response = await fetchFactoryHttp(environmentId, "/api/factory/backup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  if (![200, 204, 403, 404].includes(response.status)) throw new Error();
  return response.status === 200 ? decode(await response.json()) : null;
}

export function BackupSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const serial = useRef(0);
  const send = useStableCallback(async (command: BackupCommand) => {
    const id = ++serial.current;
    if (command.action !== "status") setSaving(true);
    const data = await requestBackup(environmentId, command).catch(() => undefined);
    if (serial.current !== id) return;
    setFailed(data === undefined);
    setStatus(data ?? null);
    setSaving(false);
  });
  const running = status?.running;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe backups started by the scheduler and other tabs.
  useEffect(() => {
    if (saving) return;
    const refresh = () => void send({ action: "status" });
    if (running === undefined && !failed) refresh();
    const timer = setInterval(refresh, running ? 1000 : 15000);
    return () => clearInterval(timer);
  }, [send, running, saving, failed]);
  if (failed)
    return (
      <SettingsSection title={gt`Backups`}>
        <SettingsRow
          title={gt`Could not check backups. Check your connection and server folder permissions.`}
          control={
            <Button
              variant="outline"
              onClick={() => send({ action: "status" })}
            >{gt`Try again`}</Button>
          }
        />
      </SettingsSection>
    );
  if (!status) return null;
  const { daily, dismissed, latest, keep, failure } = status;
  const counts = [1, 3, 7, 14, 30] as const;
  return (
    <SettingsSection id="backups" title={gt`Backups`}>
      <SettingsRow
        title={
          <span role="status">
            {running
              ? gt`Saving and checking your backup…`
              : status.waiting
                ? gt`Waiting for build checks to finish`
                : latest
                  ? gt`Last successful backup · ${{ date: new Date(latest.at).toLocaleString() }}`
                  : gt`No backup yet`}
          </span>
        }
        control={
          <Button
            disabled={saving || running}
            onClick={() => send({ action: "start" })}
          >{gt`Back up now`}</Button>
        }
        description={gt`Backups contain private chats, code snippets and secrets. Save your project repositories separately. If you lose this computer, you lose its backups too. Copy the file from the server to a private external drive.`}
      >
        {RESTORE_GUIDE_URL ? (
          <a
            className="text-info text-sm underline"
            target="_blank"
            rel="noreferrer"
            href={RESTORE_GUIDE_URL}
          >{gt`How to restore`}</a>
        ) : null}
        {status.notice ? (
          <p role="status" className="text-sm">
            {status.notice}
          </p>
        ) : null}
        {failure ? (
          <p role="alert" className="text-sm text-destructive">
            {new Date(failure.at).toLocaleString()} · {failure.message}
          </p>
        ) : null}
        {status.missing ? (
          <p className="text-sm text-warning-foreground">{gt`Some backups were not found. Check the backup folder on the server.`}</p>
        ) : null}
        {latest ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <code className="min-w-0 flex-1 basis-56 select-all wrap-anywhere">{latest.file}</code>
            <WorkerCopy text={latest.file} commandLabel={gt`Copy file path`} />
          </div>
        ) : null}
        {latest?.localCode.length ? (
          <p className="text-sm text-warning-foreground">
            {gt`Some project code is only on this computer. Copy those projects to another drive too.`}{" "}
            {latest.localCode.join(", ")}
          </p>
        ) : null}
        {latest?.externalQueue ? (
          <p className="text-sm text-warning-foreground">{gt`The separate job queue is outside this backup. Keep a copy of it too.`}</p>
        ) : null}
      </SettingsRow>
      <SettingsRow
        title={gt`Back up every day`}
        description={
          !daily && !dismissed ? (
            <span>
              {gt`Turn this on so you always have a recent copy.`}{" "}
              <Button
                variant="link"
                size="compact"
                disabled={saving}
                onClick={() => send({ action: "dismiss" })}
              >{gt`Dismiss`}</Button>
            </span>
          ) : null
        }
        control={
          <Switch
            disabled={saving}
            aria-label={gt`Back up every day`}
            checked={daily}
            onCheckedChange={(enabled) => send({ action: "daily", enabled })}
          />
        }
      />
      <SettingsRow
        title={gt`Backups to keep`}
        description={gt`After a successful backup, older copies made here are removed.`}
        control={
          <Select
            disabled={saving || running}
            value={keep}
            onValueChange={(count) => {
              if (count) void send({ action: "keep", count });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Backups to keep`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end">
              {counts.map((n) => (
                <SelectItem key={n} value={n}>
                  {n}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
