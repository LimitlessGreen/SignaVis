/**
 * Properties / Attributes sidebar panel.
 *
 * Shows an attribute table for:
 *  1) Recording metadata (read-only)
 *  2) The currently pinned or hovered label — with inline editing for
 *     editable fields (name, times, frequencies, color, tags, etc.)
 *
 * Selection model:
 *  - "pinned" = actively clicked / selected label → persists
 *  - "hover"  = label under the cursor → temporary, reverts to pinned
 *
 * Inspired by the property editors in GIS software and modern IDEs.
 */

import { summarizeSeason, seasonChartSvg, presentText, weekLabel, createGeoSourceInfo } from '../components/geo-season.ts';
import { TAG_PRESETS } from './label-table.ts';
import { createEditableSelect } from '../components/editable-select/editable-select.ts';
import { openMapModal, GEO_ICONS } from '../components/geo-map-modal/geo-map-modal.ts';
import { formatCoords } from '../../app/recording-context.ts';
import { buildQualityLight } from '../components/quality-light.ts';
import { appPrompt } from '../components/modal/dialogs.ts';
import { ANNOTA_FIELDS, ANNOTA_FIELD_KEYS, PROP_FIELDS, formatAnnotaValue, toYN } from '../../domain/labelFields.ts';
import { MEASURE_FIELDS, formatMeasure, freshMeasure, measureKey, type MeasureCurves } from '../../domain/callMeasurements.ts';
import { buildCallAnalysis, type CallAnalysisView } from '../components/call-analysis/call-analysis.ts';
import { prefs } from '../../infrastructure/storage/prefs.ts';
import { LabelFieldsForm, type FieldsFormOptions } from '../components/label-modal/label-fields-form.ts';

// ── Field definitions ────────────────────────────────────────────────

const RECORDING_FIELDS = [
  { key: 'source',      label: 'Source' },
  { key: 'filename',    label: 'File' },
  { key: 'sampleRate',  label: 'Sample rate', fmt: (v: any) => `${v} Hz` },
  { key: 'duration',    label: 'Duration',    fmt: (v: any) => `${Number(v).toFixed(2)} s` },
  { key: 'channels',    label: 'Channels' },
  { key: 'recordist',   label: 'Recordist' },
  { key: 'species',     label: 'Species' },
  { key: 'quality',     label: 'Quality' },
  { key: 'soundType',   label: 'Sound type' },
  { key: 'sex',         label: 'Sex' },
  { key: 'stage',       label: 'Life stage' },
  { key: 'temperature', label: 'Temperature' },
  { key: 'license',     label: 'License' },
  { key: 'alt',         label: 'Altitude' },
  { key: 'method',      label: 'Method' },
  { key: 'animalSeen',  label: 'Animal seen' },
  { key: 'playbackUsed', label: 'Playback used' },
  { key: 'backgroundSpecies', label: 'Background spp.' },
  { key: 'remarks',     label: 'Remarks' },
];

/**
 * @typedef {'text'|'number'|'color'} EditType
 */

const isEmpty = (v: any) => v == null || v === '';

interface LabelRow { key: string; label: string; get?: (lbl: any) => any; tip?: string; fmt?: (v: any) => string; edit?: 'text' | 'number' | 'color'; step?: number; suffix?: string }
const LABEL_FIELDS: LabelRow[] = [
  { key: 'label',            label: 'Name',            edit: 'text' },
  { key: 'scientificName',   label: 'Scientific name', edit: 'text' },
  { key: 'start',            label: 'Start',           edit: 'number', step: 0.001, suffix: 's', fmt: (v: any) => `${Number(v).toFixed(3)} s` },
  { key: 'end',              label: 'End',             edit: 'number', step: 0.001, suffix: 's', fmt: (v: any) => `${Number(v).toFixed(3)} s` },
  { key: 'freqMin',          label: 'Freq min',        edit: 'number', step: 1,     suffix: 'Hz', fmt: (v: any) => v != null ? `${Number(v).toFixed(0)} Hz` : '' },
  { key: 'freqMax',          label: 'Freq max',        edit: 'number', step: 1,     suffix: 'Hz', fmt: (v: any) => v != null ? `${Number(v).toFixed(0)} Hz` : '' },
  { key: 'confidence',       label: 'Confidence',      fmt: (v: any) => v != null ? `${(Number(v) * 100).toFixed(1)}%` : '' },
  // Property fields (channel, …): read-only, shown when set (domain/labelFields.ts)
  // Object fields (measure) show their standard values as rows of their own.
  ...PROP_FIELDS.flatMap((f): LabelRow[] => (f.expand
    ? f.expand.filter((m) => m.standard).map((m) => ({
      key: `${f.key}:${m.key}`, label: m.label, tip: m.hint,
      get: (lbl: any) => freshMeasure(lbl)?.[m.key],
      fmt: (v: any) => `${formatMeasure(m, v)} ${m.unit}`,
    }))
    : [{ key: f.key, label: f.label, fmt: f.display }])),
  { key: 'origin',           label: 'Origin' },
  { key: 'author',           label: 'Author',          edit: 'text' },
  { key: 'color',            label: 'Color',           edit: 'color' },
];

/** Keys of the label rows (tests check every label field has one). */
export const PROPERTIES_LABEL_KEYS = LABEL_FIELDS.map((f) => f.key);

const PRESET_MAP = new Map(TAG_PRESETS.map((p) => [p.key, p.options]));

// Set fields are edited in the Project tab only; Properties shows a summary.
const SET_SUMMARY_FIELDS = [
  { key: 'name',    label: 'Set Name' },
  { key: 'license', label: 'License' },
  { key: 'status',  label: 'Status' },
  { key: 'origin',  label: 'Origin' },
];

/** Catalog fields of the open recording (subset of CatalogRow). */
export interface CatalogFieldsRow { site: string | null; device: string | null; review?: 'open' | 'done' | null }

/** Rows "Site / Recorder / Review" of the catalog block (review: null = new). */
export function catalogFields(r: CatalogFieldsRow): [string, string][] {
  return [['Site', r.site ?? ''], ['Recorder', r.device ?? ''], ['Review', r.review ?? 'new']];
}

