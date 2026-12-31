# Get started with Anduril

## Join by invitation

If someone already runs Anduril, open the invitation they sent you in your browser. There’s nothing to install. If the page won’t load, ask them to check that their computer is awake and reachable from your network. If the invitation expired, ask for a new one.

## Build from source

**There are no downloadable Anduril releases yet.** To run it yourself, download the source code and turn it into a server that opens in your browser. You can keep this server on your own computer. No hosted account is required.

### Before you start

**Factory builds need macOS or Linux.** On Windows you can chat with agents, but Factory can’t build or run its checks there yet. A Windows PC can still open an invitation in its browser.

Allow about **15 GB of free space** and **3 to 5 minutes on a fast connection** for the first build, after installing the tools. Open Terminal on macOS or Linux, or PowerShell on Windows. Run one command at a time and wait for it to finish.

1. **Git** downloads the code. [Choose your operating system on Git’s install page](https://git-scm.com/install/) and follow the instructions. Open a new terminal and run `git --version`. Look for version 2.45 or newer.
2. **Node.js** runs the server. Choose [Node.js 26.15.1](https://nodejs.org/en/download/archive/v26.15.1). Run the macOS installer (`.pkg`) or Windows installer (`.msi`), or follow the Linux instructions for your system. Open a new terminal and run `node --version`. Look for `v26.15.1`.
3. **Vite+** installs the project’s dependencies and builds the app. Follow the [Vite+ installation guide](https://viteplus.dev/guide/) or run the command below for your system. Reopen the terminal and run `vp --version`. You should see a version number.

**macOS or Linux**

```sh
curl -fsSL https://vite.plus | bash
```

**Windows PowerShell**

```powershell
irm https://vite.plus/ps1 | iex
```

If any command is missing, close and reopen your terminal. If it’s still missing, repeat the installation for that tool and check that its installer added it to your PATH.

You also need **one coding agent installed and signed in** on this computer before Anduril can build changes for you. You can [set it up](#providers) after opening Anduril. Your provider may charge for agent work.

### Download the code

Start in a folder where you want to keep Anduril. On macOS or Linux, run this command.

```sh
git clone --depth 1 https://github.com/ccdwyer/Anduril.git Anduril
```

On Windows, use this version to allow long file paths.

```powershell
git clone -c core.longpaths=true --depth 1 https://github.com/ccdwyer/Anduril.git Anduril
```

Git prints `Cloning into 'Anduril'` and creates a folder. If the download fails, check that you can open [the repository](https://github.com/ccdwyer/Anduril) in your browser. If an Anduril folder already exists, use a different parent folder to keep the existing copy safe.

### Install and build

Enter the folder you just downloaded.

```sh
cd Anduril
```

You should now be in the Anduril folder. If the terminal can’t find it, go back to the folder where you ran Git. Then download the project dependencies.

```sh
vp i
```

Wait for `Done`. You may see an engine warning if Vite+ uses a different Node version internally. If installation finishes, continue. If it stops, check `node --version`, your connection and free space, then repeat `vp i`.

Build the server and its web page. Here `t3` selects the server folder inside this checkout.

```sh
vp run --filter t3 build
```

Look for `Bundled web app into dist/client` and a successful build. If it fails, check that `vp i` finished in this folder. Run it again before retrying the build.

### Start and open Anduril

```sh
node apps/server/dist/bin.mjs serve
```

Building and checking changes runs project code on this computer. Only add projects you trust.

1. Wait for **Anduril server is ready**. Keep this terminal open.
2. Open the **Pairing URL** yourself in a browser on this computer. **Keep the link, token and QR code private.** The link works once and expires in a few minutes. To invite a teammate, use **Invite a teammate** on the Board.
3. If the link expired, use the latest link in the terminal. If the terminal has no fresh link, stop the server with **Ctrl+C** and run the same command again to get a new startup link. To connect another browser later, run `node apps/server/dist/bin.mjs pair` in a second terminal. If you lost your owner session, [recover your existing owner access](../factory/team-setup.md#recover-owner-access-after-losing-a-browser) instead.
4. Wait for any running agent turns to finish, then choose **Turn on and choose a folder**. The server restarts by itself and the folder list opens. This does not authorize spending.
5. Choose your project folder and follow the steps on the Board. A website needs a build script or an `index.html` at the top of the folder. [What a website needs](../factory/team-setup.md#turn-on-the-browser-check) has the details. If you chose a folder first, you can turn on building in **Computer setup**. See [team setup](../factory/team-setup.md) for help.

To enable building and web checks for one run from the terminal, use `node apps/server/dist/bin.mjs serve --web-checks`. To keep Factory off whatever the button says, set `ANDURIL_FACTORY=0` in the terminal environment before starting the server. On a packaged background service, `anduril up --no-web-checks` leaves building on after you use the button. See [Web checks](./cli.md#web-checks) to disable Factory for the service.

When Anduril shows a command starting with `anduril`, replace that word with `node apps/server/dist/bin.mjs` in this folder. Keep the rest of the command unchanged.

If Node can’t find `bin.mjs`, check that you’re in the Anduril folder and that the build succeeded. If Anduril says a server is already running, use its terminal or the pairing command above.

**Stop** the server by pressing **Ctrl+C** in its terminal. Wait for active work to finish first. **Start again** by opening a terminal in the Anduril folder and repeating the start command. You only need to rebuild when [updating the code](./updating.md).

The source steps were tested on macOS with Git, Node.js and Vite+ already installed. The tool installers, Windows and Linux steps, and agent sign-in were not tested in that walkthrough.

### Intel Macs

There is no standalone Intel Mac archive. Use the [source steps](#build-from-source) or join by invitation.

## Mobile app

Open the invitation in your phone’s browser or [connect to your own server](./remote-access.md). No Anduril phone app is published in the stores yet.

## When releases are available

Check [Anduril releases](https://github.com/ccdwyer/Anduril/releases) for a matching platform archive and `SHA256SUMS`. The [macOS and Linux installer](../../scripts/install.sh) expects a `.tar.gz` archive and the [Windows installer](../../scripts/install.ps1) expects a `.zip`. Both check the download against the published checksum.

The default channel is stable. Set `ANDURIL_CHANNEL=nightly` for published nightly builds or `ANDURIL_VERSION` to pin an exact version. To install someone else's build of Anduril, set `ANDURIL_REPOSITORY` to its GitHub repository, such as `owner/name`. Only use a repository you trust: the script checks the download against that repository's own checksums. Preview builds are for release testing. For an installed CLI, use `anduril update` to update it. See the [CLI reference](./cli.md).

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when T3 Code can't update that installation.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Anduril's readiness check, increase its probe deadline (in milliseconds) in the terminal that starts the server and restart it. For example, on macOS or Linux run the following command.

```bash
ANDURIL_CODEX_PROBE_TIMEOUT_MS=60000 ANDURIL_CLAUDE_PROBE_TIMEOUT_MS=60000 node apps/server/dist/bin.mjs serve
```

| Provider       | Environment variable                    |
| -------------- | --------------------------------------- |
| Codex          | `ANDURIL_CODEX_PROBE_TIMEOUT_MS`        |
| Claude         | `ANDURIL_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build     | `ANDURIL_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity    | `ANDURIL_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro           | `ANDURIL_KIRO_PROBE_TIMEOUT_MS`         |
| fx             | `ANDURIL_FX_PROBE_TIMEOUT_MS`           |
| Pi             | `ANDURIL_PI_PROBE_TIMEOUT_MS`           |
| Muse Code      | `ANDURIL_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode       | `ANDURIL_OPENCODE_PROBE_TIMEOUT_MS`     |
| GitHub Copilot | `ANDURIL_COPILOT_PROBE_TIMEOUT_MS`      |
| ACP Registry   | `ANDURIL_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Import projects and conversations

Open **Settings → Projects → Import projects and their threads** on the right environment, or **Settings → About → Welcome page → Open**. Choose **Review all** for Claude Code, Codex and Pi sessions active in the last 30 days. Enable Pi under **Add more agents** first. For your home, Downloads or temp directory, add the folder as a project first.

Repeat for more than 100 conversations or 4 GiB per project. Import skips duplicates and inactive sessions older than 30 days. It also skips sessions over 4 GiB, 100,000 records or 32 MiB of retained history. Imported threads keep the first prompt and recent messages (200 total), omitting attachments and tool activity. For an old V1 database, see [V1 recovery](./updating.md#recover-v1-threads).

## Next steps

- [User guide index](./README.md): overview of how Anduril works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Anduril](./updating.md): keep apps, servers, and providers up to date.
