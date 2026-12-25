# Codex supervisor and auditor

DSH is good at doing the work and is not a reliable judge of its own work. This plugin gives it two ways to be held to account by a different model — OpenAI Codex, running locally through the `codex` CLI:

- **`codex_supervise`** — Codex works out how the work should be done, decides it, and tells dsh how to proceed: the approach, the ordered steps, the reasoning, and the checks. Guidance, not approval.
- **`codex_audit`** — before the work is called finished: Codex checks the result and reports what is broken, claim by claim, with a verdict and a repair plan.

## Install

The Codex CLI must be installed and signed in for the same user (`npm install -g @openai/codex`, then `codex login`). Then install this bundle and add it to a profile from **Settings → Plugins → Add plugin** using the package name `dsh-plugin-codex-supervisor`. No configuration is required to start: both roles are on, and the CLI is discovered on `PATH`.

If the Codex executable is not on `PATH` — a common case on Windows with a portable install — set its full path under **Advanced → Codex executable**.

## The problem this solves

An earlier version of this plugin had the working agent write a self-contained brief: situation, question, options, constraints, evidence. It looked rigorous and was not independent. The brief was authored by the same model that might be wrong, so Codex inherited its misconceptions — and the instruction to "state your assumptions" cannot help, because a model cannot see which of its own beliefs are false.

The fix is structural, not rhetorical. **The harness collects the evidence, and the agent's account is only a claim to test.**

| Part of the record | Who produced it | How Codex must treat it |
|---|---|---|
| Original user requests | the human, read verbatim from the session log | the authority on intent; never replaced by the agent's summary |
| Workspace observation | git, run by the harness (`status`, `diff --stat`, `diff HEAD`) | fact; the agent cannot edit it |
| Agent activity | the harness's record of tool calls and raw results | what actually ran |
| What the agent says | the working agent | **unverified** — a claim to check, not context to adopt |

Codex is also told it may read files under the session directory and run read-only commands itself (`git diff`, tests, grep), which is the only way to check a claim the agent made about code.

If the session log holds no human request, the record says so explicitly and Codex is told to report that intent could not be established rather than filling the gap from the agent's account.

## Supervision

`phase` selects the job:

- `guide` — nothing is built yet; work out how it should be done and decide it (default).
- `review` — a plan or partial work exists; judge it, correct it, and say what to do next.
- `unblock` — the agent is stuck; diagnose the obstacle before giving the way through.

The answer must contain: the call — `PROCEED`, `ADJUST`, or `ASK` — with the approach it recommends, ordered steps for doing it (concrete enough to need no interpretation), the reasoning behind them plus anything the agent misunderstood, the checks that prove the result is right, the traps this work is likely to hit, and what could not be verified.

## Audit

The auditor is told its job is to find what is wrong, not to confirm what is right, and that passing tests are not evidence that the request was met. The answer opens with the **verdict** line, and the verdict decides the size of the answer:

- `PASS` — stop there. Optionally one short **Residual risks** section for what the agent should know but need not act on. A pass is a few lines, not a form to fill.
- `PASS WITH ISSUES` — also ends the task. It is for something real that need not be fixed before the user gets the work (a minor gap, a trade-off, a nice-to-have); the issues go under **Residual risks**, not a repair loop. The two passing verdicts differ only in how much the user is told.
- `FAIL` — the only verdict that asks for more work, and it requires a complete report, in this order:
  - **Findings**, numbered, most severe first; each states what is broken, the evidence (file:line, command output or log line; without evidence it belongs under Verification gaps), the exact fix, and the closure check;
  - **Repair plan** — the ordered steps that flip the verdict to `PASS`, smallest and most certain first, each naming the finding it closes and the test that proves it closed; following it must end in a `PASS`, not another round of the same findings;
  - **Claim results** — one line per claim: `VERIFIED`, `CONTRADICTED`, or `UNVERIFIED`, with evidence;
  - **Acceptance checks** derived from the user's request and whether each passes;
  - **Verification gaps** — what nobody has checked.

A `FAIL` is a task list, not a stop sign. The loop is: audit → apply the repair plan → re-audit the same thread → repeat until `PASS` (or `PASS WITH ISSUES`), and only then is the task finished. The plugin tells the agent to work the repair plan rather than come back for another opinion, and a re-audit checks the steps that plan closed instead of restating the original findings. When an audit ends with PASS or PASS WITH ISSUES its thread is closed: the result says so and the agent should start a new audit without `thread` for later work, because a long-lived audit thread carries every earlier round in its context and makes each later audit cost far more input tokens than a fresh one. When the auditor cannot name a concrete fix, it has to say which evidence or decision is missing instead of only blocking.

Two rules keep that loop from turning into scope creep, where each round invents new requirements:

- The audit judges the user's request, not the auditor's preferences. A `FAIL` finding has to show a defect that violates the original request or breaks correctness; improvements, alternative designs and style choices belong under **Residual risks** and never justify another round.
- On a re-audit the previous repair plan is the work list. A new `FAIL` finding must show either that the repair introduced a defect or that the result still fails the original request. Anything else is a residual risk. `PASS WITH ISSUES` exists so such non-blocking observations have a home that ends the task instead of extending the loop.

### What the call is given, and what it writes

The expensive model gets everything the judgment needs, but the prompt is no longer the only carrier. **Every human message is kept whole and never truncated** — the user's words are the authority the judgment rests on, and they stay in the prompt itself. The complete record — every request, every tool call and result, the full diff, the git status and diff stat, and every quoted file — is written to a per-consult evidence directory under `$DSH_HOME/codex-supervisor/evidence/<role>-<time>-<id>/`, and the prompt carries an **Evidence files** index of those absolute paths. Codex reads whichever files it needs with its own file tool, so nothing has to be cut to fit: a huge tool result or a 500-line diff is never halfway shown. If the bundle cannot be written, the prompt falls back to inlining the record so nothing is lost. The directory keeps the newest forty bundles.

The agent's own text is not cut mid-sentence either: goal, plan, claimed outcome, scope and every claim, constraint and verification note go in whole. Only the list length is bounded (ten claims, ten constraints, ten verification notes), with the omitted count appended; a quoted file's reason is capped at 300 characters because it is a label, not a statement.

A re-audit or follow-up on the same `thread` is incremental: Codex keeps its earlier conversation, so the plugin records how many requests, calls and results that thread has already seen (`threads.json`) and resends only what arrived since its last reply, plus the current workspace and a fresh delta bundle. If the session log shrank (compaction) or the thread was never seen, the full record is sent instead, so a resume can never silently lose context.

An audit that rejects is only accepted as complete when the report carries numbered findings that each state evidence, an exact fix and a closure check as labeled fields, and a repair plan whose numbered steps each name an existing finding by number and carry a check; every finding must be covered by at least one step. A verdict with no findings but an evidence-only blocker is accepted when `## Verification gaps` reads exactly as **Missing** — the artifact — and **Obtain by** — how to get it. Otherwise the result is marked `INCOMPLETE` with the list of what was missing and exposes no repair plan — the tool still returns the answer, but the agent is told to ask for the missing part before acting on it.

The output is held to the same principle by two rules in both prompts: begin with the first heading, no preamble and no restating the brief; say only what the reader can act on or check, and cite the record (`file:line`, command, commit) instead of quoting it. Length follows the decision, so a pass collapses to a few lines while a rejection has to be complete.

The supervisor owns the goal and the plan, not the agent. Its answer opens with `## Goal` — the goal as the original user requests define it, with any divergence from the agent's `goal` field named in `Why` — and its `## How to do it` steps are written by Codex rather than inherited from the agent's plan. In the `guide` phase the agent's own account is withheld entirely (from the prompt and from the evidence bundle): Codex forms its reading of the goal and approach from the original user requests and the record, so the agent's framing cannot anchor it. `review` and `unblock` are about judging a plan, and the audit is about testing claims, so those phases keep the agent's `goal`, `plan`, `claims` and `constraints` — labeled unverified, because the agent cannot see which of its beliefs are false. The auditor judges against the goal the user requests define and treats a quiet redefinition of the goal in the claimed outcome as a finding.

That ownership is enforced, not just asked for — but only when the agent actually wants to write a goal or a plan. While supervision is on, `create_goal`, `update_goal` (action `edit`) and `todo_write` are refused by a `tools/pre-execute` gate until `codex_supervise` has answered for the current human request. A simple task that needs no goal or plan never calls the supervisor: the plugin does not force supervision for every message, and a supervision that nobody asked for a goal in does not create one. When the gate did refuse a goal or plan write, the plugin writes the `## Goal` from the supervision answer into DSH's own goal record (creating or editing it through the goal service), so the goal the harness shows and its continuation loop runs on is Codex's sentence, not the agent's paraphrase. A new human request closes the gate again: the next task also starts from Codex's direction. Completing or pausing an existing goal is not direction-setting and stays allowed.

Codex is also told to read the repository or run commands only where the record cannot settle a claim, and to cite what it ran — that is the only way to check a claim the agent made about code, and it must not turn into an exploration.

## Continuing a consultation

Every result carries a `thread` id. Passing it back continues the same Codex session with its earlier reasoning intact — useful when Codex asked for material it did not have, or when a supervision spans several turns.

## The panel

A **Codex Supervisor** chip sits in the composer toolbar beside the input box, in the same seat the mindmap plugin's button uses. The visible label names the function rather than the product, and the chevron marks it expandable. There is deliberately no icon and no letter badge: at this height a word is read faster than a glyph, and a legend like "S/A" has to be learned before it means anything. Which roles are on is shown by the two switches inside the popover, and the chip dims when both are off. It reads accepted settings, never an unsaved draft. The same form renders on the plugin's page in **Settings → Plugins**, and behind that row's **Configure**.

