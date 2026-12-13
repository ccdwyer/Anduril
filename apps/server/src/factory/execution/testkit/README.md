# Fake Codex turns

`FakeCodexTurn.fixture.mjs` is a test-only Codex app-server. It lets a scratch server produce real completed, failed or interrupted runs without a provider or any spend. It never ships.

1. Outside the repo, write an executable wrapper, for example `<scratch>/codex`:

   ```sh
   #!/bin/sh
   FAKE_CODEX_TURN=<scratch>/turn.json exec node <repo>/apps/server/src/factory/execution/testkit/FakeCodexTurn.fixture.mjs "$@"
   ```

2. Point the scratch server's Codex provider at it. Use the existing `binaryPath` setting in `<base-dir>/userdata/settings.json`:

   ```json
   {
     "providerInstances": {
       "codex": {
         "driver": "codex",
         "enabled": true,
         "config": { "binaryPath": "<scratch>/codex" }
       }
     }
   }
   ```

3. Write `<scratch>/turn.json`. It is read at every `turn/start`, so you can change it while the server runs:

   ```json
   {
     "outcome": "fail",
     "error": "Rate limit reached.",
     "usage": { "inputTokens": 7, "outputTokens": 0 }
   }
   ```

   - `outcome` is `complete`, `fail` or `interrupt`.
   - `text` is the final answer of a completed turn.
   - `holdMs` delays the end so you can press Stop.
   - `FAKE_CODEX_MODEL` sets the one model it lists (default `gpt-5.4`).
   - Without the file, every turn completes with `{}` and 20 input and 12 output tokens.

The model must have a Factory tariff, or dispatch refuses it with `pricing_unknown` before any turn is sent.
