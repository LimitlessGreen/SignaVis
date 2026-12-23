// ui/charts/figure.ts — a drawn chart as a picture for papers and slides: SVG with all styles written out, or PNG

import { s } from './chart.ts';

/** What lines keep, with the default of SVG. */
const LINE: Record<string, string> = { 'stroke-width': '1', 'stroke-dasharray': 'none', 'stroke-linecap': 'butt', 'stroke-linejoin': 'miter' };
/** Only for the pointer. */
const POINTER = '.hit, .cross, .hover-ring, .col-mark, .chart-top, .chart-tip, .chart-frame';
const FONT = 'Inter, "Helvetica Neue", Helvetica, Arial, sans-serif';

const seen = new Map<string, [string, number]>();
let pen: CanvasRenderingContext2D | null = null;
/** Any CSS colour as #rrggbb and opacity: programs that read SVG do not know color-mix() and oklab(). */
function plain(color: string): [string, number] {
    if (!color || color === 'none' || color === 'transparent') return ['none', 1];
    let got = seen.get(color);
    if (!got) {
        pen ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
        pen.clearRect(0, 0, 1, 1);
        pen.fillStyle = color;
        pen.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
        got = a ? [`#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`, Math.round((a / 255) * 100) / 100] : ['none', 1];
        seen.set(color, got);
    }
    return got;
}
function paint(to: SVGElement, as: 'fill' | 'stroke', color: string) {
    const [hex, alpha] = plain(color);
    if (as === 'fill' || hex !== 'none') to.setAttribute(as, hex);
    if (alpha < 1) to.setAttribute(`${as}-opacity`, String(alpha));
}

function textStyle(to: SVGElement, from: Element) {
    const c = getComputedStyle(from);
    paint(to, 'fill', from instanceof SVGElement ? c.fill : c.color);
    to.setAttribute('font-family', FONT);
    to.setAttribute('font-size', String(parseFloat(c.fontSize)));
    if (Number(c.fontWeight) > 400) to.setAttribute('font-weight', c.fontWeight);
}

/** Copy of an SVG node without classes and variables; null = nothing to see. */
function copy(from: Element): SVGElement | null {
    if (from.matches(POINTER) || from.getAttribute('visibility') === 'hidden') return null;
    const to = document.createElementNS(from.namespaceURI, from.tagName) as SVGElement;
    for (const a of from.attributes) if (!/^(class|style|data-.*|fill|stroke.*)$/.test(a.name)) to.setAttribute(a.name, a.value);
    if (from.tagName === 'text') {
        textStyle(to, from);
        to.textContent = from.textContent;
        return to;
    }
    if (from.tagName === 'g' || from.tagName === 'svg') {
        for (const c of from.children) { const x = copy(c); if (x) to.append(x); }
        return to.childElementCount ? to : null;
    }
    const c = getComputedStyle(from);
    paint(to, 'fill', c.fill);
    paint(to, 'stroke', c.stroke);
    if (to.hasAttribute('stroke')) for (const [k, usual] of Object.entries(LINE)) {
        const v = c.getPropertyValue(k).replace(/px/g, '');
        if (v && v !== usual) to.setAttribute(k, v);
    }
    return to;
}

/**
 * The content of `el` (as laid out now) as one SVG document. Canvases become embedded pictures,
 * the legends made of HTML become shapes and text.
 */
