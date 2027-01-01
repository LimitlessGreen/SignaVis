// analyse-view.ts — page "Analyse" (Lite): every call of the view with its measurements
//
// Four panels with one state:
// - source:   whose calls (own labels, a run from a score on), measuring, species
// - table:    calls with chosen columns; click selects here and in the plots, Space plays, Enter opens
// - plots:    scatter of two measurements, distribution of one (all calls, or species side by side)
// - activity: calls per recorded hour by hour, day, week, month or site; day × hour picture
// Up to three species get a colour each when chosen; with none chosen all calls are shown.

import {
    activity, activityCsv, callClock, callsCsv, classCounts, columns, dayHour, fileName, format, histogram, perClass, sorted, summary, summaryCsv, tagKeys,
    type ActivityBy, type ActivityData, type Call, type CallSource, type Column,
} from '../../../app/lite/calls-analysis.ts';
import type { ClipPlayer } from '../../../app/clip-player.ts';
import { h, num, seriesVar } from '../../charts/chart.ts';
import { BoxChart, CategoryChart, DayHourChart, HistogramChart } from '../../charts/plots.ts';
import { Scatter } from '../../charts/scatter.ts';
import { showContextMenu } from '../../components/context-menu/context-menu.ts';
import { VirtualTable } from '../../components/virtual-table.ts';
import { button, figureItems, figureMenu, select, type Figure, type SaveFile } from './parts.ts';

export interface AnalyseRun { id: number; label: string; detections: number }

export interface AnalyseApi {
    root(): string;
    /** Identity of the current view (filter). */
    viewKey(): string;
    runs(): Promise<AnalyseRun[]>;
    /** `floorHz`: where calls without a frequency range are measured from. */
    calls(source: CallSource, floorHz: number, limit: number): Promise<{ calls: Call[]; total: number }>;
    activity(source: CallSource, top: number): Promise<ActivityData>;
    /** Queue the measuring of the calls that have no values yet. */
    measure(source: CallSource, floorHz: number): Promise<void>;
    /** Progress text while measuring goes on. */
    measuring(): string | null;
    name(cls: string): string;
    open(c: Call): void;
    save: SaveFile;
    clips?: Pick<ClipPlayer, 'play' | 'stop' | 'clip'>;
    /** Calls as clips: page Deliver with this source and these species. */
    deliver?(source: CallSource, classes: string[]): void;
    /** Group these calls by what they look like / name them by the own labels (asks for settings). */
    group?(source: CallSource, calls: Call[], total: number): void;
    nameCalls?(source: CallSource, calls: Call[], total: number): void;
    /** The recordings a run searched without finding anything (from a score on). */
    showEmpty?(runId: number, minScore: number): void;
    /** Ask and remove a run. */
    deleteRun?(id: number, label: string): void;
    prefs: { get(): string | null; set(v: string): void };
}

interface Prefs { cols?: string[]; widths?: Record<string, number>; x?: string; y?: string; dist?: string; by?: ActivityBy | 'dayhour'; show?: 'rate' | 'calls'; minScore?: number; floor?: number }

