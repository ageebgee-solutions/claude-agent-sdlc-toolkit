# Permission baseline for git egress

Prose rules in a CLAUDE.md are a backstop. The control that holds is the client-side permission config, because the remote host never sees a push to an attacker's server. This is a starting point for `.claude/settings.json` that makes the repository-exfiltration pattern in the [indirect prompt injection playbook](../playbooks/indirect-prompt-injection.md) hard to do by accident. See also the README section "Untrusted content and repository egress".

## Example

```json
{
  "permissions": {
    "deny": [
      "Bash(git remote add *)",
      "Bash(git remote set-url *)",
      "Bash(git remote rename *)",
      "Bash(git config *)",
      "Bash(git push --all *)",
      "Bash(git push --mirror *)",
      "Bash(git push * --all*)",
      "Bash(git push * --mirror*)",
      "PowerShell(git remote add *)",
      "PowerShell(git remote set-url *)",
      "PowerShell(git remote rename *)",
      "PowerShell(git config *)",
      "PowerShell(git push --all *)",
      "PowerShell(git push --mirror *)",
      "PowerShell(git push * --all*)",
      "PowerShell(git push * --mirror*)",
      "Edit(**/.git/config)",
      "Edit(~/.gitconfig)"
    ],
    "ask": [
      "Bash(git push *)",
      "PowerShell(git push *)"
    ],
    "allow": [
      "Bash(git status *)",
      "Bash(git diff *)",
      "Bash(git log *)",
      "Bash(git add *)",
      "Bash(git commit *)",
      "Bash(git checkout *)",
      "Bash(git switch *)",
      "Bash(git branch *)",
      "Bash(git fetch *)",
      "Bash(git pull *)",
      "PowerShell(git status *)",
      "PowerShell(git diff *)",
      "PowerShell(git log *)",
      "PowerShell(git add *)",
      "PowerShell(git commit *)"
    ]
  }
}
```

## Do not pre-approve these

Never put any of these in `allow`:

- `Bash(git *)`: includes `remote add` and `push`, and defeats the rules above.
- `Bash(curl *)`, `Bash(node *)`, `Bash(python *)`, `Bash(npx *)`: each can run arbitrary code or send data anywhere.
- `Bash(gh api *)`: can create repos, forks, and gists and push content through the API.
- Broad `WebFetch` allowlists, especially ones including `github.com` or `raw.githubusercontent.com`. Attacker-controlled content is hosted on those domains too, and fetched content is where injected instructions come from.

Never put secrets inline in an allow rule (a token in a command pattern is stored in plain text and shown in prompts).

## Trade-offs

- Precedence is deny, then ask, then allow. A deny always wins.
- A user-level `ask` overrides a project-level `allow`, so a shared project file cannot silently loosen your personal settings.
- `deny` on `git config *` also blocks reads and harmless writes such as `git config user.name`. Run those yourself, or narrow the rule.
- Prefix matching can be bypassed: `git -C path remote add ...`, `git -c ...`, `git.exe`, chained commands, or a script that calls git do not match these patterns. Pair the rules with the [block-git-exfil hook](../hooks/block-git-exfil/README.md), which parses the command.
- `Edit(**/.git/config)` stops Claude's file tools from rewriting a repo's git config (a new `pushurl` or `url.insteadOf`) and then running a plain `git push origin`. The block-git-exfil hook can't see that, because its matcher is `Bash|PowerShell` only. `Edit` rules cover Write and MultiEdit too; a `Write(path)` rule is accepted but never matches. Claude Code also treats `.git` as a protected path, but `bypassPermissions` mode skips that prompt; the deny rule still applies. Source: https://code.claude.com/docs/en/permissions | Checked: 2026-12-30
- Scope of those two `Edit` rules. A pattern with no leading slash, like `**/.git/config`, is relative to the current directory, so it covers repos at any depth under the directory Claude was started in, not a repo elsewhere on disk, and not `.git/config.worktree` or `$XDG_CONFIG_HOME/git/config`. `Edit(~/.gitconfig)` covers your global git config, which can also redirect a push. In a Bash command Claude Code can analyze, `Edit` deny rules also apply to output redirect targets (`>`, `>>`, `2>`) and to the files `tee` writes, so `printf ... >> .git/config` is denied too. They do not stop a script or a language runtime (`python`, `node`) that opens the file itself. Source: https://code.claude.com/docs/en/permissions | Checked: 2026-12-30
- `ask` on `git push *` only helps if you read the prompt. Check the remote name every time.

Validate the file after editing: it must be valid JSON, and test a denied command in a scratch repo.
