// ═══════════════════════════════════════════════════════════════════════
// callMeasurements.ts — Raven-style measurements for one label selection
//
// The selection (start…end × freqMin…freqMax) is cut from a Hann-windowed
// STFT; bins outside the band are ignored. From the power P(t,f):
//   spectrum S(f) = Σ_t P(t,f)        envelope E(t) = Σ_f P(t,f)
// Quantile values (Freq 5 %, Center = 50 %, Time 95 %, …) are the bin
// where the cumulative energy first reaches the fraction — like Raven,
// without interpolation, so they are exact to one bin / one hop.
// Robust values (quantiles) barely depend on how tightly the box is drawn.
//
// Power is sine-referenced dB FS: a full-scale sine reads 0 dB.
// ═══════════════════════════════════════════════════════════════════════

import { contour as callContour, contourHop, parabola, type CallContour } from './callContour.ts';
import { iterativeFFT } from './dsp.ts';

/** 2: with the course of the call (callContour.ts); the values of version 1 are unchanged. */
export const CALL_MEASUREMENTS_VERSION = 2;
const OLDEST_VERSION = 1;

export interface MeasureParams {
    /** FFT/window size in samples (power of two). */
    fftSize: number;
    /** Hop in samples. */
    hop: number;
}

export const DEFAULT_MEASURE_PARAMS: MeasureParams = { fftSize: 512, hop: 256 };

export interface MeasureSelection {
    start: number;
    end: number;
    freqMin?: number | null;
    freqMax?: number | null;
}

export interface CallMeasurements {
    peakFreq: number;     // Hz
    peakTime: number;     // s (file time)
    peakPowerDb: number;  // dB FS
    avgPowerDb: number;   // dB FS, mean frame power in band
    centerFreq: number;   // Hz, 50 %
    freq5: number;
    freq25: number;
    freq75: number;
    freq95: number;
    bw90: number;         // Hz, freq95 − freq5
    iqrBw: number;        // Hz, freq75 − freq25
    centerTime: number;   // s (file time), 50 %
    time5: number;
    time95: number;
    dur90: number;        // s, time95 − time5
    aggEntropy: number;   // bits, entropy of S(f)
    avgEntropy: number;   // bits, mean entropy of the frames
    slope: number;        // Hz/s, peak-frequency contour (frames within 20 dB of the loudest)
    // course of the loudest frequency (callContour.ts); null for calls no longer than one frame
    startFreq: number | null;
    endFreq: number | null;
    minFreq: number | null;
    maxFreq: number | null;
    charFreq: number | null;
    charSlope: number | null;
    turns: number | null;
    frames: number;
    bins: number;
}

/** Curves behind the values, for the analysis view (not stored). Times are file times when shifted. */
export interface MeasureCurves {
    /** Bin frequencies (Hz) and box spectrum S(f) in dB FS (summed power / frames). */
    freqs: Float32Array;
    spectrumDb: Float32Array;
    /** Frame centre times (s) and envelope E(t) in dB FS. */
    times: Float32Array;
    envelopeDb: Float32Array;
    /** Peak frequency per frame (Hz); NaN for frames > 20 dB below the loudest (not used for the slope). */
    contour: Float32Array;
    /** Power per frame and bin in dB FS (frames × bins, row = frame) for spectrum slices; left off for very large boxes. */
    frameDb?: Float32Array;
}

/** Above this many cells (frames × bins) the curves carry no per-frame spectra. */
export const MAX_SLICE_CELLS = 2_000_000;

/** Spectrum of the frame nearest to time t (file time, as curves.times): null without per-frame spectra. */
export function sliceAt(c: MeasureCurves, t: number): { index: number; time: number; db: Float32Array } | null {
    const n = c.times.length, bins = c.freqs.length;
    if (!c.frameDb || !n || !Number.isFinite(t)) return null;
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(c.times[i] - t) < Math.abs(c.times[best] - t)) best = i;
    return { index: best, time: c.times[best], db: c.frameDb.subarray(best * bins, (best + 1) * bins) };
}

const hannCache = new Map<number, Float32Array>();
function hann(n: number): Float32Array {
    let w = hannCache.get(n);
    if (!w) {
        w = new Float32Array(n);
        for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
        hannCache.set(n, w);
    }
    return w;
}

function quantileIndex(cum: Float64Array, total: number, q: number): number {
    const target = q * total;
    for (let i = 0; i < cum.length; i++) if (cum[i] >= target) return i;
    return cum.length - 1;
}

