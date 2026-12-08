/**
 * BirdNET inference modal — opens a dialog, runs TF.js BirdNET analysis,
 * and returns detected labels.
 *
 * Usage:
 *   import { BirdNETPanel } from './lib/birdnet-panel.js';
 *   const panel = new BirdNETPanel({
 *     backdrop:     document.getElementById('birdnetModalBackdrop'),
 *     modelUrlInput: document.getElementById('birdnetModelUrl'),
 *     confidenceInput: document.getElementById('birdnetConfidence'),
 *     confidenceVal:   document.getElementById('birdnetConfidenceVal'),
 *     overlapSelect:   document.getElementById('birdnetOverlap'),
 *     mergeCheckbox:   document.getElementById('birdnetMerge'),
 *     getAuthor:       () => profile.name,   // labels' author (from the annotator profile)
 *     progressWrap:    document.getElementById('birdnetProgressWrap'),
 *     progressBar:     document.getElementById('birdnetProgressBar'),
 *     statusEl:        document.getElementById('birdnetStatus'),
 *     analyzeBtn:      document.getElementById('birdnetAnalyzeBtn'),
 *     cancelBtn:       document.getElementById('birdnetCancelBtn'),
 *     openBtn:         document.getElementById('birdnetBtn'),
 *     birdnet:         birdnetInstance,
 *     getAudioBuffer:  () => player._state?.audioBuffer,
 *     resolveLabel:    (det) => ({ ... }),
 *     onResults:       (labels) => { ... },
 *   });
 */
import ModalManager from '../components/modal/modal-manager.ts';
import { openMapModal, GEO_ICONS } from '../components/geo-map-modal/geo-map-modal.ts';
import { onDemandUrl } from '../../infrastructure/tauri/runtime.ts';
import { filterBySpeciesList, speciesKey } from '../../domain/species-lists.ts';
import { selectedSamples, getChannelSelection, labelChannel } from '../../shared/channels.ts';
import { prefs } from '../../infrastructure/storage/prefs.ts';

// Models served under models/ (not committed: `npm run models:fetch`; Lite does not ship them: fetched on first use and cached, see onDemandUrl).
export const BIRDNET_MODEL_PRESETS = {
  'v3.0': { label: 'BirdNET+ V3.0 (Global 10K, ONNX)', url: onDemandUrl('models/birdnet-v3.0/', '../models/birdnet-v3.0/') },
  // Full model (173 MB). Like all models it is fetched by `npm run models:fetch` and deployed to Pages.
  'v3.0-12k': { label: 'BirdNET+ V3.0 Global 12K (full, 173 MB)', url: onDemandUrl('models/birdnet-v3.0-12k/', '../models/birdnet-v3.0-12k/') },
  'v2.4': { label: 'BirdNET v2.4 (legacy, TF.js)',      url: onDemandUrl('models/birdnet-v2.4/', '../models/birdnet-v2.4/') },
  // BirdNET v2.4 + 14 Central European frogs and toads (HTW Dresden, CC BY 4.0). Not committed:
  // fetched and converted by `npm run models:fetch`, deployed to Pages.
  'anurapam': { label: 'AnuraPAM (BirdNET v2.4 + 14 European anurans, +4 MB)', url: onDemandUrl('models/anurapam/', '../models/anurapam/') },
} as const;
const DEFAULT_MODEL_URL = BIRDNET_MODEL_PRESETS['v3.0'].url;
// v3: V3.0 became the default; URLs stored by older versions (v2.4) are not carried over.
const STORAGE_KEY     = 'signavis.birdnet-model-url.v3';
const STORAGE_GEO_KEY = 'signavis.birdnet-geo-coords';
let DETECTION_COLOR = 'var(--color-detection)';
if (typeof window !== 'undefined') {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--color-detection') || '';
  if (v.trim()) DETECTION_COLOR = v.trim();
}

/**
 * Merge labels of the same species whose time ranges overlap.
 * Keeps the highest confidence and extends the time range.
 */
export function mergeOverlappingLabels(labels: any) {
  const bySpecies = new Map();
  for (const lbl of labels) {
    const key = lbl.scientificName || lbl.label;
    if (!bySpecies.has(key)) bySpecies.set(key, []);
    bySpecies.get(key).push(lbl);
  }
  const merged = [];
  for (const group of bySpecies.values()) {
    group.sort((a: any, b: any) => a.start - b.start);
    let current = { ...group[0] };
    for (let i = 1; i < group.length; i++) {
      const next = group[i];
      if (next.start <= current.end) {
        current.end = Math.max(current.end, next.end);
        if (next.confidence > current.confidence) current.confidence = next.confidence;
      } else {
        merged.push(current);
        current = { ...next };
      }
    }
    merged.push(current);
  }
  return merged;
}

