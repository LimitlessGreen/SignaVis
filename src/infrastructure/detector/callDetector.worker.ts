// ═══════════════════════════════════════════════════════════════════════
// infrastructure/detector/callDetector.worker.ts — own call detector in a worker
//
// Same messages as birdbox.worker.ts without the live ones; 'init' also has
// `dspUrl`, the aw-dsp WASM file.
// ═══════════════════════════════════════════════════════════════════════

import { BlockSource } from '../../domain/detector/birdboxStream.ts';
import { CALL_SPEC_PARAMS, detectTiles, type RunTile } from '../../domain/detector/callDetector.ts';
import { initSync, WasmStft } from '../wasm-dsp/pkg/aw_dsp_wasm.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ctx = self as any;

let runTile: RunTile | null = null;
let busy: Promise<void> = Promise.resolve();
const sources = new Map<number, BlockSource>();
const cancelled = new Set<number>();

const post = (msg: any, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);

async function fetchBytes(url: string): Promise<ArrayBuffer> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.arrayBuffer();
}

async function init(msg: any) {
    const ort = await import(/* @vite-ignore */ `${msg.ortBase}ort.wasm.min.mjs`);
    ort.env.wasm.wasmPaths = msg.ortBase;
    ort.env.wasm.numThreads = msg.threads ?? 1;
    ort.env.logLevel = 'error';
    const base = msg.modelUrl.endsWith('/') ? msg.modelUrl : msg.modelUrl + '/';
    const config = JSON.parse(new TextDecoder().decode(await fetchBytes(base + 'model_config.json')));
    const [dsp, model] = await Promise.all([fetchBytes(msg.dspUrl), fetchBytes(base + config.file)]);
    initSync({ module: dsp });
    const session = await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    runTile = async (input, bands, width) => {
        const { peaks, size, offset } = await session.run({ spec: new ort.Tensor('float32', input, [1, 1, bands, width]) });
        return { peaks: peaks.data, size: size.data, offset: offset.data, H: peaks.dims[2], W: peaks.dims[3] };
    };
    post({ type: 'ready', config });
}

async function runFile(msg: any) {
    const { id } = msg;
    if (cancelled.delete(id)) return;   // stopped while queued
    const source = new BlockSource(msg.length, (from, to) => post({ type: 'ask', id, from, to }));
    sources.set(id, source);
    const stft = new WasmStft(JSON.stringify(CALL_SPEC_PARAMS));
    try {
        for await (const chunk of detectTiles(stft, runTile!, source, msg.conf, msg.from ?? 0, msg.to ?? Infinity)) {
            // Many tiles pass between two reads: let a 'cancel' in
            await new Promise((r) => setTimeout(r, 0));
            if (cancelled.has(id)) return;
            post({ type: 'rows', id, ...chunk }, [chunk.data.buffer]);
        }
        post({ type: 'done', id });
    } catch (err) {
        if (!cancelled.has(id)) throw err;   // a cancelled read: the page no longer waits
    } finally {
        stft.free();
        sources.delete(id);
        cancelled.delete(id);
    }
}

ctx.onmessage = (e: MessageEvent) => {
    const msg = e.data as any;
    const fail = (err: unknown) => post({ type: 'error', id: msg.id, message: String((err as Error)?.message || err) });
    switch (msg.type) {
        case 'init': busy = busy.then(() => init(msg)).catch(fail); break;
        case 'file': busy = busy.then(() => runFile(msg)).catch(fail); break;   // runs one after another
        case 'block': sources.get(msg.id)?.receive({ from: msg.from, data: msg.data }); break;
        case 'cancel':
            cancelled.add(msg.id);
            sources.get(msg.id)?.cancel(new Error('Detection cancelled'));
            break;
        default: fail(new Error(`unknown message ${msg.type}`));
    }
};
