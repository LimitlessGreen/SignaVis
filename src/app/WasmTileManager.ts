// ═══════════════════════════════════════════════════════════════════════
// WasmTileManager.ts — tiled rendering on top of the WASM pyramid
//
// A local preview is computed on demand while WasmSpectrogramService builds
// a max-pooled level pyramid in the background (cached in OPFS). This class
// fetches the frames visible at the current zoom, picking the coarsest
// level that still has ≥ 1 frame per display pixel, and renders them: on the
// GPU straight from the dB values (renderGpu), otherwise colorized on the CPU
// when first drawn (renderToCanvas; CLAHE, PCEN, legacy contrast).
//
//
// Events emitted:
//   'tileready'  — a tile finished loading (or the colour options changed)
// ═══════════════════════════════════════════════════════════════════════

import { floatWavHeader, removePcmWavFile, writePcmWavFile } from '../infrastructure/storage/pcmCache.ts';
import {
    buildOverviewImage,
    buildSpectrogramGrayscale,
    colorizeSpectrogram,
    drawTimeGrid,
    limitBandFloor,
    sampleFrameValues,
} from '../domain/spectrogram.ts';
import type { GpuSpectrogramView } from '../domain/spectrogramGpu.ts';
// Type-only: the service pulls in Vite worker/wasm imports, so it is loaded lazily in create().
import type {
    WasmSpectrogramService,
    StftParamsV2,
    V2Output,
    PyramidMeta,
    PageSamples,
} from '../infrastructure/wasm-dsp/WasmSpectrogramService.ts';
import { isTauriSpectrogramSource } from '../infrastructure/tauri/TauriSpectrogramService.ts';

/** What the tile manager needs from a pyramid backend (WASM workers or Tauri). */
interface PyramidSource {
    tile(level: number, f0: number, f1: number): Promise<Float32Array>;
    dispose(): void;
}
import { CQT_FMIN, CQT_BINS_PER_OCTAVE, WASM_PYRAMID_BLOCK_FRAMES } from '../shared/constants.ts';

const TILE_FRAMES = 1024;          // frames of the chosen level per tile
const TILE_MAX_IN_MEMORY = 48;     // LRU limit across all levels
const TILE_PRELOAD_AHEAD = 1;
// While only the level-0 preview exists, a zoomed-out view would request the
// whole file at full resolution; cap it to the tiles around the view centre.
const PREVIEW_MAX_TILES = 8;

/**
 * Source and destination of a tile spanning [x0, x1) px of the viewport, drawn
 * from a canvas `w` wide. Both edges round to whole pixels the same way for
 * neighbours, so tiles meet without a gap; the source never leaves the tile
 * (drawImage would clip it and shrink the destination). Null if not visible.
 */
export function tileDrawRect(x0: number, x1: number, viewportWidth: number, w: number) {
    const X0 = Math.round(x0), X1 = Math.round(x1);
    const dx = Math.max(0, X0), right = Math.min(viewportWidth, X1);
    if (right <= dx || X1 <= X0) return null;
    const srcX = ((dx - X0) / (X1 - X0)) * w;
    const srcW = ((right - dx) / (X1 - X0)) * w;
    return { srcX, srcW, dx, dw: right - dx };
}


/** Limit the combined size of the pyramid workers' in-flight output blocks. */
export function pyramidWorkerCount(p: StftParamsV2, hardwareConcurrency: number): number {
    const bins = p.scale.kind === 'linear' ? Math.floor(p.nFft / 2) + 1 : p.scale.bands;
    const bytesPerBlock = WASM_PYRAMID_BLOCK_FRAMES * bins * Float32Array.BYTES_PER_ELEMENT;
    const memoryLimit = Math.max(1, Math.floor((32 * 1024 * 1024) / bytesPerBlock));
    return Math.max(1, Math.min(7, (hardwareConcurrency || 4) - 2, memoryLimit));
}

export interface TileColorOptions {
    colorScheme: string;
    maxFreq: number;
    floor01: number;
    ceil01: number;
    /** v2 dB window (see DB_CONTRAST); when set, floor01/ceil01 are ignored. */
    floorDb?: number;
    rangeDb?: number;
    noiseReduction: boolean;
    clahe: boolean;
    scale: string;
    colourScale: string;
}

interface Tile {
    key: string;
    level: number;
    idx: number;
    state: 'computing' | 'ready' | 'error';
    data: Float32Array | null;
    nFrames: number;
    canvas: HTMLCanvasElement | null;
    lastUsed: number;
}

