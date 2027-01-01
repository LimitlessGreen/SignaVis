// ═══════════════════════════════════════════════════════════════════════
// domain/detector/callDetector.ts — SignaVis' own call-box detector
//
// Ports of the training code (call-detector repo; keep in sync), checked in
// tests/call-detector.test.ts against its output:
//   logFloor, FLOOR    ← data/render.py log_floor + configs/spectrogram_v1_logfloor.json
//   tileCount/tileStart ← CallDataset validation tiles (1000 frames, overlap 0.75)
//   decodeTile         ← export/onnx.py decode_np
//   fuseTiles          ← train/module.py _wbf
//
// Pipeline: mono 32 kHz → aw-dsp STFT, 128 mel bands, dB, 100 fps → dB above the
// band's noise floor (20th percentile of 60 s segments) → 0…1 → 10 s tiles every
// 2.5 s through the network → boxes of all tiles averaged. Rows have the columns of
// the BirdBox rows (fusion.ts RAW_COLS), so panel, pacer and Snap treat both alike.
// ═══════════════════════════════════════════════════════════════════════

import { RAW_COLS, type FusedBox } from './fusion.ts';
import type { SampleSource } from './birdboxStream.ts';

/** aw-dsp parameters the model was trained with. */
export const CALL_SPEC_PARAMS = {
    sampleRate: 32000, winLen: 1024, hop: 320, nFft: 1024,
    window: { kind: 'hann' },
    scale: { kind: 'mel', bands: 128, fMin: 50, fMax: 16000 },
    pcen: null, reassign: false, output: 'db',
} as const;
/** Noise floor and mapping to the model input: loDb … hiDb above the floor → 0 … 1. */
export const FLOOR = { fraction: 0.2, segmentFrames: 6000, loDb: -3, hiDb: 45 } as const;
/** aw-dsp gives -200 dB for digital silence; such frames do not count for the floor. */
const SILENCE_DB = -150;

export const FPS = 100;
export const TILE_FRAMES = 1000;
/** Width of the network input: the tile, padded with zeros. */
export const TILE_PAD = 1024;
export const TILE_STEP = 250;
const STRIDE = 4;
const TOP_K = 100;
const FUSE_IOU = 0.5;

// ── Noise floor ───────────────────────────────────────────────────────

/** Segment starts of a recording; a rest under half a segment belongs to the segment before it. */
export function floorSegments(frames: number, seg: number = FLOOR.segmentFrames): number[] {
    const starts = [0];
    for (let s = seg; s < frames; s += seg) starts.push(s);
    if (starts.length > 1 && frames - starts[starts.length - 1] < Math.floor(seg / 2)) starts.pop();
    return starts;
}

/** One segment of dB values [frames × bands] in place: minus the band's noise floor. */
export function subtractFloor(db: Float32Array, bands: number): Float32Array {
    const frames = db.length / bands;
    const sound: number[] = [];
    for (let f = 0; f < frames; f++) {
        for (let b = 0; b < bands; b++) if (db[f * bands + b] > SILENCE_DB) { sound.push(f); break; }
    }
    const n = sound.length || frames, col = new Float32Array(n);
    const pos = (n - 1) * FLOOR.fraction, i = Math.floor(pos), frac = pos - i;
    for (let b = 0; b < bands; b++) {
        for (let k = 0; k < n; k++) col[k] = db[(sound.length ? sound[k] : k) * bands + b];
        col.sort();
        const floor = col[i] + (col[Math.min(i + 1, n - 1)] - col[i]) * frac;
        for (let f = 0; f < frames; f++) db[f * bands + b] -= floor;
    }
    return db;
}

/** dB above the floor → model input 0 … 1, in place. */
export function toInput(db: Float32Array): Float32Array {
    const { loDb, hiDb } = FLOOR;
    for (let i = 0; i < db.length; i++) db[i] = Math.min(1, Math.max(0, (db[i] - loDb) / (hiDb - loDb)));
    return db;
}

