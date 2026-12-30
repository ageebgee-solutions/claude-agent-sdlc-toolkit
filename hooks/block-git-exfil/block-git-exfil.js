#!/usr/bin/env node
'use strict';
// PreToolUse hook for Claude Code. Blocks git remote tampering, pushes to
// remotes you have not allowed, and commands that mention a denylisted domain.
// Re-scans commands passed to sh/bash/zsh -c, cmd /c, powershell/pwsh, iex,
// eval, env -S and xargs (up to MAX_DEPTH levels), text piped into a shell, and
// blocks pushes under GIT_CONFIG_*/GIT_DIR/GIT_SSH*/HOME-style overrides.
// Exit 2 = block (rule name on stderr, never the command). Exit 0 = allow.
// Internal errors, over-long commands and slow scans block (exit 2).
// This is a tripwire, not a sandbox. See README.md in this folder.

const fs = require('fs');
const path = require('path');

const DEFAULTS = { allowedRemotes: ['origin'], denyDomains: [] };
const MAX_DEPTH = 4; // nested wrapper levels that are followed; deeper is blocked
const MAX_CMD_CHARS = 65536; // longer commands are blocked unchecked
const TIME_BUDGET_MS = 3000; // a scan that takes longer is blocked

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
let started = Date.now();

function block(rule) {
  process.stderr.write('blocked: ' + rule + ' (block-git-exfil hook; ask the human owner to run it manually if legitimate)\n');
  process.exit(2);
}

function guardError() {
  try {
    process.stderr.write('blocked: guard error, blocked (block-git-exfil hook hit an internal error and could not check this command; '
      + 'simplify or split the command, or ask the human owner to run it manually)\n');
  } catch (e) { /* ignore */ }
  process.exit(2);
}
process.on('uncaughtException', guardError);

function overBudget() {
  if (Date.now() - started > TIME_BUDGET_MS) block('guard time budget exceeded; split the command or write a script file');
}

function hasDenied(text) {
  const l = text.toLowerCase();
  return cfg.denyDomains.some((d) => l.includes(d));
}

// Quote-aware tokenizer. Returns segments, each an array of unquoted tokens.
// dialect 'sh': backslash escapes any character, backtick is a substitution
//   (segment break), { } break only as standalone words.
// dialect 'ps': backtick escapes any character, backslash is literal.
// dialect 'cmd': caret escapes any character, backslash is literal.
// Separators outside quotes: ; & | newline ( ) and, as above, { } and backtick.
function splitSegments(cmd, dialect) {
  const sh = dialect === 'sh';
  const esc = sh ? '\\' : dialect === 'ps' ? '`' : '^';
  const n = cmd.length;
  const segs = [];
  let toks = [];
  let cur = '';
  let has = false;
  let q = null;
  const endTok = () => { if (has) toks.push(cur); cur = ''; has = false; };
  const endSeg = () => { endTok(); if (toks.length) segs.push(toks); toks = []; };
  for (let i = 0; i < n; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) { q = null; continue; }
      if (q === '"' && i + 1 < n) {
        if (sh && c === '\\' && '"\\$`\n'.includes(cmd[i + 1])) { const d = cmd[++i]; if (d !== '\n') cur += d; continue; }
        if (dialect === 'ps' && c === '`') { cur += cmd[++i]; continue; }
      }
      cur += c; continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === esc && i + 1 < n) {
      let d = cmd[++i];
      if (d === '\r' && cmd[i + 1] === '\n') { i++; continue; } // line continuation
      if (d === '\n') continue;
      cur += d; has = true; continue;
    }
    if (c === '`') { if (sh) { endSeg(); continue; } cur += c; has = true; continue; }
    if (c === '{' || c === '}') {
      // sh: a brace is a group keyword only as its own word; {}, -I{}, ${X} are text.
      const next = cmd[i + 1];
      const word = !has && (i + 1 === n || (c === '{' ? /\s/.test(next) : /[\s;&|)]/.test(next)));
      if (!sh || word) { endSeg(); continue; }
      cur += c; has = true; continue;
    }
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v' || (c !== '\n' && c !== '\r' && /\s/.test(c))) { endTok(); continue; }
    if (c === '\n' || c === '\r' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')') { endSeg(); continue; }
    cur += c; has = true;
  }
  endSeg();
  return segs;
}

