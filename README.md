# dsh-plugin-codex-supervisor

Codex as supervisor and auditor for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

DSH's working model is good at execution and is not a reliable judge of its own work. This bundle gives it two ways to be checked by a different model, through the local `codex` CLI:

- **`codex_supervise`** — before or during a stretch of work, Codex derives the acceptance checks from the user's actual request, then approves the approach, orders changes, or rejects it. Phases: `plan`, `review`, `unblock`.
- **`codex_audit`** — before the work is called finished, Codex tests each claim as `VERIFIED`, `CONTRADICTED` or `UNVERIFIED`, reports findings ordered by severity, and returns a **repair plan** that would flip a failing verdict.
- A **Codex Supervisor** chip beside the input box opens the settings popover; the same form is on the plugin's page in **Settings → Plugins**.

## Install

Requirements: DeepSeek Harness with a Web profile, and the Codex CLI installed and signed in for the same user (`npm install -g @openai/codex`, then `codex login`).

```sh
npm install -g dsh-plugin-codex-supervisor
```

Then add it to a profile: **Settings → Plugins → Add plugin** and enter `dsh-plugin-codex-supervisor`. It appears in the bundle list with two switches — Supervisor and Auditor.

To try it from a checkout instead, point a profile at the directory:

```yaml
- insert:
    - id: codex-supervisor
      name: 'dsh-plugin-codex-supervisor'
```

## Configure

Click the Codex chip beside the input box, or open the plugin's page under **Settings → Plugins**. Supervisor and Auditor are independent: either one alone, both, or neither. With both off the plugin injects no prompt text and exposes no tools.

| Control | Effect |
|---|---|
| Supervisor | Adds `codex_supervise` and its guidance. |
| Auditor | Adds `codex_audit` and its guidance. |
| Model / Reasoning effort | Follow Codex's own configuration, or pin a value from the catalog Codex advertises. |
| Codex executable | Empty detects the CLI on `PATH`. |
| Timeout | Deadline for one call, in seconds. |

Settings live in `$DSH_HOME/codex-supervisor/settings.json`. The row's `config` only seeds a profile that has never opened the panel.

## Why the evidence is collected by the host

A brief written by the agent under test cannot produce an independent judgment: the agent passes on whatever it wrongly believes. So `lib/evidence.js` reads the original human requests out of the session log, records the tool calls and raw results, and observes `git status` / `git diff HEAD`. The agent's own account is labeled unverified and is only a claim to test. That distinction is the plugin's actual value, and `tests/roles.test.mjs` asserts it.

## Development

```sh
npm test
```

The plugin imports no DSH packages, so it resolves from its own directory. Cordis passes the row's raw `config` to `apply`, which normalizes it; there is no schema-declared config, so the host generates no form. The panel is the form: `client.js` registers the composer chip plus the same form in `plugins.bundle.config` and `plugins.row.config`, and `lib/panel-route.js` serves it over the authenticated connection.

### Reloading after an edit

Plugin modules are served `immutable` with a revision in the request URL, so a page refresh alone keeps the old bytes. A profile recomposition re-imports the changed files of a linked package and bumps the revision; the open page then swaps the client plugin in place. Any Plugin Manager operation on the row — turning it off and on again — performs that recomposition, and `hmr.root` in the profile patch would make file saves trigger it automatically.

### Publishing

```sh
npm test            # also runs automatically through prepublishOnly
npm pack --dry-run  # confirm the file list
npm publish
```

The manifest declares `dsh.bundle.patch` and `dsh.client`, so an installed copy is a complete bundle: patch, Host plugin, browser panel, locale, icon and detail document. There is no build step.

## License

MIT — see [LICENSE](LICENSE).
