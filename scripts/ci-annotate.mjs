// Turns what a failed CI run left behind into GitHub "::error::" annotations,
// so the failure can be read through the API (check-run annotations) even
// when the job log cannot. Run in an `if: failure()` step:
//   node scripts/ci-annotate.mjs <label> [--failures test-failures.jsonl] [--log typecheck.log --log test.log]
// - every line of the failures file (written by scripts/ci-reporter.mjs)
//   becomes one annotation: test name, file, line, first lines of the error;
// - for each log, lines that look like errors (tsc diagnostics, npm errors,
//   uncaught exceptions) become one annotation, or, when nothing was
//   recognised and there are no recorded test failures, its last lines do.
// Annotations are short and capped: GitHub keeps 10 per step and type in
// the UI and truncates long messages.

import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const MAX_TESTS = 9;          // + 1 "and N more" = the 10 GitHub shows per step
const MAX_MESSAGE = 700;
const MAX_LOG_LINES = 12;

const [label = 'ci', ...rest] = process.argv.slice(2);
let failuresFile = null;
const logs = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--failures') failuresFile = rest[++i];
  else if (rest[i] === '--log') logs.push(rest[++i]);
}

const escData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const clip = (s, max) => (s.length > max ? `${s.slice(0, max)}…` : s);

function annotate(title, message, file, line) {
  const props = [`title=${escProp(clip(`[${label}] ${title}`, 160))}`];
  if (file) {
    props.push(`file=${escProp(relative(process.cwd(), resolve(file)).replace(/\\/g, '/'))}`);
    if (Number.isInteger(line) && line > 0) props.push(`line=${line}`);
  }
  process.stdout.write(`::error ${props.join(',')}::${escData(clip(message, MAX_MESSAGE))}\n`);
}

function readLines(file) {
  if (!file || !existsSync(file)) return null;
  // eslint-disable-next-line no-control-regex
  return readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
}

let failures = [];
for (const line of readLines(failuresFile) ?? []) {
  if (!line.trim()) continue;
  try { failures.push(JSON.parse(line)); } catch { /* a torn last line */ }
}
// A failing file is reported once per failing test and once more for the file itself; keep the tests.
const named = failures.filter((f) => !(f.file && f.name === f.file));
if (named.length) failures = named;

for (const f of failures.slice(0, MAX_TESTS)) {
  annotate(f.name || 'test failed', f.message || 'failed', f.file, f.line);
}
if (failures.length > MAX_TESTS) {
  const more = failures.slice(MAX_TESTS).map((f) => f.name);
  annotate(`${more.length} more failing tests`, more.join('\n'));
}

const ERROR_LINE = /error TS\d+|^npm (ERR!|error)|\b(Syntax|Type|Reference|Range)Error\b|Error \[ERR_|^Error:|✖|^not ok |Cannot find (module|package)|ERR_MODULE_NOT_FOUND|is not recognized as|command not found|ENOENT|EPERM|EBUSY/;

for (const file of logs) {
  const lines = readLines(file);
  if (!lines) continue;
  const errors = lines.map((l) => l.trim()).filter((l) => ERROR_LINE.test(l));
  if (errors.length) {
    // With recorded test failures the log adds nothing — unless a whole file failed to
    // load: then the record only says "test failed" and the reason is in the log.
    const fileLevel = failures.some((f) => f.name === f.file || f.message === 'test failed');
    if (failures.length && !fileLevel && !/typecheck/i.test(file)) continue;
    annotate(`${file}: ${errors.length} error line${errors.length === 1 ? '' : 's'}`,
      [...new Set(errors)].slice(0, MAX_LOG_LINES).map((l) => clip(l, 200)).join('\n'));
  } else if (!failures.length) {
    const tail = lines.map((l) => l.trimEnd()).filter(Boolean).slice(-MAX_LOG_LINES);
    if (tail.length) annotate(`${file}: last lines`, tail.map((l) => clip(l, 200)).join('\n'));
  }
}

if (!failures.length && !logs.some((f) => existsSync(f))) {
  annotate('failed before any output was captured', 'No failure records and no logs were found; an earlier step (checkout, setup-node, npm ci) failed.');
}
