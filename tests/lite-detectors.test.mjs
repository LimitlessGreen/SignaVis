import test from 'node:test';
import assert from 'node:assert/strict';
import { DETECT_DEFAULTS, STARTS, clean, fromCall, parseDetectors, putDetector } from '../src/app/lite/detectors.ts';

test('clean keeps limits in order and repairs nonsense', () => {
    const p = clean({ freqMin: 5000, freqMax: 100, minDuration: 2, maxDuration: 1, snrDb: NaN, minOccupancy: 7 });
    assert.ok(p.freqMax > p.freqMin && p.maxDuration >= p.minDuration);
    assert.equal(clean({ maxDuration: 3600 }).maxDuration, 600, 'the longest signal a task accepts');
    assert.deepEqual([p.snrDb, p.minOccupancy, p.levelDb], [10, 1, null]);
    assert.equal(clean({ freqMax: 0 }).freqMax, 0, '0 = up to Nyquist');
    assert.deepEqual(clean(DETECT_DEFAULTS), DETECT_DEFAULTS);
    for (const s of STARTS) assert.deepEqual(clean({ ...DETECT_DEFAULTS, ...s.params }), { ...DETECT_DEFAULTS, ...s.params }, s.name);
});

test('band and length from a marked call', () => {
    const p = fromCall(DETECT_DEFAULTS, { start: 1, end: 1.2, freqMin: 3000, freqMax: 5000 });
    assert.deepEqual([p.freqMin, p.freqMax, p.minDuration, p.maxDuration], [2500, 5800, 0.08, 0.5]);
    const time = fromCall(DETECT_DEFAULTS, { start: 1, end: 4, freqMin: null, freqMax: null });
    assert.deepEqual([time.freqMin, time.freqMax, time.maxDuration], [1000, 10_000, 7.5]);
});

test('kept detectors: same name replaced, damaged ones dropped', () => {
    const d = (name, kind = 'energy', o = {}) => ({ name, kind, params: DETECT_DEFAULTS, template: null, minScore: 0.5, ...o });
    const l = putDetector([d('a'), d('B')], d('b', 'amplitude'));
    assert.deepEqual(l.map((x) => x.name), ['b', 'a']);
    assert.deepEqual(parseDetectors(JSON.stringify([...l, d('t', 'template'), { x: 1 }, d('q', 'magic')])).map((x) => x.name), ['b', 'a']);
    assert.deepEqual(parseDetectors('{'), []);
});
