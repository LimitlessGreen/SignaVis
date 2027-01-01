// deliver-view.ts — page "Deliver" (Lite): audio and tables out of the project
//
// - source:   whose calls, from which score on, which species
// - settings: a ready-made or kept recipe, then what, audio and file names
// - files:    what will be written (number, length, size, names), folder, start
// Everything is previewed from the catalog; the task runs in the queue.

import {
    NAME_FIELDS, RECIPES, cleanDeliver, exportBytes, fieldsFor, fromRecipe, jobOf, lengthText, parseKept, putKept, sizeText, whatOf,
    type DeliverSettings, type KeptDeliver,
} from '../../../app/lite/deliver.ts';
import type { ExportJob, ExportPreview, ExportWhat } from '../../../app/lite/analysis-types.ts';
import type { CallSource } from '../../../app/lite/calls-analysis.ts';
import { h, num } from '../../charts/chart.ts';
import { showContextMenu } from '../../components/context-menu/context-menu.ts';
import { appConfirm, appPrompt } from '../../components/modal/dialogs.ts';
import { button, check, field, input, select } from '../analyse/parts.ts';

export interface DeliverApi {
    /** What tells this view from others: project and filter. */
    viewKey(): string;
    /** Name and size of the view, for the head of the page. */
    viewText(): string;
    runs(): Promise<{ id: number; label: string; detections: number }[]>;
    preview(what: ExportWhat, name: string): Promise<ExportPreview>;
    start(job: ExportJob): Promise<void>;
    running(): string | null;
    pickFolder(): Promise<string | null>;
    name(cls: string): string;
    prefs: { get(): string | null; set(v: string): void };
}

interface Prefs { settings?: DeliverSettings; folder?: string; minScore?: number; kept?: KeptDeliver[] }

const RATES: [string, string][] = [['0', 'As recorded'], ...[16_000, 22_050, 24_000, 32_000, 44_100, 48_000, 96_000, 192_000, 256_000, 384_000].map((r): [string, string] => [String(r), `${r / 1000} kHz`])];
const SPLITS: [string, string][] = [['0', 'Whole recordings'], ['10', '10 s'], ['30', '30 s'], ['60', '1 minute'], ['300', '5 minutes'], ['600', '10 minutes'], ['1800', '30 minutes'], ['3600', '1 hour']];
const same = (a: DeliverSettings, b: DeliverSettings) => JSON.stringify(cleanDeliver(a)) === JSON.stringify(cleanDeliver(b));

export class DeliverView {
    readonly sourceEl = h('div', 'ana ana-source');
    readonly settingsEl = h('div', 'ana dlv-settings');
    readonly filesEl = h('div', 'ana dlv-files');
    #api: DeliverApi;
    #p: Prefs = {};
    #s: DeliverSettings;
    #kept: KeptDeliver[];
    #runs: { id: number; label: string; detections: number }[] = [];
    #source: CallSource | null = null;
    /** Chosen species, empty = all. */
    #chosen = new Set<string>();
    #preview: ExportPreview | null = null;
    /** What the preview was made for ("" = look again). */
    #previewOf = '';
    #error = '';
    #done = '';
    #gen = 0;
    #timer = 0;
    /** The last task started. */
    #sent = '';
    #starting = false;

