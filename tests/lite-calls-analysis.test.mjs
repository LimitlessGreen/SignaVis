import test from 'node:test';
import assert from 'node:assert/strict';
import { activity, callClock, callsCsv, classCounts, columns, csv, dayHour, histogram, niceTicks, perClass, quantile, sorted, summary, summaryCsv } from '../src/app/lite/calls-analysis.ts';

const call = (o = {}) => ({ item: 'l:a', recordingId: 1, t0: 1, t1: 1.5, f0: 1000, f1: 3000, class: 'Owl', score: null, site: 'A', path: 'x/rec.wav',
    startMs: Date.UTC(2024, 4, 1, 22, 59, 59), localOffsetMin: 60, measured: false, values: null, ...o });
const cols = columns((c) => `${c}!`);
const col = (k) => cols.find((c) => c.key === k);

test('clock is the recorder’s, also over midnight', () => {
    assert.equal(callClock(call()), '2024-05-02 00:00:00');
    assert.equal(callClock(call({ startMs: null })), null);
});

test('measured times count from the call, missing values stay empty', () => {
    const c = call({ measured: true, values: { peakTime: 1.2, peakFreq: 2000 } });
    assert.ok(Math.abs(col('peakTime').get(c) - 0.2) < 1e-9);
    assert.equal(col('peakFreq').get(call()), null);
    assert.equal(col('bandwidth').get(call({ f0: null })), null);
    assert.equal(new Set(cols.map((c) => c.key)).size, cols.length);
});

test('sorting keeps empty values last in both directions', () => {
    const list = [call({ item: '1', score: 0.2 }), call({ item: '2' }), call({ item: '3', score: 0.9 })];
    assert.deepEqual(sorted(list, col('score'), false).map((c) => c.item), ['1', '3', '2']);
    assert.deepEqual(sorted(list, col('score'), true).map((c) => c.item), ['3', '1', '2']);
});

test('summary as in R', () => {
    // R: quantile(c(1,2,4,8), .25) 1.75; median 3; sd 3.095696
    assert.equal(quantile([1, 2, 4, 8], 0.25), 1.75);
    const s = summary([8, null, 1, NaN, 4, 2]);
    assert.deepEqual([s.n, s.mean, s.median, s.q3], [4, 3.75, 3, 5]);
    assert.ok(Math.abs(s.sd - 3.095696) < 1e-6);
    assert.equal(summary([null]), null);
    const w = summary([0, 1, 2, 3, 100]);
    assert.deepEqual([w.low, w.high], [0, 3], 'whiskers end at values that are there');
    const p = perClass([call(), call({ class: 'Crane', t1: 3 })], col('duration'), ['Crane', 'Owl', 'Gull']);
    assert.deepEqual(p.map((x) => x.s?.median ?? null), [2, 0.5, null]);
});

test('ticks and bins sit on clean numbers and hold every value', () => {
    assert.deepEqual(niceTicks(0, 9.3).ticks, [0, 2, 4, 6, 8, 10]);
    assert.ok(niceTicks(5, 5).ticks.length > 1);
    const v = Array.from({ length: 500 }, (_, i) => 1000 + (i * 37) % 901);
    const h = histogram(v);
    assert.equal(h.bins.reduce((a, b) => a + b, 0), 500);
    assert.ok(h.lo <= 1000 && h.lo + h.width * h.bins.length >= 1900 && h.bins.length <= 80);
    assert.equal(histogram([7, 7]).n, 2);
    assert.equal(histogram([]), null);
});

const act = {
    classes: [['Owl', 3], ['Crane', 1]], noTime: 0,
    cells: [{ class: 'Owl', site: 'A', day: '2024-05-01', hour: 4, calls: 2 }, { class: 'Owl', site: null, day: '2024-05-03', hour: 4, calls: 1 }, { class: 'Crane', site: 'A', day: '2024-05-01', hour: 5, calls: 1 }],
    effort: [{ site: 'A', day: '2024-05-01', hour: 4, seconds: 1800 }, { site: 'A', day: '2024-05-01', hour: 5, seconds: 3600 }, { site: null, day: '2024-05-03', hour: 4, seconds: 1800 }],
};

test('activity is corrected for the recorded time', () => {
    const h = activity(act, 'hour', 'Owl');
    assert.equal(h.length, 24);
    assert.deepEqual([h[4].calls, h[4].hours, h[4].rate, h[5].rate, h[6].rate], [3, 1, 3, 0, null]);
    assert.deepEqual(activity(act, 'day', 'Owl').map((r) => [r.key, r.rate]), [['2024-05-01', 4 / 3], ['2024-05-02', null], ['2024-05-03', 2]]);
    assert.deepEqual(activity(act, 'week', null).map((r) => [r.key, r.calls]), [['2024-04-29', 4]]);
    assert.deepEqual(activity(act, 'site', 'Owl').map((r) => [r.key, r.calls]), [['', 1], ['A', 2]]);
    const dh = dayHour(act, 'Owl');
    assert.equal(dh.days.length, 3);
    assert.equal(dh.max, 4);
    assert.ok(dh.cells.some(([d, hr, r]) => d === 0 && hr === 5 && r === 0), 'recorded and silent');
    const far = { ...act, effort: [...act.effort, { ...act.effort[0], day: '2024-12-24' }] };
    assert.deepEqual([dh.gaps, dayHour(far, 'Owl').gaps, dayHour(far, 'Owl').days.at(-1)], [false, true, '2024-12-24']);
    assert.equal(dayHour(far, 'Owl').days.length, new Set(far.effort.map((e) => e.day)).size);
});

test('CSV: quotes, formulas, only used columns', () => {
    assert.equal(csv([['a,b', '=1+1', 2, null]]), '"a,b",\'=1+1,2,\r\n');
    const t = callsCsv([call()], cols).split('\r\n');
    assert.ok(t[0].startsWith('Species,Recording,Site,') && !t[0].includes('Peak freq') && t[0].endsWith('Class,File'));
    assert.ok(t[1].startsWith('Owl!,rec.wav,A,2024-05-02 00:00:00,1,0.5,1000'));
    assert.ok(summaryCsv([call()], cols, ['Owl'], (c) => c).includes('Owl,Duration,s,1,0.5,,0.5'));
    assert.deepEqual(classCounts([call(), call({ class: 'B' }), call({ class: 'B' })]).map((c) => c.cls), ['B', 'Owl']);
});
