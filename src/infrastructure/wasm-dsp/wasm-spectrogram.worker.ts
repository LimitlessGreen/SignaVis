// ═══════════════════════════════════════════════════════════════════════
// wasm-spectrogram.worker.ts — WASM spectrogram for long recordings
//
// One script, two roles (set by the first 'init' message):
//   compute — band energies for independent blocks (runs N×, parallel)
//   coord   — reads the WAV File in slices, fans blocks out to compute
//             workers via MessagePorts, finalizes PCEN in order, writes the
//             multi-level pyramid to OPFS and serves tile reads. The finest
//             levels of long files are computed on request (fineLevels.ts).
//
// No SharedArrayBuffer needed → works on plain static hosting.
// Level files are as in the native Tauri store (aw-dsp/pyramid.rs), which has all levels.
// ═══════════════════════════════════════════════════════════════════════

import {
    initSync, WasmStft, WasmPyramidBuilderV2,
    decodeF16, wavInfo, wavChannel0,
} from './pkg/aw_dsp_wasm.js';
import { WASM_PYRAMID_BLOCK_FRAMES, wasmComputeBlockFrames } from '../../shared/constants.ts';
import { firstStoredLevel, framesForStart, levelSizes, maxPoolFrames, tileJobFrames } from './fineLevels.ts';
import { bandFloorSampled } from './bandFloorSampled.ts';
import { pruneTileStores, markStoreUsed, TILE_CACHE_DEFAULT_MAX_BYTES } from '../storage/tileStoreLru.ts';

const PREVIEW_STAT_SAMPLES = 12;   // windows sampled for provisional contrast stats
const PREVIEW_STAT_FRAMES = 128;   // frames per window

// OPFS sync access handles are worker-only and missing from the DOM lib.
interface FileSystemSyncAccessHandle {
    read(buf: Uint8Array, opts?: { at: number }): number;
    write(buf: Uint8Array, opts?: { at: number }): number;
    truncate(size: number): void;
    flush(): void;
    close(): void;
}
declare global {
    interface FileSystemFileHandle { createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle> }
}

const STORE_ROOT = 'aw-spectrograms';
const FORMAT_VERSION = 4;  // aw_dsp::pyramid::FORMAT_VERSION

type Ctx = { postMessage(msg: any, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent) => void) | null };
const ctx = self as unknown as Ctx;

ctx.onmessage = (e: MessageEvent) => {
    const msg = e.data;
    if (msg.type !== 'init') return;
    initSync({ module: msg.module as WebAssembly.Module | ArrayBuffer });
    if (msg.role === 'compute') startCompute(msg.port as MessagePort);
    else startCoordinator(msg.ports as MessagePort[]);
};

// ── compute role ─────────────────────────────────────────────────────

function startCompute(port: MessagePort) {
    let engine: WasmStft | null = null;
    let engineKey = '';
    port.onmessage = (e: MessageEvent) => {
        const { id, paramsJson, samples } = e.data;
        if (paramsJson !== engineKey) {
            engine?.free();
            engine = new WasmStft(paramsJson);
            engineKey = paramsJson;
        }
        const data = engine!.blockValues(samples as Float32Array, e.data.first, e.data.f0, e.data.n, e.data.total);
        port.postMessage({ id, data }, [data.buffer]);
    };
}

// ── coordinator role ─────────────────────────────────────────────────

interface WavMeta { sampleRate: number; channels: number; bitsPerSample: number; float: boolean; dataOffset: number; nSamples: number }

/** Subset of FileSystemSyncAccessHandle used for level files. */
type LevelFile = Pick<FileSystemSyncAccessHandle, 'read' | 'write' | 'flush' | 'close'>;

