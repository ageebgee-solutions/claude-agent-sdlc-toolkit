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
- any command whose text contains a domain from `denyDomains`

It sees through `&&`, `||`, `;`, `|`, newlines, `$(...)`, `git -C <path>`, `git.exe`, and PowerShell `& git`. It never prints the command to stderr, only the rule name. It blocks with exit code 2.

Ordinary work is untouched: `git push`, `git push -u origin x`, `git remote -v`, `gh pr merge`, and a commit message that happens to contain "remote add" all pass.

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

This is a tripwire, not a sandbox. It matches command text. Obfuscation (building the command in a variable, `base64 | sh`, a script file that runs git, a different tool like `curl` to an unlisted host, a language runtime's git library) gets past it. The real controls are least-privilege credentials, permission rules, and not letting untrusted content steer the agent.

## Test

```
node hooks/block-git-exfil/block-git-exfil.test.js
```
