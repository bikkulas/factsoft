// Release workflow step: decides which version the installer gets and whether
// a GitHub Release is published.
//   RELEASE_TAG   the pushed tag (v1.2.3), or the tag typed into a manual run; empty = build and test only
// Writes `tag`, `version`, `publish` and `prerelease` to $GITHUB_OUTPUT and
// sets the version in desktop/package.json, which is what the app and the
// installer report.
//
// A tag with a pre-release part (v1.2.3-beta.1) is published as a GitHub
// pre-release: GitHub's "latest release", which is what installed apps ask for
// (they do not take pre-releases), stays the newest normal release.

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The version of a release tag, and whether it is a pre-release; null when it is not a version tag. */
export function parseReleaseTag(tag) {
  const m = /^v(\d+\.\d+\.\d+)(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.exec(tag);
  if (!m) return null;
  return { version: `${m[1]}${m[2] ?? ''}`, prerelease: m[2] !== undefined };
}

function main() {
  const packageFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'package.json');
  const tag = (process.env.RELEASE_TAG ?? '').trim();
  const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));

  let version = pkg.version;
  let prerelease = false;
  if (tag) {
    const parsed = parseReleaseTag(tag);
    if (!parsed) {
      process.stdout.write(`::error title=Release tag::"${tag.replace(/[\r\n%]/g, ' ')}" is not a version tag. Use the form v1.2.3 (or v1.2.3-beta.1 for a pre-release).\n`);
      process.exit(1);
    }
    ({ version, prerelease } = parsed);
    if (pkg.version !== version) {
      pkg.version = version;
      writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`);
    }
  }

  const lines = [`tag=${tag}`, `version=${version}`, `publish=${tag ? 'true' : 'false'}`, `prerelease=${String(prerelease)}`];
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
