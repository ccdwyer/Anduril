# A-3 · Durable workflow kill and recovery

Pin: `54702074a9988eb42ce3fec55e03feed78bfe23d`. Unmodified build (see [A-1](A-1-stock-build.md)).
Run on 2026-12-05, 18:33-18:36 UTC, against a disposable home (`a3-home`, port 47313,
loopback only). The home's `userdata/settings.json` held only `{"workflowsEnabled": true}`.
The workflow used code steps only, so no provider or agent was involved.

## The probe

[`scripts/workflows/two.ts`](scripts/workflows/two.ts) has two steps:

- step `a` returns `"A"` at once;
- step `b` sleeps `sleepSeconds`, then returns `"B"`.

The body and each step append a line to the log named in the payload. Each line carries the
time, the process id and the workflow version. The log therefore shows every pass through
the body and every step attempt.

```sh
R=docs/factory/baseline/runtime/scripts
mkdir -p "$HOME_DIR/userdata" "$HOME_DIR/workflows"
echo '{"workflowsEnabled": true}' > "$HOME_DIR/userdata/settings.json"
cp $R/workflows/two.ts "$HOME_DIR/workflows/two.ts"
# Start the server in a job runner: bash -c "source $R/harness.sh; serve $HOME_DIR 47313"
# The t3 helper below runs this checkout's apps/server/dist/bin.mjs, never an installed t3.
bash -c "source $R/harness.sh; t3 $HOME_DIR workflow start two --input '{\"log\":\"$HOME_DIR/marks.txt\",\"sleepSeconds\":90}' --key k1"
kill -KILL "$(cat "$HOME_DIR/server.pid")"   # 9 s into step b
# Start the server again on the same home, then:
bash -c "source $R/harness.sh; t3 $HOME_DIR workflow show <run>"
```

The raw log is [evidence/a3/marks.txt](evidence/a3/marks.txt) and the database rows are
[evidence/a3/rows.txt](evidence/a3/rows.txt).

## What happened

| UTC          | Process              | Event                                                             |
| ------------ | -------------------- | ----------------------------------------------------------------- |
| 18:33:49.329 | server 1 (pid 84563) | body, step `a` runs, step `b` starts                              |
| 18:33:58     | —                    | server 1 killed with SIGKILL; `b` stored as `running`, attempt 1  |
| 18:34:08.996 | server 2 (pid 89807) | listening                                                         |
| 18:34:09.006 | server 2             | body runs again                                                   |
| 18:34:09.043 | server 2             | step `b` starts again from the top; `a` does **not** run          |
| 18:35:39.046 | server 2             | `b` ends (full 90 s); run `completed`, result `{"a":"A","b":"B"}` |

`t3 workflow show` during the second life printed `running step b (2 tries)`.

## Answers

**What replays.** The whole workflow body runs again from the top after a restart. A
completed step is not run again: `step("a", …)` returned its stored result `"A"` without
executing. The probe log has no second `a run` line, and the `a` row kept `attempts = 1`.

**What repeats.** A step that was in flight runs again from its start. Step `b`'s first
attempt was lost, including its 9 s of sleep, and `attempts` went to 2. Any side effect a
step made before the kill happens a second time (`b start` appears twice in the log).
Code outside a step also repeats on every replay (`body` appears twice). Steps must
therefore be idempotent, or record their own progress.

Recovery needed no command. The engine resumed the run 0.1 s after the new server began
listening. There was no wait for a lease to expire, on this single-server home at least.

**Start key across a version change.** It deduplicates.

- A second `start --key k1` while the run was live (on v1, with a different input) returned
  the same run. The new input was ignored and no row was added.
- After `two.ts` was changed to `version: 2` and hot-reloaded as `two@2`, `start --key k1`
  returned the **completed v1 run** and its v1 result. It did not start v2.
- `start --key k2` on v2 started a fresh `two@2` run.

The index that enforces this is `workflow_runs (workflow, idempotency_key)`, with no version
column ([110_Workflows.ts L37][key-index]). The `t3 workflow` documentation says the same:
"`--key` deduplicates starts across retries and version bumps".

**Trusted scripts, data, or both.** Both, with a sharp line between them:

