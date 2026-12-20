// Stdio peer for the production Codex adapter. Only the leased checkout may be changed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const model = "gpt-5.4";

const version = "0.156.1";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli " + version + "\n");
  process.exit(0);
}
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const reply = (result) => send({ id, result });
  const now = Math.floor(Date.now() / 1000);
  switch (method) {
    case "initialize":
      reply({
        userAgent: "codex/" + version,
        codexHome: process.env.HOME,
        platformFamily: "unix",
        platformOs: "macos",
      });
      break;
    case "account/read":
      reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
      break;
    case "model/list":
      reply({
        data: [
          {
            id: model,
            model,
            displayName: model,
            description: "Fixture builder",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [],
          },
        ],
        nextCursor: null,
      });
      break;
    case "skills/list":
      reply({ data: [] });
      break;
    case "config/read":
      reply({ config: {}, origins: {} });
      break;
    case "thread/name/set":
      reply({});
      break;
    case "thread/start": {
      const threadId = NodeCrypto.randomUUID();
      const cwd = params.cwd;
      reply({
        thread: {
          id: threadId,
          sessionId: threadId,
          projectId: null,
          forkedFromId: null,
          preview: "",
          ephemeral: false,
          modelProvider: "openai",
          createdAt: now,
          updatedAt: now,
          status: { type: "idle" },
          path: NodePath.join(process.env.HOME, "checkout.jsonl"),
          cwd,
          cliVersion: version,
          source: "vscode",
          threadSource: null,
          agentNickname: null,
          agentRole: null,
          gitInfo: null,
          name: null,
          turns: [],
        },
        model,
        modelProvider: "openai",
        serviceTier: null,
        cwd,
        instructionSources: [],
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
        reasoningEffort: "medium",
      });
      break;
    }
    case "turn/start": {
      // While the hold file exists, take the request and never start the turn.
      const hold = process.env.FIXTURE_TURN_HOLD;
      if (hold && NodeFS.existsSync(hold)) {
        NodeFS.appendFileSync(hold + ".calls", "1");
        NodeFS.writeFileSync(hold + ".seen", "");
        break;
      }
      // While the stall file exists, log every turn request and leave a started builder turn running.
      const stall = process.env.FIXTURE_TURN_STALL;
      const stalling = Boolean(stall && NodeFS.existsSync(stall));
      if (stalling) NodeFS.appendFileSync(stall + ".starts", params.threadId + "\n");
      if (process.env.FIXTURE_BUILDER_INPUTS)
        NodeFS.appendFileSync(
          process.env.FIXTURE_BUILDER_INPUTS,
          JSON.stringify(params.input) + "\n",
        );
      const { threadId } = params;
      const context = params.input
        .flatMap((item) => item.text?.split("\n") ?? [])
        .find((line) => line.startsWith('{"workflowId":'));
      const { role, workflowId, nodeId, input, outputs, pinnedTemplateVersion } =
        JSON.parse(context);
      // Webhook intake carries no approved criteria; build the same banner so the run reaches review.
      const [criterion] = input.acceptedCriteria ?? [
        { criterionId: "intake", expectedObservations: ['Displays "Secure checkout"'] },
      ];
      const [observation] = criterion.expectedObservations;
      const action =
        /^After clicking "([a-zA-Z ]+)", the page shows "([a-zA-Z ]+)"(?: and still shows it after reload)?\.$/.exec(
          observation,
        );
      const clear =
        observation === 'Tick "Milk". Press button "Clear finished". Then "Milk" is gone.' ||
        observation === 'Displays "Clear finished"';
      const title = clear
        ? "Clear finished"
        : observation === "Secure checkout"
          ? observation
          : (action?.[2] ?? /^Displays "([a-zA-Z ]+)"$/.exec(observation)?.[1]);
      if (!title) throw Error("No approved checkout text");
      const scope = "Confirmed banner: " + title;
      const instructions = params.input.map((item) => item.text).join("\n");
      const requested = /^Reviewer’s words: (.+)$/m.exec(instructions);
      const change =
        requested && instructions.includes("Make this change, keep the rest of the build")
          ? JSON.parse(requested[1])
          : null;
      const cwd = NodeFS.realpathSync(params.cwd);
      const page = NodePath.join(
        cwd,
        NodeFS.existsSync(NodePath.join(cwd, "cli.mjs")) ? "cli.mjs" : "index.html",
      );
      const show = `document.getElementById("status").textContent=${JSON.stringify(title)}`;
      // FIXTURE_ACTION=timer: the button does nothing and a timer writes the text by itself.
      const banner = clear
        ? '<h1>Shopping list</h1><label><input type="checkbox">Milk</label><button>Clear finished</button>' +
          (process.env.FIXTURE_ACTION === "noop"
            ? ""
            : '<script>document.querySelector("button").onclick=()=>document.querySelector("input:checked")?.parentElement.remove()</script>')
        : !action
          ? "<h1>" + title + "</h1>"
          : `<button type="button" id="act">${action[1]}</button><p id="status"></p><script>` +
            (process.env.FIXTURE_ACTION === "timer"
              ? `setTimeout(()=>{${show}},1500)`
              : `if(localStorage.getItem("act"))${show};document.getElementById("act").onclick=()=>{localStorage.setItem("act","1");${show}}`) +
            "</script>";
      const built = "Committed the checkout banner.";
      if (role === "refiner") {
        if (
          pinnedTemplateVersion !== 2 ||
          !/Reviewed scope for checkout-chat at refiner-1 revision \d+\./.test(instructions) ||
          instructions.includes("Unreviewed replacement")
        )
          throw Error("The refiner did not receive the reviewed template");
        if (!instructions.includes("Confirm checkout scope."))
          throw Error("Missing refiner prompt");
      } else if (role === "reviewer" && workflowId === "checkout-findings") {
        if (
          !instructions.includes("Review the proposed scope.") ||
          !JSON.stringify(outputs["refiner-1"])?.includes(scope) ||
          outputs.build !== undefined
        )
          throw Error("Missing review-only scope");
      } else if (role === "reviewer") {
        if (
          !instructions.includes("Check the committed banner.") ||
          !JSON.stringify(outputs.build)?.includes(built)
        )
          throw Error("Missing builder handoff");
        if (!NodeFS.readFileSync(page, "utf8").includes(banner))
          throw Error("Reviewer did not receive the committed checkout page");
      } else if (
        workflowId === "checkout-custom" &&
        (!instructions.includes("Add the approved banner.") ||
          !JSON.stringify(outputs["refiner-1"])?.includes(scope))
      )
        throw Error("Missing reviewed scope");
      if (
        role === "builder" &&
        !cwd.startsWith(NodeFS.realpathSync(process.env.FIXTURE_WORKTREES) + NodePath.sep)
      )
        throw Error("Missing isolated workspace");
      const turn = {
        id: NodeCrypto.randomUUID(),
        items: [],
        itemsView: "notLoaded",
        status: "inProgress",
        error: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      };
      reply({ turn });
      send({ method: "turn/started", params: { threadId, turn } });
      if (stalling && role === "builder") {
        NodeFS.writeFileSync(stall + ".seen", "");
        break;
      }
      const noCommit = process.env.FIXTURE_TURN_STALL + ".no-commit";
      if (role === "builder" && NodeFS.existsSync(noCommit)) {
        NodeFS.unlinkSync(noCommit);
      } else if (role === "builder") {
        // Simulate the browser disappearing after preflight, before verification.
        const cache = process.env.FIXTURE_LOSE_BROWSER;
        if (cache && NodeFS.lstatSync(cache, { throwIfNoEntry: false })?.isSymbolicLink())
          NodeFS.unlinkSync(cache);
        const original = NodeFS.readFileSync(page, "utf8");
        const removeScript = original.startsWith("// remove test script");
        if (removeScript) {
          const file = NodePath.join(cwd, "package.json");
          const pkg = JSON.parse(NodeFS.readFileSync(file, "utf8"));
          delete pkg.scripts.test;
          NodeFS.writeFileSync(file, JSON.stringify(pkg));
        }
        if (change === "Add a second paragraph.") {
          if (!original.includes(banner)) throw Error("The first build is missing");
          NodeFS.appendFileSync(page, "<p>Weekly shopping</p>");
        } else if (change === "Add a footer.") {
          if (!original.includes("Weekly shopping")) throw Error("The correction is missing");
          NodeFS.appendFileSync(page, "<footer>Shopping list</footer>");
        } else if (input.ticketId) {
          const ticketBanner =
            action?.[1] === "Show address"
              ? "<button onclick=\"this.nextElementSibling.textContent='Shipping address'\">Show address</button><p></p>"
              : action?.[1] === "Continue" && !action[0].includes("reload") && !change
                ? banner +
                  '<script>document.getElementById("act").addEventListener("click",()=>document.querySelector("button[onclick]")?.removeAttribute("onclick"))</script>'
                : banner;
          if (input.ticketId === "B" && !original.includes("Secure checkout"))
            throw Error("Missing prerequisite");
          NodeFS.writeFileSync(
            page,
            original.replace(
              "<!--" + input.ticketId + "-->",
              change === "Use a paragraph for the title."
                ? "<p>" + title + "</p>"
                : change === "Keep the result after reload."
                  ? banner + "<!--persist-->"
                  : ticketBanner,
            ),
          );
        } else NodeFS.writeFileSync(page, original.replace(/(?:<h1>[a-zA-Z ]+<\/h1>)?$/, banner));
        // FIXTURE_TOUCH_MOBILE=1: the builder also changes the Android app's strings.
        const mobile = "apps/mobile/android/app/src/main/res/values/strings.xml";
        if (process.env.FIXTURE_TOUCH_MOBILE === "1") {
          NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, mobile)), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(cwd, mobile),
            `<resources><string name="title">${title}</string></resources>\n`,
          );
          NodeChildProcess.execFileSync("git", ["add", "--", mobile], { cwd });
        }
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "user.name=Checkout",
            "-c",
            "user.email=checkout@example.invalid",
            "commit",
            "-m",
            "Add checkout banner",
            "--",
            NodePath.basename(page),
            ...(removeScript ? ["package.json"] : []),
            ...(process.env.FIXTURE_TOUCH_MOBILE === "1" ? [mobile] : []),
          ],
          { cwd },
        );
      }
      const usage = {
        inputTokens: 20,
        cachedInputTokens: 0,
        outputTokens: 12,
        reasoningOutputTokens: 0,
        totalTokens: 32,
      };
      send({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId: turn.id,
          tokenUsage: { total: usage, last: usage, modelContextWindow: 8192 },
        },
      });
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId: turn.id,
          completedAtMs: Date.now(),
          item: {
            type: "agentMessage",
            id: "banner",
            text: role === "refiner" ? scope : role === "reviewer" ? "Reviewed " + title : built,
            phase: "final_answer",
            memoryCitation: null,
          },
        },
      });
      NodeFS.appendFileSync(
        process.env.FIXTURE_RECEIPTS,
        JSON.stringify({
          nodeId,
          criterionId: criterion.criterionId,
          threadId,
          turnId: turn.id,
          model: params.model ?? model,
          promptSha256: NodeCrypto.createHash("sha256").update(instructions).digest("hex"),
        }) + "\n",
      );
      send({
        method: "turn/completed",
        params: { threadId, turn: { ...turn, status: "completed", completedAt: now } },
      });
      break;
    }
    default:
      send({ id, error: { code: -32601, message: "Unimplemented fixture method " + method } });
  }
}
