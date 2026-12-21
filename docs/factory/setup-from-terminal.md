# Set up Factory from a terminal

For setup without commands, follow [Set up a Factory team](team-setup.md).

Use this page to set up a Factory project on a new machine without opening the Board. Every `anduril factory` command uses the same repository binding, verifier presets and recommended workflow as **Board → Project setup**, so the Board shows the result.

The commands talk to the Anduril server that is running on the same machine. They sign in as the machine's owner, so run them in your own terminal, as the user that runs Anduril. Agents cannot use them unless you give one a short-lived [setup grant](#let-an-agent-do-the-setup). Setup decides which checks judge an agent's work, so the server refuses setup changes from any agent, including Factory builders and verifiers, and the commands refuse to run in an agent's shell. Every change is recorded in the Factory audit log.

The commands recognize an agent's shell by the variables agent tools set in it: `T3CODE_THREAD_ID` (T3 Code, including a T3 Code thread outside Anduril), `ANDURIL_THREAD_ID`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `CODEX_THREAD_ID`. These are guard rails, not a security boundary: an agent that runs as your OS user can unset them. They keep a well-behaved agent from changing setup by accident.

## 1. Start the server with Factory on

On a running server, choose **Turn on and choose a folder** on the welcome page, or **Turn on building and web checks** in **Computer setup**. Wait for active agent turns to finish first. The server restarts by itself. On Windows, stop a terminal server and start it again with the same command. Leave the page open. Setup checks for the server automatically. If it keeps waiting, check the server address and choose **Check again**.

To do this entirely from a terminal, use `anduril up --web-checks` to save the choice for the background service or `anduril serve --web-checks` for a single foreground session. If the service uses a custom home, include its `--base-dir` on every command.

