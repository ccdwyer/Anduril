# Run trusted workflow checks on a separate worker

One coordinator runs the workflow interpreter and owns the queue. SQLite is the default. See [distributed architecture](distributed-architecture.md) for PostgreSQL cutover, identity, storage and recovery. Each worker initiates its own connections and executes only a locally installed action matching a pinned project, action ID, version and SHA-256. Trusted checks receive a Git revision and action identity. Codex actions also receive the rendered prompt. Operators can explicitly enable transfer of a single committed tree.

## Configure a pilot

1. A check is a script in the project that tests a change, such as one that runs its tests. A change passes when the script exits without an error. Choose one with no side effects, commit it and make it executable. Builds must be switched on under **Board → Project setup → Build switch**: a server administrator allows builds on the server and a project owner switches them on for the project, which takes effect at once. A server administrator can instead set `ANDURIL_FACTORY_EXECUTION_ENABLED`: `1` turns builds on for every project and any other value turns them off.
2. The server owner confirms the repository on the Board, then opens **Connections → Workers → Add a check**. Factory lists the project's committed, executable scripts. Pick one, or choose **Another file…** and type its location. Under **Run on**, choose **Any connected worker** or **This machine**. Leave **Run this after every build** selected to add the check right after the build step of each published workflow. Factory saves, dry-runs and publishes a new version, and says which workflows it changed and why it skipped any, such as one with a draft open in the Designer. Choose **Add check**. Factory registers the committed bytes, and workers pick up the check without a server restart. To move a registered check, choose it under **Check**, change **Run on** and choose **Save**. **More options** sets the capability a worker needs and whether this server sends its snapshot of each revision, which workers set up with one pasted command need. A changed script needs to be added again. Registered checks apply to every project on the server, so only the server owner can add or remove them. To remove one, open **Registered checks**, choose **Remove…** and confirm. Its queued jobs in every project are cancelled and workers are no longer offered it. Running jobs finish. Known limit: there is one registry for the whole server, not one per project. Factory re-verifies the script in the checkout it was registered from before each run. If the project later points at another checkout, the check is refused until the server owner adds it again. Checks registered before Factory recorded the checkout are marked **Register again** under **Registered checks**. Remove each one and add it again. Keep the coordinator’s state directory across restarts so its generated signing key persists, or use a server-only secret in `FACTORY_WORKER_SIGNING_SECRET`.
3. Give the worker a dedicated OS account or disposable isolated container, a clean private temporary directory, Git, the Node version used by your Factory checkout and a synchronized clock. Keep unrelated credentials and other projects out of the account. The file permission changes in the checkout are **not a sandbox**. Only use trusted tools and code. Worker receipts attest to what the enrolled worker reported. The worker guards against other accounts on the computer, the network and damaged settings, not against a program running as the worker's own account: such a program can already change the background service, the saved settings and `~/.anduril-workers`.
4. As a project owner or operator, open **Connections → Workers**. If you are using a browser on the server computer, connect both computers to the [same Tailscale network](../user/remote-access.md#tailscale-https). If no address is ready, ask a server operator to choose **Let other computers connect**. Factory checks that the private HTTPS address reaches this server. The first certificate can take a minute. If prompted, choose **Try again**.

   Once the address is ready, choose **Copy checks-only command**. If Factory offers a choice of capabilities, select one the worker supports. Use the preconfigured option only with an approved local manifest. Paste the command into a terminal on the worker computer, under your usual account rather than root. On macOS and Linux it is one line: it finds Node.js 20 or later even when it is not on the terminal's PATH, downloads the worker from this server over HTTPS without following any redirect, and sets it up. The downloaded files replace nothing until setup succeeds, so workers already running on that computer keep theirs. The setup code reaches the installer and the worker through their environment rather than their arguments, which other accounts on the computer can list. It stays in the terminal's history, which is acceptable because it works only once and only for five minutes. If Node.js or Git is missing, it says what to install before it spends the setup code. Servers installed from a release package also provide the worker download. On Windows, run the PowerShell command from a Factory checkout on the worker. If the browser blocks copying, copy the displayed command manually. The command works once, for five minutes, for this project only. If you lose it or it expires before the worker first checks in, choose **Show a new command** on that worker; the old command stops working. If you open Factory from another computer, use an HTTPS address the worker can reach. Plain HTTP cannot carry the one-time secret safely. To run the worker on the server itself, open Factory on that computer and select **Run this worker on the server's own computer**. **Worker settings** lets you change the OS, capabilities and slots before adding a worker. Leave **Dedicated to builds or checks** selected for this queue. Keep one headless slot for the copied command. It runs one check at a time. For parallel checks, add another isolated worker. Changing dispatch requires a new enrollment.

5. Setup asks no questions. It installs every check the server owner registered and routed to this worker's capability. A check whose route sends the server's snapshot needs no checkout on the worker: the worker downloads the registered script and installs it only if its bytes match the registered SHA-256. A check that runs on the worker's own copy of the project needs that copy: add `--checkout` and the folder to the end of the command, or turn on **Send this server’s snapshot of each revision** for the check. Setup prints each installed check with its version and the start of its SHA-256, to compare with **Registered checks**. If anything stops setup, or only some checks were installed, run the same command again; it continues without a new code and installs the rest. A new command for the same worker replaces the saved credential. The worker refuses to run on the server's own computer, because it runs project code from every revision it checks, and checks again each time it starts. If it cannot look up the server's address it stops rather than guess; check the network and the address in the command. To run a worker on the server's own computer anyway, add `--on-coordinator` to the setup command; the worker remembers that choice. A later setup command without it forgets the choice, and adding `--not-on-coordinator` to the restart command does the same. On macOS and Linux the worker then runs in the background (a launchd agent or a systemd user service) and starts again after a restart. On Linux, run `loginctl enable-linger` once to keep it running while nobody is signed in. The setup prints the command that stops the worker and removes it from the computer; also remove it in **Connections → Workers**. It removes only folders the worker made, and if the background service will not stop it says so and removes nothing. Add `--foreground` to keep it in the terminal instead. **Workers** updates automatically and shows **Ready** after the first healthy check-in. Open **Connections → Remote workflow checks** for the latest 100 jobs.

An administrator can still route checks with the `ANDURIL_FACTORY_REMOTE_CHECKS` JSON array on the coordinator and a restart. A route there wins over the one chosen in **Workers**, which says so. Example:

```json
[
  {
    "projectId": "demo",
    "actionId": "check",
    "version": 1,
    "contentSha256": "<64 lowercase hex characters>",
    "capability": "node.build"
  }
]
```

For a preconfigured worker, install the executable outside the checkout and save a manifest like this in `~/.anduril-workers/actions.json` (private directory, mode 0700), or set `FACTORY_WORKER_MANIFEST` to its absolute path before setup. This uses the local approvals instead of the checks the server offers. If setup already exchanged the code but found no route, set `FACTORY_WORKER_MANIFEST` for the printed restart command and each later restart. This fallback only applies before you install a check. It must match the enrolled project.

```json
{
  "actions": [
    {
      "projectId": "demo",
      "actionId": "check",
      "version": 1,
      "contentSha256": "<same digest>",
      "executable": "/opt/factory/checks/check",
      "repository": "/srv/factory/demo"
    }
  ]
}
```

Previously enrolled workers can keep using their existing service settings. Inject `FACTORY_WORKER_TOKEN` through the worker service's secret store. Never copy the server signing key to the worker. From the Factory checkout run

```sh
export FACTORY_COORDINATOR_URL=https://factory.example.org
export FACTORY_WORKER_ID=demo-worker
export FACTORY_WORKER_MANIFEST=/etc/factory/actions.json
node scripts/factory/distributed/worker.mjs
```

Use an HTTPS origin without a path. Plain HTTP requires a literal loopback IP. Each process executes one job at a time. With `--once` the worker polls once and exits, including when idle. Check the recorded result to verify execution. The executable limit is 16 MiB. Combined stdout and stderr are limited to 64 KiB. Only the exit outcome and SHA-256 of stdout are returned.

## Quarantine a flaky test

A project can hold a flaky test out of blocking runs by committing `.anduril/test-quarantine.json` to its repository. Your test command reads the same file to skip or report-only the listed tests, so adding a test to the list goes through review like any other change.

```json
{
  "version": 1,
  "entries": [
    {
      "test": "src/cart.test.ts",
      "owner": "octo-dev",
      "reason": "Times out about one run in ten on a loaded runner.",
      "quarantinedOn": "2026-12-10",
      "expiresOn": "2026-12-20"
    }
  ]
}
```

Each entry needs one person as owner, a reason and UTC dates no more than 14 days apart. On the day after `expiresOn` the entry lapses. Every trusted check of the project then fails until the entry is removed, so the test runs again, or added again with new dates. An entry that is too long, dated in the future or listed twice fails checks the same way. Only the list on the base branch counts. A change that adds or extends an entry, such as a quarantine for its own failing test, fails its checks: merge a quarantine on its own. An uncommitted edit to the list in the checkout, or a list Factory cannot read, also fails checks. The Board lists the current, lapsed, invalid and proposed entries under **Quarantined tests**.

## Recovery and rollback

- The workflow budget includes queue time. Supported durations range from 1 to 900 seconds and default to 120 seconds. Leases last up to 30 seconds and renew within the original deadline. Cancellation prevents new receipts. An already running process stops when it observes the lost lease or reaches its local deadline. Cancellation cannot undo earlier effects.
- The coordinator checks for expiry every 15 seconds and during queue operations. Unclaimed jobs become cancelled. A lost running lease becomes indeterminate. Inspect the worker and reconcile any effects before deliberately starting a new run. Replaying the same run and step reuses its original job. There is no automatic second execution.
- If a snapshot read or final receipt loses its connection or encounters a 502, 503 or 504 without a Retry-After header, the worker repeats that same request until the lease would lapse. If the lease lapses first, the worker reports the result as undelivered and the job ends indeterminate. The coordinator accepts only an identical result for the same lease. This retry never launches the action again. A worker restart does not retain an unacknowledged receipt.
- In **Worker administration**, choose **Drain** to stop new assignments while current leases finish. An enrolled worker running continuously keeps polling during maintenance. Choose **Resume** to accept new assignments again, then verify the next check-in and job claim. If the process exited and you lost its restart command, run the command shown in **Workers** under the same worker account. On the coordinator machine an absolute script path works from any directory. Otherwise run `node scripts/factory/distributed/worker.mjs --list` in the Factory checkout. Match the worker name and ID to **Workers**, then run its printed command. Listing local profiles works offline and does not start a worker. A worker's credential lapses after 30 days without a check-in. The worker then reports that the coordinator no longer accepts its credential. Remove it and add it again.
- Choose **Remove…** and confirm **Remove worker** to revoke access across all projects. The reason is optional. Running jobs stop when they observe the lost lease. Removal cannot be undone. Add a new worker to reconnect the machine.
- The history row shows **Wipe requested** until the worker reports cleanup. **Wipe confirmed by the worker** is the worker’s report. The distributed script removes its temporary job checkouts, private worker profile and any check it installed. It also checks its private temporary directory for checkouts left by an interrupted run. Older profiles without this directory need manual verification. It keeps the original repository, operator-supplied manifests and separate provider accounts. If the worker was stopped when you removed it, reconnect the machine and use `--list` as above. Run the saved restart command for the removed worker ID. It can finish cleanup and report back without regaining access. If confirmation still fails or takes over a minute, inspect the host for remaining temporary checkouts and worker credentials. A worker started from service settings reports its removal but cannot delete the credential it was given, so its row reads **Wipe could not be confirmed**: remove `FACTORY_WORKER_TOKEN` from the service settings and stop the service. Rotate any exposed secrets.
- Removing a route affects future runs and does not cancel queued jobs. Resolve existing jobs before removing routes. An already dispatched step cannot silently switch to local execution.
- Back up the authoritative queue with the coordinator state and any snapshot objects. A worker can reconnect after a short outage, but downtime longer than a lease can leave a result indeterminate. Restarting the coordinator preserves the job record. Resuming the workflow still depends on the interpreter replaying its checkpoint.

## Optional Codex reviews

A project can send new `reviewer` workflow turns to a separate POSIX worker. Builders and ordinary trusted checks keep their own execution paths. **Review returned** means the worker delivered a response. The workflow still validates that response and handles its approval gates.

Use this only for a trusted repository with a dedicated worker identity. A project-level Codex login cannot satisfy per-member provider assignment. When `ANDURIL_FACTORY_MEMBER_PROVIDERS` is configured, Factory refuses new remote reviews. It also refuses continuations, including a repair turn that would need to reuse a remote thread. Select a model supported by the installed CLI and by the coordinator's pricing table.

1. Enroll a separate **Dedicated to builds or checks** worker with exactly one project grant. Run it under an isolated OS account or disposable VM with no unrelated secrets. Keep a separate authenticated Codex home outside the repository with mode `0700`. Use a native Codex executable, up to 512 MiB, and calculate its SHA-256 with `shasum -a 256 /opt/factory/bin/codex`. Pin the native binary itself. A package manager launcher can depend on files that are absent after staging.
2. Set the coordinator variable `ANDURIL_FACTORY_REMOTE_REVIEWS` to the following JSON array with your actual IDs, digest, model and capability. Restart Factory. Each project and each worker may appear only once. Leave the variable unset to keep local routing. Malformed configuration blocks new reviews.

```json
[
  {
    "projectId": "demo",
    "workerId": "demo-review",
    "model": "gpt-5.3-codex",
    "capability": "node.build",
    "contentSha256": "<native Codex executable SHA-256>"
  }
]
```

3. Give the worker a manifest containing **only** the following entry. Set the worker ID and token from this enrollment and launch the same worker command as above.

```json
{
  "actions": [
    {
      "projectId": "demo",
      "actionId": "review.codex",
      "version": 1,
      "model": "gpt-5.3-codex",
      "contentSha256": "<same native executable SHA-256>",
      "executable": "/opt/factory/bin/codex",
      "repository": "/srv/factory/demo",
      "codexHome": "/srv/factory/reviewer-home"
    }
  ]
}
```

4. Run a reviewer step with a clean committed workspace, the pinned Codex model and a prompt of at most 32,000 characters. Keep the commit available in the worker's repository. The CLI receives the rendered prompt on stdin and runs in ephemeral read-only mode. Its provider account can incur charges. The agent may read repository contents and send context to the model provider. Review repository access and data handling before enabling this.

The coordinator stores the prompt in the active queue database until the job reaches a terminal state. It then clears the prompt field and retains the input digest. This is logical deletion. Backups and database journals can retain earlier data. A successful review stores up to 16,000 characters of final text and measured token counts for workflow replay and billing. Protect the database and backups accordingly. The project job list exposes neither prompt nor response text.

If the worker disappears after pickup, the coordinator keeps the budget reservation open when it cannot confirm usage. Reconcile the provider charge and workflow state before starting another attempt. Removing the route does not cancel queued work. Previously accepted reviews can still be read back without a second launch or debit.

## Optional Codex builders

On clients with the builder chooser, someone who is both the server owner and an owner of the project can open **Connections → Workers → Where should builds run?** for a trusted project. Anyone else sees there who to ask. Choose a Codex model with default effort under **Board → Project setup → Default model**. Use a dedicated macOS or Linux operating system account with the [native Codex CLI](https://developers.openai.com/codex/cli/) installed. If your npm command is a script, use the official installer, `curl -fsSL https://chatgpt.com/codex/install.sh | sh`, and open a new terminal. Keep the reviewer separate. Project credentials cannot substitute for member-specific provider assignments.

Choose **Add builder and copy command** (open **Set up a builder** first if it is closed). Paste the command in a terminal on that computer. Sign in to Codex there once. This worker keeps its own sign-in. You can use an existing Codex account. It pins the local executable, uses a private Codex home for that enrollment and takes a snapshot of the committed revision from this server. Only use this with trusted projects. The snapshot includes any secrets committed to the project. The worker checks sign-in locally without starting a turn. Only the result goes to Factory.

When the computer is ready, Workers offers **Build on** that computer and says what it receives and which sign-in pays. It says the same before you switch to another computer or confirm one whose setup changed. Until you choose it, builds run on this server, and the Board and **New request** say so. Pending requests use the new choice when they start. If the computer stops checking in, is paused or is removed, requests wait. Resume the worker, choose its replacement after adding it again, or choose **Build on this server instead**. After a Codex update or sign-out, choose **Copy repair command** in Workers. If the worker runs in a terminal, wait for any build to finish and press Ctrl+C there first. Paste it in a terminal under the same operating system account on that computer. This uses the saved worker enrollment, even after the one-time setup code expires. Confirm an updated installation in Workers before builds resume. If the project model changed, restore the matching Codex model with default effort or choose another computer. Changing the computer, or the project’s default model, stops builds that no computer has picked up yet. They end with the reason, for example “The build computer changed before this build started. Nothing was charged.”, and never start by themselves: a project owner chooses **Try starting again**, which says where the new build will run. A build that a computer has already picked up stays there. Reconcile unknown results before attempting another build.

An administrator can still set `ANDURIL_FACTORY_REMOTE_BUILDERS` using the reviewer route format above. This fixes the choice for the server, even for an empty list. After a restart with a different setting, a build still waiting for the old computer is not handed out and stops the same way. Unset it and restart to use saved choices again. For manual setup, use a separate single-project enrollment, private Codex home and unique worker ID. Set the sole worker action to `build.codex`, version 1.

The native CLI gets workspace write access to its disposable checkout. The coordinator accepts a bounded UTF-8 Git patch up to 256 KiB. Binary changes, unsafe paths and unsupported file types require manual review. Factory rechecks the leased linked worktree and base before creating a candidate on a private Factory branch. A returned patch does not approve, merge or publish the candidate. If interrupted during application, inspect the lease, worktree, lock and candidate commit before reconciling. Do not force a retry or remove an active lock.

## When a check couldn't run

A worker that can't run a check says so instead of failing it. Nothing was judged, so the build waits at that check and doesn't reach approval. The Board, the request's chat and **Needs you** show **Check couldn’t run** with the computer and the reason:

- The check's file on the worker is missing or changed.
- The worker couldn't get that version of the project.
- That version of the project contains a special file, or a link that doesn't lead to something inside the project. Remove it from the project.
- The worker couldn't prepare the check. Look at its free disk space and permissions. It may also have taken too long.
- The check couldn't start, for example because the program in its first line isn't installed.
- The check started, but a program it needs was not found or could not be run (exit code 126 or 127). Look at the change too. It may have removed that program from the project. A check doesn't use your shell's `PATH`: on macOS and Linux it finds programs in `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`, `/opt/homebrew/bin`, `/usr/local/bin` and the folder of the worker's Node.js.

Fix the cause, or pause that worker so another one takes the check. Then a project owner chooses **Run the check again**. The check runs on the same build, no agent starts and nothing is charged. If no computer can take it, the build goes on waiting and says so. After the check passes, the build continues as usual.

- The build waits for 7 days. In that time the check can be run again 10 times. When the time is up, or the tenth try could not run either, the build ends and still says that the check couldn't run.
- To stop waiting, choose **Settle build** on the Board. Switching builds off for the project also ends the wait. While Factory is frozen, the build waits and the button starts nothing.
- The button starts nothing, and says why, when the build's branch or its files changed after the build, or when the check itself was changed, removed or no longer goes to a worker. You can send the same check to another worker.
- Other builds in the project go on while one waits.
- An approval in another branch of the workflow can be given only after the check has passed.

Some builds don't wait. They end, and you start a new run:

- A ticket of a larger feature, and a workflow that another workflow started.
- A version of the project with a special file or an unsafe link, because it can't run on any worker.

Known limit: Factory shows a waiting check in the app only. It sends no webhook until the build ends, so look at the Board if webhooks are your only alerts.

A check that started and then ran too long, printed too much or crashed still counts as failed.

A worker set up with an earlier version reports all of these as failed. To update it, remove the worker and add it again.

## Transfer the pinned revision

Set `"syncFromCoordinator": true` on the coordinator route and `"syncFrom": "coordinator"` on the corresponding worker action. Keep the worker's repository path configured. The snapshot includes the commit and its full tracked tree, including any committed secrets. It excludes parent history, other refs, local settings and untracked files. Submodules, packs larger than 16 MiB and trees that check out to more than 256 MiB require a separately provisioned repository. A worker that receives a snapshot it cannot verify, one over these limits or none at all runs nothing. The job ends indeterminate and names the reason. A worker can also use a trusted local mirror or HTTPS Git source in `syncFrom`. Avoid credentials in URLs. Snapshot delivery requires a current matching worker lease even when object storage is configured.

A refused snapshot is not a failed check, and retrying the step rereads the same job. Fix the cause, then start a new run:

- **Integrity check failed.** On the coordinator, run `git -C <project checkout> fsck --full` and `git -C <project checkout> cat-file -e <revision>^{commit}`. Compare `git --version` on the coordinator and the worker after either was upgraded, and check free disk space in the worker's temporary directory. Check that nothing between them rewrites response bodies.
- **More than 256 MiB.** A new run fails the same way. Point the worker action's `syncFrom` at a provisioned local mirror or HTTPS source, or remove large files from the tree.
- **No snapshot for this job.** The coordinator staged none because its route lacks `"syncFromCoordinator": true` while the worker action uses `"syncFrom": "coordinator"`. Make the two match, then start a new run. Until then every run fails this way.
