# Changelog

Release notes for each tagged version are on the [GitHub releases page](https://github.com/ageebgee-solutions/claude-agent-sdlc-toolkit/releases). This file starts at v0.7.0; earlier versions are described only there.

The plugin's `version` in `.claude-plugin/plugin.json` must match the release tag (`v0.7.0` means `"version": "0.7.0"`). Installed plugins only update when that string changes.

## Unreleased (planned v0.7.0)

### Added

- **Claude Code plugin.** The repository is now a plugin named `sdlc-toolkit` and a marketplace named `ageebgee-solutions`. Install with `/plugin marketplace add ageebgee-solutions/claude-agent-sdlc-toolkit`, then `/plugin install sdlc-toolkit@ageebgee-solutions`. Files: `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`.
- **`/sdlc-toolkit:start-project <request>`** (`skills/start-project/SKILL.md`): starts the engineering manager workflow in the current session, using the plugin-scoped role names and the playbooks bundled in the plugin.
- **`hooks/hooks.json`**: when the plugin is enabled, the existing `block-git-exfil` hook runs on every Bash and PowerShell tool call. It needs `node` on `PATH`.

### Unchanged

- The copy-install flow. `agents/`, `playbooks/`, and `hooks/block-git-exfil/` are where they were, and the role files are unchanged.
