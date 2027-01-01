// ═══════════════════════════════════════════════════════════════════════
// BirdNETPlayer.ts - Public API for the BirdNET Audio Player module
//
// Package entries: src/index.ts (everything) and src/core.ts (player only).
//
// Usage:
//   import { BirdNETPlayer } from 'signavis';
//   const player = new BirdNETPlayer(document.getElementById('root'));
//   await player.ready;
//   await player.loadUrl('https://example.com/audio.wav');
//   player.play();
// ═══════════════════════════════════════════════════════════════════════

import { effectiveColorScheme } from '../domain/dsp/DspSettings.ts';
import { DEFAULT_WAVEFORM_DISPLAY, type WaveformDisplay } from '../domain/waveformScale.ts';
import { keyScope } from '../shared/keymap.ts';
import { vendorUrl } from '../infrastructure/tauri/runtime.ts';
import { labelPlaybackBand } from '../domain/labelBand.ts';
import { createPlayerHTML, DEFAULT_OPTIONS } from '../ui/template.ts';
import { DEFAULT_SAMPLE_RATE } from '../shared/constants.ts';
import { clamp } from '../shared/utils.ts';
import { PlayerState } from './PlayerState.ts';
import { AnnotationLayer, SpectrogramLabelLayer, colorForName, parseColorToRgb } from '../domain/annotations.ts';
import { assignLabelColors } from '../domain/labelColors.ts';
import { UndoStack } from '../domain/undoStack.ts';
import { computeSnapPatch } from './snapPatch.ts';
import type { SnapPatch } from '../domain/snapToCall.ts';
import { parseHostSpectrogramSettings, type HostSpectrogramSettings } from '../domain/dsp/hostSpectrogramSettings.ts';

import type { AnnotationEntry, SpectrogramLabelEntry } from '../shared/events.ts';
import { EventBus } from '../shared/EventBus.ts';
import type { LinkedLabel } from '../shared/label.types.ts';
import { normalizeLabelStrings } from '../shared/labelNormalize.ts';
import { setOverlayContent } from '../ui/loadingOverlay.ts';
import type { PlayerFeature, OptionFeatureFactory } from './playerFeature.ts';
import { labelProps } from '../domain/labelFields.ts';

export type { LinkedLabel };

export interface PlaySegmentOptions {
    loop?: boolean;
    labelId?: string;
}

export interface LabelSuggestionItem {
    name: string;
    color?: string;
    scientificName?: string;
    detail?: string;
    /** Structured fields from the species search provider (group, count, matchedAlt, code, local, …). */
    [k: string]: unknown;
}

export type PlayerEventName =
    | 'ready' | 'transportstatechange' | 'play' | 'pause' | 'finish' | 'seek'
    | 'labelfocus' | 'labelsync' | 'labelrestore' | 'undochange' | 'labeltaxonomyapply'
    | 'annotationcreate' | 'annotationupdate' | 'annotationremove' | 'annotationpreview'
    | 'spectrogramlabelcreate' | 'spectrogramlabelupdate' | 'spectrogramlabelremove' | 'spectrogramlabelpreview' | 'spectrogramlabeladopt' | 'spectrogramlabeldrawn'
    | 'stampmodechange' | 'snapmodechange' | 'speciesbarchange' | 'viewresize' | 'viewportchange'
    | string;

export type AnnotationInput = Partial<AnnotationEntry> & { start: number; end: number };
export type SpectrogramLabelInput = Partial<SpectrogramLabelEntry> & { start: number; end: number };

const WAVESURFER_CDN = 'https://unpkg.com/wavesurfer.js@7/dist/wavesurfer.esm.js';
const WAVESURFER_URL = () => vendorUrl('wavesurfer/wavesurfer.esm.js', WAVESURFER_CDN);













const DEFAULT_LABEL_TAXONOMY = [
    { name: 'Bird Call', color: '#0ea5e9', shortcut: '1' },
    { name: 'Song', color: '#22c55e', shortcut: '2' },
    { name: 'Chirp', color: '#f59e0b', shortcut: '3' },
    { name: 'Noise', color: '#ef4444', shortcut: '4' },
];

export { DEFAULT_OPTIONS };
import { isoClockTime, type RecordingStart } from '../domain/recordingTime.ts';
import type { LiveRecorder, LiveRecorderOptions, LiveRecording } from '../infrastructure/audio/LiveRecorder.ts';
import type { LiveSpectrogramView } from '../ui/components/live-view/live-spectrogram-view.ts';
import { liveRecordingSupported } from '../infrastructure/audio/liveSupport.ts';
import { setChannelSelection, getChannelSelection, effectiveSelection, toChannelSelection, toChannelOption, type ChannelOption } from '../shared/channels.ts';

export interface StartRecordingOptions extends LiveRecorderOptions {
    /** Load the recording into the player when it stops (default true). */
    loadWhenDone?: boolean;
    /** Seconds across the live view (default 20). */
    spanSeconds?: number;
}

/** Copy of `tags` without empty values. */
function cleanTags(tags: Record<string, string> | null | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(tags || {})) if (k && v) out[k] = String(v);
    return out;
}

export class BirdNETPlayer {
    container: any;
    options: Record<string, any>;
    _state: any;
    _events: EventBus;
    annotations: AnnotationLayer;
    spectrogramLabels: SpectrogramLabelLayer;
    _linkedLabels: Map<string, LinkedLabel>;
    _isSyncingLabels: boolean;
    _lastUndoKey = '';
    _undoStack: UndoStack;
    _isRestoring: boolean;
    _labelLibrary: Map<string, number>;
    _labelSuggestionProvider: ((q: string, limit: number) => (string | LabelSuggestionItem)[]) | null;
    _labelEditorSuggestionMode: 'merge' | 'custom-only';
    _labelPickerStyle: 'quick' | 'dialog' = 'dialog';
    _labelTaxonomy: Array<{ name: string; color?: string; shortcut?: string }>;
    _activeLabelId: string | null;
    _overviewTracksKey = '';
    _overviewMultiIds: string[] = [];
    _overviewEventsBound: HTMLElement | null = null;
    _globalKeyHandler: any;
    _onLabelFocus: ((e: Event) => void) | null;
    _backgroundSpecies: any;
    _speciesBarSelection: any;
    _templateTags: Record<string, string> = {};
    on: any;
    off: any;
    ready: any;
    root: any;
    WaveSurfer: any;
    _tagPresets: any;
    map: any;
    _stampBtn: any;
    _snapBtn: HTMLButtonElement | null = null;
    _zoomBoxBtn: HTMLButtonElement | null = null;
    /** Views before each zoom-box step (right-click in zoom-box mode goes back one). */
    _zoomBoxHistory: { pps: number; startTime: number; freqMin: number | null; freqMax: number | null }[] = [];
    target: any;
    _drawBtn: any;
    trim: any;
    /**
     * @param {HTMLElement} container - the DOM element to mount the player into
     * @param {Object}      [options]
     * @param {Object}      [options.WaveSurfer]     - pre-loaded WaveSurfer constructor
     * @param {boolean}     [options.showFileOpen]    - show Open button (default: true)
     * @param {boolean}     [options.showTransport]   - show transport controls (default: true)
     * @param {boolean}     [options.showTime]        - show time display (default: true)
     * @param {boolean}     [options.showVolume]      - show volume controls (default: true)
     * @param {boolean}     [options.showViewToggles] - show Follow/Loop/Fit/Reset (default: true)
     * @param {boolean}     [options.showZoom]        - show zoom slider (default: true)
     * @param {boolean}     [options.showFFTControls] - show FFT/Freq/Color selects (default: true)
     * @param {boolean}     [options.showDisplayGain] - show Floor/Ceil sliders (default: true)
     * @param {boolean}     [options.showStatusbar]   - show bottom status bar (default: true)
     * @param {boolean}     [options.showOverview]    - show overview navigator (default: true)
     * @param {boolean}     [options.showLabelOverview] - show the label section below the overview, with its tracks and table (default: true)
     * @param {number}      [options.labelTracksMaxHeight] - height in px above which the label tracks scroll (default: 0 = no limit)
     * @param {'both'|'waveform'|'spectrogram'} [options.viewMode] - visible analysis view(s) (default: both)
     * @param {'default'|'hero'} [options.transportStyle] - transport button style (default: default)
     * @param {number}      [options.spectrogramHeight] - initial spectrogram height in px (default: 2× waveform height)
     * @param {boolean}     [options.keyboardShortcuts] - react to document-level keyboard shortcuts (default: true)
     * @param {number}      [options.spectrogramCacheMaxBytes] - cap for the spectrogram cache of long recordings in OPFS, all recordings together (default: 1 GiB); 0 keeps it in memory only
     * @param {string}      [options.defaultPreset] - built-in DSP preset of a fresh player without favourite or saved settings, e.g. 'classicSmall' (default: classic)
     * @param {boolean}     [options.transportOverlay] - centered play overlay without toolbar height (default: false)
     * @param {boolean}     [options.showWaveformTimeline] - show bottom waveform timeline (default: true)
     * @param {'auto'|'on'|'off'} [options.compactToolbar] - responsive toolbar compaction mode (default: auto)
     * @param {number}      [options.followGuardLeftRatio] - left follow guard ratio (default: 0.1)
     * @param {number}      [options.followGuardRightRatio] - right follow guard ratio (default: 0.8)
     * @param {number}      [options.followTargetRatio] - playhead screen spot when following, from the left (default: 0.33)
     * @param {number}      [options.followCatchupDurationMs] - follow catchup tween duration (default: 240)
     * @param {number}      [options.followCatchupSeekDurationMs] - slower follow tween after manual seek (default: 360)
     * @param {number}      [options.smoothLerp] - smooth mode lerp factor (default: 0.18)
     * @param {number}      [options.smoothSeekLerp] - smooth mode lerp after manual seek (default: 0.08)
     * @param {number}      [options.smoothMinStepRatio] - smooth min step ratio (default: 0.03)
     * @param {number}      [options.smoothSeekMinStepRatio] - smooth min step ratio after seek (default: 0.008)
     * @param {number}      [options.smoothSeekFocusMs] - slow-follow window after manual seek (default: 1400)
     * @param {Array<{name: string, color?: string, shortcut?: string}>} [options.labelTaxonomy] - label taxonomy
     * @param {boolean}     [options.readOnly] - view/listen only: no drawing, editing or label hotkeys (default: false)
     * @param {boolean}     [options.normalize] - play normalized to -1 dBFS peak, max +40 dB (default: false)
     * @param {'mix'|'left'|'right'|number} [options.channel] - channel(s) of multichannel recordings shown
     *   and analysed: 'mix' (mean of all), 'left', 'right' or a 0-based index. Playback keeps all
     *   channels. Applies to every player on the page and is remembered (default: the last choice, else 'mix')
     * @param {string[]}    [options.toolbar] - toolbar controls to keep, all others are hidden:
     *   'open', 'transport' (= 'play' + 'seek'), 'play' (play/pause, stop),
     *   'seek' (jump to start/end, ±5 s), 'time', 'volume', 'listen' (listening mode),
     *   'ultrasound' ('listen' only while an ultrasonic recording is loaded), 'follow', 'loop', 'crosshair', 'fit',
     *   'reset', 'draw', 'stamp', 'snap', 'zoombox', 'zoom', 'settings' (default: all)
     * @param {boolean} [options.labelConfidence] - show each label's confidence next to its name
     * @param {boolean} [options.ultrasoundPrompt] - ask how to listen when an ultrasonic recording was
     *   loaded (default: true); the chip in the toolbar opens the same dialog. With false
     *   there is no dialog and the chip only says what was detected
     * @param {'boxes'|'focus'|'lanes'} [options.labelDisplay] - 'lanes' draws labels without frequency
     *   bounds as stacked strips along the top edge (the selected one also shades its time span);
     *   'focus' draws only the hovered or selected
     *   label on the spectrogram; the label tracks below show them all (default: boxes)
     * @param {number}      [options.labelDenseLanes] - with 'lanes': from this many stacked lanes, the
     *   unselected strips shrink to thin strokes and show their name only on hover (default: 5)
     * @param {number}      [options.labelDenseRows] - waveform: from this many stacked rows of label
     *   heads, the unselected ones shrink to thin strokes (default: 5)
     * @param {boolean}     [options.labelTable] - show the labels in a built-in, sortable table
     *   below the overview; clicking a row selects the label and moves the playhead to it (default: false)
     * @param {string[]}    [options.labelTableColumns] - columns the built-in table starts with, e.g.
     *   ['species', 'start', 'end', 'conf'] (default: the labeling app's set).
     *   Both need the full 'signavis' entry; with 'signavis/core' pass features: [labelTable({ columns })].
     * @param {boolean}     [options.playOnLabelClick] - clicking a label (on the spectrogram, the waveform,
     *   the overview or in the table) also plays it; selectLabel() from the host does not (default: false)
     * @param {boolean}     [options.autoFreqView] - zoom the frequency view to where the recording has
     *   content once its spectrogram is ready; false shows the full range (default: true).
     *   Change it later with setAutoFreqView().
     * @param {boolean}     [options.autoFreqToggle] - the Auto button of the frequency zoom switches
     *   autoFreqView on and off instead of fitting once, and the choice is remembered (default: false)
     * @param {HostSpectrogramSettings} [options.spectrogramSettings] - spectrogram settings the host app
     *   fixes, e.g. from its own settings page: { colorScheme, windowSize, overlapLevel, oversamplingLevel,
     *   scale, contrastRangeDb }. They apply over the start preset and the last-used settings; change
     *   them later with setSpectrogramSettings().
     * @param {PlayerFeature[]} [options.features] - optional building blocks to install, e.g.
     *   [labelTable()] from 'signavis/label-table' (see playerFeature.ts)
     */
    constructor(container: HTMLElement, options: { labelTaxonomy?: any[]; WaveSurfer?: any; onDspCommand?: ((cmd: any) => void) | null; [k: string]: any } = {}) {
        if (!container) throw new Error('BirdNETPlayer: container element required');
        this.container = container;
        this.options = options as Record<string, any>;
        /** @type {PlayerState | null} */
        this._state = null;
        this._events = new EventBus();
        this.annotations = new AnnotationLayer();
        this.spectrogramLabels = new SpectrogramLabelLayer();
        this._linkedLabels = new Map();
        this._isSyncingLabels = false;
        this._undoStack = new UndoStack(100);
        this._isRestoring = false;  // true during undo/redo restore
        this._labelLibrary = new Map();
        this._labelSuggestionProvider = null;
        this._labelEditorSuggestionMode = 'merge';
        this._labelTaxonomy = this._normalizeTaxonomy(options.labelTaxonomy || DEFAULT_LABEL_TAXONOMY);
        this._activeLabelId = null;
        this._globalKeyHandler = null;
        this._onLabelFocus = null;
        /** @type {Array<{ name: string, scientificName?: string }>} */
        this._backgroundSpecies = [];
        /** @type {{ name: string, color: string, scientificName: string } | null} */
        this._speciesBarSelection = null;
        this._templateTags = {};

        // Public API keeps the CustomEvent-style signature (e.detail.xxx) for
        // backward compat with external consumers and demo code.
        this.on = (event: string, callback: (e: { detail: unknown }) => void, options?: AddEventListenerOptions) =>
            this._events.on(event, (detail) => callback({ detail }), options);

        this.off = (event: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions) =>
            this._events.off(event, listener, options);

        this.ready = this._init();
    }

