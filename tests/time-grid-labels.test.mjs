// The times in the spectrogram stay readable: outlined, at the bottom (lanes cover the top).
import test from 'node:test';
import assert from 'node:assert/strict';
import { drawTimeGrid } from '../src/domain/spectrogram.ts';

test('time labels are outlined and stand at the bottom of the spectrogram', () => {
    const before = globalThis.Path2D;
    globalThis.Path2D = class { moveTo() {} lineTo() {} };
    try {
        const calls = [];
        const ctx = {
            save() {}, restore() {}, stroke() {},
            strokeText: (t, x, y) => calls.push(['stroke', t, y]),
            fillText: (t, x, y) => calls.push(['fill', t, y]),
        };
        drawTimeGrid({ ctx, width: 400, height: 300, duration: 10, pixelsPerSecond: 100 });
        assert.ok(calls.length >= 2);
        assert.equal(ctx.textBaseline, 'bottom');
        for (let i = 0; i < calls.length; i += 2) {
            assert.deepEqual([calls[i][0], calls[i + 1][0]], ['stroke', 'fill']);
            assert.equal(calls[i][1], calls[i + 1][1]);
            assert.ok(calls[i][2] > 280);
        }
    } finally {
        globalThis.Path2D = before;
    }
});
