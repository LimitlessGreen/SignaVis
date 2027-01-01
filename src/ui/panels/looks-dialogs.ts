// looks-dialogs.ts — dialogs of page Analyse and Review (Lite): group similar calls, name calls
// by the own labels, give a group a name

import ModalManager from '../components/modal/modal-manager.ts';
import { CUTS, cleanMinSize, rangeWarning, type GroupChoice, type NameChoice, type Teacher } from '../../app/lite/looks.ts';
import { h, num } from '../charts/chart.ts';

const p = (t: string, cls = 'app-dialog-text') => h('p', cls, t);

/** Dialog with a form; `read` gives the result of a button. */
function ask<T>(title: string, body: HTMLElement[], buttons: { label: string; read: () => T | null; disabled?: boolean; plain?: boolean }[], opened?: (press: (i: number) => void) => void): Promise<T | null> {
    return new Promise((resolve) => {
        const backdrop = h('div', 'app-modal-backdrop app-dialog-backdrop'), dialog = h('div', 'app-modal app-dialog imp-dialog');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-label', title);
        const actions = h('div', 'app-modal-actions');
        let done = false;
        const finish = (v: T | null) => { if (done) return; done = true; manager.close(); manager.dispose(); backdrop.remove(); resolve(v); };
        const press = (i: number) => { const v = buttons[i].read(); if (v != null) finish(v); };
        const cancel = h('button', 'tb-btn', 'Cancel');
        cancel.type = 'button'; cancel.onclick = () => finish(null);
        actions.append(...buttons.map((b, i) => {
            const e = h('button', `tb-btn${b.plain ? '' : ' app-dialog-ok'}`, b.label);
            e.type = 'button'; e.disabled = !!b.disabled; e.onclick = () => press(i);
            return e;
        }), cancel);
        dialog.append(h('h3', 'modal-title', title), ...body, actions);
        backdrop.append(dialog);
        const manager = new ModalManager({ backdrop, dialog, onClose: () => finish(null) } as any);
        document.body.append(backdrop);
        manager.open();
        opened?.(press);
    });
}

/** Radio buttons with an explanation each. */
function choice(name: string, options: { value: string; label: string; hint: string }[], value: string, on: (v: string) => void) {
    const f = h('fieldset', `imp-kind looks-kind`);
    for (const o of options) {
        const l = h('label'), r = h('input'), text = h('span');
        r.type = 'radio'; r.name = name; r.value = o.value; r.checked = o.value === value;
        r.onchange = () => on(o.value);
        text.append(h('b', '', o.label), h('small', '', o.hint));
        l.append(r, text); f.append(l);
    }
    return f;
}

export interface CallsToSort { /** "Energy detector: Boat, score from 0.50" */ from: string; n: number; /** Share with a frequency range. */ ranges: number }

export function openGroupDialog(c: CallsToSort, last: GroupChoice): Promise<GroupChoice | null> {
    const v = { ...last };
    const warn = rangeWarning(c.ranges);
    const form = h('div', 'imp-form');
    const size = h('input', 'input'), row = h('label', 'jobs-run-row');
    size.type = 'number'; size.min = '2'; size.max = '1000'; size.value = String(v.minSize);
    size.onchange = () => { size.value = String(cleanMinSize(size.value)); };
    row.append(h('span', '', 'Calls in the smallest group'), size);
    form.append(choice('looks-cut', CUTS.map((x) => ({ value: String(x.cut), label: x.label, hint: x.hint })), String(CUTS.find((x) => x.cut === v.cut)?.cut ?? 0.65), (x) => { v.cut = Number(x); }), row);
    return ask('Group similar calls', [
        p(`${num(c.n)} call${c.n === 1 ? '' : 's'} from ${c.from}. Calls that look alike in the spectrogram (shape, pitch, length) come together, whatever recording they are from.`),
        ...(warn ? [p(warn, 'app-modal-hint looks-warn')] : []), form,
        p('The groups appear in Review. Listen to a few calls, give the group a name and accept it as a whole; strays can be moved to another group.', 'app-modal-hint'),
    ], [{ label: 'Group', disabled: c.n < 2, read: () => ({ cut: v.cut, minSize: cleanMinSize(size.value) }) }]);
}

