#!/usr/bin/env node
/**
 * SignaVis' call detector on 32 kHz WAV files (16-bit PCM or 32-bit float), with the app's own code (no browser):
 * one JSON of boxes [t0, t1, fLo, fHi, score] per file, to score against annotations with the
 * training repo's metric (call_detector.eval.metrics). `--shard=i/n` takes every n-th file.
 * The JSON is named after the WAV file, so two files of the same name are refused.
 *
 * node --import tsx scripts/call-detector/detect-wavs.mjs --out=DIR [--shard=0/6] file.wav …
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as ort from 'onnxruntime-web/wasm';
import { initSync, WasmStft } from '../../src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm.js';
import { CALL_SPEC_PARAMS, callBoxes, detectTiles } from '../../src/domain/detector/callDetector.ts';
import { sourceOf } from '../../src/domain/detector/birdboxStream.ts';

const args = process.argv.slice(2);
const opt = (k, d) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const [shard, shards] = opt('shard', '0/1').split('/').map(Number), out = opt('out');
const all = args.filter((a) => !a.startsWith('--')), files = all.filter((_, i) => i % shards === shard);
const jsonName = (f) => `${basename(f).replace(/\.wav$/i, '')}.json`;
if (!out || !files.length) { console.error('usage: detect-wavs.mjs --out=DIR [--shard=i/n] file.wav …'); process.exit(2); }
const byName = new Map();   // over all shards: they write into the same folder
for (const f of all) {
    const name = jsonName(f).toLowerCase(), other = byName.get(name);
    if (other !== undefined) { console.error(`${other} and ${f} would both be written to ${jsonName(f)}`); process.exit(2); }
    byName.set(name, f);
}

const at = (p) => readFileSync(new URL(`../../${p}`, import.meta.url));
initSync({ module: at('src/infrastructure/wasm-dsp/pkg/aw_dsp_wasm_bg.wasm') });
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';
const session = await ort.InferenceSession.create(new Uint8Array(at('models/call-detector-v31/call_detector_fp16.onnx')));
const runTile = async (input, bands, width) => {
    const r = await session.run({ spec: new ort.Tensor('float32', input, [1, 1, bands, width]) });
    return { peaks: r.peaks.data, size: r.size.data, offset: r.offset.data, H: r.peaks.dims[2], W: r.peaks.dims[3] };
};

/** Mono samples of a WAV file (16-bit PCM or 32-bit float), channels averaged. */
function wav(path) {
    const b = readFileSync(path);
    let o = 12, fmt = null;
    while (b.toString('latin1', o, o + 4) !== 'data') {
        const size = b.readUInt32LE(o + 4);
        if (b.toString('latin1', o, o + 4) === 'fmt ') fmt = { tag: b.readUInt16LE(o + (b.readUInt16LE(o + 8) === 0xfffe ? 32 : 8)), ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
        o += 8 + size + (size & 1);
    }
    // Format tag 1: PCM, 3: float (in the subformat of an extensible header)
    const known = (fmt.tag === 1 && fmt.bits === 16) || (fmt.tag === 3 && fmt.bits === 32);
    if (fmt.sr !== CALL_SPEC_PARAMS.sampleRate || !known) throw new Error(`${path}: need 32 kHz, 16-bit PCM or 32-bit float (${JSON.stringify(fmt)})`);
    const width = fmt.bits / 8, n = Math.floor(Math.min(b.readUInt32LE(o + 4), b.length - o - 8) / (fmt.ch * width));
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        for (let c = 0; c < fmt.ch; c++) {
            const p = o + 8 + (i * fmt.ch + c) * width;
            x[i] += (width === 2 ? b.readInt16LE(p) / 32768 : b.readFloatLE(p)) / fmt.ch;
        }
    }
    return x;
}

for (const f of files) {
    const stft = new WasmStft(JSON.stringify(CALL_SPEC_PARAMS)), rows = [], t0 = performance.now();
    let next = 0;
    for await (const c of detectTiles(stft, runTile, sourceOf(wav(f)), 0.05)) { for (const v of c.data) rows.push(v); next = c.next; }
    stft.free();
    const t1 = performance.now();
    const boxes = callBoxes({ data: Float32Array.from(rows), rows: rows.length / 9, next }, 0, 0);
    writeFileSync(join(out, jsonName(f)), JSON.stringify(boxes.map((b) => [b.t0, b.t1, b.flo, b.fhi, b.max])));
    console.log(`${basename(f)}: ${next} tiles, ${boxes.length} boxes, detect ${Math.round(t1 - t0)} ms, fuse ${Math.round(performance.now() - t1)} ms`);
}