    // ── Initialization ──────────────────────────────────────────────

    async _init() {
        // 1. Inject player DOM (pass options for section visibility)
        this.container.innerHTML = createPlayerHTML(this.options);
        this._stopTranslation = this._loadTranslation(this.options.locale);
        this.root = /** @type {HTMLElement} */ (this.container.querySelector('.daw-shell'));

        // 2. Resolve WaveSurfer (option → global → CDN import)
        const WaveSurfer = this.options.WaveSurfer
            || (window as any).WaveSurfer
            || (await import(/* @vite-ignore */ WAVESURFER_URL())).default;

        // 3. Create internal state machine — wire DSP undo into the shared stack
        this._state = new PlayerState(
            this.root,
            WaveSurfer,
            (event, detail) => this._emit(event, detail),
            {
                ...this.options,
                onDspCommand: (cmd: any) => {
                    this._undoStack.record(cmd as any);
                    this._emit('undochange', {
                        canUndo: this._undoStack.canUndo,
                        canRedo: this._undoStack.canRedo,
                    });
                },
            },
        );
        this.annotations.attach(this);
        this.spectrogramLabels.attach(this);
        this._bindLinkedLabelSync();
        this._bindGlobalHotkeys();
        this._injectAnnotationToolbar();
        if (this.options.readOnly) this.setReadOnly(true);
        if (Array.isArray(this.options.toolbar)) this._applyToolbarAllowList(this.options.toolbar);
        if (this.options.labelDisplay === 'focus') this.root?.classList.add('label-display-focus');
        if (this.options.labelDisplay === 'lanes') this.root?.classList.add('label-display-lanes');
        this._installFeatures();
        if (this.options.normalize) this.setNormalize(true);
        if (this.options.channel !== undefined) {
            try { this.setChannel(this.options.channel); } catch (err) { console.warn(err); }
        }
        // Note: stampmodechange is now handled inside _bindLinkedLabelSync()
        // via a direct listener on this.spectrogramLabels (no longer needs
        // routing through the player event bus first).
        this._emit('ready', { phase: 'init' });
        return this;
    }

    _stopTranslation: () => void = () => {};

    _emit(event: string, detail: unknown = {}): void {
        this._events.emit(event, detail);
    }

    // ── Public API ──────────────────────────────────────────────────

    /**
     * Enable the "Table" tab next to "Tracks" below the overview and return its host element
     * (the app renders its own table into it). Returns null when the overview is not built.
     */
    enableLabelTable(): HTMLElement | null { return this._state?._enableLabelTable?.() ?? null; }

    /** Toolbar area in the tab strip (right side, visible while the table view is active). */
    getLabelTableTools(): HTMLElement | null { return this._state?.d?.overviewLabelTools ?? null; }

    getLabelView(): 'tracks' | 'table' { return this._state?._labelView ?? 'tracks'; }
    isLabelViewCollapsed(): boolean { return !!this._state?.d?.overviewLabelSection?.classList.contains('collapsed'); }
    setLabelView(view: 'tracks' | 'table') { this._state?._setLabelView?.(view); }

    /** Time range (s) currently visible in the main view, or null before audio is loaded. */
    getVisibleTimeRange(): { start: number; end: number } | null {
        const s = this._state;
        const dur = s?.audioBuffer?.duration || 0;
        const pps = s?.pixelsPerSecond || 0;
        const w = s?.d?.canvasWrapper;
        if (!dur || !pps || !w) return null;
        const start = Math.max(0, w.scrollLeft / pps);
        return { start, end: Math.min(dur, start + w.clientWidth / pps) };
    }

    /**
     * Show the spectrogram loading overlay with a custom message.
     * Useful for displaying feedback during network fetches before DSP starts.
     * Call hideLoadingOverlay() to dismiss it.
     * @param {string} [text]
     * @param {{ detail?: string, progress?: number | null }} [opts]
     *   detail: secondary line (e.g. "2.1 / 6.4 MB · 1.2 MB/s");
     *   progress: 0..1 for a determinate bar, null for an indeterminate bar, omitted for no bar.
     */
    showLoadingOverlay(text = 'Loading…', opts: { detail?: string; progress?: number | null } = {}) {
        const overlay = this._state?.d?.recomputingOverlay;
        if (!overlay) return;
        setOverlayContent(overlay, text, opts);
        overlay.hidden = false;
    }

    /** Hide the loading overlay that was shown via showLoadingOverlay(). */
    hideLoadingOverlay() {
        const overlay = this._state?.d?.recomputingOverlay;
        if (overlay) overlay.hidden = true;
    }

    /**
     * Load audio from a URL (http, blob:, data: URLs all supported).
     * @param {string} url
     * @param {string|null} [localPath] - file path behind the URL (desktop app);
     *   lets long WAV files use the native spectrogram pyramid
     * @returns {Promise<void>}
     */
    async loadUrl(url: string, localPath: string | null = null) {
        const before = this._unloads;
        await this.ready;
        if (before !== this._unloads) return;
        return this._state?.loadUrl(url, localPath);
    }

    /**
     * Load audio from a File object (e.g. from an <input type="file">).
     * @param {File} file
     * @returns {Promise<void>}
     */
    async loadFile(file: File) {
        const before = this._unloads;
        await this.ready;
        if (before !== this._unloads) return;
        return this._state?.loadFile(file);
    }

    /** Show no recording; as before the first one. */
    unload(): void { this._unloads++; this._state?.unload(); }
    /** A load asked for before must not start after it. */
    _unloads = 0;

    /** Current playback time in seconds */
    get currentTime() {
        return this._state?._getCurrentTime() || 0;
    }

    /** Duration of loaded audio in seconds */
    get duration() {
        return this._state?.audioBuffer?.duration || 0;
    }

    play()            { this._state?.wavesurfer?.play(); }
    pause()           { this._state?.wavesurfer?.pause(); }
    stop()            { this._state?._stopPlayback(); }
    togglePlayPause() { this._state?._togglePlayPause(); }
    get isPlaying()   { return !!this._state?.wavesurfer?.isPlaying?.(); }

    /** Enable/disable the document-level keyboard shortcuts (Space, labels, …). */
    get keyboardEnabled() { return this._state?._keyboardEnabled !== false; }
    set keyboardEnabled(v: boolean) { if (this._state) this._state._keyboardEnabled = !!v; }

    /**
     * Slow playback down by `factor` (1–16) with the pitch dropping along, e.g. ×10
     * for bat recordings. Spectrogram, labels and playhead stay in recording time.
     */
    setTimeExpansion(factor: number) { this._state?._setTimeExpansion(factor); }
    get timeExpansion(): number { return this._state?._engine?.timeExpansion ?? 1; }

    /**
     * Listening mode for ultrasound: `{ kind: 'expansion', factor }`,
     * `{ kind: 'heterodyne', carrierHz }`, `{ kind: 'division', divisor, envelope }`
     * or `{ kind: 'pitch', factor }`. All but expansion play in real time;
     * emits 'listenmodechange' once active.
     */
    setListenMode(mode: any) { this._state?._setListenMode(mode); }
    get listenMode(): any { return this._state?._engine?.listenMode ?? { kind: 'expansion', factor: 1 }; }
    /** Ultrasound verdict for the loaded recording (also emitted as 'ultrasoundinfo'). */
    get ultrasoundInfo() { return this._state?.ultrasoundInfo ?? null; }

    /**
     * Play a time-bounded segment, optionally looping.
     * @param {number} startSec
     * @param {number} endSec
     * @param {PlaySegmentOptions} [options]
     */
    playSegment(startSec: number, endSec: number, options?: PlaySegmentOptions) { this._state?.playSegment(startSec, endSec, options); }

    /**
     * Whether playing a label filters the sound to the label's frequency band (default on).
     * Off plays the plain segment.
     */
    labelBandpass = true;

    /**
     * Play a label's time range — bandpassed to its frequency range when `labelBandpass` is on
     * and the label has one.
     */
    playLabelSegment(label: { start: number; end: number; freqMin?: number | null; freqMax?: number | null; fullBand?: boolean }, options?: PlaySegmentOptions) {
        const band = this.labelBandpass ? labelPlaybackBand(label) : null;
        if (band) this.playBandpassedSegment(label.start, label.end, band.lo, band.hi, options);
        else this.playSegment(label.start, label.end, options);
    }

    /**
     * Play a segment through a bandpass filter centered on the given frequency range.
     * @param {number} startSec
     * @param {number} endSec
     * @param {number} freqMinHz
     * @param {number} freqMaxHz
     * @param {PlaySegmentOptions} [options]
     */
    playBandpassedSegment(startSec: number, endSec: number, freqMinHz: number, freqMaxHz: number, options?: PlaySegmentOptions) {
        this._state?.playBandpassedSegment(startSec, endSec, freqMinHz, freqMaxHz, options);
    }