function entropyBits(p: ArrayLike<number>, from: number, to: number): number {
    let sum = 0;
    for (let i = from; i < to; i++) sum += p[i];
    if (!(sum > 0)) return 0;
    let h = 0;
    for (let i = from; i < to; i++) {
        const x = p[i] / sum;
        if (x > 0) h -= x * Math.log2(x);
    }
    return h;
}

/**
 * Measure one selection. Returns null when the selection is empty or silent.
 * `samples` is the whole channel; times are file times in seconds.
 */
export function measureCall(
    samples: Float32Array,
    sampleRate: number,
    sel: MeasureSelection,
    params: MeasureParams = DEFAULT_MEASURE_PARAMS,
): CallMeasurements | null {
    return analyzeCall(samples, sampleRate, sel, params)?.m ?? null;
}

/** measureCall() plus the spectrum, envelope and peak-frequency contour it is computed from. */
export function analyzeCall(
    samples: Float32Array,
    sampleRate: number,
    sel: MeasureSelection,
    params: MeasureParams = DEFAULT_MEASURE_PARAMS,
): { m: CallMeasurements; curves: MeasureCurves } | null {
    const { fftSize, hop } = params;
    if (!(fftSize > 0) || (fftSize & (fftSize - 1)) !== 0 || !(hop > 0)) throw new Error('fftSize must be a power of two, hop > 0');
    const s0 = Math.max(0, Math.floor(Math.min(sel.start, sel.end) * sampleRate));
    const s1 = Math.min(samples.length, Math.ceil(Math.max(sel.start, sel.end) * sampleRate));
    if (s1 - s0 < 2) return null;

    const nyquist = sampleRate / 2;
    const hzPerBin = sampleRate / fftSize;
    const lo = Number(sel.freqMin) > 0 ? Number(sel.freqMin) : 0;
    const hi = Number(sel.freqMax) > 0 && Number(sel.freqMax) > lo ? Math.min(Number(sel.freqMax), nyquist) : nyquist;
    const k0 = Math.max(1, Math.ceil(lo / hzPerBin));                 // skip DC
    const k1 = Math.min(fftSize / 2, Math.floor(hi / hzPerBin));      // inclusive
    if (k1 < k0) return null;
    const bins = k1 - k0 + 1;

    // Frames: window starts inside the selection; a selection shorter than
    // one window gets one frame centred on it.
    const starts: number[] = [];
    if (s1 - s0 <= fftSize) starts.push(Math.round((s0 + s1) / 2 - fftSize / 2));
    else for (let a = s0; a + fftSize <= s1; a += hop) starts.push(a);
    const frames = starts.length;

    const w = hann(fftSize);
    let wSum = 0, w2Sum = 0;
    for (let i = 0; i < fftSize; i++) { wSum += w[i]; w2Sum += w[i] * w[i]; }
    const norm = (2 / wSum) ** 2;                                     // per bin: sine amplitude A → A² (peak-calibrated)
    // A sine leaks into ~ENBW bins (Hann: 1.5), so band sums are divided by it: full-scale sine = 0 dB.
    const enbw = (fftSize * w2Sum) / (wSum * wSum);
    const db = (p: number) => (p > 0 ? 10 * Math.log10(p) : -Infinity);

    // One frame at a time: only spectrum, envelope and per-frame peaks are kept,
    // plus the per-frame spectra (dB) for slices when the box is small enough.
    const keepFrames = frames * bins <= MAX_SLICE_CELLS;
    const frameDb = keepFrames ? new Float32Array(frames * bins) : undefined;
    const S = new Float64Array(bins), E = new Float64Array(frames);
    const bestBin = new Int32Array(frames);
    const row = new Float64Array(bins);
    let total = 0, peak = -1, peakIdx = 0, avgEntropy = 0;
    const re = new Float32Array(fftSize), im = new Float32Array(fftSize);
    for (let t = 0; t < frames; t++) {
        const a = starts[t];
        for (let i = 0; i < fftSize; i++) {
            const j = a + i;
            re[i] = j >= 0 && j < samples.length ? samples[j] * w[i] : 0;
            im[i] = 0;
        }
        iterativeFFT(re, im);
        let best = 0;
        for (let b = 0; b < bins; b++) {
            const k = k0 + b;
            const p = (re[k] * re[k] + im[k] * im[k]) * norm;
            row[b] = p;
            S[b] += p; E[t] += p;
            if (p > row[best]) best = b;
            if (p > peak) { peak = p; peakIdx = t * bins + b; }
            if (frameDb) frameDb[t * bins + b] = db(p);
        }
        total += E[t];
        bestBin[t] = best;
        avgEntropy += entropyBits(row, 0, bins);
    }
    if (!(total > 1e-20)) return null;
    avgEntropy /= frames;

    const freqOf = (b: number) => (k0 + b) * hzPerBin;
    const timeOf = (t: number) => (starts[t] + fftSize / 2) / sampleRate;
    const cumS = new Float64Array(bins), cumE = new Float64Array(frames);
    for (let b = 0, c = 0; b < bins; b++) cumS[b] = c += S[b];
    for (let t = 0, c = 0; t < frames; t++) cumE[t] = c += E[t];
    const fq = (q: number) => freqOf(quantileIndex(cumS, total, q));
    const tq = (q: number) => timeOf(quantileIndex(cumE, total, q));

    // Peak-frequency contour → least-squares slope over loud frames.
    let maxE = 0;
    for (let t = 0; t < frames; t++) if (E[t] > maxE) maxE = E[t];
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    const contour = new Float32Array(frames).fill(NaN);
    for (let t = 0; t < frames; t++) {
        if (E[t] < maxE * 0.01) continue;                             // 20 dB below loudest
        const x = timeOf(t), y = freqOf(bestBin[t]);
        contour[t] = y;
        n++; sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    const den = n * sxx - sx * sx;
    const slope = n >= 2 && den > 0 ? (n * sxy - sx * sy) / den : 0;

    // the course of the call: own frames, closer together in short calls
    let course: CallContour | null = null;
    if (s1 - s0 > fftSize) {
        const step = contourHop(s1 - s0, fftSize), energy: number[] = [], freq: number[] = [];
        for (let a = s0; a + fftSize <= s1; a += step) {
            for (let i = 0; i < fftSize; i++) { re[i] = samples[a + i] * w[i]; im[i] = 0; }
            iterativeFFT(re, im);
            const p = (k: number) => re[k] * re[k] + im[k] * im[k];
            let e = 0, best = k0;
            for (let k = k0; k <= k1; k++) { e += p(k); if (p(k) > p(best)) best = k; }
            energy.push(e);
            freq.push((best + (best < fftSize / 2 ? parabola(p(best - 1), p(best), p(best + 1)) : 0)) * hzPerBin);
        }
        course = callContour(energy, freq, step / sampleRate, hzPerBin);
    }

    const freq5 = fq(0.05), freq25 = fq(0.25), freq75 = fq(0.75), freq95 = fq(0.95);
    const time5 = tq(0.05), time95 = tq(0.95);
    const curves: MeasureCurves = {
        freqs: Float32Array.from({ length: bins }, (_, b) => freqOf(b)),
        spectrumDb: Float32Array.from(S, (p) => db(p / frames)),
        times: Float32Array.from({ length: frames }, (_, t) => timeOf(t)),
        envelopeDb: Float32Array.from(E, (e) => db(e / enbw)),
        contour,
        ...(frameDb ? { frameDb } : {}),
    };
    const m: CallMeasurements = {
        peakFreq: freqOf(peakIdx % bins),
        peakTime: timeOf(Math.floor(peakIdx / bins)),
        peakPowerDb: db(peak),
        avgPowerDb: db(total / frames / enbw),
        centerFreq: fq(0.5),
        freq5, freq25, freq75, freq95,
        bw90: freq95 - freq5,
        iqrBw: freq75 - freq25,
        centerTime: tq(0.5),
        time5, time95,
        dur90: time95 - time5,
        aggEntropy: entropyBits(S, 0, bins),
        avgEntropy,
        slope,
        startFreq: course?.startFreq ?? null, endFreq: course?.endFreq ?? null, minFreq: course?.minFreq ?? null, maxFreq: course?.maxFreq ?? null,
        charFreq: course?.charFreq ?? null, charSlope: course?.charSlope ?? null, turns: course?.turns ?? null,
        frames,
        bins,
    };
    return { m, curves };
}

// ── Stored form (label.measure) and the fields shown / exported ──────────

export type MeasureKey = Exclude<keyof CallMeasurements, 'frames' | 'bins'>;

export interface MeasureField {
    key: MeasureKey;
    label: string;
    /** Short table title (unit in it) */
    short: string;
    /** Raven Pro measurement column name (export, Raven table). */
    raven: string;
    unit: 'Hz' | 's' | 'dB' | 'bits' | 'Hz/s' | '';
    digits: number;
    /** Time values relative to the file; shown as is. */
    hint: string;
    /** Part of the default set (properties panel, suggested table columns). */
    standard?: boolean;
}

export const MEASURE_FIELDS: MeasureField[] = [
    { key: 'peakFreq', label: 'Peak freq', short: 'Peak Hz', raven: 'Peak Freq (Hz)', unit: 'Hz', digits: 0, standard: true, hint: 'Frequency of the loudest cell in the box' },
    { key: 'centerFreq', label: 'Center freq', short: 'Center Hz', raven: 'Center Freq (Hz)', unit: 'Hz', digits: 0, standard: true, hint: 'Frequency dividing the box energy into two halves' },
    { key: 'freq5', label: 'Freq 5 %', short: 'F5 Hz', raven: 'Freq 5% (Hz)', unit: 'Hz', digits: 0, standard: true, hint: '5 % of the energy lies below' },
    { key: 'freq95', label: 'Freq 95 %', short: 'F95 Hz', raven: 'Freq 95% (Hz)', unit: 'Hz', digits: 0, standard: true, hint: '95 % of the energy lies below' },
    { key: 'bw90', label: 'Bandwidth 90 %', short: 'BW90 Hz', raven: 'BW 90% (Hz)', unit: 'Hz', digits: 0, standard: true, hint: 'Freq 95 % − Freq 5 %' },
    { key: 'dur90', label: 'Duration 90 %', short: 'Dur90 s', raven: 'Dur 90% (s)', unit: 's', digits: 4, standard: true, hint: 'Time 95 % − Time 5 %' },
    { key: 'freq25', label: 'Freq 25 % (Q1)', short: 'Q1 Hz', raven: 'Q1 Freq (Hz)', unit: 'Hz', digits: 0, hint: '25 % of the energy lies below' },
    { key: 'freq75', label: 'Freq 75 % (Q3)', short: 'Q3 Hz', raven: 'Q3 Freq (Hz)', unit: 'Hz', digits: 0, hint: '75 % of the energy lies below' },
    { key: 'iqrBw', label: 'IQR bandwidth', short: 'IQR BW Hz', raven: 'IQR BW (Hz)', unit: 'Hz', digits: 0, hint: 'Q3 − Q1' },
    { key: 'peakTime', label: 'Peak time', short: 'Peak t s', raven: 'Peak Time (s)', unit: 's', digits: 4, hint: 'Time of the loudest cell (file time)' },
    { key: 'centerTime', label: 'Center time', short: 'Center t s', raven: 'Center Time (s)', unit: 's', digits: 4, hint: 'Time dividing the box energy into two halves (file time)' },
    { key: 'time5', label: 'Time 5 %', short: 'T5 s', raven: 'Time 5% (s)', unit: 's', digits: 4, hint: '5 % of the energy lies before (file time)' },
    { key: 'time95', label: 'Time 95 %', short: 'T95 s', raven: 'Time 95% (s)', unit: 's', digits: 4, hint: '95 % of the energy lies before (file time)' },
    { key: 'peakPowerDb', label: 'Peak power', short: 'Peak dB', raven: 'Peak Power Density (dB FS)', unit: 'dB', digits: 1, hint: 'Loudest cell, dB re full-scale sine' },
    { key: 'avgPowerDb', label: 'Avg power', short: 'Avg dB', raven: 'Avg Power Density (dB FS)', unit: 'dB', digits: 1, hint: 'Mean frame power in the band, dB re full-scale sine' },
    { key: 'aggEntropy', label: 'Agg entropy', short: 'Agg H', raven: 'Agg Entropy (bits)', unit: 'bits', digits: 2, hint: 'Entropy of the box spectrum: low = tonal, high = noisy' },
    { key: 'avgEntropy', label: 'Avg entropy', short: 'Avg H', raven: 'Avg Entropy (bits)', unit: 'bits', digits: 2, hint: 'Mean entropy of the frames' },
    { key: 'slope', label: 'Slope', short: 'Slope Hz/s', raven: 'Peak Freq Slope (Hz/s)', unit: 'Hz/s', digits: 0, hint: 'Slope of the peak-frequency contour (loud frames)' },
    { key: 'minFreq', label: 'Lowest freq', short: 'Fmin Hz', raven: 'PFC Min Freq (Hz)', unit: 'Hz', digits: 0, hint: 'Lowest point of the peak-frequency contour (Fmin of bat calls)' },
    { key: 'maxFreq', label: 'Highest freq', short: 'Fmax Hz', raven: 'PFC Max Freq (Hz)', unit: 'Hz', digits: 0, hint: 'Highest point of the peak-frequency contour (Fmax of bat calls)' },
    { key: 'startFreq', label: 'Start freq', short: 'Fstart Hz', raven: 'PFC Start Freq (Hz)', unit: 'Hz', digits: 0, hint: 'Where the peak-frequency contour begins' },
    { key: 'endFreq', label: 'End freq', short: 'Fend Hz', raven: 'PFC End Freq (Hz)', unit: 'Hz', digits: 0, hint: 'Where the peak-frequency contour ends' },
    { key: 'charFreq', label: 'Characteristic freq', short: 'Fc Hz', raven: 'Char Freq (Hz)', unit: 'Hz', digits: 0, hint: 'Frequency of the flattest fifth of the call (Fc of bat calls)' },
    { key: 'charSlope', label: 'Characteristic slope', short: 'Sc Hz/s', raven: 'Char Slope (Hz/s)', unit: 'Hz/s', digits: 0, hint: 'Slope of the flattest fifth of the call' },
    { key: 'turns', label: 'Turning points', short: 'Turns', raven: 'PFC Num Turns', unit: '', digits: 0, hint: 'How often the contour turns from rising to falling or back, by more than two bins' },
];

/** What a label keeps: values (rounded) plus the parameters they were measured with. */
export interface StoredMeasure extends Partial<Record<MeasureKey, number>> {
    v: number;
    fftSize: number;
    hop: number;
    /** measureKey() of the box when measured — values are stale when it differs. */
    box?: string;
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

export function toStoredMeasure(m: CallMeasurements, params: MeasureParams = DEFAULT_MEASURE_PARAMS, box?: string): StoredMeasure {
    const out: StoredMeasure = { v: CALL_MEASUREMENTS_VERSION, fftSize: params.fftSize, hop: params.hop, ...(box ? { box } : {}) };
    for (const f of MEASURE_FIELDS) { const x = m[f.key]; if (x != null && Number.isFinite(x)) out[f.key] = round(x, f.digits); }
    return out;
}

/** Clean a stored measure from a file: undefined unless it has a version whose values still hold. */
export function normalizeStoredMeasure(raw: unknown): StoredMeasure | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const src = raw as Record<string, unknown>;
    const fftSize = Number(src.fftSize), hop = Number(src.hop);
    const v = Number(src.v);
    if (!(v >= OLDEST_VERSION && v <= CALL_MEASUREMENTS_VERSION) || !(fftSize > 0) || !(hop > 0)) return undefined;
    const out: StoredMeasure = { v, fftSize, hop, ...(typeof src.box === 'string' ? { box: src.box } : {}) };
    for (const f of MEASURE_FIELDS) {
        const x = src[f.key];
        if (typeof x === 'number' && Number.isFinite(x)) out[f.key] = x;
    }
    return out;
}

export function formatMeasure(f: MeasureField, v: unknown): string {
    return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(f.digits) : '';
}

/** Box + channel the stored values belong to: when it changes, they are stale. */
export function measureKey(l: { start?: unknown; end?: unknown; freqMin?: unknown; freqMax?: unknown; channel?: unknown }): string {
    return [l.start, l.end, l.freqMin, l.freqMax, l.channel ?? ''].map((x) => (typeof x === 'number' ? round(x, 6) : String(x ?? ''))).join('|');
}

/** label.measure when it still belongs to the label's box, else undefined. */
export function freshMeasure(l: any): StoredMeasure | undefined {
    const m = normalizeStoredMeasure(l?.measure);
    return m && m.box === measureKey(l) ? m : undefined;
}

/** Not measured yet, for another box, or by a version that knew fewer values. */
export const needsMeasure = (l: any): boolean => (freshMeasure(l)?.v ?? 0) < CALL_MEASUREMENTS_VERSION;

// ── Slice time → file time (worker and computer) ─────────────────────

const TIME_KEYS = ['peakTime', 'centerTime', 'time5', 'time95'] as const;

/** Slice time → file time. */
export function shiftMeasure(m: CallMeasurements, offset: number): CallMeasurements {
    const out = { ...m };
    for (const k of TIME_KEYS) out[k] += offset;
    return out;
}

/** Slice time → file time for the curves. */
export function shiftCurves(c: MeasureCurves, offset: number): MeasureCurves {
    return { ...c, times: c.times.map((t) => t + offset) };
}
