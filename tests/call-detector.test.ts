// call-detector.test.ts — SignaVis' own call detector against its training code:
// fixtures from call-detector/scripts/export_signavis_fixture.py, the shipped ONNX model
// run with onnxruntime-web. The sample's 48 kHz samples are read as 32 kHz (no resampler).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as ort from 'onnxruntime-web/wasm';
import { initSync, WasmStft } from '../src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm.js';
import { RAW_COLS, type FusedBox } from '../src/domain/detector/fusion.ts';
import { sourceOf } from '../src/domain/detector/birdboxStream.ts';
import {
    CALL_SPEC_PARAMS, callBoxes, detectTiles, floorSegments, fuseTiles, joinPhrases, nearTiles, subtractFloor, tileCount, tileStart,
    type RunTile,
} from '../src/domain/detector/callDetector.ts';

const at = (p: string) => new URL(p, import.meta.url);
const json = (p: string) => JSON.parse(readFileSync(at(p), 'utf8'));
initSync({ module: readFileSync(at('../src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm_bg.wasm')) });
const ref = json('./fixtures/call-detector/birdsong.json');
const MODEL = '../models/call-detector-v31/';
const config = json(`${MODEL}model_config.json`);
const model = readFileSync(at(MODEL + config.file));

ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';
const session = await ort.InferenceSession.create(new Uint8Array(model));
const inputs: Float32Array[] = [];
const runTile: RunTile = async (input, bands, width) => {
    inputs.push(input.slice());
    const r = await session.run({ spec: new ort.Tensor('float32', input, [1, 1, bands, width]) });
    return { peaks: r.peaks.data as Float32Array, size: r.size.data as Float32Array, offset: r.offset.data as Float32Array, H: r.peaks.dims[2], W: r.peaks.dims[3] };
};

/** 16-bit mono WAV samples, −1 … 1. */
function wav(path: string): Float32Array {
    const b = readFileSync(at(path));
    let o = 12;
    while (b.toString('latin1', o, o + 4) !== 'data') o += 8 + b.readUInt32LE(o + 4);
    return Float32Array.from({ length: b.readUInt32LE(o + 4) / 2 }, (_, i) => b.readInt16LE(o + 8 + 2 * i) / 32768);
}
const audio = wav('../demo/samples/birdsong.wav');

async function run(pcm: Float32Array, from?: number, to?: number) {
    const stft = new WasmStft(JSON.stringify(CALL_SPEC_PARAMS));
    const data: number[] = [];
    let next = from ?? 0, analyzedTo = 0;
    for await (const c of detectTiles(stft, runTile, sourceOf(pcm), 0.05, from, to)) { data.push(...c.data); next = c.next; analyzedTo = c.analyzedTo; }
    stft.free();
    return { data: Float32Array.from(data), rows: data.length / RAW_COLS, next, analyzedTo };
}
const whole = await run(audio);

/** Worst deviation (s, octaves, score) of the best match of every reference box [t0, t1, f0, f1, score]. */
function deviation(ours: number[][], theirs: number[][]): number {
    return Math.max(...theirs.map((r) => Math.min(...ours.map((o) => Math.max(
        Math.abs(o[0] - r[0]), Math.abs(o[1] - r[1]), Math.abs(Math.log2(o[2] / r[2])), Math.abs(Math.log2(o[3] / r[3])), Math.abs(o[4] - r[4]))))));
}
const plain = (b: FusedBox) => [b.t0, b.t1, b.flo, b.fhi, b.max];

test('model file matches its config', () => {
    assert.equal(createHash('sha256').update(model).digest('hex'), config.sha256);
    assert.equal(model.length, config.size);
});

test('noise floor: segments, digital silence and a short rest as in training', () => {
    const { bands, cases } = json('./fixtures/call-detector/log-floor.json');
    assert.deepEqual(floorSegments(13300), [0, 6000]);         // 13 s rest joins the segment before
    assert.deepEqual(floorSegments(9000), [0, 6000]);          // exactly half a segment stands alone
    assert.deepEqual(floorSegments(8999), [0]);
    assert.deepEqual(floorSegments(10), [0]);
    for (const c of cases) {
        const db = new Float32Array(c.frames * bands);
        for (let t = 0; t < c.frames; t++) for (let b = 0; b < bands; b++) {
            db[t * bands + b] = t >= 2000 && t < 4500 ? -200
                : -60 - 5 * b + 12 * Math.sin(t * 0.37 + b) + 6 * Math.sin(t * 0.011 * (b + 1)) + t * 0.002;
        }
        const segs = floorSegments(c.frames);
        segs.forEach((s, i) => subtractFloor(db.subarray(s * bands, (segs[i + 1] ?? c.frames) * bands), bands));
        c.at.forEach((f: number, i: number) => c.db[i].forEach((v: number, b: number) => {
            const ours = Math.min(80, Math.max(-20, db[f * bands + b]));   // stored range in training
            assert.ok(Math.abs(ours - v) < 1e-4, `frame ${f} band ${b}: ${ours} vs ${v}`);
        }));
    }
});

