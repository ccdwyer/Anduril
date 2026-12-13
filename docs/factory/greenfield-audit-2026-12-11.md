# Factory architecture audit and implementation review

11 December 2026 · Anduril · local working tree on factory/rc-execution-plane at 1cb92601d5

**Release judgment.** Keep production landing supervised. A safe Factory must be able to answer four questions for a request at any point. What did the person approve? Which work can run now? What exact artifact was checked? What effect was confirmed? The highest-impact failures came from different components answering those questions from different versions of the facts.

## Scope and evidence

The review covered project setup, manual intake, the interpreter, role policy, candidate verification, delivery and rollback. It included the uncommitted implementation. The inventory found 314 server Factory source files and 110 web Factory source files excluding named test, fake and testing paths, plus 157 distinct literal Factory table names in server CREATE TABLE statements. These are scale indicators. The audit traced the paths below and ran the Factory suites. It did not certify every line, native mobile behavior, every adapter, credential isolation or a live deployment. Test failures establish behavior, not author intent.

## Reproduced failures and repairs

| Priority | Failure before repair | Current behavior and regression evidence |
| --- | --- | --- |
| Critical | A web build served uncommitted HTML under the committed revision's identity. | Build from a fresh checkout of the manifest commit. Reject changed HEAD. Preserve the builder directory. See [verifier tests](../../apps/server/src/factory/plugins/verifiers/VerifierRunnerFactory.test.ts). |
| Critical | Delivery could continue after an approval changed during remote lookup, push or readiness polling. Non-chat delivery accepted inconsistent project, run or manifest state. | Compare the candidate and decision to the request and run. Recheck before push, PR creation and merge. Validate effective push destinations. See [delivery](../../apps/server/src/factory/execution/GitHubPrDeliveryService.ts) and [transport](../../apps/server/src/factory/execution/ExecutionRuntime.ts). |
| High | Republishing the default, revoking intake access or deleting the root chat while queued still allowed execution. | Pin every chat workflow at submission. Recheck the root, authority and publication at dispatch. A terminal refusal stays refused after restart. See [manual intake tests](../../apps/server/src/factory/intake/manual/ManualPmPushPlugin.test.ts). |
| High | General approval rights let a person consume an owner-only workflow decision. A late role check could reject the run after the card closed. Replaying after a membership change also produced a card conflict. | Record the required role with the card. Check the actual actor before settling either action and recheck on resume. Preserve the original routing assignment. Older cards resolve against the pinned run or fail closed. See [decision tests](../../apps/server/src/factory/evidence/decisions/DecisionRpc.test.ts) and [governance tests](../../apps/server/src/factory/interpreter/StepGovernance.test.ts). |
| High | Restart repeated completed parallel work. A waiting approval masked a sibling budget stop. A premature exit satisfied a join. The last step could leave an active run with no cursor. | Persist branch progress, prioritize stops, require join arrivals and write terminal state with the final outputs. See [control flow](../../apps/server/src/factory/interpreter/ControlFlowExecutor.test.ts) and [restart coverage](../../apps/server/src/factory/interpreter/FactoryWorkflowInterpreter.test.ts). |
| High | The setup agent could only generate named workflows. A new project could complete setup with no workflow available to ordinary PMs. | The admin can explicitly create the reserved intake draft from an eligible builder proposal. Existing IDs are protected. Publication remains separate. See [setup tests](../../apps/web/src/factory/authoring/WorkflowSetup.browser.test.tsx). |
| Test gap | The custom-workflow acceptance case only renamed the starter. | The [shared compiler](../../packages/shared/src/factoryWorkflowProposals.ts) now feeds both the Designer and a [two-agent server journey](../../apps/server/src/factory/execution/ExecutionAcceptanceT1toT6.test.ts). The test checks that the builder receives the refiner's output on both revisions, verifies the preview and exercises local merge and rollback. |

## Design from first principles

Start with a single deployable service, a transactional database and a separate worker process for each trust boundary. A PM should follow one request from brief through delivery. The admin should be able to inspect exactly what enabling a workflow permits. Design around these records and ownership rules.

1. **Definition.** A typed workflow graph is the only executable representation. Conversation, templates, import, pipeline and canvas all produce drafts. Publishing records the definition digest, prompt pins, gate roles and capabilities. The selected version must be explicit in both the UI and the dispatch receipt.
2. **Request revision.** Persist the project, authoritative root, approved criteria digest, actor and workflow pin together. Accepting a request and inserting its dispatch intent belong in one transaction. A correction creates a successor revision. Work for the older revision remains inspectable and loses authority to land.
3. **Run and attempts.** One transition function should own each run. Consume a command once by its stable ID, compare the expected revision, record the transition, update the cursor and enqueue external work atomically. Persist each branch's receipt independently. Reconcile an unknown provider result before any retry. No database lock spans network calls.
4. **Candidate and proof.** Tie artifacts and independent assessments to project, revision, interpreted run, commit, build and verifier identity. The worker receives a disposable checkout and an explicit dependency recipe. Distinguish missing evidence, a failed check and an infrastructure error. Only complete evidence for the selected candidate can authorize delivery.
5. **Decision and effect.** The named recipient routes a card. Current policy determines who can decide. Bind authorization to the candidate and revision, record the command and wakeup transactionally, then verify eligibility again immediately before each remote effect. Require a remote receipt or park for reconciliation. Rollback is a separately authorized forward change.
6. **Read models.** Project the board, transcript, activity, costs and recovery instructions from those durable facts. The UI must expose an owner, reason and next action for every nonterminal state. A filtered digest must identify its coverage. Replaying a checkpoint must never perform work.

The implementation now shares proposal compilation and gate policy and tightens the boundaries above. The system still has separate starter, interpreter, execution and delivery records. A complete rewrite or deletion of historical records was not performed.

## Remaining work in dependency order

1. **Transition ownership.** Extract the remaining starter logic from C2Runtime and consolidate state changes behind one compare-and-set operation per run. Shadow the new projection against real historical requests. Require parity on approved revision, next action, cost and terminal status before switching readers. Preserve old receipts for rollback.
2. **Crash and isolation qualification.** Stop the process on each side of provider acceptance, checkpoint, notification delivery and merge acknowledgement. Prove one attributable receipt or a visible unknown state. Build identity isolation alone does not sandbox build scripts. Qualify isolated accounts, constrained credentials, dependency restoration and worker cleanup with disposable fixtures.
3. **Real-client acceptance.** Run a paired admin and PM through setup, draft validation, publication, correction, independent preview, supervised remote landing and revert on a disposable repository. Capture the chosen model, prompts, provider receipts, costs, remote head and final tree. A remote service can change between the last local check and the write. Use remote compare-and-set where available.
4. **Reduce duplicate implementations.** Retire parallel representations only after the same scenario passes through the replacement and restart recovery. Keep transport adapters small and prevent UI code from owning policy. Test provider capabilities individually before claiming universal support.

## Upgrade implications

Existing queued chat work without a workflow pin must be reviewed and resubmitted. An existing approval without recoverable gate policy remains blocked. Web verification now excludes ignored files such as a developer's node_modules. Projects must provide a reproducible dependency setup. No production data migration or live publication was performed during the audit.