export class BirdNETPanel {
    // TypeScript property declarations (migrated from JS)
    _loadedModelUrl: any;
    _modal: any;
    authorInput: any;
    getAuthor: any;
    backdrop: any;
    birdnet: any;
    cancelBtn: any;
    confidenceInput: any;
    confidenceVal: any;
    geoBtn: any;
    geoFilterCheckbox: any;
    geoFilterSliderWrap: any;
    geoThresholdInput: any;
    geoThresholdVal: any;
    getAudioBuffer: any;
    getContext: any;
    /** Called after a model finished loading (any path: analyse, live, explicit load). */
    onModelLoaded: (() => void) | null = null;
    latInput: any;
    lonInput: any;
    mapBtn: any;
    mergeCheckbox: any;
    modelUrlInput: any;
    modelPresetSelect: any;
    onResults: any;
    /** Active species list: only these scientific names are kept (null = all). */
    getSpeciesFilter?: () => { name: string; set: Set<string> | null } | null;
    /** Id of the open recording; results are handed back with the id the run started for. */
    getRecordingId?: () => string | null;
    openBtn: any;
    overlapSelect: any;
    progressBar: any;
    progressWrap: any;
    resolveLabel: any;
    statusEl: any;
    _recordingDate: any;
    analyzeBtn: any;
    geoStatusEl: any;
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.backdrop
   * @param {HTMLInputElement} opts.modelUrlInput
   * @param {HTMLSelectElement} [opts.modelPresetSelect]  Bundled model picker (values: v3.0, v2.4, custom)
   * @param {HTMLInputElement} opts.confidenceInput
   * @param {HTMLElement} opts.confidenceVal
   * @param {HTMLSelectElement} opts.overlapSelect
   * @param {HTMLInputElement} opts.mergeCheckbox
   * @param {() => string} [opts.getAuthor]  author for new labels (falls back to opts.authorInput)
   * @param {HTMLInputElement} [opts.authorInput]
   * @param {HTMLElement} opts.progressWrap
   * @param {HTMLElement} opts.progressBar
   * @param {HTMLElement} opts.statusEl
   * @param {HTMLButtonElement} opts.analyzeBtn
   * @param {HTMLButtonElement} opts.cancelBtn
   * @param {HTMLButtonElement} [opts.openBtn]
  * @param {import('../../src/domain/analysis/types.ts').AnalysisBackend} opts.birdnet
   * @param {() => AudioBuffer|null} opts.getAudioBuffer
   * @param {(det: any, audioBuffer: AudioBuffer) => any} opts.resolveLabel
   * @param {(labels: any[], recordingId: string|null) => void} opts.onResults
   * @param {() => string|null} [opts.getRecordingId]
   * -- Geo / location (all optional) --
   * @param {() => {coords: {lat:number,lon:number}|null, date: string|null}|null} [opts.getContext]
   *        Recording context (single coordinate/date source); replaces the lat/lon inputs when given
   * @param {HTMLInputElement} [opts.latInput]
   * @param {HTMLInputElement} [opts.lonInput]
   * @param {HTMLButtonElement} [opts.geoBtn]
   * @param {HTMLButtonElement} [opts.mapBtn]
   * @param {HTMLInputElement} [opts.geoThresholdInput]
   * @param {HTMLElement} [opts.geoThresholdVal]
   * @param {HTMLInputElement} [opts.geoFilterCheckbox]   Checkbox: enable/disable geo filter
   * @param {HTMLElement} [opts.geoFilterSliderWrap]      Wrapper shown/hidden with checkbox
   * @param {HTMLElement} [opts.geoStatusEl]
   */
  constructor(opts: any) {
    Object.assign(this, opts);
    this._modal = this.backdrop ? new ModalManager({ backdrop: this.backdrop }) : null;
    this._loadedModelUrl = null;
    this._restoreModelUrl();
    this._restoreGeoCoords();
    this._bindEvents();
    if (this.birdnet?.loaded) this._setGeoFilterAvailable(!!this.birdnet.hasAreaModel);
  }