export class PropertiesPanel {
    // TypeScript property declarations (migrated from JS)
    _audioInfo: any;
    _esInstances: any;
    _getSetInfo: any;
    _lblBody: any;
    _lblHeader: any;
    _lblSection: any;
    _recBody: any;
    contextEl!: HTMLElement;
    contextMapEl!: HTMLElement;
    _setRecCollapsed: (c: boolean) => void = () => {};
    _recSection: any;
    _recSummary: any;
    _setBody: any;
    _setSection: any;
    _snrCache: any;
    _snrDd: any;
    /** Curves behind a label's measurements, by label id (box key they belong to). Few, newest last. */
    _curves = new Map<string, { box: string; curves: MeasureCurves }>();
    /** The analysis view on screen and the slice time chosen per label (kept across re-renders). */
    _analysisView: CallAnalysisView | null = null;
    /** Label the analysis view on screen belongs to, and the key of what it shows. */
    _analysisLabel: any = null;
    _analysisKey = '';
    /** Read-only value cells of the label grid by field key (patched in place). */
    _roDds = new Map<string, HTMLElement>();
    _sliceTimes = new Map<string, number>();
    _tagStore: any;
    el: any;
    getSetInfo: any;
    lat: any;
    lon: any;
    onChange: any;
    onEditSet: any;
    speciesSearchFactory: any;
    _hoverLabel: any;
    _lockedIds: any;
    _pinnedLabel: any;
    _recordingMeta: any;
    _renderSig: any;
    _speciesSearchFactory: any;
    _getSeason: any;
    _onOpenRangeMap: ((scientific: string, week: number | null) => void) | null;
    _seasonEl: HTMLElement | null = null;
    _seasonKey = '';
  /**
   * @param {object} [opts]
   * @param {(setId: string) => object|null} [opts.getSetInfo]
   * @param {((anchor: HTMLElement, cb: function) => {el:HTMLElement,input:HTMLInputElement,destroy:function})|null} [opts.speciesSearchFactory]
   * @param {(scientific: string) => {key: string, load: (allowModelLoad: boolean) => Promise<{scores:number[], week:number|null, threshold:number, modelName?:string|null}|{needsModel:true}|null>}|null} [opts.getSeason]
   *   Year profile of a species at the recording place (geomodel); null when there is no place or area model.
   */
  constructor(opts: any = {}) {
    this.el = document.createElement('div');
    this.el.className = 'scroll-panel properties-panel';

    /** @type {object|null} */
    this._recordingMeta = null;
    /** @type {object|null} */
    this._audioInfo = null;

    /** @type {Map<string, {status: 'pending'|'done'|'error', value?: number}>} */
    this._snrCache = new Map();
    /** @type {HTMLElement|null} Reference to the SNR value cell for fast in-place updates. */
    this._snrDd = null;

    /** @type {object|null} Actively selected (pinned) label */
    this._pinnedLabel = null;
    /** @type {object|null} Temporarily hovered label */
    this._hoverLabel = null;

    /** @type {import('./custom-tag-store.js').CustomTagStore|null} */
    this._tagStore = null;
    this._esInstances = [];
    /** @type {Set<string>} */
    this._lockedIds = new Set();

    this._getSetInfo = opts.getSetInfo || null;
    /** @type {((anchor: HTMLElement, cb: function) => object)|null} */
    this._speciesSearchFactory = opts.speciesSearchFactory || null;
    this._getSeason = opts.getSeason || null;
    this._onOpenRangeMap = opts.onOpenRangeMap || null;

    /** Structural signature of the last full render — used to short-circuit to in-place value patching. */
    this._renderSig = null;

    /**
     * Called when the user edits a label field. Signature: (labelId, updates) => void
     * @type {((id: string, updates: object) => void)|null}
     */
    this.onChange = null;
    /**
     * Called by the "Edit in project" link of the set summary. Signature: (setId) => void
     * @type {((setId: string) => void)|null}
     */
    this.onEditSet = null;

    this._build();
  }

  /**
   * Lite (Annotate v2): show the label with the label window's field list (one component, no second editor).
   * `fields` without `change` – changes go to `onChange`. Getters on `fields` stay live (tag presets, channels…).
   */
  useFieldsForm(fields: Omit<FieldsFormOptions, 'change'>) {
    (this as any)._formOpts = fields;
    (this as any)._form?.destroy();
    const opts = Object.create(fields);
    opts.snr = (l: any) => {
      const e = this._snrCache.get(l.id) ?? (Number.isFinite(l.snr) ? { status: 'done', value: l.snr } : undefined);
      return e ? this._formatSnr(e) : '';
    };
    opts.change = (u: Record<string, any>) => {
      const l = this._pinnedLabel;
      if (l && !l.readonly && !this._lockedIds.has(l.id)) this.onChange?.(l.id, u);
    };
    (this as any)._form = new LabelFieldsForm(opts);
    this._renderSig = null;
    this._renderLabel();
  }

  /** Provide or update the species search factory after construction. */
  setSpeciesSearchFactory(fn: any) { this._speciesSearchFactory = fn || null; }

  /**
   * Mark a set of label ids as locked (shown read-only in the panel).
   * @param {string[]} ids
   */
  setLockedIds(ids = []) {
    this._lockedIds = new Set(ids);
    this._renderLabel();
  }

  /** Set the custom tag store for editable dropdowns. */
  setTagStore(store: any) {
    this._tagStore = store || null;
  }

  /** Rebuild the label form after the tag option lists changed. */
  refreshTagOptions() {
    this._renderSig = null;
    this._renderLabel();
  }

  // ── Public API ────────────────────────────────────────────────────

  /**
   * Set recording metadata (from XC import or manual source).
   * @param {object|null} meta
   * @param {object}      [audioInfo]
   */
  setRecordingMeta(meta: any, audioInfo: any) {
    this._recordingMeta = meta || null;
    this._audioInfo = audioInfo || null;
    this._renderRecording();
  }

  /**
   * Lite: the open recording's catalog row (site, recorder, review state) – shown first in Recording.
   * `editSites` opens "Sites & recorders" (Site ✎). null hides the rows (no catalog / not in the view).
   */
  setCatalogRow(row: CatalogFieldsRow | null, editSites?: () => void) {
    (this as any)._editSites = editSites ?? null;
    // The Site ✎ button is part of what is shown: its presence counts, the callback itself is read on click.
    const key = row ? JSON.stringify([catalogFields(row), !!editSites]) : '';
    if (key === (this as any)._catalogKey) return;   // called on every view change: keep the DOM (a click may be under way)
    (this as any)._catalogKey = key;
    (this as any)._catalogRow = row;
    this._renderRecording();
  }

  /**
   * Pin (select) a label — persists until another label is pinned or cleared.
   * @param {object|null} label
   */
  pinLabel(label: any) {
    this._pinnedLabel = label || null;
    if (!this._hoverLabel) this._renderLabel();
  }

