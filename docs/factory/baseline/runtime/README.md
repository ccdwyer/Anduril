# Factory A · Stock runtime and steering baseline

These documents record how upstream T3 Code behaves, unmodified, at pin
`54702074a9988eb42ce3fec55e03feed78bfe23d`. They cover tickets A-1 to A-5 of the
software-factory engineering plan, section 4. Nothing outside this folder was changed.
Every runtime experiment ran in a disposable T3 home, never against `~/.t3`.

| Ticket | Document                                        | Answer in one line                                                                                                                                                                                                                                                                                                                              |
| ------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-1    | [Stock build](A-1-stock-build.md)               | Builds and runs as is. A tool call is observed. Restarts and reconnects work. A mid-turn kill cancels the run, and the server starts a continuation turn by itself, in which the cut-off tool ran again.                                                                                                                                        |
| A-2    | [Steering](A-2-steering.md)                     | Claude delivers a mid-tool steer after the tool returns; Codex records it at once. At the end of a turn, a Claude steer answered `steered` can run as a new turn (3 of 4 trials at 0 ms). A queued message always ran as its own next turn, also at idle and at the end of a turn. Every accepted send (22 of 36) got a reply that followed it. |
| A-3    | [Workflow recovery](A-3-workflow-recovery.md)   | The body replays, completed steps return stored results, and the in-flight step runs again. The start key dedupes across versions. Definitions are trusted in-process code; inputs are data. An old cursor falls back to a snapshot.                                                                                                            |
| A-4    | [Implementation map](A-4-implementation-map.md) | Each section 3 row is mapped to upstream modules. Trial update: 0 conflicts and 0.0 h. Upstream takes about 2,000 commits a week, so wiring stays one line at map heads and factory tables get their own migrator. Includes the weekly procedure.                                                                                               |
| A-5    | [Capability audit](A-5-capability-audit.md)     | No confinement. Agents inherit the server's environment, credentials, other projects, remote actions and the user's own Claude MCP servers. Seven items must move behind the dispatcher.                                                                                                                                                        |

## Layout

- `scripts/`: the harness that reproduces every run (disposable server, MCP driver,
  scenarios, database extract, summaries, the workflow probe and the merge simulation).
- `evidence/`: database extracts, the workflow log and rows, and server recovery excerpts.
  Driver traces and full server logs are not kept. The traces include the user's MCP
  sign-in notices, and the server logs print a one-time pairing link.

## Outstanding evidence

Each document ends with its own bounded list. In short:

- **Node 26.13.1.** Everything ran on Node 25.2.1.
- **WebSocket resume.** Not exercised from a cursor, and not from one older than the
  one-day window. Covered from source only.
- **Steer and queue paths not trialled:** steer during compaction, `restart` and `auto` modes, Stop with a pending steer, and a Codex
  mid-turn kill.
- **Workflow agent steps** across a kill, and the 5/20/80 minute retry schedule.
- **A build of a merged tree that carries factory code.** No such code exists yet.
- **Real-credential reachability** (keychain, `gh`, SSH) and the Codex sandbox read scope.
  These are inferred, not probed.
