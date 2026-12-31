# FAQ

## What do I pay for?

Anduril is free. Use your existing Claude Code subscription or another [provider account](./install.md#providers). You can connect over your own network without a relay. If you use a [self-hosted relay](../self-hosting.md), ask its operator about account limits.

## Can I add a bunch of accounts for one provider?

I don't think T3 Code is the right place to manage a pile of accounts. If we add an auto-switcher, we are risking TOS bans for our users.

A separate work account is fine. Setup for two: [Codex](./providers-codex.md#use-multiple-accounts) · [Claude](./providers-claude.md#multiple-accounts-and-presets). For a bigger pool, manage them outside T3 Code with a self-hosted proxy like [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). I walked through how I use 6 Claude subs and 3 Codex subs in [this video](https://www.youtube.com/watch?v=D8PikZ1KhUo), and wrote up the setup in [this guide](https://gist.github.com/t3dotgg/59a521d2ee8d70aaf90e280c175072af). Hand it to your agent and it will walk you through it. Early apologies if it gets you banned 💀 After you set up a hub, T3 Code can show its pooled limits under Usage. [Connect a hub](./usage.md#connect-a-cliproxyapi-hub)

## Can I use local models or an API key?

See [Claude routers](./providers-claude.md#openrouter-and-local-routers) and [text generation](./text-generation.md) for titles and summaries. Chat requires a configured agent.

## Where does my code go?

Your host runs the agent, which sends context to its provider. If your team configured [T3 Connect](../self-hosting.md), it routes remote sessions through a Cloudflare tunnel when a direct route isn't available. Your configured relay coordinates the link without proxying your sessions. Anduril sends no product usage events unless you configure a telemetry host and key. Check [telemetry and mobile diagnostics](./telemetry.md) separately.

## How do I use Anduril remotely or on my phone?

Keep the computer running your agents awake. Open a team invitation in any browser, including your phone's, or [pair over a LAN or private network](./remote-access.md#pair-over-a-lan-or-private-network). There is no Anduril app to download from a phone store yet.

## Does it work on Windows, Mac, and Linux?

You can [build Anduril from source](./install.md#build-from-source) on these systems or open an invitation in your browser.

## Why is my provider missing?

Check the CLI and sign-in on the host. Set its [Command](./install.md#providers) if the server uses a different `PATH`. For connection failures check [environment diagnostics](./t3-connect-troubleshooting.md).

## Open source licenses

Open **Settings → About → Legal → Open source licenses → View licenses** or **Settings → About Anduril → Open source licenses** on mobile. The [MIT license](https://github.com/ccdwyer/Anduril/blob/main/LICENSE) covers source code. Public forks need [their own branding](https://github.com/ccdwyer/Anduril/blob/main/TRADEMARK.md).
