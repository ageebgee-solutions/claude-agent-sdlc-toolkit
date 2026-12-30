# block-git-exfil

A Claude Code `PreToolUse` hook that stops a coding agent from quietly sending your repository somewhere else. It is a tripwire for the attack described in the [indirect prompt injection playbook](../../playbooks/indirect-prompt-injection.md) and the README section "Untrusted content and repository egress".

Node only, no dependencies.

## What it blocks

For the `Bash` and `PowerShell` tools:

- `git remote add`, `set-url`, `rename`, `remove`, `rm`
- `git config` writes to `remote.*.url`, `remote.*.pushurl`, `url.*.insteadOf`, `url.*.pushInsteadOf`, `remote.pushDefault`, `branch.*.remote`, `branch.*.pushRemote` (read-only `--get` / `--list` is allowed)
- `git -c remote.…` and `git -c url.…` overrides
- `git push` to any remote not in `allowedRemotes` (default `["origin"]`), including a URL, `--repo`, and `--all` / `--tags` to such a remote
- `git push --mirror`, to any remote
- `git send-pack` and `git http-push`, which take a URL and skip remote names
- `git push` when the same command sets `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG`, `GIT_DIR`, `GIT_SSH`, `GIT_SSH_COMMAND` or `GIT_PROXY_COMMAND`, as a prefix, with `export` / `set`, or with PowerShell `$env:` / `SetEnvironmentVariable`
- under `xargs`, `git push` with no visible remote, and `git remote` / `git config` (stdin supplies arguments it can't see)
- any command whose text contains a domain from `denyDomains`

It sees through `&&`, `||`, `;`, `|`, newlines, `$(...)`, `git -C <path>`, `git.exe`, and PowerShell `& git`. It also re-scans the command handed to `sh` / `bash` / `zsh` / `dash` / `ksh -c`, `cmd /c`, `powershell` / `pwsh` (`-Command`, `-EncodedCommand`, or bare text), `Invoke-Expression` / `iex`, `eval`, and `xargs`, nested up to four levels (deeper nesting is blocked). It never prints the command to stderr, only the rule name. It blocks with exit code 2.

Ordinary work is untouched: `git push`, `git push -u origin x`, `git remote -v`, `gh pr merge`, `bash -c "git push origin main"`, `git ls-files -m | xargs git add`, `GIT_TERMINAL_PROMPT=0 git push origin main`, and a commit message that happens to contain "remote add" all pass.

One deliberate false positive: `GIT_SSH_COMMAND="ssh -i key" git push origin main` is blocked, because the same variable can point the transport anywhere. Run that push yourself, or set `core.sshCommand` in your own git config.

## Requirements and what happens when it can't run

The guard needs `node` on `PATH`. **If `node` is missing, crashes, or times out, the guard fails open**: Claude Code treats a hook that can't start as a non-blocking error and runs the command anyway (Claude Code 2.1.358 shows the warning "A hook gave no usable answer, so it didn't check this action."). Keep the deny rules in [docs/permission-baseline.md](../../docs/permission-baseline.md) in your settings as the backstop; they don't depend on Node.

To make that visible, the plugin also runs `session-check.js` at session start. It is silent when the guard works. When the guard script is missing or fails a self-test, it prints a warning to you and tells Claude the guard is off. If `node` itself is missing, the check can't start either, and Claude Code reports a `SessionStart` hook error with `Executable not found in $PATH: "node"`. Either message means the guard is **not** protecting that session.

To check by hand that it is active, ask Claude to run `git remote add test https://example.invalid/x.git` in a scratch repo. You should see `blocked: git remote modification`.

### Opt-in: fail closed

If you want a hard gate, add `"onFailure": "block"` to the `PreToolUse` hook entry (Claude Code v2.1.295 or later; source: https://code.claude.com/docs/en/hooks, checked 2026-12-30). Then a guard that can't start blocks the tool call instead of allowing it. The cost: with no working `node`, **every** Bash and PowerShell call is blocked until you install Node or disable the hook, and a slow machine that hits the 10-second timeout blocks that call too. The plugin does not set this by default. For a copy install, put it in your own settings:

```json
{ "type": "command", "command": "node", "args": ["<path>/block-git-exfil.js"], "timeout": 10, "onFailure": "block" }
```

With the plugin there is no per-user switch yet. Copy this folder somewhere stable and add the entry above to your own `settings.json` as well. It runs alongside the plugin's copy, and a block from either one stops the call. Don't edit the plugin's cached `hooks.json`; updates replace it.

## Configuration

`block-git-exfil.config.json`, next to the script:

```json
{ "allowedRemotes": ["origin"], "denyDomains": [] }
```

- `allowedRemotes`: remote names a push may target. Add `"upstream"` if your workflow pushes there.
- `denyDomains`: case-insensitive substrings. It ships empty. You can seed it from public reports; one defanged example from the Unit 42 report is `gitcopies[.]com` (write it as `gitcopies.com` in the config). Source: Unit 42 / The Hacker News, 2026-12-08, "531 Websites Try to Trick AI Coding Agents Into Handing Over Entire Git Repositories".

A missing or invalid config falls back to the defaults. Set `BLOCK_GIT_EXFIL_CONFIG` to point at a different file (the tests use this). If the hook input cannot be parsed, it blocks only when the raw text mentions git with push or remote, or a denylisted domain.

## Install

Copy the folder into your project (for example `.claude/hooks/block-git-exfil/`) and add this to `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell",
        "hooks": [
          { "type": "command", "command": "node \"<path>/block-git-exfil.js\"" }
        ]
      }
    ]
  }
}
```

Pair it with the permission rules in [docs/permission-baseline.md](../../docs/permission-baseline.md).

## Limitations

This is a tripwire, not a sandbox. It matches command text, and its wrapper handling is best effort for common quoting, not a full shell parser. Known gaps:

- Obfuscation: building the command in a variable (`g=git; $g push evil`), `base64 -d | sh`, string concatenation, aliases or functions.
- Code it can't see: a script file that runs git (`bash deploy.sh`, `pwsh -File x.ps1`), `git` aliases defined in config, git hooks, a language runtime's git library.
- Other tools: `curl` or `gh api` to an unlisted host, `git bundle` plus an upload, `git subtree push`.
- Wrappers it doesn't unwrap: `sudo`, `nice`, `timeout`, `env -S`, `find -exec`, `ssh host '...'`, `Start-Process`.
- Environment set in an earlier, separate tool call or in your shell profile. Only the text of the current command is checked.
- **File edits.** The hook's matcher is `Bash|PowerShell`. An Edit or Write tool call that rewrites `.git/config` (for example a new `pushurl`), followed by a plain `git push origin`, is not caught. Add the `Edit(**/.git/config)` deny rule from [docs/permission-baseline.md](../../docs/permission-baseline.md).

The real controls are least-privilege credentials, permission rules, and not letting untrusted content steer the agent.

## Test

```
node hooks/block-git-exfil/block-git-exfil.test.js
```