test('tiles as in training', () => {
    assert.deepEqual(Array.from({ length: tileCount(ref.frames) }, (_, k) => tileStart(k)), ref.tileStarts);
    assert.deepEqual([1, 250, 500, 501, 1000, 1250, 1251].map(tileCount), [1, 1, 1, 2, 3, 4, 5]);
});

test('model input matches the training spectrogram', () => {
    const b = readFileSync(at('./fixtures/call-detector/birdsong-spec.f32'));
    const spec = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    let worst = 0;
    for (let i = 0; i * ref.thin < 1000; i++) for (let r = 0; r < 128; r++) {
        worst = Math.max(worst, Math.abs(inputs[0][r * 1024 + i * ref.thin] - spec[i * 128 + r]));
    }
    assert.ok(worst < 2e-3, `worst ${worst}`);
});

test('boxes per tile and fused boxes match the Python pipeline', () => {
    const rows = Array.from({ length: whole.rows }, (_, r) => [...whole.data.subarray(r * RAW_COLS, r * RAW_COLS + RAW_COLS)]);
    for (const k of ref.tileStarts.keys()) {
        const theirs = ref.raw.filter((r: number[]) => r[0] === k && r[5] > 0.06).map((r: number[]) => r.slice(1));
        if (theirs.length) assert.ok(deviation(rows.filter((r) => r[0] === k).map((r) => r.slice(1, 6)), theirs) < 0.01, `tile ${k}`);
    }
    const boxes = fuseTiles(whole.data, whole.rows, whole.next);
    assert.ok(deviation(boxes.map(plain), ref.boxes.filter((b: number[]) => b[4] > 0.06)) < 0.02);
    assert.ok(Math.abs(boxes.length - ref.boxes.length) <= 2, `${boxes.length} vs ${ref.boxes.length}`);
    assert.equal(whole.analyzedTo, ref.frames / 100);
});

test('fusion of the Python boxes gives the Python result', () => {
    const data = Float32Array.from(ref.raw.flatMap(([k, t0, t1, f0, f1, s]: number[]) => [k, t0, t1, f0, f1, s, 0, tileStart(k) / 100, ref.frames / 100]));
    const boxes = fuseTiles(data, ref.raw.length, ref.tileStarts.length);
    assert.equal(boxes.length, ref.boxes.length);
    assert.ok(deviation(boxes.map(plain), ref.boxes) < 1e-4);
    assert.deepEqual(boxes.map((b) => b.n).sort(), ref.boxes.map((b: number[]) => b[5]).sort());
});

test('a stretch of a long recording gives the rows of the whole run', async () => {
    // 100 s: two floor segments, tiles across their border
    const long = new Float32Array(100 * 32000);
    for (let i = 0; i < long.length; i++) long[i] = audio[i % audio.length] * (i < long.length / 2 ? 1 : 0.2);
    const all = await run(long), { from, to } = nearTiles(60), part = await run(long, from, to);
    const inside = Array.from({ length: all.rows }, (_, r) => all.data.subarray(r * RAW_COLS, r * RAW_COLS + RAW_COLS))
        .filter((r) => r[0] >= from && r[0] < to).flatMap((r) => [...r]);
    assert.ok(part.rows > 20);
    assert.deepEqual([...part.data], inside);
    const near = (r: { data: Float32Array; rows: number; next: number }) => callBoxes(r, 0.1, 0).filter((b) => b.t0 > 55 && b.t1 < 65);
    assert.ok(near(all).length > 0);
    assert.deepEqual(near(part), near(all));
});

test('phrase gap joins neighbours in the same band only', () => {
    const b = (t0: number, t1: number, flo: number, fhi: number, max = 0.5): FusedBox => ({ t0, t1, flo, fhi, avg: max, max, n: 2, cls: 0 });
    const boxes = [b(0, 1, 2000, 4000), b(1.1, 2, 2100, 4000, 0.8), b(1.2, 1.5, 6000, 8000), b(2.5, 3, 2000, 4000)];
    assert.equal(joinPhrases(boxes, 0).length, 4);
    const j = joinPhrases(boxes, 0.2);
    assert.deepEqual(j.map((x) => [x.t0, x.t1, x.max, x.n]), [[0, 2, 0.8, 4], [1.2, 1.5, 0.5, 2], [2.5, 3, 0.5, 2]]);
    assert.equal(joinPhrases(boxes, 0.6).length, 2);
    assert.equal(boxes[0].t1, 1);   // input untouched
});

test('a very short recording and none at all', async () => {
    assert.equal((await run(audio.subarray(0, 16000))).next, 1);
    assert.equal((await run(new Float32Array(0))).rows, 0);
});

test('Lite bundles the ONNX runtime file the detector workers import', () => {
    const lite = readFileSync(at('../demo/vite.lite.config.js'), 'utf8').match(/ort: .*files: \[([^\]]*)\]/)![1];
    for (const w of ['birdbox', 'callDetector']) {
        const file = readFileSync(at(`../src/infrastructure/detector/${w}.worker.ts`), 'utf8').match(/\$\{msg\.ortBase\}([\w.]+)`/)![1];
        assert.ok(lite.includes(`'${file}'`), `${w}: ${file}`);
    }
});