const LIMIT = 50_000;
/** So many calls are measured without asking when the page is opened. */
const AUTO_MEASURE = 500;
const BY: [ActivityBy | 'dayhour', string][] = [['hour', 'Hour of day'], ['dayhour', 'Day and hour'], ['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['site', 'Site']];

export class AnalyseView {
    readonly sourceEl = h('div', 'ana ana-source');
    readonly tableEl = h('div', 'ana ana-table');
    readonly plotsEl = h('div', 'ana ana-plots');
    readonly activityEl = h('div', 'ana ana-activity');
    #api: AnalyseApi;
    #cols: Column[];
    #p: Prefs;
    #runs: AnalyseRun[] = [];
    #source: CallSource | null = null;
    #calls: Call[] = [];
    #total = 0;
    #act: ActivityData | null = null;
    /** Chosen species → colour slot (0 = no colour left). */
    #chosen = new Map<string, number>();
    #framed: Set<string> | null = null;
    #sort: { col: string; desc: boolean } | null = null;
    #find = '';
    #table: VirtualTable<Call>;
    #scatter = new Scatter();
    #hist = new HistogramChart();
    #box = new BoxChart();
    #actChart = new CategoryChart('Activity');
    #dayHour = new DayHourChart();
    #distBody = h('div', 'ana-chart');
    #sum = h('div', 'ana-sum');
    #head = h('div', 'ana-bar');
    #foot = h('div', 'ana-foot');
    #note = h('p', 'ana-note');
    #status = h('div', 'ana-status');
    #species = h('div', 'ana-splist');
    #srcBar = h('div', 'ana-srcbar');
    #actHead = h('div', 'ana-bar');
    #actNote = h('p', 'ana-note');
    #shownRows: Call[] = [];
    #gen = 0;
    #key = '';
    #autoFor = '';

    constructor(api: AnalyseApi) {
        this.#api = api;
        this.#cols = columns(api.name);
        try { this.#p = JSON.parse(api.prefs.get() || '{}') || {}; } catch { this.#p = {}; }
        this.#table = new VirtualTable<Call>({
            label: 'Calls', id: (c) => c.item, text: (c, k) => { const col = this.#col(k)!; return format(col, col.get(c)); },
            swatch: (c) => (this.#slot(c) ? seriesVar(this.#slot(c)) : null),
            onSort: (col) => {
                this.#sort = this.#sort?.col === col ? (this.#sort.desc ? null : { col, desc: true }) : { col, desc: false };
                this.#renderTable();
            },
            onSelect: (_ids, c) => { this.#renderFoot(); this.#drawScatter(); if (this.#api.clips?.clip && c) this.#play(c); },
            onOpen: (c) => this.#api.open(c),
            onMark: () => { this.#renderFoot(); this.#drawScatter(); },
            onMenu: (x, y, rows) => this.#rowMenu(x, y, rows),
            onWidth: (k, w) => { (this.#p.widths ??= {})[k] = Math.round(w); this.#keep(); },
        });
        this.tableEl.append(this.#head, this.#table.el, this.#foot);
        this.tableEl.addEventListener('contextmenu', (e) => { if ((e.target as Element).closest('.vt-head')) { e.preventDefault(); this.#columnMenu(e.clientX, e.clientY); } });
        this.sourceEl.append(this.#srcBar, this.#status, this.#species);
        this.#scatter.onPick = (i, open) => {
            const c = this.#shownRows[i];
            if (!c) { this.#table.select([]); this.#renderFoot(); this.#drawScatter(); return; }
            if (open) { this.#api.open(c); return; }
            this.#table.select([c.item]);
            this.#renderFoot(); this.#drawScatter();
            this.#play(c);
        };
        this.#scatter.onFrame = (points) => {
            this.#framed = points.length ? new Set(points.map((i) => this.#shownRows[i].item)) : null;
            this.#renderAll();
        };
        this.#buildPlots();
        this.#buildActivity();
        this.#renderSource();
        this.#renderTable();
    }

    // ── data ──────────────────────────────────────────────────────────

    /** The page became visible. */
    shown() { void this.refresh(); }

    /** View, labels or runs may have changed. */
    async refresh() {
        const gen = ++this.#gen;
        const key = this.#api.viewKey();
        const runs = await this.#api.runs().catch(() => []);
        if (gen !== this.#gen) return;
        this.#runs = runs;
        const s = this.#source;
        if (s?.kind === 'run' && !runs.some((r) => r.id === s.runId)) this.#source = null;
        if (!this.#source) {
            // own labels when there are any, else the newest run
            const own = await this.#api.calls({ kind: 'labels' }, 0, 1).catch(() => ({ calls: [], total: 0 }));
            if (gen !== this.#gen) return;
            this.#source = own.total || !runs.length ? { kind: 'labels' } : { kind: 'run', runId: runs[0].id, minScore: this.#p.minScore ?? 0.5 };
        }
        if (key !== this.#key) { this.#framed = null; this.#key = key; }
        await this.#load(gen);
    }

    async #load(gen = ++this.#gen) {
        const src = this.#source!;
        for (const e of [this.tableEl, this.plotsEl, this.activityEl]) e.classList.add('is-loading');
        try {
            const [got, act] = await Promise.all([this.#api.calls(src, this.#floor, LIMIT), this.#api.activity(src, 200)]);
            if (gen !== this.#gen) return;
            this.#calls = got.calls; this.#total = got.total; this.#act = act;
            this.#cols = columns(this.#api.name, tagKeys(got.calls));
            this.#error = '';
        } catch (e) {
            if (gen !== this.#gen) return;
            this.#calls = []; this.#total = 0; this.#act = null;
            this.#error = String((e as Error)?.message || e);
        }
        for (const e of [this.tableEl, this.plotsEl, this.activityEl]) e.classList.remove('is-loading');
        const have = new Set(this.#calls.map((c) => c.class));
        for (const c of this.#chosen.keys()) if (!have.has(c)) this.#chosen.delete(c);
        this.#renderSource();
        this.#renderAll();
        const open = this.#open();
        const auto = `${this.#floor}|${this.#key}|${JSON.stringify(src)}|${this.#calls.length}`;
        if (open && open <= AUTO_MEASURE && !this.#api.measuring() && this.#autoFor !== auto) { this.#autoFor = auto; void this.#measure(); }
    }
    #error = '';

    /** A task went on or ended. */
    jobChanged(ended: boolean) {
        this.#renderStatus();
        if (ended && this.#source) void this.refresh();
    }

    /** Calls of a run chosen elsewhere (Review, detectors). */
    async show(source: CallSource) { this.#source = source; this.#framed = null; await this.refresh(); }

    /** Group the calls shown, or name them by the own labels (buttons, menu Analyse). */
    async sortCalls(how: 'group' | 'name') {
        // finds, not labels: those have a name
        if (this.#source?.kind !== 'run') {
            const made = /^(Groups|By my labels): /;   // sorted already
            const run = this.#runs.find((r) => r.detections && !made.test(r.label)) ?? this.#runs.find((r) => r.detections);
            if (!run) { this.#error = 'Nothing to sort yet: let a detector find the calls first (Analyse › Detectors).'; this.#renderStatus(); return; }
            this.#source = { kind: 'run', runId: run.id, minScore: this.#p.minScore ?? 0.5 };
            await this.#load();
        }
        const s = this.#source!;
        if (how === 'group') this.#api.group?.(s, this.#calls, this.#total);
        else this.#api.nameCalls?.(s, this.#calls, this.#total);
    }

    get #floor() { return this.#p.floor ?? 250; }
    #open() { return this.#calls.reduce((n, c) => n + (c.measured ? 0 : 1), 0); }
    async #measure() {
        this.#error = '';
        try { await this.#api.measure(this.#source!, this.#floor); } catch (e) { this.#error = String((e as Error)?.message || e); }
        this.#renderStatus();
    }

    #col(key: string) { return this.#cols.find((c) => c.key === key); }
    #keep() { this.#api.prefs.set(JSON.stringify(this.#p)); }
    #slot(c: Call) { return this.#chosen.get(c.class) ?? 0; }

    /** Calls of the chosen species (all when none is), before the frame. */
    #ofSpecies() { return this.#chosen.size ? this.#calls.filter((c) => this.#chosen.has(c.class)) : this.#calls; }

    #rows() {
        let rows = this.#ofSpecies();
        if (this.#framed) rows = rows.filter((c) => this.#framed!.has(c.item));
        const q = this.#find.trim().toLowerCase();
        if (q) rows = rows.filter((c) => [this.#api.name(c.class), c.class, c.path, c.site].some((t) => t?.toLowerCase().includes(q)));
        const col = this.#sort && this.#col(this.#sort.col);
        return col ? sorted(rows, col, this.#sort!.desc) : rows;
    }

    // ── source ────────────────────────────────────────────────────────

    #renderSource() {
        const s = this.#source;
        const bar = this.#srcBar;
        const src = select('ana-select', 'Whose calls', [['labels', 'My labels'], ...this.#runs.map((r): [string, string] => [String(r.id), `${r.label} · ${num(r.detections)}`])],
            s?.kind === 'run' ? String(s.runId) : 'labels', (v) => {
                this.#source = v === 'labels' ? { kind: 'labels' } : { kind: 'run', runId: Number(v), minScore: this.#p.minScore ?? 0.5 };
                this.#framed = null; this.#sort = null;
                void this.#load();
            });
        const pick = h('div', 'ana-pick');
        pick.append(src);
        if (s?.kind === 'run' && this.#api.deleteRun) {
            const run = this.#runs.find((r) => r.id === s.runId);
            if (run) pick.append(button('⋯', () => { const r = pick.getBoundingClientRect(); showContextMenu({ x: r.right - 30, y: r.bottom + 4, items: [...(this.#api.showEmpty ? [{ label: 'Recordings without a find', hint: 'Browse', action: () => this.#api.showEmpty!(run.id, s.minScore) }, { separator: true }] : []), { label: 'Delete this run…', danger: true, action: () => this.#api.deleteRun!(run.id, run.label) }] }); }, 'ana-btn ana-more', 'This run'));
        }
        bar.replaceChildren(h('label', 'ana-lab', 'Calls from'), pick);
        if (s?.kind === 'run') {
            const row = h('label', 'ana-range'), r = h('input'), v = h('b', '', s.minScore.toFixed(2));
            r.type = 'range'; r.min = '0'; r.max = '0.99'; r.step = '0.01'; r.value = String(s.minScore);
            r.oninput = () => { v.textContent = Number(r.value).toFixed(2); };
            r.onchange = () => { this.#p.minScore = Number(r.value); this.#keep(); this.#source = { ...s, minScore: Number(r.value) }; void this.#load(); };
            row.append(h('span', '', 'Score from'), r, v);
            bar.append(row);
        }
        if (this.#calls.some((c) => c.f0 == null && c.f1 == null)) {
            const row = h('label', 'ana-range');
            row.title = 'Calls without a frequency range (BirdNET windows, labels of time only) are measured over the whole band from here on, so that wind and traffic below do not decide their peak frequency';
            row.append(h('span', '', 'Without range: from'), select('ana-select', 'Lower limit of calls without a frequency range', [0, 100, 250, 500, 1000, 2000, 10_000].map((f): [string, string] => [String(f), `${num(f)} Hz`]), String(this.#floor),
                (v) => { this.#p.floor = Number(v); this.#keep(); void this.#load(); }));
            bar.append(row);
        }
        if (s?.kind === 'run' && this.#api.group && this.#calls.length > 1) {
            const sort = h('div', 'ana-sortcalls');
            sort.append(button('Group similar…', () => void this.sortCalls('group'), 'ana-btn', 'Put calls that look alike together, to name them group by group in Review'));
            sort.append(button('Name by my labels…', () => void this.sortCalls('name'), 'ana-btn', 'Give each call the name of the labels it looks most like'));
            bar.append(sort);
        }
        this.#renderStatus();
        const counts = classCounts(this.#calls);
        const max = counts[0]?.n || 1;
        const all = button('All species', () => { this.#chosen.clear(); this.#framed = null; this.#renderSource(); this.#renderAll(); }, `ana-sp ana-sp--all${this.#chosen.size ? '' : ' is-on'}`);
        all.append(h('span', 'ana-n', num(this.#calls.length)));
        this.#species.replaceChildren(...(counts.length ? [all] : []), ...counts.map(({ cls, n }) => {
            const slot = this.#chosen.get(cls);
            const b = button('', () => {}, `ana-sp${slot != null ? ' is-on' : ''}`, 'Click: only this species · Ctrl-click or the box: add it to the comparison');
            const box = h('i', 'ana-sw');
            if (slot != null) box.style.background = seriesVar(slot);
            const bg = h('span', 'ana-spbar');
            bg.style.width = `${(n / max) * 100}%`;
            b.append(box, h('span', 'ana-spname', this.#api.name(cls)), h('span', 'ana-n', num(n)), bg);
            b.setAttribute('aria-pressed', String(slot != null));
            b.onclick = (e) => this.#choose(cls, e.ctrlKey || e.metaKey || e.target === box);
            return b;
        }));
    }

    #choose(cls: string, add: boolean) {
        if (!add) {
            const only = this.#chosen.size === 1 && this.#chosen.has(cls);
            const slot = this.#chosen.get(cls);
            this.#chosen.clear();
            if (!only) this.#chosen.set(cls, slot || 1);
        } else if (!this.#chosen.delete(cls)) {
            // a species keeps its colour; a new one takes the first free
            const used = new Set(this.#chosen.values());
            this.#chosen.set(cls, [1, 2, 3].find((x) => !used.has(x)) ?? 0);
        }
        this.#framed = null;
        this.#renderSource();
        this.#renderAll();
    }

    #renderStatus() {
        const open = this.#open(), busy = this.#api.measuring();
        const e = this.#status;
        e.replaceChildren();
        if (busy) e.append(h('p', 'ana-busy', busy));
        else if (open) {
            const b = button(`Measure ${num(open)} call${open === 1 ? '' : 's'}`, () => void this.#measure(), 'ana-btn ana-btn--main');
            e.append(b, h('p', 'ana-note', 'Peak and centre frequency, 90 % bandwidth and duration, SNR, entropy … – runs in the background.'));
        }
        if (this.#error) e.append(h('p', 'ana-error', this.#error));
        e.hidden = !e.childElementCount;
    }

    // ── table ─────────────────────────────────────────────────────────

    /** Columns shown: chosen ones, or the standard ones that hold something. */
    #shownCols(): Column[] {
        if (this.#p.cols?.length) return this.#p.cols.map((k) => this.#col(k)).filter((c): c is Column => !!c);
        const some = this.#calls.length > 400 ? this.#calls.slice(0, 400) : this.#calls;
        return this.#cols.filter((c) => (c.standard || c.key === 'score') && (!some.length || some.some((x) => c.get(x) != null)));
    }

    #renderAll() { this.#renderTable(); this.#drawPlots(); this.#drawActivity(); }

    #renderTable() {
        const cols = this.#shownCols();
        const wide: Record<string, number> = { species: 170, recording: 190, site: 100, clock: 140 };
        this.#table.setColumns(cols.map((c) => ({
            key: c.key, label: c.short, title: [c.label + (c.unit ? ` (${c.unit})` : ''), c.hint].filter(Boolean).join(' – '), right: c.num,
            width: this.#p.widths?.[c.key] ?? wide[c.key] ?? Math.max(62, c.short.length * 7.5 + 22),
        })), this.#sort);
        const rows = this.#rows();
        this.#table.setRows(rows);
        const n = h('span', 'ana-count', `${num(rows.length)}${rows.length !== this.#calls.length ? ` of ${num(this.#calls.length)}` : ''} call${rows.length === 1 ? '' : 's'}`);
        if (this.#total > this.#calls.length) n.append(h('span', 'ana-warn', ` · first ${num(this.#calls.length)} of ${num(this.#total)}, raise the score or filter the view`));
        const find = h('input', 'ana-find');
        find.type = 'search'; find.placeholder = 'Find in table'; find.value = this.#find;
        find.oninput = () => { this.#find = find.value; const at = find.selectionStart; this.#renderTable(); const f = this.#head.querySelector<HTMLInputElement>('.ana-find'); f?.focus(); f?.setSelectionRange(at, at); };
        const frame = this.#framed ? button('Framed calls ×', () => { this.#framed = null; this.#renderAll(); }, 'ana-chip', 'Show all calls again') : null;
        this.#head.replaceChildren(n, ...(frame ? [frame] : []), find,
            button('Columns…', () => { const r = this.#head.querySelector('[data-act="cols"]')!.getBoundingClientRect(); this.#columnMenu(r.left, r.bottom + 2); }),
            button('Export ▾', () => { const r = this.#head.querySelector('[data-act="export"]')!.getBoundingClientRect(); this.#exportMenu(r.left, r.bottom + 2); }));
        const b = this.#head.querySelectorAll<HTMLElement>('.ana-btn');
        b[0].dataset.act = 'cols'; b[1].dataset.act = 'export';
        this.#table.el.classList.toggle('is-empty', !rows.length);
        this.#table.el.dataset.empty = this.#calls.length ? 'No call matches.' : this.#source?.kind === 'run' ? 'No detections from this score on.' : 'No labels in this view yet. Draw some in Annotate, or choose a run on the left.';
        this.#renderFoot();
    }

    #renderFoot() {
        const sel = this.#table.selected, c = this.#table.focused;
        this.#foot.replaceChildren(h('span', '', sel.size > 1 ? `${num(sel.size)} selected` : c ? `${this.#api.name(c.class)} · ${fileName(c.path)} · ${callClock(c) ?? `${c.t0.toFixed(1)} s`}` : 'Click a call to see it in the plots'));
        if (c && this.#api.clips) this.#foot.append(button('▶ Play', () => this.#play(c), 'ana-btn', 'Space'));
        if (c) this.#foot.append(button('Open in Annotate', () => this.#api.open(c), 'ana-btn', 'Enter or double-click'));
    }

    #play(c: Call) {
        this.#api.clips?.stop();
        void this.#api.clips?.play({ root: this.#api.root(), recordingId: c.recordingId, t0: Math.max(0, c.t0 - 0.25), t1: c.t1 + 0.25 }, {});
    }

    /** Keys of the page (nothing else has the focus). */
    onKey(e: KeyboardEvent) {
        const t = e.target as HTMLElement;
        if (t.closest?.('input, select, textarea, button')) return;
        if (e.key === ' ') {
            e.preventDefault();
            if (this.#api.clips?.clip) this.#api.clips.stop();
            else if (this.#table.focused) this.#play(this.#table.focused);
        } else if (e.key === 'Escape' && this.#framed) { this.#framed = null; this.#renderAll(); }
    }

    #rowMenu(x: number, y: number, rows: Call[]) {
        const c = this.#table.focused ?? rows[0], many = rows.length > 1, name = this.#api.name(c.class);
        const only = this.#chosen.size === 1 && this.#chosen.has(c.class);
        showContextMenu({ x, y, items: [
            ...(this.#api.clips ? [{ label: 'Play', hint: 'Space', action: () => this.#play(c) }] : []),
            { label: 'Open in Annotate', hint: 'Enter', action: () => this.#api.open(c) },
            { separator: true },
            { label: only ? 'Show all species' : `Only ${name}`, action: () => this.#choose(c.class, false) },
            ...(!this.#chosen.has(c.class) && this.#chosen.size && this.#chosen.size < 3 ? [{ label: `Compare with ${name}`, action: () => this.#choose(c.class, true) }] : []),
            ...(many ? [{ label: `Only these ${num(rows.length)} calls`, action: () => { this.#framed = new Set(rows.map((r) => r.item)); this.#renderAll(); } }] : []),
            { separator: true },
            { label: many ? `Copy ${num(rows.length)} rows` : 'Copy row', hint: 'Ctrl C', action: () => this.#table.copy() },
            { label: many ? 'Save these calls…' : 'Save this call…', hint: 'CSV', action: () => this.#api.save('calls.csv', callsCsv(rows, this.#cols)) },
            { label: 'Select all', hint: 'Ctrl A', action: () => this.#table.selectAll() },
        ] } as any);
    }

    #columnMenu(x: number, y: number) {
        const shown = new Set(this.#shownCols().map((c) => c.key));
        const set = (keys: string[] | undefined) => { this.#p.cols = keys; this.#keep(); this.#renderTable(); };
        showContextMenu({ x, y, className: 'ctx-menu--bar', items: [
            { label: 'Standard columns', action: () => set(undefined) },
            { label: 'All columns', action: () => set(this.#cols.map((c) => c.key)) },
            { separator: true },
            ...this.#cols.map((c) => ({ label: c.label, checked: shown.has(c.key), hint: c.unit, action: () => set(this.#cols.filter((k) => shown.has(k.key) !== (k.key === c.key)).map((k) => k.key)) })),
        ] } as any);
    }

    #exportMenu(x: number, y: number) {
        const rows = this.#rows();
        const cls = classCounts(rows).map((c) => c.cls);
        showContextMenu({ x, y, items: [
            { label: 'Calls with all measurements', hint: 'CSV', action: () => this.#api.save('calls.csv', callsCsv(rows, this.#cols)) },
            { label: 'Summary per species', hint: 'CSV', action: () => this.#api.save('calls-summary.csv', summaryCsv(rows, this.#cols, cls, this.#api.name)) },
            { label: 'Activity', hint: 'CSV', disabled: !this.#act, action: () => this.#api.save(`activity-by-${this.#by === 'dayhour' ? 'hour' : this.#by}.csv`, activityCsv(this.#act!, this.#by === 'dayhour' ? 'hour' : this.#by, this.#chosen.size ? [...this.#chosen.keys()] : this.#act!.classes.slice(0, 200).map((c) => c[0]), this.#api.name)) },
            { separator: true },
            ...([['Scatter plot', this.#scatterFigure()], ['Distribution', this.#distFigure()], ['Activity chart', this.#actFigure()]] as const).map(([label, f]) => ({ label, submenu: figureItems(f, this.#api.save) })),
            ...(this.#api.deliver ? [{ separator: true }, { label: 'Audio clips…', hint: 'Deliver', action: () => this.#api.deliver!(this.#source!, [...this.#chosen.keys()]) }] : []),
        ] } as any);
    }

    // ── plots ─────────────────────────────────────────────────────────

    #numCols(): [string, string][] { return this.#cols.filter((c) => c.num).map((c) => [c.key, c.label.replace('Characteristic', 'Char.') + (c.unit ? ` (${c.unit})` : '')]); }

    /** The colours of the scatter plot are explained beside it, in a figure above it. */
    #scatterFigure = (): Figure => ({ chart: this.#scatter, name: `${this.#p.y}-against-${this.#p.x}`,
        keys: this.#chosen.size ? [...[...this.#chosen].filter(([, s]) => s).map(([cls, slot]) => ({ slot, name: this.#api.name(cls) })), { slot: 0, name: 'other species' }] : [] });
    #distFigure = (): Figure => ({ chart: this.#box.el.parentNode === this.#distBody ? this.#box : this.#hist, name: `distribution-${this.#p.dist}` });
    #actFigure = (): Figure => ({ chart: this.#by === 'dayhour' ? this.#dayHour : this.#actChart, name: `activity-by-${this.#by}` });

    #buildPlots() {
        const p = this.#p;
        const pick = (label: string, key: 'x' | 'y' | 'dist', def: string) => select('ana-select', label, this.#numCols(), p[key] && this.#col(p[key]!) ? p[key]! : (p[key] = def), (v) => { p[key] = v; this.#keep(); this.#drawPlots(); });
        const bar = h('div', 'ana-bar');
        bar.append(pick('Vertical axis', 'y', 'peakFreq'), h('span', 'ana-vs', 'against'), pick('Horizontal axis', 'x', 'dur90'));
        const scat = h('div', 'ana-chart ana-chart--scatter');
        scat.append(this.#scatter.el);
        bar.append(figureMenu(scat, this.#scatterFigure, this.#api.save));
        const bar2 = h('div', 'ana-bar');
        bar2.append(h('span', 'ana-vs', 'Distribution of'), pick('Measurement', 'dist', 'peakFreq'), figureMenu(this.#distBody, this.#distFigure, this.#api.save));
        this.plotsEl.append(bar, scat, this.#note, bar2, this.#distBody, this.#sum);
    }

    #drawPlots() {
        this.#drawScatter();
        const col = this.#col(this.#p.dist!)!;
        const title = col.label + (col.unit ? ` (${col.unit})` : '');
        const rows = this.#framed ? this.#rows() : this.#ofSpecies();
        const cls = classCounts(rows).slice(0, 40).map((c) => c.cls);
        const byClass = cls.length > 1;
        if (byClass) {
            this.#box.set({ rows: perClass(rows, col, cls).map((r) => ({ name: this.#api.name(r.cls), s: r.s, slot: this.#chosen.get(r.cls) ?? 1 })), xTitle: title, digits: col.digits });
            if (!this.#box.el.isConnected) this.#distBody.replaceChildren(this.#box.el);
        } else {
            const v = rows.map((c) => col.get(c) as number | null);
            this.#hist.set({ hist: histogram(v), xTitle: title, digits: col.digits, median: summary(v)?.median ?? null, slot: this.#chosen.get(cls[0]) || 1 });
            if (!this.#hist.el.isConnected) this.#distBody.replaceChildren(this.#hist.el);
        }
        const s = summary(rows.map((c) => col.get(c) as number | null));
        this.#sum.replaceChildren(...(s ? ([['n', num(s.n)], ['median', s.median.toFixed(col.digits)], ['middle half', `${s.q1.toFixed(col.digits)} – ${s.q3.toFixed(col.digits)}`],
            ['mean ± SD', `${s.mean.toFixed(col.digits)}${Number.isFinite(s.sd) ? ` ± ${s.sd.toFixed(col.digits)}` : ''}`], ['range', `${s.min.toFixed(col.digits)} – ${s.max.toFixed(col.digits)}`]] as [string, string][]) : [])
            .map(([k, v]) => { const e = h('span'); e.append(h('small', '', k), h('b', '', v)); return e; }));
    }

    #drawScatter() {
        const x = this.#col(this.#p.x!)!, y = this.#col(this.#p.y!)!;
        // the others stay as grey background when species are chosen
        const rows = (this.#shownRows = this.#calls);
        const sel = this.#table.selected;
        const at = new Set<number>();
        const slot = new Uint8Array(rows.length);
        const xs = new Float64Array(rows.length), ys = new Float64Array(rows.length);
        rows.forEach((c, i) => {
            xs[i] = (x.get(c) as number | null) ?? NaN; ys[i] = (y.get(c) as number | null) ?? NaN;
            slot[i] = this.#chosen.size ? this.#slot(c) : 1;
            if (this.#framed && !this.#framed.has(c.item)) slot[i] = 0;
            if (sel.size && sel.size <= 2000 && sel.has(c.item)) at.add(i);
        });
        const t = (c: Column) => c.label + (c.unit ? ` (${c.unit})` : '');
        this.#scatter.set({ x: xs, y: ys, slot, xTitle: t(x), yTitle: t(y), selected: at,
            describe: (i) => ({ title: this.#api.name(rows[i].class), sub: `${fileName(rows[i].path)} · ${rows[i].t0.toFixed(1)} s` }) });
        this.#note.replaceChildren();
        if (this.#chosen.size) {
            for (const [cls, s] of this.#chosen) { const e = h('span', 'ana-keyed'), i = h('i', 'ana-sw'); i.style.background = seriesVar(s); e.append(i, this.#api.name(cls)); this.#note.append(e); }
            const e = h('span', 'ana-keyed'), i = h('i', 'ana-sw'); i.style.background = 'var(--viz-rest)'; e.append(i, 'other species'); this.#note.append(e);
        } else this.#note.textContent = 'Click plays a call, a frame picks calls for table and distribution, double-click opens.';
    }

    // ── activity ──────────────────────────────────────────────────────

    #by: ActivityBy | 'dayhour' = 'hour';
    #actBody = h('div', 'ana-chart');
    #buildActivity() {
        const p = this.#p;
        this.#by = p.by ?? 'hour';
        const show = p.show ?? 'rate';
        this.#actHead.append(h('span', 'ana-vs', 'Activity by'), select('ana-select', 'Activity by', BY, this.#by, (v) => { this.#by = p.by = v as ActivityBy | 'dayhour'; this.#keep(); this.#drawActivity(); }),
            select('ana-select', 'Count', [['rate', 'calls per recorded hour'], ['calls', 'number of calls']], show, (v) => { p.show = v as 'rate' | 'calls'; this.#keep(); this.#drawActivity(); }), figureMenu(this.#actBody, this.#actFigure, this.#api.save));
        this.activityEl.append(this.#actHead, this.#actBody, this.#actNote);
    }

    #drawActivity() {
        const a = this.#act;
        if (!a) { this.#actChart.clear(); this.#dayHour.clear(); this.#actNote.textContent = ''; return; }
        const hours = a.effort.reduce((s, e) => s + e.seconds, 0) / 3600;
        this.#actNote.textContent = `${num(hours)} h recorded, clock of the recorders${a.noTime ? ` · ${num(a.noTime)} calls without a date left out` : ''}${a.classes.length > 200 ? ' · 200 most frequent species' : ''}`;
        const chart = this.#by === 'dayhour' ? this.#dayHour.el : this.#actChart.el;
        if (!chart.isConnected) this.#actBody.replaceChildren(chart);
        (this.#actHead.children[2] as HTMLElement).hidden = this.#by === 'dayhour';
        const by = this.#by;
        if (by === 'dayhour') {
            const d = dayHour(this.#only(a, [...this.#chosen.keys()]), null);
            if (d.gaps) this.#actNote.textContent += ' · days without recordings left out';
            this.#dayHour.set({ d, unit: 'calls per recorded hour' });
            return;
        }
        const rate = (this.#p.show ?? 'rate') === 'rate';
        // coloured species one by one, else all chosen ones (or everything) together
        const chosen = [...this.#chosen];
        const each = chosen.length > 1 && chosen.every(([, s]) => s > 0);
        const lists = each ? chosen.map(([cls, slot]) => ({ name: this.#api.name(cls), slot, rows: activity(a, by, cls) }))
            : [{ name: '', slot: chosen[0]?.[1] || 1, rows: activity(this.#only(a, chosen.map((c) => c[0])), by, null) }];
        const base = lists[0].rows;
        const short = (k: string) => (this.#by === 'day' || this.#by === 'week' ? k.slice(5) : k || 'no site');
        this.#actChart.set({
            keys: base.map((r) => r.key), label: short, as: each ? (by === 'site' ? 'points' : 'lines') : 'columns', yTitle: rate ? 'Calls per recorded hour' : 'Calls',
            series: lists.map((l) => ({ name: l.name, slot: l.slot, values: l.rows.map((r) => (rate ? r.rate : r.hours || r.calls ? r.calls : null)) })),
            more: (i) => [...(rate && !each ? [{ value: num(base[i].calls), label: base[i].calls === 1 ? 'call' : 'calls' }] : []), { value: `${num(base[i].hours)} h`, label: 'recorded' }],
        });
    }

    #only(a: ActivityData, cls: string[]): ActivityData {
        const keep = new Set(cls);
        return keep.size ? { ...a, cells: a.cells.filter((c) => keep.has(c.class)) } : a;
    }
}