/**
 * v2 engine params (centred frames) from the DSP options built by
 * SpectrogramController.generate(). Colour scale 'linear' → magnitude output,
 * 'phase' → phase, dB scales → dBFS / PCEN. Null for unsupported settings.
 * 'cqt' maps to v2 log bands whose centres equal buildCQTFrequencies(), so the
 * existing axis stays exact.
 */
export function wasmV2ParamsFromDspOptions(o: Record<string, any>): StftParamsV2 | null {
    if (o.scale !== 'mel' && o.scale !== 'linear' && o.scale !== 'cqt') return null;
    const cs = o.colourScale || 'dbSquared';
    const output: V2Output | null = cs === 'linear' ? 'magnitude' : cs === 'phase' ? 'phase'
        : cs === 'dbSquared' || cs === 'db' ? 'db' : null;
    if (!output) return null;
    const winLen = o.windowSize || 0;
    const nFft = Math.max(o.fftSize || 0, winLen);
    if (!winLen || !o.hopSize) return null;
    const fn = o.windowFunction || 'hann';
    const window = fn === 'kaiser' ? { kind: 'kaiser' as const, beta: 6 }
        : ['hann', 'hamming', 'blackman', 'blackmanHarris'].includes(fn) ? { kind: fn } : null;
    if (!window) return null;
    // Reassignment has no phase output.
    const reassign = !!o.reassigned && output !== 'phase';
    return {
        winLen, hop: o.hopSize, nFft,
        window: window as StftParamsV2['window'],
        // fMax 0 → Nyquist (resolved in the worker).
        scale: o.scale === 'linear' ? { kind: 'linear' }
            : o.scale === 'cqt' ? logBandsForCqtAxis(o.nMels)
            : { kind: 'mel', bands: o.nMels, fMin: 0, fMax: 0 },
        // PCEN only for dB output; reassignment wins when both are set.
        pcen: o.usePcen && !reassign && output === 'db'
            ? { gain: o.pcenGain, bias: o.pcenBias, power: 1 / (o.pcenRoot || 2), eps: 1e-6, timeConstant: o.pcenTimeConstant }
            : null,
        reassign,
        output,
    };
}

/** v2 log edges are geometric over bands + 1 steps with centres at edges[1..=bands];
 *  shifting f_min one step down puts centre k at CQT_FMIN · 2^(k / CQT_BINS_PER_OCTAVE). */
function logBandsForCqtAxis(bands: number): StftParamsV2['scale'] {
    const step = Math.pow(2, 1 / CQT_BINS_PER_OCTAVE);
    const fMin = CQT_FMIN / step;
    return { kind: 'log', bands, fMin, fMax: fMin * Math.pow(step, bands + 1) };
}

/**
 * Centre frequency (Hz) of each v2 output row, low → high. Same formulas as
 * aw_dsp::v2 `StftParams::bin_frequencies` (checked against WASM in tests), so the
 * axis can be built without a worker round trip. fMax 0 → Nyquist, as in the worker.
 */
export function v2BinFrequencies(p: StftParamsV2, sampleRate: number): Float64Array {
    const s = p.scale;
    if (s.kind === 'linear') {
        const n = (p.nFft >> 1) + 1;
        return Float64Array.from({ length: n }, (_, k) => k * sampleRate / p.nFft);
    }
    const fMax = s.fMax > 0 ? s.fMax : sampleRate / 2;
    const [fwd, inv] = s.kind === 'mel'
        ? [(hz: number) => 2595 * Math.log10(1 + hz / 700), (m: number) => 700 * (Math.pow(10, m / 2595) - 1)]
        : [Math.log, Math.exp];
    const a = fwd(s.fMin), b = fwd(fMax);
    // Edges at i / (bands + 1), i = 0 … bands + 1; centres are edges 1 … bands.
    return Float64Array.from({ length: s.bands }, (_, i) => inv(a + (b - a) * (i + 1) / (s.bands + 1)));
}

/** Any source qualifies: WAV files are read directly, everything else via pcmWavSource(). */
export function isWasmTileSource(file: File | null): file is File {
    return !!file && typeof WebAssembly !== 'undefined' && typeof Worker !== 'undefined';
}

/** True for a real WAV file whose bytes can be read directly (not a URL placeholder). */
export function isWavFile(file: File): boolean {
    return file.size > 0 && (/\.wav$/i.test(file.name) || /wav/i.test(file.type));
}

/**
 * Wraps already-decoded PCM (e.g. from an MP3) as a mono 32-bit float WAV so
 * the WASM pipeline can slice it like a WAV file. Limited to < 4 GiB of data
 * (~6 h at 48 kHz).
 */
