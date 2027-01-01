// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/map-dialog.ts — map of the (filtered) library
//
// Sites with coordinates (circle size = recordings), recordings with their
// own position (mobile recorders, GPS in the file, phone apps) binned on a
// grid that follows the zoom, GPS tracks as lines, detections (where each
// bird was heard, coloured by species) and the elevation profile of a
// chosen track below the map. A dragged rectangle
// filters the library to that area. GPX tracks are imported here and give
// recordings in their time span a position.
// ═══════════════════════════════════════════════════════════════════════

import {
    cellDegForZoom, matchReportText, type CatalogFilter, type FacetValue, type MapData, type DetectionGrid, type MapDetection, type MapDetections,
    type TrackDetections, type TrackInfo, type TrackProfile,
} from '../../../domain/catalog/catalog-types.ts';
import {
    detectionsOnTrack, fmtDist, HEAT_COLORS, heatColor, fmtDuration, nearestByDist, OTHER_SPECIES_COLOR, profilePath, profileScale,
    speciesColors, ticks,
} from '../../../domain/catalog/track-profile.ts';
import { catalogApi, pickFile } from '../../../infrastructure/tauri/catalogApi.ts';
import { speciesImageUrl } from '../../../infrastructure/tauri/runtime.ts';
import { loadLeaflet } from '../../components/geo-map-modal/geo-map-modal.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const day = (ms: number | null) => (ms == null ? '' : new Date(ms).toISOString().slice(0, 10));
const TRACK_COLORS = ['#e4572e', '#29335c', '#f3a712', '#669bbc', '#a8c686', '#8338ec'];

export interface MapDialogOptions {
    projectRoot: string;
    filter: CatalogFilter;
    devices: FacetValue[];
    /** Filter the library to an area, or to a site. */
    onArea: (bbox: [number, number, number, number]) => void;
    onSite: (siteId: number) => void;
    onWithoutPosition: () => void;
    /** Common name of a detection class ('' if unknown); the scientific name is shown beside it. */
    className?: (cls: string) => string;
    /** Filter the library to recordings with this species (detections of that run, at least that score). */
    /** `runId` null: the species over all runs (as filtered). */
    onSpecies?: (cls: string, runId: number | null, minScore: number) => void;
    /** Positions changed (track import/delete). */
    onChanged: () => void;
    /** Open "Sites & recorders" (offered while there are no positions). */
    onSites?: () => void;
    /** Placed in a panel (Lite spaces): map only, area and tracks behind small buttons on it. */
    panel?: boolean;
    /** Area filter in force, drawn as a dashed rectangle. */
    area?: [number, number, number, number] | null;
}

export class MapDialog {
    el: HTMLElement;
    #o: MapDialogOptions;
    #map: any = null;
    #layers: { sites: any; cells: any; tracks: any; heat: any; dets: any; hover: any } | null = null;
    #dets: MapDetections | null = null;
    #colors = new Map<string, string>();
    #showDets = true;
    /** Birds as points, or as a heatmap of one species ('' = all) counting detections or species. */
    #detMode: 'points' | 'heat' = 'points';
    #heatClass = '';
    #heatMeasure: 'detections' | 'species' = 'detections';
    #heatGen = 0;
    #minScore = 0.5;
    #detGen = 0;
    /** Track whose profile is shown, with its data. */
    #profile: { track: TrackInfo; color: string; data: TrackProfile; dets: TrackDetections | null } | null = null;
    #profileDetGen = 0;
    #profileW = 0;
    #data: MapData | null = null;
    #tracks: TrackInfo[] = [];
    #fitted = false;
    #gen = 0;
    #area: [number, number, number, number] | null;
    #areaLayer: any = null;

