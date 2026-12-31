/**
 * ExplorePanel — two-tab panel for species discovery and detection statistics.
 *
 * Tab 1 — Statistics (default):
 *   Per-species detection count, average confidence and total duration,
 *   grouped by annotation origin (BirdNET / Xeno-canto / Manual).
 *   Updates live whenever labels change.
 *
 * Tab 2 — Explore:
 *   Species from the BirdNET area model sorted by local occurrence probability.
 *   Cards for already-labeled species show a green checkmark.
 *
 * Clicking any card pre-fills the topbar species selector for drawing new labels.
 */

import { showContextMenu } from '../components/context-menu/context-menu.ts';
import { speciesImageUrl } from '../../infrastructure/tauri/runtime.ts';

// Species thumbnails: from the BirdNET taxonomy, cached for offline use in Lite (speciesImageUrl).

const FALLBACK_SVG = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 72 72'%3E%3Crect width='72' height='72' fill='%23303030'/%3E%3Cpath d='M36 18c-6 0-11 4-13 9l-5-3c-1-1-3 0-2 2l4 7c-1 2-2 4-2 7 0 8 8 14 18 14s18-6 18-14c0-2-1-4-2-6l5-8c1-2-1-3-2-2l-6 4c-2-6-7-10-13-10z' fill='%23555'/%3E%3C/svg%3E`;

// ── Origin display ────────────────────────────────────────────────────────────
const ORIGIN_DISPLAY = { 'BirdNET': 'BirdNET', 'BirdBox': 'BirdBox', 'Call detector': 'Call detector', 'xeno-canto': 'Xeno-canto' };
const ORIGIN_ORDER   = { 'BirdNET': 0, 'BirdBox': 1, 'Call detector': 2, 'xeno-canto': 3 };
function originDisplay(o: any) { return (ORIGIN_DISPLAY as any)[o] || 'Manual'; }
function originOrder(o: any)   { return (ORIGIN_ORDER as any)[o] ?? 99; }

function esc(s: any) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─────────────────────────────────────────────────────────────────────────────

export class ExplorePanel {
    // TypeScript property declarations (migrated from JS)
    _activeTab: any;
    _birdnet: any;
    _exploreReady: any;
    _getCoords: any;
    _getLabels: any;
    _getLang: any;
    _getRecordingDate: any;
    _loadModel: any;
    _loading: any;
    _onOpenRefCalls: any;
    _onOpenRangeMap: any;
    _onSpeciesSelect: any;
    _getSpeciesLists: any;
    _onAddToSpeciesList: any;
    _taxonomy: any;
    dataset: any;
    el: any;
    src: any;
  /**
   * @param {object} opts
  * @param {import('../../src/domain/analysis/types.ts').AnalysisBackend} opts.birdnet
   * @param {() => any[]}    opts.getLabels
   * @param {() => string}   opts.getLang
   * @param {import('../../src/infrastructure/taxonomyResolver.ts').TaxonomyResolver} opts.taxonomy
   * @param {() => {lat:number,lon:number}|null}  opts.getCoords
   * @param {() => string|null}                   opts.getRecordingDate
   * @param {(onProgress?: (msg:string,pct:number)=>void) => Promise<any>} [opts.loadModel]
   * @param {(item: {name:string, scientificName:string}) => void} [opts.onSpeciesSelect]
   *   Called when the user clicks a species card — use to pre-fill the label species bar.
   */
  constructor({ birdnet, getLabels, getLang, taxonomy, getCoords, getRecordingDate, loadModel, onSpeciesSelect, onOpenRefCalls, getSpeciesLists, onAddToSpeciesList, onOpenRangeMap }: any) {
    this._onOpenRangeMap = onOpenRangeMap ?? null;
    this._getSpeciesLists = getSpeciesLists ?? null;
    this._onAddToSpeciesList = onAddToSpeciesList ?? null;
    this._birdnet          = birdnet;
    this._getLabels        = getLabels;
    this._getLang          = getLang;
    this._taxonomy         = taxonomy;
    this._getCoords        = getCoords;
    this._getRecordingDate = getRecordingDate;
    this._loadModel        = loadModel ?? null;
    this._onSpeciesSelect  = onSpeciesSelect ?? null;
    this._onOpenRefCalls   = onOpenRefCalls ?? null;

    this._activeTab    = 'stats';
    this._loading      = false;
    this._exploreReady = false;

    this.el = this._build();
  }

  // ── Public API ───────────────────────────────────────────────────────────

  activate() {
    if (this._activeTab === 'stats') {
      this.refreshStats();
    } else if (!this._exploreReady) {
      this._renderExploreState();
    }
  }

