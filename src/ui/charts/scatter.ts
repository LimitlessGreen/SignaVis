// ui/charts/scatter.ts — points on a canvas (many calls), nearest one under the pointer, a frame selects

import { Chart, h, linear, num, s, xAxis, yAxis, type Scale } from './chart.ts';

export interface ScatterData {
    /** x, y and series slot (0 = grey) per point; NaN = not drawn. */
    x: ArrayLike<number>; y: ArrayLike<number>; slot: ArrayLike<number>;
    xTitle: string; yTitle: string;
    selected: Set<number>;
    /** Lines of the tooltip. */
    describe: (i: number) => { title: string; sub: string };
}

const R = 4, HIT = 24;

export class Scatter extends Chart<ScatterData> {
    onPick: ((i: number, open: boolean) => void) | null = null;
    /** Points inside a frame drawn with the pointer (empty = nothing framed). */
    onFrame: ((points: number[]) => void) | null = null;
    #x!: Scale; #y!: Scale;
    #drag: { x: number; y: number } | null = null;

    constructor() { super('chart-scatter', 'Scatter plot of calls'); }

    protected draw(d: ScatterData, w: number, ht: number) {
        const box = { l: 46, r: w - 20, t: 22, b: ht - 34 };
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, n = 0;
        for (let i = 0; i < d.x.length; i++) {
            if (!Number.isFinite(d.x[i]) || !Number.isFinite(d.y[i])) continue;
            n++;
            x0 = Math.min(x0, d.x[i]); x1 = Math.max(x1, d.x[i]); y0 = Math.min(y0, d.y[i]); y1 = Math.max(y1, d.y[i]);
        }
        if (!n) return [h('div', 'chart-empty', 'No values for these two measurements yet.')];
        const x = (this.#x = linear(x0, x1, box.l, box.r, w / 90)), y = (this.#y = linear(y0, y1, box.b, box.t, ht / 55));
        const svg = s('svg', { width: w, height: ht });
        yAxis(svg, y, box, d.yTitle);
        xAxis(svg, x, box, d.xTitle);
        const c = h('canvas');
        const k = window.devicePixelRatio || 1;
        c.width = w * k; c.height = ht * k;
        const g = c.getContext('2d')!;
        g.scale(k, k);
        const color = [this.css('--viz-rest'), this.css('--viz-1'), this.css('--viz-2'), this.css('--viz-3')];
        const ring = this.css('--viz-surface');
        // many points: small and translucent, the ring would swallow them
        const dense = n > 1500, r = dense ? 2.5 : R;
        const paint = (i: number, sel: boolean) => {
            const px = x.at(d.x[i]), py = y.at(d.y[i]);
            if (!Number.isFinite(px) || !Number.isFinite(py)) return;
            if (!dense || sel) { g.globalAlpha = 1; g.fillStyle = sel ? this.css('--color-text-primary') : ring; g.beginPath(); g.arc(px, py, r + (sel ? 2 : 1), 0, 7); g.fill(); }
            g.globalAlpha = sel ? 1 : dense ? 0.45 : 0.85;
            g.fillStyle = color[d.slot[i]] ?? color[0];
            g.beginPath(); g.arc(px, py, r, 0, 7); g.fill();
        };
        // grey first, so the chosen species stay on top
        for (let slot = 0; slot < 4; slot++) for (let i = 0; i < d.x.length; i++) if (d.slot[i] === slot && !d.selected.has(i)) paint(i, false);
        for (const i of d.selected) paint(i, true);
        const frame = h('div', 'chart-frame');
        frame.hidden = true;
        const hover = s('circle', { class: 'hover-ring', r: r + 3, visibility: 'hidden' });
        const top = s('svg', { width: w, height: ht, class: 'chart-top' });
        top.append(hover);
        const at = (e: PointerEvent | MouseEvent) => { const b = this.el.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
        top.onpointermove = (e) => {
            const p = at(e);
            if (this.#drag) {
                const a = this.#drag;
                Object.assign(frame.style, { left: `${Math.min(a.x, p.x)}px`, top: `${Math.min(a.y, p.y)}px`, width: `${Math.abs(p.x - a.x)}px`, height: `${Math.abs(p.y - a.y)}px` });
                frame.hidden = Math.hypot(p.x - a.x, p.y - a.y) < 4;
                return;
            }
            const i = this.#nearest(d, p.x, p.y);
            hover.setAttribute('visibility', i < 0 ? 'hidden' : 'visible');
            if (i < 0) { this.hideTip(); return; }
            const px = x.at(d.x[i]), py = y.at(d.y[i]);
            hover.setAttribute('cx', String(px)); hover.setAttribute('cy', String(py));
            const t = d.describe(i);
            this.showTip(px, py, t.title, [{ value: num(d.y[i]), label: d.yTitle }, { value: num(d.x[i]), label: d.xTitle }, { value: '', label: t.sub }]);
        };
        top.onpointerdown = (e) => { if (e.button === 0) { this.#drag = at(e); top.setPointerCapture(e.pointerId); this.hideTip(); } };
        top.onpointerup = (e) => {
            const a = this.#drag, p = at(e);
            this.#drag = null;
            if (!a) return;
            if (frame.hidden) { this.onPick?.(this.#nearest(d, p.x, p.y), false); return; }
            frame.hidden = true;
            const got: number[] = [];
            const [l, rr, t, b] = [Math.min(a.x, p.x), Math.max(a.x, p.x), Math.min(a.y, p.y), Math.max(a.y, p.y)];
            for (let i = 0; i < d.x.length; i++) { const px = x.at(d.x[i]), py = y.at(d.y[i]); if (px >= l && px <= rr && py >= t && py <= b) got.push(i); }
            this.onFrame?.(got);
        };
        top.ondblclick = (e) => { const p = at(e), i = this.#nearest(d, p.x, p.y); if (i >= 0) this.onPick?.(i, true); };
        return [svg, c, top, frame];
    }

    #nearest(d: ScatterData, px: number, py: number): number {
        let best = -1, dist = (HIT / 2) ** 2;
        for (let i = 0; i < d.x.length; i++) {
            const q = (this.#x.at(d.x[i]) - px) ** 2 + (this.#y.at(d.y[i]) - py) ** 2;
            if (q < dist || (q === dist && d.slot[i] > 0)) { dist = q; best = i; }
        }
        return best;
    }
}