| Control | Effect |
|---|---|
| Supervisor | Adds `codex_supervise` and the guidance for it. Its own switch. |
| Auditor | Adds `codex_audit` and the guidance for it. Its own switch. |
| Model | Follow Codex's own configuration, or pin one of the models its catalog advertises. |
| Reasoning effort | Follow Codex, or pin one of the levels the chosen model accepts. |
| Codex executable | Leave empty to detect the CLI on `PATH`. |
| Timeout | Deadline for one call, in seconds. |

The two roles are independent: either one alone, both, or neither. The guidance follows the switches — one role on injects that role's instructions, both on injects a single combined instruction, and both off injects nothing at all, so the plugin leaves no trace in the prompt and no tool in the toolset. The chip stays visible in that state only because it is how you turn a role back on.

The switches are **per conversation**. The composer slot is session-scoped and hands the chip its session id as a render prop, so the chip asks the host for that conversation's state; the tools, the injected guidance and the reminders all resolve through the same session id. Flipping a switch writes that conversation's pair and nothing else — not another conversation, and not the default. A conversation that has never been changed follows the profile default, which only the plugin's own page edits. Model, reasoning effort, executable and timeout stay profile-wide, because they describe the Codex installation rather than the conversation.

Nothing in the panel has a Save button: a switch, a select and a text field all write themselves. Staging a switch until Save meant closing the popover silently discarded it and the chip went back to the old value — indistinguishable from the switch turning itself off. Text fields commit on blur rather than on every keystroke, so typing "120" into the timeout does not store "1" and then "12". A write sends only the fields that changed, so a stale form cannot replay an old value, and a panel that is not attached to a conversation refuses to write switches at all rather than falling back to the default.

## When it fires

The guidance is a checklist, not a judgment call:

- **Supervision** is due at the start of a non-trivial task, before the first edit: when more than one file will change or the shape of the task is not yet clear; when a public interface, a stored schema or migration, an auth or permission rule, a dependency list, or a build/release script is touched; when a step cannot be undone by reverting files — migrating data, deleting anything, publishing, sending, or installing globally; when the user approves a plan ("do it", "go ahead"); after the same fix has already failed twice; and before stating a consequential conclusion that changes nothing on disk.
- **Audit** is due at the moment a change is about to be reported as done, and before any commit, push, release or handoff.

A static paragraph is a poor reminder: by the time a decision is due it is far away, and "decide whether this task is important" is the exact judgement an unreliable model gets wrong. So the plugin tracks the two states itself and injects a line only while the state holds:

- **`plan-debt`** — a new human request raises it; `codex_supervise` clears it, and so does the end of the turn, so a one-line answer or ordinary chat is never nagged. While it is up the agent reads "this task has no Codex plan yet", which is what makes asking for the plan the default first move rather than something the user has to ask for.
- **`audit-debt`** — a file-modifying tool result raises it; only a passing audit on the rejecting thread clears it. Failed writes do not count, reads do not count, and a rejection keeps the debt with a pointer to its repair plan.

Neither context is injected while its role is switched off.

Changes take effect on the next turn; no restart and no new session are needed.

## Requirements

The `codex` CLI must be installed and authenticated for the current user, typically `npm install -g @openai/codex` then `codex login`. The plugin reads Codex's own configuration, so the model and provider Codex is already configured for are what a call uses. On Windows an npm install provides a `codex.cmd` launcher that cannot be started without a shell; the plugin resolves the native `codex.exe` beside it.

## Limits

- Both roles run read-only (`-s read-only`, `approval_policy="never"`): Codex can read and run read-only commands, and cannot modify the workspace or block on a prompt.
- Each call is one Codex request and costs the user time and money. The guidance tells the agent not to spend one on routine work.
- The evidence is bounded: the original request plus the most recent human requests, the last ten tool calls, the last eight tool results, and a diff cap. Every truncation is counted and stated in the record.
- A forked session inherits its parent's request, and a human answer to a clarification question counts as a request too.
- Codex sees the session as recorded events, not the agent's private reasoning.
- A non-repository workspace yields no diff, and a failed git command is reported as unavailable rather than shown as empty; the record says so instead of pretending otherwise.
- Codex always runs in the session directory and can read it. That is deliberate: a claim about code can only be checked in the code, so there is no switch to turn it off.

## Files

- `index.js` — the two roles, their prompt guidance, and the panel wiring
- `client.js` — the composer chip, the settings popover, and the settings-page form
- `lib/evidence.js` — session-log extraction, git observation, quoted files
- `lib/roles.js` — the supervisor and auditor prompts
- `lib/codex.js` — executable resolution, arguments, process run, event parsing
- `lib/settings.js` — the durable settings document
- `lib/catalog.js` — the Codex model and reasoning-level catalog
- `lib/panel-route.js` — the panel's authenticated transport
- `tests/` — unit tests for every library