// ── Tiles ─────────────────────────────────────────────────────────────

export const tileStart = (k: number): number => k * TILE_STEP;
/** Tiles of a recording: none starts in its last 2.5 s (unless it is the first). */
export const tileCount = (frames: number): number => Math.ceil(Math.max(1, frames - TILE_FRAMES / 4) / TILE_STEP);

/** Seconds after which no further tile changes a box: the next tile's start. */
export const tilesFinalTo = (next: number): number => tileStart(next) / FPS;

/** Seconds around a snap click that must be fused as in a whole run (nearby.ts). */
const NEAR_SECONDS = 6;
/** Every tile that sees `time` ± 6 s. A phrase box (gap > 0) reaching further ends there, as with BirdBox. */
export const nearTiles = (time: number): { from: number; to: number } => ({
    from: Math.max(0, Math.floor(((time - NEAR_SECONDS) * FPS - TILE_FRAMES) / TILE_STEP) + 1),
    to: Math.max(1, Math.floor(((time + NEAR_SECONDS) * FPS) / TILE_STEP) + 1),
});

// ── Decoding ──────────────────────────────────────────────────────────

export interface TileOutput {
    peaks: Float32Array;   // [H × W]
    size: Float32Array;    // [2 × H × W], log size in frames, mel rows
    offset: Float32Array;  // [2 × H × W]
    H: number;
    W: number;
}

/** Peaks → [t0, r0, t1, r1, score] in frames and mel rows; columns past the recording's end are ignored. */
export function decodeTile(o: TileOutput, validFrames: number, thr: number): number[][] {
    const { peaks, size, offset, H, W } = o, plane = H * W;
    const validCols = Math.ceil(validFrames / STRIDE);
    const cand: number[] = [];
    for (let i = 0; i < plane; i++) if (i % W < validCols && peaks[i] >= thr) cand.push(i);
    cand.sort((a, b) => peaks[b] - peaks[a]);
    return cand.slice(0, TOP_K).map((i) => {
        const cx = (i % W + offset[i]) * STRIDE, cy = (Math.floor(i / W) + offset[plane + i]) * STRIDE;
        const w = Math.exp(size[i]), h = Math.exp(size[plane + i]);
        return [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, peaks[i]];
    });
}

/** Fractional mel row → Hz, between the row centres on a log scale. */
export function rowToHz(rowHz: ArrayLike<number>, r: number): number {
    const n = rowHz.length, x = Math.min(Math.max(r, 0), n - 1), i = Math.min(Math.floor(x), n - 2), f = x - i;
    return Math.exp(Math.log(rowHz[i]) * (1 - f) + Math.log(rowHz[i + 1]) * f);
}

// ── Stream ────────────────────────────────────────────────────────────

/** The part of aw-dsp's WasmStft the stream needs. */
export interface CallStft {
    nFrames(samples: number): number;
    binFrequencies(): ArrayLike<number>;
    blockFrameRange(f0: number, n: number, total: number): ArrayLike<number>;
    sampleRange(lo: number, n: number): ArrayLike<number>;
    blockValues(samples: Float32Array, first: number, f0: number, n: number, total: number): Float32Array;
}
/** Network on one [bands × TILE_PAD] input (band rows). */
export type RunTile = (input: Float32Array, bands: number, width: number) => Promise<TileOutput>;

export interface TileRows { data: Float32Array; rows: number; next: number; analyzedTo: number }

/**
 * Rows of tiles from … to-1, one tile at a time. The noise floor needs whole 60 s
 * segments, so audio is read a segment at a time and only the frames the next tiles
 * need are kept; the rows do not depend on `from`.
 */