    /**
     * Add or update a single waveform annotation. Returns the annotation id.
     * @param {AnnotationInput} annotation
     * @returns {string} id
     */
    addAnnotation(annotation: Partial<LinkedLabel>) {
        const id = (annotation as any)?.id || `lbl_${Math.random().toString(36).slice(2, 10)}`;
        const existing = this._linkedLabels.get(id);
        const merged = this._normalizeLinkedLabel({
            ...existing,
            ...(annotation as any),
            id,
            label: (annotation as any)?.label ?? (annotation as any)?.species ?? existing?.label ?? 'Label',
        });
        this._linkedLabels.set(id, merged);
        this._syncLinkedLabelsToLayers();
        return id;
    }
    /**
     * Replace all waveform annotations at once.
     * @param {AnnotationInput[]} annotations
     */
    setAnnotations(annotations: Partial<LinkedLabel>[]) {
        const next = new Map<string, LinkedLabel>();
        const colors = this._planColors(annotations);
        for (const ann of annotations || []) {
            const id = (ann as any)?.id || `lbl_${Math.random().toString(36).slice(2, 10)}`;
            const existing = this._linkedLabels.get(id);
            next.set(id, this._normalizeLinkedLabel({
                ...existing,
                ...(ann as any),
                ...this._plannedColor(colors, ann),
                id,
                label: (ann as any)?.label ?? (ann as any)?.species ?? existing?.label ?? 'Label',
            }));
        }
        this._linkedLabels = next;
        this._syncLinkedLabelsToLayers();
    }
    /** Colours for a whole set of labels without one: rows and simultaneous labels differ. */
    _planColors(labels: Partial<LinkedLabel>[] | null | undefined): Map<string, string> {
        return assignLabelColors((labels || []).map((l: any) => ({
            label: l?.label ?? l?.species, origin: l?.origin, color: l?.color, start: l?.start, end: l?.end,
        })));
    }

    /** The planned colour of a label without one; it replaces the colour its id had before. */
    _plannedColor(plan: Map<string, string>, label: any): { color?: string } {
        if (label?.color) return {};
        const color = plan.get(String(label?.label ?? label?.species ?? '').trim().toLowerCase());
        return color ? { color } : {};
    }

    clearAnnotations() {
        this._linkedLabels.clear();
        this._syncLinkedLabelsToLayers();
    }
    /** @returns {string} Tab-separated Raven selection table */
    exportAnnotationsRaven() {
        return this.annotations.exportRavenFormat(this._toAnnotationList());
    }

    /** Linear dB patch of the loaded audio around `time` (± halfWidth s) for Snap to call. */
    computeSnapPatch(time: number, halfWidth: number): SnapPatch | null {
        const audio = this._state?.audioBuffer;
        return audio ? computeSnapPatch(audio, time, halfWidth) : null;
    }

    /**
     * Add or update a single spectrogram label. Returns the label id.
     * @param {SpectrogramLabelInput} label
     * @returns {string} id
     */
    addSpectrogramLabel(label: Partial<LinkedLabel>) {
        const id = (label as any)?.id || `lbl_${Math.random().toString(36).slice(2, 10)}`;
        const existing = this._linkedLabels.get(id);
        const merged = this._normalizeLinkedLabel({
            ...existing,
            ...(label as any),
            id,
            species: (label as any)?.species ?? (label as any)?.label ?? existing?.species ?? '',
            label: (label as any)?.label ?? existing?.label ?? (label as any)?.species ?? 'Label',
        });
        this._linkedLabels.set(id, merged);
        this._syncLinkedLabelsToLayers();
        return id;
    }
    /**
     * Replace all spectrogram labels at once.
     * @param {SpectrogramLabelInput[]} labels
     */
    setSpectrogramLabels(labels: Partial<LinkedLabel>[]) {
        const next = new Map<string, LinkedLabel>();
        const colors = this._planColors(labels);
        for (const lbl of labels || []) {
            const id = (lbl as any)?.id || `lbl_${Math.random().toString(36).slice(2, 10)}`;
            const existing = this._linkedLabels.get(id);
            next.set(id, this._normalizeLinkedLabel({
                ...existing,
                ...(lbl as any),
                ...this._plannedColor(colors, lbl),
                id,
                species: (lbl as any)?.species ?? (lbl as any)?.label ?? existing?.species ?? '',
                label: (lbl as any)?.label ?? existing?.label ?? (lbl as any)?.species ?? 'Label',
            }));
        }
        this._linkedLabels = next;
        this._syncLinkedLabelsToLayers();
    }
    clearSpectrogramLabels() {
        this._linkedLabels.clear();
        this._backgroundSpecies = [];
        this.setSpeciesBar('', { tags: null });
        this._syncLinkedLabelsToLayers();
    }
    /**
     * Rename an existing label by id. Returns false if the id is not found.
     * @param {string} id
     * @param {string} name
     * @returns {boolean}
     */
    renameLabel(id: string, name: string) {
        const key = String(id || '').trim();
        const value = String(name || '').trim();
        if (!key || !value) return false;
        const current = this._linkedLabels.get(key);
        if (!current) return false;
        this._linkedLabels.set(key, this._normalizeLinkedLabel({
            ...current,
            id: key,
            label: value,
            species: value,
        }));
        this._syncLinkedLabelsToLayers();
        return true;
    }
    /**
     * Return label names from the internal usage library, ranked by frequency.
     * @param {string} [prefix]
     * @param {number} [limit]
     * @returns {string[]}
     */
    getLabelSuggestions(prefix = '', limit = 10) {
        const q = String(prefix || '').trim().toLowerCase();
        const ranked = Array.from(this._labelLibrary.entries())
            .filter(([name]) => !q || name.toLowerCase().includes(q))
            .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
            .slice(0, Math.max(1, limit))
            .map(([name]) => name);
        return ranked;
    }
    /**
     * Register a custom suggestion provider called when the label editor is open.
     * @param {((query: string, limit: number) => (string | LabelSuggestionItem)[]) | null} provider
     */
    setLabelSuggestionProvider(provider = null) {
        this._labelSuggestionProvider = typeof provider === 'function' ? provider : null;
    }
    /**
     * @param {'merge'|'custom-only'} [mode]
     */
    setLabelEditorSuggestionMode(mode = 'merge') {
        const m = String(mode || '').trim().toLowerCase();
        this._labelEditorSuggestionMode = (m === 'custom-only') ? 'custom-only' : 'merge';
    }
    /** 'quick': a new box gets the quick picker beside it (Lite, mockup M1); 'dialog': the label editor. */
    /** Draw labels as time spans (whole band) instead of boxes. */
    setDrawTimeOnly(on: boolean) { this.spectrogramLabels.drawTimeOnly = !!on; }
    getDrawTimeOnly(): boolean { return this.spectrogramLabels.drawTimeOnly; }
    setLabelPickerStyle(style: 'quick' | 'dialog' = 'dialog') { this._labelPickerStyle = style === 'quick' ? 'quick' : 'dialog'; }
    getLabelPickerStyle(): 'quick' | 'dialog' { return this._labelPickerStyle || 'dialog'; }
    getLabelEditorSuggestionMode() {
        return this._labelEditorSuggestionMode || 'merge';
    }
    /**
     * Invoke the registered suggestion provider and return normalized results.
     * @param {string} [query]
     * @param {number} [limit]
     * @returns {LabelSuggestionItem[]}
     */
    getLabelEditorSuggestions(query = '', limit = 12) {
        if (!this._labelSuggestionProvider) return [];
        try {
            const out = this._labelSuggestionProvider(String(query || ''), Math.max(1, Number(limit) || 12));
            if (!Array.isArray(out)) return [];
            const mapped = out
                .map((item) => {
                    if (typeof item === 'string') {
                        const name = item.trim();
                        return name ? { name } : null;
                    }
                    const name = String(item?.name || '').trim();
                    if (!name) return null;
                    const color = String(item?.color || '').trim();
                    const scientificName = String(item?.scientificName || '').trim();
                    const detail = String(item?.detail || '').trim();
                    return {
                        ...item,
                        name,
                        color: color || '',
                        scientificName: scientificName || '',
                        detail: detail || '',
                    };
                })
                .filter((x) => x !== null);
            return /** @type {LabelSuggestionItem[]} */ (/** @type {unknown} */ (mapped));
        } catch {
            return [];
        }
    }
    /** @returns {Array<{name: string, color: string, shortcut: string}>} */
    getLabelTaxonomy() {
        return this._labelTaxonomy.map((item) => ({ ...item }));
    }

    /**
     * @param {Array<{name: string, color?: string, shortcut?: string}>} [taxonomy]
     */
    setLabelTaxonomy(taxonomy = []) {
        this._labelTaxonomy = this._normalizeTaxonomy(taxonomy);
        this._syncLinkedLabelsToLayers();
    }

    /**
     * Override or extend the tag presets shown in the label editor dialog.
     * Each entry: { key, label, options: string[] }
     * @param {Array<{ key: string, label?: string, options: string[] }>} presets
     */
    setTagPresets(presets: Array<{ key: string; label?: string; options: string[] }>) {
        this._tagPresets = (presets || []).map((p: any) => ({
            key: String(p.key || ''),
            label: String(p.label || p.key || ''),
            options: Array.isArray(p.options) ? p.options.map(String) : [],
        })).filter((p: any) => p.key);
    }
    /** @returns {Array<{key: string, label: string, options: string[]}> | null} */
    getTagPresets() {
        return this._tagPresets ? this._tagPresets.map((p: any) => ({ ...p, options: p.options.slice() })) : null;
    }

    /**
     * Apply a taxonomy entry to an existing label by shortcut key or array index.
     * @param {string} id
     * @param {number | string} shortcutOrIndex
     * @returns {boolean}
     */
    applyTaxonomyToLabel(id: string, shortcutOrIndex: number | string) {
        const key = String(id || '').trim();
        const current = this._linkedLabels.get(key);
        if (!current) return false;

        const index = typeof shortcutOrIndex === 'number'
            ? shortcutOrIndex
            : this._labelTaxonomy.findIndex((t) => t.shortcut === String(shortcutOrIndex));
        if (index < 0 || index >= this._labelTaxonomy.length) return false;
        const tax = this._labelTaxonomy[index];

        const next = this._normalizeLinkedLabel({
            ...current,
            id: key,
            label: tax.name,
            species: tax.name,
            color: tax.color || current.color,
        });
        this._linkedLabels.set(key, next);
        this._activeLabelId = key;
        this._syncLinkedLabelsToLayers();
        this._emit('labeltaxonomyapply', { id: key, taxonomy: { ...tax } });
        return true;
    }
    /**
     * Inject a pre-computed spectrogram as raw data (Float32Array or base64-encoded).
     * The player applies its own colorization pipeline (contrast, color map).
     *
     * @param {Float32Array|ArrayBuffer|string} data - spectrogram values.
     *   If string, decoded as base64 → Float32 (little-endian).
     * @param {number} nFrames - number of time frames
     * @param {number} nMels   - number of frequency bins
     * @param {Object} [options]
     * @param {string} [options.mode='mel'] - 'mel'|'linear' (affects freq axis labels)
     * @param {number} [options.sampleRate]   - sample rate for freq labels (default: from audio)
     */
    async setSpectrogramData(data: Float32Array | ArrayBuffer | string, nFrames: number, nMels: number, options: Record<string, unknown> = {}) {
        await this.ready;
        return this._state?._spectro.setExternalData(data, nFrames, nMels, options);
    }

    /**
     * Inject a pre-rendered spectrogram image (bypasses all DSP + colorization).
     *
     * @param {string|HTMLImageElement|HTMLCanvasElement} image - base64 data-URL,
     *   regular URL, or an already-loaded Image/Canvas element.
     * @param {Object} [options]
     * @param {number}   [options.sampleRate]  - sample rate for frequency axis labels
     * @param {number[]} [options.freqRange]   - [fMin, fMax] in Hz the image covers
     * @param {string}   [options.freqScale]   - frequency axis mapping: 'linear' | 'mel' | 'log'
     */
    async setSpectrogramImage(image: string | HTMLImageElement | HTMLCanvasElement, options: Record<string, unknown> = {}) {
        await this.ready;
        return this._state?._spectro.setExternalImage(image, options);
    }

    /**
     * Clear any externally-injected spectrogram and re-enable auto-compute.
     */
    async clearExternalSpectrogram() {
        await this.ready;
        if (!this._state) return;
        this._state._spectro.clearExternalMode();
        this._state._spectro.setDspControlsEnabled(true);
        if (this._state.audioBuffer) this._state._regenerateSpectrogram();
    }

    /**
     * Update follow-mode / viewport config at runtime (same keys as constructor options).
     * @param {Partial<{followGuardLeftRatio: number, followGuardRightRatio: number, followTargetRatio: number,
     *   followCatchupDurationMs: number, followCatchupSeekDurationMs: number,
     *   smoothLerp: number, smoothSeekLerp: number, smoothMinStepRatio: number,
     *   smoothSeekMinStepRatio: number, smoothSeekFocusMs: number}>} [config]
     * @returns {object | null}
     */
    setPlaybackViewportConfig(config = {}) {
        return this._state?.updatePlaybackViewportConfig?.(config) || null;
    }

