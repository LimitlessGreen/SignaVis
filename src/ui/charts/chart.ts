// ═══════════════════════════════════════════════════════════════════════
// ui/charts/chart.ts — what the charts of SignaVis Lite share
//
// A chart is an element that fills its host, draws again when its size, its
// data or the theme changes, and shows one tooltip. Colours come from CSS
// (styles/components/_charts.scss): three series at most, the rest is grey.
// ═══════════════════════════════════════════════════════════════════════

import { niceTicks } from '../../app/lite/calls-analysis.ts';
import { flatten } from './figure.ts';

export const SVG = 'http://www.w3.org/2000/svg';
type Attrs = Record<string, string | number | undefined>;

export function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs = {}, text?: string): SVGElementTagNameMap[K] {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, String(v));
    if (text != null) e.textContent = text;
    return e;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
}

/** 1284 → "1 284", 0.034 → "0.034", 12900 on an axis → "12.9k". */
export function num(v: number, digits?: number): string {
    if (!Number.isFinite(v)) return '–';
    if (digits != null) return v.toFixed(digits).replace(/\B(?=(\d{3})+(?!\d)(?<!\.\d*))/g, ' ');
    const a = Math.abs(v);
    return a >= 100 || Number.isInteger(v) ? Math.round(v).toLocaleString('en-US').replace(/,/g, ' ') : a >= 1 ? String(Number(v.toFixed(2))) : String(Number(v.toPrecision(2)));
}
export function tick(v: number, max: number): string {
    return max >= 10_000 && v ? `${Number((v / 1000).toPrecision(4))}k` : String(Number(v.toPrecision(6)));
}

/** Series colour (1–3) or the grey of the rest (0). */
export const seriesVar = (slot: number) => (slot >= 1 && slot <= 3 ? `var(--viz-${slot})` : 'var(--viz-rest)');

export type TipRow = { value: string; label?: string; slot?: number };

export abstract class Chart<D> {
    readonly el = h('div', 'chart');
    protected data: D | null = null;
    #tip = h('div', 'chart-tip');
    #frame = 0;
    #size = new ResizeObserver(() => this.redraw());
    #theme = new MutationObserver(() => this.redraw());

    constructor(cls: string, label: string) {
        this.el.classList.add(cls);
        this.el.setAttribute('role', 'img');
        this.el.setAttribute('aria-label', label);
        this.#tip.hidden = true;
        this.#size.observe(this.el);
        this.#theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        this.el.addEventListener('pointerleave', () => this.hideTip());
    }