export function pcmWavBlob(channelData: Float32Array, sampleRate: number): Blob {
    return new Blob([floatWavHeader(channelData.length, sampleRate), channelData as Float32Array<ArrayBuffer>]);
}

/**
 * Decoded PCM as a sliceable float WAV: a disk-backed OPFS file when possible (no second copy
 * of the audio in memory), else pcmWavBlob().
 */
export async function pcmWavSource(
    channelData: Float32Array,
    sampleRate: number,
    write: typeof writePcmWavFile = writePcmWavFile,
    maxMemoryBytes = PCM_MEMORY_SOURCE_MAX_BYTES,
    /** Whose cache file this is (one per player): replaces only that owner's earlier file. */
    owner?: object,
    /** Increasing per owner; see writePcmWavFile. */
    generation?: number,
): Promise<Blob> {
    try {
        return await write(channelData, sampleRate, undefined, undefined, owner, generation);
    } catch (err) {
        // A second in-memory copy of hours of audio costs GBs and, where OPFS is full
        // (private windows), Chromium cannot read such a Blob back either.
        if (channelData.byteLength > maxMemoryBytes) throw err;
        console.warn('[WasmTileManager] OPFS PCM cache unavailable, keeping the samples in memory', err);
        return pcmWavBlob(channelData, sampleRate);
    }
}

/** Largest decoded audio copied into an in-memory Blob when the OPFS cache fails (~90 min at 48 kHz). */
export const PCM_MEMORY_SOURCE_MAX_BYTES = 1 << 30;

export class WasmTileManager extends EventTarget {
    readonly nMels: number;
    meta: PyramidMeta;
    fromCache: boolean;
    private svc: PyramidSource;
    private buildFull: (() => Promise<{ svc: PyramidSource; meta: PyramidMeta; fromCache: boolean }>) | null = null;
    private buildingService: PyramidSource | null = null;
    private previewMode = false;
    /** The decoded PCM the pyramid is built from; not needed once it is complete. */
    private pcmSource: Blob | undefined;
    private readonly duration: number;
    private readonly frameSec: number;       // seconds per level-0 frame
    private colorOptions: TileColorOptions;

    private tiles = new Map<string, Tile>();
    private queue: Tile[] = [];
    private isComputing = false;
    private disposed = false;
    private tilesComputed = 0;

    globalMin: number;
    globalMax: number;

    /**
     * Opens a cached pyramid or prepares an on-demand preview. The complete
     * pyramid is started by queueAllTiles() after the preview is ready.
     */
    static async create(params: {
        file: File;
        /** Data actually read by the workers; defaults to `file` (cache key stays `file`). */
        source?: Blob;
        /** Distinguishes PCM renderings of the same file in the cache key (channel selection). */
        sourceTag?: string;
        /** The decoded samples shown; the finest levels are computed from them. */
        page?: PageSamples;
        /** Byte cap for the OPFS pyramid cache of all recordings; 0 = no disk cache. Default 1 GiB. */
        cacheMaxBytes?: number;
        /** Local file path (desktop app). */
        nativePath?: string | null;
        wasmParams: StftParamsV2;
        duration: number;
        colorOptions: TileColorOptions;
        onProgress?: (fraction: number) => void;
    }): Promise<WasmTileManager> {
        let preview: WasmSpectrogramService | null = null;
        try {
            const { WasmSpectrogramService } = await import('../infrastructure/wasm-dsp/WasmSpectrogramService.ts');
            preview = await WasmSpectrogramService.create(1);
            const initial = await preview.openPreview(params.file, params.wasmParams, params.source, params.sourceTag, params.cacheMaxBytes, params.page);
            const manager = new WasmTileManager(preview, initial.meta, initial.fromCache, params.duration, params.colorOptions);
            manager.pcmSource = params.source;
            if (initial.fromCache) {
                manager.releasePcmSource();
            } else {
                manager.previewMode = true;
                manager.buildFull = () => manager.openFull(params, WasmSpectrogramService);
            }
            return manager;
        } catch (err) {
            preview?.dispose();
            void removePcmWavFile(params.source);
            throw err;
        }
    }

