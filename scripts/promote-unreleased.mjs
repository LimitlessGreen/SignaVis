// Turns the entries under "## [Unreleased]" into "## [<version>] - Unreleased", so a release
// needs no separate changelog commit: fixes and features add their entries under Unreleased.
// Usage: node scripts/promote-unreleased.mjs <version> [CHANGELOG.md]
// Exit 0 when promoted or the section already exists, 1 when there is nothing to release.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function promoteUnreleased(text, version) {
    const esc = version.replace(/\./g, '\\.');
    if (new RegExp(`^## \\[${esc}\\] - `, 'm').test(text)) return { text, changed: false };
    const m = /^## \[Unreleased\][^\n]*\n/m.exec(text);
    if (!m) return null;
    const start = m.index + m[0].length;
    const next = text.slice(start).search(/^## \[/m);
    const body = next < 0 ? text.slice(start) : text.slice(start, start + next);
    if (!body.trim()) return null;
    const head = text.slice(0, start);
    const rest = next < 0 ? '' : text.slice(start + next);
    return { text: `${head}\n## [${version}] - Unreleased\n\n${body.trim()}\n\n${rest}`, changed: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [version, file = 'CHANGELOG.md'] = process.argv.slice(2);
    const out = promoteUnreleased(readFileSync(file, 'utf8'), version);
    if (!out) process.exit(1);
    if (out.changed) writeFileSync(file, out.text);
}
