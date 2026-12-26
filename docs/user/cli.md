# CLI reference (`anduril`)

The `anduril` command runs and manages Anduril servers, background services, remote access, threads, workflows, and diagnostics. Run `anduril --help` or `anduril <command> --help` for full flags.

[Build Anduril from source](./install.md#build-from-source). In that folder, replace `anduril` in examples with `node apps/server/dist/bin.mjs`. For example, run `node apps/server/dist/bin.mjs --help`. Background service and release commands require a packaged build. T3 Connect requires [your own relay and sign-in service](../self-hosting.md).

## Running and connecting

| Command                            | Description                                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `anduril [path]` / `anduril start` | Start a foreground server and open the web app (optionally in a project directory).                                                              |
| `anduril serve`                    | Start the server without opening a browser (`--web-checks`, `--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `anduril app [path]`               | Open a directory as a project/thread in the running desktop app.                                                                                 |
| `anduril up`                       | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--web-checks`, `--connect`, `--lan`, `--no-lan`, `--yes`). |
| `anduril connect`                  | Manage T3 Connect (`anduril connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                                |
| `anduril status`                   | Show how other devices can reach this host (`--json`).                                                                                           |
| `anduril pair`                     | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                                    |

## Web checks

Choose **Turn on and choose a folder** on the welcome page, or **Turn on building and web checks** in **Computer setup**. If building is already on, choose **Turn on web checks**. The choice applies to all projects on this server. It does not install a browser, enable phone checks or authorize paid builds.

Turning on building also changes ordinary chats on this server. Agents work only with Codex or Claude, do not read your own instructions such as `AGENTS.md` or `CLAUDE.md`, and cannot push to Git.

Wait for running agent turns to finish before changing the setting. The server restarts by itself in the same terminal, usually at the same address. On Windows, stop a terminal server and start it again with the same command. Leave the page open. Setup checks for the server automatically. If it keeps waiting, check the server address and choose **Check again**. If a terminal server cannot start with the change, it goes back to the old setting and shows the reason in the terminal. A background service you install later starts with the choice you made for the terminal server.

You can also use the command line.

- `anduril serve --web-checks` enables building and web checks for this run only.
- `anduril up --web-checks` saves the service choice in `service.env` across restarts and upgrades. It keeps your existing network access choices and leaves remote access off on a new installation. Include the same `--base-dir` if you use a custom home. The command asks before restarting in a terminal unless you pass `--yes`. Without a terminal it restarts without asking.

The switches to turn things off are under **Building and web checks are on**, at the end of **Computer setup**.

**Turn off web checks** holds builds that need them. After you use the button, `anduril up --no-web-checks` also leaves building on. Running `anduril up` without either web flag preserves the saved choice.

**Turn off building** returns ordinary chats to your own settings. Builds running now are interrupted. A job already running on a linked computer finishes there. Waiting Factory work is held until you turn building on again.

Administrator settings take precedence. To keep Factory off whatever the button says, set `T3CODE_FACTORY=0` in [service.env](./background-service.md#configure-the-service-environment) and run `anduril service restart`. For a terminal server, set `ANDURIL_FACTORY=0` in its environment before starting it again.

## Phone checks

In **Project setup**, choose **Phone app** or **Both**, then open **Android settings** or **iOS settings** under **Phone check**. If the server needs a restart, copy the command and run it on the server computer after active turns finish.

For a background service, use `anduril up --android-checks` or `anduril up --ios-checks`. You can combine the flags. The service keeps your existing access and check settings. Use `--no-android-checks` or `--no-ios-checks` to remove a choice. For a foreground server, stop it and use `anduril serve` with all the check flags you want for this run. Keep the same `--base-dir` if you use a custom home.

Start the Android emulator or make an iOS simulator available in Xcode. Review the suggested values and their sources, choose among alternatives, and save. You can enter missing values yourself. These flags do not install phone tools or start a paid build.

## Background service and updates

| Command                    | Description                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anduril service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `anduril update [version]` | Update `anduril` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                               |
| `anduril install`          | Install this version as the `anduril` command. To install the background service, run `anduril service install`.                                    |
| `anduril uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.anduril/userdata` and `service.env`).                                   |

## Threads, projects, and workflows

| Command            | Description                                                                                                                                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anduril thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-anduril-thread). |
| `anduril project`  | Manage projects on the host (e.g. `anduril project add <path> --track <folder>`).                                                                                                                                                                                |
| `anduril workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                           |

## Environments, auth, themes, and policy

| Command               | Description                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `anduril environment` | Name this environment on every device (`anduril environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `anduril auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                     |
| `anduril theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                        |
| `anduril policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                    |

## Diagnostics and maintenance

| Command                 | Description                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `anduril doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `anduril browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `anduril browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `anduril trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `anduril triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `anduril feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