After you use the button, `anduril up --no-web-checks` leaves building on. To turn building off, open **Building and web checks are on** at the end of **Computer setup** and choose **Turn off building**. To keep Factory off whatever the button says, set `T3CODE_FACTORY=0` in [service.env](../user/background-service.md#configure-the-service-environment) and run `anduril service restart`. For a terminal server, set `ANDURIL_FACTORY=0` in its environment and restart it.

From a checkout of the Anduril repository, install dependencies and build the web UI once, then start the server from source:

```sh
vp i
vp run --filter @t3tools/web build
node apps/server/src/bin.ts serve --web-checks
```

The server serves the web UI from `apps/web/dist`. If you skip the build, it serves only its API and prints how to build the UI. Rebuild after you pull new web changes.

These commands allow web checks without installing a browser or authorizing paid builds. If needed, install the browser in **Computer setup**. Explicit server environment settings take precedence.

For phone checks, configure Factory and its verifiers separately. iOS needs `ANDURIL_FACTORY_IOS_VERIFIER=1` and a Mac. Android needs `ANDURIL_FACTORY_ANDROID_VERIFIER=1`. The [README](../../README.md) lists every Factory switch.

If you started the server in a terminal, leave it running and use a second terminal for the steps below. When you run Anduril from source, replace `anduril` with `node apps/server/src/bin.ts`.

## 2. Add the project

```sh
anduril project add ~/code/shop --title Shop
```

Every `anduril factory` command takes `--project`: a project id, or a path inside the project folder. It defaults to the current folder. The examples below run from inside `~/code/shop`.

## 3. See what is missing

```sh
anduril factory status
```

The status shows the repository, each verifier the server offers, and the workflow. Add `--json` to any command to get the full setup as JSON.

## 4. Confirm the repository

```sh
anduril factory repository bind
```

This confirms the project folder as the repository builds start from. The folder needs a commit: create one with Git, or use **Save a first version** on the Board. Anduril detects the base branch and puts build worktrees in a `worktrees` folder next to the repository. To change any of these, pass:

- `--base-branch <branch>`: a local branch with at least one commit.
- `--worktree-root <folder>`: an absolute folder outside every Git checkout.
- `--repo <owner/name>`: the repository pull requests go to. It must match origin's push URL.

If the server administrator manages the binding with `ANDURIL_FACTORY_PROJECT_REPOS_JSON`, the command says so and changes nothing.

## 5. Get the machine ready for mobile verification

Skip this step if you verify only on the web. iOS needs a Mac. A Linux machine can verify Android only.

```sh
anduril factory devices status
```

This lists what the machine has and what is missing: Xcode, simctl and an iOS runtime, and WebDriverAgent on a Mac; the Android SDK, adb, the emulator, avdmanager, Java and a system image everywhere. On Linux it also checks that `/dev/kvm` is usable, because the emulator needs hardware acceleration. Each missing item comes with the command that fixes it. Add `--json` for a script.

### macOS: iOS and Android

```sh
anduril factory devices provision --platform ios
anduril factory devices wda build
anduril factory devices provision --platform android
```

- `provision --platform ios` creates a simulator named `anduril-verify-ios` on the newest installed iOS runtime and the newest iPhone it offers, and boots it. Pass `--runtime 27.0` or `--device-type "iPhone 17 Pro"` to choose.
- `wda build` downloads the [appium-ios](https://github.com/appium/appium-ios) repository and builds its WebDriverAgent for the simulator. Pass `--source <folder>` to build a checkout you already have. Anduril downloads its copy once and builds it with the Xcode that `xcode-select -p` names, ignoring `DEVELOPER_DIR`. The build is kept in Anduril's cache and reused until the checkout's commit or Xcode changes. To move to a newer WebDriverAgent, delete the `appium-ios` folder in Anduril's cache and run `wda build` again; if that copy was changed after the download, `wda build` refuses and says the same. You do not start WebDriverAgent yourself: the iOS verifier starts it on Anduril's simulator when it needs it.

### Linux: Android only

Install the Android command-line tools in `~/Android/Sdk` (or set `ANDROID_HOME`), with Java 17 or newer, then:

```sh
anduril factory devices status
anduril factory devices provision --platform android --install-image "system-images;android-36;google_apis;x86_64"
```

`--install-image` runs `sdkmanager` and accepts its licenses. Without it, nothing is downloaded: the command names the image to install and stops. If a system image is installed already, leave the flag out.

### What provisioning does

- `provision --platform android` creates an emulator named `anduril-verify-android` from the newest installed system image (or `--image <id>`), starts it with no window, and waits for it to boot.
- Running `provision` again reuses the device, and starts it again if it stopped. It never makes a second one.
- Anduril records the devices it creates in its data folder. It never changes a device it did not create. If a device with its name already exists and Anduril did not make it, the command stops and says so.
- Long downloads and builds show progress. Press Ctrl-C to stop them: a partial download or build is deleted, and a device that was booting is stopped. A device already created stays recorded, so `remove` deletes it.
- Only one device command changes devices at a time. One started meanwhile stops at once and says so.
- `anduril factory devices remove` stops and deletes the devices Anduril created, and any WebDriverAgent it started. Add `--platform ios` or `--platform android` to remove just one.

Provisioning prints the device's UDID or serial and the preset fields that name it. Put those fields in the preset in the next step. If the project already has a preset for that platform, add `--update-preset` to `provision` to write them in for you. Like `verifier update`, that needs the running server, and in an agent's shell a grant with the `verifier` scope as well as `devices`.

The devices and WebDriverAgent decide what the iOS and Android verifiers see, so in an agent's shell `provision`, `remove` and `wda build` run only under a setup grant with the `devices` scope (see [Let an agent do the setup](#let-an-agent-do-the-setup)). The running server checks the grant and records each use when the command starts. A command still running when the grant expires is stopped and cleaned up as Ctrl-C does. A revocation is not noticed until the next command. `provision --update-preset` changes the preset, so it also needs the `verifier` scope, which the server checks before any device is made. Under a grant, `wda build` builds only Anduril's own clone of appium-ios, never a `--source` folder, and the Android commands use the SDK Anduril recorded or the standard one and the system's Java, ignoring `ANDROID_HOME` and `JAVA_HOME`. `status` runs anywhere.

## 6. Add a verifier preset

Write the preset as a JSON file. Its `platform` field (`web`, `ios` or `android`) picks the verifier. [Portable verifier presets](b2/presets/README.md) describes every field and includes examples.

```sh
anduril factory verifier add --preset web.preset.json
anduril factory verifier list
```

`add` refuses if the project already has a preset for that platform. To replace one, use `update`. Both take `--preset -` to read the preset from stdin, and `--off` to save the preset with the verifier turned off.

```sh
anduril factory verifier update --preset web.preset.json
```

### Bind the verifier's secrets

A preset that signs in to the app, injects a session or reads a private registry needs secrets. Their values never pass through Anduril's CLI, Board or database. Each secret lives in a variable in the server's environment, named for the project, and the project's binding names that variable.

```sh
anduril factory verifier secrets set --platform ios --name SIGN_IN_PASSWORD
```

This binds the secret and prints the exact variable to set, such as `FACTORY_SECRET_SHOP_1A2B3C4D__SIGN_IN_PASSWORD`. Set it where you start the server, then restart the server. `--name` takes only a secret the verifier declares, and the binding can only name this project's own variable.

```sh
anduril factory verifier secrets list
anduril factory verifier secrets unset --platform ios --name SIGN_IN_PASSWORD
```

`list` shows each declared secret as bound and set on the server, bound but not set, or not bound, with its variable. The Board's verifier settings show the same. `unset` removes the binding and leaves the variable alone.

## 7. Publish the recommended workflow

```sh
anduril factory workflow publish
```

This runs the recommended workflow in the sandbox and publishes it if the dry run passes, as **Publish recommended workflow** does on the Board. If it is already published, the command changes nothing. If a different version is published, or a draft is open in Designer, the command refuses. Change the workflow in Designer instead.

## 8. Check a head

```sh
anduril factory verify --ref main --criteria criteria.txt --wait
```

`--wait` exits with 1 when a check fails and 2 when verification is blocked.

## Repeat a project check

For a library, tool or service, open **Run the project checks yourself** on the Board and choose **Copy commands**. Paste the commands into a terminal on the computer running Anduril. Each `anduril factory try-check` command includes the project folder, the original revision, the build revision and the script to run. If the checkout has changed, refresh the Board and copy the commands again.

Setup can download packages. The check runs AI-written code in a disposable copy with network access blocked. If the sandbox is unavailable, the check stops.

## Let an agent do the setup

To let a setup agent run these commands for a while, give it a setup grant from your own terminal:

```sh
anduril factory grant-setup --minutes 30 --thread <thread-id> --scope verifier,secrets
```

The agent can then run the setup commands the grant covers until it expires. Nothing passes through chat: the grant is a key in a file in the server's data folder that only your OS user can read, and the commands in the agent's shell use it to sign each request. The command prints the grant id, its scopes and when it expires, never the key.

- `--scope` lists what the agent may change: `bind` (the repository), `verifier` (presets), `secrets` (secret bindings), `publish` (the recommended workflow) and `devices` (`anduril factory devices provision`, `remove` and `wda build`). Reading the setup is always allowed. Give a comma-separated list, or repeat the flag. A preset with bound secrets decides where those secrets are used, so changing it needs `secrets` as well as `verifier`.
- `--minutes` is how long the grant lasts, at most 120.
- `--thread` limits the grant to one Anduril thread. Without it, the first Anduril thread to use the grant gets it. Agents outside Anduril threads share a single claim, so give them a grant only while one such agent runs.

A grant works for one thread only, and a new grant replaces the one in force. An agent cannot create, extend or revoke a grant, and threads that Factory runs (builders, verifiers, the PM, workflow steps and subagents) are refused even with one. Every use is recorded in the Factory audit log with the grant id and the thread, before the change runs. Each setup change checks the grant again just before it saves anything. A change still running when the grant expires or is revoked is stopped, and the audit log says whether it was saved first. Device commands are the exception: they run on your machine, not in the server, so the grant is checked once when one starts. Expiry still stops it, but a revocation reaches only the next one. Like the shell markers, a grant is a guard rail: the key file and the thread id are readable and settable by anything that runs as your OS user.

To end a grant early:

```sh
anduril factory grant-setup --revoke
```

## Review builder lessons

Factory proposes lessons for its builders from failures that a later run fixed. There are two kinds. One is a verifier check that failed on one head and passed on a later head of the same request. The other is a pull request that reviewers asked to change and then accepted. A lesson is proposed once the same failure was fixed in two separate requests. It reaches builders only after a project owner approves it.

The Board is the preferred place to decide. Project owners see a **Lessons** tab in the Factory workspace with every lesson, its evidence runs and its history. There the server takes the owner from your Board session instead of a typed `--owner`, so one owner cannot decide as another and nobody can approve a lesson they proposed. The CLI below is still available:

```sh
anduril factory lessons list --owner <your-actor-id>
anduril factory lessons approve --owner <your-actor-id> --lesson <lesson-id> --note "Seen on two tickets."
```

`reject` turns down a proposed lesson, and `withdraw` stops an approved one. You cannot approve a lesson you proposed. The CLI has no sign-in, so the server takes `--owner` as given and records each decision in the audit log as self-declared through the local CLI. The server still checks that the id belongs to an owner of the project.

These commands refuse to run in an agent's shell. That check only keeps honest agents out, because an agent running as your user can hide its shell. What actually protects these commands is that the server accepts only your own CLI session and requires the owner role. No setup grant covers them.

Every 6 hours, Factory proposes the lessons that are ready. It also checks whether the failure an approved lesson targets keeps coming back in runs that were shown that lesson. If the failure returns in two separate requests, Factory flags the lesson and sends an alert through the project's "Failed or over budget" notification rules. A flagged lesson keeps reaching builders until you withdraw it. Otherwise a builder could fail on purpose to get rid of a lesson that constrains it. `list` shows flagged lessons with the reason. Approve one again to clear the flag, or withdraw it.

`ANDURIL_FACTORY_LESSON_REGRESSION_CHECK_HOURS` changes the interval. The shortest interval is 15 minutes, and `0` turns the pass off.

## When a command fails

- **Factory is off on this server**: restart the server with `ANDURIL_FACTORY=1`.
- **No running Anduril server uses …**: start the server as in step 1. If it uses a different data folder, pass that folder with `--base-dir`.
- **This server has no ios verifier**: turn on that platform's switch and restart the server.
- **… cannot run inside an agent's shell**: run the command in your own terminal, or give the agent a setup grant.
- **This setup grant has expired** or **was revoked**: run `grant-setup` again. A grant cannot be renewed.
- **… already used this setup grant**: each grant works for one thread, and agents outside Anduril threads share one claim. Give the other agent its own grant.
- **… has bound secrets, and its preset decides where they are used**: issue a grant with `--scope verifier,secrets`.
- **This setup grant does not include the … scope**: issue a new grant with that scope.
- **Only the anduril CLI, run by the machine's owner, can change Factory setup**: the server refused the session. Run the command as the user that runs the server, with a version of `anduril` that matches it.

Setting up from the terminal does not make anyone the project's owner on the Board. To use the Board and Team, claim ownership as described in [Set up a Factory team](team-setup.md#first-owner-on-a-new-server).