  /**
   * Hover-preview a label (temporary).
   * @param {object|null} label
   */
  hoverLabel(label: any) {
    this._hoverLabel = label || null;
    if (!this._isPanelInputFocused()) this._renderLabel();
  }

  /**
   * End hover — reverts to pinned label.
   */
  clearHover() {
    this._hoverLabel = null;
    if (!this._isPanelInputFocused()) this._renderLabel();
  }

  /** @returns {object|null} The currently displayed label */
  get displayedLabel() {
    return this._hoverLabel || this._pinnedLabel;
  }

  /**
   * Scroll the label section into view and briefly highlight it.
   * Call this after pinLabel() when navigating from another tab.
   */
  highlightLabelSection() {
    const section = this._lblSection;
    if (!section) return;
    // Remove class first so the animation can restart
    section.classList.remove('props-section--highlight');
    // Force reflow so removing + re-adding triggers the animation fresh
    void section.offsetWidth;
    section.classList.add('props-section--highlight');
    section.addEventListener('animationend', () => {
      section.classList.remove('props-section--highlight');
    }, { once: true });
    // Scroll into view (smooth, but fallback gracefully)
    try { section.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
  }

  /**
   * Refresh the currently displayed label (e.g. after external edit).
   * @param {object} label  Updated label with same id
   */
  refreshLabel(label: any) {
    if (this._pinnedLabel?.id === label?.id) this._pinnedLabel = label;
    if (this._hoverLabel?.id === label?.id) this._hoverLabel = label;
    this._renderLabel();
  }

  /**
   * Update the cached SNR for a label and refresh the display if it is visible.
   * @param {string} id  Label id
   * @param {'pending'|'done'|'error'} status
   * @param {number} [value]  SNR in dB (only when status === 'done')
   */
  setSnr(id: any, status: any, value: any) {
    if (status === 'done' && value != null) {
      this._snrCache.set(id, { status, value });
    } else {
      this._snrCache.set(id, { status });
    }
    // Fast path: update the cell directly without rebuilding the whole panel.
    if (this.displayedLabel?.id === id && (this as any)._form) { this._renderLabel(); return; }
    if (this.displayedLabel?.id === id && this._snrDd) {
      this._snrDd.textContent = this._formatSnr(this._snrCache.get(id));
    }
  }

  /**
   * Curves of a label's measurement (callMeasureComputer); shown in the
   * Call analysis section while they match the label's box.
   */
  setMeasureCurves(id: string, box: string, curves: MeasureCurves | null) {
    this._curves.delete(id);
    if (curves) {
      this._curves.set(id, { box, curves });
      while (this._curves.size > 8) this._curves.delete(this._curves.keys().next().value as string);
    }
    if (this.displayedLabel?.id === id) this._renderLabel();
  }

  /**
   * Playback position: inside the shown label's box the spectrum slice follows it (like Raven's slice view).
   */
  setPlayhead(t: number) {
    const lbl = this._analysisLabel, view = this._analysisView;
    // only the view of the label shown now (a focused input can keep an older one on screen)
    if (!lbl || !view || !view.isConnected || this.displayedLabel?.id !== lbl.id) return;
    const a = Math.min(lbl.start, lbl.end), b = Math.max(lbl.start, lbl.end);
    if (!(t >= a && t <= b)) return;
    this._sliceTimes.set(lbl.id, t);
    view.setSlice(t);
  }

  /** @private */
  _formatSnr(entry: any) {
    if (!entry) return '—';
    if (entry.status === 'pending') return 'Computing…';
    if (entry.status === 'done' && entry.value != null) return `${entry.value.toFixed(1)} dB`;
    return '—';
  }

  /** Clear all content. */
  clear() {
    this._recordingMeta = null;
    this._audioInfo = null;
    this._pinnedLabel = null;
    this._hoverLabel = null;
    // The catalog row belongs to the recording too: not shown again with the next one's metadata.
    (this as any)._catalogRow = null;
    (this as any)._catalogKey = '';
    (this as any)._editSites = null;
    this._renderRecording();
    this._renderLabel();
  }

  /** Expand the recording section and bring its context block into view. */
  showRecordingContext() {
    this._setRecCollapsed(false);
    try { this._recSection.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {}
  }

  // ── DOM ───────────────────────────────────────────────────────────

  _build() {
    // Recording section
    this._recSection = document.createElement('div');
    this._recSection.className = 'props-section';
    const recHeader = document.createElement('div');
    recHeader.className = 'props-section-title props-section-toggle';
    recHeader.setAttribute('role', 'button');
    recHeader.tabIndex = 0;
    recHeader.title = 'Show / hide recording details';
    recHeader.innerHTML = '<span class="props-toggle-caret" aria-hidden="true">▾</span><span>Recording</span><span class="props-toggle-summary"></span>';
    this._recSummary = recHeader.querySelector('.props-toggle-summary');
    let collapsed = false;
    collapsed = prefs.flag('aw.props.recCollapsed');
    const applyCollapsed = (c: boolean) => {
      this._recSection.classList.toggle('props-section--collapsed', c);
      recHeader.setAttribute('aria-expanded', String(!c));
      prefs.setFlag('aw.props.recCollapsed', c);
    };
    applyCollapsed(collapsed);
    this._setRecCollapsed = applyCollapsed;
    const toggle = () => applyCollapsed(!this._recSection.classList.contains('props-section--collapsed'));
    recHeader.addEventListener('click', toggle);
    recHeader.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    this._recSection.appendChild(recHeader);
    // Editable recording context (date, place, device) — filled by the host via contextEl
    this.contextEl = document.createElement('div');
    this.contextEl.className = 'props-section-body rc-block';
    this._recSection.appendChild(this.contextEl);
    this._recBody = document.createElement('div');
    this._recBody.className = 'props-section-body';
    this._recSection.appendChild(this._recBody);
    // Map of the context location, last in the section
    this.contextMapEl = document.createElement('div');
    this.contextMapEl.className = 'props-section-body rc-block';
    this._recSection.appendChild(this.contextMapEl);

    // Set section (between Label and Recording)
    this._setSection = document.createElement('div');
    this._setSection.className = 'props-section props-section--set';
    this._setSection.hidden = true;
    const setHdr = document.createElement('div');
    setHdr.className = 'props-section-title';
    setHdr.textContent = 'Annotation Set';
    this._setSection.appendChild(setHdr);
    this._setBody = document.createElement('div');
    this._setBody.className = 'props-section-body';
    this._setSection.appendChild(this._setBody);

    // Label section
    this._lblSection = document.createElement('div');
    this._lblSection.className = 'props-section';
    this._lblHeader = document.createElement('div');
    this._lblHeader.className = 'props-section-title';
    this._lblSection.appendChild(this._lblHeader);
    this._lblBody = document.createElement('div');
    this._lblBody.className = 'props-section-body';
    this._lblSection.appendChild(this._lblBody);

    // Selected label first (what is being edited), its set, then the recording.
    this.el.append(this._lblSection, this._setSection, this._recSection);
    this._renderRecording();
    this._renderLabel();
  }

  _renderRecording() {
    this._recBody.innerHTML = '';
    const merged = { ...this._audioInfo, ...this._recordingMeta };
    if (this._recSummary) this._recSummary.textContent = merged.filename || merged.species || '';
    if (!Object.keys(merged).length) {
      this._recBody.innerHTML = '<div class="props-empty">No recording loaded.</div>';
      return;
    }

    const cat = this._buildCatalogGrid();
    if (cat) this._recBody.appendChild(cat);
    // Date, place, coordinates and device are in the context block above
    this._recBody.appendChild(this._buildReadonlyGrid(RECORDING_FIELDS, merged));

    // Metadata chunks of the file (GUANO, BWF, WAV INFO, AudioMoth, iXML), one collapsible group each
    for (const g of (this._audioInfo?.fileMetadata || []) as { source: string; entries: [string, string][] }[]) {
      if (!g.entries?.length) continue;
      const box = document.createElement('details');
      box.className = 'props-filemeta';
      const sum = document.createElement('summary');
      sum.textContent = `${g.source} (${g.entries.length})`;
      box.appendChild(sum);
      const dl = document.createElement('dl');
      dl.className = 'props-grid';
      for (const [k, v] of g.entries) {
        const dt = document.createElement('dt');
        dt.textContent = k.split('|').join(' · ');
        const dd = document.createElement('dd');
        dd.textContent = v;
        dd.classList.add('props-readonly');
        dl.append(dt, dd);
      }
      box.appendChild(dl);
      this._recBody.appendChild(box);
    }
  }

  _buildCatalogGrid(): HTMLElement | null {
    const row = (this as any)._catalogRow as CatalogFieldsRow | null;
    if (!row) return null;
    const dl = document.createElement('dl');
    dl.className = 'props-grid props-catalog';
    for (const [label, value] of catalogFields(row)) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.classList.add('props-readonly');
      if (label === 'Review') {
        const st = document.createElement('span');
        st.className = `vl-state vl-state--${value}`;
        st.textContent = value === 'open' ? 'started' : value;   // as in the list (reviewLabel)
        dd.appendChild(st);
      } else {
        dd.textContent = value || '—';
      }
      const edit = (this as any)._editSites as (() => void) | null;
      if (label === 'Site' && edit) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'props-site-edit';
        b.textContent = '✎';
        b.title = 'Sites & recorders…';
        b.setAttribute('aria-label', 'Edit sites and recorders');
        b.addEventListener('click', () => ((this as any)._editSites as (() => void) | null)?.());   // the current callback
        dd.appendChild(b);
      }
      dl.append(dt, dd);
    }
    return dl;
  }

