import { T, Var } from "gt-react";
import { cn } from "~/lib/utils";

import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { cliInstallCommand } from "@t3tools/shared/cliRelease";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `t3`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  const install = cliInstallCommand("sh");
  const installOnWindows = cliInstallCommand("powershell");
  if (install === null || installOnWindows === null)
    return <CommandBlock command={command} {...(className ? { className } : {})} />;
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
