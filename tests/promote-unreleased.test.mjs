// release.sh turns the entries under [Unreleased] into the release section.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promoteUnreleased } from '../scripts/promote-unreleased.mjs';

const log = '# Changelog\n\n## [Unreleased]\n\n### Fixed\n- **A**: fixed.\n\n## [1.4.10] - 2026-12-10\n\n### Fixed\n- old\n';

test('entries under Unreleased become the version section, Unreleased stays empty', () => {
    const { text, changed } = promoteUnreleased(log, '1.4.11');
    assert.equal(changed, true);
    assert.equal(text, '# Changelog\n\n## [Unreleased]\n\n## [1.4.11] - Unreleased\n\n### Fixed\n- **A**: fixed.\n\n## [1.4.10] - 2026-12-10\n\n### Fixed\n- old\n');
});

test('an existing version section is left alone', () => {
    const own = log.replace('## [Unreleased]\n\n', '## [Unreleased]\n\n## [1.4.11] - Unreleased\n\n');
    assert.deepEqual(promoteUnreleased(own, '1.4.11'), { text: own, changed: false });
});

test('nothing under Unreleased is nothing to release', () => {
    assert.equal(promoteUnreleased('# Changelog\n\n## [Unreleased]\n\n## [1.4.10] - 2026-12-10\n- old\n', '1.4.11'), null);
});

test('a version dot is not a wildcard', () => {
    const other = log.replace('## [1.4.10]', '## [1x4x11]');
    assert.equal(promoteUnreleased(other, '1.4.11').changed, true);
});
