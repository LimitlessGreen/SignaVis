import test from 'node:test';
import assert from 'node:assert/strict';
import { INDEX_FIELDS, compareCells, groups, indexOf, limits, meanDb, pieces, picture, relative, soundscapeCsv, thirdLabels, thirds, timeLabels } from '../src/app/lite/soundscape.ts';

const seg = (t0, o = {}) => ({ t0, seconds: 60, aci: 100, adi: 2, aei: 0.1, bi: 5, ndsi: 0.5, h: 0.8, hf: 0.9, ht: 0.9, leq: -40, l10: -35, l50: -42, l90: -50, peak: -10, thirds: [-60, -50], ltsa: [-50, -60, -70, -80], ...o });
const row = (o = {}) => ({ recordingId: 1, site: 'A', path: 'a.wav', startMs: Date.UTC(2024, 4, 1, 21, 59), localOffsetMin: 120, sampleRate: 48000, segments: [seg(0), seg(60, { aci: 300, leq: -20 })], ...o });
const f = (k) => INDEX_FIELDS.find((x) => x.key === k);

test('pieces have the clock of the recorder, columns follow it', () => {
    const p = pieces([row()]);
    const h = groups(p, 'hour', 0);
    assert.equal(h.length, 24);
    assert.deepEqual([h[23].pieces.length, h[0].pieces.length], [1, 1]);
    assert.deepEqual(groups(p, 'day', 0).map((g) => g.key), ['2024-05-01', '2024-05-02']);
    assert.deepEqual(groups(pieces([row({ site: 'S10' }), row({ site: 'S9' }), row({ site: null })]), 'site', 0).map((g) => g.label), ['no site', 'S9', 'S10']);
    assert.deepEqual(groups(pieces([row({ site: 'no site' }), row({ site: null })]), 'site', 0).map((g) => g.pieces.length), [2, 2], 'a site may be called like that');
    assert.equal(groups(pieces([row({ startMs: null })]), 'day', 0).length, 0);
    const t = groups(pieces([row(), row({ recordingId: 2, startMs: 0 })]), 'time', 3);
    assert.deepEqual(t.map((g) => g.pieces.length), [1, 1, 2]);
    assert.equal(t[0].pieces[0].recordingId, 2);
});

test('levels are averaged as energy and calibrated, indices as median', () => {
    assert.ok(Math.abs(meanDb([-20, -40]) - (-22.967)) < 1e-3);
    const g = { key: '', label: '', pieces: pieces([row()]) };
    assert.equal(indexOf(g, f('aci'), 94), 200);
    assert.ok(Math.abs(indexOf(g, f('leq'), 94) - 71.033) < 1e-3);
    assert.equal(indexOf({ ...g, pieces: [] }, f('aci'), 0), null);
});

test('picture puts recordings of different sample rates on one frequency axis', () => {
    const p = picture(groups(pieces([row({ segments: [seg(0)] }), row({ site: 'B', sampleRate: 24000, segments: [seg(0)] })]), 'site', 0), 4);
    assert.equal(p.top, 24000);
    assert.deepEqual([...p.data.slice(0, 4)], [-50, -60, -70, -80]);
    // two bands of 3 kHz in one of 6 kHz: the energy of both
    assert.deepEqual([...p.data.slice(4, 6)].map((v) => v.toFixed(2)), ['-49.59', '-69.59']);
    assert.ok(Number.isNaN(p.data[6]) && Number.isNaN(p.data[7]));
    const r = relative(p);
    assert.ok(Math.abs(r.data[0] + 0.0414) < 1e-3, 'against the 10th percentile of −50 and −49.59');
    const [lo, hi] = limits(p);
    assert.ok(lo < hi && lo >= -80 && hi <= -49.5);
});

test('third octaves: nominal centres and levels exceeded', () => {
    const l = thirdLabels(27);
    assert.deepEqual([l[0], l[1], l[3], l[13], l[14], l[26]], ['50', '63', '100', '1k', '1.25k', '20k']);
    const t = thirds(pieces([row(), row({ segments: [seg(0, { thirds: [-40] })] })]), 0);
    assert.equal(t.l50[0], -60);
    assert.ok(t.l10[0] > t.l50[0] && t.l90[0] === -60);
    assert.equal(t.mean[1], -50);
});

