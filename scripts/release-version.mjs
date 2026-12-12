// Release workflow step: decides which version the installer gets and whether
// a GitHub Release is published.
//   RELEASE_TAG   the pushed tag (v1.2.3), or the tag typed into a manual run; empty = build and test only
// Writes `tag`, `version` and `publish` to $GITHUB_OUTPUT and sets the version
// in desktop/package.json, which is what the app and the installer report.

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'package.json');
const tag = (process.env.RELEASE_TAG ?? '').trim();
const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));

let version = pkg.version;
if (tag) {
  const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)$/.exec(tag);
  if (!m) {
    process.stdout.write(`::error title=Release tag::"${tag.replace(/[\r\n%]/g, ' ')}" is not a version tag. Use the form v1.2.3 (or v1.2.3-beta.1).\n`);
    process.exit(1);
  }
  version = m[1];
  if (pkg.version !== version) {
    pkg.version = version;
    writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`);
  }
}

const lines = [`tag=${tag}`, `version=${version}`, `publish=${tag ? 'true' : 'false'}`];
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
process.stdout.write(`${lines.join('\n')}\n`);