    /** @returns {object | null} */
    getPlaybackViewportConfig() {
        return this._state?.getPlaybackViewportConfig?.() || null;
    }

    /** Notify the player that its container was resized externally. */
    resize() {
        const s = this._state;
        if (!s) return;
        s._queueCompactToolbarLayoutRefresh?.();
        if (!s.audioBuffer) return;
        s._drawMainWaveform();
        s._drawOverviewWaveform();
        s._syncOverviewWindowToViewport();
        if (s._spectro.hasData) s._drawSpectrogram();
        s._emit('viewresize', {
            waveformHeight: s.waveformDisplayHeight,
            spectrogramHeight: s.spectrogramDisplayHeight,
        });
    }

    /** Tear down the player and free resources */
    destroy() {
        this._liveStartToken++;
        this._liveRecorder?.cancel();
        this._liveView?.detach();
        for (const teardown of this._featureTeardowns.splice(0).reverse()) {
            try { teardown(); } catch (e) { console.error('[signavis] feature teardown failed', e); }
        }
        this._features.clear();
        if (this._globalKeyHandler) {
            keyScope('label').removeEventListener('keydown', this._globalKeyHandler);
            this._globalKeyHandler = null;
        }
        if (this._onLabelFocus) {
            this.annotations.removeEventListener('labelfocus', this._onLabelFocus);
            this.spectrogramLabels.removeEventListener('labelfocus', this._onLabelFocus);
            this._onLabelFocus = null;
        }
        this.annotations.detach();
        this.spectrogramLabels.detach();
        this._state?.dispose();
        this._state = null;
        this._stopTranslation();
        this.container.innerHTML = '';
    }

    _bindLinkedLabelSync() {
        // Helper: listen on a layer and re-emit to the public bus so external
        // consumers of player.on('annotationcreate', ...) still work unchanged.
        const fwd = (layer: EventTarget, event: string, handler: (ce: CustomEvent) => void) => {
            const cb = (e: Event) => {
                const ce = /** @type {CustomEvent} */ (e as CustomEvent);
                handler(ce);
                this._emit(event, ce.detail);
            };
            layer.addEventListener(event, cb as EventListener);
            // Store for cleanup in detach() if needed (layers call detach on their own)
        };

        // Forward raw layer DOM events onto the shared EventBus so all sources
        // (layers, overview segments, labels tab, external callers) go through
        // a single unified handler below.
        const onLabelFocus = (e: Event) => {
            const ce = /** @type {CustomEvent} */ (e as CustomEvent);
            this._emit('labelfocus', ce.detail);
        };
        this._onLabelFocus = onLabelFocus;
        this.annotations.addEventListener('labelfocus', onLabelFocus);
        this.spectrogramLabels.addEventListener('labelfocus', onLabelFocus);

        // Unified handler — fires for every source (layers, overview, list, external).
        this.on('labelfocus', (e: any) => {
            const id = String(e?.detail?.id || '').trim() || null;
            const interaction = e?.detail?.interaction;
            if (interaction === 'click' || interaction === 'ctrl-click') {
                this._activeLabelId = id;
                this.setSelectedOverviewSegment(id);
                this._playClickedLabel(e?.detail);
            } else {
                // Hover: only update when nothing is sticky-clicked yet, or when clearing.
                if (!this._activeLabelId || id === null) this._activeLabelId = id;
                this.setFocusedOverviewSegment(id);
            }
        });

        // A label selected while the tracks were hidden could not be scrolled to.
        this.on('labelviewchange', () => this._scrollOverviewToSelected());

        // End of a drag/resize on either layer: drop the live highlight on the mirrored label.
        const onPreviewEnd = () => {
            this.annotations.setLiveLinkedId(null);
            this.spectrogramLabels.setLiveLinkedId(null);
            this.annotations.render();
            this.spectrogramLabels.render();
        };
        this.annotations.addEventListener('previewend', onPreviewEnd);
        this.spectrogramLabels.addEventListener('previewend', onPreviewEnd);

        // Annotation layer events
        fwd(this.annotations, 'annotationpreview', (ce: CustomEvent) => this._previewFromLayer('annotation', (ce.detail as any).annotation));
        fwd(this.annotations, 'annotationcreate', (ce: CustomEvent) => this._upsertFromLayer('annotation', (ce.detail as any).annotation));
        fwd(this.annotations, 'annotationupdate', (ce: CustomEvent) => this._upsertFromLayer('annotation', (ce.detail as any).annotation));
        fwd(this.annotations, 'annotationremove', (ce: CustomEvent) => this._removeFromLinkedLabels((ce.detail as any).annotation));

        // Spectrogram label layer events
        fwd(this.spectrogramLabels, 'spectrogramlabelpreview', (ce: CustomEvent) => this._previewFromLayer('spectrogram', (ce.detail as any).label));
        fwd(this.spectrogramLabels, 'spectrogramlabelcreate', (ce: CustomEvent) => this._upsertFromLayer('spectrogram', (ce.detail as any).label));
        fwd(this.spectrogramLabels, 'spectrogramlabelupdate', (ce: CustomEvent) => this._upsertFromLayer('spectrogram', (ce.detail as any).label));
        fwd(this.spectrogramLabels, 'spectrogramlabelremove', (ce: CustomEvent) => this._removeFromLinkedLabels((ce.detail as any).label));
        fwd(this.spectrogramLabels, 'spectrogramlabelrefcalls', (ce: CustomEvent) => this._emit('spectrogramlabelrefcalls', ce.detail));
        fwd(this.spectrogramLabels, 'spectrogramlabeldrawn', () => { /* a host may take the box (handled) */ });
        fwd(this.spectrogramLabels, 'spectrogramlabeladopt', () => { /* handled by the app (copy into My labels) */ });

        // stampmodechange comes from SpectrogramLabelLayer
        this.spectrogramLabels.addEventListener('stampmodechange', (e: Event) => {
            const ce = /** @type {CustomEvent} */ (e as CustomEvent);
            const on = ce.detail?.active ?? false;
            if (this._stampBtn) this._stampBtn.classList.toggle('active', on);
            this.root?.classList.toggle('stamp-mode-active', on);
            if (!on) this.spectrogramLabels._stampAxisLock = false;
            this._emit('stampmodechange', ce.detail);
        });
        this.spectrogramLabels.addEventListener('snapmodechange', (e: Event) => {
            const on = (e as CustomEvent).detail?.active ?? false;
            this._snapBtn?.classList.toggle('active', on);
            this.root?.classList.toggle('snap-mode-active', on);
            this._emit('snapmodechange', (e as CustomEvent).detail);
        });
        this.spectrogramLabels.addEventListener('zoomboxmodechange', (e: Event) => {
            const on = (e as CustomEvent).detail?.active ?? false;
            this._zoomBoxBtn?.classList.toggle('active', on);
            this.root?.classList.toggle('zoombox-mode-active', on);
        });
        this.spectrogramLabels.addEventListener('zoomboxselect', (e: Event) => this._zoomToBox((e as CustomEvent).detail));
        this.spectrogramLabels.addEventListener('zoomboxback', () => this._zoomBoxBack());

        // Tag events forwarded from LabelEditorModal via the layer
        const fwdTag = (layer: EventTarget) => {
            for (const ev of ['tagcustomadd', 'tagcustomremove', 'tagcustomrename']) {
                layer.addEventListener(ev, (e: Event) => this._emit(ev, /** @type {CustomEvent} */ ((e as CustomEvent).detail)));
            }
        };
        fwdTag(this.annotations);
        fwdTag(this.spectrogramLabels);
    }

    _bindGlobalHotkeys() {
        this._globalKeyHandler = (event: KeyboardEvent) => {
            if (this._state?._keyboardEnabled === false || this._readOnly) return;
            const targetEl = event.target as Element | null;
            const tag = targetEl?.tagName?.toLowerCase?.() || '';
            const typing = tag === 'input' || tag === 'textarea' || (targetEl as HTMLElement)?.isContentEditable;
            if (typing) return;
            // Widgets with their own keyboard handling (e.g. the label table) opt out of the hotkeys
            if (targetEl?.closest?.('[data-aw-own-keys]')) return;
            const key = String((event as KeyboardEvent).key || '');
            const ctrl = (event as KeyboardEvent).ctrlKey || (event as KeyboardEvent).metaKey;

            // Ctrl+C — copy focused label
            if (ctrl && key === 'c' && this._activeLabelId) {
                event.preventDefault();
                this.spectrogramLabels?.copyLabel(this._activeLabelId);
                return;
            }
            // Ctrl+Z — undo
            if (ctrl && key === 'z') {
                event.preventDefault();
                this.undo();
                return;
            }
            // Ctrl+Y / Ctrl+Shift+Z — redo
            if (ctrl && (key === 'y' || (key === 'Z' && event.shiftKey))) {
                event.preventDefault();
                this.redo();
                return;
            }
            // Ctrl+V — paste at current playhead position
            if (ctrl && key === 'v') {
                event.preventDefault();
                const pasted = this.spectrogramLabels?.pasteLabel();
                if (pasted) this._emit?.('spectrogramlabelcreate', { label: { ...pasted } });
                return;
            }
            // Ctrl+D — toggle stamp mode
            if (ctrl && key === 'd') {
                event.preventDefault();
                if (this.spectrogramLabels?.stampMode) {
                    // turning off — use exitStampMode which cleans up ghost+axis lock
                    this.spectrogramLabels.exitStampMode();
                } else {
                    if (this.spectrogramLabels) {
                        this.spectrogramLabels.stampMode = true;
                        // Capture the currently hovered/focused label as stamp reference
                        if (this._activeLabelId) {
                            this.spectrogramLabels._stampRefLabelId = this._activeLabelId;
                        }
                        // mutual exclusion with draw and snap mode
                        this.spectrogramLabels.exitSnapMode();
                        this.spectrogramLabels.drawMode = false;
                        this.root?.classList.remove('draw-mode-active');
                        if (this._drawBtn) this._drawBtn.classList.remove('active');
                    }
                    this.root?.classList.add('stamp-mode-active');
                    if (this._stampBtn) this._stampBtn.classList.add('active');
                }
                return;
            }

            if (!this._activeLabelId) return;

            // X deletes focused label — but only when NOT in stamp mode or grab
            // (in those modes, X is used for Blender-style axis constraint)
            const inAxisMode = this.spectrogramLabels?.stampMode
                || this.spectrogramLabels?._grabbing
                || this.spectrogramLabels?._editing;
            if (key === 'Delete' || key === 'Backspace' || (key === 'x' && !inAxisMode)) {
                event.preventDefault();
                const id = this._activeLabelId;
                // Try spectrogram labels first, then waveform annotations
                const sLabel = this.spectrogramLabels?.labels?.find((l: any) => l.id === id);
                if (sLabel) {
                    if (sLabel.readonly || this.spectrogramLabels?._lockedIds?.has(id)) return;
                    this.spectrogramLabels.remove(id);
                    this.spectrogramLabels.dispatchEvent(new CustomEvent('spectrogramlabelremove', { detail: { label: { ...sLabel } } }));
                } else {
                    const ann = this.annotations?.annotations?.find((a: any) => a.id === id);
                    if (ann) {
                        if (ann.readonly || this.annotations?._lockedIds?.has(id)) return;
                        this.annotations.remove(id);
                        this.annotations.dispatchEvent(new CustomEvent('annotationremove', { detail: { annotation: { ...ann } } }));
                    }
                }
                this._activeLabelId = null;
                return;
            }
            if (key === 'g') {
                event.preventDefault();
                // Try spectrogram labels first, then waveform annotations
                const sLabel = this.spectrogramLabels?.labels?.find((l: any) => l.id === this._activeLabelId);
                if (sLabel) {
                    this.spectrogramLabels.startGrab(this._activeLabelId);
                } else {
                    this.annotations?.startGrab(this._activeLabelId);
                }
                return;
            }
            if (!/^[1-9]$/.test(key)) return;
            const idx = Number(key) - 1;
            if (idx >= this._labelTaxonomy.length) return;
            event.preventDefault();
            const activeId = this._activeLabelId;
            const activeSLabel = this.spectrogramLabels?.labels?.find((l: any) => l.id === activeId);
            const activeAnn = !activeSLabel && this.annotations?.annotations?.find((a: any) => a.id === activeId);
            const isLockedActive = activeSLabel
                ? (activeSLabel.readonly || this.spectrogramLabels?._lockedIds?.has(activeId))
                : (activeAnn?.readonly || this.annotations?._lockedIds?.has(activeId));
            if (isLockedActive) return;
            this.applyTaxonomyToLabel(activeId, idx);
        };
        keyScope('label').addEventListener('keydown', this._globalKeyHandler);
    }

