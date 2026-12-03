import test from 'node:test';
import assert from 'node:assert/strict';

import {
    detectionsOnTrack, fmtDist, heatColor, HEAT_COLORS, fmtDuration, nearestByDist, nearestByTime, profilePath, profileScale, speciesColors, ticks,
} from '../src/domain/catalog/track-profile.ts';

const pts = [0, 1, 2, 3].map((i) => ({ tMs: 1000 * i, lat: 50 + i / 100, lon: 10, alt: [100, 110, null, 104][i], distM: 500 * i }));
const prof = { points: pts, lengthM: 1500, durationMs: 3000, ascentM: 10, descentM: 6, minAlt: 100, maxAlt: 110 };

test('nearest point by time and by distance', () => {
    assert.equal(nearestByTime(pts, -50), 0);
    assert.equal(nearestByTime(pts, 1400), 1);
    assert.equal(nearestByTime(pts, 1600), 2);
    assert.equal(nearestByTime(pts, 9999), 3);
    assert.equal(nearestByTime([], 5), -1);
    assert.equal(nearestByDist(pts, 760), 2);
    assert.equal(nearestByDist(pts, 740), 1);
});

test('detections on the track: in its time span, placed by time, ordered along it', () => {
    const d = (id, tMs) => ({ id, recordingId: 1, runId: 1, class: 'A', score: 0.9, lat: 0, lon: 0, alt: null, tMs, t0: 0, review: 'open', ownPosition: true });
    const on = detectionsOnTrack(prof, [d(1, 2900), d(2, 900), d(3, 200_000), d(4, null)], 60_000);
    assert.deepEqual(on.map((x) => [x.det.id, x.distM]), [[2, 500], [1, 1500]]);
});

test('profile path skips points without height and closes to the bottom', () => {
    const s = profileScale(prof, 150, 50);
    assert.equal(s.x(1500), 150);
    assert.ok(s.y(110) < s.y(100));
    const path = profilePath(prof, s, 50);
    assert.equal(path.split('L').length, 5);   // M + 2 L (heights) + 2 L closing
    assert.ok(path.endsWith('Z'));
    assert.equal(profilePath({ ...prof, points: pts.map((p) => ({ ...p, alt: null })) }, s, 50), '');
});

test('ticks, formats and species colours', () => {
    assert.deepEqual(ticks(93, 117, 4), [95, 100, 105, 110, 115]);
    assert.deepEqual(ticks(0, 1500, 3), [0, 500, 1000, 1500]);
    assert.equal(fmtDist(850), '850 m');
    assert.equal(fmtDist(4321), '4.32 km');
    assert.equal(fmtDuration(95 * 60_000), '1 h 35 min');
    const c = speciesColors([['A', 5], ['B', 2]]);
    assert.equal(c.size, 2);
    assert.notEqual(c.get('A'), c.get('B'));
});

test('heat colours: lowest and highest, log scale in between', () => {
    assert.equal(heatColor(1, 100), HEAT_COLORS[0]);
    assert.equal(heatColor(100, 100), HEAT_COLORS.at(-1));
    assert.equal(heatColor(10, 100), HEAT_COLORS[3]);   // log 10 / log 100 = 0.5 → 2.5 of 5 steps, rounds up
    assert.equal(heatColor(3, 1), HEAT_COLORS.at(-1));
});