export function openNameDialog(c: CallsToSort, taught: Teacher[], name: (cls: string) => string, last: NameChoice): Promise<NameChoice | null> {
    const warn = rangeWarning(c.ranges);
    const total = taught.reduce((s, t) => s + t.n, 0);
    const few = taught.filter((t) => t.n < 5).length;
    const list = h('ul', 'imp-names looks-taught');
    list.append(...taught.slice(0, 60).map((t) => {
        const li = h('li', t.n < 5 ? 'is-few' : '');
        li.append(h('span', '', name(t.cls)), h('em', 'is-plain', `${num(t.recordings)} recording${t.recordings === 1 ? '' : 's'}`), h('b', '', num(t.n)));
        return li;
    }));
    const row = h('label', 'ana-range looks-min'), r = h('input'), v = h('b', '', last.minScore.toFixed(2));
    r.type = 'range'; r.min = '0'; r.max = '0.9'; r.step = '0.05'; r.value = String(last.minScore);
    r.oninput = () => { v.textContent = Number(r.value).toFixed(2); };
    row.append(h('span', '', 'Name from a score of'), r, v);
    return ask('Name calls by my labels', [
        p(`${num(c.n)} call${c.n === 1 ? '' : 's'} from ${c.from}. Each gets the name of the labels it looks most like; what looks like none of them stays without a name. Calls that have a label are left out.`),
        ...(warn ? [p(warn, 'app-modal-hint looks-warn')] : []),
        p(total ? `Learns from your ${num(total)} label${total === 1 ? '' : 's'} in this project:` : 'There are no labels in this project yet. Label some calls of every species first, or group the calls and name the groups.'),
        ...(total ? [list] : []),
        ...(few ? [p(`${few === 1 ? 'One name has' : `${num(few)} names have`} fewer than 5 labels: these will rarely be recognised.`, 'app-modal-hint')] : []),
        row,
        p('Label some of the false finds too, as “Noise”: then noise is told apart from your species. In our test with 48 bird species, 85 of 100 names with a score from 0.5 on were right. How your own labels do is checked too and shown in Review.', 'app-modal-hint'),
    ], [{ label: 'Name calls', disabled: !total || !c.n, read: () => ({ minScore: Number(r.value) }) }]);
}

export interface NameAsk {
    title: string;
    text: string;
    /** Names the run has already: one click joins them. */
    names: string[];
    value: string;
    /** Class the name in `value` stands for: kept as long as the text stays. */
    cls?: string;
    /** Open calls that can be accepted along with the name (0 = not offered). */
    accept: number;
    search: (o: { initialValue: string; placeholder: string; onSelect: (s: any) => void }) => { el: HTMLElement; input: HTMLInputElement; setValue(v: string): void; destroy(): void };
    display: (cls: string) => string;
}
export interface Named { name: string; accept: boolean }

/** Name for a group or for moved calls: species search, free text, or a name of the run. */
export async function openNameAsk(o: NameAsk): Promise<Named | null> {
    let picked: { text: string; cls: string } | null = o.cls ? { text: o.value, cls: o.cls } : null;
    const w = o.search({ initialValue: o.value, placeholder: 'Species or any name…', onSelect: (s) => {
        const text = String(s?.name || '').trim();
        // Enter in the field gives the plain text once more: the species chosen before stays
        if (s?.scientificName || picked?.text !== text) picked = { text, cls: String(s?.scientificName || text).trim() };
    } });
    const read = (accept: boolean) => () => {
        const text = w.input.value.trim();
        const name = picked && picked.text === text ? picked.cls : text;
        if (!name) { w.input.focus(); return null; }
        return { name, accept };
    };
    const quick = h('div', 'looks-names');
    try {
        return await ask<Named>(o.title, [p(o.text), w.el, ...(o.names.length ? [quick] : [])], [
            ...(o.accept ? [{ label: `Name and accept ${num(o.accept)}`, read: read(true) }] : []),
            { label: o.accept ? 'Only name' : 'Move', read: read(false), plain: !!o.accept },
        ], (press) => {
            for (const n of o.names) {
                const b = h('button', 'looks-name', o.display(n));
                b.type = 'button'; b.title = n;
                b.onclick = () => { picked = { text: o.display(n), cls: n }; w.setValue(picked.text); if (!o.accept) press(0); };
                quick.append(b);
            }
            // first Enter takes the suggestion, the next one the dialog's button
            w.el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && picked && picked.text === w.input.value.trim()) { e.preventDefault(); e.stopPropagation(); press(0); } }, true);
            setTimeout(() => { w.input.focus(); w.input.select(); });
        });
    } finally { w.destroy(); }
}