    // ── Read-only mode ──────────────────────────────────────────────

    _readOnly = false;

    /**
     * View/listen only: hides Draw/Stamp/Snap, blocks drawing (incl. Shift+drag), moving and resizing
     * labels and the label hotkeys. Zoom, magnifier, playback and seeking stay available.
     */
    setReadOnly(on: boolean) {
        this._readOnly = on;
        for (const layer of [this.spectrogramLabels, this.annotations] as any[]) {
            if (!layer) continue;
            layer.drawMode = on ? false : layer === this.spectrogramLabels;
            layer.exitStampMode?.();
            layer.exitSnapMode?.();
            layer.render?.();  // regions re-read the read-only state (no handles, no drag)
        }
        for (const b of [this._drawBtn, this._stampBtn, this._snapBtn]) if (b) b.hidden = on;
        this._drawBtn?.classList.toggle('active', !on);
        this.root?.classList.toggle('draw-mode-active', !on);
        this.root?.classList.toggle('read-only', on);
    }

    get readOnly() { return this._readOnly; }

    /** Normalized playback (peak -> -1 dBFS, max +40 dB), per loaded file. Also toggled by the "Norm" button. */
    setNormalize(on: boolean) { this._state?._setNormalize(on); }

    /**
     * Channel(s) shown and analysed: 'mix', 'left', 'right' or a 0-based index. Applies to every
     * player on the page. A channel the recording lacks falls back to the mix. Fires 'channelselectionchange'.
     */
    /**
     * Sets the spectrogram settings the host app fixes (see options.spectrogramSettings),
     * replacing the previous ones; null clears them. A loaded recording is drawn again
     * when they changed, unless `redraw` is false (a new file is about to load). Throws a TypeError on an unknown setting or value.
     */
    setSpectrogramSettings(settings: HostSpectrogramSettings | null, { redraw = true }: { redraw?: boolean } = {}) {
        parseHostSpectrogramSettings(settings);
        this.options.spectrogramSettings = settings;
        this._state?.setSpectrogramSettings(settings, { redraw });
    }

    /** The dictionary loads only for a language other than English. */
    private _loadTranslation(locale: unknown): () => void {
        const tag = typeof locale === 'string' ? locale.toLowerCase() : '';
        if (!tag || tag.startsWith('en')) return () => {};
        let stop: (() => void) | null = null;
        let stopped = false;
        import('../ui/playerI18n.ts')
            .then(({ installPlayerTranslation }) => {
                if (!stopped) stop = installPlayerTranslation(this.container, locale);
            })
            .catch((err) => console.error('SignaVis: translation failed to load', err));
        return () => { stopped = true; stop?.(); };
    }

    /** Whether recordings are fitted now: the option, setAutoFreqView() or the user's switch (autoFreqToggle). */
    get autoFreqView(): boolean {
        return this._state?.autoFreqView ?? this.options.autoFreqView !== false;
    }

    /** See options.autoFreqView; applies to the loaded recording at once. */
    setAutoFreqView(on: boolean) {
        this.options.autoFreqView = !!on;
        this._state?.setAutoFreqView(!!on);
    }

    setChannel(channel: ChannelOption) {
        const sel = toChannelSelection(channel);
        if (!sel) throw new Error(`setChannel: expected 'mix', 'left', 'right' or a channel index, got ${JSON.stringify(channel)}`);
        setChannelSelection(sel);
    }

    /**
     * The chosen channel (`channel`: 'mix' or a 0-based index), the one applied to the loaded
     * recording (`effective`) and its channel count (`channels`, 0 before a recording is loaded).
     */
    getChannel(): { channel: 'mix' | number; effective: 'mix' | number; channels: number } {
        const sel = getChannelSelection();
        const n = this._state?.channelCount ?? 0;
        return { channel: toChannelOption(sel), effective: toChannelOption(effectiveSelection(sel, Math.max(1, n))), channels: n };
    }

    get normalize() { return !!this._state?.normalize; }

    /**
     * When the loaded recording started, from AudioMoth / GUANO / BWF / WAV INFO
     * metadata or a date and time in the file name; null when unknown.
     * `ms` is the recorder's wall-clock time written as UTC, `tz` its offset in minutes.
     */
    get recordingStart(): RecordingStart | null { return this._state?.recordingStart ?? null; }

    /** Metadata chunks of the loaded file (GUANO, BWF, WAV INFO, AudioMoth, iXML), [] when none. */
    get fileMetadata() { return this._state?.fileMetadata ?? []; }

    /** Wall-clock time at `seconds` into the recording ("2023-05-12T19:00:03.000+01:00"), null when the start is unknown. */
    clockTimeAt(seconds: number): string | null {
        const start = this.recordingStart;
        return start ? isoClockTime(start, seconds) : null;
    }

    // ── Live recording ──────────────────────────────────────────────

    _liveRecorder: LiveRecorder | null = null;
    _liveView: LiveSpectrogramView | null = null;
    _liveLoading = false;
    /** Bumped by cancel/stop/destroy: a start still loading the recorder modules gives up. */
    _liveStartToken = 0;

    /** True when this browser can record from a microphone. */
    static get recordingSupported(): boolean { return liveRecordingSupported(); }

    get isRecording(): boolean { return !!this._liveRecorder?.recording; }

    /**
     * Records from the microphone; the spectrogram pane shows the sound as it
     * arrives. Emits 'recordingstart', then 'recordingcomplete' { file,
     * startedAt, duration, sampleRate, reason } (or 'recordingstop' { reason }
     * without a recording). Stops by itself after `maxSeconds` (default 300).
     * The WAV carries the start time, so `recordingStart` knows it after loading.
     */
    async startRecording(opts: StartRecordingOptions = {}): Promise<void> {
        if (this._liveRecorder || this._liveLoading) throw new Error('Already recording');
        const s = this._state;
        if (!s) throw new Error('Player not ready');
        this.pause();
        // Loaded on first use: hosts that never record don't download the recorder.
        this._liveLoading = true;
        const token = ++this._liveStartToken;
        let LiveRecorder: typeof import('../infrastructure/audio/LiveRecorder.ts').LiveRecorder;
        let LiveSpectrogramView: typeof import('../ui/components/live-view/live-spectrogram-view.ts').LiveSpectrogramView;
        try {
            [{ LiveRecorder }, { LiveSpectrogramView }] = await Promise.all([
                import('../infrastructure/audio/LiveRecorder.ts'),
                import('../ui/components/live-view/live-spectrogram-view.ts'),
            ]);
        } finally {
            this._liveLoading = false;
        }
        // Cancelled (or stopped, destroyed) while the modules loaded: never open the microphone.
        if (token !== this._liveStartToken) { this._emit('recordingstop', { reason: 'user' }); return; }
        const rec = new LiveRecorder(opts);
        this._liveRecorder = rec;
        const host = (s.d.spectrogramContainer && s._showSpectrogram ? s.d.spectrogramContainer : this.container) as HTMLElement;
        const view = new LiveSpectrogramView(host, {
            spanSeconds: opts.spanSeconds,
            getColorScheme: () => effectiveColorScheme(s.d, 'inferno'),
            getMaxFreq: () => parseFloat(s.d.maxFreqSelect?.value || '0') || 0,
        });
        view.addEventListener('stoprequest', () => { void this.stopRecording(); });
        let reason: 'user' | 'limit' | 'ended' = 'user';
        rec.addEventListener('stop', (e: Event) => { reason = (e as CustomEvent).detail?.reason ?? 'user'; });
        const finished = new Promise<LiveRecording | null>((resolve) => {
            rec.addEventListener('stop', () => resolve(rec.stop()), { once: true });
        });
        try {
            await rec.start();
        } catch (err) {
            this._liveRecorder = null;
            throw err;
        }
        this._liveView = view;
        view.attach(rec);
        this._emit('recordingstart', { sampleRate: rec.sampleRate, maxSeconds: rec.maxSeconds });
        void finished.then(async (recording) => {
            view.detach();
            if (this._liveView === view) this._liveView = null;
            if (this._liveRecorder === rec) this._liveRecorder = null;
            if (!recording) { this._emit('recordingstop', { reason }); return; }
            this._emit('recordingcomplete', { ...recording, reason });
            if (opts.loadWhenDone !== false) await this.loadFile(recording.file).catch(() => {});
        });
    }

    /** Stops the recording; resolves with it (null when nothing was recorded or none was running). */
    async stopRecording(): Promise<LiveRecording | null> {
        if (this._liveLoading) this._liveStartToken++;
        return this._liveRecorder ? this._liveRecorder.stop('user') : null;
    }

    /** Stops the recording and throws it away. */
    cancelRecording(): void {
        if (this._liveLoading) this._liveStartToken++;
        this._liveRecorder?.cancel();
    }

    /** Overview strip below the player: 'waveform' or a whole-file 'spectrogram'. */
    /** Show both analysis views, or only the waveform or the spectrogram. A hidden spectrogram is not computed. */
    setViewMode(mode: 'both' | 'waveform' | 'spectrogram') { this._state?._setViewMode(mode); }
    get viewMode(): 'both' | 'waveform' | 'spectrogram' { return this._state?._viewMode ?? 'both'; }
    setOverviewMode(mode: 'waveform' | 'spectrogram') { this._state?._setOverviewMode(mode); }

    get overviewMode(): 'waveform' | 'spectrogram' { return this._state?._overviewMode ?? 'waveform'; }

    /**
     * Amplitude view: `scale` 'linear' | 'db', `reference` 'peak' (fit to the loudest sample)
     * | 'full' (±1 / 0 dBFS), `dbRange` (dB from edge to centre), `rms` (RMS body), `band` 'full'
     * | 'visible' (filtered to the spectrogram's frequency range). Fields left
     * out keep their value; the choice is saved like the Settings → Waveform controls.
     */
    setWaveformDisplay(display: Partial<WaveformDisplay>) { this._state?._setWaveformDisplay(display); }
    get waveformDisplay(): WaveformDisplay { return { ...(this._state?._waveformDisplay ?? DEFAULT_WAVEFORM_DISPLAY) }; }

    // ── Features (optional building blocks, see playerFeature.ts) ───

    /**
     * Features a boolean option turns on, e.g. { labelTable: true }. Empty in
     * 'signavis/core'; the full 'signavis' entry fills it with every feature.
     */
    static optionFeatures: Record<string, OptionFeatureFactory> = {};

    _features = new Set<string>();
    _featureTeardowns: Array<() => void> = [];

    /** Install a feature now (after ready). Installing the same name again does nothing. */
    use(feature: PlayerFeature): this {
        if (this._features.has(feature.name)) return this;
        this._features.add(feature.name);
        let teardown;
        try {
            teardown = feature.install(this);
        } catch (err) {
            this._features.delete(feature.name);   // not installed: a later use() may retry
            throw err;
        }
        if (typeof teardown === 'function') this._featureTeardowns.push(teardown);
        return this;
    }

    /** True when a feature of that name is installed. */
    hasFeature(name: string): boolean { return this._features.has(name); }

    _installFeatures() {
        for (const f of Array.isArray(this.options.features) ? this.options.features : []) this.use(f);
        const byOption = (this.constructor as typeof BirdNETPlayer).optionFeatures;
        for (const option of ['labelTable']) {
            if (!this.options[option] || this._features.has(option)) continue;
            const make = byOption[option];
            if (make) this.use(make(this));
            else console.warn(`[signavis] option ${option} needs its feature with 'signavis/core': `
                + `import { ${option} } from 'signavis/${option.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}' `
                + `and pass { features: [${option}()] }`);
        }
    }

    // ── Read access for features and hosts ──────────────────────────

    /** All labels (copies of the entries, in insertion order). */
    getLabels(): LinkedLabel[] { return [...this._linkedLabels.values()].map((l) => ({ ...l })); }

    /** One label by id (a copy), or null. */
    getLabel(id: string): LinkedLabel | null {
        const l = this._linkedLabels.get(id);
        return l ? { ...l } : null;
    }