/** In-memory level file for browsers without OPFS sync handles (no caching). */
class MemLevelFile implements LevelFile {
    private buf: Uint8Array<ArrayBuffer>;
    private size = 0;
    constructor(bytes: number) { this.buf = new Uint8Array(bytes); }
    write(bytes: Uint8Array, opts?: { at: number }) {
        const at = opts?.at ?? this.size;
        if (at + bytes.length > this.buf.length) {
            const grown = new Uint8Array(Math.max(at + bytes.length, this.buf.length * 2));
            grown.set(this.buf.subarray(0, this.size));
            this.buf = grown;
        }
        this.buf.set(bytes, at);
        this.size = Math.max(this.size, at + bytes.length);
        return bytes.length;
    }
    read(out: Uint8Array, opts?: { at: number }) {
        const at = opts?.at ?? 0;
        const n = Math.max(0, Math.min(out.length, this.size - at));
        out.set(this.buf.subarray(at, at + n));
        return n;
    }
    flush() { /* nothing to persist */ }
    close() { this.buf = new Uint8Array(0); this.size = 0; }
}

const opfsAvailable = () =>
    typeof navigator.storage?.getDirectory === 'function'
    && typeof (globalThis as any).FileSystemFileHandle?.prototype?.createSyncAccessHandle === 'function';

interface Store {
    key: string;
    meta: any;
    bins: number;
    /** Finest stored level; `handles[0]` belongs to it. */
    firstLevel: number;
    handles: LevelFile[];
    /** For tiles of the levels that are not stored. */
    source: FrameSource;
}

/** Computes frames of level 0 from the samples. */
interface FrameSource {
    engine: WasmStft;
    paramsJson: string;
    nSamples: number;
    /** Level-0 frames of the whole recording. */
    total: number;
    /** Samples [first, first + n), inside the recording. */
    read(first: number, n: number): Promise<Float32Array>;
}

