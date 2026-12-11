English | [中文](README.zh.md)

# dsh-plugin-codex-supervisor

Codex as supervisor and auditor for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

DSH's working model is good at execution and is not a reliable judge of its own work. This bundle gives it two ways to be checked by a different model, through the local `codex` CLI:

- **`codex_supervise`** — Codex works out how the work should be done, decides it, and tells dsh how to proceed: the approach, the ordered steps, the reasoning behind them, and the checks that prove the result is right. Guidance, not approval. Phases: `guide`, `review`, `unblock`.
- **`codex_audit`** — before the work is called finished, Codex tests each claim as `VERIFIED`, `CONTRADICTED` or `UNVERIFIED`, reports findings ordered by severity, and returns a **repair plan** that would flip a failing verdict.
- A **Codex Supervisor** chip beside the input box opens the settings popover; the same form is on the plugin's page in **Settings → Plugins**.

An audit is a loop, not a checkpoint: a `PASS` ends the task, and any other verdict is the next instruction — apply the repair plan, audit again in the same thread, and repeat until it passes. A failing verdict is never reported as done.

> **Installing this for a user?** See [Let an agent do it](#let-an-agent-do-it): one `plugin_manager` call, no manual UI steps.

## Install

Requirements: DeepSeek Harness with a Web profile, and the Codex CLI installed and signed in for the same user (`npm install -g @openai/codex`, then `codex login`).

The plugin has no runtime dependencies and no build step, so this repository is already the package: nothing has to be installed before it, and `node_modules` is not needed.

### Let an agent do it

Hand your DSH agent this repository URL and say "install this". Nothing here needs the Plugins page. The agent should:

1. **Check the requirement.** `codex --version` must print a version. If it fails, install the CLI with `npm install -g @openai/codex` and ask the user to run `codex login` — a missing login cannot be fixed without them.
2. **Install the bundle.** Call the `plugin_manager` tool with `action: "install_bundle"` and `target: "github:juyipeng/dsh-plugin-codex-supervisor"`.
3. **If that reports `connection to github.com timed out`**, the machine cannot reach github.com over HTTPS even though git can. Clone and install the clone instead — `git` often has a route or proxy that a raw connection probe does not:
   ```sh
   git clone https://github.com/juyipeng/dsh-plugin-codex-supervisor.git
   ```
   then call `install_bundle` again with that folder as `target`.
4. **Verify, do not assume.** The result must say `application: applied`. Then `codex_supervise` and `codex_audit` must appear in the tool list, and a **Codex Supervisor** chip beside the input box. If the result says `restart-required` or `failed`, report that instead of claiming success.
5. **Do not** edit the profile's `cordis.patch.yml` or `package.json`, and do not run `pnpm` in the profile directory: `install_bundle` owns package installation and bundle selection, and hand edits there need an approval the user did not grant.
6. **Report** that both roles default to on, that the chip beside the input box carries the switches, and that nothing else is required.

An agent with only a shell, not DSH's tools, can do the first half:

```sh
git clone https://github.com/juyipeng/dsh-plugin-codex-supervisor.git
dsh plugin --profile <profile> add <the clone>
```

That installs the package, but bundle selection still happens in **Settings → Plugins**; that one click cannot be skipped from outside DSH. Prefer handing the work to a DSH agent when there is one.

### From GitHub, by cloning

```sh
git clone git@github.com:juyipeng/dsh-plugin-codex-supervisor.git
```

Then **Settings → Plugins → Add plugin** and choose the cloned folder. This path needs only SSH access to GitHub, and it is the one to use when `github.com` is not reachable over HTTPS.

### From a git spec

Where github.com is reachable over HTTPS, the plugin manager also accepts the repository shorthand directly in **Add plugin**:

```text
github:juyipeng/dsh-plugin-codex-supervisor
```

### Updating

A clone updates with `git pull` followed by toggling the plugin's row in **Settings → Plugins**, which re-imports the changed files. An install made from `github:` is refreshed by adding it again.

## Configure

Click the Codex chip beside the input box, or open the plugin's page under **Settings → Plugins**. Supervisor and Auditor are independent: either one alone, both, or neither. With both off the plugin injects no prompt text and exposes no tools.

The two switches belong to **the conversation you are in**: each conversation keeps its own answer, so turning them off in one leaves every other conversation alone. A conversation that has never been changed follows the default, which is what the plugin's page edits for new conversations. Model, reasoning effort, executable and timeout are profile-wide.

| Control | Effect |
|---|---|
| Supervisor | Adds `codex_supervise` and its guidance. |
| Auditor | Adds `codex_audit` and its guidance. |
| Model / Reasoning effort | Follow Codex's own configuration, or pin a value from the catalog Codex advertises. |
| Codex executable | Empty detects the CLI on `PATH`. |
| Timeout | Deadline for one call, in seconds. |

Settings live in `$DSH_HOME/codex-supervisor/settings.json`, and the per-conversation switches in `sessions.json` beside it. The row's `config` only seeds a profile that has never opened the panel.

A new human request injects a one-line reminder until `codex_supervise` has run for that task, so asking for the plan is the default first move instead of something you have to remember to say.

## Why the evidence is collected by the host

A brief written by the agent under test cannot produce an independent judgment: the agent passes on whatever it wrongly believes. So `lib/evidence.js` reads the original human requests out of the session log, records the tool calls and raw results, and observes `git status` / `git diff HEAD`. The agent's own account is labeled unverified and is only a claim to test. That distinction is the plugin's actual value, and `tests/roles.test.mjs` asserts it.

## Development

```sh
npm test
```

The plugin imports no DSH packages, so it resolves from its own directory. Cordis passes the row's raw `config` to `apply`, which normalizes it; there is no schema-declared config, so the host generates no form. The panel is the form: `client.js` registers the composer chip plus the same form in `plugins.bundle.config` and `plugins.row.config`, and `lib/panel-route.js` serves it over the authenticated connection.

### Reloading after an edit

Plugin modules are served `immutable` with a revision in the request URL, so a page refresh alone keeps the old bytes. A profile recomposition re-imports the changed files of a linked package and bumps the revision; the open page then swaps the client plugin in place. Any Plugin Manager operation on the row — turning it off and on again — performs that recomposition, and `hmr.root` in the profile patch would make file saves trigger it automatically.

## License

MIT — see [LICENSE](LICENSE).