export function flatten(el: HTMLElement, w: number, ht: number): SVGSVGElement {
    const out = s('svg', { width: w, height: ht, viewBox: `0 0 ${w} ${ht}` });
    out.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    out.append(s('rect', { width: w, height: ht, fill: '#ffffff' }));
    const o = el.getBoundingClientRect();
    const r1 = (v: number) => Math.round(v * 10) / 10;
    const walk = (node: Node) => {
        if (node instanceof Text) {
            const text = node.data.trim();
            if (!text) return;
            const range = document.createRange();
            range.selectNodeContents(node);
            const r = range.getBoundingClientRect();
            const t = s('text', { x: r1(r.left - o.left), y: r1((r.top + r.bottom) / 2 - o.top + 4) }, text);
            textStyle(t, node.parentElement!);
            out.append(t);
            return;
        }
        if (!(node instanceof Element) || node.matches(POINTER)) return;
        const r = node.getBoundingClientRect();
        if (node instanceof SVGElement) {
            const g = copy(node), x = r1(r.left - o.left), y = r1(r.top - o.top);
            if (!g) return;
            const into = s('g', x || y ? { transform: `translate(${x} ${y})` } : {});
            into.append(...g.childNodes);
            out.append(into);
            return;
        }
        const at = { x: r1(r.left - o.left), y: r1(r.top - o.top), width: r1(r.width), height: r1(r.height) };
        if (node instanceof HTMLCanvasElement) { out.append(s('image', { ...at, href: enlarged(node, r.width, r.height), preserveAspectRatio: 'none' })); return; }
        if (node.tagName === 'I') {
            const c = getComputedStyle(node), ramp = c.backgroundImage !== 'none';
            // a colour ramp in small steps: gradients of SVG mix the colours differently
            const lo = c.getPropertyValue('--viz-seq-lo').trim(), hi = c.getPropertyValue('--viz-seq-hi').trim(), n = 24;
            const box = (a: object, color: string) => { const r = s('rect', { ...at, ...a }); paint(r, 'fill', color); out.append(r); };
            if (ramp) for (let i = 0; i < n; i++) box({ x: r1(at.x + (i * at.width) / n), width: r1(at.width / n + (i < n - 1 ? 0.5 : 0)) }, `color-mix(in oklab, ${hi} ${(i * 100) / (n - 1)}%, ${lo})`);
            else box({ rx: 2 }, c.backgroundColor);
            return;
        }
        for (const c of node.childNodes) walk(c);
    };
    for (const c of el.childNodes) walk(c);
    return out;
}

/** Pictures with few pixels (spectra) with hard edges in every program: blown up by whole steps first. */
function enlarged(c: HTMLCanvasElement, w: number, ht: number): string {
    const kx = Math.max(1, Math.ceil((w * 2) / c.width)), ky = Math.max(1, Math.ceil((ht * 2) / c.height));
    if (kx === 1 && ky === 1) return c.toDataURL('image/png');
    const big = document.createElement('canvas');
    big.width = c.width * kx; big.height = c.height * ky;
    const g = big.getContext('2d')!;
    g.imageSmoothingEnabled = false;
    g.drawImage(c, 0, 0, big.width, big.height);
    return big.toDataURL('image/png');
}

export const svgText = (svg: SVGSVGElement) => `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(svg)}\n`;

/** At least `width` pixels wide: 2000 px are 17 cm (two columns of a journal) at 300 dpi. */
export async function svgToPng(svg: SVGSVGElement, width = 2000): Promise<Blob> {
    const w = Number(svg.getAttribute('width')), ht = Number(svg.getAttribute('height'));
    const k = Math.max(2, width / w);
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(ht * k);
    const g = c.getContext('2d')!;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    const load = async (src: string) => { const i = new Image(); i.src = src; await i.decode(); return i; };
    // layer by layer: not every web view has embedded pictures ready when it draws an SVG
    let lines: Element[] = [];
    const flush = async () => {
        if (!lines.length) return;
        const layer = s('svg', { width: c.width, height: c.height, viewBox: `0 0 ${w} ${ht}` });
        layer.append(...lines);
        lines = [];
        const url = URL.createObjectURL(new Blob([svgText(layer)], { type: 'image/svg+xml' }));
        try { g.drawImage(await load(url), 0, 0, c.width, c.height); } finally { URL.revokeObjectURL(url); }
    };
    for (const e of svg.children) {
        if (e.tagName !== 'image') { lines.push(e.cloneNode(true) as Element); continue; }
        await flush();
        const n = (a: string) => Number(e.getAttribute(a)) * k;
        g.drawImage(await load(e.getAttribute('href')!), n('x'), n('y'), n('width'), n('height'));
    }
    await flush();
    return new Promise((done, fail) => c.toBlob((b) => (b ? done(b) : fail(new Error('The picture could not be made.'))), 'image/png'));
}
