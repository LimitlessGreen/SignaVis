import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureCall, needsMeasure } from '../src/domain/callMeasurements.ts';

const SR = 48000;
const BIN = SR / 512; // 93.75 Hz
function rng(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1; }
function tone(seconds, f, amp = 0.5, at = 0, total = seconds) {
    const x = new Float32Array(Math.round(SR * total));
    for (let i = 0; i < SR * seconds; i++) x[Math.round(at * SR) + i] = amp * Math.sin((2 * Math.PI * f * i) / SR);
    return x;
}

test('pure tone: peak, center, quantiles at the tone; power ≈ 20·log10(A)', () => {
    const m = measureCall(tone(1, 3000), SR, { start: 0, end: 1 });
    for (const k of ['peakFreq', 'centerFreq', 'freq25', 'freq75']) assert.ok(Math.abs(m[k] - 3000) <= BIN, `${k} ${m[k]}`);
    assert.ok(m.bw90 <= 2 * BIN, `bw90 ${m.bw90}`);
    assert.ok(Math.abs(m.peakPowerDb - 20 * Math.log10(0.5)) < 1.5, `peak dB ${m.peakPowerDb}`);
    assert.ok(Math.abs(m.slope) < 50, `slope ${m.slope}`);
    assert.ok(m.aggEntropy < 2.5, `entropy ${m.aggEntropy}`);
});

test('linear chirp 2→6 kHz in 1 s: slope ≈ 4000 Hz/s, F5/F95 ≈ 2.2/5.8 kHz', () => {
    const x = new Float32Array(SR);
    for (let i = 0; i < SR; i++) { const t = i / SR; x[i] = 0.5 * Math.sin(2 * Math.PI * (2000 * t + 2000 * t * t)); }
    const m = measureCall(x, SR, { start: 0, end: 1 });
    assert.ok(Math.abs(m.slope - 4000) < 150, `slope ${m.slope}`);
    assert.ok(Math.abs(m.freq5 - 2200) < 2 * BIN, `f5 ${m.freq5}`);
    assert.ok(Math.abs(m.freq95 - 5800) < 2 * BIN, `f95 ${m.freq95}`);
    assert.ok(Math.abs(m.centerFreq - 4000) < 2 * BIN, `center ${m.centerFreq}`);
    assert.ok(Math.abs(m.dur90 - 0.9) < 0.03, `dur90 ${m.dur90}`);
});

test('white noise: entropy near the maximum, center near band middle', () => {
    const r = rng(3), x = new Float32Array(SR);
    for (let i = 0; i < SR; i++) x[i] = 0.1 * r();
    const m = measureCall(x, SR, { start: 0, end: 1, freqMin: 2000, freqMax: 10000 });
    assert.ok(m.aggEntropy > 0.98 * Math.log2(m.bins), `agg ${m.aggEntropy} of ${Math.log2(m.bins)}`);
    assert.ok(Math.abs(m.centerFreq - 6000) < 400, `center ${m.centerFreq}`);
    assert.ok(m.freq5 >= 2000 - BIN && m.freq95 <= 10000 + BIN);
});

test('band limits exclude energy outside the box', () => {
    const a = tone(1, 1000), b = tone(1, 5000, 0.2);
    const x = a.map((v, i) => v + b[i]);
    const m = measureCall(x, SR, { start: 0, end: 1, freqMin: 3000, freqMax: 8000 });
    assert.ok(Math.abs(m.peakFreq - 5000) <= BIN, `peak ${m.peakFreq}`);
});

test('time quantiles find a short call inside a longer box', () => {
    const x = tone(0.2, 4000, 0.5, 1.0, 2);
    const m = measureCall(x, SR, { start: 0.5, end: 2 });
    assert.ok(m.time5 >= 0.98 && m.time95 <= 1.22, `t5 ${m.time5} t95 ${m.time95}`);
    assert.ok(Math.abs(m.peakTime - 1.1) < 0.12, `peakTime ${m.peakTime}`);
});

test('very short selection still yields one frame; silence and empty yield null', () => {
    const x = tone(0.005, 4000, 0.5, 0.1, 0.2);
    assert.equal(measureCall(x, SR, { start: 0.1, end: 0.105 }).frames, 1);
    assert.equal(measureCall(new Float32Array(SR), SR, { start: 0, end: 1 }), null);
    assert.equal(measureCall(x, SR, { start: 0.1, end: 0.1 }), null);
});

import { toStoredMeasure, normalizeStoredMeasure, freshMeasure, measureKey, MEASURE_FIELDS } from '../src/domain/callMeasurements.ts';
import { buildRavenSelectionTable } from '../src/infrastructure/export/ravenSelectionTable.ts';

