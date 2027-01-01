import test from 'node:test';
import assert from 'node:assert/strict';
import { ClipPlayer, boostFor, chunksOf } from '../src/app/clip-player.ts';

globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 1).unref();
globalThis.cancelAnimationFrame ??= (h) => clearTimeout(h);

/** AudioContext whose clock is moved by hand. Buffers carry their duration in the loaded "bytes". */
function fakeContext() {
    const ctx = {
        currentTime: 0, state: 'running', started: [], destination: {},
        createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
        createBufferSource() {
            const n = { buffer: null, onended: null, stopped: false, connect() {}, disconnect() {}, stop() { n.stopped = true; }, start(at) { n.at = at; ctx.started.push(n); } };
            return n;
        },
        decodeAudioData: async (b) => ({ duration: b.dur, getChannelData: () => Float32Array.of(0, b.peak ?? 0.1) }),
        resume: async () => {},
    };
    return ctx;
}
const settle = () => new Promise((r) => setTimeout(r, 5));
const clip = (t0, t1, recordingId = 1) => ({ root: '/p', recordingId, t0, t1 });

test('a passage is cut into excerpts without gaps', () => {
    assert.deepEqual(chunksOf(clip(5, 47), 20).map((c) => [c.t0, c.t1]), [[5, 25], [25, 45], [45, 47]]);
    assert.deepEqual(chunksOf(clip(3, 6)).map((c) => [c.t0, c.t1]), [[3, 6]]);
    assert.deepEqual(chunksOf(clip(4, 4)), []);
});

test('quiet clips are raised, loud ones stay, noise is limited', () => {
    assert.equal(boostFor(0.9), 1);
    assert.ok(Math.abs(boostFor(0.1) - 7) < 1e-9);
    assert.equal(boostFor(0.001), 10);
    assert.equal(boostFor(0), 1);
});

test('excerpts follow each other; the end is reported once', async () => {
    const ctx = fakeContext();
    const ends = [];
    const p = new ClipPlayer({ context: () => ctx, load: async (c) => ({ dur: c.t1 - c.t0 }) });
    await p.play(clip(0, 30), { onEnd: (w) => ends.push(w) });
    await settle();
    assert.deepEqual(ctx.started.map((n) => n.at), [0, 20]);
    ctx.started[0].onended();
    assert.equal(ends.length, 0, 'not over after the first excerpt');
    ctx.started[1].onended();
    assert.deepEqual(ends, [{ finished: true }]);
    assert.equal(p.clip, null);
});

test('a new clip replaces the one before, also while that is still loading', async () => {
    const ctx = fakeContext();
    const waiting = [];
    const p = new ClipPlayer({ context: () => ctx, load: (c) => new Promise((r) => waiting.push(() => r({ dur: c.t1 - c.t0 }))) });
    const ends = [];
    void p.play(clip(0, 3), { onEnd: (w) => ends.push(['a', w.finished]) });
    void p.play(clip(3, 6), { onEnd: (w) => ends.push(['b', w.finished]) });
    assert.deepEqual(ends, [['a', false]]);
    waiting.forEach((f) => f());
    await settle();
    assert.equal(ctx.started.length, 1, 'the replaced clip never sounds');
    p.stop();
    assert.ok(ctx.started[0].stopped);
    assert.deepEqual(ends, [['a', false], ['b', false]]);
});

test('preloaded clips are fetched once; the same id in another project is another clip; errors are not kept', async () => {
    const ctx = fakeContext();
    let calls = 0, fail = false;
    const p = new ClipPlayer({ context: () => ctx, load: async (c) => { calls++; if (fail) throw new Error('drive is away'); return { dur: c.t1 - c.t0 }; } });
    p.preload(clip(0, 3));
    await p.play(clip(0, 3));
    assert.equal(calls, 1);
    await p.play({ ...clip(0, 3), root: '/other' });
    assert.equal(calls, 2);
    fail = true;
    const ends = [];
    await p.play(clip(9, 12), { onEnd: (w) => ends.push(w.error) });
    assert.deepEqual(ends, ['drive is away']);
    fail = false;
    await p.play(clip(9, 12), { onEnd: (w) => ends.push(w.error) });
    assert.equal(ends.length, 1, 'plays once the drive is back');
});

test('an hour is fetched as it is heard, and what was heard is let go', async () => {
    const ctx = fakeContext();
    let loaded = 0, ended = null;
    const times = [];
    const p = new ClipPlayer({ context: () => ctx, load: async (c) => { loaded++; return { dur: c.t1 - c.t0 }; } });
    await p.play(clip(0, 3600), { onEnd: (w) => { ended = w; }, onTime: (t) => times.push(t) });
    await settle();
    assert.equal(loaded, 2, 'one sounds, one waits');
    for (let i = 0; i < 179; i++) {
        ctx.currentTime = (i + 1) * 20;
        ctx.started[i].onended();
        await settle();
        assert.ok(ctx.started.length <= i + 3, `after ${i + 1}: ${ctx.started.length}`);
    }
    assert.equal(ctx.started.length, 180);
    assert.ok(ctx.started.every((n, i) => n.at === i * 20), 'without gaps');
    assert.ok(times.at(-1) >= 3580, `playhead at ${times.at(-1)}`);
    assert.equal(ended, null);
    ctx.started[179].onended();
    assert.deepEqual(ended, { finished: true });
});

test('an excerpt that comes late is played late, and the one after it follows', async () => {
    const ctx = fakeContext();
    const waiting = [];
    const p = new ClipPlayer({ context: () => ctx, load: (c) => new Promise((r) => waiting.push(() => r({ dur: c.t1 - c.t0 }))) });
    const playing = p.play(clip(0, 60));
    waiting.shift()();
    await playing;
    await settle();
    ctx.currentTime = 25;
    ctx.started[0].onended();
    waiting.shift()();
    await settle();
    waiting.shift()();
    await settle();
    assert.deepEqual(ctx.started.map((n) => n.at), [0, 25, 45]);
    p.stop();
});
