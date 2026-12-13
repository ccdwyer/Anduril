# Project credentials and optional Vault storage

The organization RPC lets a project owner or operator rotate a **shared project credential**. A `vault:alias` reference imports a private copy from the authenticated operator's project namespace. Once imported, the project credential follows the existing project policy. Revoking it leaves the original import untouched. This integration does not sign members into a provider or replace their individual provider assignments.

## Deployment

Supply `T3CODE_FACTORY_VAULT_KV_V2` as a server-only secret containing JSON, for example `{"endpoint":"https://vault.example.invalid","mount":"kv","token":"<service-token>","namespace":"org/team"}`. Omit `namespace` when unused. Use a single mount segment and an HTTPS origin. Only loopback fixtures may use HTTP. Redirects are rejected. Keep this setting out of build agents, shell environments, logs and browser configuration. Arrange service token renewal externally and restart the server when replacing it.

Keep the private server state directory and its key stable across restarts, or supply a durable `T3_FACTORY_CREDENTIAL_FINGERPRINT_KEY`. Changing the key invalidates existing external fingerprints. Preserve the old encrypted file and master key until every legacy version has been retired. Existing rows keep their storage binding. New rotations use Vault when configured. Invalid configuration fails startup. Removing configuration prevents reading or locally rotating previously external credentials. A programmatically injected backend or resolver overrides its respective default.

## Vault policy and lifecycle

For each installation use a dedicated KV v2 mount or namespace. In the paths below, P, A and N are lowercase SHA-256 hex digests of the exact UTF-8 project ID, authenticated actor ID and trimmed secret name respectively. The application authenticates with one service token and enforces the actor scope. Limit the token to required prefixes within that installation.

- Grant read on `<mount>/data/factory/import/P/A/<alias>`. Provision a KV object with a single nonempty string field `value` up to 64 KiB. Aliases use 1–128 ASCII letters, digits, underscores or hyphens. Enter `vault:<alias>` at rotation. The client cannot choose another actor through this alias.
- Grant create and read on `<mount>/data/factory/managed/P/A/N/<uuid>`. Each rotation creates a unique path with CAS zero. Reads require version one, a matching HMAC and active SQLite metadata. The service does not cache external values.
- Grant delete on `<mount>/metadata/factory/managed/P/A/N/<uuid>` for permanent disposal of that managed copy. Explicit revocation blocks use before deletion. If cleanup fails, restore connectivity and retry revocation by credential ID. Rotation and grace expiry perform best-effort cleanup. Reconcile orphaned managed paths against SQLite metadata after crashes or outages using separate administrative access. Keep active and unexpired grace versions. Allow in-flight writes to finish before removing unreferenced objects.

The loopback tests exercise the HTTP contract and real SQLite/RPC authorization. Validate TLS, token renewal and the deployment's ACLs separately against a staging Vault before rollout. See the [Vault KV v2 API](https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2).
