# Factory visual workflows

In project chat, choose **Factory board** or use **Open Factory workspace** in the command palette. The workspace uses the current environment and project. **Open chat** returns to the linked request. The original Workflows page remains available without a Factory project.

## Start with the recommended web workflow

Open **Designer** as a project owner. If the project has no owner and you’re the designated initial operator, choose **Become owner of this project**.

If prompted, choose **Open project setup**. Review the detected folder, base branch and build command, then choose **Use this repository and verify web builds**.

Choose **Publish recommended workflow**, either under **Default workflow** in project setup or in **Designer**. When you confirm the repository with **Use this folder and check builds**, Factory also publishes this workflow if none is published yet. Factory validates the workflow, saves a draft and runs a simulation without starting a provider, then publishes it if the simulation passes. If a check fails, nothing is published and Factory shows what to fix. The workflow builds the approved change, verifies the web page and asks an owner to approve delivery.

To start a request yourself, choose **New request**. To let a PM queue work, choose **Review PM submission access** to open **Team**. Publishing alone does not grant submission access.

To edit the starter or build your own workflow, choose **Customize workflow**. You can return with **Use recommended workflow** before making changes.

## Invite a PM to submit the first request

1. Ask the PM to open **Settings → Access** on the same server, choose **Copy my invitation ID** and send you the ID. They need to stay signed in with that session.
2. In **Team**, choose **Invite a teammate**, paste the ID and select **Project manager**. Check the membership duration and leave **Can submit work to this project** selected. Choose **Create invitation** and share the single-use link privately.
3. The PM can paste the link in **Settings → Access**, choose **Review invitation**, enter their display name and choose **Accept invitation**. Then choose **Open Factory workspace** and [start a request](#run-an-approved-change).

The link expires after 24 hours. The membership starts when the PM accepts. Its default duration is also 24 hours.

## Design with your default agent

Open **Designer → Design with agent** as a workflow admin, operator or owner. Describe what you want to automate, then choose **Start conversation**. Opening the panel alone does not start a provider turn. The header shows the resolved agent and model. Normal provider usage charges may apply.

The agent starts a project-root planning chat with approval-required permissions. It is instructed to inspect the repository without editing it, explain the conventions it found, and ask you about priorities, checks and approvals. Use **Open chat** for any native provider permission prompts. Review the evidence it gives and correct assumptions in your reply.

Ask for one to five workflows. Expand each step to check the instructions. A proposal can include up to eight sequential refiner, builder or reviewer steps and at most one builder. The Designer adds an owner decision for verified delivery when there is a builder, or for accepting findings otherwise. Use the canvas for branches and other advanced control flow after saving.

For a new project, use **Create intake draft** on the builder proposal that PMs should use. Test and publish `factory.intake.triage` before queuing the first PM request. This action is unavailable when an intake workflow or draft already exists.

Choose **Create draft** on a proposal to validate it on the project server and open it in Designer. Return to **Design with agent** in the same tab to save another or request revisions. Existing IDs are protected. Ask for a different ID to keep a variant. **New conversation** detaches the previous chat from setup and keeps its history in the project. The tab stores the thread ID, while the conversation lives in normal project chat. Draft creation never publishes or runs a workflow.

## Build a workflow

1. As a project owner, operator or workflow admin, open **Designer**. Choose **Build and review**, **Plan and build** or **Review only**. Give the workflow a unique ID and validate the draft. You can also copy a workflow or import JSON or YAML up to 1 MiB.
2. Use **Pipeline** to name lanes and insert agents. Drag a step within a lane or use the arrows to change execution order. Approval gates, joins, branch boundaries and trusted actions separate lanes. Use **Visual Canvas** for changes to the graph itself.
3. Select a node to set the role, provider, model, instructions, template version and limits. A pinned prompt must resolve at its exact version. Missing prompt parameters block dispatch. Review only inspects the request and asks the owner to accept findings. It produces no release approval.
4. On the canvas, drag a card to move it or connect a port to a target. Fit, zoom, automatic layout, undo and redo are available. Branch conditions read values such as `input.status` or `outputs.inspect.status`. A route labeled `failure` matches a returned value. Provider exceptions still stop execution.
5. Choose **Save draft**, then **Validate**. Test each path with **Dry run input** and **Dry run**. For a branch reading `outputs.inspect.status`, try `{"outputs":{"inspect":{"status":"blocked"}}}`. These are simulated outputs. The interpreter and simulator use the same branch selector. Test a missing value and an unmatched value too.
6. Check the digest and expand **Workflow steps** to review the path that ran. Publish the saved revision after a successful dry run. If you edit the graph, save and run it again. Use **History** to compare versions or roll back with a reason. Existing runs keep their pinned versions.

## Run an approved change

Choose **New request** on the project’s **Board**. This opens **Plan a change** in a saved chat without sending a message to a provider. Describe the change, confirm the wording, review the plan and approve the selected work. Choose **Queue this work** to submit it.

To correct the description or platform before answering, choose **Edit brief**. If you already submitted the wording, choose **Request changes** on the wording or draft. The current brief and platform are filled in. Choose **Revise spec** to confirm the brief and enter the corrected wording, or **Cancel** to keep the current version. After approval, open **Revise spec** to start a new review.

PMs use the project intake workflow. An owner can select another active version in the manual composer. The submission records its workflow ID, version and canonical digest. All chat submissions pin the workflow, including the default. If the publication, chat root or intake access changes before dispatch, review the current selection and submit again. Older unpinned chat submissions require resubmission. Retrying an unchanged submission preserves its identity.

For code delivery, retain the builder and the owner's release gate from Build and review (node `review`, gate `release`). A custom findings gate cannot authorize delivery. A verified candidate for the current request, run and intent revision is required. Inspect the preview, correct the brief if necessary and review the new candidate before approving.

## Operate the queue

- **Board** groups work by recorded state. **Workflow steps** groups the visible tickets by workflow and current node. **List** shows compact rows. Changing views leaves execution untouched.
- **Console** keeps the queue order stable during refresh. Use Up, Down, Home and End to select, Enter for details and **Re-sort** to apply changed priorities.
- **Needs you** filters to blocked and review items, and to builds whose builder asked a question. Choose **Answer** to open the question. A request that waits behind that build says so and offers the same **Answer**. A question stays open for up to 30 minutes. After that, a build that still waits for the answer stops, and starting it again costs another turn. Time spent waiting for an answer does not count toward the build's time limit or a budget cap in minutes. A build that continues after a server restart keeps its time limit; the time the server was down does not count. **Board digest** summarizes the loaded, filtered tickets. Spend counts each request once and may be incomplete. Load older tickets before using totals for a larger period.
- While Anduril is open, it can also tell you when a build waits for your approval, a check couldn't run or little time is left to answer a builder's question. Turn on browser or desktop notifications, or in-app notifications, under **Settings → General**. Each wait notifies you once, after your quiet hours. What already waited when you opened Anduril is only in **Needs you**. If no notifications appear, the line under **Thread notifications** says what to change. Requests whose chat you hide by its tag stay quiet.
- Open a ticket to see what happens next, who it waits on and what it has cost. The filled button, if there is one, is the next step. IDs, times and the workflow are under **Details**, which stays open or closed as you left it.
- Open **Inspect run** for execution progress, evidence, costs and decisions. Replay is read-only and shows up to 512 recorded checkpoints. A run that predates checkpoint recording may have only its last snapshot. Return to the latest state before acting. Use chat for corrections. Check uncertain remote outcomes before retrying.

## Connect services

Owners and operators can configure Sentry and Bugsnag under **Connections**. Supply names of project-scoped server secrets. Save paused while checking the source, then enable automatic intake when matching events should start work. Incident intake uses the project intake workflow.

For notifications, enable Factory on the server and set `ANDURIL_FACTORY_NOTIFICATION_TARGETS_JSON` to an array of server-managed destinations. Example with an inert address follows.

```json
[
  {
    "projectId": "checkout",
    "id": "team",
    "format": "generic",
    "url": "https://example.invalid/events",
    "appUrl": "https://anduril.example.invalid",
    "quietHours": { "start": "22:00", "end": "07:00", "timeZone": "America/New_York" }
  }
]
```

Use `slack` for an incoming Slack webhook on hooks.slack.com. Keep real URLs in server configuration. Select the destination alias and a trigger: someone has to act, approval, failure/budget, completion or step entry. Optionally filter by workflow and node. Check delivery receipts before acting on an uncertain send.

The optional `appUrl` is the address where that destination's readers open Anduril. It turns the path in a message into a link that opens the request. Give an HTTPS address only, without a path, a user name, a query or a fragment. With any other `appUrl`, messages are still sent, but without a link, and the page names the destination.

**Someone has to act** sends the agent's questions and checks that couldn't run, for the whole project. Each one is sent once to each destination, with the first line of the request's ticket, what to do and until when. That line is cut at 60 characters. When the person asked in other words, it can differ from the name you see on the Board, because what they first typed isn't sent. A question that is still open 10 minutes before it closes is sent once more, to each destination that was sent the first message in time. A question open for less than 20 minutes in total gets no reminder, and neither does one asked before the server restarted. Slack shows the time in each reader's own time zone. A webhook gets it as `alert.dueAt`. No message includes the question, its answers or the check's output. Titles can come from anyone who can open an issue in a connected service, so a webhook receiver should treat `alert.subject` as untrusted text. Existing rules don't send these; add a rule for them. Nothing is sent after someone answers or runs the check again, or once the time is up. If you change the rules or a destination comes back, what still waits is sent to the destinations that haven't had it.

More kinds of alerts can follow, so a webhook receiver should ignore an `alert.kind` it doesn't know.

A budget cap that is reached and a verification that ends blocked go to every active failure/budget rule with no workflow or node filter. A blocked verification names the candidate, the reason and a link to the run. If the same candidate blocks again for the same reason, Factory sends one more alert marked repeated, then only records it. Reruns stay manual. Without such a rule and a working destination, these alerts reach no one: the board says so, and `anduril doctor` lists the projects whose recent alerts were not delivered.

The optional `quietHours` setting uses two distinct 24-hour times and an IANA time zone. Delivery pauses at the start time and resumes at the end time. Other destinations keep receiving alerts. Factory discards pending reminders for decisions that close overnight. A question waits up to 30 minutes, so its time can run out before quiet hours end.

Nothing is sent while builds are frozen. Alerts that still apply are sent once builds resume. A reminder is sent only if at least 2 minutes are left to answer.

## Verification boundaries

The browser tests use Chromium and controlled RPC responses. The execution acceptance suite uses disposable Git repositories, the production gateways and interpreter, a built web preview and substituted provider and GitHub transports. It covers both default and owner-selected workflows, correction, approval, landing and rollback. A separate republish case checks that the stale queued selection starts zero provider turns. Notification tests substitute the transport. A paired desktop session and live integrations require separate qualification.
