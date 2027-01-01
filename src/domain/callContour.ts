// ═══════════════════════════════════════════════════════════════════════
// callContour.ts — the course of a call: where its loudest frequency begins,
// ends, turns and rests (Raven: peak frequency contour, bat software: Fmin,
// Fmax, characteristic frequency)
//
// Frames of 512 samples lie as close as the call needs (about 40 of them, at
// most 256 samples apart), so calls of a few milliseconds have a course too.
// The frequency of a frame is the top of a parabola through the loudest bin
// and its neighbours: finer than one bin. Frames more than 20 dB below the
// loudest do not count. A call no longer than one frame has no course.
//
// Same definitions in crate aw-analysis (contour.rs); a parity test holds both together.
// ═══════════════════════════════════════════════════════════════════════

export interface CallContour {
    startFreq: number; endFreq: number;
    /** Lowest and highest frequency of the course. */
    minFreq: number; maxFreq: number;
    /** Mean frequency and slope (Hz/s) of the flattest fifth. */
    charFreq: number; charSlope: number;
    /** How often it turns from rising to falling or back, by more than two bins. */
    turns: number;
}

const FRAMES = 40, MIN_HOP = 16, MAX_HOP = 256;

export const contourHop = (samples: number, fftSize: number) => Math.min(MAX_HOP, Math.max(MIN_HOP, Math.floor((samples - fftSize) / FRAMES)));

/** Top of the parabola through three powers (dB), in bins from the middle one. */
export function parabola(l: number, c: number, r: number): number {
    if (!(l > 0) || !(c > 0) || !(r > 0)) return 0;
    const [a, b, d] = [Math.log(l), Math.log(c), Math.log(r)];
    const den = a - 2 * b + d;
    return den < 0 ? Math.min(0.5, Math.max(-0.5, (0.5 * (a - d)) / den)) : 0;
}

/**
 * Course from the frames of a call: energy in the band and frequency of each, `dt` seconds apart.
 * null with fewer than three loud frames.
 */
export function contour(energy: ArrayLike<number>, freq: ArrayLike<number>, dt: number, hzPerBin: number): CallContour | null {
    let max = 0;
    for (let i = 0; i < energy.length; i++) max = Math.max(max, energy[i]);
    const at: number[] = [];
    for (let i = 0; i < energy.length; i++) if (max > 0 && energy[i] >= max * 0.01) at.push(i);
    if (at.length < 3) return null;
    // the median of three neighbours drops single jumps to a harmonic or to noise
    const f = at.map((_, i) => {
        const a = freq[at[Math.max(0, i - 1)]], b = freq[at[i]], c = freq[at[Math.min(at.length - 1, i + 1)]];
        return i === 0 || i === at.length - 1 ? b : Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    });
    let minFreq = f[0], maxFreq = f[0];
    for (const v of f) { minFreq = Math.min(minFreq, v); maxFreq = Math.max(maxFreq, v); }

    let turns = 0, dir = 0, low = f[0], high = f[0];
    for (const v of f) {
        low = Math.min(low, v); high = Math.max(high, v);
        if (dir >= 0 && high - v > 2 * hzPerBin) { if (dir > 0) turns++; dir = -1; low = v; high = v; }
        else if (dir <= 0 && v - low > 2 * hzPerBin) { if (dir < 0) turns++; dir = 1; low = v; high = v; }
    }

    // flattest stretch of a fifth of the loud frames, without a gap in it when there is one
    const n = Math.max(3, Math.round(at.length / 5));
    // sums up to each frame (place, place², frequency, place × frequency): a long label has thousands of stretches
    const X = [0], XX = [0], Y = [0], XY = [0];
    f.forEach((v, k) => { const x = at[k], y = v - f[0]; X.push(X[k] + x); XX.push(XX[k] + x * x); Y.push(Y[k] + y); XY.push(XY[k] + x * y); });
    let charFreq = 0, charSlope = 0, best = Infinity;
    for (const gaps of [false, true]) {
        for (let i = 0; i + n <= at.length; i++) {
            if (!gaps && at[i + n - 1] - at[i] !== n - 1) continue;
            const j = i + n, x0 = at[i], x = X[j] - X[i], sy = Y[j] - Y[i];
            // places counted from the first frame of the stretch
            const sx = x - n * x0, sxx = XX[j] - XX[i] - 2 * x0 * x + n * x0 * x0, sxy = XY[j] - XY[i] - x0 * sy;
            const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx) / dt;
            if (Math.abs(slope) < best) { best = Math.abs(slope); charSlope = slope; charFreq = f[0] + sy / n; }
        }
        if (best < Infinity) break;
    }
    return { startFreq: f[0], endFreq: f[f.length - 1], minFreq, maxFreq, charFreq, charSlope, turns };
}
