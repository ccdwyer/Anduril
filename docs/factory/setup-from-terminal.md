# Set up Factory from a terminal

Use this page to set up a Factory project on a new machine without opening the Board. Every `anduril factory` command uses the same repository binding, verifier presets and recommended workflow as **Board → Project setup**, so the Board shows the result.

The commands talk to the Anduril server that is running on the same machine. They sign in as the machine's owner, so run them in your own terminal, as the user that runs Anduril. Agents cannot use them. Setup decides which checks judge an agent's work, so the server refuses setup changes from any agent, including Factory builders and verifiers, and the commands refuse to run in an agent's shell. Every change is recorded in the Factory audit log.

The commands recognize an agent's shell by the variables agent tools set in it: `T3CODE_THREAD_ID` (T3 Code, including a T3 Code thread outside Anduril), `ANDURIL_THREAD_ID`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `CODEX_THREAD_ID`. These are guard rails, not a security boundary: an agent that runs as your OS user can unset them. They keep a well-behaved agent from changing setup by accident.

## 1. Start the server with Factory on

From a release install:

```sh
ANDURIL_FACTORY=1 ANDURIL_FACTORY_VERIFIERS_ENABLED=1 anduril serve
```

From a checkout of the Anduril repository, install dependencies and build the web UI once, then start the server from source:

```sh
vp i
vp run --filter @t3tools/web build
ANDURIL_FACTORY=1 ANDURIL_FACTORY_VERIFIERS_ENABLED=1 node apps/server/src/bin.ts serve
```

The server serves the web UI from `apps/web/dist`. If you skip the build, it serves only its API and prints how to build the UI. Rebuild after you pull new web changes.

Web verification is on once verifiers are on. iOS needs `ANDURIL_FACTORY_IOS_VERIFIER=1` and a Mac. Android needs `ANDURIL_FACTORY_ANDROID_VERIFIER=1`. The [README](../../README.md) lists every Factory switch.

Leave the server running and use a second terminal for the steps below. When you run Anduril from source, replace `anduril` with `node apps/server/src/bin.ts`.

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

This confirms the project folder as the repository builds start from. Anduril detects the base branch and puts build worktrees in a `worktrees` folder next to the repository. To change any of these, pass:

- `--base-branch <branch>`: a local branch with at least one commit.
- `--worktree-root <folder>`: an absolute folder outside every Git checkout.
- `--repo <owner/name>`: the repository pull requests go to. It must match origin's push URL.

If the server administrator manages the binding with `ANDURIL_FACTORY_PROJECT_REPOS_JSON`, the command says so and changes nothing.

## 5. Add a verifier preset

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

## 6. Publish the recommended workflow

```sh
anduril factory workflow publish
```

This runs the recommended workflow in the sandbox and publishes it if the dry run passes, as **Publish recommended workflow** does on the Board. If it is already published, the command changes nothing. If a different version is published, or a draft is open in Designer, the command refuses. Change the workflow in Designer instead.

## 7. Check a head

```sh
anduril factory verify --ref main --criteria criteria.txt --wait
```

`--wait` exits with 1 when a check fails and 2 when verification is blocked.

## When a command fails

- **Factory is off on this server**: restart the server with `ANDURIL_FACTORY=1`.
- **No running Anduril server uses …**: start the server as in step 1. If it uses a different data folder, pass that folder with `--base-dir`.
- **This server has no ios verifier**: turn on that platform's switch and restart the server.
- **… cannot run inside an agent's shell**: run the command in your own terminal.
- **Only the anduril CLI, run by the machine's owner, can change Factory setup**: the server refused the session. Run the command as the user that runs the server, with a version of `anduril` that matches it.

Setting up from the terminal does not make anyone the project's owner on the Board. To use the Board and Team, claim ownership as described in [Set up a Factory team](team-setup.md#first-owner-on-a-new-server).