    constructor(api: DeliverApi) {
        this.#api = api;
        try { this.#p = JSON.parse(api.prefs.get() || '{}') || {}; } catch { /* kept settings are broken: standard */ }
        this.#s = cleanDeliver(this.#p.settings);
        this.#kept = parseKept(this.#p.kept);
        this.#renderAll();
    }

    #keep() { this.#p.settings = this.#s; this.#p.kept = this.#kept; this.#api.prefs.set(JSON.stringify(this.#p)); }
    #src(): CallSource { return this.#source ?? { kind: 'labels' }; }

    /** The page became visible, or the view changed. */
    async shown() {
        const gen = ++this.#gen;
        this.#previewOf = '';
        this.#renderFiles();
        const runs = await this.#api.runs().catch(() => []);
        if (gen !== this.#gen) return;
        this.#runs = runs;
        const s = this.#source;
        if (s?.kind === 'run' && !runs.some((r) => r.id === s.runId)) this.#source = null;
        if (!this.#source) {
            const own = await this.#api.preview({ kind: 'clips', source: { kind: 'labels' }, classes: [], padS: 0 }, 'x').catch(() => null);
            if (gen !== this.#gen) return;
            this.#source = own?.calls || !runs.length ? { kind: 'labels' } : { kind: 'run', runId: runs[0].id, minScore: this.#p.minScore ?? 0.5 };
        }
        await this.#load(gen);
    }

    /** Calls chosen elsewhere (page Analyse). */
    async show(source: CallSource, classes: string[]) {
        this.#source = source;
        this.#chosen = new Set(classes);
        if (this.#s.kind === 'recordings') this.#s = fromRecipe(RECIPES[0]);
        await this.shown();
        this.#renderSettings();
    }

    /** What the preview depends on. */
    #wanted() { return JSON.stringify([whatOf(this.#s, this.#src(), [...this.#chosen]), this.#s.name, this.#api.viewKey()]); }

    async #load(gen = ++this.#gen) {
        this.filesEl.classList.add('is-loading');
        this.#renderFiles();
        const wanted = this.#wanted();
        try {
            const p = await this.#api.preview(whatOf(this.#s, this.#src(), [...this.#chosen]), this.#s.name);
            if (gen !== this.#gen) return;
            // species that are gone would leave nothing to write
            const have = new Set(p.classes.map(([c]) => c));
            const gone = [...this.#chosen].filter((c) => !have.has(c));
            if (gone.length && this.#s.kind !== 'recordings') { gone.forEach((c) => this.#chosen.delete(c)); return void this.#load(gen); }
            this.#preview = p; this.#previewOf = wanted; this.#error = '';
        } catch (e) {
            if (gen !== this.#gen) return;
            this.#preview = null;
            this.#error = String((e as Error)?.message || e);
        }
        this.filesEl.classList.remove('is-loading');
        this.#renderSource();
        this.#renderFiles();
    }

    jobChanged(ended: string | null) {
        if (ended) this.#done = ended;
        this.#renderFiles();
    }

    /** Settings changed: keep them, look again what comes out. `later`: while typing. */
    #set(x: Partial<DeliverSettings>, later = false) {
        this.#s = cleanDeliver({ ...this.#s, ...x });
        this.#done = '';
        this.#keep();
        if (!later) this.#renderSettings(); else this.#renderRecipes();
        this.#renderFiles();
        clearTimeout(this.#timer);
        this.#timer = window.setTimeout(() => void this.#load(), later ? 250 : 0);
    }

    #renderAll() { this.#renderSource(); this.#renderSettings(); this.#renderFiles(); }

    // ── source ────────────────────────────────────────────────────────

    #renderSource() {
        const s = this.#source, off = this.#s.kind === 'recordings';
        const bar = h('div', 'ana-srcbar');
        if (off) {
            bar.append(h('p', 'ana-note', 'Whole recordings: every recording of the view, whatever was found in it.'));
            this.sourceEl.replaceChildren(bar);
            return;
        }
        bar.append(select('ana-select', 'Whose calls', [['labels', 'My labels'], ...this.#runs.map((r): [string, string] => [String(r.id), `${r.label} · ${num(r.detections)}`])],
            s?.kind === 'run' ? String(s.runId) : 'labels', (v) => {
                this.#source = v === 'labels' ? { kind: 'labels' } : { kind: 'run', runId: Number(v), minScore: this.#p.minScore ?? 0.5 };
                this.#chosen.clear();
                this.#done = '';
                void this.#load();
            }));
        if (s?.kind === 'run') {
            const row = h('label', 'ana-range'), r = h('input'), b = h('b', '', s.minScore.toFixed(2));
            r.type = 'range'; r.min = '0'; r.max = '1'; r.step = '0.05'; r.value = String(s.minScore);
            r.oninput = () => { b.textContent = Number(r.value).toFixed(2); };
            r.onchange = () => { this.#p.minScore = Number(r.value); this.#source = { ...s, minScore: Number(r.value) }; this.#keep(); void this.#load(); };
            row.append('Score from', r, b);
            bar.append(row);
        }
        const list = h('div', 'ana-splist');
        const classes = this.#preview?.classes ?? [];
        const total = classes.reduce((n, [, k]) => n + k, 0);
        if (classes.length) {
            const all = button('All species', () => { this.#chosen.clear(); void this.#load(); }, `ana-sp ana-sp--all${this.#chosen.size ? '' : ' is-on'}`);
            all.append(h('span', 'ana-n', num(total)));
            all.setAttribute('aria-pressed', String(!this.#chosen.size));
            list.append(all, ...classes.map(([cls, n]) => {
                const on = this.#chosen.has(cls), b = button('', () => { if (!this.#chosen.delete(cls)) this.#chosen.add(cls); this.#done = ''; void this.#load(); }, `ana-sp${on ? ' is-on' : ''}`, cls);
                b.setAttribute('aria-pressed', String(on));
                const box = h('i', `dlv-box${on ? ' is-on' : ''}`);
                b.append(box, h('span', 'ana-spname', this.#api.name(cls)), h('span', 'ana-n', num(n)));
                return b;
            }));
        } else if (this.#preview) list.append(h('p', 'ana-note', s?.kind === 'run' ? 'Nothing from this score on in the view.' : 'No labels of your own in the view yet. Choose a run above, or label calls in Annotate.'));
        const at = this.sourceEl.querySelector('.ana-splist')?.scrollTop ?? 0;
        this.sourceEl.replaceChildren(bar, list);
        list.scrollTop = at;
    }

    // ── settings ──────────────────────────────────────────────────────

    #recipes = h('div', 'dlv-recipes');

    #renderRecipes() {
        const card = (title: string, hint: string, set: DeliverSettings) => {
            const b = button('', () => this.#set(set), `dlv-recipe${same(set, this.#s) ? ' is-on' : ''}`);
            b.setAttribute('aria-pressed', String(same(set, this.#s)));
            b.append(h('b', '', title), h('span', '', hint));
            return b;
        };
        this.#recipes.replaceChildren(...RECIPES.map((r) => card(r.title, r.hint, fromRecipe(r))), ...this.#kept.map((k) => {
            const b = card(k.name, 'Your own', k.settings);
            b.oncontextmenu = (e) => {
                e.preventDefault();
                showContextMenu({ x: e.clientX, y: e.clientY, items: [{ label: 'Delete', danger: true, action: () => { this.#kept = this.#kept.filter((x) => x !== k); this.#keep(); this.#renderRecipes(); } }] });
            };
            b.title = 'Right-click to delete';
            return b;
        }));
        const own = button('Keep these settings…', () => void this.#keepAs(), 'dlv-recipe dlv-recipe--add');
        own.disabled = [...RECIPES.map(fromRecipe), ...this.#kept.map((k) => k.settings)].some((x) => same(x, this.#s));
        this.#recipes.append(own);
    }

    async #keepAs() {
        const name = (await appPrompt('Name of these settings. They are kept for every project.', '', { title: 'Keep settings', okLabel: 'Keep' }))?.trim();
        if (!name) return;
        if (this.#kept.some((k) => k.name === name) && !await appConfirm(`Replace “${name}”?`, { title: 'Keep settings', okLabel: 'Replace' })) return;
        this.#kept = putKept(this.#kept, { name, settings: this.#s });
        this.#keep();
        this.#renderRecipes();
    }

    #renderSettings() {
        const s = this.#s;
        const group = (title: string, ...rows: (HTMLElement | null)[]) => { const g = h('section', 'dlv-group'); g.append(h('h3', '', title), ...rows.filter((x): x is HTMLElement => !!x)); return g; };
        const number = (v: number | null, on: (v: string) => void, attrs: Partial<HTMLInputElement> = {}) => input('number', v == null ? '' : String(v), on, attrs);
        const seg = h('div', 'det-seg');
        for (const [k, t] of [['clips', 'Clips of calls'], ['recordings', 'Recordings'], ['tables', 'Tables']] as const) {
            const b = button(t, () => { if (s.kind !== k) this.#set(fromRecipe(RECIPES.find((r) => (r.set.kind ?? 'clips') === k)!)); }, `det-kind${s.kind === k ? ' is-on' : ''}`);
            b.setAttribute('aria-pressed', String(s.kind === k));
            seg.append(b);
        }
        const what = s.kind === 'clips' ? [field('Room around', number(s.padS, (v) => this.#set({ padS: v as any }), { min: '0', max: '600', step: '0.5' }), 's before and after')]
            : s.kind === 'recordings' ? [field('Pieces of', select('ana-select', 'Length of the pieces', SPLITS.some(([v]) => v === String(s.splitS)) ? SPLITS : [...SPLITS, [String(s.splitS), `${s.splitS} s`]], String(s.splitS), (v) => this.#set({ splitS: Number(v) })))]
            : [field('Format', select('ana-select', 'Format of the tables', [['raven', 'Raven selection table'], ['audacity', 'Audacity label track'], ['csv', 'CSV, one for all']], s.table, (v) => this.#set({ table: v as any, name: v === 'csv' ? 'calls' : s.table === 'csv' ? '{recording}' : s.name })))];
        const note = s.kind !== 'tables' ? null : h('p', 'ana-note', s.table === 'audacity' ? 'Times, names and frequency ranges; opens with File › Import › Labels.' : 'With the measurements of the calls that have been measured (page Analyse).');
        const parts = [this.#recipes, group('What', seg, ...what, note)];
        if (s.kind !== 'tables') {
            parts.push(group('Audio',
                field('Format', select('ana-select', 'Sample format', [['pcm16', 'WAV, 16 bit'], ['pcm24', 'WAV, 24 bit'], ['float32', 'WAV, 32 bit float']], s.format, (v) => this.#set({ format: v as any }))),
                field('Sample rate', select('ana-select', 'Sample rate', RATES.some(([v]) => v === String(s.sampleRate)) ? RATES : [...RATES, [String(s.sampleRate), `${s.sampleRate / 1000} kHz`]], String(s.sampleRate), (v) => this.#set({ sampleRate: Number(v) }))),
                field('Channels', select('ana-select', 'Channels', [['0', 'As recorded'], ['1', 'One (mean of all)']], s.mono ? '1' : '0', (v) => this.#set({ mono: v === '1' }))),
                field('Filter', select('ana-select', 'Filter', [['off', 'None'], ['band', 'Band-pass'], ...(s.kind === 'clips' ? [['call', 'Only the band of the call'] as [string, string]] : [])], s.kind !== 'clips' && s.filter === 'call' ? 'off' : s.filter, (v) => this.#set({ filter: v as any }))),
                s.filter === 'band' ? field('', number(s.lowHz, (v) => this.#set({ lowHz: v as any }), { min: '0', placeholder: 'from', ariaLabel: 'From (Hz)' }), 'to', number(s.highHz, (v) => this.#set({ highHz: v as any }), { min: '0', placeholder: 'to', ariaLabel: 'To (Hz)' }), 'Hz') : null,
                (() => { const c = check('Equally loud', s.normalize, (v) => this.#set({ normalize: v }), 'Raises or lowers every file so that its loudest sample reaches this level'); const f = field('Level', c); if (s.normalize) f.append(number(s.peakDb, (v) => this.#set({ peakDb: v as any }), { min: '-60', max: '0', step: '1', ariaLabel: 'Loudest sample (dB FS)' }), 'dB FS'); return f; })()));
        }
        const name = input('text', s.name, (v) => this.#set({ name: v }), { spellcheck: false });
        name.oninput = () => { if (name.value.trim()) this.#set({ name: name.value }, true); };
        const chips = h('div', 'dlv-chips');
        for (const f of fieldsFor(s)) {
            chips.append(button(f.label, () => {
                const a = name.selectionStart ?? name.value.length, b = name.selectionEnd ?? a;
                name.setRangeText(`{${f.key}}`, a, b, 'end');
                name.focus();
                this.#set({ name: name.value }, true);
            }, 'dlv-chip', `Adds {${f.key}}`));
        }
        chips.addEventListener('mousedown', (e) => e.preventDefault());   // the cursor stays in the name
        const end = h('span', 'dlv-ext', s.kind !== 'tables' ? '.wav' : { raven: '.Table.1.selections.txt', audacity: '.txt', csv: '.csv' }[s.table]);
        parts.push(group(s.kind === 'tables' && s.table === 'csv' ? 'File name' : 'File names', field('Name', name, end), chips.childElementCount ? chips : null,
            chips.childElementCount ? h('p', 'ana-note', 'A slash makes a folder. Files that exist already stay; the new one gets a number.') : null,
            s.kind !== 'tables' ? check('Table of all files written (clips.csv)', s.list, (v) => this.#set({ list: v })) : null));
        this.#renderRecipes();
        const at = this.settingsEl.scrollTop;
        this.settingsEl.replaceChildren(...parts);
        this.settingsEl.scrollTop = at;
        this.#renderSource();
    }

    // ── files ─────────────────────────────────────────────────────────

    #renderFiles() {
        const p = this.#preview, s = this.#s;
        const head = h('div', 'dlv-sum');
        const stat = (v: string, l: string) => { const e = h('span'); e.append(h('b', '', v), h('small', '', l)); return e; };
        if (p) {
            const bytes = exportBytes(s, p);
            head.append(stat(num(p.files), p.files === 1 ? 'file' : 'files'));
            if (s.kind !== 'recordings') head.append(stat(num(p.calls), p.calls === 1 ? 'call' : 'calls'));
            head.append(stat(num(p.recordings), p.recordings === 1 ? 'recording' : 'recordings'));
            if (bytes != null) head.append(stat(lengthText(p.seconds), 'of audio'), stat(sizeText(bytes), 'about'));
        }
        // the length of clips comes from the calls
        const open = p && s.kind === 'recordings' && p.unread ? h('p', 'ana-note', `${num(p.unread)} recording${p.unread === 1 ? ' was' : 's were'} not read yet, so ${p.unread === 1 ? 'its' : 'their'} length is missing here. Everything is written all the same.`) : null;
        const names = h('ul', 'dlv-names');
        for (const f of p?.examples ?? []) {
            const li = h('li'), cut = f.lastIndexOf('/');
            if (cut >= 0) li.append(h('span', '', f.slice(0, cut + 1)));
            li.append(f.slice(cut + 1));
            li.title = f;
            names.append(li);
        }
        if (p && p.files > p.examples.length) names.append(h('li', 'dlv-more', `and ${num(p.files - p.examples.length)} more`));
        const unknown = (s.name.match(/\{[^}]*\}/g) ?? []).filter((x) => !NAME_FIELDS.some((f) => `{${f.key}}` === x));
        const folder = button(this.#p.folder || 'Choose a folder…', () => void this.#folder(), 'ana-btn dlv-folder', this.#p.folder || '');
        const busy = this.#api.running();
        const go = button(!p?.files ? 'Nothing to write' : `Write ${num(p.files)} file${p.files === 1 ? '' : 's'}`, () => void this.#start(), 'ana-btn ana-btn--main dlv-go');
        // the same task twice would write everything twice
        go.disabled = !p?.files || this.#previewOf !== this.#wanted() || this.#starting || (!!busy && this.#sent === this.#ask());
        const foot = h('div', 'dlv-foot');
        foot.append(h('span', 'ana-lab', 'Into the folder'), folder, go);
        if (busy) foot.append(h('p', 'ana-busy', busy));
        else if (this.#done) foot.append(h('p', 'dlv-done', this.#done));
        if (this.#error) foot.append(h('p', 'ana-error', this.#error));
        this.filesEl.replaceChildren(h('p', 'ana-note', this.#api.viewText()), head, ...(open ? [open] : []), names,
            ...(unknown.length ? [h('p', 'ana-note dlv-warn', `${unknown.join(', ')} is no field and stays in the name as it is.`)] : []), foot);
    }

    async #folder() {
        const f = await this.#api.pickFolder();
        if (f) { this.#p.folder = f; this.#done = ''; this.#keep(); this.#renderFiles(); }
        return f;
    }

    #ask() { return JSON.stringify([jobOf(this.#s, this.#src(), [...this.#chosen], this.#p.folder || ''), this.#api.viewKey()]); }

    async #start() {
        if (this.#starting) return;
        this.#starting = true;
        try {
            const folder = this.#p.folder || await this.#folder();
            if (!folder) return;
            this.#error = ''; this.#done = '';
            this.#renderFiles();
            const ask = this.#ask();
            await this.#api.start(jobOf(this.#s, this.#src(), [...this.#chosen], folder));
            this.#sent = ask;
        } catch (e) { this.#error = String((e as Error)?.message || e); } finally { this.#starting = false; this.#renderFiles(); }
    }
}