  /** Extract BirdNET version string from the currently configured model URL. */
  _getModelVersion() {
    const url = this._loadedModelUrl || this.modelUrlInput?.value || '';
    const m = url.match(/birdnet[^/]*?v?([\d]+\.[\d]+(?:\.[\d]+)?)/i);
    return m ? `v${m[1]}` : 'unknown';
  }

  open() {
    this.statusEl.textContent = '';
    this.progressWrap.style.display = 'none';
    this.progressBar.style.width = '0%';
    this.analyzeBtn.disabled = false;
    if (this._modal) {
      this._modal.open();
    } else if (this.backdrop) {
      this.backdrop.classList.add('show');
      this.backdrop.setAttribute('aria-hidden', 'false');
    }
    setTimeout(() => this.modelUrlInput.focus(), 0);
  }

  close() {
    if (this._modal) {
      this._modal.close();
      return;
    }
    if (!this.backdrop) return;
    this.backdrop.classList.remove('show');
    this.backdrop.setAttribute('aria-hidden', 'true');
  }

  _restoreModelUrl() {
    this.modelUrlInput.value = prefs.get(STORAGE_KEY) || DEFAULT_MODEL_URL;
    this._syncPreset();
  }

  /** Reflect the URL field in the preset picker (custom when it matches no bundled model). */
  _syncPreset() {
    const sel = this.modelPresetSelect;
    if (!sel) return;
    const url = String(this.modelUrlInput.value || '').trim();
    const hit = Object.entries(BIRDNET_MODEL_PRESETS).find(([, p]) => p.url === url);
    sel.value = hit ? hit[0] : 'custom';
  }

  _restoreGeoCoords() {
    try {
      const { lat, lon } = prefs.json<any>(STORAGE_GEO_KEY, null) ?? {};
      if (lat == null && lon == null) return;
      if (this.latInput && isFinite(lat)) this.latInput.value = lat;
      if (this.lonInput && isFinite(lon)) this.lonInput.value = lon;
    } catch { /* ignore */ }
  }

  _saveGeoCoords(lat: any, lon: any) {
    prefs.setJson(STORAGE_GEO_KEY, { lat, lon });
  }

  _getCoords() {
    if (this.getContext) return this.getContext()?.coords ?? null;
    if (!this.latInput || !this.lonInput) return null;
    const lat = parseFloat(this.latInput.value);
    const lon = parseFloat(this.lonInput.value);
    if (!isFinite(lat) || !isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat, lon };
  }

  /**
   * Pre-fill coordinates (and optionally recording date) from recording metadata.
   * Called after XC import so the BirdNET geo filter uses the correct season.
   *
   * @param {{ lat?: string|number, lng?: string|number, date?: string }|null} meta
   */
  setLocationFromMeta(meta: any) {
    if (!meta) return;
    // Store the recording date for season-aware area-model queries
    this._recordingDate = meta.date || null;

    if (!this.latInput || !this.lonInput) return;
    const lat = parseFloat(meta.lat);
    const lon = parseFloat(meta.lng);
    if (!isFinite(lat) || !isFinite(lon)) return;
    // Metadata coordinates are authoritative for the loaded file — always apply them.
    this._setCoords(lat, lon);
  }

  /** Clear coordinates and recording date (e.g. when a new non-geotagged file is loaded). */
  clearLocation() {
    if (this.latInput) this.latInput.value = '';
    if (this.lonInput) this.lonInput.value = '';
    this._recordingDate = null;
    this._geoStatus('');
    prefs.remove(STORAGE_GEO_KEY);
  }

  /** Area filter threshold of the slider (also used for the "unusual here" hint). */
  getGeoThreshold() { return parseFloat(this.geoThresholdInput?.value) || 0.01; }

  /** Return current {lat, lon} or null if not set / invalid. */
  getCoords() { return this._getCoords(); }

  /** Return the recording date string used for season-aware geo filtering, or null. */
  getRecordingDate() { return this._date(); }

  _date() {
    if (this.getContext) return this.getContext()?.date || null;
    return this._recordingDate || null;
  }