// Bodies of $(...) (and, in sh, backtick) substitutions, evaluated as extra commands.
function extractSubshells(cmd, dialect) {
  const out = [];
  const re = dialect === 'sh' ? /\$\(([^()]*)\)|`([^`]*)`/g : /\$\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(cmd))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

const EXT = '(?:\\.exe|\\.cmd|\\.bat|\\.com)?';
const GIT_RE = new RegExp('(^|[\\\\/])git' + EXT + '$', 'i');
const GIT_DASHED_RE = new RegExp('^git-(push|send-pack|http-push|remote|config|fetch)' + EXT + '$', 'i');
const isGit = (t) => GIT_RE.test(t);
const GIT_GLOBAL_VAL = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix']);
const allowed = (r) => cfg.allowedRemotes.includes(r);
const base = (t) => t.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');

// Environment variables that can redirect a push without touching .git/config:
// injected config (GIT_CONFIG_*), another repo or exec path (GIT_DIR,
// GIT_EXEC_PATH), another global config (HOME, USERPROFILE, XDG_CONFIG_HOME),
// or a custom transport program (GIT_SSH*, GIT_PROXY_COMMAND).
const RISKY_ENV = 'GIT_CONFIG(?:_COUNT|_KEY_\\d+|_VALUE_\\d+|_PARAMETERS|_GLOBAL|_SYSTEM)?|GIT_DIR|GIT_EXEC_PATH|GIT_SSH(?:_COMMAND)?|GIT_PROXY_COMMAND|HOME|USERPROFILE|XDG_CONFIG_HOME';
// Assignment tokens: `NAME=value` as a command prefix, or with export/set/declare.
const RISKY_ASSIGN_RE = new RegExp('^(?:' + RISKY_ENV + ')=', 'i');
// PowerShell, matched on the raw text: $env:NAME = ..., Set-Item env:NAME, SetEnvironmentVariable('NAME', ...).
const RISKY_ENV_RES = [
  new RegExp('\\$\\{?env:(?:' + RISKY_ENV + ')\\}?\\s*=', 'i'),
  new RegExp('\\b(?:set-item|new-item|si|ni)\\b[^;|&\\n]{0,200}?\\benv:(?:' + RISKY_ENV + ')\\b', 'i'),
  new RegExp('SetEnvironmentVariable\\s*\\(\\s*[\'"](?:' + RISKY_ENV + ')[\'"]', 'i'),
];
let riskyEnv = false;

// Paths whose rewrite can redirect a later push.
const GITCFG_PATH_RE = /(^|[\\/])\.git[\\/]config(\.worktree)?$|(^|[\\/])\.gitconfig$|[\\/]\.config[\\/]git[\\/]config$/i;
const FILE_WRITERS = new Set(['tee', 'tee-object', 'out-file', 'add-content', 'set-content', 'ac', 'sc']);
const REDIR_OP_RE = /^(\d*|&)(>>?|>\||>&)$/;

function checkConfigFileWrite(toks, head) {
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    let target = null;
    if (REDIR_OP_RE.test(t)) target = toks[k + 1] || '';
    else if (t.includes('>')) target = t.slice(t.lastIndexOf('>') + 1);
    if (target && GITCFG_PATH_RE.test(target)) block('write to a git config file');
  }
  if (head !== null && FILE_WRITERS.has(head) && toks.some((t) => GITCFG_PATH_RE.test(t))) block('write to a git config file');
}

// `git -c key=value` keys that redirect a push or run arbitrary transport/credential code.
function checkConfigKey(kv) {
  if (/^(remote\.|url\.|branch\..*\.(pushremote|remote)\b)/.test(kv)) block('git -c remote/url override');
  if (/^(alias\.|include\.|includeif\.|core\.sshcommand|core\.gitproxy|credential\.)/.test(kv)) block('git -c alias/include/sshCommand/credential override');
}

const CONFIG_WRITE_RES = [
  /^remote\..*\.(url|pushurl)\b/, /^url\..*\.(pushinsteadof|insteadof)\b/,
  /^remote\.pushdefault\b/, /^branch\..*\.(pushremote|remote)\b/, /^include(if)?\./,
];

function checkGitSegment(args, viaXargs) {
  let i = 0;
  let dirOpt = false;
  while (i < args.length) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    if (a === '-c' || a === '--config-env') { checkConfigKey((args[i + 1] || '').toLowerCase()); i += 2; continue; }
    if (/^-c./.test(a) && !a.startsWith('--')) { checkConfigKey(a.slice(2).toLowerCase()); i++; continue; }
    if (a.startsWith('--config-env=')) { checkConfigKey(a.slice(13).toLowerCase()); i++; continue; }
    if (a === '--git-dir' || a.startsWith('--git-dir=') || a.startsWith('--exec-path=')) dirOpt = true;
    if (GIT_GLOBAL_VAL.has(a)) { i += 2; continue; }
    i++;
  }
  const sub = (args[i] || '').toLowerCase();
  const rest = args.slice(i + 1);

  // send-pack and http-push take a URL directly and skip remote names entirely.
  if (sub === 'send-pack' || sub === 'http-push') block('git ' + sub);
  // Another repository's config, or another git binary, decides where these go.
  if (dirOpt && /^(push|fetch|pull|remote)$/.test(sub)) block('git --git-dir/--exec-path with ' + sub);
  // Under xargs, stdin supplies more arguments we cannot see.
  if (viaXargs && (sub === 'remote' || sub === 'config')) block('git ' + sub + ' via xargs');

  if (sub === 'remote') {
    const first = rest.find((x) => !x.startsWith('-'));
    if (first && /^(add|set-url|rename|remove|rm)$/i.test(first)) block('git remote modification');
    return;
  }
  if (sub === 'config') {
    if (rest.some((x) => /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$/i.test(x))) return; // read-only
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k].toLowerCase();
      if (CONFIG_WRITE_RES.some((re) => re.test(t))) block('git config remote/url/include change');
      if (/^(core\.sshcommand|core\.gitproxy|credential\.)/.test(t)) block('git config sshCommand/credential change');
      // An alias that pushes, touches remotes, or runs a shell hides the real subcommand from later checks.
      if (/^alias\./.test(t) && /push|send-pack|remote|^\s*!/i.test(rest.slice(k + 1).join(' '))) block('git config alias that pushes, changes remotes or runs a shell');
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
    if (riskyEnv) block('git push with GIT_CONFIG_*/GIT_DIR/GIT_SSH*/HOME environment override');
  }
}

// Skip command prefixes: NAME=value, &, ., call, env [options], command, exec,
// time, nohup, builtin. Returns the index of the real command word, and the
// string `env -S` would split into a command, if any.
function skipPrefixes(toks) {
  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    const b = base(t);
    if (/^[A-Za-z_][A-Za-z0-9_:]*=/.test(t) || /^(&|\.|call)$/i.test(t)) { i++; continue; }
    if (b === 'env') {
      i++;
      while (i < toks.length && toks[i].startsWith('-')) {
        const o = toks[i];
        if (o === '--') { i++; break; }
        if (o === '-S' || o === '--split-string') return { idx: toks.length, split: toks.slice(i + 1).join(' ') };
        if (/^-S./.test(o)) return { idx: toks.length, split: [o.slice(2)].concat(toks.slice(i + 1)).join(' ') };
        if (o.startsWith('--split-string=')) return { idx: toks.length, split: [o.slice(15)].concat(toks.slice(i + 1)).join(' ') };
        i += /^(-u|-C|--unset|--chdir)$/.test(o) ? 2 : 1;
      }
      continue;
    }
    if (/^(command|exec|time|nohup|builtin)$/.test(b)) {
      i++;
      while (i < toks.length && toks[i].startsWith('-')) i += (b === 'exec' && toks[i] === '-a') ? 2 : 1;
      continue;
    }
    break;
  }
  return { idx: i, split: null };
}

function setsRiskyEnv(toks) {
  const h = (toks[0] || '').toLowerCase();
  if (/^(export|set|declare|typeset|local|readonly)$/.test(h)) return toks.some((t) => RISKY_ASSIGN_RE.test(t));
  const { idx } = skipPrefixes(toks);
  for (let k = 0; k < idx && k < toks.length; k++) if (RISKY_ASSIGN_RE.test(toks[k])) return true;
  return false;
}

// Arguments that are not redirections (or redirect targets).
function positionals(a) {
  const out = [];
  for (let k = 0; k < a.length; k++) {
    const t = a[k];
    if (/^(\d*|&)(<<?<?-?|>>?|>\||<>|>&|<&)$/.test(t)) { k++; continue; }
    if (/^(\d*|&)[<>]/.test(t)) continue;
    out.push(t);
  }
  return out;
}

const prefixOf = (n, full, min) => n.length >= min && full.startsWith(n);
const PS_VALUE_OPTS = ['executionpolicy', 'windowstyle', 'outputformat', 'inputformat', 'workingdirectory', 'configurationname',
  'configurationfile', 'settingsfile', 'psconsolefile', 'version', 'custompipename', 'encodedarguments'];
const PS_VALUE_ALIASES = new Set(['ep', 'ex', 'w', 'of', 'o', 'if', 'in', 'inp', 'wd', 'wo', 'v', 'ea', 'config']);
const PS_FLAGS = ['noprofile', 'nologo', 'noexit', 'noninteractive', 'sta', 'mta', 'login', 'interactive', 'help', 'noprofileloadtime'];
const PS_FLAG_ALIASES = new Set(['nop', 'noni', 'noe', 'nol', 'l', 'i', '?', 'h']);

// Re-scan the command string handed to a shell or eval-style wrapper.
// Returns the dialect of a shell that reads its commands from stdin, else null.
// Best effort: it follows the common forms, not every quoting trick.
function checkWrapper(w, rest, depth, dialect) {
  if (/^(sh|bash|zsh|dash|ksh|ash)$/.test(w)) {
    let hasC = false;
    let readsStdin = false;
    let i = 0;
    for (; i < rest.length; i++) {
      const x = rest[i];
      if (x === '--' || x === '-') { i++; break; }
      if (x.startsWith('--')) { if (x === '--rcfile' || x === '--init-file') i++; continue; }
      if (/^[-+][A-Za-z]+$/.test(x)) {
        if (x[0] === '-' && x.includes('c')) hasC = true;
        if (x[0] === '-' && x.includes('s')) readsStdin = true;
        if (x.includes('o') || x.includes('O')) i++; // -o option / -O shopt take a value
        continue;
      }
      break;
    }
    const pos = positionals(rest.slice(i));
    if (hasC) { if (pos.length) checkCommand(pos[0], depth + 1, 'sh'); return null; }
    return readsStdin || !pos.length ? 'sh' : null; // otherwise a script file we cannot see
  }
  if (w === 'cmd') {
    for (let i = 0; i < rest.length; i++) {
      const x = rest[i];
      if (/^\/\/?[ckr]$/i.test(x)) { checkCommand(rest.slice(i + 1).join(' '), depth + 1, 'cmd'); return null; }
      if (/^\/\/?[ckr]./i.test(x)) { checkCommand([x.replace(/^\/\/?[ckr]/i, '')].concat(rest.slice(i + 1)).join(' '), depth + 1, 'cmd'); return null; }
    }
    return positionals(rest).some((x) => !x.startsWith('/')) ? null : 'cmd';
  }
  if (w === 'powershell' || w === 'pwsh') {
    let i = 0;
    let unsure = false;
    for (; i < rest.length; i++) {
      const x = rest[i];
      if (!/^[-/]/.test(x) || x === '-') break;
      const n = x.replace(/^(--?|\/)/, '').toLowerCase();
      if (n === 'e' || n === 'ec' || prefixOf(n, 'encodedcommand', 2)) {
        let decoded = '';
        try { decoded = Buffer.from(rest[i + 1] || '', 'base64').toString('utf16le'); } catch (e) { /* ignore */ }
        checkCommand(decoded, depth + 1, 'ps');
        return null;
      }
      if (n === 'c' || n === 'cwa' || prefixOf(n, 'command', 2) || prefixOf(n, 'commandwithargs', 8)) {
        const r = rest.slice(i + 1);
        if (!r.length || r[0] === '-') return 'ps';
        checkCommand(r.join(' '), depth + 1, 'ps');
        return null;
      }
      if (n === 'f' || prefixOf(n, 'file', 2)) return rest[i + 1] === '-' ? 'ps' : null; // script contents are not visible
      if (PS_VALUE_ALIASES.has(n) || PS_VALUE_OPTS.some((o) => prefixOf(n, o, 3))) { i++; unsure = false; continue; }
      unsure = !(PS_FLAG_ALIASES.has(n) || PS_FLAGS.some((o) => prefixOf(n, o, 2)));
    }
    if (i >= rest.length || rest[i] === '-') return 'ps';
    // No -Command flag: Windows PowerShell treats the remaining text as a command.
    // Scan it once; if the last option was unknown it may have taken a value, so also scan from the next word.
    checkCommand(rest.slice(i).join(' '), depth + 1, 'ps');
    if (unsure && i + 1 < rest.length) checkCommand(rest.slice(i + 1).join(' '), depth + 1, 'ps');
    return null;
  }
  if (w === 'invoke-expression' || w === 'iex') {
    const r = /^-c(ommand)?$/i.test(rest[0] || '') ? rest.slice(1) : rest;
    if (!r.length) return 'ps'; // reads the pipeline
    checkCommand(r.join(' '), depth + 1, 'ps');
    return null;
  }
  if (w === 'eval') { checkCommand(rest.join(' '), depth + 1, 'sh'); return null; }
  if (w === 'xargs') {
    let k = 0;
    while (k < rest.length && rest[k].startsWith('-')) k += /^-[InLPsdEa]$/.test(rest[k]) ? 2 : 1;
    if (k < rest.length) checkSegments([rest.slice(k)], depth + 1, true, dialect);
    return null;
  }
  return null;
}

function checkSegments(segs, depth, viaXargs, dialect) {
  if (depth > MAX_DEPTH) block('nested shell wrappers too deep');
  overBudget();
  if (!riskyEnv && segs.some(setsRiskyEnv)) riskyEnv = true;
  let stdinDialect = null;
  for (const toks of segs) {
    const { idx, split } = skipPrefixes(toks);
    if (split !== null) checkCommand(split, depth + 1, 'sh');
    const head = idx < toks.length ? base(toks[idx]) : null;
    checkConfigFileWrite(toks, head);
    if (head === null) continue;
    if (isGit(toks[idx])) { checkGitSegment(toks.slice(idx + 1), viaXargs); continue; }
    const dashed = GIT_DASHED_RE.exec(base(toks[idx].replace(/^.*[\\/]/, '')));
    if (dashed) { checkGitSegment([dashed[1]].concat(toks.slice(idx + 1)), viaXargs); continue; }
    const s = checkWrapper(head, toks.slice(idx + 1), depth, dialect);
    if (s && !stdinDialect) stdinDialect = s;
  }
  // A shell reading stdin (`echo '...' | sh`, `bash -s <<< '...'`, `... | iex`):
  // the other words of this command may be its script, so scan them as commands.
  if (stdinDialect) {
    for (const toks of segs) {
      if (toks.length > 1) checkCommand(toks.slice(1).join(' '), depth + 1, stdinDialect);
      for (const t of toks) if (/\s/.test(t)) checkCommand(t, depth + 1, stdinDialect);
    }
  }
}

function checkCommand(cmd, depth, dialect) {
  if (depth > MAX_DEPTH) block('nested shell wrappers too deep');
  overBudget();
  if (hasDenied(cmd)) block('denylisted domain');
  if (!riskyEnv && RISKY_ENV_RES.some((re) => re.test(cmd))) riskyEnv = true;
  checkSegments(splitSegments(cmd, dialect), depth, false, dialect);
  for (const sub of extractSubshells(cmd, dialect)) checkSegments(splitSegments(sub, dialect), depth, false, dialect);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  started = Date.now();
  let input;
  try { input = JSON.parse(raw); } catch (e) {
    // Unparseable input: fail closed only when the text looks relevant.
    if (hasDenied(raw) || (/git/i.test(raw) && /(remote|push)/i.test(raw))) block('unparseable hook input mentioning git remote/push');
    process.exit(0);
  }
  try {
    const tool = input && input.tool_name;
    if (tool !== 'Bash' && tool !== 'PowerShell') process.exit(0);
    const cmd = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
    if (cmd.length > MAX_CMD_CHARS) block('command too long for the guard to check (over ' + MAX_CMD_CHARS + ' characters); split it or write a script file');
    checkCommand(cmd, 0, tool === 'PowerShell' ? 'ps' : 'sh');
  } catch (e) {
    guardError();
  }
  process.exit(0);
});