    /** Sample rate of the loaded audio (0 before loading). */
    get sampleRate(): number { return this._state?.audioBuffer?.sampleRate || 0; }

    /** Seek to a time in seconds, as a user seek (follow mode recentres). */
    seekTo(seconds: number) { this._state?._seekToTime(seconds, true, { userInitiated: true }); }

    /** Emit a player event (for features), e.g. emit('labelfocus', { id, source, interaction }). */
    emit(event: PlayerEventName | string, detail: unknown = {}): void { this._emit(event, detail); }

    /** With options.playOnLabelClick: plays a label the user clicked (not ctrl-click, not selectLabel()). */
    _playClickedLabel(detail: any) {
        if (!this.options.playOnLabelClick || detail?.interaction !== 'click' || detail?.source === 'api') return;
        const id = String(detail?.id || '').trim();
        const l = id ? this._linkedLabels.get(id) : null;
        // After the click's own handlers: a seek there (the table moves the playhead) stops segments.
        if (l) queueMicrotask(() => this.playLabelSegment(l));
    }

    /** Select a label as if it was clicked: highlights it everywhere and scrolls it into view. */
    selectLabel(id: string | null) {
        this._emit('labelfocus', { id, source: 'api', interaction: 'click' });
        const l = id ? this._linkedLabels.get(id) : null;
        if (l) this._state?._seekToTime(l.start, true, { userInitiated: true });
    }

    // ── Toolbar allow-list ──────────────────────────────────────────

