// soundscape-view.ts — page "Soundscape" (Lite): what the recordings of the view sound like as a whole
//
// - source:  length of the pieces, computing, calibration, sites
// - picture: long-term spectrum over time, by hour of day, day, month or site
// - index:   one acoustic index or level in the same order, up to three sites side by side
// - thirds:  third-octave levels of the pieces shown
// - table:   every piece, opens in Annotate

import { INDEX_FIELDS, clock, compareCells, groups, indexOf, limits, picture, pieces, relative, soundscapeCsv, thirds, timeLabels, type Group, type Piece, type SoundBy } from '../../../app/lite/soundscape.ts';
import { fileName } from '../../../app/lite/calls-analysis.ts';
import type { SoundscapeRow } from '../../../app/lite/analysis-types.ts';
import { h, num, seriesVar } from '../../charts/chart.ts';
import { CategoryChart } from '../../charts/plots.ts';
import { PictureChart } from '../../charts/picture.ts';
import { showContextMenu } from '../../components/context-menu/context-menu.ts';
import { VirtualTable } from '../../components/virtual-table.ts';
import { button, check, field, figureMenu, input, select, type SaveFile } from '../analyse/parts.ts';

export interface SoundscapeApi {
    viewKey(): string;
    /** Recordings in the view. */
    count(): number;
    rows(segmentS: number): Promise<{ rows: SoundscapeRow[]; total: number }>;
    compute(segmentS: number): Promise<void>;
    computing(): string | null;
    open(recordingId: number, t0: number, t1: number): void;
    save: SaveFile;
    prefs: { get(): string | null; set(v: string): void };
}

interface Prefs { seg?: number; by?: SoundBy; index?: string; cal?: number; relative?: boolean }
const BY: [SoundBy, string][] = [['time', 'Time, one after another'], ['hour', 'Hour of day'], ['day', 'Day'], ['month', 'Month'], ['site', 'Site']];
const LENGTHS: [string, string][] = [['60', '1 minute'], ['300', '5 minutes'], ['600', '10 minutes'], ['3600', '1 hour']];

export class SoundscapeView {
    readonly sourceEl = h('div', 'ana ana-source');
    readonly pictureEl = h('div', 'ana ana-picture');
    readonly indexEl = h('div', 'ana ana-index');
    readonly thirdsEl = h('div', 'ana ana-thirds');
    readonly tableEl = h('div', 'ana ana-table');
    #api: SoundscapeApi;
    #p: Prefs;
    #all: Piece[] = [];
    #have = 0;
    #total = 0;
    #sites = new Map<string, number>();
    #chart = new PictureChart();
    #index = new CategoryChart('Acoustic index');
    #thirds = new CategoryChart('Third-octave levels');
    #table: VirtualTable<Piece>;
    #sort: { col: string; desc: boolean } | null = null;
    #groups: Group[] = [];
    #srcBar = h('div', 'ana-srcbar');
    #status = h('div', 'ana-status');
    #list = h('div', 'ana-splist');
    #note = h('p', 'ana-note');
    #indexNote = h('p', 'ana-note');
    #count = h('span', 'ana-count');
    #error = '';
    #gen = 0;

