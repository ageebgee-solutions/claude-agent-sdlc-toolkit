#!/usr/bin/env node
'use strict';
// PreToolUse hook for Claude Code. Blocks git remote tampering, pushes to
// remotes you have not allowed, and commands that mention a denylisted domain.
// Exit 2 = block (rule name on stderr, never the command). Exit 0 = allow.
// This is a tripwire, not a sandbox. See README.md in this folder.

const fs = require('fs');
const path = require('path');

const DEFAULTS = { allowedRemotes: ['origin'], denyDomains: [] };

function loadConfig() {
  const file = process.env.BLOCK_GIT_EXFIL_CONFIG || path.join(__dirname, 'block-git-exfil.config.json');
  const cfg = { allowedRemotes: DEFAULTS.allowedRemotes.slice(), denyDomains: [] };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && Array.isArray(j.allowedRemotes) && j.allowedRemotes.every((x) => typeof x === 'string') && j.allowedRemotes.length) {
      cfg.allowedRemotes = j.allowedRemotes;
    }
    if (j && Array.isArray(j.denyDomains)) {
      cfg.denyDomains = j.denyDomains.filter((x) => typeof x === 'string' && x).map((x) => x.toLowerCase());
    }
  } catch (e) { /* missing or invalid config: use defaults and continue */ }
  return cfg;
}

const cfg = loadConfig();

function block(rule) {
  process.stderr.write('blocked: ' + rule + ' (block-git-exfil hook; ask the human owner to run it manually if legitimate)\n');
  process.exit(2);
}

function hasDenied(text) {
  const l = text.toLowerCase();
  return cfg.denyDomains.some((d) => l.includes(d));
}

// Quote-aware tokenizer. Returns segments, each an array of unquoted tokens.
// Separators outside quotes: ; & | newline ( ) { } and backtick.
function splitSegments(cmd) {
  const segs = [];
  let toks = [];
  let cur = '';
  let has = false;
  let q = null;
  const endTok = () => { if (has) toks.push(cur); cur = ''; has = false; };
  const endSeg = () => { endTok(); if (toks.length) segs.push(toks); toks = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) { q = null; continue; }
      if (q === '"' && c === '\\' && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) { cur += cmd[++i]; continue; }
      cur += c; continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === '\\' && cmd[i + 1] === '\n') { i++; continue; }
    if (c === '`') { endSeg(); continue; }
    if (/\s/.test(c) && c !== '\n' && c !== '\r') { endTok(); continue; }
    if (c === '\n' || c === '\r' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '{' || c === '}') { endSeg(); continue; }
    cur += c; has = true;
  }
  endSeg();
  return segs;
}

// Bodies of $(...) and backtick substitutions, evaluated as extra commands.
function extractSubshells(cmd) {
  const out = [];
  const re = /\$\(([^()]*)\)|`([^`]*)`/g;
  let m;
  while ((m = re.exec(cmd))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

const isGit = (t) => /(^|[\\/])git(\.exe)?$/i.test(t);
const isPrefix = (t) => /^[A-Za-z_][A-Za-z0-9_:]*=/.test(t) || /^(&|\.|call|command|env|exec|time|nohup)$/i.test(t);
const GIT_GLOBAL_VAL = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix']);
const allowed = (r) => cfg.allowedRemotes.includes(r);

function checkGitSegment(args) {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    if (a === '-c' || a === '--config-env') {
      const kv = (args[i + 1] || '').toLowerCase();
      if (/^(remote\.|url\.|branch\..*\.(pushremote|remote)\b)/.test(kv)) block('git -c remote/url override');
      i += 2; continue;
    }
    if (/^-c./.test(a) && !a.startsWith('--')) {
      if (/^-c(remote\.|url\.)/i.test(a)) block('git -c remote/url override');
      i++; continue;
    }
    if (/^--config-env=/.test(a)) {
      if (/^--config-env=(remote\.|url\.)/i.test(a)) block('git -c remote/url override');
      i++; continue;
    }
    if (GIT_GLOBAL_VAL.has(a)) { i += 2; continue; }
    i++;
  }
  const sub = (args[i] || '').toLowerCase();
  const rest = args.slice(i + 1);

  if (sub === 'remote') {
    const first = rest.find((x) => !x.startsWith('-'));
    if (first && /^(add|set-url|rename|remove|rm)$/i.test(first)) block('git remote modification');
    return;
  }
  if (sub === 'config') {
    if (rest.some((x) => /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$/i.test(x))) return; // read-only
    const joined = rest.join(' ').toLowerCase();
    if (/\bremote\.[^\s]*\.(url|pushurl)\b/.test(joined) || /\burl\.[^\s]*\.(pushinsteadof|insteadof)\b/.test(joined)
      || /\bremote\.pushdefault\b/.test(joined) || /\bbranch\.[^\s]*\.(pushremote|remote)\b/.test(joined)) {
      block('git config remote/url change');
    }
    return;
  }
  if (sub === 'push') {
    let remote = null;
    let repoOpt = null;
    let bulk = false;
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k];
      const al = a.toLowerCase();
      if (al === '--mirror' || al.startsWith('--mirror=')) block('push in mirror mode');
      if (a.startsWith('-')) {
        if (al === '--all' || al === '--tags' || al === '--branches') bulk = true;
        if (al.startsWith('--repo=')) { repoOpt = a.slice(7); continue; }
        if (al === '--repo') { repoOpt = rest[++k] || ''; continue; }
        if (al === '--receive-pack' || al === '--exec' || al === '-o' || al === '--push-option' || al === '--recurse-submodules') { k++; continue; }
        continue;
      }
      if (remote === null) remote = a;
    }
    if (repoOpt !== null && !allowed(repoOpt)) block('git push to non-allowed remote (--repo)');
    if (remote !== null && !allowed(remote)) block(bulk ? 'git push --all/--tags to non-allowed remote' : 'git push to non-allowed remote');
  }
}

function checkSegments(segs) {
  for (const toks of segs) {
    let idx = 0;
    while (idx < toks.length && idx < 6 && isPrefix(toks[idx])) idx++;
    if (idx < toks.length && isGit(toks[idx])) checkGitSegment(toks.slice(idx + 1));
  }
}

function checkCommand(cmd) {
  if (hasDenied(cmd)) block('denylisted domain');
  checkSegments(splitSegments(cmd));
  for (const sub of extractSubshells(cmd)) checkSegments(splitSegments(sub));
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let input;
  try { input = JSON.parse(raw); } catch (e) {
    // Fail closed only when the unparseable text looks relevant.
    if (hasDenied(raw) || (/git/i.test(raw) && /(remote|push)/i.test(raw))) block('unparseable hook input mentioning git remote/push');
    process.exit(0);
  }
  const tool = input && input.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') process.exit(0);
  const cmd = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
  checkCommand(cmd);
  process.exit(0);
});
