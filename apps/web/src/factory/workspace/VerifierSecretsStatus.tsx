import type {
  FactoryVerifierSecretStatus,
  VerifierPlatform,
} from "@t3tools/contracts/factoryPlugins";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { useGT } from "gt-react";

/**
 * Each secret a verifier declares, read-only: whether it is bound and whether the server has its
 * variable. Values never reach the browser; they are set in the server's environment.
 */
export function VerifierSecretsStatus({
  platform,
  config,
  secrets,
}: {
  platform: VerifierPlatform;
  config?: Readonly<Record<string, unknown>>;
  secrets: ReadonlyArray<FactoryVerifierSecretStatus>;
}) {
  const gt = useGT();
  if (secrets.length === 0) return null;
  const used = new Set<unknown>();
  if (config?.privateRegistry) used.add("REGISTRY_TOKEN");
  for (const section of [config?.login, config?.accountProvider]) {
    if (!section || typeof section !== "object") continue;
    for (const [key, value] of Object.entries(section)) {
      if (key.endsWith("SecretName")) used.add(value);
      if (key === "envSecretNames" && Array.isArray(value))
        for (const name of value) used.add(name);
    }
  }
  const needed = (secret: FactoryVerifierSecretStatus) =>
    !config || used.has(secret.name) || secret.boundVariable !== null;
  const list = (items: readonly FactoryVerifierSecretStatus[]) =>
    items.length > 0 && (
      <ul className="flex basis-full flex-col gap-1" aria-label={gt`Verifier secrets`}>
        {items.map(({ name, variable, boundVariable, present }) => {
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

  const optional = secrets.filter((secret) => !needed(secret));
  return (
    <>
      {list(secrets.filter(needed))}
      {optional.length > 0 && (
        <details className="min-w-0 basis-full wrap-anywhere">
          <summary className="cursor-pointer text-muted-foreground">{gt`Optional credentials`}</summary>
          {list(optional)}
        </details>
      )}
    </>
  );
}