test('stored measure: rounded, versioned, stale when the box moves', () => {
    const lbl = { id: 'a', start: 0, end: 1, freqMin: 1000, freqMax: 8000 };
    const m = measureCall(tone(1, 3000), SR, lbl);
    lbl.measure = toStoredMeasure(m, undefined, measureKey(lbl));
    assert.equal(lbl.measure.fftSize, 512);
    assert.equal(Number.isInteger(lbl.measure.peakFreq), true);
    assert.ok(freshMeasure(lbl));
    assert.equal(freshMeasure({ ...lbl, end: 1.5 }), undefined);
    assert.equal(normalizeStoredMeasure({ ...lbl.measure, v: 99 }), undefined);
    assert.equal(normalizeStoredMeasure('x'), undefined);
});

test('Raven export appends measurement columns only when labels are measured', () => {
    const lbl = { id: 'a', start: 0, end: 1, freqMin: 1000, freqMax: 8000 };
    assert.ok(!buildRavenSelectionTable([lbl]).includes('Peak Freq (Hz)'));
    lbl.measure = toStoredMeasure(measureCall(tone(1, 3000), SR, lbl), undefined, measureKey(lbl));
    const [head, row] = buildRavenSelectionTable([lbl]).trim().split('\n').map((r) => r.split('\t'));
    assert.equal(head.length, row.length);
    for (const f of MEASURE_FIELDS) assert.ok(head.includes(f.raven), f.raven);
    assert.ok(Math.abs(Number(row[head.indexOf('Peak Freq (Hz)')]) - 3000) <= BIN);
});

import { CallMeasureComputer } from '../src/app/callMeasureComputer.ts';

test('computer: measures a label in file time (no worker in Node), drops stale requests', async () => {
    const x = tone(0.2, 4000, 0.5, 3.0, 5);
    const ab = { sampleRate: SR, numberOfChannels: 1, length: x.length, duration: 5, getChannelData: () => x };
    const c = new CallMeasureComputer();
    const got = [];
    c.setOnResult((id, m) => got.push([id, m]));
    const lbl = { id: 'a', start: 2.9, end: 3.3, freqMin: 2000, freqMax: 6000 };
    c.request(lbl, ab, 0);
    c.request({ ...lbl, id: 'b' }, ab, 0);
    c.invalidate('b');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(got.length, 1);
    const [id, m] = got[0];
    assert.equal(id, 'a');
    assert.ok(Math.abs(m.peakFreq - 4000) <= BIN, `peak ${m.peakFreq}`);
    assert.ok(m.time5 >= 2.98 && m.time95 <= 3.22, `t5 ${m.time5} t95 ${m.time95}`);
    assert.equal(m.box, measureKey(lbl));
});