    private async openFull(params: {
        file: File; source?: Blob; sourceTag?: string; page?: PageSamples; cacheMaxBytes?: number; nativePath?: string | null; wasmParams: StftParamsV2;
        onProgress?: (fraction: number) => void;
    }, WasmService: typeof import('../infrastructure/wasm-dsp/WasmSpectrogramService.ts').WasmSpectrogramService):
        Promise<{ svc: PyramidSource; meta: PyramidMeta; fromCache: boolean }> {
        if (isTauriSpectrogramSource(params.nativePath)) {
            const { TauriSpectrogramService } = await import('../infrastructure/tauri/TauriSpectrogramService.ts');
            const native = await TauriSpectrogramService.create();
            if (this.disposed) { native.dispose(); throw new Error('disposed'); }
            this.buildingService = native;
            try {
                const { meta, fromCache } = await native.open(params.nativePath, params.wasmParams, params.onProgress);
                return { svc: native, meta, fromCache };
            } catch (err) {
                native.dispose();
                this.buildingService = null;
                if (this.disposed) throw err;
                console.warn('Native spectrogram failed, using WASM:', err);
            }
        }
        const svc = await WasmService.create(pyramidWorkerCount(params.wasmParams, navigator.hardwareConcurrency));
        if (this.disposed) { svc.dispose(); throw new Error('disposed'); }
        this.buildingService = svc;
        try {
            const { meta, fromCache } = await svc.open(params.file, params.wasmParams,
                (f) => params.onProgress?.(f), params.source, params.sourceTag, params.cacheMaxBytes, params.page);
            return { svc, meta, fromCache };
        } catch (err) {
            svc.dispose();
            this.buildingService = null;
            throw err;
        }
    }

    private constructor(svc: PyramidSource, meta: PyramidMeta, fromCache: boolean,
                        duration: number, colorOptions: TileColorOptions) {
        super();
        this.svc = svc;
        this.meta = meta;
        this.fromCache = fromCache;
        this.nMels = meta.bins;
        this.duration = duration;
        this.frameSec = this.hopSize / meta.params.sampleRate;
        this.colorOptions = colorOptions;
        // Level-0 range of the whole file: stable, so tiles never need re-colorizing.
        // Black point at the median — the noise floor of sparse recordings
        // such as bird song — instead of the minimum, which leaves the
        // background mid-grey.
        [this.globalMin, this.globalMax] = this.contrastRange(0);
    }

    /** Black/white points come from the noise floor (median) and p99.9. */
    get noiseFloorContrast(): boolean { return true; }

    /** v2 values are dBFS (PCEN, magnitude and phase are not), so the dB contrast window applies. */
    get dbValues(): boolean {
        const p = this.meta.params;
        return !p.pcen && (p.output ?? 'db') === 'db';
    }

    /** Black/white point for tiles of `level` (max-pooled levels are brighter). */
    private contrastRange(level: number): [number, number] {
        const st = this.meta.levels[level]?.stats ?? this.meta.stats;
        if (st.p999 > st.median) {
            return [st.median, st.p999];
        }
        return [this.meta.stats.min, this.meta.stats.max];
    }

    get hasTiles(): boolean { return this.tilesComputed > 0; }
    /** Row centre frequencies, low → high. */
    get binFreqs(): Float64Array {
        const p = this.meta.params;
        return this._binFreqs ??= v2BinFrequencies(p, p.sampleRate);
    }
    private _binFreqs: Float64Array | undefined;
    get hopSize(): number { return this.meta.params.hop; }
    get winLength(): number { return this.meta.params.winLen; }

    firstReadyTileData(): Float32Array | null {
        for (const tile of this.tiles.values()) {
            if (tile.level === 0 && tile.state === 'ready' && tile.data) return tile.data;
        }
        return null;
    }

    /**
     * Values drawn in [t0, t1] below maxFreq at the level for `pps` (band floor
     * subtracted with noise reduction), plus that level's contrast range, for
     * auto contrast. Falls back to any loaded level; null when nothing is ready.
     */
    visibleValues(t0: number, t1: number, pps: number): { values: Float32Array; range: [number, number]; noise: number } | null {
        const target = this.levelFor(pps);
        const levels = [...new Set([...this.tiles.values()].map(t => t.level))]
            .sort((a, b) => Math.abs(a - target) - Math.abs(b - target));
        const freqs = this.binFreqs;
        let bins = 0;
        while (bins < freqs.length && freqs[bins] <= this.colorOptions.maxFreq) bins++;
        if (bins === 0) bins = this.nMels;
        // The dB window is relative to the band floor with noise reduction (see dbWindow).
        const nr = !!this.colorOptions.noiseReduction && this.dbValues;
        for (const level of levels) {
            const frameSec = this.meta.levels[level].factor * this.frameSec;
            const floor = nr ? (this.meta.levels[level]?.stats.bandFloor ?? null) : null;
            const parts: Float32Array[] = [];
            for (const tile of this.tiles.values()) {
                if (tile.level !== level || tile.state !== 'ready' || !tile.data) continue;
                const start = tile.idx * TILE_FRAMES * frameSec;
                const f0 = Math.max(0, Math.ceil((t0 - start) / frameSec));
                const f1 = Math.min(tile.nFrames, Math.floor((t1 - start) / frameSec) + 1);
                if (f1 <= f0) continue;
                parts.push(sampleFrameValues(tile.data, this.nMels, f0, f1, bins, floor, 50000));
            }
            const total = parts.reduce((n, p) => n + p.length, 0);
            if (total === 0) continue;
            const values = new Float32Array(total);
            let o = 0;
            for (const p of parts) { values.set(p, o); o += p.length; }
            const range = this.contrastRange(level);
            return { values, range, noise: nr ? 0 : range[0] };
        }
        return null;
    }