test('CSV has a line per piece, levels with the calibration', () => {
    const [head, one] = soundscapeCsv(pieces([row()]), 100, true).split('\r\n');
    assert.ok(head.includes('Level Leq (dB)') && head.endsWith('50 Hz (dB),63 Hz (dB)'));
    assert.ok(one.startsWith('a.wav,A,2024-05-01 23:59:00,0,60,100,2,0.1,5,0.5,0.8,60') && one.endsWith(',40,50'));
});

test('columns in time are named by what tells them apart', () => {
    const at = (...days) => timeLabels(groups(pieces(days.map((d, i) => row({ recordingId: i, startMs: Date.UTC(2024, 4, d, 3, 30), segments: [seg(0)] }))), 'time', 600));
    const one = timeLabels(groups(pieces([row({ startMs: Date.UTC(2024, 4, 1, 3, 30) })]), 'time', 600));
    assert.deepEqual(one, ['05:30', '05:31']);
    assert.deepEqual(timeLabels(groups(pieces([row({ startMs: Date.UTC(2024, 4, 1, 3, 30), segments: [seg(0, { seconds: 10 }), seg(10, { seconds: 10 })] })]), 'time', 600)), ['05:30:00', '05:30:10']);
    assert.deepEqual(at(1, 2), ['05-01 05:30', '05-02 05:30']);
    assert.equal(at(1, 2, 3, 4, 5, 6, 7, 8)[0], '2024-05-01');
    assert.deepEqual(timeLabels(groups(pieces([row({ startMs: null, segments: [seg(0)] })]), 'time', 600)), ['no date']);
});

test('an index that could not be computed stays empty and comes last', () => {
    // silence has no NDSI: NaN arrives as null
    const p = pieces([row({ segments: [seg(0, { ndsi: null, leq: null }), seg(60), seg(120, { ndsi: -0.5 })] })]);
    const lines = soundscapeCsv(p, 94, false).split('\r\n'), at = (name) => lines[0].split(',').findIndex((x) => x.includes(name));
    assert.deepEqual([at('NDSI'), at('Leq')].map((i) => lines[1].split(',')[i]), ['', '']);
    assert.equal(lines[2].split(',')[at('Leq')], '54');
    for (const [desc, want] of [[false, [-0.5, 0.5, null]], [true, [0.5, -0.5, null]]]) assert.deepEqual(p.map((x) => x.seg.ndsi).sort((a, b) => compareCells(a, b, desc)), want);
    assert.deepEqual(['b', '', 'a'].sort((a, b) => compareCells(a, b, false)), ['a', 'b', '']);
});

test('months of pieces fit', () => {
    const many = pieces([row({ segments: Array.from({ length: 200_000 }, (_, i) => seg(i * 60)) })]);
    assert.equal(picture(groups(many, 'hour', 0), 4).top, 24000);
    assert.equal(thirds(many, 0).labels.length, 2);
    assert.equal(soundscapeCsv(many, 0, true).split('\r\n').length, 200_002);
});

test('no tone is lost when rates are mixed, and no energy', () => {
    const energy = (a) => a.reduce((s, v) => s + (Number.isFinite(v) ? 10 ** (v / 10) : 0), 0);
    for (const rate of [24000, 32000, 44100]) for (const k of [10, 11, 100]) {
        const ltsa = Array(128).fill(-100); ltsa[k] = -20;
        const p = picture(groups(pieces([row({ site: 'A', segments: [seg(0, { ltsa: Array(128).fill(-100) })] }), row({ site: 'B', sampleRate: rate, segments: [seg(0, { ltsa })] })]), 'site', 0));
        assert.ok(Math.abs(10 * Math.log10(energy([...p.data.slice(128)])) + 20) < 0.01, `${rate} ${k}`);
    }
});