  /** Always refresh stats — called on every label change. */
  notifyLabelsChanged() {
    this.refreshStats();
    // If Explore is showing cards, update checkmarks without a full reload
    if (this._activeTab === 'explore' && this._exploreReady) {
      this._syncExploreCheckmarks();
    }
  }

  // ── Statistics tab ───────────────────────────────────────────────────────

  refreshStats() {
    const cardsEl = this._q('#epStatsCards');
    if (!cardsEl) return;
    const labels = this._getLabels();
    const lang   = this._getLang();

    /** @type {Map<string, Map<string, {sci,common,count,confSum,confCount,dur}>>} */
    const byOrigin = new Map();

    for (const lbl of labels) {
      const origin = lbl.origin || 'manual';
      if (!byOrigin.has(origin)) byOrigin.set(origin, new Map());
      const originMap = byOrigin.get(origin);

      const sci = lbl.scientificName || '';
      const key = sci || lbl.label || '(unknown)';
      if (!originMap.has(key)) {
        originMap.set(key, { sci, common: lbl.commonName || lbl.label || key,
          count: 0, confSum: 0, confCount: 0, dur: 0 });
      }
      const s = originMap.get(key);
      s.count++;
      if (typeof lbl.confidence === 'number' && isFinite(lbl.confidence)) {
        s.confSum += lbl.confidence; s.confCount += 1;
      }
      if (typeof lbl.start === 'number' && typeof lbl.end === 'number') {
        s.dur += Math.max(0, lbl.end - lbl.start);
      }
    }

    if (!byOrigin.size) {
      cardsEl.innerHTML = `<div class="sp-cards-empty">No labels yet — annotate the spectrogram or run a BirdNET analysis.</div>`;
      return;
    }

    cardsEl.innerHTML = '';

    const sortedOrigins = [...byOrigin.keys()].sort((a, b) => originOrder(a) - originOrder(b));
    for (const origin of sortedOrigins) {
      const originMap = byOrigin.get(origin);
      const totalCount = [...originMap.values()].reduce((n, s) => n + s.count, 0);

      const header = document.createElement('div');
      header.className = 'sp-section-header';
      header.innerHTML = `
        <span class="sp-section-title">${esc(originDisplay(origin))}</span>
        <span class="sp-section-count">${totalCount} label${totalCount !== 1 ? 's' : ''}</span>`;
      cardsEl.appendChild(header);

      const sorted = [...originMap.values()].sort((a, b) => b.count - a.count);
      for (const s of sorted) {
        const record     = s.sci ? this._taxonomy?.resolve(s.sci) : null;
        const commonName = record
          ? (this._taxonomy.resolveCommonName(record, lang) || s.common)
          : s.common;
        const avgConf  = s.confCount > 0 ? s.confSum / s.confCount : null;
        const confText = avgConf != null ? `avg ${(avgConf * 100).toFixed(0)}% confidence` : '';
        const durText  = s.dur > 0 ? _fmtDur(s.dur) : '';

        cardsEl.appendChild(this._makeCard({
          scientificName: s.sci,
          commonName,
          badgeText:  String(s.count),
          badgeTitle: `${s.count} detection${s.count !== 1 ? 's' : ''}`,
          barValue:   avgConf,
          metaLeft:   `${s.count} detection${s.count !== 1 ? 's' : ''}`,
          metaRight:  [confText, durText].filter(Boolean).join(' · '),
          labeled:    false,   // all stats cards are labeled by definition — no extra badge needed
        }));
      }
    }
  }

  // ── Explore tab ──────────────────────────────────────────────────────────

  _renderExploreState() {
    const cardsEl    = this._q('#epExploreCards');
    const controlsEl = this._q('#epControls');

    if (!this._birdnet.loaded) {
      controlsEl.hidden = true;
      if (this._loadModel) {
        this._actionCard(cardsEl, 'BirdNET model not loaded.', 'Load Model',
          () => this._loadModelThenRefresh());
      } else {
        cardsEl.innerHTML = `<div class="sp-cards-empty">Open the BirdNET panel and run an analysis first to load the model.</div>`;
      }
      return;
    }
    if (!this._birdnet.hasAreaModel) {
      controlsEl.hidden = true;
      cardsEl.innerHTML = `<div class="sp-cards-empty">No area model found. Use the bundled BirdNET v2.4 model — it includes a <code>mdata/</code> folder alongside <code>model.json</code>.</div>`;
      return;
    }
    const coords = this._getCoords?.();
    if (!coords) {
      controlsEl.hidden = true;
      cardsEl.innerHTML = `<div class="sp-cards-empty">Set the recording's location (Project tab) to see species ranked by occurrence probability for your region.</div>`;
      return;
    }
    this.refreshExplore();
  }

