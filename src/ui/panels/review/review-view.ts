// review-view.ts — Space "Review" (Lite, Annotate v2 mockup B5): one species across the whole view
//
// Three panels (one shared state):
// - species:  run of the view, species with counts and progress (open %)
// - grid:     confidence histogram with a draggable threshold, tiles of the species sorted by score,
//             selection (click / Shift / Ctrl, Ctrl A), A / X / U on the selection, double-click opens the recording;
//             a selected tile is played (Space: again / stop), a decision goes on to the next one
// - check:    1 · check a random sample per band → estimated hit rate; 2 · decide by band
// Data and decisions come through `ReviewApi` (main.js: catalog commands, labels, undo).

import { bands, hitRate, inBand, pct, runLabel, tilePad, tileSpan, tileTime, tileTop, verdict, type Band, type ReviewDet } from '../../../app/review-logic.ts';
import type { ClipPlayer } from '../../../app/clip-player.ts';
import { canName, isGroupName, runCheck, UNGROUPED } from '../../../app/lite/looks.ts';
import type { NameAsk, Named } from '../looks-dialogs.ts';
import { heatLut, moveIndex, thumbPixels } from '../../../domain/catalog/thumb-grid.ts';
import { showContextMenu } from '../../components/context-menu/context-menu.ts';

export interface ViewRun { id: number; uid: string; kind: string; model: string; paramsJson: string | null; recordings: number; detections: number; open: number }
export interface SpeciesRow { class: string; detections: number; recordings: number; open: number; accepted: number; rejected: number; unsure: number; maxScore: number }
export interface Tile { id: number; recordingId: number; t0: number; t1: number; f0: number | null; f1: number | null; score: number; state: string;
    startMs: number | null; localOffsetMin: number | null; site: string | null; path: string | null }
export interface TileImage { w: number; h: number; maxHz: number; data: number[]; error: string | null }
export type Decision = 'accepted' | 'rejected' | 'unsure' | 'open';

export interface ReviewApi {
    /** Project folder. */
    root(): string;
    runs(): Promise<ViewRun[]>;
    /** Ask and remove a run. */
    deleteRun?(id: number, label: string): void;
    /** Start BirdNET on the recordings shown (offered while there is no run). */
    run?(): void;
    /** Progress of a run that is going on ("BirdNET 34 / 160"), or null. */
    running?(): string | null;
    species(runId: number, minScore: number): Promise<SpeciesRow[]>;
    tiles(runId: number, cls: string, band: Band, offset: number, limit: number): Promise<Tile[]>;
    histogram(runId: number, cls: string, bins: number): Promise<number[][]>;
    sample(runId: number, cls: string, band: Band, n: number, seed: number): Promise<Tile[]>;
    openIds(runId: number, cls: string, band: Band): Promise<number[]>;
    /** The same questions, always about the recordings shown now: for work that waits its turn while the filter may change. */
    frozen(): Pick<ReviewApi, 'tiles' | 'openIds'>;
    /** Spectrograms of tiles from 0 Hz to `maxHz`, `pads` seconds around each. */
    images(ids: number[], pads: number[], maxHz: number): Promise<TileImage[]>;
    /** Store a decision for detections; returns how many changed. Undo is offered by the caller. */
    decide(dets: ReviewDet[], d: Decision, note?: string): Promise<number>;
    /** Ask for a name (species search). */
    askName?(o: Omit<NameAsk, 'search' | 'display'>): Promise<Named | null>;
    /** Give detections of a run another name, and the labels made from them; returns how many changed, null when it was refused. */
    move?(runId: number, which: { ids: number[] }, to: string): Promise<number | null>;
    /** Several changes that are one step to undo, with what the toast says. */
    together?(change: () => Promise<void>, what: string): Promise<void>;
    /** Take back the last decision: the ids of its detections; null = none left. */
    undo(): Promise<number[] | null>;
    /** Display name of a species (label language). */
    name(cls: string): string;
    /** Open a detection's recording in Annotate. */
    open(t: Tile, cls: string): void;
    /** Identity of the current view (filter): the space reloads only when it changed. */
    viewKey(): string;
    /** Sound of the tiles; absent = no listening here. */
    clips?: Pick<ClipPlayer, 'play' | 'stop' | 'preload' | 'clip'>;
    /** "Play on select" as stored (default on) / store it. */
    autoplay?: { get(): boolean; set(on: boolean): void };
    /** Open count of the shown run changed (tab badge). */
    badge?(open: number): void;
}

const PAGE = 120;
const BINS = 30;
const SAMPLE_N = { accept: 50, byHand: 30 };
const COLORS = ['#5cc98a', '#ee8c3b', '#d9c23f', '#e8618c', '#9b7bf0', '#4cb5e8', '#8892a4', '#e5534b', '#3fb2a5', '#c27bd6'];
const MARK: Record<string, string> = { accepted: '✓', rejected: '✕', unsure: '?' };

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
};
const fmt = (n: number) => n.toLocaleString('en').replace(/,/g, ' ');

/** Calls without a group come after all groups. */
const lastUngrouped = (s: SpeciesRow[]) => [...s.filter((x) => x.class !== UNGROUPED), ...s.filter((x) => x.class === UNGROUPED)];

interface SampleState { seed: number; ids: number[] }

export class ReviewView {
    readonly speciesEl = h('div', 'rv5 rv5-species');
    readonly gridEl = h('div', 'rv5 rv5-grid');
    readonly checkEl = h('div', 'rv5 rv5-check');
    #api: ReviewApi;
    #runs: ViewRun[] = [];
    #run: ViewRun | null = null;
    #species: SpeciesRow[] = [];
    #cls: string | null = null;
    #hist: number[][] = [];
    #hi = 0.85;
    #lo = 0.6;
    #tiles: Tile[] = [];
    #done = false;          // all tiles of the current list loaded
    #loading = false;
    #mode: { kind: 'all' } | { kind: 'band'; band: Band; label: string } | { kind: 'sample'; which: 'accept' | 'byHand' } = { kind: 'all' };
    #sel = new Set<number>();
    #anchor: number | null = null;
    #focus: number | null = null;
    /** Pictures of tiles up to `#imagesTop`, each with the frequency it really ends at (half the sample rate may be lower). */
    #images = new Map<number, { img: ImageData; top: number } | null>();
    #imagesTop = 0;
    #lut = heatLut();
    /** Top frequency of the pictures of this species and run (0 = not known yet). */
    #top = 0;
    #samples: Record<'accept' | 'byHand', SampleState | null> = { accept: null, byHand: null };
    #gen = 0;               // refresh in progress
    #ctx = 0;               // species / run shown: answers for an earlier one are dropped
    #tileGen = 0;           // tile list shown
    #shown = false;

    constructor(api: ReviewApi) {
        this.#api = api;
        this.gridEl.tabIndex = 0;
        this.#renderEmpty('Loading…');
    }