- The **definition** is trusted code. A `.ts` file in the workflows folder is loaded with a
  plain dynamic `import()` into the server process ([WorkflowRuntime.ts L179][runtime-import]),
  with a 20 s load deadline (L101) and the globals `T3`, `Effect`, `Schema` and `Option`.
  There is no sandbox. The probe imported `node:fs` and wrote files, and every log line
  carries the **server's** process id (84563, then 89807). A workflow file can do anything the
  server's user can do.
- The **input** is data: a JSON payload decoded against the workflow's `payload` schema,
  stored as `workflow_runs.input_json` and replayed from there.
- Saving or deleting a definition from the app needs terminal access; the folder itself has
  no other gate.

## Cursor older than the replay window

Not exercised at runtime: the retention window is one day, so producing a pruned cursor needs
a clock or retention change in the build. Answered from source at the pin:

- Events are retained for one day (`RETAINED_EVENT_HISTORY = Duration.days(1)`,
  [ProjectionMaintenance.ts L55][retention]). Pruning publishes `prunedThroughSequence`
  before it deletes.
- **Shell stream.** A resume is replayed only when the gap is at most 1,000 events, the
  cursor is not below the pruned boundary, and the replay is under 8 MiB
  ([ShellStream.ts L44-79][shell-resume]). Otherwise the server sends a fresh snapshot and
  then goes live. A client that asked for the HTTP fallback gets one `snapshot-required`
  item and fetches the snapshot itself ([ws.ts L1455-1475][ws-shell], [L1504][ws-shell-pruned]).
- **Thread stream.** A resume is replayed only when it is at most 128 events and 1 MiB
  ([ThreadStream.ts L18-26, L108][thread-resume]). A cursor below the pruned boundary,
  including one that falls behind a pruning pass during the read, gets
  `snapshotThenLive()` ([ws.ts L1154, L1210-1225][ws-thread]).
- **Exception for both streams.** A cursor that sits at the stream's own high-water mark
  resumes without a snapshot, even below the pruned boundary, because it missed nothing
  ([ws.ts L1164-1170][ws-highwater]; for the shell, `afterSequence === headSequence` in
  `canResumeShellFrom`).

The client never gets an error for an old cursor. It either resumes, when nothing was missed, or falls back to a snapshot. It
loses the individual events in the gap, not the resulting state. A factory consumer that
needs every event, rather than the current state, cannot rely on the stream for gaps longer
than a day.

Tests at the pin cover each case:

- the pruned-cursor fallback for thread, shell, and shell with HTTP fallback
  ([ws.test.ts L2107][ws-test-pruned]);
- the high-water exception ([ws.test.ts L2332][ws-test-highwater]);
- the byte and count bounds (`ThreadStream.test.ts`, "falls back to a snapshot when encoded
  replay bytes exceed the bound");
- the published prune boundary (`ProjectionMaintenance.test.ts` L293).

These tests were read, not run.

## Not exercised (bounded)

- **Agent steps across a kill** (durable watcher, one retry on a fresh thread, then
  `held`). They need a provider turn inside the workflow. Read from source only.
- **The 5 / 20 / 80 minute retry schedule** for a failed code step. The probe's step never failed.
- **Two servers on one home**, or a server that stays down past the cluster lease.
  This trial had one runner, restarted 11 s after the kill.
- **A kill in the narrow window** between a step's side effect and its result being stored.
  The result is the same as above: the step runs again.

[key-index]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/persistence/Migrations/110_Workflows.ts#L37
[runtime-import]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/workflows/WorkflowRuntime.ts#L179
[retention]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ProjectionMaintenance.ts#L55
[shell-resume]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ShellStream.ts#L44-L79
[ws-shell]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/ws.ts#L1455-L1475
[ws-shell-pruned]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/ws.ts#L1504
[ws-highwater]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/ws.ts#L1164-L1170
[ws-test-pruned]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/ws.test.ts#L2107
[ws-test-highwater]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/ws.test.ts#L2332
[thread-resume]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/orchestration-v2/ThreadStream.ts#L18-L26
[ws-thread]: https://github.com/pingdotgg/t3code/blob/54702074a9988eb42ce3fec55e03feed78bfe23d/apps/server/src/ws.ts#L1154-L1225
