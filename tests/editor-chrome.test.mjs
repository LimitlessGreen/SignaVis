import test from 'node:test';
import assert from 'node:assert/strict';

import { baseName, durationText, headMeta, rowOfOpen, sunHint } from '../src/ui/panels/editor-chrome.ts';

test('durationText: m:ss below an hour, h:mm:ss above', () => {
    assert.equal(durationText(60.1), '1:00');
    assert.equal(durationText(1800), '30:00');
    assert.equal(durationText(3723), '1:02:03');
    assert.equal(durationText(-3), '0:00');
});

test('headMeta: site · recorder · local start · length, only what is known', () => {
    const startMs = Date.UTC(2023, 2, 13, 16, 0, 1);
    assert.equal(headMeta({ site: 'Standort 6', device: 'Rekorder 17', startMs, localOffsetMin: 60, durationS: 60 }),
        'Standort 6 · Rekorder 17 · 2023-03-13 17:00 · 1:00');
    assert.equal(headMeta({ site: null, device: null, startMs: null, localOffsetMin: null, durationS: null }), '');
    assert.equal(headMeta({ site: 'S3', device: null, startMs, localOffsetMin: null, durationS: 0 }), 'S3 · 2023-03-13 16:00');
});

test('rowOfOpen: the view row of the open recording by catalog id, not by file name', () => {
    const a = { id: 1, path: 'site-a/dawn.wav' }, b = { id: 2, path: 'site-b/dawn.wav' };
    assert.deepEqual(rowOfOpen([a, b], 2), { row: b, index: 1 }, 'same file name, other folder');
    assert.deepEqual(rowOfOpen([a, b], null), { row: null, index: -1 }, 'opened from Files: not a view row');
    assert.deepEqual(rowOfOpen([a, undefined], 9), { row: null, index: -1 });
});

test('sunHint: start relative to sunrise/sunset at the place', () => {
    const berlin = [52.52, 13.40];
    // 15 Mar 2026, 21:30 CET = 20:30 UTC; sunset there ≈ 17:10 UTC
    const evening = sunHint(Date.parse('2026-03-15T20:30:00Z'), ...berlin);
    assert.match(evening.text, /^3 h \d\d after sunset$/);
    assert.equal(evening.night, true);
    // shortly before sunrise (≈ 05:20 UTC): counts to the next event
    const dawn = sunHint(Date.parse('2026-03-15T05:00:00Z'), ...berlin);
    assert.match(dawn.text, /^\d+ min before sunrise$/);
    // midday
    assert.match(sunHint(Date.parse('2026-03-15T11:00:00Z'), ...berlin).text, /after sunrise$/);
    assert.equal(sunHint(Date.parse('2026-03-15T11:00:00Z'), ...berlin).night, false);
    // no position, no start, polar night
    assert.equal(sunHint(Date.parse('2026-03-15T20:30:00Z'), null, null), null);
    assert.equal(sunHint(null, ...berlin), null);
    assert.equal(sunHint(Date.parse('2026-12-21T12:00:00Z'), 78.2, 15.6), null);
});

test('sunHint: a polar neighbouring day does not hide the hint, a polar day itself does', async () => {
    const { sunHint } = await import('../src/ui/panels/editor-chrome.ts');
    assert.ok(sunHint(Date.UTC(2025, 4, 27, 12), 68, 0));
    assert.equal(sunHint(Date.UTC(2025, 5, 21, 12), 68, 0), null);
});
