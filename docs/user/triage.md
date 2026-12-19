# Triage an issue

Let your own coding agent investigate a T3 Code problem—reading local logs/state, inspecting the source for your installed version, checking known issues, and helping draft a GitHub issue. The agent always asks before applying fixes or posting anything.

## In the app

Open the command palette (`Cmd/Ctrl+K`) and run **Triage an issue**. A no-project thread opens on the active machine with the triage playbook attached—pick any provider, describe the problem, and send.

## In a terminal

If the app won’t start, open a terminal in the [Anduril folder you built](./install.md#build-from-source) and run one of these commands. Starting an agent may use paid credits.

```sh
node apps/server/dist/bin.mjs triage
# Or choose a specific CLI agent and model:
node apps/server/dist/bin.mjs triage --agent codex --model <model-id>
node apps/server/dist/bin.mjs triage --agent antigravity
```

Supports Claude Code, Codex, and standalone Antigravity (`agy` on `PATH` with its own sign-in; T3's managed ACP runtime does not include the standalone terminal CLI).
