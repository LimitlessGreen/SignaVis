// parts.ts — controls the pages Analyse, Soundscape and Deliver share

import { h, type Chart, type Series } from '../../charts/chart.ts';
import { svgText, svgToPng } from '../../charts/figure.ts';
import { showContextMenu } from '../../components/context-menu/context-menu.ts';

export const select = (cls: string, label: string, options: [string, string][], value: string, on: (v: string) => void) => {
    const e = h('select', cls);
    e.setAttribute('aria-label', label);
    for (const [v, t] of options) e.append(new Option(t, v));
    e.value = value;
    e.onchange = () => on(e.value);
    return e;
};
export const button = (text: string, on: () => void, cls = 'ana-btn', title = '') => {
    const b = h('button', cls, text);
    b.type = 'button';
    if (title) b.title = title;
    b.onclick = on;
    return b;
};

/** Row with a name in front of its control(s). */
export const field = (label: string, ...controls: (HTMLElement | string)[]) => {
    const l = h('label', 'ana-field');
    l.append(h('span', '', label), ...controls);
    return l;
};

export const input = (type: 'number' | 'text', value: string, on: (v: string) => void, attrs: Partial<HTMLInputElement> = {}) => {
    const i = h('input', 'ana-select');
    i.type = type;
    Object.assign(i, attrs);
    i.value = value;
    i.onchange = () => on(i.value);
    return i;
};

export const check = (label: string, value: boolean, on: (v: boolean) => void, title = '') => {
    const l = h('label', 'ana-check'), i = h('input');
    i.type = 'checkbox'; i.checked = value;
    i.onchange = () => on(i.checked);
    l.title = title;
    l.append(i, label);
    return l;
};

/** One drawn chart to save: `keys` are the series named beside it. */
export interface Figure { chart: Chart<any>; name: string; keys?: Series[] }
export type SaveFile = (name: string, data: string | Blob, mime?: string) => Promise<unknown>;

export async function saveFigure(f: Figure, as: 'svg' | 'png', save: SaveFile) {
    const svg = f.chart.figure(f.keys);
    if (!svg) return;
    if (as === 'svg') await save(`${f.name}.svg`, svgText(svg), 'image/svg+xml');
    else await save(`${f.name}.png`, await svgToPng(svg), 'image/png');
}

/** The entries to save a figure, for a menu. */
export const figureItems = (f: Figure, save: SaveFile) => [
    { label: 'Save as picture', hint: 'PNG', action: () => void saveFigure(f, 'png', save) },
    { label: 'Save as drawing', hint: 'SVG', action: () => void saveFigure(f, 'svg', save) },
];

/** Button "Figure ▾" and the right button on the chart. */
export function figureMenu(host: HTMLElement, figure: () => Figure, save: SaveFile): HTMLButtonElement {
    const open = (x: number, y: number) => showContextMenu({ x, y, items: figureItems(figure(), save) } as any);
    host.addEventListener('contextmenu', (e) => { e.preventDefault(); open(e.clientX, e.clientY); });
    const b = button('Figure ▾', () => { const r = b.getBoundingClientRect(); open(r.left, r.bottom + 2); }, 'ana-btn ana-btn--fig');
    return b;
}
