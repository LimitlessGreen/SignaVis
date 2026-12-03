// ═══════════════════════════════════════════════════════════════════════
// call-analysis.ts — small plots behind a label's measurements
//
//   Spectrum  S(f) of the box (dB) with Peak, F5, Center, F95 markers and
//             the 90 % band shaded (like Raven's selection spectrum view).
//   Envelope  E(t) of the box (dB) with Peak time, T5, Center time, T95
//             and the 90 % duration shaded.
// Pure drawing: curves + values in, canvases out (domain/callMeasurements.ts).
// ═══════════════════════════════════════════════════════════════════════

import type { MeasureCurves, StoredMeasure } from '../../../domain/callMeasurements.ts';

/** Floor of the plots: the curve's maximum minus this many dB. */
export const PLOT_RANGE_DB = 60;

export interface PlotMarker { x: number; label: string; strong?: boolean }

export interface PlotSpec {
    xs: ArrayLike<number>;
    ys: ArrayLike<number>;
    /** Shaded x range (90 % band / duration). */
    band?: [number, number];
    markers: PlotMarker[];
    xFmt: (x: number) => string;
    title: string;
}

/** Display range [lo, hi] of finite dB values (hi = max, lo = max − range). */
export function dbRange(ys: ArrayLike<number>, range = PLOT_RANGE_DB): [number, number] | null {
    let hi = -Infinity;
    for (let i = 0; i < ys.length; i++) if (Number.isFinite(ys[i]) && ys[i] > hi) hi = ys[i];
    return Number.isFinite(hi) ? [hi - range, hi] : null;
}

function css(el: Element, name: string, fallback: string) {
    return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

/** Draw one plot into a canvas sized by CSS (device pixels handled here). */
export function drawPlot(canvas: HTMLCanvasElement, spec: PlotSpec) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 240, h = canvas.clientHeight || 80;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const fg = css(canvas, '--color-text-secondary', '#888');
    const accent = css(canvas, '--color-accent', '#4a8fe7');
    const signal = css(canvas, '--color-warning', '#e8a33d');
    const grid = css(canvas, '--color-border', '#444');
    g.font = '10px system-ui, sans-serif';

    const n = spec.xs.length;
    const yr = dbRange(spec.ys);
    const padL = 4, padR = 4, padT = 14, padB = 14;
    const pw = w - padL - padR, ph = h - padT - padB;
    g.fillStyle = fg;
    g.textBaseline = 'top';
    g.fillText(spec.title, padL, 1);
    if (!n || !yr) return;
    const x0 = spec.xs[0], x1 = n > 1 ? spec.xs[n - 1] : spec.xs[0] + 1;
    const X = (x: number) => padL + ((x - x0) / (x1 - x0 || 1)) * pw;
    const Y = (y: number) => padT + (1 - (Math.max(y, yr[0]) - yr[0]) / (yr[1] - yr[0])) * ph;

    // frame + dB note
    g.strokeStyle = grid;
    g.lineWidth = 1;
    g.strokeRect(padL + 0.5, padT + 0.5, pw - 1, ph - 1);
    g.textAlign = 'right';
    g.fillText(`${PLOT_RANGE_DB} dB`, w - padR, 1);

    if (spec.band) {
        g.fillStyle = signal;
        g.globalAlpha = 0.18;
        const a = X(spec.band[0]), b = X(spec.band[1]);
        g.fillRect(Math.min(a, b), padT, Math.max(1, Math.abs(b - a)), ph);
        g.globalAlpha = 1;
    }

    // curve (single point → small bar)
    g.strokeStyle = accent;
    g.lineWidth = 1.25;
    g.beginPath();
    let started = false;
    for (let i = 0; i < n; i++) {
        if (!Number.isFinite(spec.ys[i])) { started = false; continue; }
        const px = X(spec.xs[i]), py = Y(spec.ys[i]);
        if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
    }
    if (n === 1) { g.moveTo(X(x0), Y(yr[0])); g.lineTo(X(x0), Y(spec.ys[0])); }
    g.stroke();

    // markers
    for (const m of spec.markers) {
        if (!Number.isFinite(m.x)) continue;
        const px = Math.round(X(m.x)) + 0.5;
        g.strokeStyle = m.strong ? signal : fg;
        g.setLineDash(m.strong ? [] : [2, 2]);
        g.beginPath(); g.moveTo(px, padT); g.lineTo(px, padT + ph); g.stroke();
    }
    g.setLineDash([]);

    // axis ends
    g.fillStyle = fg;
    g.textBaseline = 'bottom';
    g.textAlign = 'left';
    g.fillText(spec.xFmt(x0), padL, h);
    g.textAlign = 'right';
    g.fillText(spec.xFmt(x1), w - padR, h);
}

const kHz = (f: number) => `${(f / 1000).toFixed(f < 10000 ? 2 : 1)} kHz`;

export function spectrumSpec(c: MeasureCurves, m: StoredMeasure | undefined): PlotSpec {
    return {
        title: 'Spectrum',
        xs: c.freqs, ys: c.spectrumDb, xFmt: kHz,
        band: m?.freq5 != null && m.freq95 != null ? [m.freq5, m.freq95] : undefined,
        markers: [
            { x: m?.peakFreq ?? NaN, label: 'Peak', strong: true },
            { x: m?.centerFreq ?? NaN, label: 'Center' },
        ],
    };
}

export function envelopeSpec(c: MeasureCurves, m: StoredMeasure | undefined): PlotSpec {
    return {
        title: 'Envelope',
        xs: c.times, ys: c.envelopeDb, xFmt: (t) => `${t.toFixed(2)} s`,
        band: m?.time5 != null && m.time95 != null ? [m.time5, m.time95] : undefined,
        markers: [
            { x: m?.peakTime ?? NaN, label: 'Peak', strong: true },
            { x: m?.centerTime ?? NaN, label: 'Center' },
        ],
    };
}

/** Both plots for one label; redraws when the element is resized. */
export function buildCallAnalysis(c: MeasureCurves, m: StoredMeasure | undefined): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'call-analysis';
    const specs = [spectrumSpec(c, m), envelopeSpec(c, m)];
    const canvases = specs.map((s) => {
        const cv = document.createElement('canvas');
        cv.className = 'call-analysis-plot';
        cv.setAttribute('role', 'img');
        cv.setAttribute('aria-label', `${s.title} of the label box; shaded: 90 % of the energy`);
        wrap.appendChild(cv);
        return cv;
    });
    const draw = () => { if (wrap.isConnected) canvases.forEach((cv, i) => drawPlot(cv, specs[i])); };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(draw).observe(wrap);
    requestAnimationFrame(draw);
    return wrap;
}
