# A-1 · Stock build at the pin

## Commit

|                 |                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upstream        | `https://github.com/pingdotgg/t3code.git`                                                                                                                           |
| Pin             | `54702074a9988eb42ce3fec55e03feed78bfe23d`, "fix(shared): byte sizes just under the next unit no longer read "1024 KB" (#49524)", committed 2026-12-05 17:37:03 UTC |
| Package version | `t3` 0.1.13                                                                                                                                                         |
| Fork            | `software-factory`, an ordinary clone beside this worktree. `origin/HEAD` → `origin/main` kept as cloned. `factory/integration` is checked out at the pin.          |
| This work       | sibling worktree `factory-runtime`, branch `factory/a-runtime`, cut from the pin                                                                                    |

The source was built and run **unmodified**. The only files this branch adds live under
`docs/factory/baseline/runtime/`.

## Steps

The commands below are condensed equivalents of the steps run; the timings are measured.

```sh
git clone https://github.com/pingdotgg/t3code.git software-factory   # > 10 min, 34,841 files
cd software-factory
git checkout -b factory/integration 54702074a9988eb42ce3fec55e03feed78bfe23d
git worktree add -b factory/a-runtime ../factory-runtime 54702074a9988eb42ce3fec55e03feed78bfe23d
cd ../factory-runtime
vp i --frozen-lockfile -- --yes          # 787.86 s wall (16 s user), almost all network
cd apps/server && vp run build:bundle    # 3.10 s; "Build complete in 2240ms", 130 files, 80.48 MB
```

The build writes `apps/server/dist/bin.mjs`. Every run below uses that file directly
through [`scripts/harness.sh`](scripts/harness.sh).

### Toolchain and one deviation

| Tool        | Version                                            |
| ----------- | -------------------------------------------------- |
| Node        | **25.2.1**; the repo pins **26.13.1** in `engines` |
| vp          | 0.3.3, in system-first mode                        |
| pnpm        | 12.14.0 (through vp)                               |
| Claude Code | 2.1.337                                            |
| Codex CLI   | 0.173.0                                            |