  _renderSet() {
    const lbl = this._hoverLabel || this._pinnedLabel;
    const setId = lbl?.setId || null;
    const setInfo = (setId && this._getSetInfo) ? this._getSetInfo(setId) : null;
    this._setSection.hidden = !setInfo;
    this._setBody.innerHTML = '';
    if (!setInfo) return;
    const dl = document.createElement('dl');
    dl.className = 'props-grid';
    for (const f of SET_SUMMARY_FIELDS) {
      const raw = setInfo[f.key];
      if (raw == null || raw === '') continue;
      const dt = document.createElement('dt');
      dt.textContent = f.label;
      const dd = document.createElement('dd');
      dd.textContent = String(raw);
      dd.classList.add('props-readonly');
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    this._setBody.appendChild(dl);
    if (!setInfo.locked && this.onEditSet) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'props-set-edit-link';
      link.textContent = 'Edit in project →';
      link.addEventListener('click', () => this.onEditSet?.(setId));
      this._setBody.appendChild(link);
    }
  }

  _renderLabel() {
    const lbl = this._hoverLabel || this._pinnedLabel;
    const isHover = !!this._hoverLabel;
    const isLocked = !isHover && !!lbl && (lbl.readonly === true || this._lockedIds.has(lbl.id));
    const editable = !isHover && !isLocked;

    // Structural signature: determines whether a full DOM rebuild is needed.
    // Only the things that change the shape of the form (which rows/inputs exist)
    // are included. Value changes are handled by _patchValues() without DOM teardown.
    const customTagKeys = editable && lbl
      ? Object.keys(lbl.tags || {}).filter(k => !PRESET_MAP.has(k)).sort().join('\0')
      : '';
    // Which read-only rows exist and whether the analysis section exists shape the form;
    // their values are patched in place (_patchValues), so a measurement arriving while
    // someone types does not rebuild the inputs.
    const roRows = lbl
      ? LABEL_FIELDS.filter((f) => (!editable || !f.edit) && !isEmpty(f.get ? f.get(lbl) : lbl[f.key])).map((f) => f.key).join('\0')
      : '';
    const hasAnalysis = lbl ? String(!!this._analysisFor(lbl)) : '';
    const sig = `${lbl?.id ?? ''}\0${isHover}\0${isLocked}\0${lbl?.setId ?? ''}\0${customTagKeys}\0${roRows}\0${hasAnalysis}`;

    if (sig === this._renderSig && lbl !== null) {
      // Same structure — just update values in place without touching the DOM.
      // This keeps focus exactly where it is.
      this._patchValues(lbl, editable);
      return;
    }
    this._renderSig = sig;

    // ── Full rebuild ────────────────────────────────────────────────
    this._dropAnalysisView();
    this._roDds.clear();
    for (const es of this._esInstances) es.destroy();
    this._esInstances = [];
    this._lblBody.innerHTML = '';

    this._renderSet();

    let headerText = 'Selected Label';
    if (isHover) headerText = 'Hovered Label';
    else if (isLocked) headerText = 'Locked Label';
    this._lblHeader.textContent = headerText;
    this._lblHeader.classList.toggle('props-hover-hint', isHover || isLocked);

    if (!lbl) {
      this._snrDd = null;
      this._lblBody.innerHTML = '<div class="props-empty">No label selected.</div>';
      return;
    }

    this._snrDd = null;
    const form = (this as any)._form as LabelFieldsForm | undefined;
    if (form) {
      form.render(editable ? lbl : { ...lbl, readonly: true });
      this._lblBody.appendChild(form.el);
      if (isLocked) {
        const hint = document.createElement('div');
        hint.className = 'props-locked-hint';
        hint.textContent = '🔒 Label is locked — unlock the set to edit.';
        this._lblBody.appendChild(hint);
      }
      this._addSeason(lbl);
      const analysis = this._buildAnalysisSection(lbl);
      if (analysis) this._lblBody.appendChild(analysis);
      return;
    }
    this._lblBody.appendChild(this._buildLabelGrid(lbl, editable));
    this._addSeason(lbl);
    if (isLocked && !isHover) {
      const hint = document.createElement('div');
      hint.className = 'props-locked-hint';
      hint.textContent = '🔒 Label is locked — unlock the set to edit.';
      this._lblBody.appendChild(hint);
    }
    const analysis = this._buildAnalysisSection(lbl);
    if (analysis) this._lblBody.appendChild(analysis);
    this._lblBody.appendChild(this._buildTagsSection(lbl, editable));
    this._lblBody.appendChild(this._buildAnnotaSection(lbl, editable));
  }

