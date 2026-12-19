// The two finest pyramid levels of a long recording are not stored but computed when shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initSync, WasmStft, WasmPyramidBuilderV2, decodeF16 } from '../src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm.js';
import { firstStoredLevel, levelSizes, maxPoolFrames } from '../src/infrastructure/wasm-dsp/fineLevels.ts';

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
