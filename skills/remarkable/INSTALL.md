# Using the skill with Capy, Codex and Antigravity

`skills/remarkable/` is the canonical skill. It is one folder with one `SKILL.md`, one contract and one
wrapper script; the installers below only put that folder where an agent looks, so there is never a second
copy to drift.

Nothing here edits an agent's existing installation unless you point it at one. The paths are the
published discovery locations at the time of writing; if an agent looks elsewhere, pass `--prefix`.

| agent | scope | location it reads | install |
| --- | --- | --- | --- |
| Capy | repository | `<repo>/.agents/skills/remarkable/` (preferred) or `<repo>/.claude/skills/remarkable/` | `skills/remarkable/install.sh --target repo` |
| Codex | repository | `$REPO_ROOT/.agents/skills/remarkable/` | `skills/remarkable/install.sh --target repo` |
| Codex | personal | `~/.agents/skills/remarkable/` | `skills/remarkable/install.sh --target codex` |
| Antigravity | workspace | `<workspace>/.agents/skills/remarkable/` | `skills/remarkable/install.sh --target repo` |
| Antigravity | personal | `~/.gemini/config/skills/remarkable/` (also `~/.agents/skills/`) | `skills/remarkable/install.sh --target antigravity` |

Capy also loads skills from a Drive scope (`skills/<name>/` outside git); copy this folder there if a team
needs it in every Capy thread rather than in one repository.

## Install

```bash
cd <repo>
pnpm install && pnpm build          # the CLI the skill drives
skills/remarkable/install.sh --target all      # or one target from the table
```

- Default is a symlink, so editing `skills/remarkable/` updates every agent at once. `--copy` makes a
  standalone copy (for a machine without this checkout); then re-run to update.
- `--uninstall` removes only the paths it created.
- `--prefix <dir>` installs somewhere else, for an agent that documents another folder.

## How each agent finds the executable

The skill never hardcodes a path. `skills/remarkable/scripts/remarkable` resolves, in order:

1. `$REMARKABLE_CLI` — a path to an entry point such as `packages/cli/dist/main.js`;
2. `remarkable` on `PATH` — from `pnpm --filter @remarkable/cli link --global` (the package ships a `bin`);
3. the checkout the skill lives in: `<repo>/packages/cli/dist/main.js`, also reachable from a symlinked skill
   folder because the wrapper resolves its own real path;
4. `$REMARKABLE_REPO/packages/cli/dist/main.js`.

A copied skill in `~/.agents/skills` has no checkout around it, so give it `$REMARKABLE_CLI` or the PATH
install. If nothing resolves, the wrapper prints exactly what it tried and `pnpm build` as the fix.

`bin/remarkable` at the repository root is the zero-install equivalent for a checkout:
`./bin/remarkable list --json`.

## What the agent learns

The skill teaches the safe order — preflight, read, send, convert, judge warnings, verify evidence,
recover — and points at `references/` for the full contract, recipes and recovery table. It never
re-implements sync: every action is one engine call, so the CLI, the local API and the app cannot disagree.

## Notes

- Fixture mode needs no account; `--home <dir>` isolates a demo. Real account work needs pairing
  (`remarkable auth login --code <code>`), after which the token lives in the keychain and `auth status`
  reports only its source.
- `docs/agents.md` is the human-facing overview; `references/cli-contract.md` is what a script may rely on.