    /** The space became visible, or the view / runs changed. */
    async refresh({ keepSpecies = true } = {}) {
        const gen = ++this.#gen;
        this.#runs = await this.#api.runs().catch(() => []);
        if (gen !== this.#gen) return;
        // pictures that could not be had (drive or server away) get another try
        for (const [id, img] of this.#images) if (!img) this.#images.delete(id);
        if (!this.#runs.length) { this.#run = null; this.#api.badge?.(0); this.#dropTiles(); this.#renderStart(); return; }
        const run = this.#runs.find((r) => r.id === this.#run?.id) || this.#runs[0];
        if (run.id !== this.#run?.id) this.#dropTiles();
        this.#run = run;
        this.#api.badge?.(this.#run.open);
        await this.#loadSpecies(keepSpecies);
    }

    /** A run started or went on: the empty space says so. */
    jobChanged() {
        if (this.#runs.length || !this.gridEl.querySelector('.rv5-start')) return;
        const p = this.gridEl.querySelector('.rv5-busy'), busy = this.#api.running?.();
        if (p && busy) p.textContent = `${busy} · the finds appear when it is done.`;
        else this.#renderStart();
    }

    #viewKey = '';
    /** The space became visible: a new view starts over, the same view keeps species, sample and selection. */
    shown() {
        const key = this.#api.viewKey();
        if (!this.#shown || key !== this.#viewKey) {
            this.#shown = true;
            this.#viewKey = key;
            void this.refresh({ keepSpecies: true });
        } else if (this.#run) {
            void this.#afterDecision();   // counts may have changed in Annotate
        }
    }

    /** Show this species (entry from Suggestions / Ctrl K). */
    async showSpecies(cls: string) {
        this.#dropTiles();
        this.#cls = cls;
        await this.refresh();
        this.gridEl.focus();
    }

    async #loadSpecies(keep: boolean) {
        const run = this.#run!;
        const gen = this.#gen;
        const species = await this.#api.species(run.id, 0).catch(() => []);
        if (gen !== this.#gen || run.id !== this.#run?.id) return;
        this.#species = lastUngrouped(species);
        if (!keep || !this.#species.some((s) => s.class === this.#cls)) this.#cls = this.#species[0]?.class ?? null;
        this.#renderSpecies();
        await this.#loadSpeciesData();
    }

    #clearSel() { this.#sel.clear(); this.#anchor = null; this.#focus = null; this.#waiting = null; }

    /** Samples and their estimates belong to one species, run, view and threshold. */
    #clearSamples() {
        this.#samples = { accept: null, byHand: null };
        this.#lastRates = { accept: null, byHand: null };
    }

    /** Another species or run: its tiles must not be decided as the new one's. */
    #dropTiles() {
        this.#top = 0;
        this.stopSound();
        this.#ctx++;
        this.#tileGen++;
        this.#loading = false;
        this.#tiles = []; this.#done = true;
        this.#clearSel();
    }

    async #loadSpeciesData() {
        this.#dropTiles();
        const ctx = this.#ctx;
        this.#clearSamples();
        this.#mode = { kind: 'all' };
        if (!this.#cls || !this.#run) { this.#renderGrid(); this.#renderCheck(); return; }
        this.#renderGrid();
        const hist = await this.#api.histogram(this.#run.id, this.#cls, BINS).catch(() => []);
        if (ctx !== this.#ctx) return;
        this.#hist = hist;
        await this.#loadTiles(true);
        this.#renderCheck();
    }

    #band(): Band {
        const m = this.#mode;
        return m.kind === 'band' ? m.band : { min: null, max: null };
    }

    async #loadTiles(reset: boolean) {
        if (!this.#run || !this.#cls) return;
        if (reset) { this.#tileGen++; this.#loading = false; this.#tiles = []; this.#done = false; }
        const gen = this.#tileGen;
        const m = this.#mode;
        if (m.kind === 'sample') {
            const s = this.#samples[m.which];
            const band = this.#bandOf(m.which);
            const n = s ? s.ids.length : SAMPLE_N[m.which];
            const seed = s?.seed ?? Math.floor(Math.random() * 1e6);
            // same seed = same order: "check 20 more" extends the sample, decided tiles stay in it
            const got = await this.#api.sample(this.#run.id, this.#cls, band, n, seed).catch(() => []);
            if (gen !== this.#tileGen) return;
            this.#tiles = got;
            this.#samples[m.which] = { seed, ids: this.#tiles.map((t) => t.id) };
            this.#done = true;
        } else {
            if (this.#loading || this.#done) return;
            this.#loading = true;
            const got = await this.#api.tiles(this.#run.id, this.#cls, this.#band(), this.#tiles.length, PAGE).catch(() => []);
            if (gen !== this.#tileGen) return;
            this.#loading = false;
            this.#tiles.push(...got);
            this.#done = got.length < PAGE;
        }
        this.#renderGrid();
        void this.#loadImages();
        this.#resume();
    }

    async #loadImages() {
        const top = this.#top ||= tileTop(this.#tiles);
        if (top !== this.#imagesTop) { this.#images.clear(); this.#imagesTop = top; }
        const without = this.#tiles.filter((t) => !this.#images.has(t.id)).slice(0, 60), missing = without.map((t) => t.id);
        if (!missing.length) return;
        for (const id of missing) this.#images.set(id, null);
        try {
            const res = await this.#api.images(missing, without.map(tilePad), top);
            if (top !== this.#imagesTop) return;   // another species by now, drawn to another height
            missing.forEach((id, i) => {
                const t = res[i];
                this.#images.set(id, t && !t.error && t.w ? { img: new ImageData(thumbPixels(t as any, this.#lut), t.w, t.h), top: t.maxHz || top } : null);
            });
        } catch { /* tiles stay plain */ }
        this.#paintImages();
        if (this.#tiles.some((t) => !this.#images.has(t.id))) void this.#loadImages();
    }

    #paintImages() {
        for (const c of this.gridEl.querySelectorAll<HTMLCanvasElement>('canvas[data-id]')) {
            const pic = this.#images.get(Number(c.dataset.id));
            if (!pic || c.dataset.painted) continue;
            c.width = pic.img.width; c.height = pic.img.height;
            c.getContext('2d')?.putImageData(pic.img, 0, 0);
            c.dataset.painted = '1';
            const tile = c.parentElement!, t = this.#tiles[Number(tile.dataset.i)];
            if (t?.id === Number(c.dataset.id)) this.#box(tile, t, pic.top);
        }
    }

    // ── rendering ─────────────────────────────────────────────────

    #renderEmpty(text: string) {
        for (const e of [this.speciesEl, this.gridEl, this.checkEl]) e.replaceChildren();
        this.gridEl.appendChild(h('p', 'rv5-empty', text));
    }

    /** No run yet for the recordings shown: what this space is for, and the way there. */
    #renderStart() {
        this.#renderEmpty('');
        const box = h('div', 'rv5-start');
        box.append(h('h2', '', 'Nothing to review yet'),
            h('p', '', 'Let BirdNET look through the recordings shown. What it finds appears here, species by species.'));
        const steps = h('ol', '');
        for (const [t, d] of [
            ['Listen', 'Every find is a tile. Select one and it plays.'],
            ['Decide', 'A accepts, X rejects, U is for unsure. The next open tile follows.'],
            ['Settle the rest', 'Check a random sample, then accept everything above a confidence at once.'],
        ]) {
            const li = h('li', '');
            li.append(h('b', '', t), h('span', '', d));
            steps.append(li);
        }
        box.append(steps);
        const busy = this.#api.running?.();
        if (busy) box.append(h('p', 'rv5-busy', `${busy} · the finds appear when it is done.`));
        else if (this.#api.run) {
            const b = h('button', 'btn btn--primary', 'Run BirdNET…') as HTMLButtonElement;
            b.type = 'button';
            b.addEventListener('click', () => this.#api.run!());
            box.append(b);
        }
        this.gridEl.replaceChildren(box);
    }

    #renderSpecies() {
        const el = this.speciesEl;
        el.replaceChildren();
        const tool = h('div', 'rv5-tool');
        tool.appendChild(h('span', 'rv5-viewn', 'Run'));
        const sel = h('select', 'field-select rv5-run') as HTMLSelectElement;
        sel.title = 'Run whose detections are reviewed';
        sel.dataset.awOwnKeys = '';   // letters and Space choose a run, they decide nothing
        for (const r of this.#runs) {
            const o = h('option', '', `${runLabel(r)} · ${fmt(r.recordings)} rec.`) as HTMLOptionElement;
            o.value = String(r.id);
            o.selected = r.id === this.#run?.id;
            sel.appendChild(o);
        }
        sel.addEventListener('change', () => {
            this.#run = this.#runs.find((r) => r.id === Number(sel.value)) || this.#run;
            if (this.#run) this.#api.badge?.(this.#run.open);
            this.#dropTiles();
            this.#renderGrid();
            void this.#loadSpecies(true);
        });
        tool.appendChild(sel);
        const run = this.#run;
        if (run && this.#api.deleteRun) {
            const more = h('button', 'rv5-more', '⋯') as HTMLButtonElement;
            more.type = 'button';
            more.title = 'This run';
            more.addEventListener('click', () => { const r = more.getBoundingClientRect(); showContextMenu({ x: r.left, y: r.bottom + 4, items: [{ label: 'Delete this run…', danger: true, action: () => this.#api.deleteRun!(run.id, runLabel(run)) }] }); });
            tool.appendChild(more);
        }
        el.appendChild(tool);
        const list = h('div', 'rv5-splist');
        this.#species.forEach((s, i) => {
            const row = h('button', `rv5-sprow${s.class === this.#cls ? ' on' : ''}`) as HTMLButtonElement;
            row.type = 'button';
            const sw = h('span', 'rv5-sw'); sw.style.background = COLORS[i % COLORS.length];
            const mid = h('span', 'rv5-spmid');
            mid.appendChild(h('b', '', this.#api.name(s.class)));
            mid.appendChild(h('small', '', `${fmt(s.detections)} in ${fmt(s.recordings)} recording${s.recordings === 1 ? '' : 's'}`));
            const pr = h('span', 'rv5-pr');
            const a = h('i'); a.style.width = `${(s.accepted / s.detections) * 100}%`; a.style.background = 'var(--rv-ok)';
            const r = h('i'); r.style.width = `${(s.rejected / s.detections) * 100}%`; r.style.background = 'var(--rv-no)';
            pr.append(a, r);
            mid.appendChild(pr);
            const open = Math.round((s.open / s.detections) * 100);
            const cnt = h('span', `rv5-cnt${open === 100 ? ' full' : open === 0 ? ' none' : ''}`, `${open}% open`);
            row.append(sw, mid, cnt);
            row.title = s.class;
            const go = () => {
                if (this.#cls === s.class) return;
                this.#cls = s.class;
                this.#renderSpecies();
                void this.#loadSpeciesData();
            };
            row.addEventListener('click', go);
            if (this.#canMove()) row.addEventListener('contextmenu', (e) => {
                e.preventDefault(); go();
                showContextMenu({ x: e.clientX, y: e.clientY, items: [{ label: 'Name…', hint: 'N', action: () => void this.#nameGroup() }] });
            });
            list.appendChild(row);
        });
        if (!this.#species.length) list.appendChild(h('p', 'rv5-empty', 'No detections of this run in the view.'));
        el.appendChild(list);
    }

    #bandOf(which: 'accept' | 'byHand'): Band {
        const b = bands(this.#hi, this.#lo);
        return which === 'accept' ? b.accept : b.byHand;
    }

    #gridCtx = '';
    #renderGrid() {
        const el = this.gridEl;
        // same list drawn again (after a decision, more tiles): stay where the user is
        const list = `${this.#ctx}|${JSON.stringify(this.#mode)}`;
        const top = list === this.#gridCtx ? el.querySelector('.rv5-tiles')?.scrollTop ?? 0 : 0;
        this.#gridCtx = list;
        el.replaceChildren();
        const sp = this.#species.find((s) => s.class === this.#cls);
        if (!sp) { el.appendChild(h('p', 'rv5-empty', this.#runs.length ? 'Choose a species.' : '')); return; }
        const head = h('div', 'rv5-head');
        head.appendChild(h('b', '', `${this.#api.name(sp.class)} · ${fmt(sp.detections)} ${this.#isGroups() ? 'calls' : 'suggestions'}`));
        const m = this.#mode;
        if (m.kind !== 'all') {
            const chip = h('button', 'rv5-chip', m.kind === 'band' ? `${m.label} ✕` : `Sample ${m.which === 'accept' ? `≥ ${this.#hi.toFixed(2)}` : `${this.#lo.toFixed(2)}–${this.#hi.toFixed(2)}`} ✕`);
            chip.title = 'Show all suggestions of the species again';
            chip.addEventListener('click', () => { this.#mode = { kind: 'all' }; this.#clearSel(); void this.#loadTiles(true); });
            head.appendChild(chip);
        }
        if (this.#canMove()) {
            const b = h('button', `rv5-btn rv5-name${isGroupName(sp.class) ? ' primary' : ''}`) as HTMLButtonElement;
            b.type = 'button';
            b.innerHTML = 'Name… <kbd>N</kbd>';
            b.title = 'Give this group a name: a species, or anything else. The name of another group joins the two.';
            b.addEventListener('click', () => void this.#nameGroup());
            head.appendChild(b);
        }
        head.appendChild(h('span', 'rv5-sort', this.#isGroups() ? 'Sort most typical ↓' : 'Sort confidence ↓'));
        el.appendChild(head);

        // histogram + threshold
        const hist = h('div', 'rv5-histrow');
        hist.appendChild(h('span', 'rv5-hl', this.#isGroups() ? 'Likeness' : 'Confidence'));
        const bars = h('div', 'rv5-hist');
        const max = Math.max(1, ...this.#hist.map((b) => b.reduce((x, y) => x + y, 0)));
        this.#hist.forEach((b, i) => {
            const tot = b.reduce((x, y) => x + y, 0);
            const bar = h('i');
            bar.style.height = `${tot ? 8 + (tot / max) * 92 : 0}%`;
            if ((i + 0.5) / BINS >= this.#hi) bar.classList.add('on');
            bar.title = `${(i / BINS).toFixed(2)}–${((i + 1) / BINS).toFixed(2)}: ${tot} (${b[0]} open, ${b[1]} ✓, ${b[2]} ✕, ${b[3]} ?)`;
            bars.appendChild(bar);
        });
        const th = h('span', 'rv5-th'); th.style.left = `${this.#hi * 100}%`;
        bars.appendChild(th);
        const n = this.#hist.reduce((acc, b, i) => acc + ((i + 0.5) / BINS >= this.#hi ? b.reduce((x, y) => x + y, 0) : 0), 0);
        const val = h('span', 'rv5-hv'); val.innerHTML = `<b>≥ ${this.#hi.toFixed(2)}</b> · ${fmt(n)}`;
        const drag = (e: PointerEvent) => {
            const r = bars.getBoundingClientRect();
            this.#hi = Math.round(Math.min(0.99, Math.max(this.#lo + 0.01, (e.clientX - r.left) / r.width)) * 100) / 100;
            th.style.left = `${this.#hi * 100}%`;
            [...bars.querySelectorAll('i')].forEach((b, i) => b.classList.toggle('on', (i + 0.5) / BINS >= this.#hi));
            const k = this.#hist.reduce((acc, b, i) => acc + ((i + 0.5) / BINS >= this.#hi ? b.reduce((x, y) => x + y, 0) : 0), 0);
            val.innerHTML = `<b>≥ ${this.#hi.toFixed(2)}</b> · ${fmt(k)}`;
        };
        bars.addEventListener('pointerdown', (e) => {
            bars.setPointerCapture(e.pointerId);
            drag(e);
            const move = (ev: PointerEvent) => drag(ev);
            const up = () => { bars.removeEventListener('pointermove', move); this.#clearSamples(); this.#renderCheck(); };
            bars.addEventListener('pointermove', move);
            bars.addEventListener('pointerup', up, { once: true });
        });
        bars.title = 'Drag: threshold for “accept” (sample and band decisions follow it)';
        hist.append(bars, val);
        el.appendChild(hist);

        // tiles
        const grid = h('div', 'rv5-tiles');
        this.#tiles.forEach((t, i) => {
            const tile = h('div', `rv5-tile ${t.state}${this.#sel.has(t.id) ? ' sel' : ''}${this.#focus === t.id ? ' cur' : ''}`);
            tile.dataset.i = String(i);
            const c = h('canvas') as HTMLCanvasElement;
            c.dataset.id = String(t.id);
            tile.appendChild(c);
            this.#box(tile, t);
            this.#mark(tile, t);
            tile.appendChild(h('span', 'cf', t.score.toFixed(2)));
            const where = [t.site, tileTime(t.startMs, t.localOffsetMin, t.t0)].filter(Boolean).join(' · ') || `${t.t0.toFixed(1)} s`;
            tile.appendChild(h('span', 'tt', where));
            tile.title = `${t.path?.split(/[\\/]/).pop() || ''} · ${t.t0.toFixed(1)}–${t.t1.toFixed(1)} s · ${t.state}\nDouble-click opens it in Annotate`;
            tile.addEventListener('click', (e) => this.#click(i, e));
            tile.addEventListener('dblclick', () => this.#api.open(t, this.#cls!));
            grid.appendChild(tile);
        });
        if (!this.#tiles.length) grid.appendChild(h('p', 'rv5-empty', this.#loading ? 'Loading…' : 'Nothing here.'));
        grid.addEventListener('scroll', () => {
            if (!this.#done && grid.scrollTop + grid.clientHeight > grid.scrollHeight - 300) void this.#loadTiles(false);
        });
        el.appendChild(grid);

        // action bar
        const bar = h('div', 'rv5-act');
        bar.appendChild(h('span', 'rv5-seln', this.#sel.size ? `${this.#sel.size} selected` : 'Nothing selected'));
        const btn = (label: string, cls: string, d: Decision, key: string) => {
            const b = h('button', `rv5-btn ${cls}`) as HTMLButtonElement;
            b.type = 'button';
            b.innerHTML = `${label} <kbd>${key}</kbd>`;
            b.disabled = !this.#sel.size;
            b.addEventListener('click', () => this.#decideSel(d));
            return b;
        };
        bar.append(btn('✓ Accept', 'ok', 'accepted', 'A'), btn('✕ Reject', 'no', 'rejected', 'X'), btn('? Unsure', 'maybe', 'unsure', 'U'),
            btn('↺ Open', '', 'open', 'O'));
        if (this.#canMove()) {
            const b = h('button', 'rv5-btn') as HTMLButtonElement;
            b.type = 'button'; b.disabled = !this.#sel.size;
            b.innerHTML = '→ Move… <kbd>M</kbd>';
            b.title = 'These calls do not belong here: put them to another group or name';
            b.addEventListener('click', () => void this.#moveSelected());
            bar.append(b);
        }
        if (this.#api.clips) {
            const auto = h('button', 'rv5-btn rv5-auto', '') as HTMLButtonElement;
            auto.type = 'button';
            const show = () => {
                const on = this.#autoplay();
                auto.setAttribute('aria-pressed', String(on));
                auto.textContent = on ? '♪ Play on select' : '♪ Play with Space';
            };
            auto.title = 'On: every tile you select is played, also the next one after a decision. Off: only Space plays.\nQuiet calls are raised by up to 20 dB.';
            auto.addEventListener('click', () => { this.#api.autoplay?.set(!this.#autoplay()); if (!this.#autoplay()) this.stopSound(); show(); this.gridEl.focus(); });
            show();
            bar.appendChild(auto);
        }
        bar.appendChild(h('span', 'rv5-hint', this.#noteText || this.#hint()));
        el.appendChild(bar);
        grid.scrollTop = top;
        this.#paintImages();
        this.#showPlaying();
    }

    #renderCheck() {
        const el = this.checkEl;
        el.replaceChildren();
        if (!this.#cls || !this.#run) return;
        const name = this.#api.name(this.#cls);
        const check = runCheck(this.#run.paramsJson);
        if (check?.n) {
            const sec = h('div', 'rv5-sec');
            const share = (r: { n: number; right: number }) => `${Math.round((r.right / r.n) * 100)}%`;
            const mine = check.rows.find((r) => r.cls === this.#cls);
            sec.append(h('h4', '', 'How your labels did'));
            const q = h('div', 'rv5-row');
            const shown = mine ?? check;
            q.append(h('span', `rv5-bigq ${shown.right / shown.n >= 0.9 ? 'accept' : shown.right / shown.n < 0.7 ? 'by-hand' : ''}`, share(shown)),
                h('span', 'rv5-muted', mine ? `of ${fmt(mine.n)} ${name} labels were named right by the labels of other recordings` : `of ${fmt(check.n)} labels were named right by those of other recordings. ${name} has labels in one recording only and could not be checked.`));
            sec.append(q);
            if (mine) sec.append(h('div', 'rv5-muted', `All names: ${share(check)} of ${fmt(check.n)}.`));
            el.append(sec);
        }
        const sec1 = h('div', 'rv5-sec');
        sec1.appendChild(h('h4', '', '1 · Check a sample'));
        const rate = (which: 'accept' | 'byHand') => {
            const s = this.#samples[which];
            if (!s) return null;
            const tiles = this.#tiles.length && this.#mode.kind === 'sample' && this.#mode.which === which ? this.#tiles : [];
            const decided = tiles.filter((t) => s.ids.includes(t.id) && (t.state === 'accepted' || t.state === 'rejected'));
            return { ok: decided.filter((t) => t.state === 'accepted').length, no: decided.filter((t) => t.state === 'rejected').length, n: s.ids.length };
        };
        const b = bands(this.#hi, this.#lo);
        for (const which of ['accept', 'byHand'] as const) {
            const label = which === 'accept' ? `≥ ${this.#hi.toFixed(2)}` : `${this.#lo.toFixed(2)}–${this.#hi.toFixed(2)}`;
            const r = rate(which) ?? this.#lastRates[which];
            if (r) this.#lastRates[which] = r;
            const row = h('div', 'rv5-row');
            const go = h('button', 'rv5-link', `${label} · random ${this.#samples[which]?.ids.length ?? SAMPLE_N[which]}`) as HTMLButtonElement;
            go.type = 'button';
            go.title = 'Show a random sample of the suggestions in this band; decide each with A (correct) / X (wrong)';
            go.addEventListener('click', () => this.#showSample(which));
            row.appendChild(go);
            if (r) row.appendChild(h('span', 'rv5-ox', '')).innerHTML = `<span class="ok">${r.ok} ✓</span> <span class="no">${r.no} ✕</span>`;
            sec1.appendChild(row);
            const hr = r ? hitRate(r.ok, r.ok + r.no) : null;
            if (hr) {
                const v = verdict(hr);
                const q = h('div', 'rv5-row');
                q.innerHTML = `<span class="rv5-bigq ${v}">${Math.round(hr.p * 100)}%</span><span class="rv5-muted">estimated correct ${which === 'accept' ? `above ${this.#hi.toFixed(2)}` : `in ${label}`} (± ${Math.round(hr.plusMinus * 100)} %)<br>${
                    v === 'accept' ? 'looks safe to accept' : v === 'by-hand' ? '→ review by hand' : `check at least 20 (${hr.n} so far)`}</span>`;
                sec1.appendChild(q);
            }
        }
        const more = h('button', 'rv5-btn wide', 'Check 20 more') as HTMLButtonElement;
        more.type = 'button';
        more.disabled = this.#mode.kind !== 'sample';
        more.title = 'Add 20 more random suggestions to the sample shown';
        more.addEventListener('click', () => {
            const m = this.#mode;
            if (m.kind !== 'sample') return;
            const s = this.#samples[m.which];
            if (s) s.ids = [...s.ids, ...Array(20).fill(-1)];
            void this.#loadTiles(true);
        });
        sec1.appendChild(more);
        el.appendChild(sec1);

        const sec2 = h('div', 'rv5-sec');
        sec2.appendChild(h('h4', '', '2 · Decide by band'));
        // first an estimate from the histogram, then the exact number of open ones (scores inside a bin)
        const counts = (band: Band) => this.#hist.reduce((acc, bin, i) => acc + (inBand((i + 0.5) / BINS, band) ? bin[0] : 0), 0);
        const exact = (band: Band, set: (n: number) => void) => {
            if (!this.#run || !this.#cls) return;
            void this.#api.openIds(this.#run.id, this.#cls, band).then((ids) => set(ids.length)).catch(() => {});
        };
        const accRate = this.#lastRates.accept ? hitRate(this.#lastRates.accept.ok, this.#lastRates.accept.ok + this.#lastRates.accept.no) : null;
        const rowB = (label: string, band: Band, act: HTMLElement) => {
            const r = h('div', 'rv5-row');
            r.append(h('span', 'grow', label), act);
            sec2.appendChild(r);
        };
        const acc = h('button', 'rv5-btn primary', `✓ Accept ${fmt(counts(b.accept))}`) as HTMLButtonElement;
        acc.type = 'button';
        acc.title = `Accept every open ${name} suggestion ≥ ${this.#hi.toFixed(2)} in the view`;
        acc.addEventListener('click', () => void this.#acceptBand(b.accept, accRate ? `accepted by sample, ${pct(accRate.p)} (n = ${accRate.n})` : 'accepted by band'));
        exact(b.accept, (n) => { acc.textContent = `✓ Accept ${fmt(n)}`; acc.disabled = !n; });
        rowB(`≥ ${this.#hi.toFixed(2)}`, b.accept, acc);
        const queue = h('button', 'rv5-btn', `→ Review queue ${fmt(counts(b.byHand))}`) as HTMLButtonElement;
        queue.type = 'button';
        queue.title = 'Show the open suggestions of this band in the grid, to decide one by one';
        queue.addEventListener('click', () => {
            this.#mode = { kind: 'band', band: { ...b.byHand }, label: `${this.#lo.toFixed(2)}–${this.#hi.toFixed(2)}` };
            this.#clearSel();
            void this.#loadTiles(true);
        });
        exact(b.byHand, (n) => { queue.textContent = `→ Review queue ${fmt(n)}`; });
        rowB(`${this.#lo.toFixed(2)} – ${this.#hi.toFixed(2)}`, b.byHand, queue);
        const lo = h('input', 'rv5-lo') as HTMLInputElement;
        lo.type = 'number'; lo.min = '0'; lo.max = '0.99'; lo.step = '0.05'; lo.value = this.#lo.toFixed(2);
        lo.title = 'Lower bound of the “by hand” band';
        lo.addEventListener('change', () => { this.#lo = Math.min(this.#hi - 0.01, Math.max(0, Number(lo.value) || 0)); this.#clearSamples(); this.#renderCheck(); });
        const leave = h('span', 'rv5-muted', `leave open ${fmt(counts(b.leave))}`);
        exact(b.leave, (n) => { leave.textContent = `leave open ${fmt(n)}`; });
        const lw = h('span', 'rv5-lw'); lw.append('< ', lo);
        const r3 = h('div', 'rv5-row'); r3.append(lw, leave);
        sec2.appendChild(r3);
        el.appendChild(sec2);
        const note = h('div', 'rv5-note');
        note.innerHTML = `Accepted become labels <b></b>, origin <i></i>${accRate ? `, note <i>“accepted by sample, ${pct(accRate.p)}”</i>` : ''}. Undo as one step. Rejected stay as <b>absent</b> labels (useful for training).`;
        note.querySelector('b')!.textContent = name;
        note.querySelector('i')!.textContent = runLabel(this.#run);   // may come from an imported file
        el.appendChild(note);
    }

    #lastRates: Record<'accept' | 'byHand', { ok: number; no: number; n: number } | null> = { accept: null, byHand: null };

    // ── names of groups ───────────────────────────────────────────

    #canMove() { return !!this.#api.move && !!this.#api.together && !!this.#api.askName && !!this.#run && canName(this.#run.kind); }
    /** Made by "Group similar calls": scores say how near a call is to the middle of its group. */
    #isGroups() { return !!this.#run?.model.startsWith('Groups: '); }
    /** Names people gave in this run, for one-click joining. */
    #names() { return this.#species.map((s) => s.class).filter((c) => c !== this.#cls && !isGroupName(c)).slice(0, 12); }

    async #nameGroup() {
        const run = this.#run, cls = this.#cls, sp = this.#species.find((s) => s.class === cls), view = this.#api.frozen();
        if (!run || !cls || !sp || !this.#canMove()) return;
        const got = await this.#api.askName!({ title: 'Name this group', text: `${this.#api.name(cls)}: ${fmt(sp.detections)} calls. The best matches come first; look at the last ones too before you accept all.`,
            names: this.#names(), ...(isGroupName(cls) ? { value: '' } : { value: this.#api.name(cls), cls }), accept: sp.open });
        if (got && (got.accept || got.name !== cls)) await this.#change(async () => {
            // the calls of the view, like every decision here: what is hidden by the filter keeps its name and its labels
            if (await this.#rename(run, cls, got.name, await this.#allTiles(run.id, cls, { min: null, max: null }, view), got.accept) && this.#cls === cls) this.#cls = got.name;   // unless another group was opened meanwhile
            await this.refresh();
        });
        this.gridEl.focus();
    }

    async #moveSelected() {
        const run = this.#run, cls = this.#cls, tiles = this.#tiles.filter((t) => this.#sel.has(t.id));
        if (!run || !cls || !tiles.length || !this.#canMove()) return;
        const got = await this.#api.askName!({ title: `Move ${fmt(tiles.length)} call${tiles.length === 1 ? '' : 's'}`, text: 'To which group or name?',
            names: this.#species.map((s) => s.class).filter((c) => c !== cls).slice(0, 12), value: '', accept: 0 });
        if (got && got.name !== cls) await this.#change(async () => {
            if (await this.#rename(run, cls, got.name, tiles, false)) this.#clearSel();
            await this.#afterDecision();
        });
        this.gridEl.focus();
    }

    /** After the decisions before it are stored; what goes wrong is said in the bar. */
    #change(f: () => Promise<void>) {
        return this.serial(f).catch((e) => { console.warn('[review] name', e); this.#note(`Not stored: ${String(e?.message ?? e)}`); });
    }

    /** Give calls another name. Labels made from them (accepted) go along; `acceptOpen` accepts the open ones too. One step to undo. */
    async #rename(run: ViewRun, cls: string, to: string, tiles: Tile[], acceptOpen: boolean): Promise<boolean> {
        const open = acceptOpen ? tiles.filter((t) => t.state === 'open') : [];
        let moved = true;
        try {
            await this.#api.together!(async () => {
                // nothing is accepted under a name the calls did not get
                if (to !== cls && await this.#api.move!(run.id, { ids: tiles.map((t) => t.id) }, to) === null) { moved = false; return; }
                if (open.length) await this.#api.decide(this.#dets(open, run, to), 'accepted', 'accepted as a group');
            }, `${fmt(tiles.length)} call${tiles.length === 1 ? '' : 's'} → ${this.#api.name(to)}`);
            return moved;
        } catch (e) { this.#note(`Not stored: ${String((e as any)?.message ?? e)}`); return false; }
    }

    /** Every detection of a class in the view (in pages: a class may hold thousands). */
    async #allTiles(runId: number, cls: string, band: Band, view: Pick<ReviewApi, 'tiles'>): Promise<Tile[]> {
        const out: Tile[] = [];
        for (;;) {
            const page = await view.tiles(runId, cls, band, out.length, 1000);
            out.push(...page);
            if (page.length < 1000) return out;
        }
    }

    // ── interaction ───────────────────────────────────────────────

    #showSample(which: 'accept' | 'byHand') {
        this.#mode = { kind: 'sample', which };
        this.#samples[which] = null;
        this.#lastRates[which] = null;
        this.#clearSel();
        void this.#loadTiles(true).then(() => { this.#renderCheck(); this.gridEl.focus(); });
    }

    #click(i: number, e: MouseEvent) {
        const t = this.#tiles[i];
        if (!t) return;
        if (e.shiftKey && this.#anchor != null) {
            const [a, b] = [Math.min(this.#anchor, i), Math.min(this.#tiles.length - 1, Math.max(this.#anchor, i))];
            if (!e.ctrlKey && !e.metaKey) this.#sel.clear();
            for (let k = a; k <= b; k++) this.#sel.add(this.#tiles[k].id);
        } else if (e.ctrlKey || e.metaKey) {
            if (this.#sel.has(t.id)) this.#sel.delete(t.id); else this.#sel.add(t.id);
            this.#anchor = i;
        } else {
            this.#sel.clear(); this.#sel.add(t.id); this.#anchor = i;
        }
        this.#focus = t.id;
        this.#renderSelection();
        this.gridEl.focus();
        if (!e.shiftKey && !e.ctrlKey && !e.metaKey && e.detail < 2) this.#playSelected();
    }

    #renderSelection() {
        for (const tile of this.gridEl.querySelectorAll<HTMLElement>('.rv5-tile')) {
            const t = this.#tiles[Number(tile.dataset.i)];
            if (!t) continue;
            tile.classList.toggle('sel', this.#sel.has(t.id));
            tile.classList.toggle('cur', this.#focus === t.id);
            this.#mark(tile, t);
        }
        const n = this.gridEl.querySelector('.rv5-seln');
        if (n) n.textContent = this.#sel.size ? `${this.#sel.size} selected` : 'Nothing selected';
        for (const b of this.gridEl.querySelectorAll<HTMLButtonElement>('.rv5-act .rv5-btn:not(.rv5-auto)')) b.disabled = !this.#sel.size;
    }

    /** Where the call is in its picture, when the tile shows more than the call. */
    #box(tile: HTMLElement, t: Tile, top = this.#top ||= tileTop(this.#tiles)) {
        tile.querySelector('.rv5-box')?.remove();
        if (!tilePad(t) || !t.f1) return;
        const s = tileSpan(t), b = h('i', 'rv5-box');
        const x = (v: number) => `${((v - s.t0) / (s.t1 - s.t0)) * 100}%`, y = (f: number) => (1 - Math.min(top, f) / top) * 62;
        b.style.left = x(t.t0); b.style.width = `calc(${x(t.t1)} - ${x(t.t0)})`;
        b.style.top = `${y(t.f1)}px`; b.style.height = `${Math.max(3, y(t.f0 ?? 0) - y(t.f1))}px`;
        tile.appendChild(b);
    }

    /** Decision state of a tile (class and mark). */
    #mark(tile: HTMLElement, t: Tile) {
        for (const s of ['open', 'accepted', 'rejected', 'unsure']) tile.classList.toggle(s, t.state === s);
        const m = this.#sel.has(t.id) ? '' : MARK[t.state] ?? '';
        const old = tile.querySelector('.stt');
        if (!m) old?.remove();
        else if (old) old.textContent = m;
        else tile.appendChild(h('span', 'stt', m));
    }

    /** Shortcuts of the space, wherever its focus is (keymap: setKeyTarget). */
    onKey(e: KeyboardEvent) {
        const k = e.key.toLowerCase();
        const map: Record<string, Decision> = { a: 'accepted', x: 'rejected', u: 'unsure', o: 'open' };
        if (map[k] && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            this.#decideSel(map[k]);
        } else if ((k === 'n' || k === 'm') && !e.ctrlKey && !e.metaKey && !e.altKey && this.#canMove()) {
            e.preventDefault();
            void (k === 'n' ? this.#nameGroup() : this.#moveSelected());
        } else if (k === 'z' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
            e.preventDefault();
            void this.serial(async () => {
                // back on what was taken back, as before the decision
                const undone = await this.#api.undo();
                if (!undone) { this.#note('Nothing to undo.'); return; }
                this.#note('');
                const ids = undone.filter((id) => this.#tiles.some((t) => t.id === id));
                if (!ids.length) return;
                this.#sel = new Set(ids); this.#focus = ids[0];
                this.#renderSelection();
                this.#reveal(this.#tiles.findIndex((t) => t.id === ids[0]));
            }).catch((err) => { console.warn('[review] undo', err); this.#note(`Not undone: ${String(err?.message ?? err)}. Ctrl Z tries again.`); });
        } else if (k === 'a' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            for (const t of this.#tiles) this.#sel.add(t.id);
            this.#renderSelection();
        } else if (k === 'escape') {
            this.#sel.clear(); this.#waiting = null; this.#renderSelection();   // the focus stays: arrows go on from there
        } else if (k === ' ') {
            e.preventDefault();
            if (this.#playing) { this.stopSound(); return; }
            const t = this.#tiles.find((x) => x.id === this.#focus) ?? this.#tiles[0];
            if (t && this.#focus !== t.id) { this.#focus = t.id; this.#sel = new Set([t.id]); this.#anchor = 0; this.#renderSelection(); }
            this.#play(t);
        } else if (k.startsWith('arrow')) {
            e.preventDefault();
            const j = moveIndex(this.#tiles.findIndex((t) => t.id === this.#focus), e.key, this.#columns(), this.#tiles.length);
            const t = this.#tiles[j];
            if (!t) return;
            this.#focus = t.id;
            if (e.shiftKey) this.#sel.add(t.id); else { this.#sel = new Set([t.id]); this.#anchor = j; }
            this.#renderSelection();
            this.#reveal(j);
            if (!e.shiftKey) this.#playSelected();
        } else if (k === 'enter') {
            const t = this.#tiles.find((x) => x.id === this.#focus);
            if (t) this.#api.open(t, this.#cls!);
        }
    }

    /** Tiles per row, as laid out now. */
    #columns() {
        const g = this.gridEl.querySelector('.rv5-tiles');
        return g ? Math.max(1, getComputedStyle(g).gridTemplateColumns.split(' ').length) : 1;
    }

    #reveal(i: number) { this.gridEl.querySelector(`.rv5-tile[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' }); }

    // ── listening ─────────────────────────────────────────────────

    #playing: { id: number; t: number } | null = null;
    #autoplay() { return this.#api.autoplay?.get() ?? true; }

    /** The selected tile is heard at once (unless switched off); the one after it is fetched ahead. */
    #playSelected() {
        if (!this.#autoplay()) return;
        this.#play(this.#tiles.find((t) => t.id === this.#focus));
    }

    #play(t: Tile | undefined) {
        const clips = this.#api.clips;
        if (!clips || !t) return;
        const root = this.#api.root();
        const ref = (x: Tile) => ({ root, recordingId: x.recordingId, ...tileSpan(x) });
        const mine = { id: t.id, t: tileSpan(t).t0 };
        void clips.play(ref(t), {
            onTime: (at) => { mine.t = at; this.#showPlaying(); },
            onEnd: ({ error }) => {
                if (this.#playing === mine) this.#playing = null;
                this.#showPlaying();
                if (error) this.#note(`Cannot play this recording: ${error}`);
            },
        }, { boost: true });
        this.#playing = mine;
        this.#note('');
        this.#showPlaying();
        const next = this.#tiles[this.#tiles.indexOf(t) + 1];
        if (next) clips.preload(ref(next));
    }

    stopSound() { if (this.#playing) this.#api.clips?.stop(); }

    #noteText = '';   // stays when the grid is drawn again
    #hint() { return `${this.#api.clips ? 'Space play / stop · ' : ''}Shift-click range · Ctrl-click add · Ctrl Z undo · Enter opens in editor`; }
    /** Message in place of the hint; '' = the hint again. */
    #note(text: string) {
        this.#noteText = text;
        const n = this.gridEl.querySelector('.rv5-hint');
        if (n) n.textContent = text || this.#hint();
    }

    /** Playhead on the tile that sounds. */
    #showPlaying() {
        const p = this.#playing;
        const i = p ? this.#tiles.findIndex((t) => t.id === p.id) : -1;
        const tile = i < 0 ? null : this.gridEl.querySelector<HTMLElement>(`.rv5-tile[data-i="${i}"]`);
        let head = this.gridEl.querySelector<HTMLElement>('.rv5-playhead');
        if (!tile || !p) { head?.remove(); return; }
        if (!head) head = h('i', 'rv5-playhead');
        if (head.parentElement !== tile) tile.appendChild(head);
        const s = tileSpan(this.#tiles[i]);
        head.style.left = `${Math.min(100, Math.max(0, ((p.t - s.t0) / (s.t1 - s.t0)) * 100))}%`;
    }

    #dets(tiles: Tile[], run = this.#run!, cls = this.#cls!): ReviewDet[] {
        const runUid = run.uid;
        return tiles.map((t) => ({ id: t.id, t0: t.t0, t1: t.t1, f0: t.f0, f1: t.f1, score: t.score, cls, runUid }));
    }

    #queue: Promise<unknown> = Promise.resolve();
    #pending = 0;

    /** Run a change after all changes before it (decisions, bands, undo): each starts from what the one before left. */
    serial<T>(change: () => Promise<T>): Promise<T> {
        const p = this.#queue.then(change);
        this.#queue = p.catch(() => { /* its caller reports it */ });
        return p;
    }

    /** Everything decided so far is stored (before the page goes). */
    async drain() {
        for (let q: unknown = null; q !== this.#queue;) { q = this.#queue; await q; }
    }

    /** Go to the next tile from `from` on, an open one if there is one. */
    #goOn(from: number, openOnly: boolean, play = true) {
        const open = openOnly ? this.#tiles.findIndex((t, i) => i >= from && t.state === 'open') : -1;
        const j = open >= 0 ? open : from, next = this.#tiles[j];
        if (!next) { this.#clearSel(); this.#renderSelection(); return false; }   // or the same tile would be decided again
        this.#sel = new Set([next.id]); this.#focus = next.id; this.#anchor = j;
        this.#renderSelection();
        this.#reveal(j);
        if (play) this.#playSelected();
        return true;
    }

    /** The last loaded tile was decided: go on from here as soon as the next page is there. */
    #waiting: { from: number; openOnly: boolean } | null = null;

    /** Go on with the next page, unless something was selected meanwhile. Called whenever tiles have arrived. */
    #resume() {
        const w = this.#waiting;
        if (!w) return;
        if (!this.#sel.size && w.from >= this.#tiles.length && !this.#done) { void this.#loadTiles(false); return; }
        this.#waiting = null;
        // the page may be left by now: no sound out of nowhere
        if (!this.#sel.size) this.#goOn(w.from, w.openOnly, this.gridEl.getClientRects().length > 0);
    }

    /** Decide the selection and go on at once; storing follows in order, so keys can be pressed faster than the catalog writes. */
    #decideSel(d: Decision) {
        const tiles = this.#tiles.filter((t) => this.#sel.has(t.id));
        if (!tiles.length || !this.#run) return;
        const m = this.#mode, ctx = this.#ctx;
        const note = m.kind === 'sample' ? 'checked in sample' : 'checked in Review';
        const dets = this.#dets(tiles);
        const before = tiles.map((t) => t.state);
        for (const t of tiles) t.state = d;
        // next open tile after the last decided one, else simply the next
        const last = Math.max(...tiles.map((t) => this.#tiles.indexOf(t)));
        this.#note('');
        if (!this.#goOn(last + 1, d !== 'open')) {
            this.stopSound();
            if (!this.#done) { this.#waiting = { from: last + 1, openOnly: d !== 'open' }; this.#resume(); }
        }
        this.#pending++;
        void this.serial(async () => {
            let ok = false;
            try { ok = !!await this.#api.decide(dets, d, note); }
            catch (e) { console.warn('[review] decide', e); this.#note(`Not stored: ${String((e as any)?.message ?? e)}`); }
            this.#pending--;
            if (!ok) {   // back to what the catalog holds, selection included
                tiles.forEach((t, i) => { if (t.state === d) t.state = before[i]; });
                if (ctx === this.#ctx) {
                    this.stopSound();
                    this.#sel = new Set(tiles.map((t) => t.id)); this.#focus = tiles[0].id;
                    this.#renderSelection();
                }
            }
            if (!this.#pending) await this.#afterDecision();   // counts once, after the last of a quick series
        }).catch((e) => console.warn('[review] refresh', e));
    }

    async #acceptBand(band: Band, note: string) {
        const run = this.#run, cls = this.#cls, view = this.#api.frozen();   // what the button said, also if another species or filter is chosen meanwhile
        if (!run || !cls) return;
        // what is open is asked after the decisions before this one are stored
        await this.serial(() => this.#storeBand(view, run, cls, band, note))
            .catch((e) => { console.warn('[review] band', e); this.#note(`Not stored: ${String(e?.message ?? e)}`); });
    }

    async #storeBand(view: Pick<ReviewApi, 'tiles' | 'openIds'>, run: ViewRun, cls: string, band: Band, note: string) {
        const ids = await view.openIds(run.id, cls, band);
        if (!ids.length) return;
        const tiles = (await this.#allTiles(run.id, cls, band, view)).filter((t) => t.state === 'open');
        const dets = this.#dets(tiles, run, cls);
        await this.#api.decide(dets, 'accepted', note);
        await this.#afterDecision();
    }

    /** Refresh counts, histogram and tiles after a decision or an undo. */
    async #afterDecision() {
        if (!this.#run || !this.#cls) return;
        const ctx = this.#ctx;
        const [species, hist, runs] = await Promise.all([
            this.#api.species(this.#run.id, 0).catch(() => this.#species),
            this.#api.histogram(this.#run.id, this.#cls, BINS).catch(() => this.#hist),
            this.#api.runs().catch(() => this.#runs),
        ]);
        if (ctx !== this.#ctx || this.#pending) return;   // another species or run loads its own
        // its last call went to another name, or came back from it: nothing left to show here
        if (!species.some((s) => s.class === this.#cls)) { await this.refresh(); return; }
        this.#species = lastUngrouped(species); this.#hist = hist; this.#runs = runs;
        this.#run = runs.find((r) => r.id === this.#run!.id) || this.#run;
        this.#api.badge?.(this.#run!.open);
        this.#renderSpecies();
        if (this.#mode.kind === 'sample') {
            await this.#loadTiles(true);   // same seed and size: the sample with its new states
        } else {
            const n = Math.max(PAGE, this.#tiles.length);
            const gen = ++this.#tileGen;
            this.#loading = false;
            const run = this.#run!, cls = this.#cls, band = this.#band();
            const got: Tile[] = [];
            let end = false;
            while (got.length < n && !end) {   // in pages: one answer is limited to 2000 tiles
                const want = Math.min(1000, n - got.length);
                const page = await this.#api.tiles(run.id, cls, band, got.length, want).catch(() => []);
                if (gen !== this.#tileGen || this.#pending) return;   // decided meanwhile: the refresh after that one shows it
                got.push(...page);
                end = page.length < want;
            }
            this.#tiles = got; this.#done = end;
            const there = new Set(got.map((t) => t.id));
            this.#sel = new Set([...this.#sel].filter((id) => there.has(id)));   // selection as it is now
            this.#renderGrid();
            void this.#loadImages();
            this.#resume();   // a page on its way was dropped by this refresh
        }
        this.#renderCheck();
    }

    /** After an undo elsewhere (toast). */
    async reload() { await this.#afterDecision(); }
}