    // ── Level / tile geometry ───────────────────────────────────────

    /** Coarsest level with at least one frame per display pixel. */
    levelFor(pixelsPerSecond: number): number {
        const framesPerPx = 1 / (this.frameSec * pixelsPerSecond);
        let best = 0;
        this.meta.levels.forEach((l, i) => { if (l.factor <= framesPerPx) best = i; });
        return best;
    }

    private tileSeconds(level: number): number {
        return TILE_FRAMES * this.meta.levels[level].factor * this.frameSec;
    }

    private tileCount(level: number): number {
        return Math.ceil(this.meta.levels[level].nFrames / TILE_FRAMES);
    }

    private ensureTile(level: number, idx: number): Tile {
        const key = `${level}:${idx}`;
        let tile = this.tiles.get(key);
        if (!tile) {
            tile = { key, level, idx, state: 'computing', data: null, nFrames: 0, canvas: null, lastUsed: Date.now() };
            this.tiles.set(key, tile);
            this.queue.push(tile);
        }
        return tile;
    }

    // ── Viewport scheduling ─────────────────────────────────────────

    requestViewport(startTime: number, endTime: number, pixelsPerSecond: number): void {
        if (this.disposed) return;
        const level = this.levelFor(pixelsPerSecond);
        const ts = this.tileSeconds(level);
        const n = this.tileCount(level);
        let first = Math.max(0, Math.floor(startTime / ts) - TILE_PRELOAD_AHEAD);
        let last = Math.min(n - 1, Math.floor(endTime / ts) + TILE_PRELOAD_AHEAD);
        if (this.previewMode && last - first + 1 > PREVIEW_MAX_TILES) {
            const centre = Math.floor((startTime + endTime) / 2 / ts);
            first = Math.max(0, Math.min(centre - PREVIEW_MAX_TILES / 2, n - PREVIEW_MAX_TILES));
            last = Math.min(n - 1, first + PREVIEW_MAX_TILES - 1);
        }

        // Only what is wanted now stays queued; stale requests from old zoom levels are dropped.
        const wanted = new Set<string>();
        const pending: Tile[] = [];
        for (let i = first; i <= last; i++) {
            const tile = this.ensureTile(level, i);
            wanted.add(tile.key);
            if (tile.state === 'error') { tile.state = 'computing'; pending.push(tile); }
        }
        // Finer levels are computed, which takes a moment: the finest stored one is read at once
        // and shows underneath until then.
        const stored = this.previewMode ? 0 : this.meta.firstLevel ?? 0;
        if (level < stored) {
            const s = this.tileSeconds(stored);
            const end = Math.min(this.tileCount(stored) - 1, Math.floor(endTime / s));
            for (let i = Math.max(0, Math.floor(startTime / s)); i <= end; i++) wanted.add(this.ensureTile(stored, i).key);
        }
        for (const tile of this.queue) {
            if (!wanted.has(tile.key)) this.tiles.delete(tile.key);
        }
        this.queue = this.queue.filter(t => wanted.has(t.key)).concat(pending);
        const visibleFirst = Math.floor(startTime / ts);
        const visibleLast = Math.floor(endTime / ts);
        const distance = (t: Tile) => t.level !== level ? -1 : t.idx < visibleFirst ? visibleFirst - t.idx
            : t.idx > visibleLast ? t.idx - visibleLast : 0;
        this.queue.sort((a, b) => distance(a) - distance(b));

        this._evict(wanted);
        if (!this.isComputing) this._computeNext();
    }

    // ── Color options ───────────────────────────────────────────────

    updateColorOptions(opts: TileColorOptions): void {
        this.colorOptions = opts;
        // Re-colorized lazily by renderToCanvas; the GPU path needs no canvases.
        for (const tile of this.tiles.values()) tile.canvas = null;
        this.dispatchEvent(new CustomEvent('tileready'));
    }

