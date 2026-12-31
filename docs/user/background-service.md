# Running T3 Code in the background

## Manage the service

These commands require a packaged Anduril runtime. Until [releases are available](./install.md#when-releases-are-available), run the [source build](./install.md#build-from-source) in a terminal and keep it open. With a packaged runtime, run these commands on the host machine:

| Task                                    | Command                                                             |
| --------------------------------------- | ------------------------------------------------------------------- |
| Set up access from other devices        | `anduril up`                                                        |
| Check how other devices reach it        | `anduril status`                                                    |
| Install and start (or repair)           | `anduril service install`                                           |
| Check status and log path               | `anduril service status`                                            |
| Update to a newer release               | `anduril update`                                                    |
| Restart                                 | `anduril service restart`                                           |
| Stop and remove from startup            | `anduril service uninstall`                                         |
| Remove service, launcher, and downloads | `anduril uninstall` (keeps `~/.anduril/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `anduril pair` or `anduril up` on the host to connect a device.
- `anduril update` asks before restarting (pass `--yes` in scripts). Pin a version with `anduril update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Use the desktop app on the same computer

Only one server can use an Anduril home at a time. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, sign in to Anduril Connect, or run `anduril pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `anduril service uninstall`, then turn **Local environment** back on.

## Local network access

See [remote pairing](./remote-access.md#pair-over-a-lan-or-private-network). Linux VMs automatically expose only Tailscale for direct access. Use `anduril up --lan` to enable LAN or `anduril up --no-lan` to stop. Anyone on that network can reach the port (gated by pairing). On untrusted networks set `T3CODE_HOST=127.0.0.1` in `service.env` to keep traffic inside T3 Connect, which needs [your own relay](../self-hosting.md). It overrides `T3CODE_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your Anduril home directory (`~/.anduril/service.env` by default). This file is loaded after startup, so use the internal `T3CODE_` names here. In a terminal, use `ANDURIL_` instead. Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=4773
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `anduril service restart` after editing (and `chmod 600 ~/.anduril/service.env` if it holds secrets).

If an agent is missing, set **Settings → Providers → Command** to its absolute path on the host. After restarting, check `anduril service status` and refresh the provider.

## Keep running after logout

- Linux needs systemd user services and lingering. For memory pressure run `anduril service protect` as your user, review the changes before granting sudo, then restart the service. Reverse with `anduril service protect --undo`.
- On macOS and Windows stay logged in and lock the screen. On macOS, if protected folders fail, grant Full Disk Access to the `anduril` path in `~/Library/LaunchAgents/dev.anduril.app.service.plist`.

## Troubleshooting

Run `anduril service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run T3 Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status anduril.service`, then run `anduril service install`.                                                |
| `restart-pending`                      | Run `anduril service restart` to switch to the newly installed version.                                                                         |

For T3 Connect issues, see [T3 Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

**Settings → Labs → Delete old tool calls** permanently removes older tool details and reasoning above 1 GiB, including inactive subagent output after two days and ordinary thread output after 30. Compaction can shorten older calls after two days. Messages remain. Turn this off on each host to stop deletion. Lost details stay lost and long outputs can still be truncated.

Space returns gradually. **Settings → Maintenance → Reclaim** forces compaction and **stops running agents**. Older databases need this once before they shrink automatically.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
anduril doctor          # Interactive repair (auto-stops/restarts a background service)
anduril doctor --dry-run
anduril doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `anduril doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