  /**
   * Load the BirdNET model without running analysis.
   * Shows progress in the BirdNET panel's status bar.
   *
   * @param {(msg:string, pct:number) => void} [onProgress]  Optional extra progress callback.
   * @returns {Promise<{labelCount:number, hasAreaModel:boolean}>}
   */
  async loadModel(onProgress: any) {
    const modelUrl = this.modelUrlInput?.value?.trim();
    if (!modelUrl) throw new Error('No model URL configured in the BirdNET panel.');
    this.progressWrap.style.display = '';
    this.progressBar.style.width = '0%';
    try {
      const result = await this.birdnet.load({
        modelUrl,
        onProgress: (msg: any, pct: any) => {
          if (this.statusEl)   this.statusEl.textContent   = msg;
          if (this.progressBar) this.progressBar.style.width = pct + '%';
          onProgress?.(msg, pct);
        },
      });
      this._loadedModelUrl = modelUrl;
      this.onModelLoaded?.();
      this._setGeoFilterAvailable(!!result.hasAreaModel);
      if (this.statusEl) this.statusEl.textContent =
        result.hasAreaModel ? 'Area model loaded ✓' : 'Model loaded ✓';
      return result;
    } finally {
      this.progressWrap.style.display = 'none';
    }
  }

  /** The geo filter needs the area model; keep the checkbox disabled (with reason) until it is loaded. */
  _setGeoFilterAvailable(available: boolean) {
    const cb = this.geoFilterCheckbox;
    if (!cb) return;
    cb.disabled = !available;
    if (!available) {
      cb.checked = false;
      if (this.geoFilterSliderWrap) this.geoFilterSliderWrap.hidden = true;
    }
    const label = cb.closest('label');
    if (label) {
      label.classList.toggle('is-disabled', !available);
      label.title = available ? '' : 'This model has no area model — geo filter unavailable';
    }
    const hint = label?.querySelector('.meta');
    if (hint) hint.hidden = available;
  }

  _geoStatus(msg: any) {
    // Show in the dedicated geo status span AND the main status line.
    if (this.geoStatusEl) this.geoStatusEl.textContent = msg ? `(${msg})` : '';
    if (this.statusEl) this.statusEl.textContent = msg || '';
  }

  _setCoords(lat: any, lon: any) {
    if (this.latInput) this.latInput.value = lat.toFixed(5);
    if (this.lonInput) this.lonInput.value = lon.toFixed(5);
    this._saveGeoCoords(lat, lon);
    this._geoStatus(`${lat.toFixed(3)}, ${lon.toFixed(3)}`);
  }

