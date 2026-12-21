# Set up a Factory team

## Choose a coordinator

Choose one computer to coordinate requests. Keep it awake with Anduril open. People who only request changes need a browser and a connection to the coordinator. Install the desktop app on every computer that will do coding work. You can invite people before turning on builds.

If this computer will also run Factory builds, use a Mac or a Linux computer. Factory can’t build on Windows yet.

1. Open Anduril. Under **Set up a team project**, click **Choose folder**. Select the folder for your shared Board. This can be a code project or a dedicated folder if all the code lives on other computers. If your team keeps it on GitHub, you can use **File → Clone Repository** in GitHub Desktop to get a local copy first.
2. In **Computer setup**, choose **Continue to ownership** if offered. Check the project name on the Board. Click **Become the first owner of this project** if prompted. The first owner administers all projects on this computer. If you’re setting up builds, confirm the repository. If the folder has no Git history yet, the Board can [save a first version](#connect-the-repository) for you. The Board then shows the next step, and **Computer setup** opens again if this computer still needs something. From then on, Anduril opens on this Board until the project has its first chat.
3. Click **Invite a teammate → New computer**. In the desktop app, if asked, select **Enable network access** and confirm the restart. Reopen **Invite a teammate** if needed. In a browser, if you only see **Invitation ID**, check [which address you opened](#invite-from-a-browser).
4. Choose a role and how long it should last. To let someone request changes, choose **Project manager** and leave **Can submit work to this project** checked.
5. Select **Create invitation → Copy invitation**. Send the link privately to one person who is ready to join. Make a fresh link for each browser.

**Only invite people you trust with this computer.** Anyone holding the link can connect, read chats and run agents across the computer’s projects as soon as they select **Review invitation**. The role controls their access inside Factory. The desktop network link uses unencrypted HTTP. Keep it on a trusted private network.

### Invite from a browser

An address starting with `localhost` or `127.0.0.1` works only on this computer. Open the Board at the server’s private network or HTTPS address. If your team uses single sign-on, [invite someone already connected](#invite-someone-already-connected) instead.

If you started the server in a terminal and need to enable access on a trusted private network, wait for builds to finish and stop it with **Ctrl+C**. Add `--lan` to the same start command, keeping your check flags and data folder. For the [source install](../user/install.md), run `node apps/server/dist/bin.mjs serve --web-checks --lan`. With the installed command, run `anduril serve --web-checks --lan`. This makes the server reachable on your network over unencrypted HTTP.

If the new address asks you to sign in again as the existing owner, [recover owner access](#recover-owner-access-after-losing-a-browser) and open the link marked **On your trusted network** yourself. Return to **Invite a teammate**. Share only the invitation you create there.

## Join from another computer

1. Open your private link in the browser you plan to use. Check the sender and the computer shown, then click **Review invitation**.
2. Check the project and role, enter your name and click **Accept invitation**. Finish both steps within five minutes of the owner creating the link.
3. Select **Open Factory workspace**. Bookmark the Board to come back. The invitation works once.

If the page won’t open, check that the first computer is awake, Anduril is open and both computers are on the same network. If the link expired, ask for a new one. If your browser is already connected or your organization uses single sign-on, follow [the sign-in steps below](#invite-someone-already-connected).

To stop an invitation, use **Pending invitations → Revoke invitation**. After someone joins, remove them in **Team → Role Policies** and check connected devices under **Settings → Sharing & access**. Revoke any remaining connection there. You can also turn off network access there.

## Connect the computers that will do the work

Computers you add under **Connections → Workers** to build or run checks must be Macs or Linux computers. Windows PCs can’t run Factory work yet. People can still use Factory from a browser on Windows.

Keep invitations for people separate from links for computers. Only link computers that you trust each other to use. A computer link lets agents on the coordinator access the linked environment under the permissions you choose. The project checkboxes below limit what Team requests will send over that link.

**On each computer that holds code**

1. Open Anduril and choose **Add project**. Select a local copy of the project with saved Git history. **Computer setup** opens. You can return from the Board or **Settings → Sharing & access → Computer setup** as the computer administrator.
2. If you see **Install Git**, select it. Finish the installer on that computer. Use **Get Git** if it doesn’t open. If the project needs another tool, follow its download link. Return to Anduril and choose **Check again**. If a new tool still isn’t found, reopen Anduril.
3. For a project you trust, choose **Install dependencies** or **Use installed packages**. This lets Anduril copy the packages into each new agent’s working folder on this computer. **Stop copying packages** turns this off and leaves existing folders alone.
4. Under **Agents**, pick one your team uses. Choose **Install** if needed, then **Sign in** and follow the account prompts. Signing in to the Board and signing in to an agent are separate steps. Choose **Refresh** if the agent status hasn’t changed.
5. Look for **This computer is ready for this project**. Choose **Done**. Repeat for each project this computer can edit. Keep Anduril open and the computer awake.

Keep project copies up to date. Agents start from the computer’s current saved commit. If the project’s package list changes, save the changes in Git and repeat **Computer setup**. Until you do, **Computer setup** asks you to save them and Team requests skip that copy. If Git ignores a package file, such as an `.npmrc` with a private token, agents’ copies won’t have it. Team requests skip that copy too. Ask the project owner how to set up the project, and don’t add the file to Git. Your own chats still start, with a warning that the packages were not copied. A ready status checks the tools, packages and agent. Run the project’s tests to confirm it builds.

Automatic installation covers supported npm, pnpm, Yarn and Bun projects and simple Python requirements with prebuilt packages. JavaScript install scripts are skipped. Python setup creates a separate environment and leaves existing ones alone. In an agent’s copy, some command shortcuts may be left out. Use `python -m pip` there instead of `pip`. If setup flags conflicting files, an unsupported project or a missing tool without a graphical installer, ask the project owner for help. A flagged project stays unavailable for Team requests on that computer.

**Link each additional computer**

1. Open **Settings → Sharing & access**. Use an HTTPS connection the coordinator can reach. If your team uses Tailscale, sign into the same private network and select **Setup** by Tailscale HTTPS if prompted. A plain network link for a browser may be refused when linking computers.
2. Under **Authorized clients**, select **Create link**. Open **Share** if needed. Choose the HTTPS address under **Reach this machine via** and **Copy link**. Transfer it privately to the coordinator. Skip this link for the coordinator itself.

**Back on the coordinator**

1. On the Team tab, open **Team request → Team projects → Link a computer**. Choose the computer if listed. Otherwise choose **Another address…** if shown and paste the entire link into **Address**. Verify the destination, keep the default approval setting or allow edits, then link. Read-only connections cannot run agents. Repeat for each computer.
2. Check the computers allowed to edit each project. Add a short description of what the project handles, such as “invoices and payment history.” Select **Save**. People allowed to submit work here can request changes in every selected project.
3. Open **Board → Project setup → Show all → Build switch** and turn it on when ready. Model calls and agent work may incur charges.

Anduril groups copies with the same recognized Git repository and subfolder. Identical names alone do not group folders. The coordinator offers its own Board project and the projects on linked computers. Leave the Board folder unchecked if it holds no code. To stop sending new work to a computer, uncheck it and save. A computer where Factory is frozen or draining shows as **Unavailable** and starts no Team tasks until Factory is resumed there. The same goes for a project that has an owner on that computer while builds are off there. Update Anduril on every linked computer: an older version still starts this work while Factory is frozen there. To remove the connection, revoke the coordinator under **Authorized clients** on the linked computer. Link again if access expires.

## Ask for a change across projects

1. Open **Team request** on the Team tab. Enter a goal like “Show unpaid invoices on the account page.” Select **Suggest projects**. Anduril uses project names and descriptions to propose assignments. If the planning model is unavailable it uses word matches. Check for missing projects.
2. Review the assignments. Add or remove projects and adjust the instructions if needed. Select **Start agents** once. If the website is on two computers and billing is only on one, Anduril can reserve that one for billing and send the website work to the other.
3. Open **Team → Team request → Progress** to check each result. Use **Open chat** to review the work or answer approval prompts. **Stop agents** requests a stop. If Anduril can’t confirm that a request started, it keeps that request. Check **Progress** or select **Retry**, which won’t start it twice. You can write a new request once Anduril knows what happened, usually within a few minutes. **Unconfirmed** means Anduril lost contact with the agent, for example because its computer is asleep. The agent may still be running. If **Open chat** is shown, Anduril keeps checking and you can still select **Stop agents**. Otherwise check the computer before submitting another request. **Not started** means that agent did no work, because Anduril restarted before it began or its computer refused it.

Each agent receives the common request and assignments. It edits a separate working copy on its computer. Review the changes together and test how they work together before publishing them. These are regular agent chats using each computer’s own account. Factory workflow budgets, pull request automation and merge checks do not apply to these chats.

## Get ready for builds on a single project

On the first computer, follow **Board → Project setup** one step at a time. Use **Show all** to see every check. If Anduril recognizes your web project, **Use this folder and check builds** saves the detected settings. Sign in to a supported AI agent, choose a model, and turn on builds only when you’re ready for agents to edit code and incur charges.

The first computer needs Git, a saved version of the project, the tools the project uses to build, and a compatible browser for web checks. Anduril can use an installed Chrome or Edge. No additional worker computer is needed. See [Check project setup](#check-project-setup) for advanced options.

## Managed servers and existing connections

For an existing connection, an invitation tied to the recipient’s ID adds project membership. Review the environment permissions granted by that connection separately. Expiring a Factory role does not disconnect the device, revoke terminal permissions, or isolate the host OS. Use separate environments for people who should not share a host.

Select **Add project → Local folder** and confirm the folder on the server, or open a new chat in an existing project. Select **Open Factory workspace** below the project name or in an existing chat’s sign-in prompt. Sign in with SSO. You can use **Back to chat** after signing in. Only the initial owner configured by the server administrator can select **Become owner of this project** on the Board, in Team or directly in Designer. Check the project name before confirming. Ownership lets you manage members and project settings. Signing in alone does not assign a role. Once the project has an owner, ask that owner to invite you.

### First owner on a standalone server

On a server without an identity provider and without a configured initial owner, open Anduril from the link the server prints when it starts, then select **Continue to ownership** in **Computer setup** or open the project Board. Choose **Become the first owner of this project**. You become the project’s owner and an administrator of the server who can manage every project on it. This works only in a browser signed in with a link made on the server’s computer, only while Factory has no members, and only once. That browser stays eligible after a server restart on the same data directory, because whoever holds such a link already administers the machine. Afterwards, on another project without an owner, the same browser offers **Become owner of this project**. Other browsers wait for an invitation.

The startup link works once and expires after a few minutes. If it has expired, or the server runs as a background service and printed no link, run `anduril pair --first-owner` on the server’s computer and open the link it prints. That link also works once and lasts 5 minutes. The command refuses, and says why, when Factory is off, already has an owner, uses an identity provider, or names its first owner in `ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT`. Once someone becomes the first owner, any other unopened first-owner links stop working, and other browsers that signed in with the startup link or a first-owner link are signed out. They can pair again with an ordinary link. The desktop app and the `anduril` command stay signed in. A plain `anduril pair` always makes an ordinary device link.

To name the first owner in advance instead, the server administrator sets `ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT` to one person’s sign-in subject and restarts the server. With an identity provider, that is the person’s subject at the provider. A shared sign-in such as `administrative-bootstrap` is refused, and the Board says so.

If you’re a global operator assigning the first owner to someone else, follow **Team** or **Role Policies** in the ownership notice. Select **owner**, review the member and their new permissions, then select **Grant owner**. Opening the link leaves permissions unchanged.

### Recover owner access after losing a browser

If this is your own standalone server and you cleared your cookies or lost a device, keep Anduril running. On the server’s computer, open your own terminal as the user who runs Anduril.

1. From the source folder, run `node apps/server/dist/bin.mjs pair --recover-owner`. With the installed command, run `anduril pair --recover-owner`. If you started the server with `--base-dir`, include the same option and folder. If there are several owners, choose your name. Check the name and type `RECOVER`.
2. Open the private link in the browser you want to use within five minutes. Only the newest link works. Anyone with the link can take over your access, so keep it out of chats and screenshots.
3. Check the name on the page before confirming. This replaces the current browser’s sign-in and signs out your previous session. Opening the page alone changes nothing. Your projects, permissions, history and previous approvals stay with you. Other owners can see the recovery in the role audit.

If this browser belongs to someone else, use a private window or a different browser. Ask for new copies of any pending invitations you received, using your new invitation ID. Set up notifications again on the new device. Choose the address you normally use. All the addresses share one use. If the server already publishes through Tailscale Serve, its verified HTTPS address appears automatically. If only a local address appears and you use Tailscale, run `anduril pair --recover-owner --tailscale` to publish this server on your tailnet and get a fresh link.

If the command is unknown or the server doesn’t support recovery, update both and restart the server. If your server uses an identity provider or a configured initial owner, sign in that way. Recovery requires a saved session record for the owner.

An agent’s shell cannot run the command, even with a setup grant. This check stops an AI agent from using the command accidentally or on request. A program running as the server’s operating system user can still edit the database directly. Protect that account.

### Invite someone already connected

1. Connect both clients to the same environment using separate sign-ins. Both connections need permission to operate. If either is read-only, ask the server administrator for that permission before exchanging an invitation. The recipient selects **Join a Factory project** from the workspace access message or **Settings → Access**, then selects **Copy my invitation ID**, which copies the ID and keeps it on screen. Send the ID to the project owner. For a session-bound identity, use the same sign-in throughout.
2. The owner opens the project’s **Team** tab, then **Project access → Invite a teammate**. Choose **Already connected** if offered. Verify the ID, choose a role and duration, and review the saved permissions shown for that role in the invitation. For **Project manager**, review **Can submit work to this project**. Clear it to skip the individual grant. If the PM role already includes **Manage intake**, clearing the box leaves that permission in place. Select **Create invitation**, then **Copy invitation** and send the link or code privately to the intended recipient. If you notice a mistake, select **Revoke invitation** beside the link. **Hide invitation** leaves the link active. You can revoke it later under **Pending invitations**. If the browser blocks copying, copy the selected text manually. The link expires after 24 hours and works once. No email is sent automatically.
3. The recipient reviews the project, role, submission access and duration in **Settings → Access** and accepts. Select **Open Factory workspace** on the receipt to go to the project’s Board. If acceptance is unconfirmed, use that same link to check whether you already have access before retrying. For a temporary role, the membership clock starts when the recipient accepts. In **Team**, the end time appears beside the temporary role in **Members** and in its **Role Policies** access review. Repeating a grant for the same active role keeps the original end time. To keep someone on with no end date, select **Review** next to them in **Team → Role Policies**, then **Make <role> permanent**; this works only while the temporary role is still active and leaves their submission access unchanged. To replace temporary access with a new term, revoke that role and grant it again. If the recipient already has that role, the link opens their existing workspace and leaves their permissions and expiry unchanged. The owner can change their access in Team. If the invitation is unavailable, check the machine and sign-in, then ask the owner for a new link and review it again.
4. To remove someone, select **Remove** next to them in **Team → Role Policies** and confirm. This removes all their project roles and cancels their pending invitations to the project. To change their role instead, select **Change role** and choose one role; it replaces their current roles in one step. Review global operator rights separately. Revoke the underlying device separately in **Settings → Access** if it should no longer connect.

## Check project setup

Open **Board → Project setup**. The count includes the required checks for a verified web preview. Pull request settings are optional. You can review what’s missing without running a build. The checklist updates as you work. It checks your own provider assignment and shows the published workflow version, project owner and who can submit work.

A project owner chooses the AI model new builds use under **Default model**, then selects **Use this model**. Factory can budget only models it has a price for, so the others show **(no price yet)** and can't be chosen. The project's choice wins over any default set on the server.

Builds start switched off. When they are on, AI agents run and edit code in this project's working copies, and checks run on them. Two people decide: a server administrator allows builds on the server, and a project owner switches them on for the project under **Build switch**. If you are both, one click does both. Until the server allows builds, a project owner sees **Ask a server administrator to allow builds on this server.** Each change takes effect at once and is audited: a project's switch in that project's audit log, and the server's permission in the server-wide audit log.

Turning builds off stops new builds and checks, and refuses further messages from people, agents and scheduled tasks in chats that belong to this project's Factory work. A chat's or a workflow's first turn still runs. Each workflow step that opens its own chat counts as a new chat, so such a workflow keeps starting paid turns while builds are off; a freeze stops it from starting more. A refused scheduled task shows the reason and tries again at its next time. If it was set to run only once, use **Run now** after builds are back on. A scheduled task that opens a new chat each time keeps running while builds are off; turn the task off or freeze Factory to stop it. Work still waiting to start is cancelled. Work that already started may finish, and its build then stops and says builds are off.

While Factory is frozen, scheduled tasks don't start on their own. What happens to a message depends on its chat:

- **Chats opened before Factory was turned on, or while it was draining or frozen:** messages that nobody typed, such as those from agents and background work, wait in the chat. Messages you type are sent.
- **All other chats belong to Factory work:** new messages are refused, including the ones you type. Messages that were already waiting stay in the queue.

Once the freeze is over, select **Resume** in the chat to send what waits there. If a scheduled task's message waits, **Settings → Scheduled tasks** shows it too, and **Resume queue** there sends everything waiting in that chat.

A server administrator can instead set `ANDURIL_FACTORY_EXECUTION_ENABLED`. `1` turns builds on for every project and any other value turns them off; nobody can change that from the Board. Remove the setting to go back to the switches: the ones already saved apply again. While a project has no owner, neither the switches nor this setting stops the messages you type in your own chats there, or messages from agents and scheduled tasks. A freeze does.

Use **Designer** for the default workflow. If the workflow needs a web preset, turn on the browser check on the Board first. Ask the server administrator to resolve any disabled server settings.

On one machine, local build capacity counts as ready before the first build: the local worker registers itself with free build slots when a build first needs it. You don’t need to add a worker. **Waiting for a build slot** means all slots are busy. Refresh after a build finishes. Select **New request** on the Board to draft a request without sending a provider message. You can write it before setup is finished. The build waits until the required checks are complete. If submission access is missing, **Someone can submit work** names the owner to ask and links to **Team → Role Policies**. To add a separate worker for remote checks, follow **Workers for remote checks** to Connections.

## Connect the repository

In **Board → Project setup → Project folder and branch**, review the detected project folder, base branch and worktree directory. Select **Use this repository** to confirm.

If the folder has no Git history yet, choose **Save a first version**. Anduril lists the files, and nothing is saved until you confirm the list. Files that may hold a password start unticked, and files larger than 10 MB cannot be saved this way. The ones that are not saved stay out of later versions too, because Git ignores them on this computer. Anduril cannot see a password inside a compressed file, such as a ZIP or a PDF. If your own `.gitignore` names such a file with a `!` line, that line wins. A folder inside a larger Git project is refused: use the folder of the whole project.

Adding a folder alone leaves the repository check open. Choose a local branch with at least one commit. A tag with the same name cannot replace the branch. If the repository has an origin, check that it has one push URL matching the saved repository. Factory builds from the base branch as origin has it, and refuses to start while the server checkout has unpushed commits on that branch. A project without a remote can build locally. Ask the server administrator to change a server-managed binding.

## Give a PM submission access

From **Board → Project setup**, select **Review PM submission access** or open **Team → Role Policies**. Choose **pm**, then **Review** next to a project member. For a registered person outside the roster, enter their actor ID and verify it before granting access. **Can submit work to this project** is checked for a new PM. Clear it for someone who should only prepare a brief, then select **Grant pm**. This decision applies to that person in this project. Existing members keep their grants.

A PM needs **Read requests**, **Steer work** and **Approve decisions** to start a request from a project chat. If Team warns that any are missing, check **Role Policies** and the person’s other roles before granting submission access. A PM with request access but no submission access can still draft a brief. The Board and the project chat show who can grant access before the PM starts writing. If **New request** is unavailable because of a missing role permission, follow **Team → Role Policies** to see which role needs attention.

To change an existing PM’s submission access, select **Review**, change the checkbox and select **Save submission access**. If another owner changes the role or grant while you’re editing, select **Review** to check the new permissions before continuing. Check their other roles as well. Anyone with **Manage intake** can already submit work. Removing the PM role removes the individual submission grant.

## Turn on the browser check

The browser check builds each change and opens it in a browser before anyone reviews it. On the project’s **Board**, open **Project setup → Browser check**. A project owner can review the detected web preset and build command and select **Turn on the browser check**. This saves the configuration without starting a build. Other connected Boards update automatically.

For a disabled preset, select **Turn on the browser check** to reuse the saved settings. If the preset needs review, check its version, permissions and saved build command, then select **Approve and enable**. Custom commands are labeled without displaying their arguments. A teammate can send the owner the review link on the same row.

For an invalid preset, select **Repair web preset**, check the suggested build command, preview URL or both, then select **Save and enable**. Repairing these fields keeps your other settings. If the entire preset needs replacement, the Board warns you before resetting it to the standard web preset without login.

A website needs one of these at the top of the project, committed to Git:

- A `package.json` with a `build` script, or a `build.mjs` file. Factory runs it and opens what it produces.
- An `index.html` that works as it is, without a build step and without a program on the web server. Factory opens the files exactly as they are committed. The setup step names files it leaves out because they aren’t web files, such as documents. Names that start with a dot are always left out. The page being checked can read every other web file of the project, including JSON, text and PDF files.

Write these names in small letters. `Index.html` or `Package.json` works on some computers and not on others, so setup asks you to rename it.

If neither is there, **Browser check** says what is missing. Commit the change, then select **Refresh**. If a website without a build step stops working that way, **Browser check** says why. If it gets a build script, a project owner switches to it there, and can switch back under **Change browser check settings**.

The browser check loads styles, fonts, images and scripts from other sites, and fails if one of them can’t be loaded. **Open this build** has no internet, so they are missing there. Keep such files in the project if the page needs them.

With a build script and a `package-lock.json`, the suggested command installs locked dependencies before building. If the server has the browser check turned off, its administrator must set `ANDURIL_FACTORY_VERIFIERS_ENABLED=1` and remove `ANDURIL_FACTORY_WEB_VERIFIER=0`, then restart the server. Enabling the server feature alone does not configure a project.

## Coordinate work

Open **Team workspace** on a request or current run. People with the workspace open and visible appear in project activity. Handoffs and mentions appear in **Team → My requests**. The assignment is for human coordination and leaves execution authority and billing unchanged. Shared notes and assignments use revision checks. A conflicting save leaves the draft available for review. Save drafts before closing the workspace. Private notes are scoped to a member on the server and are readable by anyone with direct database access.

When a request is queued from a chat, the chat takes the first line of the request as its name, and the builder's chat is called **Build:** and that line. Everyone who can see the project's chats sees the name in their chat list, and so does a guest you share the chat with. Passwords and keys that Factory recognizes are replaced in the name, as they are in the builder's chat. Rename the chat first to choose your own name. A chat keeps the name of its first request. The Board, **Needs you** and notifications on your own devices show the request's first line too, also when the chat has another name. Open a ticket on the Board to read its full text. In the list on the web, desktop and phone, **Needs you** marks the chat only for a person who can act on the request, and goes away once it's answered.

For live viewing, follow the [sharing guide](lv/live-viewing-runbook.md). Removing a viewer from a share ends that session. Revoke run access to prevent future viewing.

Builders read the repository's `AGENTS.md` and `CLAUDE.md` files, nested ones included, as they were in the commit the work started from. Changes a builder makes to them apply only to later requests. Builders also see the project's recorded decisions that the requester is allowed to read, unless decision memory is turned off for the project.

When three versions of a request have drawn review, CI or verifier findings, Factory stops starting builder turns for it and the run stops with that reason. Rethink the approach, or revise the request, which starts a new count. A server administrator can change the limit with `ANDURIL_FACTORY_MAX_REPAIR_ROUNDS`.

## Guard checks and long turns

Factory will not merge a change that loosens a check baseline by itself. That covers new skipped tests or suppressed lint and type errors, lowered coverage or other thresholds, and new entries in a known-failures list. It opens the pull request, lists what it found under **Needs a person to merge**, and leaves the merge to a person on GitHub. Name the files that decide what gets checked, such as CI workflows and check configs, in `ANDURIL_FACTORY_POLICY_PATHS`. Name allow-list files, where an added line allows one more failure, in `ANDURIL_FACTORY_BASELINE_PATHS`. Both take comma-separated globs, for example `.github/workflows/**,checks.config.json`. The test quarantine file, `.anduril/test-quarantine.json`, always counts as a policy file, so adding or extending a quarantine entry also waits for a person. With neither variable set, Factory still flags that file, along with skips, suppressions and loosened thresholds.

Factory also watches each turn of a Factory run. A turn that runs the same tool call with the same result 10 times in a row, makes 400 tool calls, or spends about 5 million tokens raises an operator alert through the project's "blocked" notification rules. Each run alerts once, and once more if it trips again; after that the alerts are only recorded. By default the turn keeps running. Set `ANDURIL_FACTORY_TURN_LIMIT=enforce` to stop such turns as well, or `off` to turn the check off. `ANDURIL_FACTORY_TURN_MAX_REPEATED_TOOL_CALLS`, `ANDURIL_FACTORY_TURN_MAX_TOOL_CALLS` and `ANDURIL_FACTORY_TURN_MAX_TOKENS` change the limits. Cached input counts as a tenth of a token. Restart the server after changing any of these settings.

## Configure model accounts

New setup conversations use the member’s choice, then the shared project choice, then the server-wide organization choice, then existing project settings. Only a global operator can set the organization choice. These preferences select configured models and do not create provider accounts.

To restrict metered workflow execution, provision separate authenticated provider instances and set the server environment variable `ANDURIL_FACTORY_MEMBER_PROVIDERS` to a JSON array. Each mapping needs a unique instance ID. For example, a two-person test project could use this value.

```json
[
  {
    "projectId": "demo",
    "actorId": "alice",
    "providerFamily": "codex",
    "instanceId": "alice_codex"
  },
  { "projectId": "demo", "actorId": "bob", "providerFamily": "codex", "instanceId": "bob_codex" }
]
```

Use actual IDs from your environment. Keep secrets out of this configuration. Include every permitted project, billing actor and provider family on the server before restarting. An unset variable preserves the existing shared routing. An empty or malformed mapping denies metered dispatches. Verify each instance uses a separate provider account and credential store. This restriction covers the Factory metered dispatcher. It does not change account access for general chat or the terminal.

Member caps apply to cumulative attributed metered workflow usage within one project. A running turn may exceed its cap before settlement. The cap blocks subsequent dispatches. Review unresolved charges before retrying an interrupted turn.
