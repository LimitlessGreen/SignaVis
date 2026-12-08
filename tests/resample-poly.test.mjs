import test from 'node:test';
import assert from 'node:assert/strict';
import { resamplePoly } from '../src/shared/resamplePoly.ts';

// Reference: scipy.signal.resample_poly (values printed by scipy 1.x, float32 input)
const sig = (n, sr, parts) => Float32Array.from({ length: n }, (_, i) => parts.reduce((s, [a, f]) => s + a * Math.sin(2 * Math.PI * f * i / sr), 0));
const pick = (a) => [0, 1, 2, 100, 1000, a.length >> 1, a.length - 1].map((i) => a[i]);
const close = (a, b) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 2e-5, `${i}: ${v} vs ${b[i]}`));

test('resamplePoly 48 → 32 kHz matches scipy', () => {
    const y = resamplePoly(sig(4800, 48000, [[0.5, 440], [0.3, 9000], [0.2, 15000]]), 32000, 48000);
    assert.equal(y.length, 3200);
    close(pick(y), [0.1313567, 0.3176098, -0.0617883, 0.4514461, -0.3619235, -0.0, -0.3176097]);
});

test('resamplePoly 44.1 → 32 kHz matches scipy', () => {
    const y = resamplePoly(sig(4410, 44100, [[0.5, 1000], [0.4, 12000]]), 32000, 44100);
    assert.equal(y.length, 3200);
    close(pick(y), [0.0823949, 0.3542811, -0.1950641, 0.3536957, 0.5004048, 0.0, -0.3542811]);
});

test('resamplePoly: same rate is a no-op', () => {
    const x = new Float32Array([1, 2, 3]);
    assert.equal(resamplePoly(x, 32000, 32000), x);
});

test('resamplePolyAsync gives the same samples as resamplePoly', async () => {
    const { resamplePoly, resamplePolyAsync } = await import('../src/shared/resamplePoly.ts');
    const x = Float32Array.from({ length: 9000 }, (_, i) => Math.sin(i / 7));
    assert.deepEqual(await resamplePolyAsync(x, 32000, 44100, 1000), resamplePoly(x, 32000, 44100));
});
