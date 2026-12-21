import {
  CLI_RELEASES_PAGE_URL,
  cliInstallCommand,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import { T, Var } from "gt-react";
import { useEffect, useState } from "react";
import { cn } from "~/lib/utils";

import { APP_CLI_NAME, appUserDocUrl } from "@t3tools/contracts/appIdentity";

import { CommandBlock } from "./CommandBlock";

/** Whether the installers have a stable release to install; undefined until GitHub answers. */
function useHasRelease() {
  const [released, setReleased] = useState<boolean>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Asks GitHub once per visit, so the installers show up with the first release instead of with a new build.
  useEffect(() => {
    const url = cliReleaseIndexPageUrl(1);
    if (url === null) return;
    let left = false;
    void fetch(url, { signal: AbortSignal.timeout(5_000), referrerPolicy: "no-referrer" })
      .then((response) => (response.ok ? response.json() : []))
      .then((releases) => newestCliReleaseVersion(releases, "stable") !== undefined)
      .catch(() => false)
      .then((found) => {
        if (!left) setReleased(found);
      });
    return () => {
      left = true;
    };
  }, []);
  return released;
}

/**
 * Setup steps for another computer: install `t3`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallT3Commands({
  command,
  className,
  desktopDownloadUrl,
}: {
  readonly command: string;
  readonly className?: string;
  readonly desktopDownloadUrl?: string | null;
}) {
  const released = useHasRelease();
  return (
    <>
      <InstallSteps command={command} className={className} released={released} />
      {/* The releases page is empty before the first release. A page set by whoever built this copy is not. */}
      {desktopDownloadUrl && (released || desktopDownloadUrl !== CLI_RELEASES_PAGE_URL) ? (
        <a
          className="mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          href={desktopDownloadUrl}
          target="_blank"
          rel="noreferrer noopener"
        >
          <T>Or download the desktop app</T>
        </a>
      ) : null}
    </>
  );
}

function InstallSteps({
  command,
  className,
  released,
}: {
  readonly command: string;
  readonly className: string | undefined;
  readonly released: boolean | undefined;
}) {
  const sourceGuide = appUserDocUrl("install.md");
  const install = cliInstallCommand("sh");
  const installOnWindows = cliInstallCommand("powershell");
  if (
    install === null ||
    installOnWindows === null ||
    sourceGuide === null ||
    released === undefined
  )
    return <CommandBlock command={command} {...(className ? { className } : {})} />;
  if (!released)
    return (
      <div className={cn("space-y-2", className)}>
        <p className="text-xs text-muted-foreground">
          <T>
            First{" "}
            <a
              className="underline underline-offset-2 hover:text-foreground"
              href={`${sourceGuide}#build-from-source`}
              target="_blank"
              rel="noreferrer noopener"
            >
              build Anduril from source
            </a>
            . Then run:
          </T>
        </p>
        <CommandBlock command={command} />
      </div>
    );
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux</p>
      <CommandBlock command={install} />
      <p className="text-xs text-muted-foreground">Windows (PowerShell)</p>
      <CommandBlock command={installOnWindows} />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have{" "}
          <code className="font-mono">
            <Var>{APP_CLI_NAME}</Var>
          </code>
          . If{" "}
          <code className="font-mono">
            <Var>{APP_CLI_NAME}</Var>
          </code>{" "}
          is not found after installing, add the folder the installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
