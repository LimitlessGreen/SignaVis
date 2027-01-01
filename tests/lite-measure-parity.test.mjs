// The editor (callMeasurements.ts) and the project-wide measurement (crate aw-analysis) use the same
// definitions: this file holds the values of the editor's code, the Rust test compares its own to them.
// After a wanted change of the definitions: UPDATE_PARITY=1 node --test tests/lite-measure-parity.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { measureCall } from '../src/domain/callMeasurements.ts';

const FILE = new URL('../src-tauri/crates/aw-analysis/tests/measure-parity.json', import.meta.url);
const sampleRate = 24000;

function signal() {
    let seed = 1;
    const x = new Float32Array(sampleRate * 2);
    for (let i = 0; i < x.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const noise = (seed / 4294967296 - 0.5) * 0.02;
        const t = i / sampleRate;
        const sweep = t >= 0.3 && t < 0.8 ? 0.4 * Math.sin(2 * Math.PI * (2000 * (t - 0.3) + 3000 * (t - 0.3) ** 2)) : 0;
        const tone = t >= 1.1 && t < 1.4 ? 0.1 * Math.sin(2 * Math.PI * 6500 * t) : 0;
        x[i] = noise + sweep + tone;
    }
    return x;
}

test('project-wide measurement: reference values are those of the editor', () => {
    const x = signal();
    const sels = [
        { start: 0.25, end: 0.85, freqMin: 1500, freqMax: 6000 },
        { start: 1.05, end: 1.45, freqMin: null, freqMax: null },
        { start: 0.5, end: 0.51, freqMin: 1000, freqMax: 8000 },   // shorter than one window
        { start: 0, end: 2, freqMin: null, freqMax: null },
    ];
    const cases = sels.map((sel) => {
        const { frames, bins, ...m } = measureCall(x, sampleRate, sel);
        return { sel, m };
    });
    if (process.env.UPDATE_PARITY) writeFileSync(FILE, `${JSON.stringify({ sampleRate, cases }, null, 1)}\n`);
    const kept = JSON.parse(readFileSync(FILE, 'utf8'));
    assert.equal(kept.cases.length, cases.length);
    cases.forEach((c, i) => {
        for (const [k, v] of Object.entries(c.m)) assert.ok(Math.abs(v - kept.cases[i].m[k]) < 1e-6 * Math.max(1, Math.abs(v)), `${k}: ${v} vs ${kept.cases[i].m[k]}`);
    });
});
