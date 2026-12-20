import * as Effect from "effect/Effect";
import { backupHome, busy, changed, noSpace } from "./PortableBackup.ts";

export const runBackupWorker = (base: string, keep: number) =>
  Effect.runPromise(
    backupHome(base, keep).pipe(
      Effect.match({
        onFailure: (error) =>
          error === busy
            ? "busy"
            : error === changed
              ? "changed"
              : error === noSpace
                ? "space"
                : error._tag === "BackupBundleError" && error.sha256
                  ? "proof"
                  : "failed",
        onSuccess: (result) => ("pruneWarning" in result && result.pruneWarning ? "saved" : "ok"),
      }),
    ),
  );