function startCoordinator(ports: MessagePort[]) {
    const pending = new Map<number, (data: Float32Array) => void>();
    let nextId = 0;
    let rr = 0;
    for (const p of ports) {
        p.onmessage = (e: MessageEvent) => {
            const cb = pending.get(e.data.id);
            pending.delete(e.data.id);
            cb?.(e.data.data);
        };
    }
    /** `args` is engine-specific (see startCompute). */
    const computeBlock = (paramsJson: string, samples: Float32Array, args: Record<string, unknown>) =>
        new Promise<Float32Array>((resolve) => {
            const id = nextId++;
            pending.set(id, resolve);
            ports[rr++ % ports.length].postMessage({ id, paramsJson, samples, ...args }, [samples.buffer]);
        });

    let store: Store | null = null;
    let preview: { source: FrameSource; first: Float32Array } | null = null;
    let cancelled = false;

    const closeStore = () => {
        preview?.source.engine.free();
        preview = null;
        if (!store) return;
        store.source.engine.free();
        for (const h of store.handles) { try { h.close(); } catch { /* already closed */ } }
        store = null;
    };

    const pageReads = new Map<number, (samples: Float32Array) => void>();
    let nextRead = 0;
    /** Samples of the decoded recording, which the page has in memory anyway. */
    const readFromPage = (first: number, n: number) => new Promise<Float32Array>((resolve) => {
        const id = nextRead++;
        pageReads.set(id, resolve);
        ctx.postMessage({ type: 'readSamples', id, first, n });
    });

    /** Header and engine for `file`; frames come from the page's samples where they are the same. */
    async function openSource(file: Blob, params: any, page?: { length: number; sampleRate: number }): Promise<{ source: FrameSource; wav: WavMeta }> {
        const wav: WavMeta = JSON.parse(wavInfo(new Uint8Array(await file.slice(0, 1 << 16).arrayBuffer())));
        const paramsJson = JSON.stringify(v2ForSampleRate(params, wav.sampleRate));
        const engine = new WasmStft(paramsJson);
        const fromPage = page?.length === wav.nSamples && page.sampleRate === wav.sampleRate;
        return { wav, source: {
            engine, paramsJson, nSamples: wav.nSamples, total: engine.nFrames(wav.nSamples),
            read: fromPage ? readFromPage : (first, n) => readWavSamples(file, wav, first, n),
        } };
    }

    ctx.onmessage = async (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === 'samples') {
            const done = pageReads.get(msg.id);
            pageReads.delete(msg.id);
            done?.(msg.samples);
            return;
        }
        try {
            if (msg.type === 'previewOpen') {
                closeStore();
                if (cacheLimit(msg) <= 0) await afterOpen(null, 0); // cache off: drop existing stores too
                const cached = cacheLimit(msg) > 0 ? await tryOpenCached(msg, FORMAT_VERSION) : null;
                if (cached) {
                    await afterOpen(msg.key, cacheLimit(msg));
                    store = cached;
                    ctx.postMessage({ type: 'opened', requestId: msg.requestId, meta: cached.meta, fromCache: true });
                } else {
                    const { source } = await openSource(msg.file, msg.params, msg.page);
                    const { engine, paramsJson, total } = source;
                    preview = { source, first: new Float32Array(0) };
                    const first = await previewTile(0, Math.min(total, 1024));
                    preview.first = first;
                    const builder = new WasmPyramidBuilderV2(paramsJson, source.nSamples);
                    try {
                        builder.pushBlock(first);
                        // Contrast statistics from short windows spread over the whole
                        // file, so they barely change when the full pyramid takes over.
                        for (const [a, b] of previewSampleRanges(total, first.length / engine.outBins())) {
                            builder.pushBlock(await previewTile(a, b));
                        }
                        const meta = JSON.parse(builder.finish());
                        // Until the complete pyramid is ready, request full-resolution
                        // tiles only. Their statistics are provisional (sampled).
                        meta.levels = [{ ...meta.levels[0], nFrames: total }];
                        ctx.postMessage({ type: 'opened', requestId: msg.requestId, meta, fromCache: false });
                    } finally { builder.free(); }
                }
            } else if (msg.type === 'open') {
                cancelled = false;
                closeStore();
                let r;
                try {
                    r = await open(msg, cacheLimit(msg) <= 0);
                } catch (err: any) {
                    // OPFS full (long recordings, small quota): build the pyramid in worker memory instead.
                    if (err?.name !== 'QuotaExceededError' || cancelled) throw err;
                    console.warn('[wasm-spectrogram] OPFS quota exceeded, keeping the pyramid in memory', err);
                    r = await open(msg, true);
                }
                await afterOpen(r.persistent ? msg.key : null, cacheLimit(msg));
                ctx.postMessage({ type: 'opened', requestId: msg.requestId, meta: r.meta, fromCache: r.fromCache, persistent: r.persistent });
            } else if (msg.type === 'compute') {
                const r = computeAll(msg.samples as Float32Array, msg.sampleRate, msg.params);
                const done = await r;
                ctx.postMessage({ type: 'computed', requestId: msg.requestId, ...done }, [done.data.buffer]);
            } else if (msg.type === 'tile') {
                const data = preview ? await previewTile(msg.f0, msg.f1) : await readTile(msg.level, msg.f0, msg.f1);
                ctx.postMessage({ type: 'tile', requestId: msg.requestId, data }, [data.buffer]);
            } else if (msg.type === 'cancel') {
                cancelled = true;
            } else if (msg.type === 'close') {
                closeStore();
            }
        } catch (err: any) {
            ctx.postMessage({ type: 'error', requestId: msg.requestId, message: err?.message || String(err) });
        }
    };

    /** Up to PREVIEW_STAT_SAMPLES evenly spaced frame windows after the first block. */
    function previewSampleRanges(total: number, covered: number): [number, number][] {
        const out: [number, number][] = [];
        const rest = total - covered;
        if (rest <= 0) return out;
        const n = Math.min(PREVIEW_STAT_SAMPLES, Math.ceil(rest / PREVIEW_STAT_FRAMES));
        for (let i = 0; i < n; i++) {
            const a = covered + Math.floor(((i + 0.5) / n) * rest - PREVIEW_STAT_FRAMES / 2);
            const lo = Math.max(covered, Math.min(a, total - PREVIEW_STAT_FRAMES));
            out.push([lo, Math.min(total, lo + PREVIEW_STAT_FRAMES)]);
        }
        return out;
    }

    async function previewTile(f0: number, f1: number): Promise<Float32Array> {
        const p = preview;
        if (!p) throw new Error('no preview open');
        const { engine, total } = p.source;
        const a = Math.max(0, Math.min(f0, total));
        const b = Math.max(a, Math.min(f1, total));
        if (a === 0 && p.first.length && b * engine.outBins() <= p.first.length) {
            return p.first.slice(0, b * engine.outBins());
        }
        return (await startFrames(p.source, a, b - a)).result;
    }

    /**
     * Reads the samples for level-0 frames [f0, f0 + n) and hands them to a compute worker;
     * wrapped so awaiting the read does not await the result.
     */
    async function startFrames(src: FrameSource, f0: number, n: number): Promise<{ result: Promise<Float32Array> }> {
        const { paramsJson, total } = src;
        const wanted = n;
        n = framesForStart(JSON.parse(paramsJson), f0, n, total);
        const [lo, hi] = src.engine.blockFrameRange(f0, n, total);
        const [start, len] = src.engine.sampleRange(lo, hi - lo);
        const first = Math.max(0, Math.min(start, src.nSamples));
        const samples = await src.read(first, Math.max(0, Math.min(src.nSamples, start + len) - first));
        const result = computeBlock(paramsJson, samples, { first, f0, n, total });
        return { result: n === wanted ? result : result.then((d) => d.slice(0, wanted * (d.length / n))) };
    }

    /**
     * Frames [a, b) of a level that is not stored: level-0 frames computed in parallel and pooled
     * job by job, so a long range does not hold all of level 0.
     */
    async function computeTile(s: Store, level: number, a: number, b: number): Promise<Float32Array> {
        const factor = s.meta.levels[level].factor;
        const { bins, source } = s;
        const out = new Float32Array((b - a) * bins);
        const per = Math.max(1, Math.floor(tileJobFrames(source.engine, source.total) / factor));
        let next = a;
        const lane = async () => {
            while (next < b) {
                if (store !== s) throw new Error('closed');
                const g0 = next;
                next = Math.min(b, g0 + per);
                const f0 = g0 * factor, f1 = Math.min(source.total, next * factor);
                const data = await (await startFrames(source, f0, f1 - f0)).result;
                out.set(maxPoolFrames(data, bins, factor), (g0 - a) * bins);
            }
        };
        await Promise.all(ports.map(lane));
        return out;
    }

    /** Byte cap for all stores; 0 disables the disk cache. */
    function cacheLimit(msg: any): number {
        const v = msg.cacheMaxBytes;
        return typeof v === 'number' && v >= 0 ? v : TILE_CACHE_DEFAULT_MAX_BYTES;
    }

    /** Stamp the store just opened (if any) and trim the others to the cap. */
    async function afterOpen(key: string | null, maxBytes: number) {
        if (!opfsAvailable()) return;
        try {
            const base = await (await navigator.storage.getDirectory()).getDirectoryHandle(STORE_ROOT, { create: true });
            if (key) await markStoreUsed(await base.getDirectoryHandle(key));
            await pruneTileStores(base, maxBytes, new Set(key ? [key] : []));
        } catch (err) {
            console.warn('[wasm-spectrogram] trimming the tile cache failed', err);
        }
    }

    async function storeDir(key: string, create: boolean) {
        const root = await navigator.storage.getDirectory();
        const base = await root.getDirectoryHandle(STORE_ROOT, { create: true });
        return base.getDirectoryHandle(key, { create });
    }

    async function openHandles(dir: FileSystemDirectoryHandle, first: number, n: number, create: boolean) {
        const handles: FileSystemSyncAccessHandle[] = [];
        for (let k = first; k < n; k++) {
            const fh = await dir.getFileHandle(`L${k}.f16`, { create });
            handles.push(await fh.createSyncAccessHandle());
        }
        return handles;
    }

    async function tryOpenCached(msg: any, version: number): Promise<Store | null> {
        const key: string = msg.key;
        if (!opfsAvailable()) return null;
        try {
            const dir = await storeDir(key, false);
            const meta = JSON.parse(await (await (await dir.getFileHandle('meta.json')).getFile()).text());
            // Without firstLevel: written by an older version, with every level. Built anew, smaller.
            if (meta.version !== version || typeof meta.firstLevel !== 'number') return null;
            const { source } = await openSource(msg.file, msg.params, msg.page);
            try {
                const handles = await openHandles(dir, meta.firstLevel, meta.levels.length, false);
                return { key, meta, bins: meta.bins, firstLevel: meta.firstLevel, handles, source };
            } catch (err) { source.engine.free(); throw err; }
        } catch {
            return null;
        }
    }

    async function open(msg: any, memoryOnly = false) {
        const file: Blob = msg.file;
        const key: string = msg.key;
        const blockFrames: number = msg.blockFrames ?? WASM_PYRAMID_BLOCK_FRAMES;
        const cached = memoryOnly ? null : await tryOpenCached(msg, FORMAT_VERSION);
        if (cached) { store = cached; return { meta: cached.meta, fromCache: true, persistent: true }; }

        const { source, wav } = await openSource(file, msg.params, msg.page);
        const { engine, paramsJson, total } = source;
        // The build reads the file: no detour through the page for the whole recording.
        const fileSource: FrameSource = { ...source, read: (first, n) => readWavSamples(file, wav, first, n) };
        const builder = new WasmPyramidBuilderV2(paramsJson, wav.nSamples);
        const nLevels = builder.nLevels();
        const bins = engine.outBins();
        const sizes = levelSizes(total, bins, nLevels);
        const firstLevel = firstStoredLevel(sizes);

        const persistent = !memoryOnly && opfsAvailable();
        let base: FileSystemDirectoryHandle | null = null;
        let dir: FileSystemDirectoryHandle | null = null;
        let handles: LevelFile[];
        if (persistent) {
            base = await (await navigator.storage.getDirectory()).getDirectoryHandle(STORE_ROOT, { create: true });
            try { await base.removeEntry(key, { recursive: true }); } catch { /* not present */ }
            dir = await base.getDirectoryHandle(key, { create: true });
            handles = await openHandles(dir, firstLevel, nLevels, true);
        } else {
            handles = sizes.slice(firstLevel).map((bytes) => new MemLevelFile(bytes));
        }
        const offsets = new Array(nLevels).fill(0);

        const drain = () => {
            for (let k = 0; k < nLevels; k++) {
                const bytes = builder.takeLevel(k);
                if (bytes.length && k >= firstLevel) offsets[k] += handles[k - firstLevel].write(bytes, { at: offsets[k] });
            }
        };

        try {
            // Bound output buffers to one block per worker; finalize strictly in order.
            const inFlight: Promise<Float32Array>[] = [];
            const maxInFlight = ports.length;
            let nextF0 = 0;
            let done = 0;
            const t0 = performance.now();
            const timing = { read: 0, wait: 0, store: 0 };
            let tm = 0;
            while (done < total) {
                while (nextF0 < total && inFlight.length < maxInFlight) {
                    const n = Math.min(blockFrames, total - nextF0);
                    tm = performance.now();
                    inFlight.push((await startFrames(fileSource, nextF0, n)).result);
                    timing.read += performance.now() - tm;
                    nextF0 += n;
                }
                tm = performance.now();
                const data = await inFlight.shift()!;
                timing.wait += performance.now() - tm;
                if (cancelled) throw new Error('cancelled');
                tm = performance.now();
                builder.pushBlock(data);
                drain();
                timing.store += performance.now() - tm;
                done += data.length / bins;
                ctx.postMessage({ type: 'progress', fraction: done / total, elapsedMs: performance.now() - t0, timing });
            }
            const meta = { ...JSON.parse(builder.finish()), firstLevel };
            drain();
            for (const h of handles) h.flush();

            store = { key, meta, bins, firstLevel, handles, source };
            if (!dir) return { meta, fromCache: false, persistent: false };

            // meta.json last: its presence marks a complete store.
            const mh = await (await dir.getFileHandle('meta.json', { create: true })).createSyncAccessHandle();
            const json = new TextEncoder().encode(JSON.stringify(meta));
            mh.truncate(0);
            mh.write(json, { at: 0 });
            mh.flush();
            mh.close();

            return { meta, fromCache: false, persistent: true };
        } catch (err) {
            for (const h of handles) { try { h.close(); } catch { /* ignore */ } }
            try { await base?.removeEntry(key, { recursive: true }); } catch { /* ignore */ }
            if (store?.source === source) store = null;
            engine.free();
            throw err;
        } finally {
            builder.free();
        }
    }

    /** Whole in-memory signal with the v2 engine, blocks spread over all
     *  compute workers (no pyramid, no cache). */
    async function computeAll(samples: Float32Array, sampleRate: number, params: any) {
        const p = v2ForSampleRate(params, sampleRate);
        const paramsJson = JSON.stringify(p);
        const stft = new WasmStft(paramsJson);
        try {
            const bins = stft.outBins();
            const total = stft.nFrames(samples.length);
            const data = new Float32Array(total * bins);
            const per = wasmComputeBlockFrames(total, ports.length);
            const jobs: Promise<void>[] = [];
            for (let f0 = 0; f0 < total; f0 += per) {
                const n = Math.min(per, total - f0);
                const [lo, hi] = stft.blockFrameRange(f0, n, total);
                const [start, len] = stft.sampleRange(lo, hi - lo);
                const first = Math.max(0, start);
                const slice = samples.slice(first, Math.max(first, Math.min(samples.length, start + len)));
                jobs.push(computeBlock(paramsJson, slice, { first, f0, n, total })
                    .then((d) => data.set(d, f0 * bins)));
            }
            await Promise.all(jobs);
            return { data, nFrames: total, bins, hop: p.hop as number, winLen: p.winLen as number,
                bandFloor: bandFloorSampled(data, bins) };
        } finally {
            stft.free();
        }
    }

    async function readTile(level: number, f0: number, f1: number): Promise<Float32Array> {
        if (!store) throw new Error('no spectrogram open');
        const lm = store.meta.levels[level];
        if (!lm) throw new Error(`no level ${level}`);
        const a = Math.max(0, Math.min(f0, lm.nFrames));
        const b = Math.max(a, Math.min(f1, lm.nFrames));
        if (level < store.firstLevel) return computeTile(store, level, a, b);
        const bytes = new Uint8Array((b - a) * store.bins * 2);
        store.handles[level - store.firstLevel].read(bytes, { at: a * store.bins * 2 });
        return decodeF16(bytes);
    }
}

/** Samples [first, first + n) of channel 0 of a WAV blob, read without the rest of the file. */
async function readWavSamples(file: Blob, wav: WavMeta, first: number, n: number): Promise<Float32Array> {
    const align = wav.channels * wav.bitsPerSample / 8;
    const start = wav.dataOffset + first * align;
    const bytes = new Uint8Array(await file.slice(start, start + n * align).arrayBuffer());
    return wavChannel0(bytes, wav.channels, wav.bitsPerSample, wav.float);
}

/** Fills sample-rate dependent fields of v2 params (band f_max 0 → Nyquist,
 *  PCEN given as per-frame smoothing → time constant). */
function v2ForSampleRate(params: any, sampleRate: number) {
    const p = { ...params, sampleRate };
    if (p.scale?.kind !== 'linear' && !(p.scale.fMax > 0)) p.scale = { ...p.scale, fMax: sampleRate / 2 };
    if (p.pcen && p.pcen.smoothing > 0 && !(p.pcen.timeConstant > 0)) {
        // One-pole smoother with coefficient s has time constant ≈ hop / (sr · s).
        const { smoothing, ...rest } = p.pcen;
        p.pcen = { ...rest, timeConstant: p.hop / (sampleRate * smoothing) };
    }
    return p;
}