    /**
     * Toolbar item 'contrast': the Floor and Range (Ceiling) sliders and the
     * Auto Contrast button of the settings panel move into the toolbar, after `anchor`. Moving keeps their
     * listeners; the panel's Gain section still holds the mode switch.
     */
    _moveContrastToToolbar(anchor: HTMLElement | null) {
        const root = this.root;
        if (!root || root.querySelector('.contrast-ctl')) return;
        const floor = root.querySelector('[data-aw="floorSlider"]')?.closest('.settings-row');
        const ceil = root.querySelector('[data-aw="ceilSlider"]')?.closest('.settings-row');
        const bar = anchor?.parentElement ?? root.querySelector('.toolbar-primary');
        if (!floor || !ceil || !bar) return;
        const group = document.createElement('span');
        group.className = 'toolbar-group contrast-ctl';
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'Spectrogram contrast');
        group.append(floor, ceil);
        // Its click handler stays: re-fits the contrast to what is visible now.
        const auto = root.querySelector('[data-aw="autoContrastBtn"]') as HTMLButtonElement | null;
        if (auto) {
            auto.className = 'zoom-auto-btn contrast-auto-btn';
            auto.textContent = 'Auto';
            auto.title = 'Fit floor and range to the visible part of the spectrogram';
            group.append(auto);
        }
        const sep = document.createElement('div');
        sep.className = 'toolbar-sep';
        if (anchor) anchor.after(sep, group);
        else bar.append(sep, group);
    }

    _applyToolbarAllowList(keep: string[]) {
        const root = this.root;
        if (!root) return;
        const q = (sel: string) => root.querySelector(sel) as HTMLElement | null;
        const listen = [q('[data-aw="slowdownSelect"]'), q('[data-aw="listenParam"]')];
        const controls: Record<string, Array<HTMLElement | null | undefined>> = {
            open:      [q('[data-aw="openFileBtn"]')],
            play:      [q('[data-aw="playPauseBtn"]'), q('[data-aw="stopBtn"]')],
            seek:      [q('[data-aw="jumpStartBtn"]'), q('[data-aw="backwardBtn"]'),
                        q('[data-aw="forwardBtn"]'), q('[data-aw="jumpEndBtn"]')],
            time:      [q('[data-aw="timeDisplay"]')],
            volume:    [q('.audio-ctl')],
            listen:    listen,
            follow:    [q('[data-aw="followToggleBtn"]')],
            loop:      [q('[data-aw="loopToggleBtn"]')],
            crosshair: [q('[data-aw="crosshairToggleBtn"]')],
            fit:       [q('[data-aw="fitViewBtn"]')],
            reset:     [q('[data-aw="resetViewBtn"]')],
            draw:      [this._drawBtn],
            stamp:     [this._stampBtn],
            snap:      [this._snapBtn],
            zoombox:   [this._zoomBoxBtn],
            zoom:      [q('.zoom-widget')],
            settings:  [q('[data-aw="settingsToggleBtn"]')],
            contrast:  [],
        };
        const wanted = new Set(keep);
        // 'ultrasound': the 'listen' controls, but only while an ultrasonic recording is loaded.
        if (this._state) this._state.listenOnlyUltrasound = wanted.has('ultrasound') && !wanted.has('listen');
        if (wanted.has('ultrasound')) wanted.add('listen');
        this._state?._updateUltrasoundChip();
        if (wanted.has('transport')) { wanted.add('play'); wanted.add('seek'); }
        for (const [key, els] of Object.entries(controls)) {
            if (wanted.has(key)) continue;
            for (const el of els) if (el) el.style.display = 'none';
        }
        if (wanted.has('contrast')) this._moveContrastToToolbar(q('.zoom-widget'));
        const shown = (el: Element) => (el as HTMLElement).style.display !== 'none' && !(el as HTMLElement).hidden;
        // Groups whose every button is gone go too, so no empty "⋯" or gap is left.
        for (const group of (root as HTMLElement).querySelectorAll<HTMLElement>('.view-ctl, .toolbar-tools, .transport')) {
            const buttons = [...(group as HTMLElement).querySelectorAll<HTMLElement>('[data-aw$="Btn"], .toolbar-tools > button')]
                .filter((b) => !b.classList.contains('view-more-btn'));
            if (buttons.length && !buttons.some(shown)) group.style.display = 'none';
        }
        for (const bar of (root as HTMLElement).querySelectorAll<HTMLElement>('.toolbar-primary, .toolbar-secondary')) {
            let contentBefore = false;
            let pendingSep: HTMLElement | null = null;
            for (const el of [...bar.children] as HTMLElement[]) {
                if (el.classList.contains('toolbar-sep')) {
                    if (pendingSep || !contentBefore) el.style.display = 'none';
                    else pendingSep = el;
                    continue;
                }
                if (!shown(el) || el.tagName === 'INPUT') continue;
                if (pendingSep) pendingSep.style.display = '';
                pendingSep = null;
                contentBefore = true;
            }
            if (pendingSep) pendingSep.style.display = 'none';
        }
    }

    // ── Annotation Toolbar ──────────────────────────────────────────

    /**
     * Snap and Stamp, for a host that shows them elsewhere (Lite: the editor's label bar).
     * They keep working wherever they are put; view-only mode still hides them.
     */
    labelToolButtons(): HTMLButtonElement[] {
        return [this._snapBtn, this._stampBtn].filter(Boolean) as HTMLButtonElement[];
    }

    _injectAnnotationToolbar() {
        const secondary = this.root?.querySelector('[data-aw="toolbarSecondary"]');
        if (!secondary) return;

        // Label tools sit in their own group, left of the zoom widget (which stays rightmost).
        const sep = document.createElement('div');
        sep.className = 'toolbar-sep';
        const tools = document.createElement('span');
        tools.className = 'toolbar-group toolbar-tools';
        const zoomSep = secondary.querySelector('.zoom-widget')?.previousElementSibling;
        if (zoomSep) { secondary.insertBefore(sep, zoomSep); secondary.insertBefore(tools, zoomSep); }
        else { secondary.append(sep, tools); }

        // Draw mode toggle — enables click+drag label creation without Shift
        const drawBtn = document.createElement('button');
        drawBtn.className = 'toolbar-btn toggle-btn active';
        drawBtn.title = 'Draw mode: drag on the spectrogram to draw a label (Shift+Drag always draws)';
        drawBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3H5a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.375 2.625a1 1 0 013 3l-9.013 9.014a2 2 0 01-.853.505l-2.873.84a.5.5 0 01-.62-.62l.84-2.873a2 2 0 01.506-.852z"/></svg><span class="tb-label">Draw</span>`;
        // keep a reference so keyboard toggles update it
        this._drawBtn = drawBtn;
        // Draw mode is on by default
        this.root?.classList.add('draw-mode-active');
        drawBtn.addEventListener('click', () => this.setDrawMode(!this.spectrogramLabels.drawMode));
        tools.appendChild(drawBtn);

        // Stamp mode toggle — click to stamp the last/focused label (Ctrl+D)
        const stampBtn = document.createElement('button');
        stampBtn.className = 'toolbar-btn toggle-btn';
        stampBtn.title = 'Stamp mode (Ctrl+D)';
        stampBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/></svg><span class="tb-label">Stamp</span>`;
        this._stampBtn = stampBtn;
        stampBtn.addEventListener('click', () => {
            if (this.spectrogramLabels.stampMode) {
                this.spectrogramLabels.exitStampMode();
            } else {
                this.spectrogramLabels.stampMode = true;
                // Capture the currently hovered/focused label as stamp reference
                if (this._activeLabelId) {
                    this.spectrogramLabels._stampRefLabelId = this._activeLabelId;
                }
                // disable draw and snap mode when entering stamp mode
                this.spectrogramLabels.exitSnapMode();
                this.spectrogramLabels.exitZoomBoxMode();
                this.spectrogramLabels.drawMode = false;
                if (this._drawBtn) this._drawBtn.classList.remove('active');
                this.root?.classList.remove('draw-mode-active');
                stampBtn.classList.add('active');
                this.root?.classList.add('stamp-mode-active');
            }
        });
        tools.appendChild(stampBtn);

        // Snap to call — click a call to box it automatically
        const snapBtn = document.createElement('button');
        snapBtn.className = 'toolbar-btn toggle-btn';
        snapBtn.title = 'Snap to call: click a call to box it — BirdBox call box if there is one, else from the signal (Shift+wheel = confidence / sensitivity, click/Enter = add, Alt = ask for the name, Esc = cancel)';
        snapBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 012-2h2M17 3h2a2 2 0 012 2v2M21 17v2a2 2 0 01-2 2h-2M7 21H5a2 2 0 01-2-2v-2"/><path d="M7 15c2-6 4-6 5-3s3 3 5-3"/></svg><span class="tb-label">Snap</span>`;
        this._snapBtn = snapBtn;
        snapBtn.addEventListener('click', () => {
            const layer = this.spectrogramLabels;
            if (layer.snapMode) { layer.exitSnapMode(); return; }
            layer.exitStampMode();
            layer.exitZoomBoxMode();
            layer.drawMode = false;
            this._drawBtn?.classList.remove('active');
            this.root?.classList.remove('draw-mode-active');
            layer.snapMode = true;
            snapBtn.classList.add('active');
            this.root?.classList.add('snap-mode-active');
        });
        tools.appendChild(snapBtn);

        // Zoom box ("Lupe") — drag a field to zoom time and frequency onto it
        const zoomBoxBtn = document.createElement('button');
        zoomBoxBtn.className = 'toolbar-btn toggle-btn';
        zoomBoxBtn.title = 'Magnifier: drag a field to zoom into it (right-click = back, Esc = leave)';
        zoomBoxBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35M8 11h6M11 8v6"/></svg><span class="tb-label">Zoom</span>`;
        this._zoomBoxBtn = zoomBoxBtn;
        zoomBoxBtn.addEventListener('click', () => {
            const layer = this.spectrogramLabels;
            if (layer.zoomBoxMode) { layer.exitZoomBoxMode(); return; }
            layer.exitStampMode();
            layer.exitSnapMode();
            layer.drawMode = false;
            this._drawBtn?.classList.remove('active');
            this.root?.classList.remove('draw-mode-active');
            layer.zoomBoxMode = true;
            this._zoomBoxHistory = [];
            zoomBoxBtn.classList.add('active');
            this.root?.classList.add('zoombox-mode-active');
        });
        tools.appendChild(zoomBoxBtn);
    }

    /** Zoom time and frequency so the dragged box fills the spectrogram view. */
    _zoomToBox(box: { start: number; end: number; freqMin: number; freqMax: number }) {
        const st = this._state;
        if (!st?.audioBuffer) return;
        const pps = st.pixelsPerSecond;
        this._zoomBoxHistory.push({
            pps,
            startTime: st._getPrimaryScrollLeft() / pps,
            freqMin: st._freqZoom.min,
            freqMax: st._freqZoom.max,
        });
        const boundedMax = st.coords.boundedMaxFreq;
        const minSpan = Math.max(100, boundedMax * 0.02);
        let fMin = Math.max(0, box.freqMin);
        let fMax = Math.min(boundedMax, box.freqMax);
        if (fMax - fMin < minSpan) {
            const mid = (fMin + fMax) / 2;
            fMin = Math.max(0, mid - minSpan / 2);
            fMax = Math.min(boundedMax, fMin + minSpan);
        }
        if (fMin <= 1 && fMax >= boundedMax - 1) st._freqZoom.reset();
        else st._freqZoom.set(fMin, fMax);
        const span = Math.max(0.01, box.end - box.start);
        st._setPixelsPerSecond(st._getViewportWidth() / span, true, box.start, 0);
    }

    /** Show this time span across the view (frequency zoom unchanged; no zoom-box history). */
    zoomToTimeRange(start: number, end: number) {
        const st = this._state;
        if (!st?.audioBuffer || !(end > start)) return;
        const dur = this.duration || st.audioBuffer.duration;
        const a = Math.max(0, start), b = Math.min(dur, end);
        st._setPixelsPerSecond(st._getViewportWidth() / Math.max(0.01, b - a), true, a, 0);
    }

    /** Restore the view from before the last zoom-box step. */
    _zoomBoxBack() {
        const st = this._state;
        const prev = this._zoomBoxHistory.pop();
        if (!st?.audioBuffer || !prev) return;
        if (prev.freqMin == null || prev.freqMax == null) st._freqZoom.reset();
        else st._freqZoom.set(prev.freqMin, prev.freqMax);
        st._setPixelsPerSecond(prev.pps, true, prev.startTime, 0);
    }

    /**
     * Label template: species (name, colour, scientific name) and tags that every new
     * label gets without the dialog. Null when neither a species nor a tag is set;
     * `name` is empty for a tags-only template (the dialog then opens with these tags).
     */
    getSpeciesBarSelection() {
        const sel = this._speciesBarSelection, tags = this._templateTags;
        if (!sel && !Object.keys(tags).length) return null;
        return { name: '', color: '', scientificName: '', ...(sel || {}), tags: { ...tags } };
    }

    /**
     * Set the template's species (e.g. after loading an XC recording); '' clears it.
     * The template's tags stay unless `opts.tags` is given.
     * @param {string} name
     * @param {{ color?: string, scientificName?: string, tags?: Record<string, string> }} [opts]
     */
    setSpeciesBar(name: string, opts: { color?: string; scientificName?: string; tags?: Record<string, string> | null } = {}) {
        const trimmed = (name || '').trim();
        this._speciesBarSelection = trimmed
            ? { name: trimmed, color: opts.color || colorForName(trimmed), scientificName: opts.scientificName || '' }
            : null;
        if (opts.tags !== undefined) this._templateTags = cleanTags(opts.tags);
        this._emit('speciesbarchange', { selection: this.getSpeciesBarSelection() });
    }

    /** Set the template's tags (sex, life stage, sound type, custom); the species stays. */
    setTemplateTags(tags: Record<string, string> | null) {
        this._templateTags = cleanTags(tags);
        this._emit('speciesbarchange', { selection: this.getSpeciesBarSelection() });
    }

    /**
     * Set background species (XC "also" field) to appear in search suggestions.
     * @param {Array<string | { name: string, scientificName?: string }>} species
     */
    setBackgroundSpecies(species: Array<string | { name: string, scientificName?: string }>) {
        this._backgroundSpecies = (species || []).map((s: any) =>
            typeof s === 'string' ? { name: s, origin: 'background' } : { name: s.name || '', scientificName: s.scientificName || '', origin: 'background' },
        ).filter((s: any) => s.name);
    }
    /** @returns {Array<{name: string, scientificName?: string, origin: string}>} */
    getBackgroundSpecies() {
        return this._backgroundSpecies.map((s: { name: string; scientificName?: string; origin?: string }) => ({ ...s }));
    }

    /**
     * Live preview of an in-progress drag/resize — update _linkedLabels and
     * mirror the change into the OTHER layer so both views stay in sync.
     * @param {'annotation'|'spectrogram'} source
     * @param {object} item
     */
    _previewFromLayer(source: 'annotation'|'spectrogram', item: Partial<LinkedLabel>) {
        if (this._isSyncingLabels || !item) return;
        const id = (item as any).id || `lbl_${Math.random().toString(36).slice(2, 10)}`;
        const existing = this._linkedLabels.get(id);
        const next = this._normalizeItemFromSource(source, { ...(item as any), id }, existing ?? undefined);
        this._linkedLabels.set(id, next);
        this._state?.updateActiveSegmentFromLabel?.(next);
        // Runs on every pointer move of a drag: mirror only the moved label, not the whole list.
        if (source === 'annotation') {
            this.spectrogramLabels.setLiveLinkedId(id);
            this.spectrogramLabels.setItem(this._toSpectrogramLabel(next));
        } else {
            this.annotations.setLiveLinkedId(id);
            this.annotations.setItem(this._toAnnotation(next));
        }
        if (!this._moveOverviewSegment(next)) this._renderOverviewLabelTracks();
    }

    /** Re-place one label's segment in the overview tracks; false if it has none yet. */
    _moveOverviewSegment(label: LinkedLabel): boolean {
        const container = this._state?.d?.overviewLabelTracks;
        const duration = this._state?.audioBuffer?.duration || 0;
        if (!container || duration <= 0) return false;
        const seg = ([...container.querySelectorAll('.overview-label-segment')] as HTMLElement[]).find((el) => el.dataset.id === label.id);
        if (!seg) return false;
        this._placeOverviewSegment(seg, label.start, label.end, duration);
        this._overviewTracksKey = '';   // the DOM no longer matches the last full render
        return true;
    }

    _placeOverviewSegment(el: HTMLElement, start: number, end: number, duration: number) {
        el.dataset.start = String(start);
        el.dataset.end = String(end);
        el.style.left = `${(start / duration) * 100}%`;
        el.style.width = `${Math.max(0.3, ((end - start) / duration) * 100)}%`;
    }

    /**
     * Commit a create/update event — persist into _linkedLabels and sync both layers.
     * @param {'annotation'|'spectrogram'} source
     * @param {object} item
     */
    _upsertFromLayer(source: 'annotation'|'spectrogram', item: Partial<LinkedLabel>) {
        if (this._isSyncingLabels || !item) return;
        const id = (item as any).id || `lbl_${Math.random().toString(36).slice(2, 10)}`;
        const existing = this._linkedLabels.get(id);
        const next = this._normalizeItemFromSource(source, { ...(item as any), id }, existing ?? undefined);
        this._linkedLabels.set(id, next);
        this._state?.updateActiveSegmentFromLabel?.(next);
        this.annotations.setLiveLinkedId(null);
        this.spectrogramLabels.setLiveLinkedId(null);
        this._syncLinkedLabelsToLayers();
    }

    /**
     * Build the normalized label name from the source layer's field conventions.
     * - annotation layer: canonical name field is `species`
     * - spectrogram layer: canonical name field is `label`
     * @param {'annotation'|'spectrogram'} source
     * @param {object} item   item with .id already set
     * @param {object} [existing]
     */
    _normalizeItemFromSource(source: 'annotation'|'spectrogram', item: Partial<LinkedLabel> & { id: string }, existing?: LinkedLabel) {
        if (source === 'spectrogram') {
            const nextName = String((item as any)?.label || (item as any)?.species || existing?.label || existing?.species || 'Label').trim();
            return this._normalizeLinkedLabel({ ...existing, ...(item as any), species: nextName, label: nextName });
        }
        return this._normalizeLinkedLabel({
            ...existing, ...(item as any),
            label: (item as any)?.species ?? existing?.label ?? 'Label',
        });
    }

    _removeFromLinkedLabels(label: Partial<LinkedLabel> | null) {
        if (this._isSyncingLabels || !label?.id) return;
        this._linkedLabels.delete(label.id as string);
        if (this._activeLabelId === label.id) this._activeLabelId = null;
        this.annotations.setLiveLinkedId(null);
        this.spectrogramLabels.setLiveLinkedId(null);
        this._syncLinkedLabelsToLayers();
    }

    _syncLinkedLabelsToLayers() {
        // Push undo snapshot before applying the new state
        // (skip during restore, initial sync, or preview events)
        if (!this._isRestoring) {
            // Hosts re-push unchanged labels (e.g. after every create event):
            // identical snapshots would become undo steps that do nothing.
            const snap = this._snapshotLabels();
            const key = this._undoKey(snap);
            if (key !== this._lastUndoKey) {
                this._undoStack.push(snap);
                this._lastUndoKey = key;
            }
        }
        this._isSyncingLabels = true;
        try {
            this.annotations.set(this._toAnnotationList());
            this.spectrogramLabels.set(this._toSpectrogramLabelList());
            this._rebuildLabelLibrary();
            this._renderOverviewLabelTracks();
        } finally {
            this._isSyncingLabels = false;
        }
        this._emit('labelsync', {});
    }

    /** Content key of a snapshot: what the user can change, ignoring bookkeeping fields. */
    _undoKey(snap: LinkedLabel[]): string {
        const rows = snap.map((l: any) => [l.id, l.start, l.end, l.freqMin, l.freqMax, l.label, l.scientificName, l.color, l.tags, l.polarity ?? null, l.review ?? null])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        return JSON.stringify(rows);
    }

    /** Draw mode on the spectrogram (drag draws a label); turning it on ends stamp / snap / zoom-box mode. */
    setDrawMode(on: boolean) {
        const layer = this.spectrogramLabels;
        if (!layer) return;
        layer.drawMode = on;
        if (on) {
            layer.exitStampMode();
            layer.exitSnapMode();
            layer.exitZoomBoxMode();
        }
        this._drawBtn?.classList.toggle('active', on);
        this.root?.classList.toggle('draw-mode-active', on);
    }

    /** Create a deep snapshot of the current _linkedLabels for undo. */
    _snapshotLabels(): LinkedLabel[] {
        return Array.from(this._linkedLabels.values()).map((l) => ({ ...l, tags: { ...(l.tags || {}) } } as LinkedLabel));
    }

    /** Restore a snapshot from the undo stack. */
    _restoreSnapshot(snapshot: LinkedLabel[] | unknown) {
        if (!snapshot) return;
        const before = this._snapshotLabels();
        this._isRestoring = true;
        this._linkedLabels.clear();
        for (const label of (snapshot as LinkedLabel[])) {
            this._linkedLabels.set(label.id, { ...label, tags: { ...(label.tags || {}) } });
        }
        if (this._activeLabelId && !this._linkedLabels.has(this._activeLabelId)) {
            this._activeLabelId = null;
        }
        this._syncLinkedLabelsToLayers();
        this._isRestoring = false;
        this._lastUndoKey = this._undoKey(this._snapshotLabels());
        // Hosts that keep their own label list (e.g. the labeling app) must
        // apply the same change, otherwise their next sync re-adds undone labels.
        this._emit?.('labelrestore', { before, after: this._snapshotLabels() });
        this._emit?.('undochange', { canUndo: this._undoStack.canUndo, canRedo: this._undoStack.canRedo });
    }

    /**
     * Undo the last operation (label mutation or DSP command).
     * @returns {boolean} true if anything was undone
     */
    undo() {
        if (!this._undoStack.canUndo) return false;
        const snapshot = this._undoStack.undo();
        if (snapshot !== null) this._restoreSnapshot(snapshot);
        // emit undochange regardless so UI can update canUndo/canRedo
        this._emit?.('undochange', { canUndo: this._undoStack.canUndo, canRedo: this._undoStack.canRedo });
        return true;
    }

    /**
     * Redo the last undone operation (label mutation or DSP command).
     * @returns {boolean} true if anything was redone
     */
    redo() {
        if (!this._undoStack.canRedo) return false;
        const snapshot = this._undoStack.redo();
        if (snapshot !== null) this._restoreSnapshot(snapshot);
        this._emit?.('undochange', { canUndo: this._undoStack.canUndo, canRedo: this._undoStack.canRedo });
        return true;
    }

    _rebuildLabelLibrary() {
        const next = new Map();
        for (const item of this._linkedLabels.values()) {
            const label = String(item?.label || item?.species || '').trim();
            if (!label) continue;
            next.set(label, (next.get(label) || 0) + 1);
        }
        this._labelLibrary = next;
    }

    /**
     * Highlight specific label segments in the overview tracks by id.
     * @param {string[]} ids
     */
    setMultiSelectedOverview(ids: string[]) {
        this._overviewMultiIds = ids;   // re-applied after a rebuild of the tracks
        const set = new Set(ids);
        this._markOverviewSegments('multi-selected', (id) => set.has(id));
    }

    setFocusedOverviewSegment(id: string | null) {
        this._markOverviewSegments('focused', (segId) => !!id && segId === id);
    }

    setSelectedOverviewSegment(id: string | null) {
        this._markSelectedOverviewSegment(id);
        this._scrollOverviewToSelected();
    }

    _markSelectedOverviewSegment(id: string | null) {
        this._markOverviewSegments('selected', (segId) => !!id && segId === id);
    }

    /** Bring the selected segment's row into view where the tracks scroll (the page must not). */
    _scrollOverviewToSelected() {
        const box = this._state?.d?.overviewLabelTracks;
        const row = box?.querySelector('.overview-label-segment.selected')?.closest('.overview-label-row');
        if (!box || !row || box.scrollHeight <= box.clientHeight) return;
        const b = box.getBoundingClientRect(), r = row.getBoundingClientRect();
        if (r.top < b.top) box.scrollTop -= b.top - r.top;
        else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
    }

    /** Toggle `cls` on every overview segment by its label id. */
    _markOverviewSegments(cls: string, on: (id: string) => boolean) {
        const container = this._state?.d?.overviewLabelTracks;
        if (!container) return;
        for (const el of container.querySelectorAll('.overview-label-segment')) {
            const h = el as HTMLElement;
            h.classList.toggle(cls, on(h.dataset?.id || ''));
        }
    }

    /**
     * Render one row per unique label name below the overview bar,
     * grouped under compact origin headers (manual, BirdNET, xeno-canto).
     */
    _renderOverviewLabelTracks() {
        const container = this._state?.d?.overviewLabelTracks;
        if (!container) return;
        const duration = this._state?.audioBuffer?.duration || 0;
        const prevRowCount = container.childElementCount;
        if (duration <= 0) { container.innerHTML = ''; this._overviewTracksKey = ''; this._afterOverviewRowChange(prevRowCount, 0); return; }
        this._bindOverviewSegmentEvents(container);

        // Every label change lands here (a note, a tag); rebuild only when what the tracks show changed.
        let key = `${duration}`;
        for (const item of this._linkedLabels.values()) {
            key += `\n${(item as any)?.sourceName || ''}\u0001${item?.origin}\u0001${item?.label || item?.species || ''}\u0001${item?.color || ''}\u0001${item?.id}\u0001${item?.start}\u0001${item?.end}`;
        }
        if (key === this._overviewTracksKey && container.isConnected) return;
        this._overviewTracksKey = key;

        // Two-level grouping: origin → label name
        const originGroups: Map<string, Map<string, { color: string; segments: { id: string; start: number; end: number }[] }>> = new Map();
        for (const item of this._linkedLabels.values()) {
            const origin = String((item as any)?.sourceName || item?.origin || 'manual').trim() || 'manual';
            const name = String(item?.label || item?.species || '').trim();
            if (!name) continue;

            if (!originGroups.has(origin)) originGroups.set(origin, new Map());
            const nameMap = originGroups.get(origin)! as Map<string, { color: string; segments: { id: string; start: number; end: number }[] }>;

            if (!nameMap.has(name)) nameMap.set(name, { color: item.color || '', segments: [] });
            const g = nameMap.get(name)!;
            if (!g.color && item.color) g.color = item.color;
            g.segments.push({ id: item.id || '', start: item.start, end: item.end });
        }

        if (originGroups.size === 0) { container.innerHTML = ''; this._afterOverviewRowChange(prevRowCount, 0); return; }

        // Sort origins: manual → BirdNET → xeno-canto → alphabetical
        const ORDER: Record<string, number> = { manual: 0, BirdNET: 1, 'xeno-canto': 2 };
        const sortedOrigins = [...originGroups.entries()].sort((a, b) =>
            (ORDER[a[0]] ?? 99) - (ORDER[b[0]] ?? 99) || a[0].localeCompare(b[0]));

        const scrollTop = container.scrollTop;
        container.innerHTML = '';
        for (const [origin, nameMap] of sortedOrigins) {
            // Origin group header (compact strip)
            const header = document.createElement('div');
            header.className = 'overview-label-group-header';
            header.textContent = origin;
            container.appendChild(header);

            // Label rows sorted alphabetically within origin
            const sortedNames = [...nameMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
            for (const [name, { color, segments }] of sortedNames) {
                const row = document.createElement('div');
                row.className = 'overview-label-row';
                row.title = name;
                if (color) {
                    const rgb = parseColorToRgb(color);
                    if (rgb) {
                        row.style.setProperty('--label-tint', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.35)`);
                        row.style.setProperty('--label-seg', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.75)`);
                    }
                }

                const nameEl = document.createElement('span');
                nameEl.className = 'overview-label-row-name';
                nameEl.textContent = name;
                row.appendChild(nameEl);

                const track = document.createElement('div');
                track.className = 'overview-label-row-track';
                for (const seg of segments) {
                    const s = document.createElement('span');
                    s.className = 'overview-label-segment';
                    s.dataset.id = seg.id || '';
                    this._placeOverviewSegment(s, seg.start, seg.end, duration);
                    track.appendChild(s);
                }
                row.appendChild(track);
                container.appendChild(row);
            }
        }
        this._afterOverviewRowChange(prevRowCount, container.childElementCount);
        // Restore scroll and focus/selection state lost by DOM rebuild
        if (scrollTop) container.scrollTop = scrollTop;
        this.setFocusedOverviewSegment(this._activeLabelId);
        this._markSelectedOverviewSegment(this._activeLabelId);   // no reveal: keep the user's scroll position
        if (this._overviewMultiIds.length) this.setMultiSelectedOverview(this._overviewMultiIds);
    }

    /** Hover / click on overview segments, delegated once per container (segments are rebuilt often). */
    _bindOverviewSegmentEvents(container: HTMLElement) {
        if (this._overviewEventsBound === container) return;
        this._overviewEventsBound = container;
        const segOf = (t: EventTarget | null) => ((t as Element | null)?.closest?.('.overview-label-segment') as HTMLElement | null) || null;
        const focus = (id: string | null, interaction: string) => this._emit?.('labelfocus', { id, source: 'overview', interaction });
        container.addEventListener('pointerover', (e) => {
            const seg = segOf(e.target);
            if (seg && seg !== segOf(e.relatedTarget)) focus(seg.dataset.id || null, 'hover');
        });
        container.addEventListener('pointerout', (e) => {
            const seg = segOf(e.target);
            if (seg && seg !== segOf(e.relatedTarget)) focus(null, 'hover');
        });
        container.addEventListener('click', (e) => {
            const seg = segOf(e.target);
            if (!seg) return;
            e.stopPropagation();
            const id = seg.dataset.id || null;
            if (e.ctrlKey || e.metaKey) { focus(id, 'ctrl-click'); return; }
            const start = Number(seg.dataset.start), end = Number(seg.dataset.end);
            this._state?._seekToTime((start + end) / 2, true);
            focus(id, 'click');
        });
    }

    /**
     * When the overview label track row count changes, the spectrogram container
     * shrinks/grows (flexbox). Schedule a resize-aware redraw so canvas, coords,
     * AND label overlay layers all stay in sync.
     */
    _afterOverviewRowChange(prevCount: unknown, nextCount: unknown) {
        if (prevCount !== nextCount) {
            this._state?._queueResizeRedraw({ redrawSpectrogram: true });
        }
    }

    /**
     * Normalize taxonomy array into internal compact shape.
     * @param {Array<{name: string, color?: string, shortcut?: string}>} taxonomy
     * @returns {Array<{name: string, color: string, shortcut: string}>}
     */
    _normalizeTaxonomy(taxonomy: any[]) {
        const used = new Set();
        const list = [];
        for (const item of taxonomy || []) {
            const name = String(item?.name || '').trim();
            if (!name) continue;
            const shortcut = String(item?.shortcut || '').trim();
            const normalizedShortcut = /^[1-9]$/.test(shortcut) && !used.has(shortcut) ? shortcut : '';
            if (normalizedShortcut) used.add(normalizedShortcut);
            list.push({
                name,
                color: item?.color ? String(item.color) : '',
                shortcut: normalizedShortcut,
            });
            if (list.length >= 9) break;
        }
        return list;
    }

    _toAnnotationList() {
        return Array.from(this._linkedLabels.values(), (l) => this._toAnnotation(l));
    }

    _toAnnotation(l: LinkedLabel) {
        return {
            id: l.id,
            start: l.start,
            end: l.end,
            species: l.species || l.label || '',
            confidence: l.confidence,
            color: l.color,
            scientificName: l.scientificName || '',
            commonName: l.commonName || '',
            origin: l.origin || '',
            author: l.author || '',
            tags: l.tags || {},
            // Time-only detections (BirdNET) keep their species colour in the waveform too
            fullBand: (l as any).fullBand === true,
            ...labelProps(l),   // channel, … (domain/labelFields.ts)
            ...((l as any).review === 'rejected' || (l as any).review === 'unsure' ? { review: (l as any).review } : {}),
        };
    }

    _toSpectrogramLabelList() {
        return Array.from(this._linkedLabels.values(), (l) => this._toSpectrogramLabel(l));
    }

    _toSpectrogramLabel(l: LinkedLabel) {
        return {
            id: l.id,
            start: l.start,
            end: l.end,
            freqMin: l.freqMin,
            freqMax: l.freqMax,
            label: l.label || l.species || '',
            confidence: l.confidence,
            fullBand: (l as any).fullBand === true,
            color: l.color,
            scientificName: l.scientificName || '',
            commonName: l.commonName || '',
            origin: l.origin || '',
            author: l.author || '',
            tags: l.tags || {},
            ...labelProps(l),
            ...((l as any).reviewing ? { reviewing: true } : {}),
            // review state of a BirdNET suggestion (app/suggestions.ts): shown on the lane
            ...((l as any)?.review === 'rejected' || (l as any)?.review === 'unsure' ? { review: (l as any).review } : {}),
        };
    }

    _normalizeLinkedLabel(label: Partial<LinkedLabel>) {
        const duration = Math.max(0.001, this.duration || this._state?.audioBuffer?.duration || 0.001);
        const nyquist = (this._state?.sampleRateHz || DEFAULT_SAMPLE_RATE) / 2;
        const selected = parseFloat(this._state?.d?.maxFreqSelect?.value || `${nyquist}`);
        const maxFreq = clamp(selected, 1, nyquist);

        const start = clamp(Number(label?.start ?? 0), 0, duration);
        const end = clamp(Number(label?.end ?? start + 0.01), start + 0.01, duration);
        const freqMin = clamp(Number(label?.freqMin ?? 0), 0, maxFreq);
        const freqMax = clamp(Number(label?.freqMax ?? maxFreq), freqMin + 1, maxFreq);

        const meta = normalizeLabelStrings(label as any);
        const tax = meta.label
            ? this._labelTaxonomy.find((t) => t.name.toLowerCase() === meta.label.toLowerCase())
            : null;

        return {
            id: label?.id || `lbl_${Math.random().toString(36).slice(2, 10)}`,
            start,
            end,
            freqMin,
            freqMax,
            species: meta.species,
            label: meta.label,
            confidence: label?.confidence,
            fullBand: (label as any)?.fullBand ?? (label?.freqMin == null && label?.freqMax == null),
            color: meta.color || tax?.color || colorForName(meta.label),
            scientificName: meta.scientificName,
            commonName: meta.commonName,
            origin: meta.origin,
            ...((label as any)?.sourceName ? { sourceName: String((label as any).sourceName) } : {}),   // finds of a detector: the run they come from
            author: meta.author,
            tags: meta.tags,
            ...labelProps(label),   // channel, … (domain/labelFields.ts)
            // A similar-call suggestion under review (similar-review.ts): highlighted on the spectrogram
            ...(((label as any)?.similar ? (label as any).similar.active === true : (label as any)?.reviewing === true) ? { reviewing: true } : {}),
            ...((label as any)?.review === 'rejected' || (label as any)?.review === 'unsure' ? { review: (label as any).review } : {}),
            createdAt: (label as any)?.createdAt || new Date().toISOString(),
            ...((label as any)?.updatedAt ? { updatedAt: (label as any).updatedAt } : {}),
        };
    }
}