    set(data: D) { this.data = data; this.redraw(); }
    /** Nothing to show or to save. */
    clear() { this.data = null; cancelAnimationFrame(this.#frame); this.el.replaceChildren(); }

    redraw() {
        cancelAnimationFrame(this.#frame);
        this.#frame = requestAnimationFrame(() => {
            const w = this.el.clientWidth, ht = this.el.clientHeight;
            if (!this.data || w < 40 || ht < 40) return;
            this.hideTip();
            this.el.replaceChildren(...this.draw(this.data, w, ht), this.#tip);
        });
    }

    /** Pixels of a canvas per CSS pixel; 0 = as the screen has them. */
    #sharp = 0;
    protected get pixels() { return this.#sharp || window.devicePixelRatio || 1; }

    /**
     * The chart as a drawing on white, as large as on screen (720 × 400 while its page is hidden).
     * `keys`: series named outside the chart, written above it.
     */
    figure(keys: Series[] = []): SVGSVGElement | null {
        if (!this.data) return null;
        const el = this.el, seen = el.clientWidth >= 200 && el.clientHeight >= 120;
        const w = seen ? el.clientWidth : 720;
        let ht = seen ? el.clientHeight : 400;
        // drawn beside the page, so nothing flickers and hidden charts can be laid out
        const stage = h('div'), host = h('div', `${el.className} is-figure`);
        Object.assign(stage.style, { position: 'fixed', left: '-20000px', top: '0', width: `${w}px` });
        if (keys.length) {
            const head = h('div', `${el.className} is-figure`);
            head.style.height = '24px';
            head.append(legend(keys, 1));
            stage.append(head);
        }
        stage.append(host);
        document.body.append(stage);
        this.#sharp = 4;
        this.#drawing = host;
        try {
            host.style.height = `${ht}px`;
            host.append(...this.draw(this.data, w, ht));
            if (host.querySelector('.chart-empty')) return null;
            // charts with a height of their own (rows) get it: nothing cut off, nothing empty
            const full = Math.max(0, ...[...host.querySelectorAll('svg')].map((x) => Number(x.getAttribute('height'))));
            if (full && full !== ht) {
                ht = full;
                host.style.height = `${ht}px`;
                host.replaceChildren(...this.draw(this.data, w, ht));
            }
            return flatten(stage, w, ht + (keys.length ? 24 : 0));
        } finally { this.#sharp = 0; this.#drawing = el; stage.remove(); this.redraw(); }
    }
    #drawing: HTMLElement = this.el;

    protected abstract draw(data: D, w: number, h: number): Element[];

    /** Tooltip next to a point of the chart; the value leads, the name follows. */
    protected showTip(x: number, y: number, title: string, rows: TipRow[]) {
        const t = this.#tip;
        t.replaceChildren(...(title ? [h('div', 'chart-tip-head', title)] : []), ...rows.map((r) => {
            const line = h('div', 'chart-tip-row');
            if (r.slot != null) { const k = h('i'); k.style.background = seriesVar(r.slot); line.append(k); }
            line.append(h('b', '', r.value), h('span', '', r.label ?? ''));
            return line;
        }));
        t.hidden = false;
        const w = this.el.clientWidth, ht = this.el.clientHeight;
        t.style.left = `${Math.max(2, x + 12 + t.offsetWidth > w ? x - 12 - t.offsetWidth : x + 12)}px`;
        t.style.top = `${Math.min(Math.max(2, y - t.offsetHeight / 2), Math.max(2, ht - t.offsetHeight - 2))}px`;
    }
    protected hideTip() { this.#tip.hidden = true; }

    /** Colour of a CSS variable, for canvases. */
    protected css(name: string) { return getComputedStyle(this.#drawing).getPropertyValue(name).trim() || '#888'; }
}

export interface Scale { lo: number; hi: number; ticks: number[]; at(v: number): number; back(px: number): number }

export function linear(lo: number, hi: number, from: number, to: number, about: number, nice = true): Scale {
    const t = nice ? niceTicks(lo, hi, about) : { ...niceTicks(lo, hi, about), lo, hi };
    const k = (to - from) / (t.hi - t.lo || 1);
    return { lo: t.lo, hi: t.hi, ticks: t.ticks.filter((v) => v >= t.lo - 1e-9 && v <= t.hi + 1e-9), at: (v) => from + (v - t.lo) * k, back: (px) => t.lo + (px - from) / k };
}

export interface Box { l: number; r: number; t: number; b: number }

/** Horizontal grid with numbers on the left. */
export function yAxis(g: SVGElement, y: Scale, box: Box, title = '') {
    for (const v of y.ticks) {
        const py = Math.round(y.at(v)) + 0.5;
        g.append(s('line', { class: 'grid', x1: box.l, x2: box.r, y1: py, y2: py }), s('text', { class: 'tick', x: box.l - 6, y: py + 3.5, 'text-anchor': 'end' }, tick(v, Math.max(Math.abs(y.lo), Math.abs(y.hi)))));
    }
    if (title) g.append(s('text', { class: 'axis-title', x: 2, y: box.t - 8 }, title));
}

export function xAxis(g: SVGElement, x: Scale, box: Box, title = '', label: (v: number) => string = (v) => tick(v, Math.max(Math.abs(x.lo), Math.abs(x.hi)))) {
    g.append(s('line', { class: 'axis', x1: box.l, x2: box.r, y1: box.b + 0.5, y2: box.b + 0.5 }));
    for (const v of x.ticks) g.append(s('text', { class: 'tick', x: x.at(v), y: box.b + 14, 'text-anchor': 'middle' }, label(v)));
    if (title) g.append(s('text', { class: 'axis-title', x: box.r, y: box.b + 28, 'text-anchor': 'end' }, title));
}

export interface Series { slot: number; name: string }

/** Legend of two or more series. */
export function legend(series: Series[], from = 2): HTMLElement {
    const el = h('div', 'chart-legend');
    if (series.length >= from) for (const x of series) { const k = h('i'); k.style.background = seriesVar(x.slot); const e = h('span'); e.append(k, x.name); el.append(e); }
    return el;
}