    /** dB window [lo, hi] for tiles of `level`; null when the values are not dB or the sliders are %. */
    private dbWindow(level: number): [number, number] | null {
        const opts = this.colorOptions;
        if (!this.dbValues || opts.floorDb === undefined || opts.rangeDb === undefined) return null;
        // Each level uses its own noise floor (max pooling raises it).
        const lo = (opts.noiseReduction ? 0 : this.contrastRange(level)[0]) + opts.floorDb;
        return [lo, lo + opts.rangeDb];
    }

    /** Phase values (radians): fixed range, no noise floor, no pooling. */
    private get phase(): boolean {
        return this.meta.params.output === 'phase' || this.colorOptions.colourScale === 'phase';
    }

    /**
     * Value window [black, white] for tiles of `level`, as the CPU path maps
     * them: the dB window, or the % sliders over the contrast range
     * (noise floor … p99.9) or over [−π, π] for phase.
     */
    private valueWindow(level: number): [number, number] {
        const db = this.dbWindow(level);
        if (db) return db;
        const [a, b] = this.phase ? [-Math.PI, Math.PI] : this.contrastRange(level);
        const { floor01, ceil01 } = this.colorOptions;
        return [a + floor01 * (b - a), a + ceil01 * (b - a)];
    }

    /** True when renderGpu can draw the tiles (CLAHE needs the CPU image). */
    get gpuEligible(): boolean {
        return !this.colorOptions.clahe;
    }

    /** Level-0 frame centres are at i · hop; a tile's first frame centre is its start time. */
    private tileGeometry(tile: Tile, pps: number, scrollLeft: number) {
        const frameSec = this.meta.levels[tile.level].factor * this.frameSec;
        const t0 = tile.idx * TILE_FRAMES * frameSec;
        return {
            frameSec, t0,
            x0: (t0 - frameSec / 2) * pps - scrollLeft,
            x1: (t0 + (tile.nFrames - 0.5) * frameSec) * pps - scrollLeft,
        };
    }

    /** Ready tiles of all loaded levels, the target level last so it is drawn on top. */
    private drawOrder(pps: number): Tile[] {
        const target = this.levelFor(pps);
        return [...this.tiles.values()]
            .filter(t => t.state === 'ready' && t.data)
            .sort((a, b) => Math.abs(b.level - target) - Math.abs(a.level - target));
    }

    /**
     * Renders the visible tiles into `view` (sized width × height) straight from
     * their values. LUT is set by the caller. Null → use renderToCanvas.
     */
    renderGpu(view: GpuSpectrogramView, params: {
        width: number;
        height: number;
        pixelsPerSecond: number;
        scrollLeft: number;
        /** Fractional bin at the top edge, and bins per pixel downwards. */
        binTop: number;
        binsPerPx: number;
    }): HTMLCanvasElement | null {
        if (!this.gpuEligible || !view.ok) return null;
        const { width, height, pixelsPerSecond: pps, scrollLeft } = params;
        const phase = this.phase;
        const useFloor = !!this.colorOptions.noiseReduction && !phase;
        view.clear(width, height);
        let floorLevel = -1;
        for (const tile of this.drawOrder(pps)) {
            const g = this.tileGeometry(tile, pps, scrollLeft);
            const x0 = Math.floor(Math.max(0, g.x0));
            const x1 = Math.ceil(Math.min(width, g.x1));
            if (x1 <= x0) continue;
            tile.lastUsed = Date.now();
            if (!view.setData(tile.data!, tile.nFrames, this.nMels)) return null;
            if (useFloor && floorLevel !== tile.level) {
                const floor = this.meta.levels[tile.level]?.stats.bandFloor;
                view.setBandFloor(floor ? limitBandFloor(floor) : null);
                floorLevel = tile.level;
            }
            const [lo, hi] = this.valueWindow(tile.level);
            const framesPerPx = 1 / (g.frameSec * pps);
            view.render({
                width, height, x0, x1,
                frame0: (scrollLeft / pps - g.t0) / g.frameSec,
                framesPerPx,
                binTop: params.binTop, binsPerPx: params.binsPerPx,
                lo, hi, useFloor: useFloor && floorLevel === tile.level,
                pool: phase ? 'nearest' : 'max',
            });
        }
        return view.canvas;
    }

    // ── Rendering ───────────────────────────────────────────────────

