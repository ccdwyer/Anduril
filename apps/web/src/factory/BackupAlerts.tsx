import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";
import { useGT } from "gt-react";
import { environmentSummaries } from "../state/presentation";
import { toastManager } from "../components/ui/toast";
import { fetchFactoryHttp } from "./factoryHttp";

export function BackupAlerts() {
  const ids = useAtomValue(environmentSummaries.environmentIdsAtom);
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Claim outstanding server alerts when an operator returns.
  useEffect(() => {
    const check = () => {
      if (document.hidden) return;
      for (const id of ids) {
        void fetchFactoryHttp(id, "/api/factory/backup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "alert" }),
        })
          .then(async (response) => {
            if (response.status !== 200) return;
            const result: unknown = await response.json();
            if (
              result &&
              typeof result === "object" &&
              "message" in result &&
              typeof result.message === "string"
            )
              toastManager.add({
                type: "error",
                title: gt`Backup failed. See Settings → Maintenance.`,
                description: result.message,
              });
          })
          .catch(() => undefined);
      }
    };
    check();
    const timer = setInterval(check, 60000);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ids, gt]);
  return null;
}