    constructor(api: SoundscapeApi) {
        this.#api = api;
        try { this.#p = JSON.parse(api.prefs.get() || '{}') || {}; } catch { this.#p = {}; }
        const p = this.#p;
        this.#table = new VirtualTable<Piece>({
            label: 'Pieces', id: (x) => `${x.recordingId}:${x.seg.t0}`, text: (x, k) => this.#text(x, k),
            onSort: (col) => { this.#sort = this.#sort?.col === col ? (this.#sort.desc ? null : { col, desc: true }) : { col, desc: false }; this.#renderTable(); },
            onSelect: () => {}, onOpen: (x) => this.#openPiece(x),
            onMenu: (x, y, rows) => showContextMenu({ x, y, items: [
                { label: 'Open in Annotate', hint: 'Enter', action: () => this.#openPiece(this.#table.focused ?? rows[0]) },
                { separator: true },
                { label: rows.length > 1 ? `Copy ${num(rows.length)} rows` : 'Copy row', hint: 'Ctrl C', action: () => this.#table.copy() },
                { label: 'Select all', hint: 'Ctrl A', action: () => this.#table.selectAll() },
            ] } as any),
        });
        // picture
        const bar = h('div', 'ana-bar');
        bar.append(h('span', 'ana-vs', 'Spectrum by'), select('ana-select', 'Order', BY, p.by ?? 'time', (v) => { p.by = v as SoundBy; this.#keep(); this.#draw(); }),
            check('Each band against its quiet level', !!p.relative, (v) => { p.relative = v; this.#keep(); this.#draw(); }, 'Takes the 10th percentile of every frequency band off: constant hum and hiss disappear, events stand out'));
        const pic = h('div', 'ana-chart');
        pic.append(this.#chart.el);
        bar.append(figureMenu(pic, () => ({ chart: this.#chart, name: `spectrum-by-${this.#p.by ?? 'time'}` }), api.save));
        this.#chart.onPick = (i) => this.#openGroup(i);
        this.pictureEl.append(bar, pic, this.#note);
        // index
        const bar2 = h('div', 'ana-bar'), ix = h('div', 'ana-chart');
        bar2.append(select('ana-select', 'Index or level', INDEX_FIELDS.map((f) => [f.key, f.label]), this.#field.key, (v) => { p.index = v; this.#keep(); this.#draw(); }));
        ix.append(this.#index.el);
        bar2.append(figureMenu(ix, () => ({ chart: this.#index, name: `${this.#field.key}-by-${this.#p.by ?? 'time'}` }), api.save));
        this.#index.onPick = (i) => this.#openGroup(i);
        this.indexEl.append(bar2, ix, this.#indexNote);
        const t = h('div', 'ana-chart');
        t.append(this.#thirds.el);
        const bar4 = h('div', 'ana-bar');
        bar4.append(h('span', 'ana-vs', 'Levels of all pieces shown'), figureMenu(t, () => ({ chart: this.#thirds, name: 'third-octave-levels' }), api.save));
        this.thirdsEl.append(bar4, t);
        const bar3 = h('div', 'ana-bar');
        bar3.append(this.#count,
            button('Export indices', () => void this.#api.save('soundscape-indices.csv', soundscapeCsv(this.#shown(), this.#cal, false)), 'ana-btn', 'CSV, one line per piece'),
            button('… with third octaves', () => void this.#api.save('soundscape-levels.csv', soundscapeCsv(this.#shown(), this.#cal, true)), 'ana-btn', 'CSV with the levels of all third-octave bands'));
        this.tableEl.append(bar3, this.#table.el);
        this.sourceEl.append(this.#srcBar, this.#status, this.#list);
        this.#renderSource();
        this.#draw();
    }

    get #seg() { return this.#p.seg ?? 60; }
    get #cal() { return this.#p.cal ?? 0; }
    get #field() { return INDEX_FIELDS.find((f) => f.key === this.#p.index) ?? INDEX_FIELDS[0]; }
    get #unit() { return this.#cal ? 'dB' : 'dB FS'; }
    #keep() { this.#api.prefs.set(JSON.stringify(this.#p)); }
    #shown() { return this.#sites.size ? this.#all.filter((x) => this.#sites.has(x.site)) : this.#all; }

    shown() { void this.refresh(); }

    async refresh() {
        const gen = ++this.#gen;
        try {
            const got = await this.#api.rows(this.#seg);
            if (gen !== this.#gen) return;
            this.#all = pieces(got.rows); this.#have = got.rows.length; this.#total = got.total;
            this.#error = '';
            const have = new Set(this.#all.map((x) => x.site));
            for (const s of this.#sites.keys()) if (!have.has(s)) this.#sites.delete(s);
        } catch (e) {
            if (gen !== this.#gen) return;
            this.#all = []; this.#have = 0; this.#total = this.#api.count();
            this.#error = String((e as Error)?.message || e);
        }
        this.#renderSource();
        this.#draw();
    }

    jobChanged(ended: boolean) { this.#renderStatus(); if (ended) void this.refresh(); }

    // ── source ────────────────────────────────────────────────────────

    #renderSource() {
        const cal = input('number', this.#cal ? String(this.#cal) : '', (v) => { this.#p.cal = Number(v) || 0; this.#keep(); this.#renderSource(); this.#draw(); }, { step: '0.1', placeholder: '0' });
        const f = field('0 dB FS equals', cal, 'dB SPL');
        f.title = 'Calibration: the sound level of a full-scale sine with your recorder and gain, e.g. from a 94 dB calibrator tone. Without it levels are relative to full scale.';
        this.#srcBar.replaceChildren(field('Pieces of', select('ana-select', 'Length of the pieces', LENGTHS, String(this.#seg), (v) => { this.#p.seg = Number(v); this.#keep(); void this.refresh(); })), f);
        this.#renderStatus();
        const n = new Map<string, number>();
        for (const x of this.#all) n.set(x.site, (n.get(x.site) ?? 0) + 1);
        const all = button('All sites', () => { this.#sites.clear(); this.#renderSource(); this.#draw(); }, `ana-sp ana-sp--all${this.#sites.size ? '' : ' is-on'}`);
        all.append(h('span', 'ana-n', num(this.#all.length)));
        this.#list.replaceChildren(...(n.size ? [all] : []), ...[...n].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true })).map(([site, k]) => {
            const slot = this.#sites.get(site);
            const b = button('', () => {}, `ana-sp${slot != null ? ' is-on' : ''}`, 'Click: only this site · Ctrl-click or the box: compare');
            const box = h('i', 'ana-sw');
            if (slot != null) box.style.background = seriesVar(slot);
            b.append(box, h('span', 'ana-spname', site || 'no site'), h('span', 'ana-n', num(k)));
            b.setAttribute('aria-pressed', String(slot != null));
            b.onclick = (e) => {
                if (e.ctrlKey || e.metaKey || e.target === box) {
                    if (!this.#sites.delete(site)) { const used = new Set(this.#sites.values()); this.#sites.set(site, [1, 2, 3].find((x) => !used.has(x)) ?? 0); }
                } else { const only = this.#sites.size === 1 && this.#sites.has(site); this.#sites.clear(); if (!only) this.#sites.set(site, slot || 1); }
                this.#renderSource(); this.#draw();
            };
            return b;
        }));
    }

    #renderStatus() {
        const busy = this.#api.computing(), open = this.#total - this.#have;
        const e = this.#status;
        e.replaceChildren();
        if (busy) e.append(h('p', 'ana-busy', busy));
        else if (open > 0) e.append(button(`Compute ${num(open)} recording${open === 1 ? '' : 's'}`, () => void this.#compute(), 'ana-btn ana-btn--main'),
            h('p', 'ana-note', 'Indices, levels and spectra of every piece. Runs in the background, results are kept.'));
        if (this.#error) e.append(h('p', 'ana-error', this.#error));
        e.hidden = !e.childElementCount;
    }

    async #compute() {
        this.#error = '';
        try { await this.#api.compute(this.#seg); } catch (e) { this.#error = String((e as Error)?.message || e); }
        this.#renderStatus();
    }

    // ── pictures ──────────────────────────────────────────────────────

    #draw() {
        const by = this.#p.by ?? 'time', list = this.#shown();
        const f = this.#field;
        this.#groups = groups(list, by, 600);
        const gs = this.#groups;
        const full = (i: number) => { const g = gs[i], n = g.pieces.length; return `${by === 'time' ? clock(g.pieces[0]?.ms ?? null) || g.label : by === 'site' ? g.label : g.key}${by === 'hour' ? ':00' : ''} · ${n === 1 ? fileName(g.pieces[0].path) : `${num(n)} pieces`}`; };
        const times = by === 'time' ? timeLabels(gs) : null;
        const label = (i: number) => times?.[i] ?? gs[i].label;
        if (!list.length) {
            this.#chart.set({ p: { cols: 0, bands: 128, top: 1, data: new Float32Array() }, label, full, limits: [0, 1], unit: '' });
            this.#note.textContent = '';
        } else {
            let p = picture(gs);
            const cal = this.#p.relative ? 0 : this.#cal;
            if (this.#p.relative) p = relative(p); else if (cal) p = { ...p, data: p.data.map((v) => v + cal) };
            this.#chart.set({ p, label, full, limits: limits(p), unit: this.#p.relative ? 'dB' : this.#unit });
            const days = new Set(gs.map((g) => clock(g.pieces[0]?.ms ?? null).slice(0, 10)).filter(Boolean));
            const undated = list.filter((x) => x.ms == null).length;
            this.#note.textContent = `${times && days.size === 1 ? `${[...days][0]}. ` : ''}${by === 'time' ? 'Pieces in the order of time, gaps between recordings left out; click opens one.' : 'Mean of all pieces in a column.'}${undated && by !== 'time' && by !== 'site' ? ` ${num(undated)} pieces without a date left out.` : ''}`;
        }
        // index: coloured sites side by side (not when sites are the columns); with more sites than colours all together
        const chosen = [...this.#sites];
        const each = chosen.length > 1 && chosen.every(([, slot]) => slot > 0) && by !== 'site' && by !== 'time';
        const lists = each ? chosen.map(([site, slot]) => ({ name: site || 'no site', slot, at: new Map(groups(list.filter((x) => x.site === site), by, 600).map((g) => [g.key, g])) }))
            : [{ name: '', slot: chosen[0]?.[1] || 1, at: new Map(gs.map((g) => [g.key, g])) }];
        this.#index.set({
            keys: gs.map((g) => g.key), label: (k) => { const i = gs.findIndex((g) => g.key === k); return i < 0 ? k : label(i); }, as: by === 'site' ? 'points' : 'lines', free: true, digits: f.digits,
            yTitle: f.label + (f.level ? ` (${this.#unit})` : ''),
            series: lists.map((l) => ({ name: l.name, slot: l.slot, values: gs.map((g) => { const x = l.at.get(g.key); return x ? indexOf(x, f, this.#cal) : null; }) })),
            more: (i) => [{ value: num(gs[i].pieces.length), label: gs[i].pieces.length === 1 ? 'piece' : 'pieces' }],
        });
        this.#indexNote.textContent = f.hint;
        const t = thirds(list, this.#cal);
        this.#thirds.set({ keys: t.labels, label: (k) => k, as: 'lines', free: true, digits: 1, yTitle: `Third-octave level (${this.#unit})`,
            series: [{ name: 'loud (10 % of pieces)', slot: 2, values: t.l10 }, { name: 'median', slot: 1, values: t.l50 }, { name: 'quiet (90 %)', slot: 3, values: t.l90 }] });
        this.#renderTable();
    }

    #openPiece(x: Piece) { this.#api.open(x.recordingId, x.seg.t0, x.seg.t0 + Math.min(15, x.seg.seconds)); }

    #openGroup(i: number) {
        const g = this.#groups[i];
        if (!g?.pieces.length) return;
        if (g.pieces.length === 1) { this.#openPiece(g.pieces[0]); return; }
        // a column of several pieces: show them in the table
        this.#table.select(g.pieces.map((x) => `${x.recordingId}:${x.seg.t0}`));
    }

    // ── table ─────────────────────────────────────────────────────────

    #text(x: Piece, k: string): string {
        if (k === 'file') return fileName(x.path);
        if (k === 'site') return x.site;
        if (k === 'clock') return clock(x.ms);
        if (k === 't0') return x.seg.t0.toFixed(0);
        const f = INDEX_FIELDS.find((i) => i.key === k)!;
        const v = x.seg[f.key] as number;
        return Number.isFinite(v) ? (v + (f.level ? this.#cal : 0)).toFixed(f.digits) : '';
    }

    #renderTable() {
        const short: Record<string, string> = { aci: 'ACI', adi: 'ADI', aei: 'AEI', bi: 'BI', ndsi: 'NDSI', h: 'H', leq: 'Leq', l10: 'L10', l50: 'L50', l90: 'L90', peak: 'Peak' };
        this.#table.setColumns([{ key: 'file', label: 'Recording', width: 190 }, { key: 'site', label: 'Site', width: 90 }, { key: 'clock', label: 'Date and time', width: 140 }, { key: 't0', label: 'Start s', width: 62, right: true },
            ...INDEX_FIELDS.map((f) => ({ key: f.key, label: short[f.key], title: `${f.label} – ${f.hint}`, width: 64, right: true }))], this.#sort);
        let list = this.#shown();
        if (this.#sort) {
            const { col, desc } = this.#sort, isNum = col === 't0' || INDEX_FIELDS.some((f) => f.key === col);
            const v = (x: Piece) => (isNum ? (x.seg as any)[col] as number | null : this.#text(x, col));
            list = [...list].sort((a, b) => compareCells(v(a), v(b), desc));
        }
        this.#table.setRows(list);
        this.#table.el.classList.toggle('is-empty', !list.length);
        this.#table.el.dataset.empty = 'Compute the recordings on the left first.';
        this.#count.textContent = `${num(list.length)} piece${list.length === 1 ? '' : 's'}`;
        this.tableEl.querySelectorAll<HTMLButtonElement>('.ana-btn').forEach((b) => { b.disabled = !list.length; });
    }
}