export async function* detectTiles(stft: CallStft, runTile: RunTile, source: SampleSource, conf: number,
    from = 0, to = Infinity): AsyncGenerator<TileRows> {
    const total = stft.nFrames(source.length);
    if (total < 1) return;
    const rowHz = stft.binFrequencies(), bands = rowHz.length;
    const segments = floorSegments(total), last = Math.min(to, tileCount(total));
    const samplesOf = (s: number) => {
        const f0 = segments[s], n = (segments[s + 1] ?? total) - f0;
        const [lo, hi] = Array.from(stft.blockFrameRange(f0, n, total));
        const [start, len] = Array.from(stft.sampleRange(lo, hi - lo));
        const first = Math.max(0, start);
        return { f0, n, first, end: Math.max(first, Math.min(source.length, start + len)) };
    };
    let base = 0, frames = new Float32Array(0), seg = -1;   // frames base … of the segments read, 0 … 1
    const input = new Float32Array(bands * TILE_PAD);
    for (let k = from; k < last; k++) {
        const start = tileStart(k), end = Math.min(start + TILE_FRAMES, total);
        if (seg < 0) {
            seg = segments.length - 1;
            while (segments[seg] > start) seg--;
            base = segments[seg];
        }
        while (base + frames.length / bands < end) {
            const { f0, n, first, end: until } = samplesOf(seg);
            const samples = await source.read(first, until);
            const values = toInput(subtractFloor(stft.blockValues(samples, first, f0, n, total), bands));
            seg++;
            if (seg < segments.length) source.release?.(samplesOf(seg).first);
            const keep = frames.subarray(Math.min(frames.length, Math.max(0, start - base) * bands));
            const joined = new Float32Array(keep.length + values.length);
            joined.set(keep);
            joined.set(values, keep.length);
            base = f0 - keep.length / bands;
            frames = joined;
        }
        input.fill(0);
        for (let f = start; f < end; f++) {
            for (let b = 0, o = (f - base) * bands; b < bands; b++) input[b * TILE_PAD + f - start] = frames[o + b];
        }
        const boxes = decodeTile(await runTile(input, bands, TILE_PAD), end - start, conf);
        const data = new Float32Array(boxes.length * RAW_COLS);
        boxes.forEach(([t0, r0, t1, r1, score], i) => data.set(
            [k, (t0 + start) / FPS, (t1 + start) / FPS, rowToHz(rowHz, r0), rowToHz(rowHz, r1), score, 0, start / FPS, total / FPS],
            i * RAW_COLS));
        yield { data, rows: boxes.length, next: k + 1, analyzedTo: k + 1 === last && last === tileCount(total) ? total / FPS : tilesFinalTo(k + 1) };
    }
}

// ── Fusion ────────────────────────────────────────────────────────────

const iou = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
    const inter = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    return inter / Math.max((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter, 1e-9);
};

/**
 * Weighted box fusion over the tiles, best box first: a box joins the fused box it overlaps
 * most (IoU ≥ 0.5 in seconds × octaves), which is the score-weighted mean of its boxes. The
 * score is their sum over the number of tiles that saw the place, so a call only one of four
 * tiles found scores low. `next`: tiles 0 … next-1 have run. Sorted by start.
 */
