// The two finest pyramid levels of a long recording are not stored but computed when shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initSync, WasmStft, WasmPyramidBuilderV2, decodeF16 } from '../src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm.js';
import { firstStoredLevel, framesForStart, levelSizes, maxPoolFrames, tileJobFrames } from '../src/infrastructure/wasm-dsp/fineLevels.ts';

initSync({ module: fs.readFileSync(new URL('../src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm_bg.wasm', import.meta.url)) });

test('an hour is stored without its two finest levels, a short recording whole', () => {
    const hour = levelSizes(3600 * 375, 1025, 6);
    assert.equal(firstStoredLevel(hour), 2);
    const stored = hour.slice(2).reduce((a, b) => a + b, 0);
    assert.ok(stored < 250e6, `${stored} bytes`);
    assert.equal(firstStoredLevel(levelSizes(60 * 375, 1025, 3)), 0);
    assert.equal(firstStoredLevel([1e9]), 0, 'the only level stays');
});

test('a computed level equals the one the pyramid builder makes', () => {
    const sr = 8000, n = sr * 90;
    const samples = Float32Array.from({ length: n }, (_, i) => 0.4 * Math.sin(i * 0.3) * ((i >> 13) & 1) + 0.01 * Math.sin(i * i));
    const params = JSON.stringify({ sampleRate: sr, winLen: 256, hop: 64, nFft: 256, window: { kind: 'hann' },
        scale: { kind: 'linear' }, pcen: null, reassign: false, output: 'db' });
    const stft = new WasmStft(params);
    const bins = stft.outBins(), total = stft.nFrames(n);
    const level0 = stft.blockValues(samples, 0, 0, total, total);
    const builder = new WasmPyramidBuilderV2(params, n);
    const nLevels = builder.nLevels();
    builder.pushBlock(level0);
    const meta = JSON.parse(builder.finish());
    const sizes = levelSizes(total, bins, nLevels);
    assert.ok(nLevels >= 3);
    for (let k = 0; k < nLevels; k++) {
        const bytes = builder.takeLevel(k);
        assert.equal(bytes.length, sizes[k]);
        if (k === 0) continue;
        const want = decodeF16(bytes), got = maxPoolFrames(level0, bins, meta.levels[k].factor);
        assert.equal(got.length, want.length);
        for (let i = 0; i < got.length; i++) assert.ok(Math.abs(got[i] - want[i]) <= 0.1, `level ${k} [${i}] ${got[i]} vs ${want[i]}`);
    }
});

test('PCEN: the first tiles equal the stored ones when the time constant is longer than a job', () => {
    const sr = 48000, hop = 128, total = 6000, n = 1024;
    const p = { sampleRate: sr, winLen: 256, hop, nFft: 256, window: { kind: 'hann' }, scale: { kind: 'linear' },
        pcen: { gain: 0.8, bias: 10, power: 0.25, eps: 1e-6, timeConstant: 5 }, reassign: false, output: 'db' };
    // Quiet, then loud after the first job: the initial state differs if only that job is averaged.
    const samples = Float32Array.from({ length: total * hop }, (_, i) => (i < 1200 * hop ? 0.001 : 0.5) * Math.sin(i * 0.3));
    const stft = new WasmStft(JSON.stringify(p));
    const bins = stft.outBins();
    const stored = stft.blockValues(samples, 0, 0, total, total).slice(0, n * bins);
    const worst = (frames) => {
        const got = stft.blockValues(samples, 0, 0, frames, total);
        return stored.reduce((m, v, i) => Math.max(m, Math.abs(v - got[i])), 0);
    };
    assert.ok(worst(n) > 0.01, 'the short block alone differs');
    assert.equal(framesForStart(p, 0, n, total), 1875);
    assert.ok(worst(framesForStart(p, 0, n, total)) < 1e-4);
    assert.equal(framesForStart(p, 3000, n, total), n);
    assert.equal(framesForStart({ ...p, pcen: null }, 0, n, total), n);
    assert.ok(tileJobFrames(stft, 1e6) > 20000, 'jobs grow with the warm-up');
    assert.equal(tileJobFrames(new WasmStft(JSON.stringify({ ...p, pcen: null })), 1e6), 1024);
});

test('PCEN: a time constant longer than a block of the build gives the same values in every block', () => {
    const sr = 48000, hop = 32, total = 9000, block = 6000;
    const p = { sampleRate: sr, winLen: 256, hop, nFft: 256, window: { kind: 'hann' }, scale: { kind: 'linear' },
        pcen: { gain: 0.8, bias: 10, power: 0.25, eps: 1e-6, timeConstant: 5 }, reassign: false, output: 'db' };
    // Loud after the first block: the start must average 7500 frames, not the 6000 of the block
    const samples = Float32Array.from({ length: total * hop }, (_, i) => (i < block * hop ? 0.001 : 0.5) * Math.sin(i * 0.3));
    const stft = new WasmStft(JSON.stringify(p));
    const bins = stft.outBins(), whole = stft.blockValues(samples, 0, 0, total, total);
    const worst = (f0, n) => {
        const got = stft.blockValues(samples, 0, f0, framesForStart(p, f0, n, total), total);
        let m = 0;
        for (let i = 0; i < n * bins; i++) m = Math.max(m, Math.abs(got[i] - whole[f0 * bins + i]));
        return m;
    };
    assert.ok(worst(0, block) < 1e-4, 'first block of the build');
    assert.ok(worst(5120, 1024) < 1e-4, 'a tile across the end of that block');
});
