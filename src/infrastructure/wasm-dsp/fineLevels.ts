// ═══════════════════════════════════════════════════════════════════════
// fineLevels.ts — which pyramid levels are stored, and pooling for the others
//
// Each level has a quarter of the frames of the one before, so the two finest levels are 94 % of
// a pyramid: 3.3 of 3.5 GB for an hour at 48 kHz. In private windows OPFS lives in the memory of
// the browser process. Tiles of those levels are computed from the samples when they are shown.
// ═══════════════════════════════════════════════════════════════════════

import { WASM_PYRAMID_BLOCK_FRAMES } from '../../shared/constants.ts';

/** Frames pooled per level step; aw_dsp::pyramid::FACTOR. */
export const LEVEL_FACTOR = 4;
/** Finest levels left out of the store of a long recording. */
const COMPUTED_LEVELS = 2;
/** Pyramids up to this size are stored whole: reading is faster, and little is saved. */
export const WHOLE_PYRAMID_MAX_BYTES = 128 * 1024 * 1024;

/** Size in bytes of every level (half floats). */
export function levelSizes(nFrames: number, bins: number, nLevels: number): number[] {
    const out: number[] = [];
    for (let k = 0, n = nFrames; k < nLevels; k++, n = Math.ceil(n / LEVEL_FACTOR)) out.push(n * bins * 2);
    return out;
}

/** Index of the finest level that is stored. */
export function firstStoredLevel(sizes: number[], wholeMaxBytes = WHOLE_PYRAMID_MAX_BYTES): number {
    const total = sizes.reduce((a, b) => a + b, 0);
    return total <= wholeMaxBytes ? 0 : Math.max(0, Math.min(COMPUTED_LEVELS, sizes.length - 1));
}

/** Max over groups of `factor` frames (the last may be shorter), as the pyramid builder pools. */
export function maxPoolFrames(data: Float32Array, bins: number, factor: number): Float32Array {
    if (factor === 1) return data;
    const n = data.length / bins;
    const out = new Float32Array(Math.ceil(n / factor) * bins).fill(-Infinity);
    for (let f = 0; f < n; f++) {
        const to = Math.floor(f / factor) * bins, from = f * bins;
        for (let b = 0; b < bins; b++) if (data[from + b] > out[to + b]) out[to + b] = data[from + b];
    }
    return out;
}

/** Level-0 frames per compute job of a tile, at least. */
const TILE_JOB_FRAMES = 1024;

/**
 * Frames to compute from `f0` so that the first `n` equal the stored ones. PCEN starts from the
 * mean of the first time constant; a shorter block at the start of the recording would average
 * less than the first block of the build does.
 */
export function framesForStart(
    params: { sampleRate: number; hop: number; pcen?: { timeConstant?: number } | null },
    f0: number, n: number, total: number,
): number {
    const init = Math.ceil((params.pcen?.timeConstant ?? 0) * params.sampleRate / params.hop);
    return Math.max(n, Math.min(init, WASM_PYRAMID_BLOCK_FRAMES, total) - f0);
}

/** Frames per job: not fewer than the PCEN warm-up every job computes in addition. */
export function tileJobFrames(
    engine: { blockFrameRange(f0: number, n: number, total: number): ArrayLike<number> }, total: number,
): number {
    if (total < 1) return TILE_JOB_FRAMES;
    return Math.max(TILE_JOB_FRAMES, total - 1 - engine.blockFrameRange(total - 1, 1, total)[0]);
}
