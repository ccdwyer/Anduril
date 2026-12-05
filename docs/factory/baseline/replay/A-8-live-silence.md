# A-8 · The in-phase silence, reproduced

Engineering plan ticket A-8. Result: **reproduced on Claude twice and on Codex once** on an isolated stock runtime with a real long edit. The traces show silences of 53.2 s and 120.2 s (Claude) and 5,718.8 s (Codex) with no PM-visible event of any kind.

## Setup

| Item     | Value                                                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date     | 2026-12-05                                                                                                                                                                                                                            |
| Code     | Stock upstream T3 Code at `54702074a9988eb42ce3fec55e03feed78bfe23d`, unmodified                                                                                                                                                      |
| Runtime  | `node apps/server/src/bin.ts serve --base-dir <scratch> --host 127.0.0.1 --port 47391`. A fresh base directory with no seed from the operator's own T3 state, so no active project or session was touched. Stopped after the capture. |
| Project  | A throwaway git repository with fabricated content                                                                                                                                                                                    |
| Provider | Claude (`claudeAgent`), model `claude-haiku-5-5`, the cheapest available                                                                                                                                                              |
| Driver   | `bin.ts thread start` and `thread send` with `--wait`                                                                                                                                                                                 |
| GUI      | None                                                                                                                                                                                                                                  |

Each turn asked for one file of fabricated numbered sentences, written with a single Write call: 450 lines in turn 1, 800 lines in turn 2. Both turns completed and wrote the file.

## Why the durable log is the PM's view

The server commits each orchestration event to `orchestration_events` and publishes it to subscribers only after the commit (`EventSink`). A client therefore sees exactly the persisted rows, plus a snapshot on connect. There is no separate live-only channel for turn items. Command output frames are a separate stream, and neither turn ran a command.

## Timeline

Times are seconds after the thread's first event, from the server's wall-clock event timestamps. Source: [`captures/a8-long-edit.json`](../../../../scripts/factory/baseline/replay/captures/a8-long-edit.json).

| Turn                 | Reasoning streams                   | Reasoning completes | Silence     | File change starts | File change completes | Reply |
| -------------------- | ----------------------------------- | ------------------- | ----------- | ------------------ | --------------------- | ----- |
| 1 (450 lines, 64 KB) | 5.7 → 114.0, an update every ~1.3 s | 114.0               | **53.2 s**  | 167.2              | 167.4                 | 168.5 |
| 2 (800 lines)        | 201.3 → 211.0                       | 211.0               | **120.2 s** | 331.2              | 331.4                 | 332.6 |

Stock T3 records nothing during either silence: no item, no progress, no check-in. The file change item appears only when the file is written, and goes from running to completed in about 0.2 s. The written file's modification time matches the file change's start. This is consistent with the provider generating the whole Write input before the adapter reports the edit; the capture does not show when that generation began. The longer edit gave the longer silence, but two turns do not establish how silence scales with edit size.

This matches the roadmap's description of the original failure: useful work hidden inside one phase.

## What a PM sees

The trace replayed through the [A-7 player](A-7-fixture-player.md). Every agent item start and completion counts as a useful action; stock T3 has no runner check-in, so every other persisted event stands in for one.

| Silence         | +15 s   | +30 s            | +120 s           |
| --------------- | ------- | ---------------- | ---------------- |
| Turn 1, 53.2 s  | Working | **Contact lost** | (silence over)   |
| Turn 2, 120.2 s | Working | **Contact lost** | **Contact lost** |

With no independent check-in, a provider that is busy writing a file looks exactly like a dead worker after 30 seconds. Stock T3 has no contact rule, so it never says "Contact lost"; but its log during the silence holds only a run without a completion event and a finished reasoning item, which a dead worker would leave too. The stock UI itself was not inspected. B1-3's independent check-in is what separates the two cases.

## Regenerate

```sh
node scripts/factory/baseline/replay/export-live-trace.ts <base-dir>/userdata/statev2.sqlite <thread-id> scripts/factory/baseline/replay/captures/<name>.json "<note>"
node scripts/factory/baseline/replay/report.ts
```

The exporter keeps only structural fields: event type, relative time, item type, an opaque item ordinal, status and text length. Titles, message, reasoning and file content, ids, paths and provider metadata stay in the database. The committed capture was checked for user names, paths, thread and message ids and MCP server names, and contains none.

## Codex

A follow-up run on December 5, 2026 repeated turn 1 on Codex. Source: [`captures/a8-codex-long-edit.json`](../../../../scripts/factory/baseline/replay/captures/a8-codex-long-edit.json).

| Item     | Value                                                                                                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code     | Integration `fcc9555558`. Its product code is unchanged since `54702074a9`.                                                                                                                                                                  |
| Runtime  | As above, on its own base directory, port 47392, under `env -i` with only `HOME`, `USER`, `LANG` and `PATH`. Stopped after the capture.                                                                                                      |
| Provider | Codex CLI 0.173.0 app-server, model `gpt-6-luna`, with the A-2 isolation flags: hooks, plugins, apps, memories and notify off, and every configured MCP server disabled (`codex mcp list`: 9 listed, 0 enabled). Codex used its own sign-in. |
| Turn     | Turn 1's request: one 450-line file of fabricated sentences in a throwaway git repository. The file was written with 450 lines.                                                                                                              |

| Turn                 | Last event before the silence              | Silence                     | Writer starts | Writer completes | Turn completes |
| -------------------- | ------------------------------------------ | --------------------------- | ------------- | ---------------- | -------------- |
| 1 (450 lines, 43 KB) | A short assistant message completes at 6.4 | **5,718.8 s** (95 min 19 s) | 5,725.2       | 5,725.2          | 5,726.6        |

Codex wrote the file with one shell command that ran for 51 ms, although the prompt asked it not to run commands. Nothing was persisted between the short message and that command. The player shows "Working" at +15 s and **"Contact lost"** at +30 s and +120 s, as for Claude. The trace cannot tell model generation time from provider-side delay or retries; that is the silence this ticket is about. One turn took 95 minutes, so the 800-line turn was not run on Codex.

## Observations outside A-8

- The isolated runtime still read the operator's Claude Code configuration from the home directory: its turns reported which of the operator's MCP servers needed a sign-in. State isolation through `--base-dir` does not isolate provider configuration. This belongs to the A-5 permission audit.
- Claude and Codex were measured. The other adapters were not run.
- The Codex silence ended with a generic command item. A-9 computes its live silence class from file-change items only, because a structural export cannot tell an editing command from any other command; both captures also hold an app-level command item at their start.
