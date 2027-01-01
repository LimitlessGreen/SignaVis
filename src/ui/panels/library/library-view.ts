// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/library-view.ts — the project library (Lite)
//
// Full-window view over the project catalog: facets (sites, recorders),
// period and time of day, path search; a calendar heatmap; a virtual table
// that pages through the catalog (keyset) as you scroll. Double-click opens
// a recording in the editor. "Import folder…" opens the import dialog.
// ═══════════════════════════════════════════════════════════════════════

import type { ClipPlayer } from '../../../app/clip-player.ts';
import {
    bboxLabel, copyName, safeColor, datasetCountText, fixedClockLabel, formatBytes, isEmptyFilter, localTime, normalizeFilter,
    periodsWithShift, sameSunWindow, sunWindowLabel, SUN_EVENTS, SUN_PRESETS,
    type DatasetInfo, type SunEvent,
    type ClockPeriod, type ClockShift, type DeviceInfo,
    type CatalogFilter, type CatalogRow, type CatalogSort, type Facets, type HashProgress, type Integrity,
} from '../../../domain/catalog/catalog-types.ts';
import {
    clockDuration, gridWindow, HEAT_FONT, heatGeometry, heatLut, moveIndex, scrollToShow, thumbPixels,
    type Thumb, type ThumbSpec,
} from '../../../domain/catalog/thumb-grid.ts';
import { CatalogView, type ViewChange } from '../../../domain/catalog/catalog-view.ts';
import { runLabel } from '../../../app/review-logic.ts';
import { chipsText, viewChips, type ChipKind } from '../../../domain/catalog/view-chips.ts';
import { brushDays, brushHours, dayBars, filterDays, hourBars, isOnlyBar, setPeriod, weekInPeriod } from '../../../domain/catalog/histogram.ts';
import { calendarBrush, cellAt, cellInView, sunLines, type CalCell } from '../../../domain/catalog/calendar.ts';
import { catalogApi } from '../../../infrastructure/tauri/catalogApi.ts';
import { prefs } from '../../../infrastructure/storage/prefs.ts';
import { showContextMenu } from '../../components/context-menu/context-menu.ts';
import { ImportDialog, bnlImportSummary, timeZones } from './import-dialog.ts';
import { EntitiesDialog } from './entities-dialog.ts';
import { ReceiveDialog } from './receive-dialog.ts';
import { ServerDialog } from './server-dialog.ts';
import { AddRecordings, type AddWay } from './add-recordings.ts';
import { SelectionPanel } from './selection-panel.ts';
import { StatsDialog } from './stats-dialog.ts';
import { MapDialog } from './map-dialog.ts';
import { ExpandedView } from './expanded-view.ts';
import { DatasetDialog } from './dataset-dialog.ts';

