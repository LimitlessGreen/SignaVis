// detector-panel.ts — panel "Detectors" of Annotate (Lite): signals by energy, level or a template
//
// Settings change → the finds in the open recording appear over the spectrogram at once. The same
// settings then run over the whole view; the finds go to Review like BirdNET's.

import type { DetectParams, Signal, Template } from '../../app/lite/analysis-types.ts';
import { STARTS, clean, fromCall, parseDetectors, putDetector, DETECT_DEFAULTS, type Detector, type DetectorKind } from '../../app/lite/detectors.ts';
import { h, num } from '../charts/chart.ts';
import { button, check, field, input, select } from './analyse/parts.ts';
import { showContextMenu } from '../components/context-menu/context-menu.ts';

export interface Find { t0: number; t1: number; f0: number; f1: number; score: number; snrDb?: number }
export interface MarkedCall { name: string; start: number; end: number; freqMin: number | null; freqMax: number | null }

export interface DetectorApi {
    /** Catalog row of the open recording. */
    recording(): Promise<{ id: number; name: string } | null>;
    /** The selected label. */
    call(): MarkedCall | null;
    detect(recordingId: number, p: DetectParams): Promise<Signal[]>;
    template(recordingId: number, c: MarkedCall, minScore: number): Promise<{ template: Template; matches: { t0: number; t1: number; score: number }[] }>;
    /** Boxes over the spectrogram (empty = none). */
    show(finds: Find[]): void;
    goTo(f: Find): void;
    /** Recordings in the view. */
    count(): number;
    run(d: Detector): Promise<void>;
    /** Keep finds as own labels of the open recording. */
    label(finds: Find[], name: string): number;
    prefs: { get(): string | null; set(v: string): void };
}

const KINDS: [DetectorKind, string, string][] = [
    ['energy', 'Energy', 'Louder than the background around it: finds calls although wind and hum change'],
    ['amplitude', 'Level', 'Louder than a fixed level: for quiet, even recordings and calibrated ones'],
    ['template', 'Template', 'Looks like a call you marked: for calls that always sound the same'],
];

const NO_RECORDING = 'Open a recording of the project to try the detector on.';

/** What to try when nothing is found. */
const NOTHING: Record<Detector['kind'], string> = {
    energy: 'Try a narrower band around the call, or fewer dB above the background.',
    amplitude: 'Lower the level, or raise it when something else (insects, rain) is louder than it all the time; a narrower band helps too.',
    template: 'Lower the score, or take a clearer call as template.',
};

export class DetectorPanel {
    readonly el = h('div', 'ana det');
    #api: DetectorApi;
    #kind: DetectorKind = 'energy';
    #p: DetectParams = { ...DETECT_DEFAULTS };
    #level = -50;
    #name = 'Signal';
    #named = false;
    #minScore = 0.5;
    #template: Detector['template'] = null;
    #call: MarkedCall | null = null;
    #finds: Find[] = [];
    #at = -1;
    #on = false;
    #gen = 0;
    #timer = 0;
    #form = h('div', 'det-form');
    #result = h('div', 'det-result');
    #msg = '';

