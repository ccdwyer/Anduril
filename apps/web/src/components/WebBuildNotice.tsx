import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { APP_DISPLAY_NAME, HOSTED_APP_CHANNEL } from "../branding";
import { isElectron } from "../env";
import { checkWebBuild, dismissWebBuild } from "../lib/webBuild";
import { Button } from "./ui/button";

export function WebBuildNotice({
  primaryUrl,
  serverVersion,
}: {
  primaryUrl: string;
  serverVersion: string | undefined;
}) {
  const gt = useGT();
  const [entry, setEntry] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Check the served index for this connection and cancel the request on disconnect.
  useEffect(() => {
    const controller = new AbortController();
    void checkWebBuild({
      origin: window.location.origin,
      primaryUrl,
      serverVersion,
      development: import.meta.env.DEV,
      desktop: isElectron,
      hosted: HOSTED_APP_CHANNEL !== null,
      current:
        document
          .querySelector('script[type="module"][src^="/assets/index-"]')
          ?.getAttribute("src") ?? null,
      signal: controller.signal,
    })
      .then((next) => {
        if (!controller.signal.aborted) setEntry(next);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [primaryUrl, serverVersion]);

  if (!entry) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-3 top-16 z-50 mx-auto flex max-w-lg items-center gap-2 rounded-lg border bg-popover p-3 text-sm shadow-md"
    >
      <p>{gt`${{ app: APP_DISPLAY_NAME }} was updated. Save unfinished work before refreshing.`}</p>
      <Button size="sm" onClick={() => window.location.reload()}>{gt`Refresh`}</Button>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Dismiss`}
        onClick={() => {
          dismissWebBuild(entry);
          setEntry(null);
        }}
      >
        <XIcon />
      </Button>
    </div>
  );
}