/** Origin of recordings: icon and description per source kind. */
const SOURCE_ICON: Record<string, string> = { folder: '🗀', webdav: '☁', phones: '📱', server: '🖧' };
const SOURCE_KIND: Record<string, string> = { folder: 'Folder or ZIP', webdav: 'Online folder (WebDAV)', phones: 'Phones (BirdNET Live upload)', server: 'SignaVis server' };

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const ROW_H = 26;
/** Tile grid: thumbnail sizes (drawn 1:1, also the card width), gap and caption height (px). */
/** Zoom steps of the grid (thumbnail = card width; each step has its own cached previews). */
const TILE_SIZES = [{ w: 120, h: 64 }, { w: 152, h: 80 }, { w: 184, h: 96 }, { w: 232, h: 120 }, { w: 300, h: 156 }] as const;
const TILE_GAP = 10;
/** Everything is drawn over the spectrogram; no caption below. */
const TILE_CAPTION = 0;
/** Distinct, readable on dark and light backgrounds; a field value always gets the same colour. */
const PALETTE = ['#ee8c3b', '#4cb5e8', '#9b7bf0', '#5cc98a', '#e8618c', '#d9c23f', '#3fc9c0', '#f07a5f', '#7f9cf5', '#b5d64a'];
export function valueColor(field: string, value: string | null): string {
    if (!value) return 'var(--color-text-secondary)';
    let h = 2166136261;
    for (const ch of `${field}:${value}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    return PALETTE[(h >>> 0) % PALETTE.length];
}
const TILE_HZ = [4_000, 12_000, 24_000];
const TILE_KEY = 'signavis.library.tiles';
const THUMB_BATCH = 6;
/** Decoded thumbnails kept in memory (about 18 kB each at the default size → ~36 MB). */
const THUMB_CACHE = 2000;
const VIEW_KEY = 'signavis.library.view';

const TIME_PRESETS: { label: string; from: number | null; to: number | null }[] = [
    { label: 'All day', from: null, to: null },
    { label: 'Night 18–07', from: 18, to: 7 },
    { label: 'Dusk 17–22', from: 17, to: 22 },
    { label: 'Dawn 04–09', from: 4, to: 9 },
    { label: 'Day 07–18', from: 7, to: 18 },
];

/** Projects whose unread files were started on by themselves in this session. */
const autoRead = new Set<string>();
/** Projects where reading was stopped: it starts again with an import by hand or the button. */
const readStopped = new Set<string>();

export interface LibraryViewOptions {
    projectRoot: string;
    /** Open a recording in the editor; its absolute path, or one still looked up (null: none, already said). Of several asked for, the last one wins. */
    openRecording: (path: string | Promise<string | null>, row: CatalogRow) => Promise<void> | void;
    /** Readable name of a detection class (eBird code or scientific name → common name), '' if unknown. */
    className?: (cls: string) => string;
    /** Overlay only: the user closed the library. */
    onClose?: () => void;
    /** Placed in a panel (Lite spaces) instead of covering the window: no close button, Esc does not close. */
    embedded?: boolean;
    /** Shared view (spaces: one view for all panels); without one the library makes its own. */
    view?: CatalogView;
    /**
     * Spaces: hand out fields, calendar and selection as separate elements (`parts`), each placed
     * in its own panel; `el` is then the recordings part (head, chips, table/tiles). Needs `embedded`.
     */
    split?: boolean;
    /** Sound of recordings (large view); without it there is no play button. */
    clips?: () => Promise<ClipPlayer>;
    /** Split: bring a part's panel to the front (header buttons Map, Statistics). */
    revealPart?: (part: keyof LibraryParts) => void;
    /** Audio files lying in the project folder (offered while the catalog is empty). */
    folderFiles?: () => Promise<number>;
}

/** The library cut into panel-sized pieces (LibraryViewOptions.split). */
export interface LibraryParts {
    fields: HTMLElement;
    calendar: HTMLElement;
    recordings: HTMLElement;
    selection: HTMLElement;
    map: HTMLElement;
    stats: HTMLElement;
}

export class LibraryView {
    el: HTMLElement;
    /** Separate pieces when made with `split`; null for the one-piece library. */
    readonly parts: LibraryParts | null = null;
    /** Elements the library's DOM lives in (one, or the four parts): queried and listened to. */
    #roots: HTMLElement[];
    #o: LibraryViewOptions;
    /** Filter, dataset, rows and selection; shared with the other library panels (spaces). */
    #v: CatalogView;
    #unsubscribe: () => void;
    #disposed = false;
    #importDialog: ImportDialog | null = null;
    #searchTimer: ReturnType<typeof setTimeout> | null = null;
    #resizeObs: ResizeObserver | null = null;
    #integrity: Integrity | null = null;
    #devices: DeviceInfo[] = [];
    #shifts: ClockShift[] = [];
    #hash: HashProgress | null = null;
    /** Files whose header is unread at the last look: when the reading ends, rows and statistics change. */
    #headersPending = false;
    #unlisten: (() => void) | null = null;
    #unlistenDrop: (() => void) | null = null;
    #side: SelectionPanel;
    #mapDialog: MapDialog | null = null;
    /** Table or tile grid (spectrogram thumbnails). */
    #view: 'table' | 'grid' = prefs.get(VIEW_KEY) === 'grid' ? 'grid' : 'table';
    #cols = 1;
    /** Thumbnails by recording id; a string = the error why there is none. */
    #thumbs = new Map<number, Thumb | string>();
    /** Ids the visible tiles still need, in screen order; one batch is fetched at a time. */
    #thumbWanted: number[] = [];
    #thumbBusy = false;
    #lut = heatLut();
    #tile: { zoom: number; maxHz: number; show: { site: boolean; device: boolean } } = (() => {
        const d = { zoom: 2, maxHz: 12_000, show: { site: true, device: true } };
        try {
            const t = prefs.json<any>(TILE_KEY, {});
            return {
                zoom: Number.isInteger(t.zoom) && t.zoom >= 0 && t.zoom < TILE_SIZES.length ? t.zoom : d.zoom,
                maxHz: TILE_HZ.includes(t.maxHz) ? t.maxHz : d.maxHz,
                show: { ...d.show, ...(t.show ?? {}) },
            };
        } catch { return d; }
    })();
    #expand: ExpandedView;
    #confirmDelete = false;
    /** The view was made here (overlay) rather than handed in (spaces). */
    #ownView: boolean;
    #reloadOnClose = false;

    get #spec(): ThumbSpec { return { ...TILE_SIZES[this.#tile.zoom], maxHz: this.#tile.maxHz }; }
    get #tileW() { return TILE_SIZES[this.#tile.zoom].w + TILE_GAP; }
    get #tileH() { return TILE_SIZES[this.#tile.zoom].h + TILE_CAPTION + TILE_GAP; }

    constructor(o: LibraryViewOptions) {
        this.#o = o;
        this.#ownView = !o.view;
        this.#v = o.view ?? new CatalogView(o.projectRoot, catalogApi);
        this.#unsubscribe = this.#v.subscribe((c) => this.#onView(c));
        this.el = document.createElement('div');
        this.el.className = o.embedded ? 'lib-overlay lib-embedded' : 'lib-overlay';
        this.el.tabIndex = -1;
        this.el.innerHTML = `
          <header class="lib-head">
            <h2>Library</h2>
            <span class="lib-stats"></span>
            <span class="lib-spacer"></span>
            <span class="lib-integrity"></span>
            <span class="lib-viewswitch" role="group" aria-label="View">
              <button data-act="view-table" title="Table (one recording per line)">☰ Table</button>
              <button data-act="view-grid" title="Tiles with a spectrogram of each whole recording">▦ Tiles</button>
            </span>
            <button class="btn btn--sm btn--ghost" data-act="open-entities" title="Sites, recorders and deployments: names, coordinates, habitat, model, merge duplicates">Sites &amp; recorders…</button>
            <button class="btn btn--sm btn--ghost" data-act="open-map" title="Sites, recordings with their own position (mobile, GPS), GPS tracks; filter by area">Map…</button>
            <button class="btn btn--sm btn--ghost" data-act="open-stats" title="Coverage per site and week, recorder gaps, files, labels, detections">Statistics…</button>
            <button class="btn btn--sm btn--primary" data-act="open-import" title="From a folder or ZIP, a shared online folder, phones, or a SignaVis server">+ Add<span class="lib-add-long"> recordings…</span></button>
            ${o.embedded ? '' : '<button class="btn btn--sm btn--ghost" data-act="close" title="Close (Esc)">✕</button>'}
          </header>
          <div class="lib-body">
            <aside class="lib-facets"></aside>
            <main class="lib-main">
              <canvas class="lib-heat" height="110" title="Recordings per day (columns) and local hour (rows). Click a day, drag to pick days and hours."></canvas>
              <div class="lib-tilebar">
                <div class="lib-viewbar" title="Active filters — × removes one"></div>
                <span class="lib-seg" role="group" aria-label="Frequency range of the spectrograms"
                  title="Frequency range of the spectrograms (bottom to top). 0–4 kHz enlarges low calls such as owls; 0–24 kHz shows bats and insects.">
                  <span class="lib-seg-label">Spectrogram</span>
                  ${TILE_HZ.map((hz) => `<button data-act="tile-hz" data-v="${hz}">0–${hz / 1000} kHz</button>`).join('')}
                </span>
                <label class="lib-zoom" title="Tile size"><span aria-hidden="true">▪</span>
                  <input type="range" min="0" max="${TILE_SIZES.length - 1}" step="1" data-k="tile-zoom"><span aria-hidden="true">■</span></label>
              </div>
              <div class="lib-grid-head">
                <span class="c-path" data-sort="path">Path</span><span class="c-time" data-sort="start">Start (local)</span>
                <span class="c-site">Site</span><span class="c-dev">Recorder</span><span class="c-size">Size</span><span class="c-lab">Labels</span>
              </div>
              <div class="lib-empty" hidden></div>
              <div class="lib-grid"><div class="lib-grid-spacer"></div><div class="lib-grid-rows"></div></div>
            </main>
          </div>
          <div class="lib-import-host" hidden></div>`;
        this.#side = new SelectionPanel({ projectRoot: o.projectRoot, onApplied: () => void this.reload({ keepPicks: true }) });
        this.el.querySelector('.lib-body')!.appendChild(this.#side.el);
        this.#roots = [this.el];
        if (o.split) {
            // The Browse space starts with the pictures; a view chosen earlier stays.
            if (prefs.get(VIEW_KEY) == null) this.#view = 'grid';
            const part = (kind: string, child: Element) => {
                const p = document.createElement('div');
                p.className = `lib-part lib-part--${kind}`;
                p.tabIndex = -1;
                p.appendChild(child);
                return p;
            };
            const fields = part('fields', this.el.querySelector('.lib-facets')!);
            const calendar = part('calendar', this.el.querySelector('.lib-heat')!);
            const selection = part('selection', this.#side.el);
            this.el.classList.add('lib-part', 'lib-part--recordings');
            // One toolbar: what the tiles show stands beside Table | Tiles, rare things are under ⋯.
            this.el.querySelector('.lib-head')!.prepend(this.el.querySelector('.lib-viewswitch')!,
                this.el.querySelector('.lib-seg')!, this.el.querySelector('.lib-zoom')!);
            const more = document.createElement('button');
            more.className = 'btn btn--sm btn--ghost lib-more';
            more.type = 'button';
            more.dataset.act = 'more';
            more.title = 'More: sites & recorders, checksums';
            more.setAttribute('aria-label', 'More');
            more.setAttribute('aria-haspopup', 'menu');
            more.textContent = '⋯';
            this.el.querySelector('[data-act="open-import"]')!.before(more);
            const map = document.createElement('div');
            map.className = 'lib-part lib-part--map';
            const stats = document.createElement('div');
            stats.className = 'lib-part lib-part--stats';
            this.parts = { fields, calendar, recordings: this.el, selection, map, stats };
            this.#roots = [this.el, fields, calendar, selection];   // map and stats handle their own events
        }
        this.#expand = new ExpandedView({
            projectRoot: o.projectRoot,
            clips: o.clips,
            rowAt: (i) => this.#v.rowAt(i),
            total: () => this.#v.total,
            open: (i) => void this.#open(i),
            onIndex: (i) => {
                if (i == null) {
                    this.el.focus();
                    // Members changed while the large view was open: counts and the open dataset follow now.
                    if (this.#reloadOnClose) { this.#reloadOnClose = false; void this.reload({ keepPicks: true }); }
                    return;
                }
                this.#v.select(i, { keepPicks: true });
                this.#reveal(i);
            },
            maxHz: () => this.#tile.maxHz,
            color: valueColor,
            datasets: () => this.#v.datasets.filter((d) => d.kind === 'static'),
            onDatasetsChanged: () => { this.#v.datasetsChanged(); this.#reloadOnClose = true; },
        });
        this.el.appendChild(this.#expand.el);
        for (const r of this.#roots) {
            r.addEventListener('lib-pick-all', () => this.#v.selectAllShown());
            r.addEventListener('lib-pick-none', () => this.#v.selectNone());
            r.addEventListener('click', (e) => this.#onClick(e));
            r.addEventListener('change', (e) => this.#onChange(e));
            r.addEventListener('input', (e) => this.#onSearch(e));
            r.addEventListener('keydown', (e) => this.#onKey(e));
        }
        const heat = this.#q<HTMLCanvasElement>('.lib-heat')!;
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) {
            heat.addEventListener(type, (e) => this.#onCalendar(e as PointerEvent));
        }
        const facets = this.#q('.lib-facets')!;
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) {
            facets.addEventListener(type, (e) => this.#onBrush(e as PointerEvent));
        }
        this.#q('.lib-grid')!.addEventListener('scroll', () => this.#renderRows(), { passive: true });
        this.#q('.lib-grid')!.addEventListener('dblclick', (e) => {
            const r = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
            if (r) void this.#open(Number(r.dataset.i));
        });
        this.#resizeObs = new ResizeObserver(() => { this.#renderRows(); this.#drawHeat(); });
        for (const r of this.#roots) this.#resizeObs.observe(r);
        void catalogApi.onHashProgress((p) => {
            if (p.projectRoot !== this.#o.projectRoot) return;
            this.#hash = p.finished ? null : p;
            if (p.error) this.#setStats(`Reading files stopped: ${p.error} (start it again to continue)`);
            if (!p.finished) { this.#renderIntegrity(); return; }
            void this.#loadIntegrity();
            this.forgetPictures();   // those of files with other content are gone from the catalog
            // durations and embedded metadata are there now: table, statistics and fields show them
            if (this.#headersPending) { this.#v.catalogChanged(); void this.reload({ keepPicks: true }); }
        }).then((u) => { if (this.#disposed) u(); else this.#unlisten = u; }).catch(() => {});
        // Sessions from phones or a connected online folder were imported in the background.
        void catalogApi.onDropImported((p) => {
            if (p.projectRoot !== this.#o.projectRoot) return;
            if (p.error) { this.#setStats(`Import of phone uploads failed: ${p.error}`); return; }
            if (p.report?.sessions) {
                this.#setStats(`${p.origin ?? 'Phone uploads'}: ${bnlImportSummary(p.report)}`);
                this.#afterImport({ keepPicks: true });   // not asked for: what is selected stays
            }
        }).then((u) => { if (this.#disposed) u(); else this.#unlistenDrop = u; }).catch(() => {});
        this.#applyView();
        // A shared view that is already loaded is only shown; a new one loads now.
        if (this.#v.facets || this.#v.loading) { this.#onView('query'); this.#renderRows(); if (!this.#v.loading) this.#syncEmpty(); }
        else void this.reload();
        void this.#loadIntegrity();
    }

    /** First match in the library's elements (all parts when split). */
    #q<T extends Element = Element>(sel: string): T | null {
        for (const r of this.#roots) { const x = r.querySelector<T>(sel); if (x) return x; }
        return null;
    }

    #qa<T extends Element = Element>(sel: string): T[] {
        return this.#roots.flatMap((r) => [...r.querySelectorAll<T>(sel)]);
    }

    #applyView() {
        this.el.classList.toggle('lib--tiles', this.#view === 'grid');
        this.#qa<HTMLElement>('.lib-viewswitch [data-act]').forEach((b) =>
            b.setAttribute('aria-pressed', String(b.dataset.act === `view-${this.#view}`)));
        this.#qa<HTMLElement>('.lib-seg [data-act="tile-hz"]').forEach((b) =>
            b.setAttribute('aria-pressed', String(Number(b.dataset.v) === this.#tile.maxHz)));
        this.#q<HTMLInputElement>('[data-k="tile-zoom"]')!.value = String(this.#tile.zoom);
    }

    #setTile(change: Partial<{ zoom: number; maxHz: number; show: { site: boolean; device: boolean } }>) {
        const keep = this.#v.current;
        this.#tile = { ...this.#tile, ...change };
        prefs.setJson(TILE_KEY, this.#tile);
        if (change.zoom !== undefined || change.maxHz !== undefined) this.#thumbs.clear();
        this.#applyView();
        this.#renderFacets();
        this.#renderRows();
        if (keep >= 0) this.#reveal(keep);
    }

    #setView(v: 'table' | 'grid') {
        if (v === this.#view) return;
        this.#view = v;
        prefs.set(VIEW_KEY, v);
        this.#applyView();
        const grid = this.#q<HTMLElement>('.lib-grid')!;
        grid.scrollTop = 0;
        this.#renderRows();
        if (this.#v.current >= 0) this.#reveal(this.#v.current);
    }

    /** Top and height (px) of item i in the current view. */
    #itemBox(i: number): [number, number] {
        return this.#view === 'grid' ? [Math.floor(i / this.#cols) * this.#tileH, this.#tileH] : [i * ROW_H, ROW_H];
    }

    #reveal(i: number) {
        const grid = this.#q<HTMLElement>('.lib-grid')!;
        const [y, h] = this.#itemBox(i);
        const top = scrollToShow(y, h, grid.scrollTop, grid.clientHeight);
        if (top != null) grid.scrollTop = top;
        this.#renderRows();
    }

    dispose() {
        this.#disposed = true;
        this.#hostDispose?.();
        this.#hostDispose = null;
        if (this.#searchTimer) { clearTimeout(this.#searchTimer); this.#searchTimer = null; }
        this.#resizeObs?.disconnect();
        this.#resizeObs = null;
        this.#unlisten?.();
        this.#unlisten = null;
        this.#unlistenDrop?.();
        this.#unlistenDrop = null;
        this.#unsubscribe();
        this.#mapPart?.dispose();
        this.#mapPart = null;
        if (this.#ownView) this.#v.dispose();
    }

    async #loadIntegrity() {
        try { this.#integrity = await catalogApi.integrity(this.#o.projectRoot); } catch { this.#integrity = null; }
        const it = this.#integrity;
        if (it && !it.hashing) this.#hash = null;
        this.#renderIntegrity();
        // Unread files (import interrupted, drive was away): read them without being asked, once per project
        // and session, so "Stop" is respected and unreadable files are not tried over and over.
        this.#headersPending = !!it?.noHeader;
        if (readStopped.has(this.#o.projectRoot)) return;
        if (!it || this.#disposed || it.hashing || !(it.noHeader || it.unhashed) || autoRead.has(this.#o.projectRoot)) return;
        autoRead.add(this.#o.projectRoot);
        await catalogApi.hashStart(this.#o.projectRoot).catch(() => {});
    }

    #renderIntegrity() {
        const host = this.#q<HTMLElement>('.lib-integrity')!;
        const it = this.#integrity;
        const parts: string[] = [];
        if (this.#hash) {
            const what = { header: 'Reading files', quick: 'Fingerprints', full: 'SHA-256 checksums' }[this.#hash.kind];
            parts.push(`<span>${what} ${this.#hash.done.toLocaleString()} / ${this.#hash.total.toLocaleString()}</span>
              <button class="btn btn--sm btn--ghost" data-act="hash-stop" title="Stop; finished files are kept and the rest continues next time">Stop</button>`);
        } else if (it && (it.unhashed > 0 || it.noHeader > 0)) {
            parts.push(`<button class="btn btn--sm btn--ghost" data-act="hash-start" title="Reads duration, sample rate and embedded metadata, and a fingerprint (start and end of each file) that recognises renamed or moved files and identical copies. About 2–3 min per 10 000 files on a USB disk.">Read ${Math.max(it.unhashed, it.noHeader).toLocaleString()} unread files</button>`);
        } else if (it && this.#o.split) {
            // rarely needed: under ⋯ (#showMore)
        } else if (it && it.fullUnhashed > 0) {
            // ~120 MB/s on a USB hard disk.
            const min = Math.max(1, Math.round(it.bytesWithoutChecksum / 120e6 / 60));
            parts.push(`<button class="btn btn--sm btn--ghost" data-act="hash-full" title="SHA-256 over every byte: proves that files are unchanged and copies identical; checksum lists for archiving and publication. Reads ${formatBytes(it.bytesWithoutChecksum)} (about ${min} min on a USB hard disk).">Checksums for ${it.fullUnhashed.toLocaleString()} files</button>`);
        } else if (it && it.fullHashed > 0) {
            parts.push('<span title="All present files have a SHA-256 checksum">✓ checksums</span>');
        }
        if (it?.missing) parts.push(`<button class="btn btn--sm btn--ghost lib-warn" data-act="show-missing" title="Files the catalog knows but that were not found at the last import of their source">${it.missing.toLocaleString()} missing</button>`);
        if (it?.duplicateGroups) parts.push(`<button class="btn btn--sm btn--ghost lib-warn" data-act="show-dups">${it.duplicateGroups.toLocaleString()} identical copies</button>`);
        host.innerHTML = parts.join('');
    }

    #startHash(full: boolean) {
        readStopped.delete(this.#o.projectRoot);
        const it = this.#integrity;
        this.#hash = {
            projectRoot: this.#o.projectRoot, kind: full && !it?.unhashed ? 'full' : it?.noHeader ? 'header' : 'quick',
            done: 0, total: (full ? it?.fullUnhashed : it?.unhashed) ?? 0, finished: false, failed: 0,
        };
        this.#renderIntegrity();
        void catalogApi.hashStart(this.#o.projectRoot, full)
            .catch((err) => { this.#hash = null; this.#setStats(String(err)); })
            .finally(() => void this.#loadIntegrity());
    }

    /** Toolbar menu ⋯ (Lite spaces): what is needed now and then. */
    #showMore(btn: HTMLElement) {
        const it = this.#integrity;
        const r = btn.getBoundingClientRect();
        const n = it?.fullUnhashed ?? 0;
        showContextMenu({ x: r.left, y: r.bottom + 2, items: [
            { label: 'Sites & recorders…', hint: 'names, coordinates', action: () => this.#showEntities() },
            { separator: true },
            n > 0
                ? { label: `Checksums for ${n.toLocaleString()} files`, hint: `SHA-256 · reads ${formatBytes(it!.bytesWithoutChecksum)}`, disabled: !!this.#hash, action: () => this.#startHash(true) }
                : { label: 'Checksums (SHA-256)', hint: it?.fullHashed ? 'all files ✓' : 'no files', disabled: true },
        ] });
    }

    async #showClocks() {
        const [devices, shifts] = await Promise.all([catalogApi.devices(this.#o.projectRoot), catalogApi.clockShifts(this.#o.projectRoot)]);
        this.#devices = devices;
        this.#shifts = shifts;
        const host = this.#q<HTMLElement>('.lib-import-host')!;
        const fmt = (t: string | null) => (t ? t.replace('T', ' ') : 'start');
        const periodRow = (p: ClockPeriod, i: number) => `<div class="lib-row lib-period" data-i="${i}">
            <input class="input" type="datetime-local" step="1" data-k="from" value="${esc(p.from ?? '')}" title="Recorder time from which this clock applies; empty = from the first recording">
            <input class="input" data-k="clock" list="lib-clock-list" value="${esc(p.clock)}">
            ${i > 0 ? `<input class="input lib-from-path" data-k="fromPath" value="${esc(p.fromPath ?? '')}" placeholder="first file: automatic"
              title="Only matters when the clock was set back while recording (times repeat): the first file after the change. Empty = decided by file order.">` : ''}
            <button class="btn btn--sm btn--ghost" data-act="period-del" title="Remove">✕</button></div>`;
        const devRow = (d: DeviceInfo) => `<tr data-device="${d.id}"><td>${esc(d.name)}<div class="lib-hint">${esc(d.sites.join(', '))}</div></td>
            <td class="num">${d.recordings.toLocaleString()}</td>
            <td><div class="lib-periods">${(d.periods.length ? d.periods : [{ from: null, clock: '' }]).map(periodRow).join('')}</div>
              <button class="btn btn--sm btn--ghost" data-act="period-add">+ change</button></td>
            <td><button class="btn btn--sm" data-act="device-clock-apply">Apply</button> <span class="lib-hint" data-k="clock-result"></span></td></tr>`;
        host.innerHTML = `<div class="lib-import-head"><h3>Recorder clocks</h3><span class="lib-spacer"></span>
            <button class="btn btn--sm btn--ghost" data-act="import-close" title="Close">✕</button></div>
          <div class="lib-import-preview">
            <p class="lib-hint">File names carry the recorder's own clock. Most recorders do not switch to daylight saving by themselves,
              but people sometimes set them by hand at a visit. Give each recorder its clock, with a change from a given recorder time
              if it was reset. Wall times stay, absolute times are recomputed. If the clock was set back while recording, the same
              times occur twice: file order (folder, name) decides which side a file is on, or name the first file after the change.
              An offset written into the file by the recorder (GUANO, AudioMoth) always wins.</p>
            ${shifts.length ? `<h4>Detected changes <button class="btn btn--sm" data-act="shifts-apply-all">Apply all</button></h4>
              <table class="lib-table lib-table--compact"><thead><tr><th>Recorder</th><th>From (recorder time)</th><th>Clock</th><th>Why</th><th></th></tr></thead><tbody>
              ${shifts.map((x, i) => `<tr data-shift="${i}"><td>${esc(x.device)}</td><td>${esc(fmt(x.kind === 'like-others' ? null : x.from))}</td>
                <td>${esc(x.clockBefore)} → ${esc(x.clockAfter)}</td>
                <td class="lib-hint">${x.kind === 'jump' ? `recording window moves by ${x.shiftMin > 0 ? '+' : ''}${x.shiftMin / 60} h from this night on`
                  : x.kind === 'set-back' ? `set back while recording: ${x.duplicates} files share a start time; file order decides before/after${x.unhashed ? ' (not fingerprinted yet: copies cannot be excluded)' : ''}`
                  : 'started after the others were changed and uses their new window'}</td>
                <td><button class="btn btn--sm btn--ghost" data-act="shift-apply">Apply</button></td></tr>`).join('')}</tbody></table>` : ''}
            <datalist id="lib-clock-list">${[-60, 0, 60, 120].map((m) => `<option value="${fixedClockLabel(m)}">`).join('')}
              ${timeZones().map((z) => `<option value="${esc(z)}">`).join('')}</datalist>
            <h4>Recorders</h4>
            <table class="lib-table lib-table--compact"><thead><tr><th>Recorder</th><th class="num">Recordings</th><th>Clock (from recorder time)</th><th></th></tr></thead>
            <tbody>${devices.map(devRow).join('')}</tbody></table></div>`;
        host.hidden = false;
    }

    #readPeriods(tr: HTMLElement): ClockPeriod[] {
        return [...tr.querySelectorAll<HTMLElement>('.lib-period')].map((r) => ({
            from: r.querySelector<HTMLInputElement>('[data-k="from"]')!.value || null,
            fromPath: r.querySelector<HTMLInputElement>('[data-k="fromPath"]')?.value.trim() || null,
            clock: r.querySelector<HTMLInputElement>('[data-k="clock"]')!.value.trim(),
        })).filter((p) => p.clock);
    }

    async #applyPeriods(deviceId: number, periods: ClockPeriod[]): Promise<string> {
        const r = await catalogApi.setDeviceClocks(this.#o.projectRoot, deviceId, periods);
        return `${r.updated.toLocaleString()} updated`
            + (r.gap ? `, ${r.gap} in the spring-forward gap (+1 h)` : '')
            + (r.ambiguous ? `, ${r.ambiguous} in a repeated hour (decided by file order)` : '')
            + (r.fromHeader ? `, ${r.fromHeader} use the offset written by the recorder` : '');
    }

    async #onClockAction(act: string, t: HTMLElement) {
        let clocksChanged = false;
        try {
            if (act === 'period-add') {
                const box = t.closest('td')!.querySelector('.lib-periods')!;
                const i = box.children.length;
                box.insertAdjacentHTML('beforeend', `<div class="lib-row lib-period" data-i="${i}">
                  <input class="input" type="datetime-local" step="1" data-k="from"><input class="input" data-k="clock" list="lib-clock-list" placeholder="UTC+02:00">
                  <button class="btn btn--sm btn--ghost" data-act="period-del" title="Remove">✕</button></div>`);
            } else if (act === 'period-del') {
                t.closest('.lib-period')!.remove();
            } else if (act === 'device-clock-apply') {
                const tr = t.closest<HTMLElement>('tr[data-device]')!;
                const msg = await this.#applyPeriods(Number(tr.dataset.device), this.#readPeriods(tr));
                clocksChanged = true;
                tr.querySelector('[data-k="clock-result"]')!.textContent = msg;
            } else if (act === 'shift-apply' || act === 'shifts-apply-all') {
                const list = act === 'shift-apply' ? [this.#shifts[Number(t.closest<HTMLElement>('[data-shift]')!.dataset.shift)]] : this.#shifts;
                // Several shifts of one recorder build on each other; each recorder is written once.
                const byDevice = new Map<number, ClockPeriod[]>();
                for (const x of list) {
                    const cur = byDevice.get(x.deviceId) ?? this.#devices.find((v) => v.id === x.deviceId)?.periods ?? [];
                    byDevice.set(x.deviceId, periodsWithShift(cur, x));
                }
                for (const [deviceId, periods] of byDevice) {
                    await this.#applyPeriods(deviceId, periods);
                    clocksChanged = true;
                }
                await this.#showClocks();
            }
        } catch (e) {
            const out = t.closest('tr')?.querySelector('[data-k="clock-result"]');
            if (out) out.textContent = `Error: ${e}`; else this.#setStats(`Error: ${e}`);
        } finally {
            // Also after a partial failure: times written so far changed rows and dataset counts.
            if (clocksChanged) { this.#v.datasetsChanged(); void this.reload(); }
        }
    }

    #showDuplicates() {
        const it = this.#integrity;
        if (!it) return;
        const host = this.#q<HTMLElement>('.lib-import-host')!;
        host.innerHTML = `<div class="lib-import-head"><h3>Identical copies</h3>
            <span class="lib-stats">${it.duplicateGroups.toLocaleString()} groups of files with the same content${it.duplicateGroups > it.duplicates.length ? ` (first ${it.duplicates.length} shown)` : ''}</span>
            <span class="lib-spacer"></span><button class="btn btn--sm btn--ghost" data-act="import-close" title="Close">✕</button></div>
          <div class="lib-import-preview"><table class="lib-table lib-table--compact"><thead><tr><th>Files</th><th class="num">Size</th><th>Checked</th></tr></thead><tbody>
          ${it.duplicates.map((g) => `<tr><td>${g.paths.map((p) => `<div><code>${esc(p)}</code></div>`).join('')}</td><td class="num">${formatBytes(g.size)}</td>
            <td title="${g.verified ? 'Same SHA-256: byte-identical' : 'Same fingerprint (size, start, end); compute checksums to confirm'}">${g.verified ? 'SHA-256 ✓' : 'fingerprint'}</td></tr>`).join('')}
          </tbody></table></div>`;
        host.hidden = false;
    }

    focus() { this.el.focus(); }

    reload(opts: { keepPicks?: boolean } = {}): Promise<void> { return this.#v.reload(opts); }

    /** The shared view changed (this panel or another one changed it). */
    #onView(change: ViewChange) {
        if (change === 'loading') { this.el.dataset.loading = '1'; return; }   // tests and styles: a reload is under way
        if (change === 'ready') { delete this.el.dataset.loading; this.#syncEmpty(); return; }
        if (change === 'rows') { this.#renderRows(); return; }
        if (change === 'selection') { this.#markSelection(); return; }
        // Review state of a few rows changed (Annotate): rows and counts only, the Fields inputs keep unsaved edits.
        if (change === 'review') { this.#renderRows(); this.#renderStats(); return; }
        // query
        if (this.#v.error) {
            // The view has no rows any more: do not leave the previous table and calendar clickable.
            this.#setStats(`Catalog error: ${this.#v.error}`);
            this.#renderRows();
            this.#drawHeat();
            this.#updateSide();
            return;
        }
        this.#renderFacets();
        this.#renderStats();
        this.#drawHeat();
        this.#updateSide();
        this.#syncParts();
    }

    /** Picks the selection panel shows (to skip redundant updates). */
    #sideKey = '';
    get #pickKey(): string { return this.#v.pickAll ? `*-${[...this.#v.unpicked].join()}` : [...this.#v.picked].join(); }

    #updateSide() {
        const f = this.#v.facets;
        const active = this.#v.active;
        const lists = {
            sites: f?.sites ?? [], devices: f?.devices ?? [],
            datasets: this.#v.datasets.filter((d) => d.kind === 'static'),
            activeStatic: active?.kind === 'static' ? active.id : null,
        };
        // A copy: later filter edits must not widen a bulk edit that shows this count.
        this.#sideKey = this.#pickKey;
        void this.#side.show(this.#v.selection, this.#v.pickedCount, lists);
    }

    /** Summary line (also its tooltip: the panel header may cut it off). */
    #messageTimer: ReturnType<typeof setTimeout> | null = null;
    /** A message stays for a while; the reload after an import must not wipe it at once. */
    #setStats(text: string, message = true) {
        if (!message && this.#messageTimer) return;
        if (this.#messageTimer) clearTimeout(this.#messageTimer);
        this.#messageTimer = message ? setTimeout(() => { this.#messageTimer = null; if (!this.#disposed) this.#renderStats(); }, 10_000) : null;
        const el = this.#q<HTMLElement>('.lib-stats');
        if (el) { el.textContent = text; el.title = text; el.classList.toggle('is-message', message); }
    }

    #renderStats() {
        const f = this.#v.facets;
        if (!f) return;
        const hours = f.seconds ? `${formatDuration(f.seconds)} · ` : '';
        const span = f.firstMs != null && f.lastMs != null
            ? ` · ${new Date(f.firstMs).toISOString().slice(0, 10)} – ${new Date(f.lastMs).toISOString().slice(0, 10)}` : '';
        this.#setStats(`${f.total.toLocaleString()} recordings · ${hours}${formatBytes(f.bytes)}${span}${f.noStart ? ` · ${f.noStart} without start time` : ''}`, false);
    }

    #renderFacets() {
        const f = this.#v.facets;
        const host = this.#q('.lib-facets')!;
        if (!f) { host.innerHTML = ''; return; }
        const max = (vals: Facets['sites']) => Math.max(1, ...vals.map((v) => v.count));
        const list = (kind: 'site' | 'device' | 'tag', title: string, vals: Facets['sites'], sel: number[] = []) => vals.length ? `
          <section><h4>${kind !== 'tag' ? `<button class="lib-eye${this.#tile.show[kind] ? ' is-on' : ''}" data-act="field-show" data-f="${kind}"
              title="${this.#tile.show[kind] ? 'Hide' : 'Show'} on the tiles"></button>` : ''}${title}${sel.length ? ` <button class="btn btn--sm btn--ghost" data-act="clear-${kind}">all</button>` : ''}</h4>
          ${vals.map((v) => `<label class="lib-facet${sel.includes(v.id) ? ' is-on' : ''}" style="--pill:${valueColor(kind, v.name)};--share:${(v.count / max(vals)) * 100}%"><input type="checkbox" data-facet="${kind}" value="${v.id}"${sel.includes(v.id) ? ' checked' : ''}>
            <span>${esc(v.name)}</span><span class="num">${v.count.toLocaleString()}</span></label>`).join('')}</section>` : '';
        const tf = this.#v.filter;
        const preset = TIME_PRESETS.findIndex((p) => p.from === (tf.hourFrom ?? null) && p.to === (tf.hourTo ?? null));
        host.innerHTML = `
          ${this.#datasetSection()}
          ${this.#originSection()}
          ${tf.status ? `<section><h4>Status: ${esc(tf.status)} <button class="btn btn--sm btn--ghost" data-act="clear-status">all</button></h4></section>` : ''}
          <section><h4>Search</h4><input class="input" data-k="path" placeholder="Path contains…" value="${esc(tf.pathContains ?? '')}"></section>
          ${this.#dateHist()}
          ${this.#hourHist(preset)}
          <section><h4>Labels</h4><select class="field-select" data-k="labels">
            <option value=""${tf.hasLabels == null ? ' selected' : ''}>any</option>
            <option value="1"${tf.hasLabels === true ? ' selected' : ''}>with labels</option>
            <option value="0"${tf.hasLabels === false ? ' selected' : ''}>without labels</option></select></section>
          ${this.#findsSection()}
          ${list('site', 'Sites', f.sites, tf.siteIds)}
          ${list('device', 'Recorders <button class="btn btn--sm btn--ghost" data-act="clocks" title="Recorder clocks: offset, daylight saving, changes made by hand">clocks…</button>', f.devices, tf.deviceIds)}
          ${list('tag', 'Tags', f.tags ?? [], tf.tagIds)}
          <section><h4>Position${tf.bbox ? ' <button class="btn btn--sm btn--ghost" data-act="clear-area">all</button>' : ''}</h4>
            ${tf.bbox ? `<p class="lib-hint" title="Area drawn on the map">Area: ${esc(bboxLabel(tf.bbox))}</p>` : ''}
            <select class="field-select" data-k="pos" title="Own position (mobile, GPS) or the site's coordinates">
              <option value=""${tf.hasPosition == null ? ' selected' : ''}>any</option>
              <option value="1"${tf.hasPosition === true ? ' selected' : ''}>with position</option>
              <option value="0"${tf.hasPosition === false ? ' selected' : ''}>without position</option></select></section>
          <section><label class="lib-facet" title="Recordings that have no site or no recorder (path pattern did not give one)">
            <input type="checkbox" data-k="unassigned"${tf.unassigned ? ' checked' : ''}><span>Only with site or recorder missing</span></label></section>`;
        this.#renderViewbar();
    }

    /** Recordings with finds, or searched and empty: rain, wind and silent nights to leave out or throw away. */
    #findsSection(): string {
        const runs = this.#v.facets?.runs ?? [], x = this.#v.filter.finds;
        if (!runs.length && !x) return '';
        const opt = (v: string, text: string, on: boolean) => `<option value="${v}"${on ? ' selected' : ''}>${esc(text)}</option>`;
        return `<section class="lib-finds"><h4>Finds of a run</h4>
          <select class="field-select" data-k="finds" title="Empty: a run listened to the recording and found nothing (or everything was rejected in Review)">
            ${opt('', 'any', !x)}${opt('1', 'with finds', x?.some === true)}${opt('0', 'searched, but empty', x?.some === false)}</select>
          ${x ? `<select class="field-select" data-k="finds-run" aria-label="Run">${opt('', 'all runs', x.runId == null)}${x.runId != null && !runs.some((r) => r.id === x.runId) ? opt(String(x.runId), 'deleted run', true) : ''}${runs.map((r) => opt(String(r.id), runLabel(r), x.runId === r.id)).join('')}</select>
          <label class="lib-finds-min">counted from score <input class="input" type="number" data-k="finds-min" min="0" max="1" step="0.05" value="${x.minScore}"></label>` : ''}</section>`;
    }

    #chipText = '';

    /** "Last import" and where recordings came from (folder, online folder, phones) – a filter like sites. */
    #originSection(): string {
        const f = this.#v.facets;
        const tf = this.#v.filter;
        const src = f?.sources ?? [];
        const li = f?.lastImport;
        if (!src.length && !li) return '';
        const sel = tf.sourceIds ?? [];
        const max = Math.max(1, ...src.map((v) => v.count));
        const ago = (ms: number) => {
            const min = Math.round((Date.now() - ms) / 60000);
            return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 60 * 24 ? `${Math.round(min / 60)} h ago` : new Date(ms).toLocaleDateString();
        };
        const isLast = !!li && (tf.importIds ?? []).length > 0 && li.ids.every((x) => tf.importIds!.includes(x));
        const name = li?.sourceId != null ? src.find((s) => s.id === li.sourceId)?.name : null;
        return `<section class="lib-origin"><h4>Origin${sel.length || tf.importIds?.length ? ' <button class="btn btn--sm btn--ghost" data-act="clear-source">all</button>' : ''}</h4>
          ${li ? `<label class="lib-facet lib-facet--last${isLast ? ' is-on' : ''}" title="Recordings that came with the newest import${name ? ` (${esc(name)})` : ''}">
            <input type="checkbox" data-k="last-import"${isLast ? ' checked' : ''}>
            <span>Last import <small class="lib-muted">${esc(ago(li.createdMs))}</small></span><span class="num">${li.recordings.toLocaleString()}</span></label>` : ''}
          ${src.map((v) => `<label class="lib-facet${sel.includes(v.id) ? ' is-on' : ''}" style="--share:${(v.count / max) * 100}%" title="${esc(SOURCE_KIND[v.kind] ?? v.kind)}">
            <input type="checkbox" data-facet="source" value="${v.id}"${sel.includes(v.id) ? ' checked' : ''}>
            <span><span class="lib-src-icon" aria-hidden="true">${SOURCE_ICON[v.kind] ?? '▢'}</span> ${esc(v.name)}</span><span class="num">${v.count.toLocaleString()}</span></label>`).join('')}
        </section>`;
    }

    /** Bars as SVG (one unit wide each, scaled to the panel); `data-i` per bar for the brush. */
    #bars(kind: 'day' | 'hour', bars: { count: number; on: boolean; tip: string }[]): string {
        const max = Math.max(1, ...bars.map((b) => b.count));
        return `<svg class="lib-hist" data-hist="${kind}" viewBox="0 0 ${bars.length} 1" preserveAspectRatio="none" role="img"
            aria-label="${kind === 'day' ? 'Recordings per day' : 'Recordings per hour'} — drag to filter">
          ${bars.map((b, i) => {
              const h = b.count ? Math.max(0.04, b.count / max) : 0;
              return `<rect data-i="${i}" x="${i + 0.1}" width="0.8" y="${1 - h}" height="${h}" class="${b.on ? 'is-on' : ''}"><title>${esc(b.tip)}</title></rect>`;
          }).join('')}</svg>`;
    }

    #dateHist(): string {
        const tf = this.#v.filter;
        const bars = dayBars(this.#v.facets?.days ?? [], tf);
        const { from, to } = filterDays(tf);
        const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: '2-digit', month: 'short', timeZone: 'UTC' });
        const tip = (b: { from: string; to: string; count: number }) => `${b.from}${b.to !== b.from ? ` – ${b.to}` : ''}: ${b.count.toLocaleString()}`;
        return `<section class="lib-hist-sec"><h4>Date${from || to ? ' <button class="btn btn--sm btn--ghost" data-act="clear-period">all</button>' : ''}</h4>
          ${bars.length ? `${this.#bars('day', bars.map((b) => ({ ...b, tip: tip(b) })))}
          <div class="lib-hist-axis"><span>${short(bars[0].from)}</span><span>${short(bars[bars.length - 1].to)}</span></div>` : ''}
          <div class="lib-row lib-period"><input class="input" data-k="from" placeholder="YYYY-MM-DD" aria-label="From (local day, YYYY-MM-DD)" spellcheck="false" value="${from ?? ''}">
            <span>–</span><input class="input" data-k="to" placeholder="YYYY-MM-DD" aria-label="To (local day, YYYY-MM-DD)" spellcheck="false" value="${to ?? ''}"></div></section>`;
    }

    #hourHist(preset: number): string {
        const tf = this.#v.filter;
        const hh = (h: number) => String(h).padStart(2, '0');
        const bars = hourBars(this.#v.facets?.hours, tf).map((b) => ({ ...b, tip: `${hh(b.hour)}–${hh(b.hour + 1)} h: ${b.count.toLocaleString()}` }));
        return `<section class="lib-hist-sec"><h4>Time of day <span class="lib-h4-note">local</span>${tf.hourFrom != null ? ' <button class="btn btn--sm btn--ghost" data-act="clear-tod">all</button>' : ''}</h4>
          ${this.#bars('hour', bars)}
          <div class="lib-hist-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
          <select class="field-select" data-k="tod">${TIME_PRESETS.map((p, i) => `<option value="${i}"${i === preset ? ' selected' : ''}>${p.label}</option>`).join('')}
            ${preset < 0 ? `<option selected>${hh(tf.hourFrom!)}–${hh(tf.hourTo!)}</option>` : ''}</select>
          ${this.#sunControls()}</section>`;
    }

    /** Drag over a histogram: bars in range light up, release sets the filter (a click on the only kept bar clears it). */
    #brush: { svg: SVGSVGElement; kind: 'day' | 'hour'; start: number; cur: number; pointerId: number } | null = null;

    #brushIndex(svg: SVGSVGElement, x: number): number {
        const r = svg.getBoundingClientRect();
        const n = svg.viewBox.baseVal.width;
        return Math.max(0, Math.min(n - 1, Math.floor(((x - r.left) / Math.max(1, r.width)) * n)));
    }

    #onBrush(e: PointerEvent) {
        if (e.type === 'pointerdown') {
            const svg = (e.target as Element).closest<SVGSVGElement>('svg[data-hist]');
            if (!svg || e.button !== 0 || this.#brush) return;   // one brush at a time (second finger ignored)
            e.preventDefault();
            svg.setPointerCapture(e.pointerId);
            const i = this.#brushIndex(svg, e.clientX);
            this.#brush = { svg, kind: svg.dataset.hist as 'day' | 'hour', start: i, cur: i, pointerId: e.pointerId };
        } else if (!this.#brush || e.pointerId !== this.#brush.pointerId) return;
        const b = this.#brush;
        if (e.type === 'pointermove') b.cur = this.#brushIndex(b.svg, e.clientX);
        const [lo, hi] = b.start <= b.cur ? [b.start, b.cur] : [b.cur, b.start];
        b.svg.classList.add('is-brushing');
        b.svg.querySelectorAll<SVGRectElement>('rect[data-i]').forEach((r) => {
            const i = Number(r.dataset.i);
            r.classList.toggle('is-brush', i >= lo && i <= hi);
        });
        if (e.type === 'pointerdown' || e.type === 'pointermove') return;
        this.#brush = null;
        b.svg.classList.remove('is-brushing');
        if (e.type === 'pointercancel') { this.#renderFacets(); return; }
        const f = this.#v.filter;
        if (b.kind === 'day') {
            const bars = dayBars(this.#v.facets?.days ?? [], f);
            if (!bars.length) return;
            Object.assign(f, lo === hi && isOnlyBar(bars, lo) ? { localDayFrom: null, localDayTo: null, fromMs: null, toMs: null } : brushDays(bars, lo, hi));
        } else {
            const bars = hourBars(this.#v.facets?.hours, f);
            Object.assign(f, lo === hi && isOnlyBar(bars, lo) ? { hourFrom: null, hourTo: null } : brushHours(lo, hi));
        }
        void this.reload();
    }

    #datasetSection(): string {
        const a = this.#v.active;
        const item = (d: DatasetInfo) => `
          <button class="lib-ds${d.id === this.#v.activeDs ? ' is-on' : ''}${d.error ? ' is-bad' : ''}" data-act="ds-open" data-id="${d.id}" style="--pill:${safeColor(d.color) ?? 'var(--color-text-secondary)'}"
            title="${esc(d.description ?? '')}${d.description ? '\n' : ''}${d.kind === 'filter' ? 'Dynamic: saved filter, follows the catalog' : 'Static: fixed list'}${d.error ? `\n${esc(d.error)}` : ''}">
            <span class="lib-ds-icon" aria-hidden="true">${d.kind === 'filter' ? '⚲' : '▤'}</span><span class="lib-ds-name">${esc(d.name)}</span>
            <span class="num">${d.error ? '!' : d.recordings.toLocaleString()}</span></button>`;
        const actions = a ? `
          <div class="lib-ds-actions">
            ${this.#v.dirty ? `<button class="btn btn--sm" data-act="ds-save-filter" title="Store the current filters in “${esc(a.name)}”">Save filter</button>
              <button class="btn btn--sm btn--ghost" data-act="ds-revert" title="Back to the saved filter">Revert</button>` : ''}
            <button class="btn btn--sm btn--ghost" data-act="ds-edit" title="Name, description, colour">Edit…</button>
            <button class="btn btn--sm btn--ghost" data-act="ds-dup" title="${a.kind === 'filter' ? 'Copy with the same filter' : 'Copy with the same members'}">Copy</button>
            ${a.kind === 'filter' ? '<button class="btn btn--sm btn--ghost" data-act="ds-freeze" title="Static copy of the recordings it matches now. Later imports and edits do not change it — a fixed set to report on.">Freeze</button>' : ''}
            <button class="btn btn--sm btn--ghost${this.#confirmDelete ? ' lib-warn' : ''}" data-act="ds-del" title="Deletes the dataset only, never recordings">${this.#confirmDelete ? 'Really delete?' : 'Delete'}</button>
          </div>
          <p class="lib-hint">${esc(datasetCountText(a))}${a.description ? ` · ${esc(a.description)}` : ''}</p>` : '';
        return `<section class="lib-ds-section"><h4>Datasets <button class="btn btn--sm btn--ghost" data-act="ds-new" title="Save the current filter as a dataset, or start a fixed list">+ New</button></h4>
          <button class="lib-ds${this.#v.activeDs == null && this.#v.filter.datasetId == null ? ' is-on' : ''}" data-act="ds-all"><span class="lib-ds-icon" aria-hidden="true">◇</span><span class="lib-ds-name">All recordings</span></button>
          ${this.#v.datasets.map(item).join('')}
          ${this.#v.datasets.length ? '' : '<p class="lib-hint">Save a filter or a hand-picked list under a name to come back to it.</p>'}
          ${actions}</section>`;
    }

    #sunControls(): string {
        const w = this.#v.filter.sun ?? null;
        const preset = w ? SUN_PRESETS.findIndex((p) => sameSunWindow(p.w, w)) : -1;
        const ref = (side: 'from' | 'to') => `
          <span class="lib-row lib-sun-ref"><span>${side}</span>
            <select class="field-select" data-k="sun-${side}-ev">${SUN_EVENTS.map((e) => `<option value="${e.v}"${w?.[side].event === e.v ? ' selected' : ''}>${e.label}</option>`).join('')}</select>
            <input class="input" type="number" step="15" data-k="sun-${side}-off" value="${w?.[side].offsetMin ?? 0}" title="Minutes after (negative: before)"><span>min</span></span>`;
        return `<h4 title="Start time relative to the sun at the recording's own position or its site's coordinates. Recordings without a position are left out.">Sun</h4>
          <select class="field-select" data-k="sun">
            <option value=""${!w ? ' selected' : ''}>any</option>
            ${SUN_PRESETS.map((p, i) => `<option value="${i}"${i === preset ? ' selected' : ''}>${p.label}</option>`).join('')}
            <option value="custom"${w && preset < 0 ? ' selected' : ''}>custom…</option></select>
          ${w ? ref('from') + ref('to') : ''}`;
    }

    async #onDatasetAction(act: string, btn: HTMLElement) {
        const root = this.#o.projectRoot;
        const a = this.#v.active;
        if (act !== 'ds-del') this.#confirmDelete = false;
        const fail = (e: unknown) => { this.#setStats(`Dataset: ${e}`); };
        try {
            if (act === 'ds-all') { this.#v.activeDs = null; this.#v.filter = {}; }
            else if (act === 'ds-open') {
                const d = this.#v.datasets.find((x) => x.id === Number(btn.dataset.id));
                if (!d) return;
                this.#v.activeDs = d.id;
                this.#v.filter = d.kind === 'filter' ? structuredClone(d.filter ?? {}) : { datasetId: d.id };
            }
            else if (act === 'ds-new') {
                const static_ = this.#v.active?.kind === 'static' && isEmptyFilter({ ...this.#v.filter, datasetId: null });
                this.#showHost('New dataset', new DatasetDialog({
                    projectRoot: root, filter: { ...this.#v.filter }, filterText: this.#chipText, shown: this.#v.facets?.total ?? 0,
                    kind: static_ || isEmptyFilter(this.#v.filter) ? 'static' : 'filter',
                    // Some recordings picked (not just "all shown"): save exactly those.
                    picks: this.#v.pickedCount && (!this.#v.pickAll || this.#v.unpicked.size)
                        ? { selection: this.#v.selection, count: this.#v.pickedCount } : null,
                    onDone: (id) => { this.#hideImport(); void this.#openDataset(id); },
                }).el);
                return;
            }
            else if (act === 'ds-edit' && a) {
                this.#showHost(`Dataset “${a.name}”`, new DatasetDialog({
                    projectRoot: root, dataset: a, filter: this.#v.filter, filterText: this.#chipText, shown: this.#v.facets?.total ?? 0,
                    onDone: () => { this.#hideImport(); this.#v.datasetsChanged(); void this.reload({ keepPicks: true }); },
                }).el);
                return;
            }
            else if (act === 'ds-save-filter' && a) await catalogApi.updateDataset(root, a.id, { filter: normalizeFilter(this.#v.filter) });
            else if (act === 'ds-revert' && a) this.#v.filter = structuredClone(a.filter ?? {});
            else if ((act === 'ds-dup' || act === 'ds-freeze') && a) {
                const freeze = act === 'ds-freeze';
                const id = await catalogApi.duplicateDataset(root, a.id, copyName(a.name, this.#v.datasets.map((d) => d.name), freeze), freeze);
                await this.#openDataset(id);
                return;
            }
            else if (act === 'ds-del' && a) {
                if (!this.#confirmDelete) { this.#confirmDelete = true; this.#renderFacets(); return; }
                this.#confirmDelete = false;
                await catalogApi.deleteDataset(root, a.id);
                // Another dataset opened meanwhile stays open; only the deleted one's view goes back to all.
                if (this.#v.activeDs === a.id) { this.#v.activeDs = null; this.#v.filter = {}; }
            }
            else return;
        } catch (e) { fail(e); return; }
        if (act !== 'ds-open' && act !== 'ds-all' && act !== 'ds-revert') this.#v.datasetsChanged();
        await this.reload();
    }

    #openDataset(id: number) { return this.#v.openDataset(id); }

    /** Active filters as removable chips (above the grid). */
    #renderViewbar() {
        const chips = viewChips(this.#v.filter, this.#v.facets, this.#v.datasets, valueColor);
        this.#chipText = chipsText(chips);
        // Split (spaces): the view bar above the spaces shows the chips.
        if (this.parts) return;
        const host = this.#q<HTMLElement>('.lib-viewbar')!;
        host.innerHTML = chips.length
            ? chips.map((c) => `<span class="lib-chip" data-k="${c.kind}"${c.id != null ? ` data-id="${c.id}"` : ''}${c.color ? ` style="--pill:${c.color}"` : ''}>${esc(c.label)}<button data-act="chip-clear" title="Remove this filter">×</button></span>`).join('')
              + (chips.length > 1 ? '<button class="lib-chip lib-chip--reset" data-act="chip-clear" data-k="all">Reset</button>' : '')
            : `<span class="lib-muted">${(this.#v.facets?.total ?? 0).toLocaleString()} recordings · no filter</span>`;
    }

    #clearChip(k: string, id: number | null) { void this.#v.clearChip(k as ChipKind | 'all', id); }

    #renderRows() {
        if (this.#view === 'grid') { this.#renderTiles(); return; }
        this.#cols = 1;
        const grid = this.#q<HTMLElement>('.lib-grid')!;
        const spacer = this.#q<HTMLElement>('.lib-grid-spacer')!;
        const host = this.#q<HTMLElement>('.lib-grid-rows')!;
        const total = this.#v.facets?.total ?? this.#v.rows.length;
        spacer.style.height = `${total * ROW_H}px`;
        const first = Math.max(0, Math.floor(grid.scrollTop / ROW_H) - 5);
        const last = Math.min(total, Math.ceil((grid.scrollTop + grid.clientHeight) / ROW_H) + 5);
        if (last > this.#v.rows.length && this.#v.hasMore) void this.#v.loadMore();
        host.style.transform = `translateY(${first * ROW_H}px)`;
        let html = '';
        for (let i = first; i < Math.min(last, this.#v.rows.length); i++) {
            const r = this.#v.rows[i];
            const gone = r.status === 'missing';
            html += `<div class="lib-r${this.#v.isPicked(r.id) ? ' is-sel' : ''}${i === this.#v.current ? ' is-cur' : ''}${gone ? ' is-missing' : ''}" data-i="${i}" title="${esc(r.path)}${gone ? ' — not found at the last import' : ''}">
              <span class="c-path">${esc(r.path ?? '')}</span><span class="c-time">${esc(localTime(r))}</span>
              <span class="c-site">${esc(r.site ?? '')}</span><span class="c-dev">${esc(r.device ?? '')}</span>
              <span class="c-size">${r.size != null ? formatBytes(r.size) : ''}</span><span class="c-lab">${r.labels || ''}</span></div>`;
        }
        host.innerHTML = html;
        this.#qa<HTMLElement>('.lib-grid-head [data-sort]').forEach((h) =>
            h.classList.toggle('is-sorted', h.dataset.sort === this.#v.sort));
    }

    /** Calendar geometry of the last drawing (for clicks, drags and the tooltip). */
    #cal: { left: number; top: number; cw: number; ch: number; days: string[]; counts: Map<string, number> } | null = null;
    #calBrush: { a: CalCell; b: CalCell } | null = null;

    #drawHeat() {
        const c = this.#q<HTMLCanvasElement>('.lib-heat');
        if (!c) return;
        // One-piece library: a 110 px strip; calendar panel: as tall as the panel.
        const W = c.clientWidth || 600, H = Math.max(110, this.parts ? c.clientHeight : 0), LEFT = 24;
        const { top: TOP, rowH: ch } = heatGeometry(H);
        const dpr = window.devicePixelRatio || 1;
        c.width = Math.round(W * dpr);
        c.height = Math.round(H * dpr);
        const g = c.getContext('2d')!;
        g.scale(dpr, dpr);
        g.clearRect(0, 0, W, H);
        const days = continuousDays(this.#v.heat.map((h) => h.day));
        this.#cal = null;
        if (!days.length) return;
        const css = getComputedStyle(this.el);
        const accent = css.getPropertyValue('--color-accent').trim() || '#38bdf8';
        const muted = css.getPropertyValue('--color-text-secondary').trim() || '#888';
        const strong = css.getPropertyValue('--color-text-primary').trim() || '#fff';
        const max = Math.max(...this.#v.heat.map((h) => h.count));
        const cw = (W - LEFT) / days.length;
        const idx = new Map(days.map((d, i) => [d, i]));
        const counts = new Map<string, number>();
        const tf = this.#v.filter;
        for (const h of this.#v.heat) {
            counts.set(`${h.day}|${h.hour}`, h.count);
            const on = cellInView(h.day, h.hour, tf);
            // Cells outside the period / time of day stay visible, dimmed: the rest of the calendar is still a click away.
            g.fillStyle = on ? accent : muted;
            g.globalAlpha = on ? 0.15 + 0.85 * (h.count / max) : 0.08 + 0.17 * (h.count / max);
            g.fillRect(LEFT + idx.get(h.day)! * cw, TOP + h.hour * ch, Math.max(1, cw - 0.5), ch - 0.5);
        }
        g.globalAlpha = 1;
        this.#cal = { left: LEFT, top: TOP, cw, ch, days, counts };
        // Sunrise and sunset at the mean position of the recordings, in each day's local clock.
        const sun = sunLines(days, this.#v.facets?.days ?? [], this.#v.facets?.center);
        if (sun) {
            g.save();
            g.strokeStyle = '#f59e0b';
            g.lineWidth = 1.25;
            g.setLineDash([4, 3]);
            for (const k of ['rise', 'set'] as const) {
                g.beginPath();
                let open = false;
                sun.forEach((s, i) => {
                    const v = s[k];
                    if (v == null) { open = false; return; }
                    const x = LEFT + (i + 0.5) * cw, y = TOP + v * ch;
                    if (open) g.lineTo(x, y); else g.moveTo(x, y);
                    open = true;
                });
                g.stroke();
            }
            g.restore();
        }
        // Picked recordings (of the loaded rows) and the current one.
        const cellOf = (r: CatalogRow | undefined) => {
            if (r?.startMs == null) return null;
            const t = new Date(r.startMs + (r.localOffsetMin ?? 0) * 60_000);
            const i = idx.get(t.toISOString().slice(0, 10));
            return i == null ? null : { i, hour: t.getUTCHours() };
        };
        const marked = new Set<string>();
        g.strokeStyle = strong;
        g.lineWidth = 1;
        for (const r of this.#v.rows) {
            if (!this.#v.isPicked(r.id)) continue;
            const cell = cellOf(r);
            if (!cell || marked.has(`${cell.i}|${cell.hour}`)) continue;
            marked.add(`${cell.i}|${cell.hour}`);
            g.strokeRect(LEFT + cell.i * cw + 0.5, TOP + cell.hour * ch + 0.5, Math.max(1, cw - 1.5), ch - 1.5);
        }
        const cur = cellOf(this.#v.rows[this.#v.current ?? -1]);
        if (cur) {
            g.lineWidth = 2;
            g.strokeRect(LEFT + cur.i * cw, TOP + cur.hour * ch, Math.max(2, cw - 0.5), ch - 0.5);
        }
        if (this.#calBrush) {
            const { a, b } = this.#calBrush;
            const [i0, i1] = [Math.min(a.i, b.i), Math.max(a.i, b.i)];
            const [h0, h1] = a.i !== b.i && a.hour === b.hour ? [0, 23] : [Math.min(a.hour, b.hour), Math.max(a.hour, b.hour)];
            // In the text colour: accent on accent cells would not show.
            g.fillStyle = strong;
            g.globalAlpha = 0.22;
            g.fillRect(LEFT + i0 * cw, TOP + h0 * ch, (i1 - i0 + 1) * cw, (h1 - h0 + 1) * ch);
            g.globalAlpha = 1;
            g.strokeStyle = strong;
            g.lineWidth = 1.5;
            g.setLineDash([]);
            g.strokeRect(LEFT + i0 * cw, TOP + h0 * ch, (i1 - i0 + 1) * cw, (h1 - h0 + 1) * ch);
        }
        g.fillStyle = muted;
        g.font = `${HEAT_FONT}px sans-serif`;
        g.textBaseline = 'middle';
        for (const hr of [0, 6, 12, 18]) g.fillText(String(hr).padStart(2, '0'), 2, TOP + hr * ch + ch / 2);
        // Date ticks: about every 80 px, on day boundaries.
        g.textBaseline = 'alphabetic';
        const every = Math.max(1, Math.ceil(80 / cw));
        for (let i = 0; i < days.length; i += every) g.fillText(days[i].slice(5), LEFT + i * cw, H - 2);
    }

    /** Calendar: click a day, drag a rectangle (days, and hours when it spans several rows); tooltip per cell. */
    #onCalendar(e: PointerEvent) {
        const c = e.currentTarget as HTMLCanvasElement;
        const cal = this.#cal;
        if (!cal) return;
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        const cell = cellAt(x, y, { ...cal, days: cal.days.length });
        if (e.type === 'pointerdown') {
            if (e.button !== 0 || x < cal.left) return;
            c.setPointerCapture(e.pointerId);
            this.#calBrush = { a: cell, b: cell };
            return;
        }
        if (e.type === 'pointermove') {
            const day = cal.days[cell.i];
            const hh = (h: number) => String(h).padStart(2, '0');
            c.title = x < cal.left ? 'Recordings per day (columns) and local hour (rows). Click a day, drag to pick days and hours.'
                : `${day} ${hh(cell.hour)}–${hh(cell.hour + 1)} h: ${(cal.counts.get(`${day}|${cell.hour}`) ?? 0).toLocaleString()} recordings`;
            if (this.#calBrush && (cell.i !== this.#calBrush.b.i || cell.hour !== this.#calBrush.b.hour)) {
                this.#calBrush.b = cell;
                this.#drawHeat();
            }
            return;
        }
        const brush = this.#calBrush;
        this.#calBrush = null;
        if (!brush || e.type === 'pointercancel') { this.#drawHeat(); return; }
        Object.assign(this.#v.filter, calendarBrush(cal.days, brush.a, brush.b, this.#v.filter));
        void this.reload();
    }

    /** Mark picked and current rows without re-rendering (a re-render between the clicks would break double-click). */
    #markSelection() {
        const v = this.#v;
        this.#qa<HTMLElement>('.lib-r').forEach((el) => {
            const k = Number(el.dataset.i);
            el.classList.toggle('is-sel', v.isPicked(v.rows[k]?.id));
            el.classList.toggle('is-cur', k === v.current);
        });
        if (this.#pickKey !== this.#sideKey) this.#updateSide();
        this.#drawHeat();   // picked and current cells
    }

    #renderTiles() {
        const grid = this.#q<HTMLElement>('.lib-grid')!;
        const spacer = this.#q<HTMLElement>('.lib-grid-spacer')!;
        const host = this.#q<HTMLElement>('.lib-grid-rows')!;
        const total = this.#v.facets?.total ?? this.#v.rows.length;
        const { w, h } = TILE_SIZES[this.#tile.zoom];
        const tw = this.#tileW, th = this.#tileH;
        const win = gridWindow(grid.clientWidth - 2 * TILE_GAP, total, grid.scrollTop, grid.clientHeight, tw, th);
        this.#cols = win.cols;
        spacer.style.height = `${win.height + TILE_GAP}px`;
        if (win.last > this.#v.rows.length && this.#v.hasMore) void this.#v.loadMore();
        host.style.transform = `translateY(${(win.first / win.cols) * th}px)`;
        host.style.gridTemplateColumns = `repeat(${win.cols}, minmax(${w}px, 1fr))`;
        host.style.setProperty('--thumb-h', `${h}px`);
        host.style.gridAutoRows = `${th - TILE_GAP}px`;
        host.style.gap = `${TILE_GAP}px`;
        let html = '';
        const wanted: number[] = [];
        for (let i = win.first; i < Math.min(win.last, this.#v.rows.length); i++) {
            const r = this.#v.rows[i];
            const gone = r.status === 'missing';
            const thumb = this.#thumbs.get(r.id);
            if (thumb === undefined && !gone) wanted.push(r.id);
            const [date, time] = localTime(r).split(' ');
            const sel = this.#v.isPicked(r.id);
            const pills = [
                this.#tile.show.site && r.site ? `<span class="lib-pill" style="--pill:${valueColor('site', r.site)}">${esc(r.site)}</span>` : '',
                this.#tile.show.device && r.device ? `<span class="lib-pill" style="--pill:${valueColor('device', r.device)}">${esc(r.device)}</span>` : '',
            ].join('') || `<span class="lib-pill lib-pill--file">${esc((r.path ?? '').split('/').pop())}</span>`;
            html += `<div class="lib-r lib-tile${sel ? ' is-sel' : ''}${i === this.#v.current ? ' is-cur' : ''}${gone ? ' is-missing' : ''}" data-i="${i}"
                title="${esc(r.path)}${gone ? ' — not found at the last import' : typeof thumb === 'string' ? ` — no preview: ${esc(thumb)}` : ''}">
              <div class="lib-tile-img">
                <canvas width="${w}" height="${h}" data-id="${r.id}"></canvas>
                <div class="lib-tile-top"><span class="lib-tile-check" data-act="tile-check" title="Select (Ctrl+click, Shift+click for a range)"></span>${pills}
                  ${r.labels ? `<span class="lib-tile-lab" title="${r.labels} labels">◆ ${r.labels}</span>` : ''}</div>
                <div class="lib-tile-bottom"><b>${esc(time ?? '')}</b><span>${esc(date ?? '')}</span>
                  ${gone ? '<em>missing</em>' : ''}<span class="lib-spacer"></span>${r.durationS != null ? `<span>${esc(clockDuration(r.durationS))}</span>` : ''}</div>
              </div></div>`;
        }
        host.innerHTML = html;
        host.querySelectorAll<HTMLCanvasElement>('canvas[data-id]').forEach((c) => this.#drawThumb(c));
        this.#thumbWanted = wanted;
        void this.#pumpThumbs();
    }

    #drawThumb(c: HTMLCanvasElement) {
        const th = this.#thumbs.get(Number(c.dataset.id));
        const g = c.getContext('2d');
        if (!g) return;
        if (th && typeof th !== 'string') {
            g.putImageData(new ImageData(thumbPixels(th, this.#lut), th.w, th.h), 0, 0);
            c.classList.remove('is-empty');
        } else {
            c.classList.add('is-empty');
            c.classList.toggle('is-failed', typeof th === 'string');
        }
    }

    /**
     * Keep at most THUMB_CACHE decoded thumbnails (Map order = insertion order, oldest first);
     * visible tiles stay. Evicted ones come back from the catalog's disk cache when scrolled to again.
     */
    #trimThumbs() {
        if (this.#thumbs.size <= THUMB_CACHE) return;
        const keep = new Set(this.#thumbWanted);
        for (const id of this.#thumbs.keys()) {
            if (this.#thumbs.size <= THUMB_CACHE) break;
            if (!keep.has(id)) this.#thumbs.delete(id);
        }
    }

    /** Pictures asked for before this was counted up may show old content. */
    #thumbsForgotten = 0;

    /** The files of these recordings have other content now (without `ids`: of any). */
    forgetPictures(ids: number[] | null = null) {
        this.#thumbsForgotten++;
        if (ids) for (const id of ids) this.#thumbs.delete(id); else this.#thumbs.clear();
        this.#renderRows();
    }

    /** Fetch thumbnails for the visible tiles, one batch at a time (scrolling replaces the wish list). */
    async #pumpThumbs() {
        if (this.#thumbBusy) return;
        this.#thumbBusy = true;
        try {
            for (;;) {
                const batch = this.#thumbWanted.filter((id) => !this.#thumbs.has(id)).slice(0, THUMB_BATCH);
                if (!batch.length) break;
                let res;
                const spec = this.#spec, forgotten = this.#thumbsForgotten;
                const stale = () => forgotten !== this.#thumbsForgotten || spec.w !== this.#spec.w || spec.maxHz !== this.#spec.maxHz;   // size, range or content changed meanwhile
                try {
                    res = await catalogApi.thumbs(this.#o.projectRoot, batch, spec);
                    if (stale()) continue;
                } catch (err) {
                    if (!stale()) for (const id of batch) this.#thumbs.set(id, String(err));
                    continue;
                }
                for (const r of res) {
                    this.#thumbs.set(r.recordingId, r.thumb ?? r.error ?? 'no preview');
                    this.#trimThumbs();
                    const c = this.#q<HTMLCanvasElement>(`.lib-tile canvas[data-id="${r.recordingId}"]`);
                    if (c) {
                        this.#drawThumb(c);
                        if (r.error) c.closest<HTMLElement>('.lib-tile')!.title += ` — no preview: ${r.error}`;
                    }
                }
            }
        } finally {
            this.#thumbBusy = false;
        }
    }

    async #open(i: number) {
        const row = this.#v.rows[i];
        if (!row) return;
        this.#v.select(i);
        // the large preview covers the line above the list
        const say = (text: string) => { this.#setStats(text); this.#expand.note(row, text); };
        // Not awaited here: a file on a server takes a while, and another recording may be opened meanwhile.
        const path = catalogApi.recordingPath(this.#o.projectRoot, row.id).then((p) => {
            if (!p) say('This recording\'s source folder is not located on this computer.');
            return p || null;
        }, (e) => { say(`Cannot open: ${(e as Error)?.message || e}`); return null; });   // on a server that cannot be reached
        await this.#o.openRecording(path, row);
    }

    #onClick(e: Event) {
        const t = e.target as HTMLElement;
        const sortBy = t.closest<HTMLElement>('[data-sort]')?.dataset.sort as CatalogSort | undefined;
        if (sortBy && sortBy !== this.#v.sort) { void this.#v.setSort(sortBy); return; }
        const row = t.closest<HTMLElement>('.lib-r');
        if (row) {
            const me = e as MouseEvent;
            const i = Number(row.dataset.i);
            if (this.#view === 'grid' && t.closest('[data-act="tile-check"]')) this.#v.select(i, { ctrl: !me.shiftKey, shift: me.shiftKey });
            else if (this.#view === 'grid' && !me.ctrlKey && !me.metaKey && !me.shiftKey) { this.#v.select(i, { ctrl: false, shift: false, keepPicks: true }); void this.#expand.show(i); }
            else this.#v.select(i, { ctrl: me.ctrlKey || me.metaKey, shift: me.shiftKey });
            return;
        }
        const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') this.#o.onClose?.();
        else if (act === 'tile-hz') this.#setTile({ maxHz: Number(t.closest<HTMLElement>('[data-v]')!.dataset.v) });
        else if (act === 'field-show') {
            const f = t.closest<HTMLElement>('[data-f]')!.dataset.f as 'site' | 'device';
            this.#setTile({ show: { ...this.#tile.show, [f]: !this.#tile.show[f] } });
        }
        else if (act === 'chip-clear') {
            const chip = t.closest<HTMLElement>('[data-k]')!;
            this.#clearChip(chip.dataset.k!, chip.dataset.id != null ? Number(chip.dataset.id) : null);
        }
        else if (act === 'view-table' || act === 'view-grid') this.#setView(act === 'view-grid' ? 'grid' : 'table');
        else if (act === 'open-import') this.#showImport();
        else if (act === 'open-entities') this.#showEntities();
        else if (act === 'more') this.#showMore(t.closest<HTMLElement>('[data-act]')!);
        else if (act === 'open-stats') { if (this.parts) this.#o.revealPart?.('stats'); else this.#showStats(); }
        else if (act === 'open-map') { if (this.parts) this.#o.revealPart?.('map'); else this.#showMap(); }
        else if (act === 'clear-area') { this.#v.filter.bbox = null; void this.reload(); }
        else if (act === 'hash-start' || act === 'hash-full') this.#startHash(act === 'hash-full');
        else if (act === 'hash-stop') { if (this.#hash?.kind !== 'full') readStopped.add(this.#o.projectRoot); void catalogApi.hashCancel(); }
        else if (act === 'show-dups') this.#showDuplicates();
        else if (act === 'clocks') void this.#showClocks();
        else if (act && ['period-add', 'period-del', 'device-clock-apply', 'shift-apply', 'shifts-apply-all'].includes(act)) {
            void this.#onClockAction(act, t.closest<HTMLElement>('[data-act]')!);
        }
        else if (act === 'show-missing') { this.#v.filter = { status: 'missing' }; void this.reload(); }
        else if (act === 'import-close') this.#hideImport();
        else if (act === 'clear-status') { this.#v.filter.status = null; void this.reload(); }
        else if (act === 'clear-site') { this.#v.filter.siteIds = []; void this.reload(); }
        else if (act === 'clear-device') { this.#v.filter.deviceIds = []; void this.reload(); }
        else if (act === 'clear-source') { this.#v.filter.sourceIds = []; this.#v.filter.importIds = []; void this.reload(); }
        else if (act === 'clear-tag') { this.#v.filter.tagIds = []; void this.reload(); }
        else if (act === 'clear-period') { Object.assign(this.#v.filter, { localDayFrom: null, localDayTo: null, fromMs: null, toMs: null }); void this.reload(); }
        else if (act === 'clear-tod') { Object.assign(this.#v.filter, { hourFrom: null, hourTo: null }); void this.reload(); }
        else if (act?.startsWith('ds-')) void this.#onDatasetAction(act, t.closest<HTMLElement>('[data-act]')!);
    }

    #onChange(e: Event) {
        const t = e.target as HTMLInputElement;
        if (t.closest('.lib-import-host')) return;
        if (t.dataset.k === 'tile-zoom') { this.#setTile({ zoom: Number(t.value) }); return; }
        const f = this.#v.filter;
        if (t.dataset.k === 'last-import') {
            f.importIds = t.checked ? [...(this.#v.facets?.lastImport?.ids ?? [])] : [];
        } else if (t.dataset.k === 'unassigned') {
            f.unassigned = t.checked;
        } else if (t.dataset.k === 'pos') {
            f.hasPosition = t.value === '' ? null : t.value === '1';
        } else if (t.dataset.facet) {
            const key = ({ site: 'siteIds', device: 'deviceIds', tag: 'tagIds', source: 'sourceIds' } as const)[t.dataset.facet as 'site' | 'device' | 'tag' | 'source'];
            const set = new Set(f[key] ?? []);
            if (t.checked) set.add(Number(t.value)); else set.delete(Number(t.value));
            f[key] = [...set];
        } else if (t.dataset.k === 'tod') {
            const p = TIME_PRESETS[Number(t.value)];
            if (!p) return;
            f.hourFrom = p.from;
            f.hourTo = p.to;
        } else if (t.dataset.k === 'from' || t.dataset.k === 'to') {
            // Text, not type=date: WebKitGTK shows today in an empty date field.
            if (!setPeriod(f, t.dataset.k, t.value)) { t.setCustomValidity('Day as YYYY-MM-DD'); t.reportValidity(); return; }
            t.setCustomValidity('');
        } else if (t.dataset.k === 'sun') {
            f.sun = t.value === '' ? null : t.value === 'custom' ? (f.sun ?? SUN_PRESETS[0].w) : SUN_PRESETS[Number(t.value)]?.w ?? null;
            if (f.sun) f.sun = structuredClone(f.sun);
        } else if (t.dataset.k?.startsWith('sun-') && f.sun) {
            const [, side, part] = t.dataset.k.split('-') as [string, 'from' | 'to', 'ev' | 'off'];
            if (part === 'ev') f.sun[side].event = t.value as SunEvent;
            else f.sun[side].offsetMin = Math.round(Number(t.value) || 0);
        } else if (t.dataset.k === 'labels') {
            f.hasLabels = t.value === '' ? null : t.value === '1';
        } else if (t.dataset.k === 'finds') {
            f.finds = t.value === '' ? null : { runId: f.finds?.runId ?? null, minScore: f.finds?.minScore ?? 0, some: t.value === '1' };
        } else if (t.dataset.k === 'finds-run' && f.finds) {
            f.finds = { ...f.finds, runId: t.value ? Number(t.value) : null };
        } else if (t.dataset.k === 'finds-min' && f.finds) {
            f.finds = { ...f.finds, minScore: Math.min(1, Math.max(0, Number(t.value) || 0)) };
        } else return;
        void this.reload();
    }

    #onSearch(e: Event) {
        const t = e.target as HTMLInputElement;
        if (t.dataset.k !== 'path') return;
        if (this.#searchTimer) clearTimeout(this.#searchTimer);
        this.#searchTimer = setTimeout(() => {
            this.#searchTimer = null;
            if (this.#disposed) return;
            this.#v.filter.pathContains = t.value.trim() || null;
            void this.reload().then(() => {
                if (this.#disposed) return;
                const inp = this.#q<HTMLInputElement>('[data-k="path"]');
                if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
            });
        }, 300);
    }

    /** Another space is shown: nothing of this one goes on or starts sounding. */
    quiet() { this.#expand.quiet(); }

    /** Shortcuts while nothing in the space has the focus. */
    onSpaceKey(e: KeyboardEvent) { if (e.key !== 'Escape' || this.#expand.isOpen) this.#onKey(e); }

    #onKey(e: KeyboardEvent) {
        if ((e.target as HTMLElement).closest('input, textarea, select')) return;
        if (this.#expand.onKey(e)) return;
        // Recording keys belong to the recording list; a focused button (Fields, datasets) keeps Enter/Space.
        if (e.key !== 'Escape' && (e.target as HTMLElement).closest('.lib-facets, button, a, [role="button"]')) return;
        if (e.key === 'Escape') {
            if (!this.#q<HTMLElement>('.lib-import-host')!.hidden) this.#hideImport(); else this.#o.onClose?.();
        } else if (e.key.startsWith('Arrow')) {
            const j = moveIndex(this.#v.current, e.key, this.#cols, this.#v.rows.length);
            if (j < 0) return;
            e.preventDefault();
            this.#v.setCurrent(j);
            this.#reveal(j);
        } else if (e.key === 'Enter' && this.#v.current >= 0) {
            void this.#open(this.#v.current);
        } else if (e.key === ' ' && this.#v.current >= 0) {
            e.preventDefault();
            void this.#expand.show(this.#v.current, { play: true });   // listen: large view with sound, also from the table
        }
    }

    #empty: AddRecordings | null = null;
    /** Nothing in the catalog yet: the ways to add recordings take the place of the empty list. */
    #syncEmpty(rebuild = false) {
        const empty = !!this.#o.embedded && this.#v.allTotal === 0 && !this.#v.error;
        if (empty === !!this.#empty && !rebuild) return;
        this.#empty?.dispose();
        this.#empty = null;
        this.el.classList.toggle('lib--empty', empty);
        const host = this.#q<HTMLElement>('.lib-empty')!;
        host.hidden = !empty;
        host.replaceChildren();
        if (!empty) { this.#renderRows(); return; }   // the list was hidden: lay it out at its real width
        const show = (files: number) => {
            this.#empty?.dispose();
            this.#empty = new AddRecordings({ onPick: (w) => this.#onAddWay(w), here: files ? { path: this.#o.projectRoot, files } : null });
            const h2 = document.createElement('h2');
            h2.textContent = 'Add recordings';
            host.replaceChildren(h2, this.#empty.el);
        };
        show(0);
        void this.#o.folderFiles?.().then((n) => { if (n && this.#empty && !this.#disposed) show(n); }).catch(() => {});
    }

    /** Offer the recordings of a folder: sites and times it reads from the paths, then Import. */
    importFolder(path: string) { this.#onAddWay({ kind: 'folder', path }); }

    /** "Add recordings": choose the way first (mockup S2). */
    #showImport() {
        if (this.#empty) { this.#hideImport(); return; }   // it is on the page already
        const add = new AddRecordings({ onPick: (w) => this.#onAddWay(w) });
        this.#showHost('Add recordings', add.el);
        this.#hostDispose = () => add.dispose();
    }

    #onAddWay(w: AddWay) {
        if (w.kind === 'phones') { this.#showReceive(); return; }
        if (w.kind === 'server') { this.showServers(); return; }
        let path = w.kind === 'folder' ? w.path : undefined;
        if (path && /\.zip$/i.test(path)) {
            // A session ZIP of BirdNET Live: its folder is the source (other session ZIPs there come along).
            const name = path.split(/[\\/]/).pop() ?? '';
            if (!/^(?:[0-9a-f]+__)?BirdNET_Live_/i.test(name)) {
                this.#setStats('Only BirdNET Live session ZIPs can be added directly; unpack other ZIPs and add the folder.');
                return;
            }
            path = path.slice(0, path.length - name.length - 1) || path;
        }
        const dlg = new ImportDialog({
            projectRoot: this.#o.projectRoot,
            onImported: () => this.#afterImport(),
            onDone: (message) => { this.#hideImport(); this.#setStats(message); },
            onReceive: () => this.#showReceive(),
            start: w.kind === 'webdav' ? 'webdav' : 'folder',
        });
        this.#showHost(w.kind === 'webdav' ? 'Connect an online folder' : 'Add from a folder', dlg.el);
        this.#importDialog = dlg;
        if (path) void dlg.useFolder(path);
    }

    #afterImport(opts: { keepPicks?: boolean } = {}) {
        this.#v.catalogChanged();
        void this.reload(opts);
        // Headers + fingerprints of new files in the background (renames are recognised on the next import).
        // What arrives by itself (phones, online folder) does not start again what was stopped.
        const root = this.#o.projectRoot;
        if (!opts.keepPicks) readStopped.delete(root);
        if (readStopped.has(root)) { void this.#loadIntegrity(); return; }
        void catalogApi.hashStart(root).catch(() => {}).finally(() => void this.#loadIntegrity());
    }

    /** "Phones": receive BirdNET Live uploads, invite phones (mockup S5). */
    showPhones() { this.#showReceive(); }

    /** Projects of SignaVis servers: connect one, see how far their copies are. */
    showServers() {
        const dlg = new ServerDialog({ projectRoot: this.#o.projectRoot, onManage: (address, token, project) => void this.#manageServer(address, token, project) });
        this.#showHost('SignaVis server', dlg.el);
        this.#hostDispose = () => dlg.dispose();
    }

    /** Members, folders, jobs and access of a server. Few people do that: loaded when asked for. */
    async #manageServer(address: string, token: string | null, project: number | null) {
        const { ServerAdmin } = await import('./server-admin-dialog.ts');
        if (this.#disposed) return;
        const dlg = new ServerAdmin({ projectRoot: this.#o.projectRoot, address, token, project, onBack: () => this.showServers() });
        this.#showHost('Manage server', dlg.el);
        this.#hostDispose = () => dlg.dispose();
    }

    #showReceive() {
        const dlg = new ReceiveDialog({
            projectRoot: this.#o.projectRoot,
            onImported: () => this.#afterImport(),
            onState: () => document.dispatchEvent(new CustomEvent('signavis:receiver-changed')),
        });
        this.#showHost('Phones', dlg.el);
        this.#hostDispose = () => dlg.dispose();
    }

    /** Cleanup of what the dialog host shows now (listeners, timers). */
    #hostDispose: (() => void) | null = null;

    #showHost(title: string, content: HTMLElement) {
        const host = this.#q<HTMLElement>('.lib-import-host')!;
        this.#hostDispose?.();
        this.#hostDispose = null;
        this.#importDialog = null;
        this.#mapDialog?.dispose();   // replaced by another dialog: stop its map and observer
        this.#mapDialog = null;
        host.innerHTML = `<div class="lib-import-head"><h3>${esc(title)}</h3><span class="lib-spacer"></span>
          <button class="btn btn--sm btn--ghost" data-act="import-close" title="Close (Esc)">✕</button></div>`;
        host.appendChild(content);
        host.hidden = false;
    }

    #showEntities() {
        this.#showHost('Sites & recorders', new EntitiesDialog({ projectRoot: this.#o.projectRoot, onChanged: () => void this.reload({ keepPicks: true }) }).el);
    }

    #showMap() {
        const dlg = new MapDialog({
            projectRoot: this.#o.projectRoot, filter: { ...this.#v.filter, bbox: null }, area: this.#v.filter.bbox ?? null, devices: this.#v.facets?.devices ?? [],
            className: this.#o.className, ...this.#mapActions(() => this.#hideImport()),
        });
        this.#showHost('Map', dlg.el);   // disposes a map shown before
        this.#mapDialog = dlg;
    }

    #showStats() {
        const tf = this.#v.filter;
        const filtered = Object.values(tf).some((v) => v != null && v !== false && !(Array.isArray(v) && !v.length));
        this.#showHost('Statistics', new StatsDialog({
            projectRoot: this.#o.projectRoot, filter: { ...tf }, filtered,
            onPickWeek: (siteId, week) => { this.#hideImport(); this.#pickWeek(siteId, week); },
        }).el);
    }

    /** The view this library shows (its own, or the shared one it was given). */
    get view(): CatalogView { return this.#v; }

    /** "Save as dataset" (view bar): the new-dataset dialog for the picked recordings, else for the current filter. */
    saveAsDataset() { void this.#onDatasetAction('ds-new', this.el); }

    /** Map clicks change the shared filter (dialog: `done` closes it first). */
    #mapActions(done: () => void) {
        const set = (f: CatalogFilter) => { done(); void this.#v.setFilter(f); };
        return {
            onArea: (bbox: [number, number, number, number]) => set({ ...this.#v.filter, bbox }),
            onSite: (id: number) => set({ ...this.#v.filter, siteIds: [id], bbox: null }),
            onWithoutPosition: () => set({ ...this.#v.filter, hasPosition: false, bbox: null }),
            onSpecies: (cls: string, runId: number | null, minScore: number) => set({ ...this.#v.filter,
                detection: { runId: runId ?? this.#v.filter.detection?.runId ?? null, class: cls, minScore } }),
            onChanged: () => void this.reload({ keepPicks: true }),
        };
    }

    /** Statistics cell: the same recordings it counts — its local Monday–Sunday, and "(no site)" really without one. */
    #pickWeek(siteId: number | null, week: string) {
        const f = this.#v.filter;
        const r = weekInPeriod(week, f.localDayFrom ?? null, f.localDayTo ?? null);
        void this.#v.setFilter({
            ...f, siteIds: siteId == null ? [] : [siteId], noSite: siteId == null,
            localDayFrom: r.from, localDayTo: r.to,   // UTC bounds (fromMs/toMs) stay: the cell counted within them
        });
    }

    // ── Map and statistics as panels (split) ───────────────────────
    #mapPart: MapDialog | null = null;
    #statsPart: StatsDialog | null = null;
    /** The filter changed since the part last loaded (it loads when shown). */
    #partStale = { map: false, stats: false };

    /** A part's panel became visible: build it the first time, reload it when the filter changed meanwhile. */
    partShown(part: keyof LibraryParts) {
        if (!this.parts || this.#disposed) return;
        const f = this.#v.filter;
        if (part === 'map') {
            if (!this.#mapPart) {
                this.#mapPart = new MapDialog({
                    projectRoot: this.#o.projectRoot, filter: { ...f, bbox: null }, area: f.bbox ?? null,
                    devices: this.#v.facets?.devices ?? [], panel: true, className: this.#o.className, onSites: () => { this.#o.revealPart?.('recordings'); this.#showEntities(); }, ...this.#mapActions(() => {}),
                });
                this.parts.map.replaceChildren(this.#mapPart.el);
            } else if (this.#partStale.map) this.#mapPart.setFilter({ ...f, bbox: null }, f.bbox ?? null, this.#v.facets?.devices ?? []);
            this.#partStale.map = false;
        } else if (part === 'stats') {
            if (!this.#statsPart) {
                this.#statsPart = new StatsDialog({
                    projectRoot: this.#o.projectRoot, filter: { ...f }, filtered: !isEmptyFilter(f),
                    onPickWeek: (siteId, week) => this.#pickWeek(siteId, week),
                });
                this.parts.stats.replaceChildren(this.#statsPart.el);
            } else if (this.#partStale.stats) void this.#statsPart.setFilter({ ...f }, !isEmptyFilter(f));
            this.#partStale.stats = false;
        }
    }

    /** New query: visible parts follow now, hidden ones when shown. */
    #syncParts() {
        if (!this.parts) return;
        this.#partStale = { map: !!this.#mapPart, stats: !!this.#statsPart };
        for (const k of ['map', 'stats'] as const) {
            if (this.#partStale[k] && this.parts[k].isConnected && this.parts[k].offsetParent !== null) this.partShown(k);
        }
    }

    #hideImport() {
        this.#hostDispose?.();
        this.#hostDispose = null;
        this.#mapDialog?.dispose();
        this.#mapDialog = null;
        const host = this.#q<HTMLElement>('.lib-import-host')!;
        host.hidden = true;
        host.innerHTML = '';
        this.#importDialog = null;
        this.#syncEmpty(true);
        this.el.focus();
    }
}

/** Every day from the first to the last given day (ISO dates), so gaps stay visible. */
export function continuousDays(days: string[]): string[] {
    if (!days.length) return [];
    const sorted = [...days].sort();
    const out: string[] = [];
    const end = Date.parse(`${sorted[sorted.length - 1]}T00:00:00Z`);
    for (let t = Date.parse(`${sorted[0]}T00:00:00Z`); t <= end && out.length < 20_000; t += 86_400_000) {
        out.push(new Date(t).toISOString().slice(0, 10));
    }
    return out;
}

/** 12 min · 3.4 h · 1,710 h */
export function formatDuration(seconds: number): string {
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
    const h = seconds / 3600;
    return `${h < 10 ? h.toFixed(1) : Math.round(h).toLocaleString()} h`;
}