    renderToCanvas(
        ctx: CanvasRenderingContext2D,
        params: {
            duration: number;
            totalDisplayWidth: number;
            canvasHeight: number;
            scrollLeft: number;
            viewportWidth: number;
            freqViewSrcCrop: { srcY: number; srcH: number } | null;
        },
    ): void {
        const { duration, totalDisplayWidth, canvasHeight, scrollLeft, viewportWidth, freqViewSrcCrop } = params;
        const pps = totalDisplayWidth / duration;
        const target = this.levelFor(pps);

        // Coarser/finer levels first as placeholders, the target level on top.
        const levels = [...new Set([...this.tiles.values()].map(t => t.level))]
            .sort((a, b) => Math.abs(b - target) - Math.abs(a - target));

        for (const level of levels) {
            const frameSec = this.meta.levels[level].factor * this.frameSec;
            for (const tile of this.tiles.values()) {
                if (tile.level !== level || tile.state !== 'ready') continue;
                // Centred frames: level-0 frame i covers [(i − ½)·hop, (i + ½)·hop).
                const t0 = tile.idx * TILE_FRAMES * frameSec - this.frameSec / 2;
                const x0 = t0 * pps - scrollLeft;
                const x1 = (t0 + tile.nFrames * frameSec) * pps - scrollLeft;
                if (x1 <= 0 || x0 >= viewportWidth) continue;
                tile.lastUsed = Date.now();

                if (Math.round(Math.min(viewportWidth, x1)) <= Math.round(Math.max(0, x0))) continue;
                if (!tile.canvas) this._colorize(tile);
                if (!tile.canvas) continue;
                const r = tileDrawRect(x0, x1, viewportWidth, tile.canvas.width);
                if (!r) continue;
                const srcY = freqViewSrcCrop?.srcY ?? 0;
                const srcH = freqViewSrcCrop?.srcH ?? tile.canvas.height;

                ctx.imageSmoothingEnabled = x1 - x0 < tile.canvas.width; // smooth only when shrinking
                ctx.drawImage(tile.canvas, r.srcX, srcY, r.srcW, srcH, r.dx, 0, r.dw, canvasHeight);
            }
        }

        drawTimeGrid({ ctx, width: viewportWidth, height: canvasHeight, duration, pixelsPerSecond: pps, scrollLeft });
    }

    async computeFirstTile(): Promise<void> {
        if (this.tilesComputed > 0 || this.disposed) return;
        const tile = this.ensureTile(0, 0);
        this.queue = this.queue.filter(t => t !== tile);
        await this._computeTile(tile);
    }

    /** Build the complete cached pyramid after the initial preview is available. */
    queueAllTiles(): void {
        const build = this.buildFull;
        this.buildFull = null;
        if (!build || this.disposed) return;
        void build().then(({ svc, meta, fromCache }) => {
            this.buildingService = null;
            if (this.disposed) { svc.dispose(); return; }
            const old = this.svc;
            this.svc = svc;
            this.meta = meta;
            this.fromCache = fromCache;
            this.previewMode = false;
            [this.globalMin, this.globalMax] = this.contrastRange(0);
            // Keep ready level-0 tiles visible until the new viewport loads.
            // Drop in-flight preview requests; their service is about to close.
            this.queue = [];
            for (const [key, tile] of this.tiles) {
                if (tile.state !== 'ready') this.tiles.delete(key);
                else tile.canvas = null;
            }
            old.dispose();
            this.releasePcmSource();
            this.dispatchEvent(new CustomEvent('tileready'));
        }).catch(err => {
            if (!this.disposed) console.warn('Background spectrogram build failed:', err);
        });
    }

    private overviewLevel: { level: number; meta: PyramidMeta; data: Promise<Float32Array> } | null = null;
    private overviewCache: { key: string; data: Float32Array; image: HTMLCanvasElement | OffscreenCanvas | null } | null = null;

