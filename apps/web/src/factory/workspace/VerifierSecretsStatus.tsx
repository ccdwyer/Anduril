import type { FactoryVerifierSecretStatus, VerifierPlatform } from "@t3tools/contracts";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { useGT } from "gt-react";

/**
 * Each secret a verifier declares, read-only: whether it is bound and whether the server has its
 * variable. Values never reach the browser; they are set in the server's environment.
 */
export function VerifierSecretsStatus({
  platform,
  secrets,
}: {
  platform: VerifierPlatform;
  secrets: ReadonlyArray<FactoryVerifierSecretStatus>;
}) {
  const gt = useGT();
  if (secrets.length === 0) return null;
  return (
    <ul className="flex basis-full flex-col gap-1" aria-label={gt`Verifier secrets`}>
      {secrets.map(({ name, variable, boundVariable, present }) => {
        const command = `${APP_CLI_NAME} factory verifier secrets set --platform ${platform} --name ${name}`;
        return (
          <li key={name} className="flex flex-wrap gap-x-2">
            <code>{name}</code>
            <span className="text-muted-foreground">
              {boundVariable === null
                ? gt`Not bound. Run ${{ command }} in a terminal, then set ${{ variable }} in the server's environment.`
                : present
                  ? gt`Bound. The server has ${{ variable: boundVariable }}.`
                  : gt`Bound, but the server does not have ${{ variable: boundVariable }}. Set it in the server's environment and restart the server.`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