  async _loadModelThenRefresh() {
    const cardsEl = this._q('#epExploreCards');
    cardsEl.innerHTML = `
      <div class="sp-cards-empty">
        <div class="ep-progress-wrap"><div class="ep-progress-bar" id="epLoadBar"></div></div>
        <span class="ep-load-status" id="epLoadStatus">Loading model…</span>
      </div>`;
    try {
      await this._loadModel((msg: any, pct: any) => {
        const bar = this.el.querySelector('#epLoadBar');
        const lbl = this.el.querySelector('#epLoadStatus');
        if (bar) bar.style.width = `${pct}%`;
        if (lbl) lbl.textContent = msg;
      });
      await this.refreshExplore();
    } catch (err) {
      cardsEl.innerHTML = `<div class="sp-cards-empty">Failed to load model: ${esc((err as any)?.message || String(err))}</div>`;
    }
  }

  async refreshExplore() {
    if (this._loading) return;
    this._loading = true;

    const cardsEl    = this._q('#epExploreCards');
    const statusEl   = this._q('#epStatus');
    const controlsEl = this._q('#epControls');
    const refreshBtn = this._q('#epRefreshBtn');
    if (refreshBtn) refreshBtn.disabled = true;

    try {
      if (!this._birdnet.loaded || !this._birdnet.hasAreaModel) {
        this._renderExploreState(); return;
      }
      const coords = this._getCoords?.();
      if (!coords) { this._renderExploreState(); return; }

      controlsEl.hidden = false;
      statusEl.textContent = 'Applying location…';
      cardsEl.innerHTML = '';

      const date      = this._getRecordingDate?.();
      const geoResult = await this._birdnet.setLocation(coords.lat, coords.lon,
        { date: date || undefined });

      statusEl.textContent = 'Loading species list…';
      const all = await this._birdnet.getAllSpecies();

      const filtered = all
        .filter((s: any) => s.geoscore != null && s.geoscore > 0.001)
        .sort((a: any, b: any) => b.geoscore - a.geoscore);

      const weekPart  = (geoResult.ok && geoResult.week) ? ` · week ${geoResult.week}` : '';
      const coordPart = `${coords.lat.toFixed(2)}, ${coords.lon.toFixed(2)}`;
      statusEl.textContent = `${filtered.length} species · ${coordPart}${weekPart}`;

      this._renderExploreCards(cardsEl, filtered);
      this._exploreReady = true;
    } catch (err) {
      if (statusEl) statusEl.textContent = `Error: ${(err as any)?.message || String(err)}`;
    } finally {
      this._loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  /** Lightweight update: just toggle `.sp-card--labeled` without re-rendering all cards. */
  _syncExploreCheckmarks() {
    const labeled = this._labeledSciNames();
    this._q('#epExploreCards')?.querySelectorAll('.sp-card[data-sci]').forEach((card: any) => {
      const sci = card.dataset.sci;
      card.classList.toggle('sp-card--labeled', labeled.has(sci));
    });
  }

  // ── Rendering helpers ────────────────────────────────────────────────────

  _build() {
    const el = document.createElement('div');
    el.className = 'explore-panel';
    el.innerHTML = `
      <div class="ep-tab-bar">
        <button class="ep-tab active" data-tab="stats">Statistics</button>
        <button class="ep-tab" data-tab="explore">Explore</button>
      </div>

      <!-- Statistics pane (default — visible) -->
      <div class="ep-pane" id="epPaneStats">
        <div class="sp-cards" id="epStatsCards">
          <div class="sp-cards-empty">No labels yet.</div>
        </div>
      </div>

      <!-- Explore pane (hidden until selected) -->
      <div class="ep-pane ep-pane--hidden" id="epPaneExplore">
        <div class="ep-controls" id="epControls" hidden>
          <button class="tb-btn" id="epRefreshBtn" type="button">↻ Refresh</button>
          <span class="ep-status" id="epStatus"></span>
        </div>

        <!-- Informational infobox: explains the Explore list purpose -->
        <div class="ep-infobox" id="epInfobox">
          <strong>Likely species for the selected location and date</strong>
          <div class="ep-infobox-text">This list ranks species by estimated local occurrence probability for the selected coordinates and recording date, computed by BirdNET's geographic (area) model. Use these suggestions to help prioritise annotation and validation; probabilities indicate relative likelihood and are not confirmed detections.</div>
        </div>

        <div class="sp-cards" id="epExploreCards">
          <div class="sp-cards-empty">Switch to the Explore tab to load species.</div>
        </div>
      </div>
    `;

    el.querySelectorAll('.ep-tab').forEach(btn =>
      btn.addEventListener('click', () => this._switchTab((btn as any).dataset.tab)));
    el.querySelector('#epRefreshBtn')?.addEventListener('click', () => this.refreshExplore());

    return el;
  }

  _switchTab(tab: any) {
    this._activeTab = tab;
    this.el.querySelectorAll('.ep-tab').forEach((b: any) =>
      b.classList.toggle('active', b.dataset.tab === tab));
    this._q('#epPaneStats').classList.toggle('ep-pane--hidden',   tab !== 'stats');
    this._q('#epPaneExplore').classList.toggle('ep-pane--hidden', tab !== 'explore');

    if (tab === 'stats')                          this.refreshStats();
    else if (!this._exploreReady)                 this._renderExploreState();
    else                                          this._syncExploreCheckmarks();
  }

  _renderExploreCards(container: any, species: any) {
    const lang    = this._getLang();
    const labeled = this._labeledSciNames();
    container.innerHTML = '';
    for (const s of species) {
      const record     = s.scientific ? this._taxonomy?.resolve(s.scientific) : null;
      const commonName = record
        ? (this._taxonomy.resolveCommonName(record, lang) || s.common || s.scientific)
        : (s.common || s.scientific);
      const pct = (s.geoscore * 100).toFixed(1);

      const imgAttribution = record?.img_author ? `Image © ${record.img_author}${record.img_license ? ` (${record.img_license})` : ''}` : '';

      container.appendChild(this._makeCard({
        scientificName: s.scientific,
        commonName,
        badgeText:  `${pct}%`,
        badgeTitle: `Area occurrence: ${pct}%`,
        barValue:   s.geoscore,
        metaLeft:   'occurrence probability',
        metaRight:  `${pct}%`,
        labeled:    labeled.has(s.scientific),
        imgTitle:   imgAttribution,
        hasGeo:     s.hasGeo !== false,
      }));
    }
  }

  _actionCard(container: any, msg: any, btnLabel: any, btnAction: any) {
    container.innerHTML = `
      <div class="sp-cards-empty">
        <div class="ep-action-msg">${esc(msg)}</div>
        <button class="geo-action-btn primary ep-action-btn" type="button">${esc(btnLabel)}</button>
      </div>`;
    container.querySelector('.ep-action-btn').addEventListener('click', btnAction);
  }

  /**
   * Build one species card element.
   * @param {{ scientificName:string, commonName:string, badgeText:string, badgeTitle:string,
   *           barValue:number|null, metaLeft:string, metaRight:string, labeled:boolean, imgTitle?:string }} opts
   */
  _makeCard({ scientificName, commonName, badgeText, badgeTitle, barValue, metaLeft, metaRight, labeled, imgTitle, hasGeo = true }: any) {
    const card = document.createElement('div');
    card.className = 'sp-card' + (this._onSpeciesSelect ? ' sp-card--clickable' : '')
                               + (labeled ? ' sp-card--labeled' : '');
    if (scientificName) card.dataset.sci = scientificName;

    const imgSrc = scientificName
      ? speciesImageUrl(scientificName)
      : FALLBACK_SVG;
    const barPct = (barValue != null && isFinite(barValue))
      ? Math.min(100, barValue * 100).toFixed(1)
      : null;

    card.innerHTML = `
      <div class="sp-card-img-wrap" title="${esc(imgTitle || '')}">
        <img class="sp-card-img" src="${esc(imgSrc)}" alt="${esc(commonName)}" loading="lazy" />
      </div>
      <div class="sp-card-body">
        <div class="sp-card-top">
          <span class="sp-card-common" title="${esc(commonName)}">${esc(commonName)}</span>
          <span class="sp-card-badge" title="${esc(badgeTitle)}">${esc(badgeText)}</span>
        </div>
        <div class="sp-card-sci" title="${esc(scientificName)}">${esc(scientificName)}</div>
        ${barPct != null ? `
        <div class="sp-card-bar-track" role="progressbar"
             aria-valuenow="${barPct}" aria-valuemin="0" aria-valuemax="100">
          <div class="sp-card-bar-fill" style="width:${barPct}%"></div>
        </div>` : ''}
        <div class="sp-card-meta">
          <span class="sp-card-meta-l">${esc(metaLeft)}</span>
          ${metaRight ? `<span class="sp-card-meta-r">${esc(metaRight)}</span>` : ''}
        </div>
      </div>
    `;

    if (this._onOpenRefCalls) {
      const refBtn = document.createElement('button');
      refBtn.className = 'act-btn';
      refBtn.title = 'Reference Calls';
      refBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
      refBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._onOpenRefCalls({ scientificName, name: commonName });
      });
      // Append to the meta row so it sits inline with the existing meta content.
      const metaEl = card.querySelector('.sp-card-meta');
      if (metaEl) metaEl.appendChild(refBtn);
      else card.querySelector('.sp-card-body')?.appendChild(refBtn);
    }

    if (this._onOpenRangeMap && scientificName && hasGeo) {
      const mapBtn = document.createElement('button');
      mapBtn.className = 'act-btn';
      mapBtn.title = 'Range map (geomodel)';
      mapBtn.setAttribute('aria-label', mapBtn.title);
      mapBtn.innerHTML = MAP_ICON;
      mapBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._onOpenRangeMap({ scientificName, name: commonName });
      });
      (card.querySelector('.sp-card-meta') || card.querySelector('.sp-card-body'))?.appendChild(mapBtn);
    }

    const img = card.querySelector('.sp-card-img');
    img?.addEventListener('error', () => { (img as any).src = FALLBACK_SVG; }, { once: true });

    if (this._onSpeciesSelect) {
      card.addEventListener('click', () => {
        this._onSpeciesSelect({ name: commonName, scientificName: scientificName || '' });
        // Brief visual feedback
        card.classList.add('sp-card--flash');
        setTimeout(() => card.classList.remove('sp-card--flash'), 300);
      });
    }

    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showContextMenu({ x: e.clientX, y: e.clientY, items: speciesCardMenuItems(
        { name: commonName, scientificName: scientificName || '' },
        this._getSpeciesLists?.() || [],
        {
          select: this._onSpeciesSelect ? () => card.click() : null,
          refCalls: this._onOpenRefCalls && scientificName ? () => this._onOpenRefCalls({ scientificName, name: commonName }) : null,
          rangeMap: this._onOpenRangeMap && scientificName && hasGeo ? () => this._onOpenRangeMap({ scientificName, name: commonName }) : null,
          addTo: this._onAddToSpeciesList ? (id: string) => this._onAddToSpeciesList(id, scientificName) : null,
          copy: (t: string) => { navigator.clipboard?.writeText(t).catch(() => {}); },
        },
      ) });
    });

    return card;
  }

  /** Set of scientific names that currently have at least one label. */
  _labeledSciNames() {
    const set = new Set();
    for (const lbl of this._getLabels()) {
      if (lbl.scientificName) set.add(lbl.scientificName);
    }
    return set;
  }

  _q(sel: any) { return this.el.querySelector(sel); }
}

