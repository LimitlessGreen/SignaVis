// ui/charts/picture.ts — long-term spectrum: groups of pieces (time, hour, day, site) × frequency

import type { Picture } from '../../app/lite/soundscape.ts';
import { heatLut } from '../../domain/catalog/thumb-grid.ts';
import { Chart, h, linear, s, yAxis } from './chart.ts';

export interface PictureData {
    p: Picture;
    /** Name of a column on the axis / in the tooltip. */
    label: (i: number) => string; full: (i: number) => string;
    limits: [number, number]; unit: string;
}

export class PictureChart extends Chart<PictureData> {
    onPick: ((col: number) => void) | null = null;
    #lut = heatLut();
    constructor() { super('chart-picture', 'Long-term spectrum'); }
    protected draw(d: PictureData, w: number, ht: number) {
        const { p } = d;
        if (!p.cols) return [h('div', 'chart-empty', 'Nothing here yet.')];
        const box = { l: 46, r: w - 64, t: 22, b: ht - 22 };
        const [lo, hi] = d.limits;
        const img = new ImageData(p.cols, p.bands);
        const px = new Uint32Array(img.data.buffer);
        for (let x = 0; x < p.cols; x++) for (let b = 0; b < p.bands; b++) {
            const v = p.data[x * p.bands + b];
            if (Number.isFinite(v)) px[(p.bands - 1 - b) * p.cols + x] = this.#color((v - lo) / (hi - lo));
        }
        const c = h('canvas', 'chart-image');
        c.width = p.cols; c.height = p.bands;
        c.getContext('2d')!.putImageData(img, 0, 0);
        Object.assign(c.style, { inset: 'auto', left: `${box.l}px`, top: `${box.t}px`, width: `${box.r - box.l}px`, height: `${box.b - box.t}px` });
        const svg = s('svg', { width: w, height: ht });
        const y = linear(0, p.top, box.b, box.t, ht / 50, false);
        yAxis(svg, y, box, 'Frequency (Hz)');
        const cw = (box.r - box.l) / p.cols;
        const widest = Math.max(...Array.from({ length: Math.min(p.cols, 40) }, (_, i) => d.label(Math.floor((i * p.cols) / Math.min(p.cols, 40))).length)) * 6.4 + 14;
        const every = Math.max(1, Math.ceil(widest / cw));
        for (let i = 0; i < p.cols; i += every) {
            const at = box.l + (cw > widest ? (i + 0.5) * cw : i * cw);
            if (at + (cw > widest ? 0 : widest - 14) <= box.r + 4) svg.append(s('text', { class: 'tick', x: at, y: box.b + 14, 'text-anchor': cw > widest ? 'middle' : 'start' }, d.label(i)));
        }
        // colour scale
        const bar = h('canvas', 'chart-image');
        bar.width = 1; bar.height = 64;
        const g = bar.getContext('2d')!, col = g.createImageData(1, 64), cp = new Uint32Array(col.data.buffer);
        for (let i = 0; i < 64; i++) cp[63 - i] = this.#color(i / 63);
        g.putImageData(col, 0, 0);
        Object.assign(bar.style, { inset: 'auto', left: `${box.r + 12}px`, top: `${box.t}px`, width: '8px', height: `${box.b - box.t}px` });
        svg.append(s('text', { class: 'tick', x: box.r + 26, y: box.t + 9 }, hi.toFixed(0)), s('text', { class: 'tick', x: box.r + 26, y: box.b }, lo.toFixed(0)), s('text', { class: 'tick', x: box.r + 10, y: box.t - 8 }, d.unit));
        const top = s('svg', { width: w, height: ht, class: 'chart-top' });
        const mark = s('rect', { class: 'col-mark', y: box.t, height: box.b - box.t, width: Math.max(1, cw), visibility: 'hidden' });
        const hit = s('rect', { class: 'hit', x: box.l, y: box.t, width: Math.max(0, box.r - box.l), height: Math.max(0, box.b - box.t) });
        const at = (e: MouseEvent) => {
            const r = this.el.getBoundingClientRect();
            return { x: Math.min(p.cols - 1, Math.max(0, Math.floor((e.clientX - r.left - box.l) / cw))), b: Math.min(p.bands - 1, Math.max(0, Math.floor(((box.b - (e.clientY - r.top)) / (box.b - box.t)) * p.bands))) };
        };
        hit.onpointermove = (e) => {
            const a = at(e), v = p.data[a.x * p.bands + a.b];
            mark.setAttribute('x', String(box.l + a.x * cw)); mark.setAttribute('visibility', 'visible');
            this.showTip(box.l + (a.x + 1) * cw, e.clientY - this.el.getBoundingClientRect().top, d.full(a.x),
                [{ value: Number.isFinite(v) ? `${v.toFixed(1)} dB` : '–', label: `at ${(((a.b + 0.5) / p.bands) * p.top / 1000).toFixed(1)} kHz` }]);
        };
        hit.onpointerleave = () => mark.setAttribute('visibility', 'hidden');
        hit.onclick = (e) => this.onPick?.(at(e).x);
        top.append(mark, hit);
        return [c, bar, svg, top];
    }

    #color(v: number) {
        const k = Math.min(255, Math.max(0, Math.round(v * 255)));
        const l = this.#lut;
        return (255 << 24) | (l[k * 3 + 2] << 16) | (l[k * 3 + 1] << 8) | l[k * 3];
    }
}
