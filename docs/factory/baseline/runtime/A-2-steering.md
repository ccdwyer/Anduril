# A-2 · Native steer and queue, Claude Code and Codex

Pin: `54702074a9988eb42ce3fec55e03feed78bfe23d`. Unmodified build (see [A-1](A-1-stock-build.md)).
The steer trials and the mid-tool queue trials ran on 2026-12-05 between 18:24 and 18:31 UTC
against one disposable server (`a2-home`, port 47312, loopback only). User hooks were turned
off for Claude, see [A-1 § Isolation](A-1-stock-build.md#isolation).

The queue trials at idle and at end of turn ran later, between 19:26 and 19:29 UTC, on a
second disposable server (`q-home`, port 47320) built from the same source. That server ran
both adapters with user hooks and personal MCP servers excluded; see
[Isolation of the queue trials](#isolation-of-the-queue-trials).

| Adapter             | Instance      | Model              | Steer and mid-tool trials | Idle and end-of-turn queue trials |
| ------------------- | ------------- | ------------------ | ------------------------- | --------------------------------- |
| Claude Code 2.1.337 | `claudeAgent` | `claude-haiku-5-5` | 15                        | 6                                 |
| Codex CLI 0.173.0   | `codex`       | `gpt-6-luna`       | 9                         | 6                                 |

Each trial is one fresh thread driven through T3's own MCP tools, the way an agent drives
another thread: `t3_thread_launch`, then `t3_thread_send` with `mode: "steer"` or
`mode: "queue"`. Results come from the server's own database, opened read-only.
The per-trial one-liners are in [evidence/a2/summary.txt](evidence/a2/summary.txt), and for the
idle and end-of-turn queue trials in [evidence/a2/queue-summary.txt](evidence/a2/queue-summary.txt). The
full extracts are in [evidence/a2/](evidence/a2/): runs, turn items with tool start and end
times, outbox effects, and the item and run event timeline with each event's command id.
In the summary, `req` and `resp` are the times the send was issued and returned.

## How to rerun

```sh
R=docs/factory/baseline/runtime/scripts
# A disposable server built from this checkout must be running against $HOME_DIR (see A-1).
# run-trial.sh creates the output directory and exits non-zero if a wait in the scenario timed out.
bash $R/run-trial.sh $HOME_DIR $R/scenarios/a2-midtool-steer.jsonl claudeAgent claude-haiku-5-5 out/claude-midtool
python3 -I $R/summarize.py out/claude-midtool
```

`run-trial.sh` fills in the project and model, runs [`mcp-driver.ts`](scripts/mcp-driver.ts) and
then [`extract.py`](scripts/extract.py). The scenarios are in [scripts/scenarios/](scripts/scenarios/).
The end-of-turn scenario takes the delay after the first assistant text as its last argument.
The 10 ms poll variant used for the last three Codex steer trials is the same file with
`"pollMs":50` changed to `"pollMs":10`. The end-of-turn queue scenario
([a2-endturn-queue.jsonl](scripts/scenarios/a2-endturn-queue.jsonl)) polls at 10 ms for both
adapters and was run at 0 ms. The idle queue scenario is
[a2-idle-queue.jsonl](scripts/scenarios/a2-idle-queue.jsonl).

## Results per adapter

"Delivered" means the reply followed the steer: BRAVO instead of ALPHA, or FOXTROT. The
Acknowledgment column names the native signal that moves the steer item from `pending` to
`completed`. A `completed` item on its own is not proof of delivery; see
[What the caller can rely on](#what-the-caller-can-rely-on).

### Claude Code

| Point                               | Trials | `t3_thread_send` returned               | Where it was delivered                                                                                                          | Acknowledgment                                                  |
| ----------------------------------- | ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Idle (turn finished)                | 1      | refused: no running turn                | not sent                                                                                                                        | none; the caller must resend with `auto` or `queue`             |
| Mid-tool steer (`sleep 20` running) | 1      | `steered` 0.49 s after the tool started | same turn, after the tool returned (steer item `pending` for 20.1 s, then `completed` 7 ms after the tool finished)             | Claude echoed the prompt uuid, or reported the prompt `started` |
| Mid-tool queue                      | 2      | `queued`                                | new run after the turn ended (`claude-a2-midtool-queue2`; the first trial queued 0.58 s **before** the tool started, see below) | none beyond the new run starting                                |
| End of turn, 0 ms after first text  | 4      | 3 × `steered`, 1 × refused              | the 3 `steered` sends went to a **new run 2**, not the turn they targeted                                                       | see [the missed-turn case](#missed-turn-case)                   |
| End of turn, 100 to 1500 ms         | 7      | refused                                 | not sent                                                                                                                        | none                                                            |
| Idle queue                          | 2      | 1 × `started`, 1 × `queued`             | new run 2 at once, reply TWO                                                                                                    | none beyond the new run starting                                |
| End-of-turn queue, 0 ms             | 4      | `queued`                                | new run 2, reply FOXTROT; each send was issued 16 to 53 ms before run 1 completed                                               | none beyond the new run starting                                |

The first Claude queue trial does not count as mid-tool. The driver's wait matched T3's own
workspace-preparation item, which is also a `command_execution`. The driver now skips that
item, and the trial was rerun as `claude-a2-midtool-queue2`.

Claude takes a steer as a prompt with `priority: "next"`. It reads it at its next model
step, so a steer sent during a tool call waits for the tool. A steer that names a skill is
refused before it is offered ([ClaudeAdapterV2.ts L15714][claude-declined]).

### Codex

| Point                               | Trials | `t3_thread_send` returned                | Where it was delivered                                                                              | Acknowledgment                                             |
| ----------------------------------- | ------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Idle (turn finished)                | 1      | refused: no running turn                 | not sent                                                                                            | none                                                       |
| Mid-tool steer (`sleep 20` running) | 1      | `steered` 2.1 s after the tool started   | same turn; Codex recorded the message 7 ms after the send, with the tool still running for 17.8 s   | Codex recorded a `userMessage` item carrying our client id |
| Mid-tool queue                      | 1      | `queued`                                 | new run after the turn ended                                                                        | none beyond the new run starting                           |
| End of turn, 50 ms poll             | 3      | refused                                  | not sent                                                                                            | none                                                       |
| End of turn, 10 ms poll             | 3      | 1 × `queued`, 1 × refused, 1 × `steered` | `queued`: new run 2. `steered`: same turn, reply FOXTROT                                            | as above                                                   |
| Idle queue                          | 2      | `started`                                | new run 2 at once, reply TWO                                                                        | none beyond the new run starting                           |
| End-of-turn queue, 0 ms, 10 ms poll | 4      | `queued`                                 | new run 2, reply FOXTROT; two sends were issued 15 ms before run 1 completed, two 2 and 18 ms after | none beyond the new run starting                           |

Codex takes a steer as JSON-RPC `turn/steer` with `expectedTurnId`
([CodexAdapterV2.ts L9180][codex-steer]) and confirms it when the recorded `userMessage`
item comes back ([L2730][codex-recorded], called at L6104 and L6288). In the Codex
end-of-turn trials, the last assistant text and the end of the turn were about 47 ms apart,
which is why the 50 ms poll never landed a steer.

### Queue at idle and at end of turn

In all 12 trials the queued message ran as its own run 2, and run 2 replied with the word the
message asked for (TWO or FOXTROT). Run 1's reply never contained it, and the message's item
was written against run 2 from the start. A queued message never joined the turn it arrived
during, even when it arrived before that turn completed.

The answer `started` or `queued` depended on one ordering, the same in all 12 trials: whether
run 2 was created before or after the event for run 1's checkpoint item was committed. Run 1
completes, then its checkpoint capture is recorded as a separate effect.

- Created **after** the checkpoint event: run 2 starts at once (`starting`) and the send
  answers `started` (3 idle trials).
- Created **before** it: run 2 is created `queued` and the send answers `queued` (all 8
  end-of-turn trials, and Claude idle trial `b`). Run 2 was running 33 to 387 ms after the
  send returned.

Claude idle trial `b` shows that the window lasts past the run's completion. `waitIdle` saw
the thread idle and the send was issued 68 ms after run 1 completed. Run 2 was created
`queued` at sequence 200. Run 1's checkpoint events followed at sequences 207 and 208, and
run 2 started at 211. For a queue send, `started` and `queued` lead to the same place: a new
run. The answer says how the message was dispatched, as a turn start or as a queued turn. It
is not a check of the run's live state: in the three `started` trials run 2 reached `running`
5 to 8 ms after the send returned.

## What `delivery` tells the caller

`t3_thread_send` reads its answer from the projection right after the dispatch
([ThreadManagementService.ts L1023-1031][delivery]):

- `started` means the message was dispatched as a turn start.
- `steered` means the message was attached to the running turn when the projection was read back.
- `queued` means it was dispatched as a queued turn, or its item was not yet in the projection.
  The answer is `queued` even if that turn has been promoted by the time it is read back.

It is a snapshot, not a delivery receipt.

### What the caller can rely on

The user-message item's status is not a delivery receipt either. It has three meanings:

- **On creation** a steer item is written as `completed` against the target run. It moves to
  `pending` only when the adapter offers it. The missed-turn extracts show that first
  `completed` at 08.396, before anything reached Claude.
- **Claude** sets `completed` when Claude echoes the prompt uuid or reports it `started`
  ([`markSteersAccepted` L10524][claude-accepted]). It also sets `completed` for steers still
  pending when a turn completes with the query alive, because a live Claude still runs a
  prompt queued at its result ([L10614-10626][claude-close]). That is an expectation, not a
  confirmation.
- **Codex** sets `completed` when the recorded `userMessage` with the client id comes back.
  It also sets `completed` when the `turn/steer` request fails
  ([L9192-9197][codex-error]); the failure then goes to the steer effect.

What the stock build does give a caller:

1. **Which run the message was attached to.** The item's final `runId`. That says where the
   server put the message, not that the provider followed it. Only the content of the reply
   shows that, and in these trials only because each steer asked for a distinctive word.
   A generic reply proves nothing.
2. **Whether the server re-routed it.** A run created by a `command:steer-follow-up:…` command.
3. **Whether the provider never confirmed it.** The "Steer delivery not confirmed" notice,
   raised only on Stop.

There is no per-steer "provider read this in turn N" record that survives a turn end. A
factory dispatcher that needs that guarantee has to build it on the native signals above.

There are three server-side checks between the caller and the provider. Each can move a steer:

1. The send refuses a steer when no run has a running provider turn
   ([L289][refused], [`latestSteerableRun` L617][steerable]). The message is not stored.
2. At dispatch, a target run that is still `running` but whose provider turn has ended makes
   the message wait for its own turn ([Orchestrator.ts L8428-8440][orchestrator-wait]).
   The send then answers `queued`. Codex trial f1 took this path.
3. After dispatch, the steer effect asks the provider. If the provider turn has completed by
   then, [`EffectWorker` L398-470][effect-worker] re-sends the same message as a new
   `message.dispatch` with command id `command:steer-follow-up:<effect>`. The send has
   already answered `steered`. The three Claude 0 ms trials took this path.

## Missed-turn case

**Reproduced on Claude, 3 of 4 trials at 0 ms. Not reproduced on Codex in 6 end-of-turn trials.**

In each Claude case, the extract's event timeline (`claude-endturn-0`, `-0b`, `-0c`) shows the same sequence:

| Time   | Event                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------- |
| 08.391 | The send is issued                                                                                                    |
| 08.396 | The steer item is written against run 1 (initial status `completed`); the send returns `steered` at 08.399            |
| 08.422 | Run 1 completes. Claude never read the steer.                                                                         |
| 08.466 | Run 2 is created by `command:steer-follow-up:…provider-turn.steer…`; the steer item moves to run 2 and goes `pending` |
| 08.571 | The item is `completed` in run 2                                                                                      |
| 09.756 | Run 2's assistant message completes with FOXTROT                                                                      |

Times are seconds past 18:27, from `claude-endturn-0`: the send times come from
`summary.txt`, the 09.756 reply from the assistant message's `updated_at` in the extract's
`items`, and the rest from the extract's `events`, whose `command_id` names the follow-up
command.

Every send that was accepted (`started`, `steered` or `queued`, 22 of 36 trials) was
followed by a reply carrying the word that send asked for (BRAVO, CHARLIE, FOXTROT or TWO). In that sense no
accepted message was lost. Refused sends were never stored. In the missed-turn case, what
the caller was told was wrong: it
heard `steered` and the message ran as a separate later turn, with its own model call and
checkpoint. Nothing in the send result marks that. The only signal is the item's `runId`
changing from run 1 to run 2.

The Codex window is much narrower (about 47 ms against about 25 ms for Claude between the
steer and the turn end), and its `turn/steer` is checked against `expectedTurnId`. The single
Codex race that reached the dispatch went down path 2 above (`queued`), not path 3.

## Not exercised (bounded)

- **Stop with a pending steer.** The adapter emits "Steer delivery not confirmed" for a Claude
  steer still unread at Stop ([ClaudeAdapterV2.ts L10767-10808][claude-unread]), and the
  orchestrator emits a matching notice ([Orchestrator.ts L3851][orchestrator-unread]).
  Neither was triggered. It needs a Stop inside the 20 s tool window.
- **Steer during compaction.** Codex declares `activeSteeringDuringCompaction`. A run whose
  message is a native maintenance command (compaction, sign-out) queues follow-ups instead of
  steering ([CommandPolicy.ts L130-145][policy]). Compaction was not forced.
- **End-of-turn queue after a delay.** Queue at end of turn was sent at 0 ms only.
- **Restart mode** (`mode: "restart"`) and **auto mode** were not trialled.
- **A steer while a provider process is dead.** The code sends such a steer as the next turn
  (comment at ClaudeAdapterV2.ts L10614-10616). Not trialled.
- **Skill-named steer refusal on Claude**: read from source only.
- One model per adapter, one machine, one day. The rates above are counts, not probabilities.

## Isolation of the queue trials

The 12 idle and end-of-turn queue trials ran with these provider instance launch arguments:

- **Claude:** `--settings <file holding {"disableAllHooks": true}> --strict-mcp-config`. No
  `managed-mcp.json` exists on this machine, so the CLI accepts `--strict-mcp-config`
  ([ClaudeHome.ts L93][claude-managed-mcp]).
- **Codex:** `--disable hooks --disable plugins --disable apps --disable memories -c notify=[]`,
  plus `-c mcp_servers.<name>.enabled=false` for each server in the user's Codex config. With
  these arguments `codex mcp list` reports 0 of 9 servers enabled; without them, 10 of 12.
  Codex still used the real `CODEX_HOME`, which holds its sign-in. Nothing was copied out of it.

Before the trials, one canary thread per adapter ran a short tool call. Isolation was checked
on those canaries and throughout the trials
([queue-isolation.txt](evidence/a2/queue-isolation.txt)):

- A process watcher sampled the server's descendants every 50 ms. It saw each canary's
  one-second tool command (the positive control) and no MCP server process, user hook program
  or Codex notify program. A process shorter than one sample could be missed; the launch flags
  seen on the provider processes and the checks below corroborate it.
- The 14 threads on `q-home` hold no MCP sign-in notice. The `a2-home` database, from the runs
  with personal MCP servers loaded, holds 87 across 26 threads.
- No MCP server state folder appeared in the project, and the project hook canary never fired.

Personal configuration that still applied is listed in the evidence file: the login shell
profile used by both shell tools, one read-only plugin-marketplace fetch by the Claude CLI,
and each CLI's own user instructions. The steer and mid-tool queue trials above ran with
personal MCP servers loaded on Claude and the real Codex configuration, as A-1 discloses.

## Capability flags at the pin

From [orchestrationV2.ts L368-385][flags] and the adapters:

| Flag                                 | Claude  | Codex   |
| ------------------------------------ | ------- | ------- |
| `supportsActiveSteering`             | true    | true    |
| `activeSteeringInterruptsTools`      | false   | not set |
| `activeSteeringDuringCompaction`     | not set | true    |
| `supportsSteeringByInterruptRestart` | false   | true    |
| `supportsQueuedMessages`             | true    | true    |

[claude-declined]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L15714
[claude-accepted]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L10524
[claude-close]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L10614-L10626
[codex-error]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L9192-L9197
[claude-unread]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L10767-L10808
[codex-steer]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L9180
[codex-recorded]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L2730
[delivery]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ThreadManagementService.ts#L1023-L1031
[refused]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ThreadManagementService.ts#L289
[steerable]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ThreadManagementService.ts#L617
[orchestrator-wait]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Orchestrator.ts#L8428-L8440
[orchestrator-unread]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/Orchestrator.ts#L3851
[effect-worker]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/EffectWorker.ts#L398-L470
[policy]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/CommandPolicy.ts#L130-L145
[claude-managed-mcp]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/provider/Drivers/ClaudeHome.ts#L93
[flags]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/packages/contracts/src/orchestrationV2.ts#L368-L385
