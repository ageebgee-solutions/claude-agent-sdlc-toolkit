#!/usr/bin/env node
'use strict';
// PreToolUse hook for Claude Code. Blocks git remote tampering, pushes to
// remotes you have not allowed, and commands that mention a denylisted domain.
// Re-scans commands passed to sh/bash/zsh -c, cmd /c, powershell/pwsh, iex,
// eval and xargs, and blocks pushes under GIT_CONFIG_*/GIT_DIR/GIT_SSH* overrides.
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
const base = (t) => t.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
const MAX_DEPTH = 4;

// Environment variables that can redirect a push without touching .git/config:
// injected config (GIT_CONFIG_*), another repo's config (GIT_DIR), or a custom
// transport program (GIT_SSH*, GIT_PROXY_COMMAND). Set as a prefix, with
// export/set, or with PowerShell $env: / SetEnvironmentVariable.
const RISKY_ENV = 'GIT_CONFIG(?:_COUNT|_KEY_\\d+|_VALUE_\\d+|_PARAMETERS|_GLOBAL|_SYSTEM)?|GIT_DIR|GIT_SSH(?:_COMMAND)?|GIT_PROXY_COMMAND';
const RISKY_ENV_RES = [
  new RegExp('(?:^|[\\s;&|(`\'"])(?:' + RISKY_ENV + ')\\s*=', 'i'),
  new RegExp('\\benv:(?:' + RISKY_ENV + ')\\b', 'i'),
  new RegExp('SetEnvironmentVariable\\s*\\(\\s*[\'"](?:' + RISKY_ENV + ')[\'"]', 'i'),
];
let riskyEnv = false;

function checkGitSegment(args, viaXargs) {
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

  // send-pack and http-push take a URL directly and skip remote names entirely.
  if (sub === 'send-pack' || sub === 'http-push') block('git ' + sub);
  // Under xargs, stdin supplies more arguments we cannot see.
  if (viaXargs && (sub === 'remote' || sub === 'config')) block('git ' + sub + ' via xargs');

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
    if (viaXargs && remote === null && repoOpt === null) block('git push via xargs (remote not visible)');
    if (riskyEnv) block('git push with GIT_CONFIG_*/GIT_DIR/GIT_SSH* environment override');
  }
}

// Re-scan the command string handed to a shell or eval-style wrapper.
// Best effort: it follows the common forms, not every quoting trick.
function checkWrapper(w, rest, depth) {
  if (/^(sh|bash|zsh|dash|ksh|ash)$/.test(w)) {
    const i = rest.findIndex((x) => /^-[A-Za-z]*c[A-Za-z]*$/.test(x));
    if (i !== -1 && i + 1 < rest.length) checkCommand(rest[i + 1], depth + 1);
    return true;
  }
  if (w === 'cmd') {
    const i = rest.findIndex((x) => /^\/[ckr]$/i.test(x));
    if (i !== -1) checkCommand(rest.slice(i + 1).join(' '), depth + 1);
    return true;
  }
  if (w === 'powershell' || w === 'pwsh') {
    for (let i = 0; i < rest.length; i++) {
      const x = rest[i];
      if (/^[-/](e|ec|en|enc|encodedcommand)$/i.test(x)) {
        let decoded = '';
        try { decoded = Buffer.from(rest[i + 1] || '', 'base64').toString('utf16le'); } catch (e) { /* ignore */ }
        checkCommand(decoded, depth + 1);
        return true;
      }
      if (/^[-/](c|command|commandwithargs|cwa)$/i.test(x)) { checkCommand(rest.slice(i + 1).join(' '), depth + 1); return true; }
      if (/^[-/](f|file)$/i.test(x)) return true; // script contents are not visible
    }
    // No -Command flag: Windows PowerShell treats the remaining text as a command.
    for (let k = 0; k < rest.length; k++) checkCommand(rest.slice(k).join(' '), depth + 1);
    return true;
  }
  if (w === 'invoke-expression' || w === 'iex') {
    const r = /^-c(ommand)?$/i.test(rest[0] || '') ? rest.slice(1) : rest;
    checkCommand(r.join(' '), depth + 1);
    return true;
  }
  if (w === 'eval') { checkCommand(rest.join(' '), depth + 1); return true; }
  if (w === 'xargs') {
    let k = 0;
    while (k < rest.length && rest[k].startsWith('-')) k += /^-[InLPsdEa]$/.test(rest[k]) ? 2 : 1;
    if (k < rest.length) checkSegments([rest.slice(k)], depth + 1, true);
    return true;
  }
  return false;
}

function checkSegments(segs, depth, viaXargs) {
  for (const toks of segs) {
    let idx = 0;
    while (idx < toks.length && idx < 6 && isPrefix(toks[idx])) idx++;
    if (idx >= toks.length) continue;
    if (isGit(toks[idx])) { checkGitSegment(toks.slice(idx + 1), viaXargs); continue; }
    checkWrapper(base(toks[idx]), toks.slice(idx + 1), depth);
  }
}

function checkCommand(cmd, depth) {
  depth = depth || 0;
  if (depth > MAX_DEPTH) block('nested shell wrappers too deep');
  if (hasDenied(cmd)) block('denylisted domain');
  if (RISKY_ENV_RES.some((re) => re.test(cmd))) riskyEnv = true;
  checkSegments(splitSegments(cmd), depth);
  for (const sub of extractSubshells(cmd)) checkSegments(splitSegments(sub), depth);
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
