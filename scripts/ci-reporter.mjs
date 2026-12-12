// node:test reporter for CI: one JSON line per failed test (name with its
// suites, file, line, the first lines of the error). scripts/ci-annotate.mjs
// turns the file into GitHub annotations, which stay readable through the API
// when the job log is not.
//   node --test --test-reporter=./scripts/ci-reporter.mjs --test-reporter-destination=test-failures.jsonl

const MAX_MESSAGE = 600;

function firstLines(error) {
  // The runner wraps what the test threw: the cause is the interesting part.
  const cause = error && typeof error === 'object' && error.cause !== undefined ? error.cause : error;
  let text;
  if (cause && typeof cause === 'object') {
    text = String(cause.message ?? error?.message ?? '');
    const frame = String(cause.stack ?? '').split('\n').find((l) => /^\s+at .*(test|src)[\\/]/.test(l));
    if (frame) text += `\n${frame.trim()}`;
  } else {
    text = String(cause ?? error?.message ?? '');
  }
  // eslint-disable-next-line no-control-regex
  const lines = text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const joined = lines.slice(0, 8).join('\n') || 'failed';
  return joined.length > MAX_MESSAGE ? `${joined.slice(0, MAX_MESSAGE)}…` : joined;
}

export default async function* ciReporter(source) {
  const suites = new Map();   // file -> names of the enclosing suites, by nesting level
  for await (const event of source) {
    const data = event.data ?? {};
    const key = data.file ?? '';
    if (event.type === 'test:start') {
      const stack = suites.get(key) ?? [];
      stack.length = data.nesting ?? 0;
      stack[data.nesting ?? 0] = data.name;
      suites.set(key, stack);
    } else if (event.type === 'test:fail') {
      const error = data.details?.error;
      // A suite (or file) that failed only because something inside it did is not a failure of its own.
      if (error?.failureType === 'subtestsFailed') continue;
      const parents = (suites.get(key) ?? []).slice(0, data.nesting ?? 0);
      yield `${JSON.stringify({
        name: [...parents, data.name].join(' > '),
        file: data.file ?? null,
        line: data.line ?? null,
        message: firstLines(error),
      })}\n`;
    }
  }
}
