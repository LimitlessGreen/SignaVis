// ═══════════════════════════════════════════════════════════════════════
// call-analysis.ts — small plots behind a label's measurements
//
//   Spectrum  S(f) of the box (dB) with Peak, F5, Center, F95 markers and
//             the 90 % band shaded (like Raven's selection spectrum view).
//   Envelope  E(t) of the box (dB) with Peak time, T5, Center time, T95
//             and the 90 % duration shaded.
// Pure drawing: curves + values in, canvases out (domain/callMeasurements.ts).
// ═══════════════════════════════════════════════════════════════════════

import { sliceAt, type MeasureCurves, type StoredMeasure } from '../../../domain/callMeasurements.ts';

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
    /** Second curve on the same x (spectrum slice), drawn over the first. */
    ys2?: ArrayLike<number>;
    /** Movable cursor (slice time on the envelope). */
    cursor?: number;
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
    let yr = dbRange(spec.ys);
    const yr2 = spec.ys2 ? dbRange(spec.ys2) : null;
    if (yr && yr2 && yr2[1] > yr[1]) yr = yr2;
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

    if (spec.ys2) {
        g.strokeStyle = signal;
        g.lineWidth = 1;
        g.beginPath();
        let on = false;
        for (let i = 0; i < n; i++) {
            const y = spec.ys2[i];
            if (!Number.isFinite(y)) { on = false; continue; }
            if (!on) { g.moveTo(X(spec.xs[i]), Y(y)); on = true; } else g.lineTo(X(spec.xs[i]), Y(y));
        }
        g.stroke();
    }
    if (spec.cursor != null && Number.isFinite(spec.cursor)) {
        const px = Math.round(X(spec.cursor)) + 0.5;
        g.strokeStyle = signal;
        g.lineWidth = 2;
        g.beginPath(); g.moveTo(px, padT); g.lineTo(px, padT + ph); g.stroke();
        g.lineWidth = 1;
    }

    // markers
    for (const m of spec.markers) {
        if (!Number.isFinite(m.x)) continue;
        const px = Math.round(X(m.x)) + 0.5;
        g.strokeStyle = m.strong ? accent : fg;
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

/** Time on the envelope plot under a client x (inverse of drawPlot's x mapping). */
export function timeAtX(c: MeasureCurves, clientX: number, rect: { left: number; width: number }): number {
    const n = c.times.length;
    if (!n) return NaN;
    const padL = 4, padR = 4, pw = Math.max(1, rect.width - padL - padR);
    const t0 = c.times[0], t1 = n > 1 ? c.times[n - 1] : t0 + 1;
    const f = Math.min(1, Math.max(0, (clientX - rect.left - padL) / pw));
    return t0 + f * (t1 - t0);
}

export interface CallAnalysisView extends HTMLElement {
    /** Show the spectrum slice at time t (file time); NaN hides it. */
    setSlice(t: number): void;
    sliceTime: number;
    /** Stop observing size changes (call before discarding the view). */
    destroy(): void;
}

/**
 * Both plots for one label; redraws when resized. With per-frame spectra the
 * spectrum also shows the slice at one time (orange; blue line: peak, dotted: center): click or drag on the
 * envelope to move it; onSlice reports the chosen time.
 */
export function buildCallAnalysis(c: MeasureCurves, m: StoredMeasure | undefined, opts: { sliceTime?: number; onSlice?: (t: number) => void } = {}): CallAnalysisView {
    const wrap = document.createElement('div') as unknown as CallAnalysisView;
    wrap.className = 'call-analysis';
    const canvases = [0, 1].map((i) => {
        const cv = document.createElement('canvas');
        cv.className = 'call-analysis-plot';
        cv.setAttribute('role', 'img');
        cv.setAttribute('aria-label', i ? 'Envelope of the label box; shaded: 90 % of the energy; click to pick the spectrum slice' : 'Spectrum of the label box; shaded: 90 % of the energy; orange: slice at one time');
        wrap.appendChild(cv);
        return cv;
    });
    const canSlice = !!c.frameDb && c.times.length > 1;
    wrap.sliceTime = canSlice ? (opts.sliceTime ?? m?.peakTime ?? NaN) : NaN;
    const draw = () => {
        if (!wrap.isConnected) return;
        const sp = spectrumSpec(c, m), en = envelopeSpec(c, m);
        const sl = canSlice ? sliceAt(c, wrap.sliceTime) : null;
        if (sl) {
            sp.ys2 = sl.db;
            sp.title = `Spectrum · slice ${sl.time.toFixed(3)} s`;
            en.cursor = sl.time;
        }
        drawPlot(canvases[0], sp);
        drawPlot(canvases[1], en);
    };
    wrap.setSlice = (t: number) => {
        if (!canSlice) return;
        const before = sliceAt(c, wrap.sliceTime)?.index;
        wrap.sliceTime = t;
        if (sliceAt(c, t)?.index !== before) draw();
    };
    if (canSlice) {
        const env = canvases[1];
        const n = c.times.length;
        const choose = (t: number) => { wrap.setSlice(t); opts.onSlice?.(t); aria(); };
        // Keyboard / assistive tech: the envelope is a slider over the frames.
        env.tabIndex = 0;
        env.setAttribute('role', 'slider');
        env.setAttribute('aria-label', 'Spectrum slice time');
        env.setAttribute('aria-valuemin', c.times[0].toFixed(3));
        env.setAttribute('aria-valuemax', c.times[n - 1].toFixed(3));
        const aria = () => {
            const sl = sliceAt(c, wrap.sliceTime);
            if (!sl) return;
            env.setAttribute('aria-valuenow', sl.time.toFixed(3));
            env.setAttribute('aria-valuetext', `${sl.time.toFixed(3)} s`);
        };
        aria();
        env.addEventListener('keydown', (e) => {
            const i = sliceAt(c, wrap.sliceTime)?.index ?? 0;
            const step = e.shiftKey ? 10 : 1;
            const to = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? i - step
                : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? i + step
                : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
            if (to == null) return;
            e.preventDefault();
            e.stopPropagation();   // arrows/Home/End also move the player
            choose(c.times[Math.max(0, Math.min(n - 1, to))]);
        });
        env.style.cursor = 'ew-resize';
        env.title = 'Click, drag or arrow keys: spectrum slice at this time';
        const pick = (e: PointerEvent) => choose(timeAtX(c, e.clientX, env.getBoundingClientRect()));
        env.addEventListener('pointerdown', (e) => {
            env.setPointerCapture(e.pointerId);
            pick(e);
            const move = (ev: PointerEvent) => pick(ev);
            const up = () => { env.removeEventListener('pointermove', move); env.removeEventListener('pointerup', up); env.removeEventListener('pointercancel', up); };
            env.addEventListener('pointermove', move);
            env.addEventListener('pointerup', up);
            env.addEventListener('pointercancel', up);
        });
    }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(draw) : null;
    ro?.observe(wrap);
    wrap.destroy = () => ro?.disconnect();
    requestAnimationFrame(draw);
    return wrap;
}
