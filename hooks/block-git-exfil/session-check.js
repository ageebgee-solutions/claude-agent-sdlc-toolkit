#!/usr/bin/env node
'use strict';
// SessionStart hook for the Gatehouse plugin. Checks that the block-git-exfil
// guard can run in this session and warns, without blocking, when it cannot.
// Silent when everything works. Plain Node, no dependencies.
//
// If `node` itself is missing, this script cannot start either. Claude Code
// then reports the SessionStart hook error 'Executable not found in $PATH: "node"',
// which means the guard is off. See README.md in this folder.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const guard = path.join(__dirname, 'block-git-exfil.js');

function nodeOnPath() {
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? [''].concat((process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean))
    : [''];
  for (const d of dirs) {
    for (const e of exts) {
      try { if (fs.statSync(path.join(d, 'node' + e)).isFile()) return true; } catch (err) { /* keep looking */ }
    }
  }
  return false;
}

function runGuard(command) {
  const r = spawnSync(process.execPath, [guard], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    timeout: 4000,
  });
  return r.status;
}

const problems = [];
if (!nodeOnPath()) {
  problems.push('`node` is not on PATH, so the PreToolUse guard cannot start');
}
if (!fs.existsSync(guard)) {
  problems.push('the guard script is missing at ' + guard);
} else {
  const blockedStatus = runGuard('git remote add gatehouse-selftest https://example.invalid/x.git');
  const allowedStatus = runGuard('git status');
  if (blockedStatus !== 2 || allowedStatus !== 0) {
    problems.push('the guard self-test failed (expected exit 2 then 0, got ' + blockedStatus + ' then ' + allowedStatus + '); the script may not load');
  }
}

if (problems.length) {
  const msg = 'Gatehouse: the block-git-exfil guard is NOT active in this session: ' + problems.join('; ')
    + '. Bash and PowerShell commands will run unchecked. Install Node.js or fix the plugin, and keep the deny rules from docs/permission-baseline.md as a backstop.';
  process.stdout.write(JSON.stringify({
    systemMessage: msg,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: msg + ' Until it is fixed, do not add or change git remotes and do not push anywhere but origin; tell the user the guard is off.',
    },
  }) + '\n');
}
process.exit(0);