    constructor(api: DetectorApi) {
        this.#api = api;
        this.el.append(this.#form, this.#result);
        this.#render();
    }

    /** Another recording is open, or the panel became visible. */
    async changed() {
        this.#renderResult();
        if (!this.#on) return;
        const id = (await this.#api.recording().catch(() => null))?.id ?? null;
        if (id === this.#shownFor || !this.#on) return;
        // the finds belong to the recording before, also those still being looked for
        this.#shownFor = null;
        this.#clear(id != null);
        // still loading, or none of the project: this is called again when it is there
        if (id == null) { this.#msg = NO_RECORDING; this.#renderResult(); return; }
        if (this.#call && id !== this.#templateRec) this.#call = null;
        this.#later(0);
    }
    #shownFor: number | null = null;

    /** Template from the selected label (menu "Find calls like this"). */
    async fromSelected() {
        this.#kind = 'template';
        this.#take();
        this.#render();
    }

    #take() {
        const c = this.#api.call();
        this.#msg = '';
        if (!c) { this.#msg = 'Select a label with a box around one clear call first.'; this.#renderResult(); return; }
        if (!this.#named || this.#kind === 'template') this.#name = c.name || this.#name;
        this.#call = c;
        if (this.#kind === 'template') this.#template = null;
        else this.#p = fromCall(this.#p, c);
        this.#on = true;
        this.#later(0);
    }

    // ── settings ──────────────────────────────────────────────────────

    #set(change: Partial<DetectParams>) { this.#p = clean({ ...this.#p, ...change }); this.#later(); }

    #render() {
        const p = this.#p, k = this.#kind;
        const seg = h('div', 'det-seg');
        for (const [id, label, hint] of KINDS) {
            const b = button(label, () => { this.#kind = id; this.#render(); this.#later(0); }, `det-kind${id === k ? ' is-on' : ''}`, hint);
            b.setAttribute('aria-pressed', String(id === k));
            seg.append(b);
        }
        const n = (label: string, key: keyof DetectParams, unit: string, o: Partial<HTMLInputElement> = {}, scale = 1) => {
            const i = input('number', String(Number(((p[key] as number) * scale).toPrecision(5))), (v) => { this.#set({ [key]: Number(v) / scale } as Partial<DetectParams>); i.value = String(Number(((this.#p[key] as number) * scale).toPrecision(5))); }, o);
            i.setAttribute('aria-label', label);
            return [i, unit] as (HTMLElement | string)[];
        };
        const rows: HTMLElement[] = [seg];
        const name = input('text', this.#name, (v) => { this.#name = v.trim() || 'Signal'; this.#named = true; }, { maxLength: 80 });
        rows.push(field('Finds are called', name));
        const more = button('Settings ▾', () => {
            const r = more.getBoundingClientRect();
            const kept = parseDetectors(this.#api.prefs.get());
            showContextMenu({ x: r.left, y: r.bottom + 2, items: [
                { heading: 'Start with' },
                ...STARTS.map((s) => ({ label: s.name, hint: s.hint, action: () => { if (this.#kind === 'template') this.#kind = 'energy'; this.#p = clean({ ...DETECT_DEFAULTS, ...s.params }); if (!this.#named) this.#name = s.name; this.#render(); this.#later(0); } })),
                { separator: true },
                { label: 'Keep these settings', disabled: k === 'template' && !this.#template, action: () => { this.#api.prefs.set(JSON.stringify(putDetector(kept, this.#detector()))); this.#msg = `Kept as “${this.#name}”.`; this.#renderResult(); } },
                ...(kept.length ? [{ label: 'Kept', submenu: kept.map((d) => ({ label: d.name, hint: KINDS.find((x) => x[0] === d.kind)![1], action: () => this.#load(d) })) },
                    { label: 'Forget', submenu: kept.map((d) => ({ label: d.name, danger: true, action: () => this.#api.prefs.set(JSON.stringify(kept.filter((x) => x !== d))) })) }] : []),
            ] } as any);
        });
        const from = button(k === 'template' ? 'Use selected label' : 'Band from selected label', () => { this.#take(); this.#render(); }, 'ana-btn', k === 'template' ? 'The box of the selected label is the template' : 'Frequency range and length from the selected label');
        const tools = h('div', 'det-row');
        tools.append(from, more);
        rows.push(tools);
        if (k === 'template') {
            const t = this.#template;
            rows.push(h('p', 'ana-note', t ? `Template: ${t.from} · ${(t.seconds * 1000).toFixed(0)} ms · ${(t.f0 / 1000).toFixed(1)}–${(t.f1 / 1000).toFixed(1)} kHz` : 'No template yet: draw a tight box around one clear call, select it, then “Use selected label”.'));
            const v = h('b', '', this.#minScore.toFixed(2)), r = h('input'), row = h('label', 'ana-range');
            r.type = 'range'; r.min = '0.2'; r.max = '0.95'; r.step = '0.01'; r.value = String(this.#minScore);
            r.oninput = () => { this.#minScore = Number(r.value); v.textContent = this.#minScore.toFixed(2); this.#later(); };
            row.append(h('span', '', 'Similar from'), r, v);
            rows.push(row);
        } else {
            rows.push(field('Band', ...n('Lowest frequency', 'freqMin', 'to', { min: '0', step: '100' }), ...n('Highest frequency', 'freqMax', 'Hz', { min: '0', step: '100' })));
            rows.push(field('Length', ...n('Shortest', 'minDuration', 'to', { min: '0.001', step: '0.01' }), ...n('Longest', 'maxDuration', 's', { min: '0.001', step: '0.1' })));
            const isLevel = k === 'amplitude';
            const v = h('b'), r = h('input'), row = h('label', 'ana-range');
            r.type = 'range'; r.min = isLevel ? '-100' : '2'; r.max = isLevel ? '0' : '40'; r.step = isLevel ? '1' : '0.5'; r.value = String(isLevel ? this.#level : p.snrDb);
            const text = () => { v.textContent = isLevel ? `${this.#level} dB FS` : `${this.#p.snrDb} dB`; };
            text();
            r.oninput = () => { if (isLevel) this.#level = Number(r.value); else this.#p = clean({ ...this.#p, snrDb: Number(r.value) }); text(); this.#later(); };
            row.append(h('span', '', isLevel ? 'Louder than' : 'Above background'), r, v);
            rows.push(row);
            const d = h('details', 'det-more');
            d.append(h('summary', '', 'More'), field('Join gaps below', ...n('Join gaps below', 'minGap', 's', { min: '0', step: '0.01' })),
                field('Filled at least', ...n('Share of the signal above the threshold', 'minOccupancy', '%', { min: '5', max: '100', step: '5' }, 100)),
                ...(isLevel ? [] : [field('Background over', ...n('Background block', 'noiseBlock', 's', { min: '0.5', step: '1' })), field('Background is', ...n('Background percentile', 'noisePercentile', '% quietest', { min: '2', max: '90', step: '5' }, 100))]),
                check('Tight boxes', p.tighten, (on) => this.#set({ tighten: on }), 'Shrink every box to the frequencies that hold 90 % of the energy'));
            rows.push(d);
        }
        this.#form.replaceChildren(...rows);
        this.#renderResult();
    }

    #load(d: Detector) {
        this.#kind = d.kind; this.#p = d.params; this.#name = d.name; this.#named = true; this.#template = d.template; this.#minScore = d.minScore; this.#call = null;
        if (d.params.levelDb != null) this.#level = d.params.levelDb;
        this.#on = true;
        this.#render();
        this.#later(0);
    }

    #params(): DetectParams { return clean({ ...this.#p, levelDb: this.#kind === 'amplitude' ? this.#level : null }); }
    #detector(): Detector { return { name: this.#name, kind: this.#kind, params: this.#params(), template: this.#kind === 'template' ? this.#template : null, minScore: this.#minScore }; }

    // ── finds in the open recording ───────────────────────────────────

    #later(ms = 250) {
        clearTimeout(this.#timer);
        this.#gen++;   // what is still being looked for belongs to the call and settings before
        if (!this.#on) { this.#renderResult(); return; }
        this.#timer = window.setTimeout(() => void this.#preview(), ms);
    }

    async #preview() {
        const gen = ++this.#gen;
        this.#msg = '';
        this.el.classList.add('is-busy');
        try {
            const rec = await this.#api.recording();
            if (!rec) throw new Error(NO_RECORDING);
            this.#shownFor = rec.id;
            let finds: Find[] = [];
            if (this.#kind !== 'template') finds = await this.#api.detect(rec.id, this.#params());
            else if (this.#call) {
                const call = this.#call, got = await this.#api.template(rec.id, call, this.#minScore);
                if (gen !== this.#gen) return;
                const t = got.template;
                this.#template = { ...t, from: `${call.name || 'call'} at ${call.start.toFixed(1)} s in ${rec.name}` };
                finds = got.matches.map((m) => ({ ...m, f0: t.f0, f1: t.f1 }));
                this.#templateRec = rec.id;
            } else if (this.#template) this.#msg = 'The kept template runs on the view; mark a call to try it here.';
            if (gen !== this.#gen) return;
            this.#finds = finds;
        } catch (e) {
            if (gen !== this.#gen) return;
            this.#finds = [];
            this.#msg = String((e as Error)?.message || e);
        }
        this.el.classList.remove('is-busy');
        this.#at = -1;
        this.#api.show(this.#finds);
        if (this.#kind === 'template') this.#render(); else this.#renderResult();
    }
    #templateRec = -1;

    /** Forget the finds and whatever is still looking for some. */
    #clear(more = false) {
        clearTimeout(this.#timer);
        this.#gen++;
        this.#finds = []; this.#at = -1;
        this.el.classList.toggle('is-busy', more);
        this.#api.show([]);
        this.#renderResult();
    }
    stop() { this.#on = false; this.#shownFor = null; this.#clear(); }

    #renderResult() {
        const n = this.#finds.length, view = this.#api.count();
        const out: HTMLElement[] = [];
        const row = h('div', 'det-row');
        if (!this.#on) row.append(button('Try on this recording', () => { this.#on = true; this.#later(0); }));
        else {
            row.append(h('b', '', `${num(n)} find${n === 1 ? '' : 's'}`), h('span', 'ana-note det-here', 'in this recording'));
            if (n) row.append(button('‹', () => this.#step(-1), 'ana-btn', 'Previous find'), button('›', () => this.#step(1), 'ana-btn', 'Next find'));
            row.append(button('Hide', () => this.stop(), 'ana-btn', 'Take the finds off the spectrogram'));
        }
        out.push(row);
        if (this.#on && n) out.push(button(`Keep ${num(n)} as labels “${this.#name}”`, () => { const k = this.#api.label(this.#finds, this.#name); this.stop(); this.#msg = `${num(k)} label${k === 1 ? '' : 's'} added.`; this.#renderResult(); }));
        if (this.#on && !n && !this.#msg && !this.el.classList.contains('is-busy')) out.push(h('p', 'ana-note', NOTHING[this.#kind]));
        const run = button(`Run on ${num(view)} recording${view === 1 ? '' : 's'} of the view`, async () => {
            try { await this.#api.run(this.#detector()); this.#msg = 'Queued. The finds appear in Review and Analyse when it is done.'; } catch (e) { this.#msg = String((e as Error)?.message || e); }
            this.#renderResult();
        }, 'ana-btn ana-btn--main');
        run.disabled = !view || (this.#kind === 'template' && !this.#template);
        out.push(run);
        if (this.#msg) out.push(h('p', 'ana-note', this.#msg));
        this.#result.replaceChildren(...out);
    }

    #step(d: number) {
        if (!this.#finds.length) return;
        this.#at = this.#at < 0 ? (d > 0 ? 0 : this.#finds.length - 1) : (this.#at + d + this.#finds.length) % this.#finds.length;
        this.#api.goTo(this.#finds[this.#at]);
    }
}