  /** Collapsible "Call analysis": spectrum + envelope plots and every measurement. */
  /** What the analysis section shows for a label (null: nothing) and a key that changes with it. */
  _analysisFor(lbl: any): { m: any; curves: MeasureCurves | null; key: string } | null {
    const m = freshMeasure(lbl);
    const c = this._curves.get(lbl.id);
    const curves = c && c.box === measureKey(lbl) ? c.curves : null;
    if (!m && !curves) return null;
    return { m, curves, key: `${lbl.id}\0${JSON.stringify(m ?? null)}\0${curves ? c!.box : ''}` };
  }

  _dropAnalysisView() {
    this._analysisView?.destroy();
    this._analysisView = null;
    this._analysisLabel = null;
    this._analysisKey = '';
  }

  _buildAnalysisSection(lbl: any): HTMLElement | null {
    this._dropAnalysisView();
    const a = this._analysisFor(lbl);
    if (!a) return null;
    const { m, curves } = a;
    this._analysisKey = a.key;
    const wrap = document.createElement('div');
    wrap.className = 'props-annota props-analysis';
    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'props-tag-header props-annota-toggle';
    header.innerHTML = '<span class="props-annota-chev" aria-hidden="true">▾</span> Call analysis';
    header.title = `Spectrum, envelope and all measurements of the box${m ? ` (FFT ${m.fftSize}, hop ${m.hop}, Hann)` : ''}`;
    const apply = (col: boolean) => {
      wrap.classList.toggle('collapsed', col);
      header.setAttribute('aria-expanded', String(!col));
      prefs.setFlag('aw.props.analysisCollapsed', col);
    };
    header.addEventListener('click', () => apply(!wrap.classList.contains('collapsed')));
    wrap.appendChild(header);
    const body = document.createElement('div');
    body.className = 'props-annota-grid';
    if (curves) {
      const id = lbl.id;
      const view = buildCallAnalysis(curves, m, { sliceTime: this._sliceTimes.get(id), onSlice: (t) => this._sliceTimes.set(id, t) });
      this._analysisView = view;
      this._analysisLabel = lbl;
      body.appendChild(view);
    }
    if (m) {
      const dl = document.createElement('dl');
      dl.className = 'props-grid';
      for (const f of MEASURE_FIELDS) {
        const v = m[f.key];
        if (v == null) continue;
        const dt = document.createElement('dt');
        dt.textContent = f.label;
        dt.title = `${f.hint} (Raven: ${f.raven})`;
        const dd = document.createElement('dd');
        dd.className = 'props-readonly';
        dd.textContent = `${formatMeasure(f, v)} ${f.unit}`;
        dl.append(dt, dd);
      }
      body.appendChild(dl);
    }
    wrap.appendChild(body);
    apply(prefs.flag('aw.props.analysisCollapsed'));
    return wrap;
  }