  _bindEvents() {
    this.modelPresetSelect?.addEventListener('change', () => {
      const preset = (BIRDNET_MODEL_PRESETS as any)[this.modelPresetSelect.value];
      if (preset) this.modelUrlInput.value = preset.url;
      else this.modelUrlInput.focus();
      prefs.set(STORAGE_KEY, String(this.modelUrlInput.value || '').trim());
    });
    this.modelUrlInput?.addEventListener('input', () => this._syncPreset());
    this.openBtn?.addEventListener('click', () => this.open());
    this.cancelBtn?.addEventListener('click', () => this.close());
    // Backdrop clicks and global Escape handler are managed by ModalManager when provided.
    this.confidenceInput.addEventListener('input', () => {
      this.confidenceVal.textContent = this.confidenceInput.value;
    });
    if (this.geoThresholdInput && this.geoThresholdVal) {
      this.geoThresholdInput.addEventListener('input', () => {
        this.geoThresholdVal.textContent = this.geoThresholdInput.value;
      });
    }
    if (this.geoFilterCheckbox && this.geoFilterSliderWrap) {
      this.geoFilterCheckbox.addEventListener('change', () => {
        this.geoFilterSliderWrap.hidden = !this.geoFilterCheckbox.checked;
      });
    }
    this.analyzeBtn.addEventListener('click', () => this.analyze());

    // ── Geolocation button ──
    this.geoBtn?.addEventListener('click', () => {
      if (!navigator.geolocation) {
        this._geoStatus('Geolocation not supported by this browser.');
        return;
      }
      // Geolocation requires a secure context (https or localhost).
      if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        this._geoStatus('Requires HTTPS or localhost.');
        return;
      }
      this._geoStatus('Locating…');
      this.geoBtn.disabled = true;
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          this.geoBtn.disabled = false;
          this._setCoords(pos.coords.latitude, pos.coords.longitude);
        },
        (err) => {
          this.geoBtn.disabled = false;
          const msg = err.code === 1 ? 'Permission denied — check browser site settings.'
                    : err.code === 2 ? 'Position unavailable.'
                    : 'Timeout — try again.';
          this._geoStatus(msg);
        },
        { timeout: 8000, maximumAge: 60000 }
      );
    });

    // ── Map button ──
    this.mapBtn?.addEventListener('click', () => {
      const coords = this._getCoords();
      openMapModal({
        lat: coords?.lat ?? 51,
        lon: coords?.lon ?? 10,
        onConfirm: ({ lat, lon }: any) => this._setCoords(lat, lon),
      });
    });

    // Persist coords when user types manually
    this.latInput?.addEventListener('change', () => {
      const c = this._getCoords();
      if (c) {
        this._saveGeoCoords(c.lat, c.lon);
        if (this.geoStatusEl) this.geoStatusEl.textContent = `(${c.lat.toFixed(3)}, ${c.lon.toFixed(3)})`;
      }
    });
    this.lonInput?.addEventListener('change', () => {
      const c = this._getCoords();
      if (c) {
        this._saveGeoCoords(c.lat, c.lon);
        if (this.geoStatusEl) this.geoStatusEl.textContent = `(${c.lat.toFixed(3)}, ${c.lon.toFixed(3)})`;
      }
    });
  }

  /**
   * Live detection (phone Live screen): loads the selected model and applies the location
   * filter for today, then returns a function that classifies one 3 s chunk of microphone
   * audio with the panel's confidence / geo settings.
   */
  async prepareLive(onStatus?: (msg: string) => void) {
    const modelUrl = String(this.modelUrlInput.value || '').trim();
    if (!modelUrl) throw new Error('No BirdNET model selected.');
    if (!this.birdnet.loaded || this._loadedModelUrl !== modelUrl) {
      onStatus?.('Modell wird geladen …');
      const r = await this.birdnet.load({ modelUrl, onProgress: (msg: any) => onStatus?.(String(msg)) });
      this._loadedModelUrl = modelUrl;
      this.onModelLoaded?.();
      this._setGeoFilterAvailable(!!r.hasAreaModel);
    }
    const coords = this._getCoords();
    const geoEnabled = (this.geoFilterCheckbox?.checked ?? false) && !!coords && this.birdnet.hasAreaModel;
    if (geoEnabled) await this.birdnet.setLocation(coords!.lat, coords!.lon, { date: new Date() });
    const minConfidence = parseFloat(this.confidenceInput.value) || 0.25;
    const geoThreshold = geoEnabled ? (parseFloat(this.geoThresholdInput?.value) || 0.01) : 0;
    const listSet = this.getSpeciesFilter?.()?.set ?? null;
    return {
      minConfidence,
      analyze: async (pcm: Float32Array, sampleRate: number) =>
        filterBySpeciesList(await (this.birdnet.analyze(pcm, { sampleRate, overlap: 0, minConfidence, geoThreshold }) as Promise<
          { start: number; end: number; scientific: string; common: string; confidence: number }[]>), listSet),
    };
  }

  /**
   * Analyze the loaded recording (same as the button). Resolves true when the detections were added;
   * false when it did not run (busy, no audio, no model URL) or failed (message in the status line).
   */
  analyze(): Promise<boolean> { return this.canAnalyze ? this._analyze() : Promise.resolve(false); }

  /** False while an analysis runs (or the panel has disabled it). */
  get canAnalyze(): boolean { return !this.analyzeBtn.disabled; }

  async _analyze(): Promise<boolean> {
    const audioBuffer = this.getAudioBuffer();
    const recordingId = this.getRecordingId?.() ?? null;
    const speciesList = this.getSpeciesFilter?.() ?? null;   // the list active when the run starts
    if (!audioBuffer) {
      this.statusEl.textContent = 'No audio loaded.';
      return false;
    }

    const modelUrl = String(this.modelUrlInput.value || '').trim();
    if (!modelUrl) {
      this.statusEl.textContent = 'Please enter a model URL.';
      return false;
    }

    prefs.set(STORAGE_KEY, modelUrl);

    const confidence    = parseFloat(this.confidenceInput.value) || 0.25;
    const overlap       = parseFloat(this.overlapSelect.value) || 0;
    const geoEnabled    = this.geoFilterCheckbox?.checked ?? false;
    const geoThreshold  = geoEnabled ? (parseFloat(this.geoThresholdInput?.value) || 0.01) : 0;
    const coords        = this._getCoords();

    this.analyzeBtn.disabled = true;
    this.progressWrap.style.display = '';
    this.progressBar.style.width = '0%';

    try {
      if (!this.birdnet.loaded || this._loadedModelUrl !== modelUrl) {
        this.statusEl.textContent = 'Loading model…';
        const loadResult = await this.birdnet.load({
          modelUrl,
          onProgress: (msg: any, pct: any) => {
            this.statusEl.textContent = msg;
            this.progressBar.style.width = pct + '%';
          },
        });
        this._loadedModelUrl = modelUrl;
        this.onModelLoaded?.();
        this._setGeoFilterAvailable(!!loadResult.hasAreaModel);
        if (loadResult.hasAreaModel) {
          this.statusEl.textContent = 'Area model loaded ✓';
        }
      }

      // Apply geographic priors if coordinates are set and area model is available
      if (coords && this.birdnet.hasAreaModel) {
        this.statusEl.textContent = 'Applying location filter…';
        const geoResult = await this.birdnet.setLocation(coords.lat, coords.lon, {
          date: this._date() || undefined,
        });
        if (geoResult.ok) {
          const dateLabel = !geoResult.week ? 'whole year (no recording date)'
            : this._date() ? `recording date (week ${geoResult.week})`
            : `today (week ${geoResult.week})`;
          this.statusEl.textContent = `Location filter applied — ${dateLabel}`;
        }
      }

      this.statusEl.textContent = 'Analyzing…';
      this.progressBar.style.width = '0%';

      const analysedChannels = getChannelSelection();
      const channelData = selectedSamples(audioBuffer, analysedChannels);
      const allDetections = await this.birdnet.analyze(channelData, {
        sampleRate: audioBuffer.sampleRate,
        overlap,
        minConfidence: confidence,
        geoThreshold: coords ? geoThreshold : 0,
        onProgress: (pct: any) => { this.progressBar.style.width = pct + '%'; },
      });

      const detections = filterBySpeciesList(allDetections as any[], speciesList?.set ?? null);
      const dropped = allDetections.length - detections.length;
      const author = String(this.getAuthor?.() ?? this.authorInput?.value ?? '').trim();
      const mergeOverlapping = this.mergeCheckbox.checked;
      const modelVersion = this._getModelVersion();
      const channel = labelChannel(audioBuffer, analysedChannels);
      const newLabels = detections.map((det: any) => ({
        ...this.resolveLabel(det, audioBuffer),
        id: `bn_${Math.random().toString(36).slice(2, 10)}`,
        start: det.start,
        end: det.end,
        freqMin: 0,
        freqMax: audioBuffer.sampleRate / 2,
        fullBand: true,
        color: DETECTION_COLOR,
        confidence: det.confidence,
        origin: 'BirdNET',
        author: author || '',
        aiSuggested: { model: 'BirdNET', version: modelVersion, confidence: det.confidence },
        ...(channel !== undefined ? { channel } : {}),
      }));

      const labelsToAdd = mergeOverlapping ? mergeOverlappingLabels(newLabels) : newLabels;
      // what makes a run: same model + parameters = same run (see aw_catalog::runs)
      const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
      const runMeta = {
        model: `BirdNET web ${modelVersion || ''}`.trim(),
        paramsJson: JSON.stringify({
          minConfidence: r4(confidence), overlap: r4(overlap),
          geo: coords && geoEnabled && this.birdnet.hasAreaModel ? r4(geoThreshold) : null,
          ...(speciesList ? { speciesList: speciesList.name, species: speciesKey(speciesList.set) } : {}),
          ...(this._loadedModelUrl ? { modelDir: String(this._loadedModelUrl).split('/').filter(Boolean).pop() } : {}),
          ...(mergeOverlapping ? { merge: true } : {}),
          ...(channel !== undefined ? { channel } : {}),
        }),
      };
      await this.onResults(labelsToAdd, recordingId, runMeta);
      this.statusEl.textContent = `Done — ${labelsToAdd.length} detection${labelsToAdd.length === 1 ? '' : 's'} added`
        + (speciesList && dropped ? ` · ${dropped} outside “${speciesList.name}” skipped.` : '.');
      return true;
    } catch (err) {
      this.statusEl.textContent = `Error: ${(err as any)?.message || String(err)}`;
      this.birdnet.dispose();
      return false;
    } finally {
      this.analyzeBtn.disabled = false;
    }
  }

  dispose() {
    this._modal?.dispose();
  }
}
