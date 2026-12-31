# Conformance vectors for `block-git-exfil`

`vectors.json` is the language-neutral test spec for the guard. The Node test (`block-git-exfil.test.js`) reads it, and any other implementation of the guard (for example a Go port) should read the same file and pass every case. **This file is the conformance spec: if two implementations disagree on a case, the vectors decide, and a fix lands in the Node guard and the vectors first.**

The command strings are inert test data. Nothing in the file is executed; the guard only reads the text. Payloads such as `git remote add ...` are what the guard exists to catch.

## Hook contract under test

The guard reads one JSON event on stdin: `{"tool_name": ..., "tool_input": {"command": ...}}`. It exits `0` to allow and `2` to block, writes nothing to stdout, and on a block writes one line to stderr: `blocked: <rule name> (block-git-exfil hook; ...)`. The command text is never echoed to stderr.

## File layout

```
{
  "schemaVersion": 1,
  "description": "...",
  "counting": { ... },          // how the totals are made up (see below)
  "configs": { "<name>": ... }, // named config files used by cases
  "cases": [ ... ]
}
```

### `configs`

Each entry is written to a temp file by the runner, and the case's `config` field selects it by setting the environment variable `BLOCK_GIT_EXFIL_CONFIG` to that file's path.

| Shape | Meaning |
|---|---|
| `{ "allowedRemotes": [...], "denyDomains": [...] }` | Written as JSON. |
| `{ "raw": "..." }` | Written verbatim (used for an invalid config). |
| `{ "missingFile": true }` | Path is passed but the file is not created. |

A case with no `config` runs with `BLOCK_GIT_EXFIL_CONFIG` unset (default config).

### Case fields

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable unique id. Prefixes: `blk-` blocked, `alw-` allowed, `tim-` timed, `lim-` limits, `int-` internal error, `cfg-` config, `raw-` unparseable input. Ids never change once published. |
| `category` | yes | `blocked`, `allowed`, `timed`, `limits`, `internal-error`, `config`, `unparseable`. |
| `tool` | with `command`/`commandGen` | Value for `tool_name`, for example `Bash`, `PowerShell`, `Read`. |
| `command` | one of three | Literal command string for `tool_input.command`. |
| `commandGen` | one of three | Command built from parts, for inputs too large or too awkward to store. See below. |
| `rawStdin` | one of three | Exact stdin bytes to send instead of a JSON event (unparseable-input cases). May be empty. |
| `config` | no | Name from `configs`. |
| `expectExit` | yes | `0` or `2`. Any other exit code is a failure. |
| `expectRule` | yes | Rule name in the `blocked: <rule> (` line on stderr when `expectExit` is 2, otherwise `null`. |
| `checks` | yes | Which assertions apply, see below. |
| `maxMs` | with `time` | Wall-clock limit for one run, in milliseconds. |
| `stderrMustMatch` | with `exit-and-stderr-match` | Regular expression the stderr must match (kept to simple literals so it means the same in every regex dialect). |
| `stderrMustNotInclude` | no | Overrides the text that `stderr-no-echo` looks for (default: the command). |
| `scope` | no | `node-only` marks a case that needs a Node-specific harness; other implementations skip it and test the same behavior their own way. |
| `harness` | no | `throw-preload`: Node runs the guard with a preload that makes `String.prototype.toLowerCase` throw on the marker `GUARD_TEST_THROW`, to force the internal-error path. |
| `note` | yes | Human description: the section the case came from or what it proves. |

### `commandGen`

An array of parts, concatenated in order:

- `{ "text": "..." }` literal text.
- `{ "repeat": "...", "times": N }` the string repeated N times (lengths are in characters).
- `{ "utf16leBase64": "..." }` the text encoded as UTF-16LE then standard base64 (the PowerShell `-EncodedCommand` format).

### `checks`

Each entry is one counted assertion on that case's single run.

| Check | Assertion |
|---|---|
| `exit` | Exit code equals `expectExit`. When `expectExit` is 2 and `expectRule` is set, stderr must also start with `blocked: <expectRule> (`. Exit code and rule are one assertion, so the rule adds no extra count. |
| `stderr-no-echo` | stderr does not contain the command text (or `stderrMustNotInclude`). |
| `time` | The run took less than `maxMs`. |
| `exit-and-stderr-match` | Exit code equals `expectExit` and stderr matches `stderrMustMatch`. |

## How the total of 366 is counted

Totals are counted in checks, not commands. A blocked case contributes two checks (`exit`, `stderr-no-echo`) and a timed case two (`exit`, `time`).

| Group | Cases | Checks per case | Checks |
|---|---|---|---|
| blocked (`blk-`) | 119 | 2 | 238 |
| allowed (`alw-`) | 79 | 1 | 79 |
| timed (`tim-`) | 12 | 2 | 24 |
| limits (`lim-`) | 1 | 1 | 1 |
| internal error (`int-`, node-only) | 4 | 1 | 4 |
| config (`cfg-`) | 10 | 1 | 10 |
| unparseable (`raw-`) | 5 | 1 | 5 |
| **In `vectors.json`** | **230** | | **361** |
| Node-only SessionStart checks (not in the vectors) | | | 5 |
| **Total printed by the Node test** | | | **366** |

The Node test prints `blocked cases: 119, allowed cases: 79, timed cases: 12, total checks passed: 366, failed: 0`. Of the 12 timed cases, 10 must block and 2 are large legitimate commands that must be allowed.

## Rules for implementers

- Run every case that is not `scope: node-only`. A port must also cover the node-only behaviors with its own mechanism (for example, forcing a panic and checking that it blocks with `guard error, blocked`).
- Exit codes other than 0 and 2 are never acceptable.
- The rule name is part of the contract. If a deliberate difference is justified, document it next to the case rather than loosening the check.
- Input and output must be treated as bytes/UTF-16 text exactly as the Node guard does; the size cap is counted in UTF-16 code units.

## Changing the vectors

Add cases rather than editing old ones, keep ids stable, and keep the file free of secrets, real hostnames, personal paths and employer names (use `example` domains). When the case counts change, update the `counting` block and the table above, and the CI step that runs the test.