test('computer: measures the label channel, not the channel shown', async () => {
    const left = tone(0.2, 3000, 0.5, 1.0, 2), right = tone(0.2, 7000, 0.5, 1.0, 2);
    const ab = { sampleRate: SR, numberOfChannels: 2, length: left.length, duration: 2, getChannelData: (i) => (i ? right : left) };
    const { setChannelSelection } = await import('../src/shared/channels.ts');
    setChannelSelection({ mode: 'single', channel: 0 });   // view shows left
    const c = new CallMeasureComputer();
    const got = new Map();
    c.setOnResult((id, m) => got.set(id, m));
    c.request({ id: 'r', start: 0.9, end: 1.3, channel: 1 }, ab, 0);
    c.request({ id: 'l', start: 0.9, end: 1.3, channel: 0 }, ab, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(Math.abs(got.get('r').peakFreq - 7000) <= BIN, `right ${got.get('r').peakFreq}`);
    assert.ok(Math.abs(got.get('l').peakFreq - 3000) <= BIN, `left ${got.get('l').peakFreq}`);
    setChannelSelection({ mode: 'mix' });
});

import { analyzeCall } from '../src/domain/callMeasurements.ts';
import { dbRange, spectrumSpec, envelopeSpec } from '../src/ui/components/call-analysis/call-analysis.ts';

test('curves: spectrum peaks at the tone, envelope spans the frames, contour on loud frames only', () => {
    const r = analyzeCall(tone(0.3, 5000, 0.5, 0.5, 1.5), SR, { start: 0.3, end: 1.0, freqMin: 1000, freqMax: 9000 });
    const { curves: c, m } = r;
    assert.equal(c.freqs.length, m.bins);
    assert.equal(c.times.length, m.frames);
    let best = 0;
    for (let i = 1; i < c.spectrumDb.length; i++) if (c.spectrumDb[i] > c.spectrumDb[best]) best = i;
    assert.ok(Math.abs(c.freqs[best] - 5000) <= BIN);
    assert.ok(c.freqs[0] >= 1000 - BIN && c.freqs.at(-1) <= 9000);
    const loud = [...c.contour].filter(Number.isFinite);
    assert.ok(loud.length > 0 && loud.length < m.frames, `loud ${loud.length}/${m.frames}`);
    for (const f of loud) assert.ok(Math.abs(f - 5000) <= BIN);
    // spectrum in dB FS ≈ peak power of a steady tone
    assert.ok(Math.abs(c.spectrumDb[best] - m.peakPowerDb) < 6);
});

test('plot specs: 90 % band and markers from the stored values; dB range', () => {
    const r = analyzeCall(tone(0.3, 5000), SR, { start: 0, end: 0.3 });
    const m = { v: 1, fftSize: 512, hop: 256, freq5: 4900, freq95: 5100, peakFreq: 5000, centerFreq: 5000, time5: 0.01, time95: 0.29, peakTime: 0.1, centerTime: 0.15 };
    assert.deepEqual(spectrumSpec(r.curves, m).band, [4900, 5100]);
    assert.deepEqual(envelopeSpec(r.curves, m).band, [0.01, 0.29]);
    assert.equal(spectrumSpec(r.curves, undefined).band, undefined);
    assert.deepEqual(dbRange([-Infinity, -10, -3, NaN]), [-63, -3]);
    assert.equal(dbRange([-Infinity]), null);
});

import { sliceAt, MAX_SLICE_CELLS } from '../src/domain/callMeasurements.ts';
import { timeAtX } from '../src/ui/components/call-analysis/call-analysis.ts';

test('spectrum slice: the chirp frame at time t peaks at its instantaneous frequency', () => {
    // linear chirp 2→6 kHz over 1 s starting at 0.5 s: f(t) = 2000 + 4000·(t − 0.5)
    const x = new Float32Array(SR * 2);
    for (let i = 0; i < SR; i++) { const u = i / SR; x[Math.round(0.5 * SR) + i] = 0.5 * Math.sin(2 * Math.PI * (2000 * u + 2000 * u * u)); }
    const { curves: c } = analyzeCall(x, SR, { start: 0.5, end: 1.5, freqMin: 1000, freqMax: 8000 });
    assert.equal(c.frameDb.length, c.times.length * c.freqs.length);
    for (const t of [0.7, 1.0, 1.3]) {
        const s = sliceAt(c, t);
        assert.ok(Math.abs(s.time - t) <= 256 / SR, `nearest frame ${s.time}`);
        let best = 0;
        for (let i = 1; i < s.db.length; i++) if (s.db[i] > s.db[best]) best = i;
        const want = 2000 + 4000 * (s.time - 0.5);
        assert.ok(Math.abs(c.freqs[best] - want) <= 2 * BIN, `t ${t}: ${c.freqs[best]} vs ${want}`);
    }
    assert.equal(sliceAt(c, NaN), null);
    assert.equal(sliceAt({ ...c, frameDb: undefined }, 1), null);
    assert.ok(MAX_SLICE_CELLS >= 1e6);
});

test('envelope x → time: plot edges map to first/last frame, clamped outside', () => {
    const c = { times: Float32Array.from([1, 2, 3]) };
    const rect = { left: 100, width: 208 };          // plot area 104…304
    assert.equal(timeAtX(c, 104, rect), 1);
    assert.equal(timeAtX(c, 304, rect), 3);
    assert.equal(timeAtX(c, 204, rect), 2);
    assert.equal(timeAtX(c, 0, rect), 1);
    assert.equal(timeAtX(c, 999, rect), 3);
});

test('power: a full-scale sine reads 0 dB in peak, average and envelope (Hann ENBW corrected)', () => {
    const f = 32 * BIN;                                   // bin-centred
    const { m, curves } = analyzeCall(tone(1, f, 1), SR, { start: 0, end: 1 });
    assert.ok(Math.abs(m.peakPowerDb) < 0.1, `peak ${m.peakPowerDb}`);
    assert.ok(Math.abs(m.avgPowerDb) < 0.1, `avg ${m.avgPowerDb}`);
    const mid = curves.envelopeDb[Math.floor(curves.envelopeDb.length / 2)];
    assert.ok(Math.abs(mid) < 0.1, `envelope ${mid}`);
});

test('long boxes: no per-frame matrix beyond MAX_SLICE_CELLS, values still computed', () => {
    const x = tone(30, 4000, 0.5, 0, 30);
    const r = analyzeCall(x, SR, { start: 0, end: 30 }, { fftSize: 512, hop: 4 });   // 360k frames × 256 bins
    assert.equal(r.curves.frameDb, undefined);
    assert.ok(Math.abs(r.m.peakFreq - 4000) <= BIN);
    assert.ok(Number.isFinite(r.curves.contour[100]));
});

test('computer: worker that fails to start or crashes still settles every request', async () => {
    const x = tone(0.2, 4000, 0.5, 1.0, 2);
    const ab = { sampleRate: SR, numberOfChannels: 1, length: x.length, duration: 2, getChannelData: () => x };
    const lbl = { id: 'a', start: 0.9, end: 1.3 };
    // constructor throws
    const c1 = new CallMeasureComputer();
    c1.workerCtorOverride = function () { throw new Error('no worker'); };
    const got1 = [];
    c1.setOnResult((id, m) => got1.push(m));
    c1.request(lbl, ab, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(got1.length, 1);
    assert.ok(Math.abs(got1[0].peakFreq - 4000) <= BIN);
    assert.equal(c1.isPending('a'), false);
    // worker starts, then errors before answering
    let w;
    const c2 = new CallMeasureComputer();
    c2.workerCtorOverride = function () { w = { postMessage() {}, terminate() {} }; return w; };
    const got2 = [];
    c2.setOnResult((id, m) => got2.push(m));
    c2.request(lbl, ab, 0);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(got2.length, 0);
    w.onerror({ message: 'boom' });
    assert.equal(got2.length, 1);
    assert.ok(Math.abs(got2[0].peakFreq - 4000) <= BIN);
    assert.equal(c2.isPending('a'), false);
});

test('course of a call: a bat pulse (steep, then nearly level) and a warble', () => {
    // 256 kHz: 90 → 45 kHz in 3 ms, 45 → 43 kHz in the next 4 ms
    const sr = 256000, x = new Float32Array(sr / 50);
    let phase = 0;
    for (let i = 0; i < x.length; i++) {
        const t = i / sr - 0.005;
        if (t < 0 || t > 0.007) continue;
        const f = t < 0.003 ? 90000 - 15e6 * t : 45000 - 0.5e6 * (t - 0.003);
        phase += (2 * Math.PI * f) / sr;
        x[i] = 0.5 * Math.sin(phase) * Math.min(1, t / 0.0003, (0.007 - t) / 0.0003);
    }
    const m = measureCall(x, sr, { start: 0.004, end: 0.013, freqMin: 15000, freqMax: 120000 });
    assert.ok(Math.abs(m.charFreq - 44000) < 900 && Math.abs(m.charSlope + 0.5e6) < 0.3e6, JSON.stringify(m));
    assert.ok(m.maxFreq > 75000 && Math.abs(m.minFreq - 43000) < 800 && m.startFreq > m.endFreq && m.turns === 0, JSON.stringify(m));

    // 4 kHz ± 500 Hz, three times up and down in 0.6 s: five turns inside
    const y = new Float32Array(48000);
    phase = 0;
    for (let i = 9600; i < 38400; i++) { phase += (2 * Math.PI * (4000 - 500 * Math.cos(2 * Math.PI * 5 * (i / 48000 - 0.2)))) / 48000; y[i] = 0.3 * Math.sin(phase); }
    const w = measureCall(y, 48000, { start: 0.15, end: 0.85, freqMin: 2000, freqMax: 6000 });
    assert.equal(w.turns, 5);
    assert.ok(Math.abs(w.minFreq - 3500) < 60 && Math.abs(w.maxFreq - 4500) < 60);

    // no longer than one frame: no course, the other values stay
    const s = measureCall(y, 48000, { start: 0.3, end: 0.308, freqMin: 2000, freqMax: 6000 });
    assert.equal(s.charFreq, null);
    assert.ok(s.peakFreq > 3000);
});

test('values of version 1 are kept and measured again for the course', () => {
    const l = { start: 1, end: 2, freqMin: 1000, freqMax: 2000 };
    const old = { ...l, measure: { v: 1, fftSize: 512, hop: 256, box: measureKey(l), peakFreq: 1500 } };
    assert.equal(freshMeasure(old).peakFreq, 1500);
    assert.equal(needsMeasure(old), true);
    assert.equal(needsMeasure({ ...old, measure: { ...old.measure, v: 2 } }), false);
    assert.equal(needsMeasure(l), true);
    assert.equal(freshMeasure({ ...old, measure: { ...old.measure, v: 3 } }), undefined, 'a newer version is unknown');
});