  /**
   * Update input values in-place without rebuilding the DOM.
   * Called when the label data changes but the form structure stays the same.
   */
  _patchValues(lbl: any, editable: any) {
    const active = document.activeElement;
    const form = (this as any)._form as LabelFieldsForm | undefined;
    if (form) {
      // keep the field being typed in; otherwise draw the values again
      if (!(active && form.el.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) form.render(editable ? lbl : { ...lbl, readonly: true });
      else form.track(lbl);
      this._patchAnalysis(lbl);
      this._updateSeason(lbl);
      this._renderSet();
      return;
    }

    if (editable) {
      for (const f of LABEL_FIELDS) {
        if (!f.edit) continue;
        const input = this._lblBody.querySelector(`[data-focus-key="field:${f.key}"]`);
        if (!input || input === active) continue;
        const val = lbl[f.key];
        if (f.edit === 'number') {
          input.value = val != null ? String(Number(val)) : '';
        } else if (f.edit === 'color') {
          input.value = val ?? '';
          const swatch = input.closest('.props-color-wrap')?.querySelector('input[type="color"]');
          if (swatch && /^#[0-9a-f]{6}$/i.test(val)) swatch.value = val;
        } else {
          input.value = val ?? '';
        }
      }
      // Custom tag values
      const tags = lbl.tags || {};
      for (const [k, v] of Object.entries(tags)) {
        if (PRESET_MAP.has(k)) continue;
        const input = this._lblBody.querySelector(`[data-focus-key="tag:${k}"]`);
        if (input && input !== active) {
          if (input.type === 'checkbox') { input.checked = toYN(v) === 'y'; input.indeterminate = toYN(v) === ''; }
          else input.value = v ?? '';
        }
      }
    }

    // Read-only cells (measurements, and every row of a hovered/locked label)
    for (const f of LABEL_FIELDS) {
      const dd = this._roDds.get(f.key);
      if (dd) this._fillReadonly(dd, f, f.get ? f.get(lbl) : lbl[f.key]);
    }
    this._patchAnalysis(lbl);
    this._updateSeason(lbl);
    // Set section is a read-only summary — re-render it
    this._renderSet();
  }

  /** Analysis section: replaced when what it shows changed (it holds no inputs). */
  _patchAnalysis(lbl: any) {
    const key = this._analysisFor(lbl)?.key ?? '';
    if (this._analysisLabel?.id === lbl.id) this._analysisLabel = lbl;
    if (key === this._analysisKey) return;
    const old = this._lblBody.querySelector('.props-analysis');
    const next = this._buildAnalysisSection(lbl);
    if (old && next) old.replaceWith(next);
  }

  /** Re-check the season block when the label, its species, the place or the date changed. */
  refreshSeason() {
    const lbl = this._hoverLabel || this._pinnedLabel;
    if (lbl) this._updateSeason(lbl);
  }

  _addSeason(lbl: any) {
    this._seasonEl = document.createElement('div');
    this._seasonEl.className = 'props-season';
    this._seasonEl.hidden = true;
    this._seasonKey = '';
    this._lblBody.appendChild(this._seasonEl);
    this._updateSeason(lbl);
  }

  _updateSeason(lbl: any) {
    const el = this._seasonEl;
    if (!el) return;
    const sci = String(lbl?.scientificName || '').trim();
    const src = sci && this._getSeason ? this._getSeason(sci) : null;
    const key = src ? `${sci}\0${src.key}` : '';
    if (key === this._seasonKey) return;
    this._seasonKey = key;
    // Another species/place/model: drop the old chart (and its Map button) right away.
    el.hidden = true; el.innerHTML = ''; el.classList.remove('props-season--unusual');
    if (!src) return;
    this._loadSeason(el, key, src, false, sci);
  }

  _loadSeason(el: HTMLElement, key: string, src: any, allowModelLoad: boolean, sci: string) {
    src.load(allowModelLoad).then((res: any) => {
      if (this._seasonKey !== key || this._seasonEl !== el) return; // outdated
      if (res?.needsModel) {
        // Loading BirdNET is heavy: only on request.
        el.hidden = false;
        el.classList.remove('props-season--unusual');
        el.innerHTML = '';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'props-season-load';
        btn.textContent = 'Show season here (loads BirdNET)';
        btn.addEventListener('click', () => {
          btn.disabled = true;
          btn.textContent = 'Loading BirdNET…';
          this._loadSeason(el, key, src, true, sci);
        });
        el.appendChild(btn);
        return;
      }
      if (!res?.scores?.length) { el.hidden = true; el.innerHTML = ''; return; }
      const s = summarizeSeason(res.scores, res.week, res.threshold);
      el.hidden = false;
      el.classList.toggle('props-season--unusual', s.unusual);
      const now = s.current == null ? ''
        : `<span class="props-season-now">${s.unusual ? '⚠ Unusual here at this time' : 'Expected here at this time'} · ${weekLabel(s.week!)}: ${s.current.toFixed(2)}</span>`;
      el.innerHTML = `<div class="props-season-head"><span class="props-season-title">Season here</span><span class="props-season-range">${presentText(s.presentRanges)}</span></div>`
        + seasonChartSvg(res.scores, { week: res.week, threshold: res.threshold })
        + now;
      el.querySelector('.props-season-title')!.appendChild(createGeoSourceInfo(res.modelName));
      if (this._onOpenRangeMap) {
        const mb = document.createElement('button');
        mb.type = 'button';
        mb.className = 'props-season-map';
        mb.textContent = 'Map';
        mb.title = 'Range map over the year (geomodel)';
        mb.addEventListener('click', () => this._onOpenRangeMap?.(sci, res.week));
        el.querySelector('.props-season-title')!.appendChild(mb);
      }
      el.title = `Geomodel score per week at the recording place (peak ${s.peak.toFixed(2)}, ${weekLabel(s.peakWeek)}). Dashed line: area filter threshold ${res.threshold}.`;
    }).catch((err: any) => {
      if (this._seasonKey !== key || this._seasonEl !== el) return;
      // Keep a way to try again (loading BirdNET stays an explicit click).
      el.hidden = false;
      el.classList.remove('props-season--unusual');
      el.innerHTML = '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'props-season-load';
      btn.textContent = 'Season here failed – try again';
      btn.title = String(err?.message || err || '');
      btn.addEventListener('click', () => {
        btn.disabled = true;
        btn.textContent = 'Loading…';
        this._loadSeason(el, key, src, true, sci);
      });
      el.appendChild(btn);
    });
  }

  // ── Grid builders ─────────────────────────────────────────────────

  /**
   * Read-only DL grid for recording metadata.
   * @param {Array} fields
   * @param {object} data
   * @param {{lat:number, lon:number}|null} [mapCoords]  When set, lat/lng rows get a map trigger.
   */
  _buildReadonlyGrid(fields: any, data: any, mapCoords = null) {
    const dl = document.createElement('dl');
    dl.className = 'props-grid';
    for (const f of fields) {
      const raw = f.key === 'coords' ? mapCoords : data[f.key];
      if (raw == null || raw === '') continue;
      const dt = document.createElement('dt');
      dt.textContent = f.label;
      const dd = document.createElement('dd');

      if (f.key === 'coords') {
        if (!mapCoords) continue;
        const c = mapCoords as any;
        // One row "lat, lon" with a single map button
        dd.className = 'props-coord-cell';
        const span = document.createElement('span');
        span.textContent = formatCoords(c);
        dd.appendChild(span);
        const mapBtn = document.createElement('button');
        mapBtn.type = 'button';
        mapBtn.className = 'props-coord-map-btn';
        mapBtn.title = `Show on map (${formatCoords(c)})`;
        mapBtn.innerHTML = GEO_ICONS.map;
        mapBtn.addEventListener('click', () =>
          openMapModal({ lat: c.lat, lon: c.lon, zoom: 10, readOnly: true })
        );
        dd.appendChild(mapBtn);
      } else if (f.key === 'quality') {
        dd.appendChild(buildQualityLight(raw));
      } else {
        dd.textContent = f.fmt ? f.fmt(raw) : String(raw);
      }

      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    return dl;
  }

  /** Label grid with editable / read-only fields. */
  /** Text (or colour swatch) of a read-only cell. */
  _fillReadonly(dd: HTMLElement, f: LabelRow, raw: any) {
    dd.textContent = '';
    if (f.key === 'color' && typeof raw === 'string' && raw.startsWith('#')) {
      const swatch = document.createElement('span');
      swatch.className = 'props-color-swatch';
      swatch.style.background = raw;
      dd.appendChild(swatch);
      dd.appendChild(document.createTextNode(raw));
    } else {
      dd.textContent = f.fmt ? f.fmt(raw) : String(raw ?? '');
    }
  }

  _buildLabelGrid(lbl: any, editable: any) {
    const dl = document.createElement('dl');
    dl.className = 'props-grid';

    for (const f of LABEL_FIELDS) {
      const raw = f.get ? f.get(lbl) : lbl[f.key];
      // For editable fields, always show the row (even if empty) so user can fill it
      if (!f.edit && (raw == null || raw === '')) continue;
      if (!editable && (raw == null || raw === '')) continue;

      const dt = document.createElement('dt');
      dt.textContent = f.label;
      if (f.tip) dt.title = f.tip;

      const dd = document.createElement('dd');

      if (editable && f.edit) {
        dd.classList.add('props-editable');
        dd.appendChild(this._buildInput(f, raw, lbl));
      } else {
        this._fillReadonly(dd, f, raw);
        if (!f.edit) dd.classList.add('props-readonly');
        this._roDds.set(f.key, dd);
      }

      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    // SNR row — always read-only, value comes from SnrComputer
    const snrDt = document.createElement('dt');
    snrDt.textContent = 'SNR';
    const snrDd = document.createElement('dd');
    snrDd.classList.add('props-readonly');
    snrDd.textContent = this._formatSnr(this._snrCache.get(lbl.id));
    this._snrDd = snrDd;
    dl.appendChild(snrDt);
    dl.appendChild(snrDd);

    return dl;
  }

  /** Create the appropriate input element for an editable field. */
  _buildInput(field: any, value: any, lbl: any) {
    if (field.edit === 'color') {
      return this._buildColorInput(field, value, lbl);
    }

    if (field.edit === 'number') {
      return this._buildNumberInput(field, value, lbl);
    }

    // 'label' field: use taxonomy search widget when factory is available
    if (field.key === 'label' && this._speciesSearchFactory) {
      const placeholder = document.createElement('span');
      const widget = this._speciesSearchFactory(placeholder, ({ name, scientificName }: any) => {
        this._emitChange(lbl.id, {
          label: name,
          scientificName: scientificName || '',
          commonName: '',
        });
      });
      widget.input.dataset.focusKey = `field:${field.key}`;
      widget.input.value = value ?? '';
      if (value) widget.input.classList.add('has-selection');
      return widget.el;
    }

    // text
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'props-input';
    input.dataset.focusKey = `field:${field.key}`;
    input.value = value ?? '';
    input.placeholder = field.label;
    input.addEventListener('change', () => {
      this._emitChange(lbl.id, { [field.key]: input.value });
    });
    this._bindEnterBlur(input);
    return input;
  }

  _buildNumberInput(field: any, value: any, lbl: any) {
    const wrap = document.createElement('span');
    wrap.className = 'props-number-wrap';
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'props-input props-input-number';
    input.dataset.focusKey = `field:${field.key}`;
    input.value = value != null ? String(Number(value)) : '';
    input.step = String(field.step || 0.001);
    input.addEventListener('change', () => {
      const v = input.value === '' ? null : Number(input.value);
      this._emitChange(lbl.id, { [field.key]: v });
    });
    this._bindEnterBlur(input);
    wrap.appendChild(input);
    if (field.suffix) {
      const suf = document.createElement('span');
      suf.className = 'props-suffix';
      suf.textContent = field.suffix;
      wrap.appendChild(suf);
    }
    return wrap;
  }

  _buildColorInput(field: any, value: any, lbl: any) {
    const wrap = document.createElement('span');
    wrap.className = 'props-color-wrap';

    const swatch = document.createElement('input');
    swatch.type = 'color';
    swatch.className = 'props-color-input';
    let defaultSwatch = '';
    if (typeof window !== 'undefined') {
      const cssVal = getComputedStyle(document.documentElement).getPropertyValue('--muted') || getComputedStyle(document.documentElement).getPropertyValue('--color-text-secondary') || '';
      const v = cssVal.trim();
      if (v.startsWith('#')) {
        defaultSwatch = v;
      } else if (/rgba?\(/i.test(v)) {
        const m = v.match(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        if (m) defaultSwatch = '#' + [1,2,3].map(i => Number(m[i]).toString(16).padStart(2,'0')).join('');
      }
    }
    swatch.value = (typeof value === 'string' && value.startsWith('#')) ? value : (defaultSwatch || '');
    swatch.addEventListener('input', () => {
      text.value = swatch.value;
    });
    swatch.addEventListener('change', () => {
      this._emitChange(lbl.id, { color: swatch.value });
    });

    const text = document.createElement('input');
    text.type = 'text';
    text.className = 'props-input props-input-color-text';
    text.dataset.focusKey = `field:${field.key}`;
    text.value = value ?? '';
    text.addEventListener('change', () => {
      if (/^#[0-9a-f]{6}$/i.test(text.value)) {
        swatch.value = text.value;
        this._emitChange(lbl.id, { color: text.value });
      }
    });
    this._bindEnterBlur(text);

    wrap.appendChild(swatch);
    wrap.appendChild(text);
    return wrap;
  }

  // ── Tags section ──────────────────────────────────────────────────

  _buildTagsSection(lbl: any, editable: any) {
    const frag = document.createDocumentFragment();
    const header = document.createElement('div');
    header.className = 'props-tag-header';
    header.textContent = 'Tags';
    frag.appendChild(header);

    const tags = (lbl.tags && typeof lbl.tags === 'object') ? { ...lbl.tags } : {};

    if (!editable) {
      // Read-only: just show key-value pairs
      if (!Object.keys(tags).length) {
        const empty = document.createElement('div');
        empty.className = 'props-empty';
        empty.textContent = 'No tags.';
        frag.appendChild(empty);
      } else {
        const dl = document.createElement('dl');
        dl.className = 'props-grid';
        for (const [k, v] of Object.entries(tags)) {
          if (ANNOTA_FIELD_KEYS.has(k)) continue;
          const dt = document.createElement('dt');
          dt.textContent = k;
          const dd = document.createElement('dd');
          dd.textContent = String(v);
          dl.appendChild(dt);
          dl.appendChild(dd);
        }
        frag.appendChild(dl);
      }
      return frag;
    }

    // Editable: preset selects + custom tags + add button
    const grid = document.createElement('dl');
    grid.className = 'props-grid';

    // Preset tags (sex, lifeStage, soundType)
    for (const preset of TAG_PRESETS) {
      const dt = document.createElement('dt');
      dt.textContent = preset.key;
      const dd = document.createElement('dd');
      dd.classList.add('props-editable');
      const store = this._tagStore;
      const items = store
        ? store.getMerged(preset.key, preset.options)
        : preset.options.map((v) => ({ value: v, custom: false }));
      const es = createEditableSelect({
        placeholder: '–',
        value: tags[preset.key] || '',
        items,
        onChange: (val) => {
          const cur = this.displayedLabel;
          if (!cur) return;
          const newTags = { ...cur.tags };
          if (val) newTags[preset.key] = val;
          else delete newTags[preset.key];
          this._emitChange(cur.id, { tags: newTags });
        },
        onAdd: store ? (val) => store.add(preset.key, val) : undefined,
        onRemove: store ? (val) => store.remove(preset.key, val) : undefined,
        onRename: store ? (oldV, newV) => store.rename(preset.key, oldV, newV) : undefined,
      });
      dd.appendChild(es.el);
      this._esInstances.push(es);
      grid.appendChild(dt);
      grid.appendChild(dd);
    }

    // Custom (non-preset) tags
    const customKeys = Object.keys(tags).filter((k) => !PRESET_MAP.has(k) && !ANNOTA_FIELD_KEYS.has(k));
    for (const k of customKeys) {
      const dt = document.createElement('dt');
      const keyInput = document.createElement('input');
      keyInput.type = 'text';
      keyInput.className = 'props-input props-input-tag-key';
      keyInput.value = k;
      keyInput.readOnly = true;
      dt.appendChild(keyInput);

      const dd = document.createElement('dd');
      dd.classList.add('props-editable');
      const wrap = document.createElement('span');
      wrap.className = 'props-custom-tag-wrap';
      const valInput = document.createElement('input');
      valInput.type = 'text';
      valInput.className = 'props-input';
      valInput.dataset.focusKey = `tag:${k}`;
      valInput.value = tags[k] ?? '';
      valInput.addEventListener('change', () => {
        const cur = this.displayedLabel;
        if (!cur) return;
        const newTags = { ...cur.tags };
        newTags[k] = valInput.value;
        this._emitChange(cur.id, { tags: newTags });
      });
      this._bindEnterBlur(valInput);
      const delBtn = document.createElement('button');
      delBtn.className = 'props-tag-del';
      delBtn.textContent = '×';
      delBtn.title = 'Remove tag';
      delBtn.addEventListener('click', () => {
        const cur = this.displayedLabel;
        if (!cur) return;
        const newTags = { ...cur.tags };
        delete newTags[k];
        this._emitChange(cur.id, { tags: newTags });
      });
      wrap.appendChild(valInput);
      wrap.appendChild(delBtn);
      dd.appendChild(wrap);
      grid.appendChild(dt);
      grid.appendChild(dd);
    }

    frag.appendChild(grid);

    // Add custom tag button
    const addBtn = document.createElement('button');
    addBtn.className = 'props-tag-add';
    addBtn.textContent = '+ Tag';
    addBtn.addEventListener('click', async () => {
      const key = await appPrompt('Tag key:', '', { title: 'Add tag' });
      if (!key?.trim()) return;
      const val = await appPrompt(`Value for "${key.trim()}":`, '', { title: 'Add tag' });
      if (val == null) return;
      const newTags = { ...lbl.tags, [key.trim()]: val };
      this._emitChange(lbl.id, { tags: newTags });
    });
    frag.appendChild(addBtn);

    return frag;
  }

  // ── Annota fields (remarks, seen, playback, overlap, collection, temperature) ──

  _buildAnnotaSection(lbl: any, editable: any) {
    const wrap = document.createElement('div');
    wrap.className = 'props-annota';
    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'props-tag-header props-annota-toggle';
    const tags = lbl.tags || {};
    const filled = ANNOTA_FIELDS.filter((f) => String(tags[f.key] ?? '') !== '').length;
    header.innerHTML = `<span class="props-annota-chev" aria-hidden="true">▾</span> Annota fields${filled ? ` <span class="props-annota-count">${filled}</span>` : ''}`;
    header.title = 'Further fields of the Xeno-canto Annota format';
    let collapsed = false;
    collapsed = prefs.flag('aw.props.annotaCollapsed');
    const apply = (c: boolean) => {
      wrap.classList.toggle('collapsed', c);
      header.setAttribute('aria-expanded', String(!c));
      prefs.setFlag('aw.props.annotaCollapsed', c);
    };
    header.addEventListener('click', () => apply(!wrap.classList.contains('collapsed')));
    wrap.appendChild(header);

    const grid = document.createElement('dl');
    grid.className = 'props-grid props-annota-grid';
    const emitTag = (key: string, val: string) => {
      const cur = this.displayedLabel;
      if (!cur) return;
      const next = { ...(cur.tags || {}) };
      if (val) next[key] = val; else delete next[key];
      this._emitChange(cur.id, { tags: next });
    };

    for (const f of ANNOTA_FIELDS) {
      const dt = document.createElement('dt');
      dt.textContent = f.label;
      dt.title = `${f.hint} (${f.annota})`;
      const dd = document.createElement('dd');
      const val = tags[f.key];
      if (!editable) {
        dd.textContent = formatAnnotaValue(f, val) || '–';
      } else if (f.kind === 'yn') {
        dd.classList.add('props-editable');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'props-yn';
        cb.dataset.focusKey = `tag:${f.key}`;
        cb.checked = toYN(val) === 'y';
        cb.title = f.hint;
        const yn = toYN(val);
        cb.indeterminate = yn === '';          // not specified (uploaded empty)
        cb.addEventListener('change', () => emitTag(f.key, cb.checked ? 'y' : 'n'));
        const wrapYn = document.createElement('span');
        wrapYn.className = 'props-yn-wrap';
        wrapYn.appendChild(cb);
        const state = document.createElement('span');
        state.className = 'props-yn-state';
        state.textContent = yn === 'y' ? 'yes' : yn === 'n' ? 'no' : 'not specified';
        wrapYn.appendChild(state);
        if (yn) {
          const reset = document.createElement('button');
          reset.type = 'button';
          reset.className = 'props-tag-del props-yn-reset';
          reset.textContent = '×';
          reset.title = 'Reset to "not specified"';
          reset.addEventListener('click', () => emitTag(f.key, ''));
          wrapYn.appendChild(reset);
        }
        dd.appendChild(wrapYn);
      } else {
        dd.classList.add('props-editable');
        const input = document.createElement('input');
        input.type = f.kind === 'date' ? 'date' : 'text';
        input.className = 'props-input';
        input.dataset.focusKey = `tag:${f.key}`;
        input.value = String(val ?? '');
        input.placeholder = f.kind === 'date' ? '' : '–';
        input.addEventListener('change', () => emitTag(f.key, input.value.trim()));
        this._bindEnterBlur(input);
        dd.appendChild(input);
      }
      grid.appendChild(dt);
      grid.appendChild(dd);
    }

    wrap.appendChild(grid);
    apply(collapsed);
    return wrap;
  }

  // ── Helpers ───────────────────────────────────────────────────────

  _emitChange(id: any, updates: any) {
    this.onChange?.(id, updates);
  }

  /** Commit and blur when Enter is pressed. */
  _bindEnterBlur(input: any) {
    input.addEventListener('keydown', (e: any) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  }

  _isPanelInputFocused() {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    const tag = active.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
    return this.el.contains(active);
  }
}
