// resamplePoly.ts — polyphase resampling, a port of aw-embed's `resample_poly`
// (scipy.signal.resample_poly: Kaiser FIR, beta 5, half length 10 · max(up, down)).
//
// BirdNET's input goes through this instead of OfflineAudioContext: on 48 kHz files the
// browser's resampler moved scores by up to 0.23 against a soxr-VHQ reference, this one by
// at most 0.015, and the native Lite runs (aw-birdnet) use the same filter.

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

function besselI0(x: number): number {
    let sum = 1, term = 1;
    const q = (x * x) / 4;
    for (let k = 1; k < 200; k++) {
        term *= q / (k * k);
        sum += term;
        if (term < sum * 1e-17) break;
    }
    return sum;
}

/** scipy.signal.firwin(n, cutoff, window=('kaiser', beta)), normalised to unit DC gain. */
function firwinKaiser(n: number, cutoff: number, beta: number): Float64Array {
    const alpha = (n - 1) / 2, i0b = besselI0(beta);
    const h = new Float64Array(n);
    let s = 0;
    for (let i = 0; i < n; i++) {
        const m = i - alpha, a = Math.PI * cutoff * m;
        const sinc = m === 0 ? 1 : Math.sin(a) / a;
        const r = (2 * i) / (n - 1) - 1;
        h[i] = (cutoff * sinc * besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r)))) / i0b;
        s += h[i];
    }
    for (let i = 0; i < n; i++) h[i] /= s;
    return h;
}

/** Output length and a function that computes out[from…to). */
function plan(x: Float32Array, target: number, sr: number) {
    const g = gcd(target, sr);
    const up = target / g, down = sr / g;
    const maxRate = Math.max(up, down);
    const halfLen = 10 * maxRate;
    const h = firwinKaiser(2 * halfLen + 1, 1 / maxRate, 5);
    for (let i = 0; i < h.length; i++) h[i] *= up;
    const nOut = Math.ceil((x.length * up) / down);
    const nPrePad = down - (halfLen % down);
    const nPreRemove = Math.floor((halfLen + nPrePad) / down);
    const hl = h.length, nx = x.length;
    const fill = (out: Float32Array, from: number, to: number) => { for (let n = from; n < to; n++) {
        const j0 = (n + nPreRemove) * down - nPrePad;
        let k = ((j0 % up) + up) % up;
        let acc = 0;
        for (; k < hl; k += up) {
            const xi = (j0 - k) / up;
            if (xi < 0) break;
            if (xi < nx) acc += h[k] * x[xi];
        }
        out[n] = acc;
    } };
    return { nOut, fill };
}

export function resamplePoly(x: Float32Array, target: number, sr: number): Float32Array {
    if (sr === target) return x;
    const { nOut, fill } = plan(x, target, sr);
    const out = new Float32Array(nOut);
    fill(out, 0, nOut);
    return out;
}

/** The same in blocks, letting the page breathe in between (long recordings on the UI thread). */
export async function resamplePolyAsync(x: Float32Array, target: number, sr: number, block = 1 << 18): Promise<Float32Array> {
    if (sr === target) return x;
    const { nOut, fill } = plan(x, target, sr);
    const out = new Float32Array(nOut);
    for (let from = 0; from < nOut; from += block) {
        if (from) await new Promise((r) => setTimeout(r, 0));
        fill(out, from, Math.min(nOut, from + block));
    }
    return out;
}
