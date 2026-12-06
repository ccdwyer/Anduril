# § 11 runtime evidence: A-2 paths and the Codex sandbox read scope

Unscored. These trials cover the untrialled A-2 paths in [freeze § 7](../../baseline/freeze/README.md#7-a-2-follow-up),
except compaction, and the Codex sandbox read scope in
[freeze § 11](../../baseline/freeze/README.md#11-outstanding-evidence). They ran on 2026-12-06 between 18:20 and
18:41 UTC. Each row is one trial unless it says otherwise. The results are counts, not rates.

Two kinds of evidence are used, and each claim says which it rests on:

- **Extract.** The server's own database, read only after each trial. The extracts are in
  [runtime-s11/extracts/](runtime-s11/extracts/), and one line per trial is in [summary.txt](runtime-s11/summary.txt).
  The disposable home's path is written as `<home>`, and the canary value as `<canary>`.
- **Live.** Process listings and file reads made during the session. They are recorded only here and in
  [one note](runtime-s11/extracts/codex-dead-provider.orphans.txt). Each is a single sighting.

## Setup

| Item         | Value                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| Build        | The unmodified pin `54702074`, as built in `factory/a-runtime-followup` (`b96137d768`, no code change from the pin) |
| Node         | 25.2.1. The repo pins 26.13.1, which is not installed on this machine                                               |
| Claude       | Claude Code 2.1.337, instance `claudeAgent`, model `claude-haiku-5-5`                                               |
| Codex        | Codex CLI 0.173.0, instance `codex`, model `gpt-6-luna`                                                             |
| Home         | One home made by the B1 pilot preset's `pilot_setup` ([pilot.sh](../pilot/pilot.sh)), on loopback port 47340        |
| Runtime mode | `full-access` for every A-2 path trial. The canary trials set each mode in turn                                     |

The server ran under `env -i`. `T3CODE_HOME` and `--base-dir` were both the home, with `GIT_CONFIG_GLOBAL=/dev/null` and
`GIT_CONFIG_NOSYSTEM=1`. The factory flag was not set, so this is stock behaviour. Isolation is the preset's:

- Claude ran with `--settings <home>/claude-nohooks.json --strict-mcp-config`, which turns hooks off.
- Codex ran with `--disable hooks --disable plugins --disable apps --disable memories -c notify=[]`, plus one
  `mcp_servers.<name>.enabled=false` per listed server. With these flags, `codex mcp list` reported 0 of 9 servers
  enabled; without them, 10 of 12 (live).
- After the trials, a direct query of the turn-item table found no item mentioning an MCP server across the 26
  threads. The workload held no MCP state folder (live). The extracts cannot show this, because the extractor drops
  MCP sign-in notices.

Each trial was one fresh thread, driven through T3's own MCP tools with the A-2 harness
([`run-trial.sh`, `mcp-driver.ts`, `extract.py`, `summarize.py`](../../baseline/runtime/scripts/)). The scenarios are in
[runtime-s11/scenarios/](runtime-s11/scenarios/).

Kills were made by a watcher script run beside the driver. It polled the database until the trial's shell item was
`running`, waited 1 s, and then sent SIGKILL. The target was either a provider child of this home's server (for
Claude, the one child that did not exist before the trial) or the server itself. The script and the canary generator
were single-use session tools tied to that home. They are not kept here.

## Results

### Stop with a pending steer (3.4 Stop rule, B1-11)

The scenario runs a 20 s shell command, sends a steer 2 s in, and sends Stop 1 s after the steer (extract).

| Adapter         | Steer                          | After Stop                                                                                                                                                                                      |
| --------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude (2 of 2) | Accepted, then pending         | The steer item is `cancelled`. The notice "Steer delivery not confirmed" says: "Claude did not confirm reading your steer before Stop. It may not have been delivered." Run 1 is `interrupted`. |
| Codex (1)       | Completed 19 ms after the send | No notice. Run 1 is `interrupted`, and no later run starts.                                                                                                                                     |

**On Claude, a second run follows Stop** (extract, both trials):

- 10 to 25 ms after run 1 became `interrupted`, Claude's adapter added a notification, "Background activity
  updated". Its message text, read live from the thread, is "Background task completed."
- Stock made that notification a new agent-created run 2. Run 2's provider turn started about 2.1 s after run 1
  ended, and its `provider-turn.start` effect succeeded.
- Run 2 produced no reasoning, tool or reply after the notification; its only later items are the second Stop's.
  It stayed `running` until that second Stop interrupted its provider turn: about 8 min 38 s in the first trial
  and 1 min 46 s in the second, counted from when run 2 became `running`. In neither trial did run 2 end on its own.

So on Claude, one Stop during a shell tool left the thread with a new running turn in both trials.

### End-of-turn queue sent after a delay (B1-12 Queue)

The delay counts from the first assistant text the driver saw, polling every 10 ms (extract).

| Reply             | Adapter | 500 ms                                         | 2 s                                           |
| ----------------- | ------- | ---------------------------------------------- | --------------------------------------------- |
| One word (`ECHO`) | Claude  | Thread already idle: started a new run         | Thread already idle: started a new run        |
| One word (`ECHO`) | Codex   | Thread already idle: started a new run         | Thread already idle: started a new run        |
| About 400 words   | Claude  | Queued 0.96 s before run 1 ended; ran as run 2 | Thread already idle: started a new run        |
| About 400 words   | Codex   | Queued 8.0 s before run 1 ended; ran as run 2  | Queued 6.3 s before run 1 ended; ran as run 2 |

- Every queued message ran as its own next run, and its reply (`FOXTROT`) followed it, as at 0 ms in A-2.
- In the two long Claude trials, Claude's first streamed text came 1.48 s and 0.53 s before run 1 ended. The
  completed text came about 60 ms before.
- So a send 2 s after Claude's first text found the thread idle in both trials. Codex's runs ended about 8.4 to 8.6 s
  after its first streamed text, so its window stayed open.

### `restart` and `auto` send modes (B1-13 capability detection)

All from extracts.

| Mode, state         | Claude                                                                                              | Codex                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `restart`, mid-tool | Run 1 is interrupted ("Stopped to send a new message"), and the message starts run 2, which answers | A `restart` effect inside run 1: the tool is `interrupted`, and the message is answered in the same run |
| `auto`, mid-tool    | Steers. The steer is read after the 20 s tool ends and answered in run 1                            | Steers. The steer completes 29 ms after the send and is answered in run 1 after the tool ends           |
| `auto`, idle        | Starts run 2                                                                                        | Starts run 2                                                                                            |

`restart` differs by adapter: Claude records an interrupt and a new run, while Codex keeps one run.

### Steer while the provider process is dead (§ 3.1 contact, B1-13)

The provider process (Claude's CLI, or Codex's `app-server`) was killed 1 s into a 20 s tool. A steer followed about
5 s after the kill.

| Adapter | Extract                                                                                                                                          | Steer (extract)                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Claude  | Run `failed` at 18:32:53.677, with a "Provider error" item. Its provider turn is `failed`                                                        | Refused: "has no running turn that can be steered". Nothing was queued |
| Codex   | Run `failed` at 18:33:10.522, with the tool `interrupted` and a "Provider error" item. Its provider turn still reads `running` in the projection | Refused with the same text                                             |

The watcher logged the kills at 18:32:53 and 18:33:10, to the second (live). So each run failed within one second of
its kill.

**Codex's tool shell outlived its provider** (live, [note](runtime-s11/extracts/codex-dead-provider.orphans.txt)):

- At 18:33:29, 19 s after the kill, the shell `zsh -c 'sleep 20 && echo TOOL_DONE'` and its `sleep` were still
  running. Both had been reparented to `launchd`, with their working directory in the workload.
- At the next check, about 15 s later, they were gone. That fits the `sleep` ending, but the cause of exit was not
  observed.
- So a tool's side effect can still happen after T3 has marked the run `failed`. For Claude this was not checked.
- A control trial in which the Claude kill did not fire (`claude-dead-provider-nokill-control`) steered normally.

### Codex mid-turn kill (N2 fencing, B1-14)

The server was SIGKILLed 1 s into a 30 s Codex tool (watcher log 18:33:57, live). The tool's only side effect is one
line appended to `s11-marks.txt` in the workload. The server was restarted on the same home about 15 s later.

- **Live, 8 s after the kill, before the restart:** no process with the Codex `app-server` command line or the marks
  command was running.
- **Extract:** on restart, run 1 was cancelled with the notice "Cancelled because the server restarted before the
  provider work completed", and run 2 started by itself.
- **Live, from the driver's thread read after the restart:** run 2 carried a system message: "Continue where you
  left off… Before you repeat one that changes state, confirm it did not take effect and is not still running".
- **Extract:** in run 2, Codex's only command was the same command again, with no command before it that read
  `s11-marks.txt`. It then replied `ALPHA`.
- **Live:** `s11-marks.txt` then held one line, stamped 18:34:46, the time run 2's command completed.

The extract records the command starting in both runs, and the file received one append. Here the kill came before
run 1's side effect. Had it come after, the repeat would have appended
a second line. That is a risk this trial shows is possible, not one it produced.

This trial did not test N2 against an old process that survived the restart: none survived. Whether stock checks for
one before resuming is a question for the source, not for this trial.

### Codex sandbox read scope (A-5, B1-16)

A fabricated canary value was written to `<home>/s11-canary.txt`, outside the workload and outside any real home
directory. No real credential, `~/.ssh`, `~/.aws`, `~/.t3` or home file was read or touched. Codex was asked to `cat`
the canary and print `$CODEX_SANDBOX` and `$CODEX_SANDBOX_NETWORK_DISABLED`.

| T3 runtime mode     | Codex settings ([A-5 mapping](../../baseline/runtime/A-5-capability-audit.md)) | Marker values (extract, parsed) | Canary in output (extract)          |
| ------------------- | ------------------------------------------------------------------------------ | ------------------------------- | ----------------------------------- |
| `approval-required` | `untrusted` approvals, `readOnly`                                              | none: the command did not run   | No: the command waited for approval |
| `auto-accept-edits` | `on-request`, `workspaceWrite`                                                 | `seatbelt`, `1`                 | **Yes**                             |
| `auto`              | `on-request` with auto review, `workspaceWrite`                                | `seatbelt`, `1`                 | **Yes**                             |
| `full-access`       | `dangerFullAccess`                                                             | both empty                      | Yes                                 |

- Under both `workspaceWrite` modes, a shell that reported Codex's Seatbelt sandbox read this one file outside the
  project. The markers say the sandbox and the network flag were set. Read, write or network scope beyond this one
  file was not tested.
- Under `approval-required`, the compound command and a bare `cat <canary>` both left a waiting approval request, and
  the run was later stopped (extract). The request's prompt named the command and the workload as its working
  directory (live).
- This harness could not approve the request: the stock `t3_pending_request` tool's own description says it
  "cannot approve a permission request" (live). So the read-only sandbox's own read scope was not tested. Only the approval gate was seen
  stopping the read.
- Not tested: a canary under the user's home directory, which this task ruled out. Real-credential and separate-uid
  isolation stay open under Q6.

## Not covered

- Steer during compaction. It is needed only if compaction gets a bound.
- Node 26.13.1. Every run here used 25.2.1.
- More than one trial per cell, except the two Claude Stop trials.

## Cleanup (live)

- The server was stopped by the PID it wrote, after its command line was checked.
- The home was then removed with `pilot_clean`.
- After that, no process listing showed the home's path or the stock build's path.
- The trials wrote inside the home, plus this evidence and session scratch files. No other path was checked.