    /**
     * Whole-file image for the overview strip: the coarsest pyramid level with
     * at least `cols` frames, max-pooled to `cols` columns and colored with the
     * current options. Null while only the preview exists (no pyramid yet).
     */
    async overviewImage(cols: number): Promise<HTMLCanvasElement | OffscreenCanvas | null> {
        if (this.disposed || this.previewMode || cols <= 0) return null;
        const levels = this.meta.levels;
        let level = 0;
        levels.forEach((l, i) => { if (l.nFrames >= cols) level = i; });
        if (!this.overviewLevel || this.overviewLevel.meta !== this.meta || this.overviewLevel.level !== level) {
            this.overviewLevel = { level, meta: this.meta, data: this.svc.tile(level, 0, levels[level].nFrames) };
        }
        const entry = this.overviewLevel;
        let data: Float32Array;
        try { data = await entry.data; } catch (err) {
            if (this.overviewLevel === entry) this.overviewLevel = null;
            throw err;
        }
        if (this.disposed) return null;
        const opts = this.colorOptions;
        const key = `${cols}|${level}|${JSON.stringify(opts)}`;
        if (this.overviewCache && this.overviewCache.data === data && this.overviewCache.key === key) return this.overviewCache.image;
        const [lo, hi] = this.valueWindow(level);
        const image = buildOverviewImage({
            data, nFrames: levels[level].nFrames, bins: this.nMels, cols,
            sampleRateHz: this.meta.params.sampleRate,
            maxFreq: opts.maxFreq, lo, hi,
            scale: opts.scale, binFreqs: this.binFreqs, colourScale: this.phase ? 'phase' : opts.colourScale,
            noiseReduction: opts.noiseReduction,
            bandFloor: levels[level]?.stats.bandFloor ?? null,
            colorScheme: opts.colorScheme,
            floor01: opts.floor01, ceil01: opts.ceil01,
        });
        this.overviewCache = { key, data, image };
        return image;
    }

    invalidate(): void {
        this.tiles.clear();
        this.queue = [];
        this.tilesComputed = 0;
    }

    dispose(): void {
        this.disposed = true;
        this.buildingService?.dispose();
        this.svc.dispose();
        this.releasePcmSource();
        this.tiles.clear();
        this.queue = [];
    }

    /** Its OPFS file is as large as the decoded audio and not part of the cache cap. */
    private releasePcmSource(): void {
        const source = this.pcmSource;
        this.pcmSource = undefined;
        if (source) void removePcmWavFile(source);
    }

    // ── Private ─────────────────────────────────────────────────────

    private async _computeNext(): Promise<void> {
        const tile = this.queue.shift();
        if (this.disposed || !tile) {
            this.isComputing = false;
            return;
        }
        this.isComputing = true;
        await this._computeTile(tile);
        this._computeNext();
    }

    private async _computeTile(tile: Tile): Promise<void> {
        try {
            const nTotal = this.meta.levels[tile.level].nFrames;
            const f0 = tile.idx * TILE_FRAMES;
            const f1 = Math.min(nTotal, f0 + TILE_FRAMES);
            const data = await this.svc.tile(tile.level, f0, f1);
            if (this.disposed || this.tiles.get(tile.key) !== tile) return;
            tile.data = data;
            tile.nFrames = f1 - f0;
            tile.state = 'ready';
            this.tilesComputed++;
            this.dispatchEvent(new CustomEvent('tileready', { detail: { key: tile.key } }));
        } catch (err) {
            if (!this.disposed && this.tiles.get(tile.key) === tile) {
                tile.state = 'error';
                console.warn(`WasmTileManager: tile ${tile.key} failed:`, err);
            }
        }
    }

    private _colorize(tile: Tile): void {
        if (!tile.data || tile.nFrames <= 0) return;
        const opts = this.colorOptions;
        // dB sliders: one window [noise + floor, noise + floor + range] in dB.
        const dbWindow = this.dbWindow(tile.level);
        const [lo, hi] = dbWindow
            ?? this.contrastRange(tile.level);
        const grayInfo = buildSpectrogramGrayscale({
            spectrogramData:      tile.data,
            spectrogramFrames:    tile.nFrames,
            spectrogramMels:      this.nMels,
            sampleRateHz:         this.meta.params.sampleRate,
            maxFreq:              opts.maxFreq,
            spectrogramAbsLogMin: lo,
            spectrogramAbsLogMax: hi,
            scale:                opts.scale,
            binFreqs:             this.binFreqs,
            colourScale:          opts.colourScale,
            noiseReduction:       opts.noiseReduction,
            bandFloor:            this.meta.levels[tile.level]?.stats.bandFloor ?? null,
            clahe:                opts.clahe,
        });
        if (!grayInfo) return;
        const canvas = dbWindow
            ? colorizeSpectrogram(grayInfo, 0, 1, opts.colorScheme)
            : colorizeSpectrogram(grayInfo, opts.floor01, opts.ceil01, opts.colorScheme);
        if (canvas) tile.canvas = canvas as HTMLCanvasElement;
    }

    private _evict(keep: Set<string>): void {
        if (this.tiles.size <= TILE_MAX_IN_MEMORY) return;
        const candidates = [...this.tiles.values()]
            .filter(t => t.state === 'ready' && !keep.has(t.key))
            .sort((a, b) => b.lastUsed - a.lastUsed);
        while (this.tiles.size > TILE_MAX_IN_MEMORY && candidates.length > 0) {
            this.tiles.delete(candidates.pop()!.key);
        }
    }
}