/** Right-click menu for a species card. Actions passed as null are left out. */
export function speciesCardMenuItems(
  sp: { name: string; scientificName: string },
  lists: { id: string; name: string; species: string[] }[],
  act: { select: (() => void) | null; refCalls: (() => void) | null; rangeMap?: (() => void) | null; addTo: ((id: string) => void) | null; copy: (t: string) => void },
) {
  const items: any[] = [];
  if (act.select) items.push({ label: 'Use as label species', action: act.select });
  if (act.refCalls) items.push({ label: 'Reference calls…', action: act.refCalls });
  if (act.rangeMap) items.push({ label: 'Range map…', action: act.rangeMap });
  if (act.addTo && sp.scientificName && lists.length) {
    if (items.length) items.push({ separator: true });
    const lc = sp.scientificName.toLowerCase();
    for (const l of lists.slice(0, 8)) {
      const has = l.species.some((s) => s.toLowerCase() === lc);
      items.push({ label: has ? `Already on “${l.name}”` : `Add to “${l.name}”`, disabled: has, action: () => act.addTo!(l.id) });
    }
  }
  if (items.length) items.push({ separator: true });
  if (sp.name && sp.name !== sp.scientificName) items.push({ label: `Copy “${sp.name}”`, action: () => act.copy(sp.name) });
  if (sp.scientificName) items.push({ label: `Copy “${sp.scientificName}”`, action: () => act.copy(sp.scientificName) });
  return items;
}

// ── Utility ────────────────────────────────────────────────────────────────

const MAP_ICON = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>';

function _fmtDur(seconds: any) {
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const total = Math.round(seconds);   // round before splitting: 119.6 s is "2 m 0 s", not "1 m 60 s"
  return `${Math.floor(total / 60)} m ${total % 60} s`;
}