    constructor(o: MapDialogOptions) {
        this.#o = o;
        this.#area = o.area ?? null;
        this.el = document.createElement('div');
        this.el.className = o.panel ? 'lib-map lib-map--panel' : 'lib-map';
        const areaBtn = '<button class="btn btn--sm" data-act="area" title="Then drag a rectangle on the map">Filter by area</button>';
        this.el.innerHTML = `
          <div class="lib-map-main">
            <div class="lib-map-stage"><div class="lib-map-canvas"></div>
              ${o.panel ? '<p class="lib-map-legend" data-k="summary">Loading…</p>' : ''}</div>
            <section class="lib-map-profile" hidden></section>
          </div>
          ${o.panel ? `<div class="lib-map-bar">${areaBtn}
            <button class="btn btn--sm" data-act="side" aria-expanded="false" title="Birds on the map, GPS tracks and their elevation profile">Birds & tracks…</button></div>` : ''}
          <aside class="lib-map-side"${o.panel ? ' hidden' : ''}>
            ${o.panel ? '' : '<p class="lib-hint" data-k="summary">Loading…</p>'}
            <div class="lib-row">${o.panel ? '' : areaBtn}
              <button class="btn btn--sm btn--ghost" data-act="no-pos" hidden>Show those without position</button></div>
            <h4>Birds</h4>
            <label class="lib-check"><input type="checkbox" data-k="show-dets" checked> Show detections where they were heard</label>
            <label class="lib-field"><span>Min. confidence</span>
              <div class="lib-row"><input class="input lib-num" type="number" min="0" max="100" step="5" data-k="min-score" value="50"><span>%</span></div></label>
            <label class="lib-field"><span>Show as</span><select class="field-select" data-k="det-mode">
              <option value="points">Points (where each bird was heard)</option><option value="heat">Heatmap (distribution)</option></select></label>
            <div data-k="heat-opts" hidden>
              <label class="lib-field"><span>Species</span><select class="field-select" data-k="heat-class"><option value="">All species</option></select></label>
              <label class="lib-field" data-k="heat-measure-f"><span>Count</span><select class="field-select" data-k="heat-measure">
                <option value="detections">Detections</option><option value="species">Species (richness)</option></select></label>
              <div class="lib-map-heat-scale" data-k="heat-scale"></div>
            </div>
            <p class="lib-hint" data-k="det-summary"></p>
            <div data-k="species"></div>
            <h4>GPS tracks</h4>
            <p class="lib-hint">A track (GPX, e.g. from a phone app or a GPS logger) gives recordings in its time span the position
              where they were made. Positions from the recorder itself or set by hand are kept.</p>
            <label class="lib-field"><span>Recordings of</span><select class="field-select" data-k="device">
              <option value="">all recorders (filtered)</option>${o.devices.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label>
            <label class="lib-field"><span>Max. time to the nearest track point</span>
              <div class="lib-row"><input class="input lib-num" type="number" min="1" step="1" data-k="gap" value="120"><span>s</span></div></label>
            <button class="btn btn--sm" data-act="import-track">Import GPX track…</button>
            <p class="lib-hint" data-k="track-result"></p>
            <div data-k="tracks"></div>
          </aside>`;
        this.el.addEventListener('click', (e) => void this.#onClick(e));
        this.el.addEventListener('change', (e) => {
            const t = e.target as HTMLInputElement;
            if (t.dataset.k === 'show-dets') { this.#showDets = t.checked; this.#drawDets(); void this.#loadHeat(); }
            else if (t.dataset.k === 'det-mode') {
                this.#detMode = t.value as 'points' | 'heat';
                this.el.querySelector<HTMLElement>('[data-k="heat-opts"]')!.hidden = this.#detMode !== 'heat';
                this.#drawDets();
                void this.#loadHeat();
            } else if (t.dataset.k === 'heat-class') {
                this.#setHeatClass(t.value);
            } else if (t.dataset.k === 'heat-measure') { this.#heatMeasure = t.value as 'detections' | 'species'; void this.#loadHeat(); }
            else if (t.dataset.k === 'min-score') {
                this.#minScore = Math.min(1, Math.max(0, (Number(t.value) || 0) / 100));
                void this.#loadDets();
                void this.#loadHeat();
            }
        });
        void this.#init();
    }

    #disposed = false;
    #resize: ResizeObserver | null = null;
    #profileGen = 0;
    #trackGen = 0;
    #areaActive = false;

    async #init() {
        try { await loadLeaflet(); } catch (e) {
            if (!this.#disposed) this.el.querySelector('[data-k="summary"]')!.textContent = `Map could not be loaded: ${e}`;
            return;
        }
        if (this.#disposed) return;   // closed while Leaflet was loading
        const L = (window as any).L;
        const canvas = this.el.querySelector<HTMLElement>('.lib-map-canvas')!;
        this.#map = L.map(canvas, { zoomControl: true, preferCanvas: true }).setView([20, 0], 1);   // the world until there are positions to fit
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        }).addTo(this.#map);
        this.#layers = {
            tracks: L.layerGroup().addTo(this.#map), cells: L.layerGroup().addTo(this.#map), sites: L.layerGroup().addTo(this.#map),
            heat: L.layerGroup().addTo(this.#map), dets: L.layerGroup().addTo(this.#map), hover: L.layerGroup().addTo(this.#map),
        };
        this.#drawArea();
        this.#map.on('zoomend', () => { void this.#loadPoints(); void this.#loadHeat(); });
        // The dialog may get its size after the map was created.
        this.#resize = new ResizeObserver(() => {
            this.#map?.invalidateSize();
            if (this.#profile && Math.abs(this.el.clientWidth - 16 - this.#profileW) > 4) this.#drawProfile();
        });
        this.#resize.observe(canvas);
        this.#resize.observe(this.el);
        await Promise.all([this.#loadPoints(), this.#loadTracks(), this.#loadDets()]);
    }

    /** Follow a new library filter (panel): points again, area rectangle redrawn. */
    setFilter(filter: CatalogFilter, area: [number, number, number, number] | null, devices?: FacetValue[]) {
        this.#o = { ...this.#o, filter };
        this.#anyDets = false;
        this.#area = area;
        if (devices) this.#setDevices(devices);
        this.#drawArea();
        void this.#loadPoints();
        void this.#loadDets();
        void this.#loadHeat();
    }

    /** Recorder choices for track import from the current facets; the chosen one stays if still there. */
    #setDevices(devices: FacetValue[]) {
        this.#o = { ...this.#o, devices };
        const sel = this.el.querySelector<HTMLSelectElement>('[data-k="device"]');
        if (!sel) return;
        const keep = sel.value;
        sel.innerHTML = `<option value="">all recorders (filtered)</option>${devices.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}`;
        sel.value = devices.some((d) => String(d.id) === keep) ? keep : '';
    }

    #drawArea() {
        const L = (window as any).L;
        this.#areaLayer?.remove();
        this.#areaLayer = null;
        if (!L || !this.#map || !this.#area) return;
        const [s, w, n, e] = this.#area;
        this.#areaLayer = L.rectangle([[s, w], [n, e]], { color: '#e4572e', weight: 2, dashArray: '6 6', fill: false, interactive: false }).addTo(this.#map);
    }

    async #loadPoints() {
        const gen = ++this.#gen;
        const zoom = this.#map?.getZoom() ?? 5;
        let d: MapData;
        try { d = await catalogApi.map(this.#o.projectRoot, this.#o.filter, cellDegForZoom(zoom)); } catch (e) {
            if (gen === this.#gen) this.el.querySelector('[data-k="summary"]')!.textContent = `Error: ${e}`;
            return;
        }
        if (gen !== this.#gen) return;
        this.#data = d;
        this.#drawPoints();
    }

    /** Draw (and hit) order, birds on top. One canvas for all: a second one above it would take every click. */
    #stack() {
        const lay = this.#layers;
        if (!lay) return;
        for (const g of [lay.heat, lay.tracks, lay.cells, lay.sites, lay.dets, lay.hover]) g.eachLayer((x: any) => x.bringToFront());
    }

    #drawPoints() {
        const L = (window as any).L, d = this.#data, lay = this.#layers;
        if (!L || !d || !lay || !this.#map) return;
        lay.sites.clearLayers();
        lay.cells.clearLayers();
        const css = getComputedStyle(this.el);
        const accent = css.getPropertyValue('--color-accent').trim() || '#38bdf8';
        const atSites = d.sites.reduce((a, s) => a + s.recordings, 0);
        for (const s of d.sites) {
            const m = L.circleMarker([s.lat, s.lon], {
                radius: 6 + 3 * Math.log10(1 + s.recordings), color: '#fff', weight: 2, fillColor: accent, fillOpacity: 0.85,
            }).addTo(lay.sites);
            m.bindTooltip(`${esc(s.name)} · ${s.recordings.toLocaleString()}`);
            m.bindPopup(`<b>${esc(s.name)}</b><br>${s.recordings.toLocaleString()} recordings<br>
              <button class="btn btn--sm" data-act="site" data-site="${s.id}">Show in library</button>`);
        }
        const max = Math.max(1, ...d.cells.map((c) => c.recordings));
        for (const c of d.cells) {
            L.circleMarker([c.lat, c.lon], {
                radius: 3 + 5 * Math.sqrt(c.recordings / max), stroke: false, fillColor: '#e4572e', fillOpacity: 0.75,
            }).addTo(lay.cells).bindTooltip(`${c.recordings.toLocaleString()} recording${c.recordings === 1 ? '' : 's'}`
                + (c.firstMs != null ? ` · ${day(c.firstMs)}${c.lastMs !== c.firstMs ? ` – ${day(c.lastMs)}` : ''}` : ''));
        }
        this.#stack();
        this.el.querySelector('[data-k="summary"]')!.innerHTML =
            `<span class="lib-dot" style="background:${accent}"></span> ${atSites.toLocaleString()} at ${d.sites.length} site${d.sites.length === 1 ? '' : 's'} ·
             <span class="lib-dot" style="background:#e4572e"></span> ${d.withOwnPosition.toLocaleString()} with own position ·
             ${d.withoutPosition.toLocaleString()} without position`;
        this.el.querySelector<HTMLElement>('[data-act="no-pos"]')!.hidden = !d.withoutPosition;
        this.#syncHint();
        if (!this.#fitted) {
            const pts: [number, number][] = [...d.sites.map((s) => [s.lat, s.lon] as [number, number]), ...d.cells.map((c) => [c.lat, c.lon] as [number, number])];
            if (pts.length) {
                this.#fitted = true;
                this.#map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 15 });
            }
        }
    }

    /** Detections of this filter with a position, at any minimum score asked for so far. */
    #anyDets = false;

    /** "No positions yet": only when neither recordings nor detections nor a track have any. */
    #syncHint() {
        const d = this.#data;
        if (!d || !this.#map) return;
        const none = !d.sites.length && !d.withOwnPosition && !this.#anyDets && !this.#tracks.length;
        let hint = this.el.querySelector<HTMLElement>('.lib-map-empty');
        if (none && !hint) {
            hint = document.createElement('div');
            hint.className = 'lib-map-empty';
            hint.innerHTML = '<b>No positions yet</b><span>Give the sites coordinates, or add a GPS track under “Birds & tracks”.</span>';
            if (this.#o.onSites) {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'btn btn--sm';
                b.textContent = 'Sites & recorders…';
                b.addEventListener('click', () => this.#o.onSites!());
                hint.appendChild(b);
            }
            this.#map.getContainer().parentElement!.appendChild(hint);
        }
        if (hint) hint.hidden = !none;
    }

    async #loadTracks() {
        const L = (window as any).L;
        const gen = ++this.#trackGen;
        let tracks: TrackInfo[];
        try { tracks = await catalogApi.tracks(this.#o.projectRoot); } catch { tracks = []; }
        if (gen !== this.#trackGen) return;   // a newer refresh (e.g. after a delete) owns the list
        this.#tracks = tracks;
        this.#syncHint();
        this.#layers?.tracks.clearLayers();
        const host = this.el.querySelector<HTMLElement>('[data-k="tracks"]')!;
        host.innerHTML = this.#tracks.length ? `<table class="lib-table lib-table--compact"><tbody>${this.#tracks.map((t, i) => `
            <tr data-track="${t.id}"><td><span class="lib-dot" style="background:${TRACK_COLORS[i % TRACK_COLORS.length]}"></span></td>
              <td><b>${esc(t.name)}</b><div class="lib-hint">${day(t.startMs)} · ${t.nPoints.toLocaleString()} points · ${t.recordings.toLocaleString()} recordings${t.device ? ` · ${esc(t.device)}` : ''}</div></td>
              <td><button class="btn btn--sm btn--ghost" data-act="track-profile" title="Elevation profile and birds along the track">⛰</button>
                <button class="btn btn--sm btn--ghost" data-act="track-zoom" title="Show on the map">⌖</button>
                <button class="btn btn--sm btn--ghost" data-act="track-delete" title="Delete the track and the positions it gave">✕</button></td></tr>`).join('')}
          </tbody></table>` : '';
        if (!L || !this.#layers) return;
        await Promise.all(this.#tracks.map(async (t, i) => {
            const line = await catalogApi.trackLine(this.#o.projectRoot, t.id).catch(() => []);
            if (gen !== this.#trackGen || !this.#layers) return;
            if (!line.length) return;
            const pl = L.polyline(line, { color: TRACK_COLORS[i % TRACK_COLORS.length], weight: 3, opacity: 0.8 }).addTo(this.#layers!.tracks)
                .bindTooltip(`${esc(t.name)} · click for the elevation profile`);
            pl.on('click', () => void this.#showProfile(t.id));
            pl.on('mousemove', (e: any) => { if (this.#profile?.track.id === t.id) this.#hoverAt(this.#nearestLatLng(e.latlng)); });
        }));
        this.#stack();
        // The profile follows a refreshed list (gone after a delete).
        if (this.#profile && !this.#tracks.some((t) => t.id === this.#profile!.track.id)) this.#closeProfile();
    }

    #startArea() {
        const L = (window as any).L, map = this.#map;
        if (!map || this.#areaActive) return;   // one rectangle gesture at a time
        this.#areaActive = true;
        const btn = this.el.querySelector<HTMLElement>('[data-act="area"]')!;
        btn.textContent = 'Drag a rectangle…';
        map.dragging.disable();
        map.getContainer().style.cursor = 'crosshair';
        let start: any = null, rect: any = null;
        const down = (e: any) => { start = e.latlng; rect = L.rectangle([start, start], { color: '#e4572e', weight: 2 }).addTo(map); };
        const move = (e: any) => { if (start && rect) rect.setBounds([start, e.latlng]); };
        const up = (e: any) => {
            map.off('mousedown', down).off('mousemove', move).off('mouseup', up);
            this.#areaActive = false;
            map.dragging.enable();
            map.getContainer().style.cursor = '';
            btn.textContent = 'Filter by area';
            if (!start) return;
            const b = L.latLngBounds(start, e.latlng);
            rect?.remove();
            if (b.getNorth() - b.getSouth() < 1e-6 || b.getEast() - b.getWest() < 1e-6) return;
            this.#o.onArea([b.getSouth(), b.getWest(), b.getNorth(), b.getEast()]);
        };
        map.on('mousedown', down).on('mousemove', move).on('mouseup', up);
    }

    async #onClick(e: Event) {
        const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
        if (!b) return;
        const out = this.el.querySelector<HTMLElement>('[data-k="track-result"]')!;
        try {
            switch (b.dataset.act) {
                case 'area': this.#startArea(); return;
                case 'side': {
                    const side = this.el.querySelector<HTMLElement>('.lib-map-side')!;
                    side.hidden = !side.hidden;
                    b.setAttribute('aria-expanded', String(!side.hidden));
                    if (!side.hidden) this.#drawSpecies();   // names: the taxonomy may have loaded since
                    return;
                }
                case 'site': this.#o.onSite(Number(b.dataset.site)); return;
                case 'no-pos': this.#o.onWithoutPosition(); return;
                case 'import-track': {
                    const path = await pickFile('GPS track', ['gpx']);
                    if (!path) return;
                    const dev = this.el.querySelector<HTMLSelectElement>('[data-k="device"]')!.value;
                    const gap = Number(this.el.querySelector<HTMLInputElement>('[data-k="gap"]')!.value) || 120;
                    // Points are drawn without the area (to show what lies outside); positions are only written inside it.
                    const inArea = { ...this.#o.filter, bbox: this.#area ?? this.#o.filter.bbox ?? null };
                    const filter = dev ? { ...inArea, deviceIds: [Number(dev)] } : inArea;
                    out.classList.remove('lib-warn');
                    out.textContent = 'Reading track…';
                    const r = await catalogApi.importTrack(this.#o.projectRoot, path, dev ? Number(dev) : null, { filter }, gap);
                    const dropped = [r.untimed ? `${r.untimed} without time` : '', r.invalid ? `${r.invalid} with invalid coordinates` : ''].filter(Boolean).join(', ');
                    out.textContent = `${r.points.toLocaleString()} points${dropped ? ` (${dropped} ignored)` : ''}. ${matchReportText(r.match)}`;
                    this.#fitted = false;
                    await this.#reloadPositions();
                    const last = this.#tracks.find((t) => t.id === r.trackId);
                    if (last) this.#zoomTrack(last.id);
                    this.#o.onChanged();
                    return;
                }
                case 'track-profile': await this.#showProfile(Number(b.closest<HTMLElement>('[data-track]')!.dataset.track)); return;
                case 'profile-close': this.#closeProfile(); return;
                case 'species': {
                    this.#o.onSpecies?.(b.dataset.cls!, b.dataset.run ? Number(b.dataset.run) : null, this.#minScore);
                    return;
                }
                case 'track-zoom': this.#zoomTrack(Number(b.closest<HTMLElement>('[data-track]')!.dataset.track)); return;
                case 'track-delete': {
                    const id = Number(b.closest<HTMLElement>('[data-track]')!.dataset.track);
                    const t = this.#tracks.find((x) => x.id === id);
                    if (!confirm(`Delete track "${t?.name}"? ${t?.recordings ? `${t.recordings} recordings lose the position it gave them.` : ''}`)) return;
                    await catalogApi.deleteTrack(this.#o.projectRoot, id);
                    await this.#reloadPositions();
                    this.#o.onChanged();
                    return;
                }
            }
        } catch (err) {
            out.textContent = `Error: ${err instanceof Error ? err.message : err}`;
            out.classList.add('lib-warn');
        }
    }

    /** A track came or went: recordings moved, and with them their detections. */
    async #reloadPositions() {
        await Promise.all([this.#loadTracks(), this.#loadPoints(), this.#loadDets(), this.#loadHeat()]);
    }

    /** `profile`: only while that profile is open (the view may have been moved since it was closed). */
    async #zoomTrack(id: number, profile?: number) {
        const L = (window as any).L, map = this.#map;
        const line = await catalogApi.trackLine(this.#o.projectRoot, id).catch(() => []);
        if (profile != null && profile !== this.#profileGen) return;
        if (L && line.length && map && map === this.#map) map.fitBounds(L.latLngBounds(line).pad(0.1));   // not after close
    }

    // ── Detections ─────────────────────────────────────────────────

    async #loadDets() {
        const gen = ++this.#detGen;
        let d: MapDetections;
        try { d = await catalogApi.mapDetections(this.#o.projectRoot, this.#o.filter, this.#minScore); } catch { d = { detections: [], total: 0, classes: [] }; }
        if (gen !== this.#detGen || this.#disposed) return;
        const first = !this.#dets;
        this.#dets = d;
        this.#anyDets ||= d.detections.length > 0;
        this.#syncHint();
        this.#colors = speciesColors(d.classes);
        // First load: the view also takes in where birds were heard (a walk is wider than its recordings' positions).
        const L = (window as any).L;
        if (first && L && this.#map && d.detections.length) {
            const b = L.latLngBounds(d.detections.map((x) => [x.lat, x.lon]));
            if (this.#fitted) b.extend(this.#map.getBounds());
            this.#fitted = true;
            this.#map.fitBounds(b.pad(0.1), { maxZoom: 16 });
        }
        this.#drawDets();
        this.#drawSpecies();
        void this.#loadProfileDets();
    }

    #color(cls: string) { return this.#colors.get(cls) ?? OTHER_SPECIES_COLOR; }

    /** Common name if known, else the class as stored. */
    #name(cls: string) { return this.#o.className?.(cls) || cls; }

    /** Species photo (BirdNET taxonomy; Lite caches it for offline use); hidden when there is none. */
    #img(cls: string, cssClass: string) {
        const sci = cls.split('_')[0];
        return `<img class="${cssClass}" src="${esc(speciesImageUrl(sci))}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`;
    }

    #drawDets() {
        const L = (window as any).L, lay = this.#layers, d = this.#dets;
        if (!L || !lay) return;
        lay.dets.clearLayers();
        if (!d || !this.#showDets || this.#detMode !== 'points') return;
        // Weakest first, so the best detections lie on top.
        for (const x of [...d.detections].reverse()) {
            const accepted = x.review === 'accepted';
            L.circleMarker([x.lat, x.lon], {
                radius: 4 + 4 * x.score, color: accepted ? '#111' : '#fff', weight: accepted ? 2 : 1,
                fillColor: this.#color(x.class), fillOpacity: 0.45 + 0.5 * x.score, dashArray: x.ownPosition ? undefined : '2 2',
            }).addTo(lay.dets).bindTooltip(`${esc(this.#name(x.class))} · ${Math.round(x.score * 100)} %`).bindPopup(() => this.#detPopup(x));
        }
    }

    /** Heatmap of one species, or all ('': then what to count can be chosen). */
    #setHeatClass(cls: string) {
        this.#heatClass = cls;
        this.el.querySelector<HTMLElement>('[data-k="heat-measure-f"]')!.hidden = !!cls;
        void this.#loadHeat();
    }

    /** Heatmap cells (all matching detections, binned on the server); cell size follows the zoom. */
    async #loadHeat() {
        const gen = ++this.#heatGen;
        const L = (window as any).L, lay = this.#layers;
        if (!L || !lay) return;
        if (this.#detMode !== 'heat' || !this.#showDets) { lay.heat.clearLayers(); this.#heatScale(null); return; }
        let g: DetectionGrid;
        try {
            g = await catalogApi.detectionGrid(this.#o.projectRoot, this.#o.filter, this.#minScore, this.#heatClass || null, cellDegForZoom(this.#map?.getZoom() ?? 5, 24));
        } catch { return; }
        if (gen !== this.#heatGen || !this.#layers) return;
        lay.heat.clearLayers();
        const species = !this.#heatClass && this.#heatMeasure === 'species';
        const val = (c: DetectionGrid['cells'][number]) => (species ? c.species : c.detections);
        const max = Math.max(1, ...g.cells.map(val));
        const what = this.#heatClass ? this.#name(this.#heatClass) : '';
        for (const c of g.cells) {
            const v = val(c);
            L.rectangle([[c.lat, c.lon], [c.lat + g.cellDeg, c.lon + g.cellDeg]], {
                stroke: false, fillColor: heatColor(v, max), fillOpacity: 0.65,
            }).addTo(lay.heat).bindTooltip(`${c.detections.toLocaleString()} detection${c.detections === 1 ? '' : 's'}${what ? ` of ${esc(what)}` : ` · ${c.species} species`}`);
        }
        this.#stack();
        this.#heatScale(max, species ? 'species' : 'detections');
    }

    /** Colour scale under the heatmap options (null clears it). */
    #heatScale(max: number | null, unit = '') {
        const host = this.el.querySelector<HTMLElement>('[data-k="heat-scale"]');
        if (!host) return;
        host.innerHTML = max == null ? '' : `<span>1</span><span class="lib-map-heat-bar" style="background:linear-gradient(90deg,${HEAT_COLORS.join(',')})"></span>
            <span>${max.toLocaleString()} ${esc(unit)} per cell</span>`;
    }

    #detPopup(x: MapDetection) {
        const when = x.tMs != null ? new Date(x.tMs).toLocaleString() : `${x.t0.toFixed(1)} s into the recording`;
        const review = { accepted: 'confirmed', rejected: 'rejected', unsure: 'unsure' }[x.review] ?? 'not reviewed';
        const common = this.#name(x.class);
        return `<div class="lib-map-pop">${this.#img(x.class, 'lib-map-pop-img')}
            <b>${esc(common)}</b>${common !== x.class ? `<br><i>${esc(x.class.split('_')[0])}</i>` : ''}
            <br>${Math.round(x.score * 100)} % · ${esc(review)}<br>${esc(when)}
            ${x.alt != null ? `<br>${Math.round(x.alt)} m above sea level` : ''}
            ${x.ownPosition ? '' : '<br><i>Position of the recording (the detection has none of its own)</i>'}
            ${this.#o.onSpecies ? `<br><button class="btn btn--sm" data-act="species" data-cls="${esc(x.class)}" data-run="${x.runId}">Recordings with this species</button>` : ''}</div>`;
    }

    #drawSpecies() {
        const d = this.#dets;
        const sum = this.el.querySelector<HTMLElement>('[data-k="det-summary"]');
        const host = this.el.querySelector<HTMLElement>('[data-k="species"]');
        if (!sum || !host || !d) return;
        const sel = this.el.querySelector<HTMLSelectElement>('[data-k="heat-class"]');
        if (sel) {
            sel.innerHTML = `<option value="">All species</option>${d.classes.map(([c, n]) => `<option value="${esc(c)}">${esc(this.#name(c))} (${n})</option>`).join('')}`;
            if (d.classes.some(([c]) => c === this.#heatClass)) sel.value = this.#heatClass;
            else if (this.#heatClass) this.#setHeatClass('');
        }
        sum.textContent = !d.total ? 'No detections with a position for this filter.'
            : `${d.total.toLocaleString()} detection${d.total === 1 ? '' : 's'} of ${d.classes.length} species`
              + (d.total > d.detections.length ? ` — the best ${d.detections.length.toLocaleString()} are shown` : '')
              + '. Dashed: position of the recording.';
        host.innerHTML = d.classes.length ? `<ul class="lib-map-species">${d.classes.slice(0, 30).map(([c, n]) => {
            const label = esc(this.#name(c));
            return `<li><span class="lib-map-sp-img" style="border-color:${this.#color(c)}">${this.#img(c, '')}</span>
              ${this.#o.onSpecies ? `<button class="lib-link" data-act="species" data-cls="${esc(c)}" title="${esc(c)} — show recordings with this species">${label}</button>` : label}
              <span class="lib-hint">${n.toLocaleString()}</span></li>`;
        }).join('')}</ul>${d.classes.length > 30 ? `<p class="lib-hint">… and ${d.classes.length - 30} more (grey)</p>` : ''}` : '';
    }

    // ── Elevation profile ──────────────────────────────────────────

    async #showProfile(id: number) {
        const gen = ++this.#profileGen;
        const data = await catalogApi.trackProfile(this.#o.projectRoot, id);
        if (this.#disposed || gen !== this.#profileGen) return;   // closed or another track meanwhile
        const i = this.#tracks.findIndex((t) => t.id === id);
        if (i < 0) return;
        this.#profile = { track: this.#tracks[i], color: TRACK_COLORS[i % TRACK_COLORS.length], data, dets: null };
        this.el.classList.add('has-profile');
        this.#drawProfile();
        this.#map?.invalidateSize();
        void this.#loadProfileDets();
        void this.#zoomTrack(id, gen);
    }

    /** Birds along the open profile, as filtered now. */
    async #loadProfileDets() {
        const pr = this.#profile;
        if (!pr) return;
        const gen = ++this.#profileDetGen;
        const dets = await catalogApi.trackDetections(this.#o.projectRoot, pr.track.id, this.#o.filter, this.#minScore)
            .catch(() => ({ detections: [], total: 0, species: 0 }));
        if (this.#disposed || gen !== this.#profileDetGen || this.#profile !== pr) return;
        pr.dets = dets;
        this.#drawProfile();
    }

    #closeProfile() {
        this.#profileGen++;
        this.#profile = null;
        this.el.classList.remove('has-profile');
        const sec = this.el.querySelector<HTMLElement>('.lib-map-profile')!;
        sec.hidden = true;
        sec.innerHTML = '';
        this.#layers?.hover.clearLayers();
        this.#map?.invalidateSize();
    }

    #drawProfile() {
        const pr = this.#profile, sec = this.el.querySelector<HTMLElement>('.lib-map-profile')!;
        if (!pr) return;
        const p = pr.data;
        // Drawn at the real pixel size, so text is not stretched; redrawn when the panel resizes.
        const W = Math.max(240, Math.round(sec.clientWidth || this.el.clientWidth) - 16), H = 104;
        const ml = 44, mr = 10, mt = 14, mb = 18, w = W - ml - mr, h = H - mt - mb;
        this.#profileW = W;
        const s = profileScale(p, w, h);
        const hasAlt = p.minAlt != null;
        const on = detectionsOnTrack(p, pr.dets?.detections ?? []);
        const stats = [fmtDist(p.lengthM), fmtDuration(p.durationMs),
            ...(hasAlt ? [`↑ ${Math.round(p.ascentM ?? 0)} m`, `↓ ${Math.round(p.descentM ?? 0)} m`, `${Math.round(p.minAlt!)}–${Math.round(p.maxAlt!)} m`] : ['no heights in the track']),
            ...(pr.dets ? [`${pr.dets.total.toLocaleString()} detection${pr.dets.total === 1 ? '' : 's'}${pr.dets.species ? ` of ${pr.dets.species} species` : ''}`
                + (pr.dets.total > on.length ? ` (the best ${on.length.toLocaleString()} are marked)` : '')] : [])];
        const yTicks = hasAlt ? ticks(s.lo, s.hi, 3) : [];
        const xTicks = ticks(0, p.lengthM, Math.max(2, Math.floor(w / 90)));
        sec.hidden = false;
        sec.innerHTML = `
          <div class="lib-map-profile-head"><span class="lib-dot" style="background:${pr.color}"></span><b class="lib-map-profile-name">${esc(pr.track.name)}</b>
            <span class="lib-spacer"></span><span class="lib-hint" data-k="pf-cursor"></span>
            <button class="btn btn--sm btn--ghost" data-act="profile-close" title="Close the profile">✕</button></div>
          <div class="lib-hint">${stats.map(esc).join(' · ')}</div>
          <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Elevation profile">
            <g transform="translate(${ml},${mt})">
              ${yTicks.map((v) => `<line class="pf-grid" x1="0" x2="${w}" y1="${s.y(v)}" y2="${s.y(v)}"/><text class="pf-ax" x="-4" y="${s.y(v) + 3}" text-anchor="end">${v} m</text>`).join('')}
              ${xTicks.map((v) => `<text class="pf-ax" x="${s.x(v)}" y="${h + 13}" text-anchor="middle">${fmtDist(v)}</text>`).join('')}
              ${hasAlt ? `<path d="${profilePath(p, s, h)}" fill="${pr.color}" fill-opacity="0.25" stroke="${pr.color}" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`
                       : `<line x1="0" x2="${w}" y1="${h / 2}" y2="${h / 2}" stroke="${pr.color}" stroke-width="2" vector-effect="non-scaling-stroke"/>`}
              ${on.map(({ det, distM }) => `<line class="pf-det" x1="${s.x(distM)}" x2="${s.x(distM)}" y1="-10" y2="-2" stroke="${this.#color(det.class)}"><title>${esc(this.#name(det.class))} · ${Math.round(det.score * 100)} %</title></line>`).join('')}
              <line class="pf-cursor" data-k="pf-line" x1="0" x2="0" y1="0" y2="${h}" hidden/>
              <rect data-k="pf-hit" x="0" y="-12" width="${w}" height="${h + 12}" fill="transparent"/>
            </g>
          </svg>`;
        const svg = sec.querySelector('svg')!, hit = sec.querySelector<SVGRectElement>('[data-k="pf-hit"]')!;
        const toIdx = (ev: MouseEvent) => {
            const r = svg.getBoundingClientRect();
            const xIn = ((ev.clientX - r.left) / r.width) * W - ml;
            return nearestByDist(p.points, (Math.min(w, Math.max(0, xIn)) / w) * Math.max(1, p.lengthM));
        };
        hit.addEventListener('mousemove', (ev) => this.#hoverAt(toIdx(ev)));
        hit.addEventListener('mouseleave', () => this.#hoverAt(-1));
        hit.addEventListener('click', (ev) => {
            const q = p.points[toIdx(ev)];
            if (q) this.#map?.panTo([q.lat, q.lon]);
        });
    }

    /** Index of the profile point nearest to a map position. */
    #nearestLatLng(ll: { lat: number; lng: number }): number {
        const pts = this.#profile?.data.points ?? [];
        let best = -1, bd = Infinity;
        pts.forEach((q, i) => {
            const d = (q.lat - ll.lat) ** 2 + ((q.lon - ll.lng) * Math.cos((q.lat * Math.PI) / 180)) ** 2;
            if (d < bd) { bd = d; best = i; }
        });
        return best;
    }

    /** Hover on the profile or the track: a dot on the map, a line in the profile and the values (-1 clears). */
    #hoverAt(i: number) {
        const L = (window as any).L, pr = this.#profile, lay = this.#layers;
        if (!L || !pr || !lay) return;
        lay.hover.clearLayers();
        const line = this.el.querySelector<SVGLineElement>('[data-k="pf-line"]');
        const label = this.el.querySelector<HTMLElement>('[data-k="pf-cursor"]');
        const q = pr.data.points[i];
        if (!q) { line?.setAttribute('hidden', ''); if (label) label.textContent = ''; return; }
        L.circleMarker([q.lat, q.lon], { radius: 7, color: '#111', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(lay.hover);
        const w = this.#profileW - 44 - 10, x = (q.distM / Math.max(1, pr.data.lengthM)) * w;
        if (line) { line.removeAttribute('hidden'); line.setAttribute('x1', String(x)); line.setAttribute('x2', String(x)); }
        if (label) label.textContent = `${fmtDist(q.distM)} · ${new Date(q.tMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${q.alt != null ? ` · ${Math.round(q.alt)} m` : ''}`;
    }

    dispose() {
        this.#disposed = true;
        this.#gen++;   // a point request still running must not draw on the removed map
        this.#resize?.disconnect();
        this.#resize = null;
        this.#map?.remove();
        this.#map = null;
    }
}
