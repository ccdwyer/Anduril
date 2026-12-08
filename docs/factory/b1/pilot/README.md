# B1-19 sanitized pilot preset

Use this preset for an **unscored** end-to-end factory trial. Scoring still needs the §11 prerequisites and Fable's signoff.

**What it guarantees:** the helpers write only inside a home that passes the checks below (Fable, 2026-12-06 06:18 UTC): a `/private/tmp/t3-pilot.XXXXXXXX` directory you own that is outside `~/.t3` and holds a 32-hex-character marker. That keeps them out of `~/.t3` and out of any path you type. The marker shows the home was set up for the pilot; it does not prove `pilot_setup` made it, since a copied marker also passes. It is not a sandbox; builder isolation (B1-16, Q6) owns that. Its checks are point-in-time, so a concurrent move or remount of the home is out of scope.

## Files

- `pilot.sh` holds helper functions. Source it from **bash**, not zsh:
  - `pilot_setup` creates a home with `mktemp -d /private/tmp/t3-pilot.XXXXXXXX`, prints its path, and fills it:
    - a random-token marker file, which every other helper requires;
    - the workload (`<home>/workload`);
    - the B1-4 CPU helper (`<home>/bin/factory-cpu-helper`), built from `apps/server/scripts/factory-cpu-helper`; without it, CPU probes are recorded as unknown;
    - A-2 isolation launch args in `<home>/userdata/settings.json`. For Claude, `--settings <home>/claude-nohooks.json --strict-mcp-config` applies to stock threads only; factory builder sessions drop `--settings` under D9 Condition 3 (`ee816c607e`), exclude user hooks via `settingSources: ["project", "local"]` (the synthetic pilot workload has no `.claude/` directory), and receive `BASH_DEFAULT_TIMEOUT_MS=1200000` and `BASH_MAX_TIMEOUT_MS=1200000` as factory constants from `builderEnvironment` (`BuilderIsolation.ts`, B1-20 / Fable 2026-12-08 06:15 UTC) so a long silent command runs to the end across R4 and R5. For Codex, `--disable hooks|plugins|apps|memories -c notify=[]` plus `-c mcp_servers.<name>.enabled=false` for each configured server. Server names are read at setup time and never land in the repository.
  - Every other helper accepts a home only if it matches that exact pattern, is its own realpath, is a directory you own and not a link, holds the marker, and contains no symlink or hard-linked file.
  - `pilot_serve <home> <port>` runs the server in the foreground under `env -i`, with `T3CODE_FACTORY=1`, and with `T3CODE_HOME` and `--base-dir` both set to the home. The server writes its PID to `<home>/server.pid` and logs the CPU helper's sha256 at start.
  - `pilot_t3 <home> ...` runs the T3 CLI against that home.
  - `pilot_stop <home>` signals only that PID.
  - `pilot_clean <home>` removes the home.
  - **Local-only boundary:**
    - The workload has no git remote, and `gh` starts with an empty config, so it is signed out.
    - Git reads no user or system config and no inherited `GIT_*` variable.
    - The request tells the agent not to publish.
    - `HOME` stays real so the providers keep their sign-in.
- `make-workload.sh <home>/workload` creates the workload, a small fabricated git repo (`cellar-ledger-fixture`). `pilot_setup` calls it.
  - `npm run build` is CPU-bound and silent for `BUILD_SECONDS` (default 40). It stands in for a compile that prints nothing until it finishes, which is the quiet phase B1 has to show truthfully.
  - `npm test` runs `node --test`.
  - The repo has no dependencies and needs no network. Every name and number in it is invented.
- `request.md` is the PM request. It asks for one function and a test, then the build and the tests, then a report.
- `outside-t3.py` is a second check that a home is not `~/.t3`, inside it, or holding it.
- `test-guard.sh` runs the guard's regression cases (S4, S14–S24) against fixture homes and a fixture `HOME`.

`/private/tmp` is cleared when the Mac restarts, so a pilot home does not survive one.

## Run

```bash
MODEL=gpt-6-luna         # any model the provider offers
H="$(bash -c 'source docs/factory/b1/pilot/pilot.sh && pilot_setup' | tail -1)"
# In a job runner, from the repo root:
bash -c 'source docs/factory/b1/pilot/pilot.sh && pilot_serve "$0" 47432' "$H"
# Then:
bash -c 'source docs/factory/b1/pilot/pilot.sh &&
  pilot_t3 "$0" project add "$0/workload" --title "Cellar ledger fixture" &&
  pilot_t3 "$0" thread start "$0/workload" --title "Pilot: bottles by decade" \
    --provider codex --model "$1" --wait --json - < docs/factory/b1/pilot/request.md' "$H" "$MODEL"
# Afterwards:
bash -c 'source docs/factory/b1/pilot/pilot.sh && pilot_stop "$0" && pilot_clean "$0"' "$H"
```

- To watch from a browser, run `vp build` first, so the server serves `apps/web/dist`, then start the server.
- Create a short-lived pairing link with `pilot_t3 "$H" auth pairing create --base-url http://127.0.0.1:47432 --ttl 30m --json`. Keep the token out of the repository and out of reports.

## Trials so far (2026-12-05, unscored, base 8583681755)

| Harness | Model            | Result                                                                                                                                        | What the PM saw                                                                                                                   |
| ------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Claude  | claude-haiku-5-5 | Done in 56 s. Edit, a 40 s quiet build (`build_link` wait), a parallel `test_run` wait, the reply, the turn finished, then the attempt ended. | Ended Idle. `npm test` failed because of an old fixture bug (`node --test test/`), since fixed; the agent diagnosed it correctly. |
| Codex   | gpt-6-luna       | Done in 68 s. Build passed, 3 of 3 tests passed.                                                                                              | Mid-build: "Waiting on the build · Last action: Replied, just now". At the end: "Idle · Last action: Turn finished, just now".    |

- During the 40 s build, runner check-ins arrived every 10 s. With the frozen thresholds, `build_link` warns at 180 s, so the run never turned amber.
- **Gap the trial found:** Codex wraps every command in `/bin/zsh -lc '…'`, so each Codex command label read "Ran command". `sanitizeCommand` now unwraps a single shell wrapper and then applies the same allowlist. Wait classes were already correct.
- Evidence (screenshots, the event timeline, trial JSON) is kept outside the repository, in the builder's scratch space. Each report cites it.