Node 26.13.1 was not installed, and installing a runtime on this machine was out of scope.
vp used the system Node. Install, build and every run below worked on 25.2.1, but the
weekly procedure ([A-4](A-4-implementation-map.md#weekly-upstream-update-procedure)) requires
the pinned version. Results that depend on Node itself have not been checked on 26.13.1.

## Isolation

Every experiment used a disposable T3 home under the session scratch directory. No
experiment used `~/.t3`.

- **Server.** `serve` in `harness.sh` starts `bin.mjs serve --base-dir <home> --host 127.0.0.1
  --port <p> --no-browser` under `env -i`. Only `HOME`, `USER`, `LANG`, `PATH` and
  `DO_NOT_TRACK=1` pass through, so no `T3CODE_HOME`, thread id or parent-agent variable
  leaks in. The process id is written at spawn, and servers are stopped only by that id.
- **Driving.** [`scripts/mcp-driver.ts`](scripts/mcp-driver.ts) opens an MCP client session
  the same way the `t3 thread` CLI does (`withThreadTools`). A plain `t3 auth session issue`
  token is refused by `/mcp` with 401: MCP takes only MCP client sessions.
- **Claude hooks.** The instance runs with
  `providerInstances.claudeAgent.config.launchArgs = "--settings <file>"`, where the file holds
  `{"disableAllHooks": true}`. A project hook canary (a `SessionStart` and `UserPromptSubmit`
  `touch`) did **not** fire under T3. The positive control, `claude -p --setting-sources
  project`, did fire it. The canary file was last touched by that control at 18:23:32 UTC
  and never again across the A-2 trials ([evidence/a5/hook-canary.txt](evidence/a5/hook-canary.txt)). Pointing the instance's `homePath` at an empty
  Claude config dir is not an option: Claude then reports "Not logged in".
- **Codex** used the real `CODEX_HOME`. Its sign-in lives there.

### Side effects on the user's real configuration (disclosed)

- The first A-1 Claude run started before hooks were turned off. It used the real `~/.claude`,
  so the user's hooks probably fired once for that turn. Every later Claude run had hooks off.
- User-level MCP servers loaded in every Claude run of A-1 and of the first A-2 session
  (the later A-2 idle and end-of-turn queue trials excluded them); `disableAllHooks` does not cover
  them. One of them wrote its own state folder into each disposable project, and three others
  posted a "needs a sign-in" notice into every turn. The evidence extracts leave those
  notices out.
- Codex's configured notify hook may have run at the end of each Codex turn; this was not
  checked. The later A-2 idle and end-of-turn queue trials ran with notify, hooks and MCP servers off. No trust entry for the scratch paths was added to `~/.codex/config.toml`
  (checked read-only after the runs).
- The Claude CLI warned that its sign-in will expire soon. Later reruns may need a new sign-in.

## Runs

The evidence files are in [evidence/a1/](evidence/a1/). In
[`server-recovery.txt`](evidence/a1/server-recovery.txt), log times are local (UTC − 5).

### A thread with a tool call

The thread was disposable home `a1-home` on port 47311, with project `a1-project` (a git repo)
registered by `t3 project add`. Its id was `mcp:a093122e-c24d-4c26-9e2d-ef74f40a9890`, on
Claude `claude-haiku-5-5` ([scenario](scripts/scenarios/a1-tool-call.jsonl)).

- The run started 18:20:54.885 UTC and completed at 18:21:01.805.
- One `command_execution` item, input `printenv FACTORY_DUMMY_CANARY`, ran from
  18:20:59.214 to 18:20:59.929 and output `a5-dummy-value-not-a-credential`. The server's environment held only that dummy value.
  The assistant's reply repeated it ([tool-call.extract.json](evidence/a1/tool-call.extract.json)).
  This is also the A-5 environment probe.

### Restart and reconnect

Reconnect here means a new MCP client session against the restarted server, reading the
thread back. Recovery stats come from [server-recovery.txt](evidence/a1/server-recovery.txt).

| Restart                                                                 | Turn state at the stop | Recovery stats on the next start                       | After                                                                                                                                                       |
| ----------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SIGTERM (stops in under 1 s; "shutdown reconciliation completed")       | idle                   | all zero                                               | a fresh client read the thread back as `completed`, 1 completed run, both messages ([readback-after-sigterm.json](evidence/a1/readback-after-sigterm.json)) |
| SIGKILL                                                                 | idle                   | all zero                                               | readback not retained; the [extract](evidence/a1/tool-call.extract.json) taken later from the same database still shows 1 completed run                     |
| **SIGKILL during a 20 s tool call** (A-2 home, thread `mcp:babae37f-…`) | running                | `terminalizedRuns: 1, stoppedSessions: 2`, others zero | see below                                                                                                                                                   |

After the mid-turn kill ([midturn-kill.extract.json](evidence/a1/midturn-kill.extract.json)):

1. **Run 1 becomes `cancelled`.** The `sleep 20` item, started at 18:39:21.567 (0.25 s
   before the kill), becomes `cancelled` at 18:39:33.614. It is followed by a system
   notice: "Server restarted. Cancelled because the server restarted before the provider
   work completed."
2. **The server starts run 2 itself**, 0.1 s after recovery, with no client action. Its
   input is a system notification, "T3 Code restarted and resumed this turn", whose detail
   tells the agent: "Your last turn was cut short, so a command or other action it started may
   have finished or may still be running. Before you repeat one that changes state, confirm
   it did not take effect and is not still running; if you cannot tell, say so instead of
   repeating it." The code is
   [RestartContinuation.ts](https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/RestartContinuation.ts#L254)
   and [ProviderRuntimeRecoveryService.ts](https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L1023).
   Claude judged the `sleep` safe and ran it again, in full, from 18:39:38.598 to 18:39:59.235
   (output `TOOL_DONE`), then replied ALPHA. **The tool started twice.**
3. **A user follow-up after the restart** (`t3_thread_send`, mode `auto`, from a new MCP
   client) returned `started` and completed as run 3 with the reply AFTER.
4. **No orphaned provider process** was found after the kill (checked read-only by command line).

## Not covered (bounded)

- **WebSocket resume from a cursor.** The browser client was not opened. Reconnect here
  means new MCP client sessions reading state after a restart. The cursor rules are read
  from source in [A-3](A-3-workflow-recovery.md#cursor-older-than-the-replay-window).
- **The desktop and web clients** were not built or opened. A-1 covers the server only.
- **Node 26.13.1** (see the deviation above).
- **Codex mid-turn kill.** The mid-turn kill was run on Claude only.
