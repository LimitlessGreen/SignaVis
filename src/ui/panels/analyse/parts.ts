// parts.ts — controls the pages Analyse, Soundscape and Deliver share

import { h } from '../../charts/chart.ts';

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
