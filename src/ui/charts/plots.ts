// ui/charts/plots.ts — histogram, boxes per species, columns, lines, day × hour picture

import type { DayHour, Histogram, Summary } from '../../app/lite/calls-analysis.ts';
import { Chart, h, legend, linear, num, s, seriesVar, xAxis, yAxis, type Series, type TipRow } from './chart.ts';

/** Column with a rounded top, standing on the baseline. */
const column = (x: number, y: number, w: number, base: number) => {
    const r = Math.min(4, w / 2, Math.max(0, base - y));
    return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`;
};

// ── Histogram ─────────────────────────────────────────────────────────

export interface HistData { hist: Histogram | null; xTitle: string; digits: number; median: number | null; slot: number }

export class HistogramChart extends Chart<HistData> {
    constructor() { super('chart-hist', 'Histogram'); }
    protected draw(d: HistData, w: number, ht: number) {
        if (!d.hist) return [h('div', 'chart-empty', 'No values yet.')];
        const { lo, width, bins } = d.hist;
        const box = { l: 46, r: w - 20, t: 22, b: ht - 34 };
        const svg = s('svg', { width: w, height: ht });
        const top = Math.max(...bins), y = linear(0, top, box.b, box.t, Math.min(top, ht / 55)), x = linear(lo, lo + width * bins.length, box.l, box.r, w / 90, false);
        yAxis(svg, y, box, 'Calls');
        bins.forEach((n, i) => {
            const a = x.at(lo + i * width), b = x.at(lo + (i + 1) * width);
            const g = s('g', { class: 'mark' });
            if (n) g.append(s('path', { d: column(a + 1, y.at(n), Math.max(1, b - a - 2), box.b), fill: seriesVar(d.slot || 1) }));
            g.append(s('rect', { class: 'hit', x: a, y: box.t, width: b - a, height: box.b - box.t }));
            g.onpointermove = () => this.showTip(b, y.at(n), '', [{ value: num(n), label: n === 1 ? 'call' : 'calls' }, { value: '', label: `${(lo + i * width).toFixed(d.digits)} – ${(lo + (i + 1) * width).toFixed(d.digits)}` }]);
            svg.append(g);
        });
        xAxis(svg, x, box, d.xTitle);
        if (d.median != null) {
            const px = x.at(d.median), right = px > box.r - 110;
            svg.append(s('line', { class: 'ref', x1: px, x2: px, y1: box.t, y2: box.b }), s('text', { class: 'ref-label', x: px + (right ? 4 : -4), y: box.t - 8, 'text-anchor': right ? 'end' : 'start' }, `median ${d.median.toFixed(d.digits)}`));
        }
        return [svg];
    }
}

// ── Boxes per species ─────────────────────────────────────────────────

export interface BoxData { rows: { name: string; s: Summary | null; slot: number }[]; xTitle: string; digits: number }

/** Median, quartiles, whiskers to the last value within 1.5 IQR (here: from the summary, clipped to min / max). */
export class BoxChart extends Chart<BoxData> {
    constructor() { super('chart-box', 'Distribution per species'); }
    protected draw(d: BoxData, w: number, ht: number) {
        const rows = d.rows.filter((r) => r.s);
        if (!rows.length) return [h('div', 'chart-empty', 'No values yet.')];
        const nameW = Math.min(150, w * 0.32), rowH = 24;
        const H = Math.max(ht, rows.length * rowH + 44);
        const box = { l: nameW + 8, r: w - 14, t: 8, b: H - 34 };
        const svg = s('svg', { width: w, height: H });
        const x = linear(Math.min(...rows.map((r) => r.s!.min)), Math.max(...rows.map((r) => r.s!.max)), box.l, box.r, (box.r - box.l) / 80);
        for (const v of x.ticks) svg.append(s('line', { class: 'grid', x1: x.at(v), x2: x.at(v), y1: box.t, y2: box.b }));
        xAxis(svg, x, box, d.xTitle);
        rows.forEach((r, i) => {
            const q = r.s!, cy = box.t + (i + 0.5) * rowH, col = seriesVar(r.slot || 1);
            const lo = Math.max(q.min, q.q1 - 1.5 * (q.q3 - q.q1)), hi = Math.min(q.max, q.q3 + 1.5 * (q.q3 - q.q1));
            const g = s('g', { class: 'mark' });
            const label = s('text', { class: 'name', x: nameW, y: cy + 4, 'text-anchor': 'end' }, r.name.length > 24 ? `${r.name.slice(0, 23)}…` : r.name);
            g.append(label, s('line', { x1: x.at(lo), x2: x.at(hi), y1: cy, y2: cy, stroke: col, 'stroke-width': 2, 'stroke-linecap': 'round' }),
                s('rect', { x: x.at(q.q1), y: cy - 6, width: Math.max(2, x.at(q.q3) - x.at(q.q1)), height: 12, rx: 3, fill: col }),
                s('rect', { x: x.at(q.median) - 1.5, y: cy - 8, width: 3, height: 16, fill: 'var(--color-text-primary)', stroke: 'var(--viz-surface)' }),
                s('rect', { class: 'hit', x: 0, y: cy - rowH / 2, width: w, height: rowH }));
            const f = (v: number) => v.toFixed(d.digits);
            g.onpointermove = () => this.showTip(x.at(q.q3), cy, r.name, [{ value: f(q.median), label: 'median' }, { value: `${f(q.q1)} – ${f(q.q3)}`, label: 'middle half' }, { value: `${f(q.min)} – ${f(q.max)}`, label: 'all' }, { value: num(q.n), label: q.n === 1 ? 'call' : 'calls' }]);
            svg.append(g);
        });
        const scroll = h('div', 'chart-scroll');
        scroll.append(svg);
        return [scroll];
    }
}

// ── Columns or lines over categories (hours, days, sites) ─────────────

export interface CategoryData {
    keys: string[];
    label: (key: string) => string;
    series: (Series & { values: (number | null)[] })[];
    yTitle: string;
    /** Columns (one series, from 0), lines (time) or points (places, values that do not start at 0). */
    as: 'columns' | 'lines' | 'points';
    /** More lines of the tooltip for a key. */
    more?: (i: number) => TipRow[];
    /** Smallest top of the scale. */
    digits?: number;
    /** Scale starts at the lowest value instead of 0 (levels, indices). */
    free?: boolean;
    /** The key's columns are shaded (night). */
    shade?: (key: string) => boolean;
}

export class CategoryChart extends Chart<CategoryData> {
    onPick: ((i: number) => void) | null = null;
    constructor(label: string) { super('chart-cat', label); }
    protected draw(d: CategoryData, w: number, ht: number) {
        const all = d.series.flatMap((x) => x.values).filter((v): v is number => v != null && Number.isFinite(v));
        if (!all.length) return [h('div', 'chart-empty', 'Nothing here yet.')];
        const leg = legend(d.series);
        const box = { l: 46, r: w - 10, t: leg.childElementCount ? 40 : 22, b: ht - 22 };
        const svg = s('svg', { width: w, height: ht });
        const lo = Math.min(...all), hi = Math.max(...all);
        const y = linear(d.free ? lo : Math.min(0, lo), d.free ? hi : Math.max(hi, 0), box.b, box.t, ht / 45);
        const slot = (box.r - box.l) / d.keys.length, cx = (i: number) => box.l + (i + 0.5) * slot;
        if (d.shade) d.keys.forEach((k, i) => { if (d.shade!(k)) svg.append(s('rect', { class: 'shade', x: box.l + i * slot, y: box.t, width: slot + 0.5, height: box.b - box.t })); });
        yAxis(svg, y, box, d.yTitle);
        const base = y.at(Math.max(y.lo, Math.min(0, y.hi)));
        if (d.as === 'columns') {
            const bw = Math.min(24, Math.max(1, slot - 2));
            d.series[0]?.values.forEach((v, i) => {
                if (v) svg.append(s('path', { class: 'mark-i', 'data-i': i, d: column(cx(i) - bw / 2, y.at(v), bw, base), fill: seriesVar(d.series[0].slot || 1) }));
            });
        } else if (d.as === 'points') {
            for (const x of d.series) x.values.forEach((v, i) => { if (v != null && Number.isFinite(v)) svg.append(s('circle', { cx: cx(i), cy: y.at(v), r: 5, fill: seriesVar(x.slot || 1), stroke: 'var(--viz-surface)', 'stroke-width': 2 })); });
        } else {
            for (const x of d.series) {
                let path = '', open = false;
                x.values.forEach((v, i) => {
                    if (v == null || !Number.isFinite(v)) { open = false; return; }
                    path += `${open ? 'L' : 'M'}${cx(i).toFixed(1)},${y.at(v).toFixed(1)}`;
                    // a value alone between gaps would be invisible as a line
                    if (!open && (x.values[i + 1] == null)) svg.append(s('circle', { cx: cx(i), cy: y.at(v), r: 3, fill: seriesVar(x.slot || 1) }));
                    open = true;
                });
                svg.append(s('path', { d: path, fill: 'none', stroke: seriesVar(x.slot || 1), 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
            }
        }
        svg.append(s('line', { class: 'axis', x1: box.l, x2: box.r, y1: box.b + 0.5, y2: box.b + 0.5 }));
        // as many names as fit
        const widest = Math.max(...d.keys.map((k) => d.label(k).length)) * 6.2 + 12;
        const every = Math.max(1, Math.ceil(widest / slot));
        d.keys.forEach((k, i) => { if (i % every === 0) svg.append(s('text', { class: 'tick', x: cx(i), y: box.b + 14, 'text-anchor': 'middle' }, d.label(k))); });
        const cross = s('line', { class: 'cross', y1: box.t, y2: box.b, visibility: 'hidden' });
        const hit = s('rect', { class: 'hit', x: box.l, y: box.t, width: Math.max(0, box.r - box.l), height: Math.max(0, box.b - box.t) });
        const at = (e: MouseEvent) => Math.min(d.keys.length - 1, Math.max(0, Math.floor((e.clientX - this.el.getBoundingClientRect().left - box.l) / slot)));
        hit.onpointermove = (e) => {
            const i = at(e);
            if (d.as !== 'columns') { cross.setAttribute('x1', String(cx(i))); cross.setAttribute('x2', String(cx(i))); cross.setAttribute('visibility', 'visible'); }
            for (const m of svg.querySelectorAll('.mark-i')) m.classList.toggle('is-hover', m.getAttribute('data-i') === String(i));
            const v0 = d.series.map((x) => x.values[i]).find((v) => v != null);
            this.showTip(cx(i), v0 == null ? box.b - 20 : y.at(v0), d.label(d.keys[i]) || d.keys[i],
                [...d.series.map((x) => ({ value: x.values[i] == null ? '–' : num(x.values[i]!, d.digits), label: d.series.length > 1 ? x.name : d.yTitle.toLowerCase(), slot: d.series.length > 1 ? x.slot || 1 : undefined })), ...(d.more?.(i) ?? [])]);
        };
        hit.onpointerleave = () => { cross.setAttribute('visibility', 'hidden'); for (const m of svg.querySelectorAll('.is-hover')) m.classList.remove('is-hover'); };
        hit.onclick = (e) => this.onPick?.(at(e));
        if (this.onPick) hit.style.cursor = 'pointer';
        svg.append(cross, hit);
        return [svg, leg];
    }
}

// ── Day × hour ────────────────────────────────────────────────────────

export interface DayHourData { d: DayHour; unit: string }

export class DayHourChart extends Chart<DayHourData> {
    constructor() { super('chart-dayhour', 'Activity by day and hour'); }
    protected draw({ d, unit }: DayHourData, w: number, ht: number) {
        if (!d.cells.length) return [h('div', 'chart-empty', 'No recordings with a start time.')];
        const box = { l: 30, r: w - 10, t: 8, b: ht - 38 };
        const svg = s('svg', { width: w, height: ht });
        const cw = (box.r - box.l) / d.days.length, ch = (box.b - box.t) / 24;
        const gx = cw > 4 ? 1 : 0, gy = ch > 4 ? 1 : 0;
        for (const [i, hour, rate, calls, hours] of d.cells) {
            const c = s('rect', { class: 'cell', x: box.l + i * cw, y: box.t + hour * ch, width: Math.max(0.6, cw - gx), height: Math.max(0.6, ch - gy) });
            // square root: single calls stay visible next to a chorus
            const p = d.max ? Math.sqrt(rate / d.max) * 100 : 0;
            c.style.fill = rate ? `color-mix(in oklab, var(--viz-seq-hi) ${Math.max(12, p).toFixed(0)}%, var(--viz-seq-lo))` : 'var(--viz-none)';
            c.onpointermove = () => this.showTip(box.l + (i + 1) * cw, box.t + (hour + 0.5) * ch, `${d.days[i]} · ${String(hour).padStart(2, '0')}:00`, [{ value: num(rate), label: unit }, { value: num(calls), label: calls === 1 ? 'call' : 'calls' }, { value: `${num(hours * 60)} min`, label: 'recorded' }]);
            svg.append(c);
        }
        for (const hr of [0, 6, 12, 18]) svg.append(s('text', { class: 'tick', x: box.l - 6, y: box.t + hr * ch + 9, 'text-anchor': 'end' }, String(hr).padStart(2, '0')));
        const every = Math.max(1, Math.ceil(74 / cw));
        d.days.forEach((day, i) => { if (i % every === 0 && box.l + i * cw + 62 < box.r + 8) svg.append(s('text', { class: 'tick', x: box.l + i * cw, y: box.b + 14 }, day)); });
        const key = h('div', 'chart-scale');
        key.append(h('span', '', '0'), h('i'), h('span', '', `${num(d.max)} ${unit}`), h('i', 'none'), h('span', '', 'recorded, no call'));
        return [svg, key];
    }
}