export function fuseTiles(raw: Float32Array, rows: number, next: number): FusedBox[] {
    const order = Array.from({ length: rows }, (_, r) => r).sort((a, b) => raw[b * RAW_COLS + 5] - raw[a * RAW_COLS + 5] || a - b);
    const clusters: { box: number[]; sum: number; max: number; n: number; w: number[] }[] = [];
    // Clusters by the whole seconds they cover: only those can overlap a box
    const bySecond = new Map<number, Set<number>>();
    const file = (c: number) => {
        const { box } = clusters[c];
        for (let s = Math.floor(box[0]); s <= Math.floor(box[2]); s++) {
            let set = bySecond.get(s);
            if (!set) bySecond.set(s, set = new Set());
            set.add(c);
        }
    };
    for (const r of order) {
        const o = r * RAW_COLS, score = raw[o + 5];
        const b = [raw[o + 1], Math.log2(raw[o + 3]), raw[o + 2], Math.log2(raw[o + 4])];
        let best = -1, bestIou = 0;
        for (let s = Math.floor(b[0]); s <= Math.floor(b[2]); s++) {
            for (const c of bySecond.get(s) ?? []) {
                const v = iou(b, clusters[c].box);
                if (v > bestIou || (v === bestIou && v > 0 && c < best)) { best = c; bestIou = v; }
            }
        }
        if (best < 0 || bestIou < FUSE_IOU) {
            clusters.push({ box: b, sum: score, max: score, n: 1, w: b.map((v) => v * score) });
            file(clusters.length - 1);
        } else {
            const c = clusters[best];
            c.sum += score;
            c.n++;
            c.w = c.w.map((v, i) => v + b[i] * score);
            c.box = c.w.map((v) => v / Math.max(c.sum, 1e-9));
            file(best);
        }
    }
    const end = rows ? raw[8] : 0;
    return clusters.map(({ box, sum, max, n }) => {
        const mid = (box[0] + box[2]) / 2;
        let tiles = 0;
        for (let k = Math.max(0, Math.floor((mid * FPS - TILE_FRAMES) / TILE_STEP)); k < next && tileStart(k) / FPS <= mid; k++) {
            if (Math.min(tileStart(k) + TILE_FRAMES, end * FPS) / FPS > mid) tiles++;
        }
        tiles = Math.max(1, tiles);
        return { t0: box[0], t1: box[2], flo: 2 ** box[1], fhi: 2 ** box[3], avg: sum / n, max: Math.min(sum, max * tiles) / tiles, n, cls: 0 };
    }).sort((a, b) => a.t0 - b.t0);
}

/**
 * Join boxes closer than `gap` seconds whose bands overlap (frequency IoU ≥ minIou, octaves)
 * into one phrase box, until none joins. `boxes` sorted by start; gap 0 leaves single calls.
 */
export function joinPhrases(boxes: FusedBox[], gap: number, minIou = 0.6): FusedBox[] {
    if (!(gap > 0)) return boxes;
    const band = (a: FusedBox, b: FusedBox) => {
        const inter = Math.log2(Math.min(a.fhi, b.fhi) / Math.max(a.flo, b.flo));
        return inter > 0 ? inter / Math.log2(Math.max(a.fhi, b.fhi) / Math.min(a.flo, b.flo)) : 0;
    };
    let groups = boxes;
    for (;;) {
        const out: FusedBox[] = [];
        let open: FusedBox[] = [];   // groups a later box may still reach
        for (const b of groups) {
            open = open.filter((g) => b.t0 - g.t1 <= gap);
            const g = open.find((x) => band(x, b) >= minIou);
            if (!g) { const c = { ...b }; out.push(c); open.push(c); continue; }
            g.avg = (g.avg * g.n + b.avg * b.n) / (g.n + b.n);
            g.n += b.n;
            g.t1 = Math.max(g.t1, b.t1);
            g.flo = Math.min(g.flo, b.flo);
            g.fhi = Math.max(g.fhi, b.fhi);
            g.max = Math.max(g.max, b.max);
        }
        if (out.length === groups.length) return out;
        groups = out;
    }
}

const fused = new WeakMap<Float32Array, { rows: number; next: number; boxes: FusedBox[] }>();

/** Boxes at a confidence and phrase gap; the fusion runs once per state of the rows. */
export function callBoxes(raw: { data: Float32Array; rows: number; next: number }, conf: number, gap: number): FusedBox[] {
    let f = fused.get(raw.data);
    if (!f || f.rows !== raw.rows || f.next !== raw.next) {
        f = { rows: raw.rows, next: raw.next, boxes: fuseTiles(raw.data, raw.rows, raw.next) };
        fused.set(raw.data, f);
    }
    return joinPhrases(f.boxes.filter((b) => b.max > conf), gap);
}
