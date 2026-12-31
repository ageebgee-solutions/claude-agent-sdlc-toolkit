'use strict';
// Plain Node, no dependencies. Run: node block-git-exfil.test.js
// The test cases live in vectors.json (the shared conformance spec, see VECTORS.md).
// This file is the Node runner for them, plus the Node-only SessionStart checks.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const script = path.join(__dirname, 'block-git-exfil.js');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'vectors.json'), 'utf8'));
if (vectors.schemaVersion !== 1) { console.log('FAIL: unsupported vectors schemaVersion ' + vectors.schemaVersion); process.exit(1); }

function run(stdin, env, preload) {
  const args = preload ? ['--require', preload, script] : [script];
  const r = spawnSync(process.execPath, args, { input: stdin, encoding: 'utf8', env: Object.assign({}, process.env, env || {}) });
  return { status: r.status, stderr: r.stderr };
}
const j = (tool, command) => JSON.stringify({ tool_name: tool, tool_input: { command } });

// Expand a "commandGen" parts list: {text} | {repeat, times} | {utf16leBase64}
function expand(parts) {
  return parts.map((p) => {
    if (p.text !== undefined) return p.text;
    if (p.repeat !== undefined) return p.repeat.repeat(p.times);
    return Buffer.from(p.utf16leBase64, 'utf16le').toString('base64');
  }).join('');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bge-'));
// Named configs from the vectors: { allowedRemotes, denyDomains } objects are written as JSON,
// { raw } is written verbatim (invalid on purpose), { missingFile } points at a path that does not exist.
const cfgPaths = {};
for (const name of Object.keys(vectors.configs)) {
  const c = vectors.configs[name];
  cfgPaths[name] = path.join(tmp, name + '.json');
  if (c.missingFile) continue;
  fs.writeFileSync(cfgPaths[name], c.raw !== undefined ? c.raw : JSON.stringify(c));
}

// Node-only harness: a preload that makes a builtin throw on a marker string (internal-error cases).
const thrower = path.join(tmp, 'throw.js');
fs.writeFileSync(thrower, "const o = String.prototype.toLowerCase; String.prototype.toLowerCase = function () { if (String(this).includes('GUARD_TEST_THROW')) throw new Error('x'); return o.call(this); };\n");

let pass = 0;
let fail = 0;
function check(name, ok) {
  if (ok) { pass++; } else { fail++; console.log('FAIL: ' + name); }
}

const counts = {};
for (const c of vectors.cases) {
  counts[c.category] = (counts[c.category] || 0) + 1;
  const command = c.commandGen ? expand(c.commandGen) : c.command;
  const stdin = c.rawStdin !== undefined ? c.rawStdin : j(c.tool, command);
  const env = c.config ? { BLOCK_GIT_EXFIL_CONFIG: cfgPaths[c.config] } : {};
  const label = '[' + c.id + '] ' + c.note;
  const t0 = Date.now();
  const r = run(stdin, env, c.harness === 'throw-preload' ? thrower : null);
  const ms = Date.now() - t0;
  for (const kind of c.checks) {
    if (kind === 'exit') {
      // For blocking cases the reported rule must also match (same check, so counts do not change).
      const ruleOk = c.expectExit !== 2 || c.expectRule === undefined || c.expectRule === null || r.stderr.startsWith('blocked: ' + c.expectRule + ' (');
      check('exit ' + c.expectExit + ' with rule "' + c.expectRule + '" ' + label + ' (got ' + r.status + ')', r.status === c.expectExit && ruleOk);
    } else if (kind === 'stderr-no-echo') {
      const needle = c.stderrMustNotInclude !== undefined ? c.stderrMustNotInclude : command;
      check('stderr must not echo command ' + label, !r.stderr.includes(needle));
    } else if (kind === 'time') {
      check('under ' + c.maxMs + ' ms ' + label + ' (took ' + ms + ' ms)', ms < c.maxMs);
    } else if (kind === 'exit-and-stderr-match') {
      check('exit ' + c.expectExit + ' and stderr matches "' + c.stderrMustMatch + '" ' + label, r.status === c.expectExit && new RegExp(c.stderrMustMatch).test(r.stderr));
    } else {
      check('unknown check kind "' + kind + '" in ' + c.id, false);
    }
  }
}

// SessionStart check (SEC-13-01). Node-only: not in the shared vectors.
const checkScript = path.join(__dirname, 'session-check.js');
function runCheck(scriptPath, env) {
  const r = spawnSync(process.execPath, [scriptPath], { input: '{}', encoding: 'utf8', env: Object.assign({}, process.env, env || {}) });
  return { status: r.status, stdout: r.stdout };
}
const ok = runCheck(checkScript);
check('session check: silent when guard works', ok.status === 0 && ok.stdout.trim() === '');
const noNodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bge-nonode-'));
const noNode = runCheck(checkScript, { PATH: noNodeDir, Path: noNodeDir });
check('session check: warns when node is not on PATH', noNode.status === 0 && /NOT active/.test(noNode.stdout) && /node/.test(noNode.stdout));
check('session check: warning is valid hook JSON', (() => { try { const o = JSON.parse(noNode.stdout); return o.hookSpecificOutput.hookEventName === 'SessionStart' && !!o.systemMessage; } catch (e) { return false; } })());
const brokenDir = path.join(tmp, 'broken');
fs.mkdirSync(brokenDir);
fs.copyFileSync(checkScript, path.join(brokenDir, 'session-check.js'));
fs.writeFileSync(path.join(brokenDir, 'block-git-exfil.js'), 'this is not javascript (');
const broken = runCheck(path.join(brokenDir, 'session-check.js'));
check('session check: warns when guard cannot load', broken.status === 0 && /self-test failed/.test(broken.stdout));
fs.unlinkSync(path.join(brokenDir, 'block-git-exfil.js'));
const missing = runCheck(path.join(brokenDir, 'session-check.js'));
check('session check: warns when guard is missing', missing.status === 0 && /missing/.test(missing.stdout));
fs.rmSync(noNodeDir, { recursive: true, force: true });

fs.rmSync(tmp, { recursive: true, force: true });
console.log('blocked cases: ' + (counts.blocked || 0) + ', allowed cases: ' + (counts.allowed || 0) + ', timed cases: ' + (counts.timed || 0) + ', total checks passed: ' + pass + ', failed: ' + fail);
process.exit(fail ? 1 : 0);
