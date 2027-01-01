// ═══════════════════════════════════════════════════════════════════════
// PlayerState.ts — Central state machine, interaction & event binding
// ═══════════════════════════════════════════════════════════════════════

import { setOverlayContent } from '../ui/loadingOverlay.ts';
import {
    DEFAULT_SAMPLE_RATE,
    DEFAULT_ZOOM_PPS,
    DEFAULT_WAVEFORM_HEIGHT, DEFAULT_SPECTROGRAM_DISPLAY_HEIGHT,
    MIN_WAVEFORM_HEIGHT, MIN_SPECTROGRAM_DISPLAY_HEIGHT,
    SEEK_FINE_SEC, SEEK_COARSE_SEC,
    PERCH_FRAME_RATE,
} from '../shared/constants.ts';

import { clamp, formatTime, isTypingContext, escapeHtml, clampNumber, channelData } from '../shared/utils.ts';
import { AudioEngine } from '../infrastructure/audio/AudioEngine.ts';
import { AudioEngineBase } from '../infrastructure/audio/AudioEngineBase.ts';
import { GestureRecognizer } from '../ui/components/gestures/gestures.ts';
import { TRANSPORT_STATE_LABELS, canTransitionTransportState } from '../domain/transportState.ts';
import { InteractionState } from './interactionState.ts';
import { CoordinateSystem } from '../domain/coordinateSystem.ts';

import { envelopePeakAbs } from '../domain/waveformEnvelope.ts';
import { parseHostSpectrogramSettings, type HostSpectrogramSettings } from '../domain/dsp/hostSpectrogramSettings.ts';
import { PresetManager } from '../domain/PresetManager.ts';
import { SpectrogramController } from './SpectrogramController.ts';
import { LocalStorageAdapter } from '../infrastructure/storage/LocalStorageAdapter.ts';
import { ViewportManager } from './ViewportManager.ts';
import { bindUiControllers } from './bindUiControllers.ts';
import { CrosshairController } from './player/CrosshairController.ts';
import { PerfOverlay } from './player/PerfOverlay.ts';
import { ViewResizeController } from './player/ViewResizeController.ts';
import { FrequencyZoomController } from './player/FrequencyZoomController.ts';
import { WaveformRenderer, type OverviewMode } from './player/WaveformRenderer.ts';
import { formatRecordingStart, type RecordingStart } from '../domain/recordingTime.ts';
import { ToolbarController } from './player/ToolbarController.ts';
import { ToolbarFitController } from './player/ToolbarFitController.ts';
import { CarrierLineController } from './player/CarrierLineController.ts';
import type { DomRefs } from './domRefs.ts';
import { analyzeUltrasound, findCallExcerpt, type UltrasoundInfo } from '../domain/ultrasound.ts';
import { UltrasoundDialog, loadUltrasoundDefault, saveUltrasoundDefault, type UltrasoundChoice } from '../ui/components/ultrasound-dialog/ultrasound-dialog.ts';
import { computeBandProfileAsync, autoViewMaxHz, type BandProfile } from '../domain/bandProfile.ts';
import {
    selectedSamples, onChannelSelectionChange, getChannelSelection, setChannelSelection,
    parseChannelSelection, channelSelectionKey, channelLabel, effectiveSelection, toChannelOption, type ChannelSelection,
} from '../shared/channels.ts';
import { normalizeWaveformDisplay, sameWaveformDisplay, DEFAULT_WAVEFORM_DISPLAY, type WaveformDisplay } from '../domain/waveformScale.ts';
import { prefs } from '../infrastructure/storage/prefs.ts';
import { releaseThemeRedraw } from '../ui/components/waveform/waveform.ts';

const AUTO_FREQ_KEY = 'aw.autoFreqView';

const WAVEFORM_DISPLAY_KEY = 'aw-waveform-display';

/**
 * @typedef {Object} PlayerOptions
 * @property {string}  [viewMode]
 * @property {boolean} [showOverview]
 * @property {boolean} [showLabelOverview]
 * @property {number}  [labelTracksMaxHeight]
 * @property {'waveform'|'spectrogram'} [overviewMode]  Overview strip content (default 'waveform')
 * @property {Partial<import('../domain/waveformScale.ts').WaveformDisplay>} [waveformDisplay]
 *   Amplitude view: scale 'linear'|'db', reference 'peak'|'full', dbRange, rms, band 'full'|'visible'. Overrides the saved choice.
 * @property {boolean} [transportOverlay]
 * @property {string}  [compactToolbar]
 * @property {boolean} [showWaveformTimeline]
 * @property {boolean} [enableTouchGestures]
 * @property {boolean} [enablePerfOverlay]
 * @property {number}  [followGuardLeftRatio]
 * @property {number}  [followGuardRightRatio]
 * @property {number}  [followTargetRatio]
 * @property {number}  [followCatchupDurationMs]
 * @property {number}  [followCatchupSeekDurationMs]
 * @property {number}  [smoothLerp]
 * @property {number}  [smoothSeekLerp]
 * @property {number}  [smoothMinStepRatio]
 * @property {number}  [smoothSeekMinStepRatio]
 * @property {number}  [smoothSeekFocusMs]
 * @property {boolean} [enableProgressiveSpectrogram]  ignored (the Rust engine computes whole files)
 * @property {import('../infrastructure/storage/IStorage.ts').IStorage} [storage]
 *   Storage adapter — defaults to LocalStorageAdapter.
 *   Pass InMemoryStorageAdapter for tests or headless environments.
 * @property {import('../infrastructure/audio/AudioEngineBase.ts').AudioEngineBase} [engine]
 *   Pre-constructed AudioEngine or MockAudioEngine for headless/test use.
 *   When provided, `WaveSurfer` may be null.
 * @property {((cmd: import('../domain/undoStack.ts').UndoCommand) => void) | null} [onDspCommand]
 *   Called after each user-initiated DSP parameter change with an undo/redo
 *   command. Pass `undoStack.record.bind(undoStack)` to add DSP changes to
 *   the same undo stack as label operations.
 */

// ── Standalone export (used by PlayerState and tests) ────────────────

export interface PlaybackViewportConfig {
    followGuardLeftRatio: number;
    followGuardRightRatio: number;
    followTargetRatio: number;
    followCatchupDurationMs: number;
    followCatchupSeekDurationMs: number;
    smoothLerp: number;
    smoothSeekLerp: number;
    smoothMinStepRatio: number;
    smoothSeekMinStepRatio: number;
    smoothSeekFocusMs: number;
}

/**
 * Sanitize and clamp a partial playback viewport config object.
 * All fields are optional; missing or invalid values fall back to `current` or built-in defaults.
 * Pure function — no side effects, no DOM required.
 *
 * @param {Partial<PlaybackViewportConfig>} partial
 * @param {Partial<PlaybackViewportConfig>} [current={}]
 * @returns {PlaybackViewportConfig}
 */
export function sanitizePlaybackViewportConfig(partial: Partial<PlaybackViewportConfig> = {}, current: Partial<PlaybackViewportConfig> = {}): PlaybackViewportConfig {
    return {
        followGuardLeftRatio:      clampNumber(partial.followGuardLeftRatio,      0.05, 0.95,  current.followGuardLeftRatio      ?? 0.1),
        followGuardRightRatio:     clampNumber(partial.followGuardRightRatio,     0.05, 0.95,  current.followGuardRightRatio     ?? 0.8),
        followTargetRatio:         clampNumber(partial.followTargetRatio,         0.1,  0.9,   current.followTargetRatio         ?? 0.33),
        followCatchupDurationMs:   clampNumber(partial.followCatchupDurationMs,   80,   2500,  current.followCatchupDurationMs   ?? 240),
        followCatchupSeekDurationMs: clampNumber(partial.followCatchupSeekDurationMs, 100, 3000, current.followCatchupSeekDurationMs ?? 360),
        smoothLerp:                clampNumber(partial.smoothLerp,                0.02, 0.95,  current.smoothLerp                ?? 0.18),
        smoothSeekLerp:            clampNumber(partial.smoothSeekLerp,            0.01, 0.9,   current.smoothSeekLerp            ?? 0.08),
        smoothMinStepRatio:        clampNumber(partial.smoothMinStepRatio,        0.001, 0.25, current.smoothMinStepRatio        ?? 0.03),
        smoothSeekMinStepRatio:    clampNumber(partial.smoothSeekMinStepRatio,    0.001, 0.2,  current.smoothSeekMinStepRatio    ?? 0.008),
        smoothSeekFocusMs:         clampNumber(partial.smoothSeekFocusMs,         150,  5000,  current.smoothSeekFocusMs         ?? 1400),
    };
}

// ═════════════════════════════════════════════════════════════════════

export class PlayerState {
    d: DomRefs;
    interaction: InteractionState;
    coords: CoordinateSystem;
    container: any;
    _storage: any;
    _presets: any;
    _offChannelSelection?: () => void;
    _spectro: any;
    WaveSurfer: any;
    _engine: any;
    _viewport: any;
    _perf: PerfOverlay;
    _crosshair: CrosshairController;
    _carrierLine: CarrierLineController;
    _toolbarFit: ToolbarFitController;
    _viewResize: ViewResizeController;
    _freqZoom: FrequencyZoomController;
    _waveformRenderer: WaveformRenderer;
    _toolbar: ToolbarController;
    _emitHostEvent: any;
    options: any;
    _viewMode: any;
    _showWaveform: any;
    _showSpectrogram: any;
    _showOverview: any;
    _overviewMode: OverviewMode = 'waveform';
    _waveformDisplay: WaveformDisplay = DEFAULT_WAVEFORM_DISPLAY;
    _waveformBandSig = '';
    _overviewRedrawTimer: ReturnType<typeof setTimeout> | null = null;
    _transportOverlay: any;
    _keyboardEnabled = true;
    _compactToolbarMode: any;
    _compactToolbarOpen: any;
    _settingsPanelOpen: any;
    _showWaveformTimeline: any;
    _playbackViewportConfig: any;
    sampleRateHz: any;
    ultrasoundInfo: UltrasoundInfo | null = null;
    /** Per-frequency activity of the loaded recording (auto vertical zoom, heterodyne carrier). */
    bandProfile: BandProfile | null = null;
    /** Zoom the frequency axis to where something happens after loading. */
    autoFreqView = true;
    /** The Auto button of the frequency zoom switches autoFreqView and the choice is remembered. */
    autoFreqToggle = false;
    /** Ask how to listen when an ultrasonic recording was loaded (unless a default was remembered). */
    ultrasoundPrompt = true;
    /** Toolbar item 'ultrasound': the listening controls show for ultrasonic recordings only. */
    listenOnlyUltrasound = false;
    _usDialog: UltrasoundDialog | null = null;
    /** Last detector settings, reused when the mode is picked from the transport bar. */
    detectorSettings = { carrierHz: 0, divisor: 10, envelope: false, pitchFactor: 10 };
    amplitudePeakAbs: number;
    transportState: any;
    _lastTimeReadoutText: any;
    _lastAriaKey = '';
    _lastAriaSlider: HTMLElement | null = null;
    _uiFrameId: any;
    /** Zoom (pps) + scroll position _drawViewport last drew, and in which frame. */
    _drawnViewport = '';
    _drawnViewportFrame: number | null = null;
    /** Ctrl+wheel zoom steps collected until the next frame. */
    _freqViewRedrawRafId = 0;
    _pendingWheelZoom: { factor: number; clientX: number; source: string } | null = null;
    _uiPending: any;
    _cleanups: any;
    target: any;
    name: any;
    message: any;
    userInitiated: any;
    /**
     * @param {HTMLElement} container
     * @param {any} WaveSurfer
     * @param {((event: string, detail: any) => void) | null} [emitHostEvent]
     * @param {PlayerOptions} [options]
     */
    constructor(container: HTMLElement, WaveSurfer: unknown, emitHostEvent: ((name: string, detail: unknown) => void) | null = null, options: any = {}) {
        if (!container) throw new Error('PlayerState: container element required');
        if (!WaveSurfer && !options.engine) throw new Error('PlayerState: WaveSurfer reference or options.engine required');

        this.container = container;
        this.autoFreqToggle = options.autoFreqToggle === true;
        this.autoFreqView = options.autoFreqView !== false;
        if (this.autoFreqToggle) this.autoFreqView = prefs.flag(AUTO_FREQ_KEY, this.autoFreqView);
        this.d = this._queryDom(container);
        if (this.autoFreqToggle) this._updateAutoFreqButton();
        /** @type {import('../infrastructure/storage/IStorage.ts').IStorage} */
        this._storage = options.storage ?? new LocalStorageAdapter();
        // Before any listener: invalid settings throw here, with nothing to clean up.
        const host = parseHostSpectrogramSettings(options.spectrogramSettings);
        this._offChannelSelection = onChannelSelectionChange(() => this._onChannelSelectionChanged());
        this._presets = new PresetManager(this.d, {
            onRegenerateSpectrogram: (opts: unknown) => { if (this.audioBuffer) this._regenerateSpectrogram(opts); },
            onStage1Rebuild: () => this._rebuildStage1(),
            storage: this._storage,
            defaultPreset: options.defaultPreset,
            hostSettings: host.dsp,
            // Wire DSP-parameter changes into the undo stack if one was injected.
            onDspCommand: options.onDspCommand ?? null,
            // Called during construction, before _engine exists.
            getSampleRate: () => this._engine?.audioBuffer?.sampleRate,
        });
        this._presets.populatePresetDropdown();
        this._presets.applyFavouritePresetControls();
        this.WaveSurfer = WaveSurfer;

        // ── AudioEngine: owns WaveSurfer, decoding, segment playback, volume state ──
        // Accepts an injected engine (e.g. MockAudioEngine) for headless/test use.
        // Typed as AudioEngine so TypeScript knows all concrete properties;
        // a MockAudioEngine injected via options.engine must satisfy AudioEngineBase.
        /** @type {AudioEngine} */
        this._engine = /** @type {AudioEngine} */ (options.engine instanceof AudioEngineBase
            ? options.engine
            : new AudioEngine(WaveSurfer, { container: this.d.audioEngineHost }));

        // A pause lands where the playhead is drawn (the media clock runs ahead of the sound)
        this._engine.shownPlaybackTime = () => {
            const c = this._viewport?._playheadClock?._c;
            return c && this.coords ? this.coords.scrollXToTime(c.pos) : null;
        };

        // ── Map AudioEngine events to PlayerState handlers ──────────────
        this._engine.addEventListener('uiupdate', (e: CustomEvent<any>) => this._scheduleUiUpdate(e.detail));
        this._engine.addEventListener('transportstatechange', (e: CustomEvent<any>) => {
            const { state, reason } = e.detail;
            this._setTransportState(state, reason);
        });
        this._engine.addEventListener('ready', () => {
            this._viewport._lastSelectionEmitAt = 0;
            this._viewport._lastSelectionStart  = NaN;
            this._viewport._lastSelectionEnd    = NaN;
        });
        this._engine.addEventListener('timeupdate', (e: CustomEvent<any>) => {
            this._perf.timeupdateEvents += 1;
            this._emit('timeupdate', e.detail);
        });
        this._engine.addEventListener('segmentstart', (e: CustomEvent<any>) => this._emit('segmentplaystart', e.detail));
        this._engine.addEventListener('listenmodechange', (e: CustomEvent<any>) => this._onListenModeChange(e.detail.mode));
        this._engine.addEventListener('segmentend', (e: CustomEvent<any>) => {
            this._usDialog?.previewEnded();
            this._emit('segmentplayend', e.detail);
        });
        this._engine.addEventListener('segmentloop', (e: CustomEvent<any>) => this._emit('segmentloop', e.detail));
        this._emitHostEvent = typeof emitHostEvent === 'function' ? emitHostEvent : null;
        this.options = options || {};
        this._viewMode = this.options.viewMode === 'waveform' || this.options.viewMode === 'spectrogram'
            ? this.options.viewMode
            : 'both';
        this._showWaveform = this._viewMode !== 'spectrogram';
        this._showSpectrogram = this._viewMode !== 'waveform';
        this._showOverview = this.options.showOverview !== false;
        this._overviewMode = this.options.overviewMode === 'spectrogram' ? 'spectrogram' : 'waveform';
        this._waveformDisplay = normalizeWaveformDisplay(this.options.waveformDisplay,
            normalizeWaveformDisplay(prefs.json(WAVEFORM_DISPLAY_KEY, null)));
        this._syncWaveformDisplayUi();
        this._transportOverlay = this.options.transportOverlay === true;
        this._keyboardEnabled = this.options.keyboardShortcuts !== false;
        this.ultrasoundPrompt = this.options.ultrasoundPrompt !== false;
        this._compactToolbarMode = this.options.compactToolbar && ['auto', 'on', 'off'].includes(this.options.compactToolbar)
            ? this.options.compactToolbar
            : 'auto';
        this._compactToolbarOpen = false;
        this._settingsPanelOpen = false;
        this._showWaveformTimeline = this.options.showWaveformTimeline !== false
            && !(this.options.transportOverlay && this._viewMode === 'waveform');
        this._playbackViewportConfig = this._sanitizePlaybackViewportConfig(this.options || {});

        // ── Spectrogram pipeline (data + rendering) ──
        this._spectro = new SpectrogramController(this.d);
        this._spectro.contrastRangeDb = host.contrastRangeDb;
        const cacheMax = this.options.spectrogramCacheMaxBytes;
        if (typeof cacheMax === 'number' && cacheMax >= 0) this._spectro.cacheMaxBytes = cacheMax;
        this._spectro.addEventListener('transportstatechange', (e: CustomEvent<any>) => {
            const { state, reason } = e.detail;
            this._setTransportState(state, reason);
        });
        this._spectro.addEventListener('progress',    (e: CustomEvent<any>) => this._emit('progress',     e.detail));
        this._spectro.addEventListener('computetime', (e: CustomEvent<any>) => this._emit('computeTime',  e.detail));
        this._spectro.addEventListener('ready',       (e: CustomEvent<any>) => { if (this._shownGeneration === this.loadGeneration) this._emit('ready', e.detail); });
        this._spectro.addEventListener('error',       (e: CustomEvent<any>) => this._emit('error',        e.detail));
        this._spectro.addEventListener('unavailable', (e: CustomEvent<any>) => this._spectrogramUnavailable(e.detail));
        this._spectro.addEventListener('scalechange', (e: CustomEvent<any>) => {
            this._emit('spectrogramscalechange', e.detail);
            this._updateCoords();
            this._createFrequencyLabels();
            this._freqZoom?.refresh();
        });
        // Tiles arrive one by one (several per task while a long file loads): one redraw per frame.
        this._spectro.addEventListener('needsredraw', () => {
            if (this._redrawFrame !== null) return;
            this._redrawFrame = requestAnimationFrame(() => {
                this._redrawFrame = null;
                this._updateCoords();
                this._createFrequencyLabels();
                this._drawSpectrogram();
                this._syncOverviewWindowToViewport();
                this._scheduleOverviewSpectrogram();
            });
        });

        // ── Audio / analysis state ──
        // audioBuffer and wavesurfer are owned by this._engine (accessed via getters)
        this.sampleRateHz = DEFAULT_SAMPLE_RATE;
        this.amplitudePeakAbs = 1;
        // volume, muted, preMuteVolume — owned by this._engine (accessed via getters)

        // ── Vertical frequency zoom viewport ──
        this._freqZoom = new FrequencyZoomController({
            d: {
                freqZoomResetBtn:   this.d.freqZoomResetBtn,
                freqScrollbar:      this.d.freqScrollbar,
                freqScrollbarThumb: this.d.freqScrollbarThumb,
                freqZoomSlider:     this.d.freqZoomSlider,
                freqZoomValue:      this.d.freqZoomValue,
            },
            getBoundedMaxFreq:  () => this.coords.boundedMaxFreq,
            onFreqViewChange:   () => {
                // Coords now (the next wheel step anchors on them), pixels once per frame.
                this._updateCoords();
                if (this._freqViewRedrawRafId) return;
                this._freqViewRedrawRafId = requestAnimationFrame(() => {
                    this._freqViewRedrawRafId = 0;
                    this._drawSpectrogram();
                    this._createFrequencyLabels();
                    this._scheduleUiUpdate({ time: this._getCurrentTime(), fromPlayback: false, immediate: true });
                });
            },
            emitZoomChange:     (pps) => this._emit('zoomchange', { pixelsPerSecond: pps }),
            getPixelsPerSecond: () => this.pixelsPerSecond,
        });

        // ── Interaction FSM (created before ViewportManager so it can be injected) ──
        this.interaction = new InteractionState();

        // ── Coordinate system (created before ViewportManager so it can be injected) ──
        this.coords = new CoordinateSystem();

        // ── Playback toggles ──
        // loopPlayback, playbackMode, _activeSegment*, _suppressNextPauseHandler,
        // _segmentPlayToken, _customSegmentPlayback, _lastTimeupdateEmitAt — owned by this._engine
        this.transportState = '';
        this._lastTimeReadoutText = '';
        this._uiFrameId = 0;
        this._uiPending = null;


        // ── ViewportManager ──
        const vLayout = {
            showSpectrogram: this._showSpectrogram,
            showWaveform:    this._showWaveform,
            showOverview:    this._showOverview,
            spectrogramHeight: Number(this.options.spectrogramHeight) > 0
                ? Number(this.options.spectrogramHeight) : DEFAULT_SPECTROGRAM_DISPLAY_HEIGHT,
            waveformHeight: DEFAULT_WAVEFORM_HEIGHT,
        };
        this._viewport = new ViewportManager({
            d:             this.d,
            coords:        this.coords,
            interaction:   this.interaction,
            layout:        vLayout,
            playbackViewportConfig: this._playbackViewportConfig,
            getAudioBuffer:  () => this.audioBuffer,
            getWavesurfer:   () => this.wavesurfer,
            scheduleUiUpdate: (detail?: any) => this._scheduleUiUpdate(detail as any),
            onRedrawNeeded: () => this._drawViewport(false),
            onZoomApplied:  () => { this._updateCoords(); this._syncTrackWidth(); },
            getSpectroHasData: () => this._spectro.hasData,
            onLensChange: (range) => this._waveformRenderer?.drawOverviewDetail(range),
            emit: (event: string, detail?: any) => this._emit(event, detail),
        });

        // ── Crosshair ──
        this._crosshair = new CrosshairController({
            d: this.d,
            getAudioBuffer: () => this.audioBuffer,
            getSpectro: () => this._spectro,
            getCoords: () => this.coords,
        });

        this._toolbarFit = new ToolbarFitController(container);

        // ── Heterodyne tuning line ──
        this._carrierLine = new CarrierLineController({
            d: this.d,
            getCoords: () => this.coords,
            getListenMode: () => this._engine.listenMode,
            setCarrier: (carrierHz) => this._setListenMode({ kind: 'heterodyne', carrierHz }),
            reveal: (hz) => {
                // Keep the zoom span, centre it on the carrier.
                const max = this.coords.boundedMaxFreq;
                const lo = this._freqZoom.min ?? 0;
                const hi = this._freqZoom.max ?? max;
                const span = hi - lo;
                const nLo = Math.min(Math.max(0, hz - span / 2), Math.max(0, max - span));
                this._freqZoom.set(nLo, Math.min(max, nLo + span));
            },
        });

        // ── View layout (persistent, not interaction-mode) ──
        this._viewResize = new ViewResizeController({
            d: this.d,
            interaction: this.interaction,
            initialWaveformHeight:    DEFAULT_WAVEFORM_HEIGHT,
            initialSpectrogramHeight: Number(this.options.spectrogramHeight) > 0
                ? Number(this.options.spectrogramHeight) : DEFAULT_SPECTROGRAM_DISPLAY_HEIGHT,
            getShowWaveform:     () => this._showWaveform,
            getShowSpectrogram:  () => this._showSpectrogram,
            getTransportOverlay: () => this._transportOverlay,
            getAudioBuffer:      () => this.audioBuffer,
            getSpectroHasData:   () => this._spectro.hasData,
            onDrawWaveform:      () => this._drawMainWaveform(),
            onDrawSpectrogram:   () => this._drawSpectrogram(),
            onAmplitudeLabels:   () => this._updateAmplitudeLabels(),
            getPrimaryScrollLeft: () => this._getPrimaryScrollLeft(),
            setLinkedScrollLeft:  (x) => this._setLinkedScrollLeft(x),
            emit:                 (e, d) => this._emit(e, d),
        });

        // ── WaveformRenderer ──
        this._waveformRenderer = new WaveformRenderer({
            d: {
                amplitudeCanvas:        this.d.amplitudeCanvas,
                waveformTimelineCanvas: this.d.waveformTimelineCanvas,
                waveformContent:        this.d.waveformContent,
                overviewCanvas:         this.d.overviewCanvas,
                overviewContainer:      this.d.overviewContainer,
                overviewDetailCanvas:   this.d.overviewDetailCanvas,
                overviewDetail:         this.d.overviewDetail,
                freqLabels:             this.d.freqLabels,
                amplitudeLabels:        this.d.amplitudeLabels,
            },
            getAudioBuffer:          () => this.audioBuffer,
            getAmplitudePeakAbs:     () => this.amplitudePeakAbs,
            getPixelsPerSecond:      () => this.pixelsPerSecond,
            getShowWaveform:         () => this._showWaveform,
            getShowOverview:         () => this._showOverview,
            getShowWaveformTimeline: () => this._showWaveformTimeline,
            getEffectiveWaveformHeight:    () => this._getEffectiveWaveformHeight(),
            getEffectiveSpectrogramHeight: () => this._getEffectiveSpectrogramHeight(),
            getCoords:               () => this.coords,
            scheduleUiUpdate:        () => this._scheduleUiUpdate({ time: this._getCurrentTime(), fromPlayback: false, immediate: true }),
            getScrollLeft:           () => this._getPrimaryScrollLeft(),
            getViewportWidth:        () => this._getViewportWidth(),
            getOverviewMode:         () => this._overviewMode,
            getWaveformDisplay:      () => this._waveformDisplay,
            getOverviewImage:        (cols: number) => this._spectro.overviewImage(cols),
        });

        // ── ToolbarController ──
        this._toolbar = new ToolbarController({
            container: this.container,
            d: {
                toolbarRoot:        this.d.toolbarRoot,
                compactMoreBtn:     this.d.compactMoreBtn,
                settingsToggleBtn:  this.d.settingsToggleBtn,
                settingsPanel:      null,
                playPauseBtn:       this.d.playPauseBtn,
                stopBtn:            this.d.stopBtn,
                jumpStartBtn:       this.d.jumpStartBtn,
                jumpEndBtn:         this.d.jumpEndBtn,
                backwardBtn:        this.d.backwardBtn,
                forwardBtn:         this.d.forwardBtn,
                followToggleBtn:    this.d.followToggleBtn,
                loopToggleBtn:      this.d.loopToggleBtn,
                crosshairToggleBtn: this.d.crosshairToggleBtn,
                fitViewBtn:         this.d.fitViewBtn,
                resetViewBtn:       this.d.resetViewBtn,
                autoContrastBtn:    this.d.autoContrastBtn,
                autoFreqBtn:        this.d.autoFreqBtn,
            },
            compactToolbarMode:  this._compactToolbarMode,
            transportOverlay:    this._transportOverlay,
            getFollowMode:       () => this.followMode,
            getLoopPlayback:     () => this.loopPlayback,
            setFollowPlayback:   (v) => { this.followPlayback = v; },
        });

        // ── Initial DOM setup ──
        this._applyLocalViewHeights();
        this._updateAmplitudeLabels();
        this._setInitialPlayheadPositions();
        this._updateToggleButtons();
        this._updateAriaPlaybackPosition(0);
        this._setCompactToolbarOpen(false);
        this._perf = new PerfOverlay({
            container: this.container,
            options: this.options,
            getTransportState: () => this.transportState,
        });
        this._setTransportState('idle', 'init');

        // ── Event listeners ──
        this._cleanups = [];
        this._bindEvents();

        // ── Restore persisted overview label section state ──
        if (this._storage.getItem('aw-label-section-collapsed') === '1') {
            this._toggleOverviewLabelSection(true);
        }

        if (this.options.enableTouchGestures !== false) {
            this._bindTouchGestures();
        }
        this._refreshCompactToolbarLayout();
        this._presets.updatePcenSectionDimming();
        requestAnimationFrame(() => this._refreshCompactToolbarLayout());
    }

    _emit(event: string, detail: unknown = {}) {
        if (!this._emitHostEvent) return;
        this._emitHostEvent(event, detail);
    }

    // ─── AudioEngine pass-through getters/setters ────────────────────
    // AudioEngine is the source of truth for all audio state.
    // These getters keep the rest of PlayerState working without renaming.

    get audioBuffer()               { return this._engine.audioBuffer; }
    get wavesurfer()                { return this._engine.wavesurfer; }
    get volume()                    { return this._engine.volume; }
    get muted()                     { return this._engine.muted; }
    get preMuteVolume()             { return this._engine.preMuteVolume; }
    get playbackMode()              { return this._engine.playbackMode; }
    get loopPlayback()              { return this._engine.loopPlayback; }

    set muted(v)                     { this._engine.muted = v; }
    set loopPlayback(v)              { this._engine.loopPlayback = v; }

    // ── Viewport state (proxy to ViewportManager) ────────────────────
    get pixelsPerSecond()  { return this._viewport.pixelsPerSecond; }
    set pixelsPerSecond(v) { this._viewport.pixelsPerSecond = v; }
    get windowStartNorm()  { return this._viewport.windowStartNorm; }
    set windowStartNorm(v) { this._viewport.windowStartNorm = v; }
    get windowEndNorm()    { return this._viewport.windowEndNorm; }
    set windowEndNorm(v)   { this._viewport.windowEndNorm = v; }
    get followMode()       { return this._viewport.followMode; }
    set followMode(v)      { this._viewport.followMode = v; }
    get followPlayback()   { return this._viewport.followPlayback; }
    set followPlayback(v)  { this._viewport.followPlayback = v; }
    get scrollSyncLock()   { return this._viewport.scrollSyncLock; }
    set scrollSyncLock(v)  { this._viewport.scrollSyncLock = v; }

    _sanitizePlaybackViewportConfig(partial = {}) {
        return sanitizePlaybackViewportConfig(partial, this._playbackViewportConfig || {});
    }

    updatePlaybackViewportConfig(partial = {}) {
        this._playbackViewportConfig = this._sanitizePlaybackViewportConfig(partial);
        if (this._playbackViewportConfig.followGuardLeftRatio >= this._playbackViewportConfig.followGuardRightRatio) {
            this._playbackViewportConfig.followGuardLeftRatio = 0.1;
            this._playbackViewportConfig.followGuardRightRatio = 0.8;
        }
        this._viewport?.updateConfig(this._playbackViewportConfig);
        this._emit('followconfigchange', { ...this._playbackViewportConfig });
        return { ...this._playbackViewportConfig };
    }

    getPlaybackViewportConfig() {
        return { ...this._playbackViewportConfig };
    }



    _perfOnFrame(ts: number) { this._perf.onFrame(ts); }

    _renderPerfOverlay() { this._perf.render(); }

    _setTransportState(nextState: string, reason = '') {
        if (!nextState || this.transportState === nextState) return;
        const fromState = this.transportState || '';
        if (!canTransitionTransportState(fromState, nextState)) {
            this._perf.blockedTransitions += 1;
            this._emit('transporttransitionblocked', { from: fromState, to: nextState, reason });
            return;
        }
        this.transportState = nextState;
        this._updatePlayPauseButton();
        this._perf.transitionEvents += 1;
        this._perf.lastTransition = `${fromState || '∅'} → ${nextState}${reason ? ` (${reason})` : ''}`;
        this._setPlayState((TRANSPORT_STATE_LABELS as any)[nextState] || nextState);
        this._emit('transportstatechange', { state: nextState, reason });
    }

    _updatePlayPauseButton() {
        const isPlaying = this.transportState === 'playing'
            || this.transportState === 'playing_loop'
            || this.transportState === 'playing_segment';
        this.d.playPauseBtn?.classList.toggle('playing', isPlaying);
    }

    _scheduleUiUpdate({
        time = this._getCurrentTime(),
        fromPlayback = false,
        centerView = false,
        emitSeek = false,
        immediate = false,
    }: { time?: number; fromPlayback?: boolean; centerView?: boolean; emitSeek?: boolean; immediate?: boolean } = {}) {
        this._uiPending = this._uiPending || {
            time: 0,
            fromPlayback: false,
            centerView: false,
            emitSeek: false,
        };
        this._uiPending.time = time;
        // A scroll-triggered update in the same frame must not drop the playback flag.
        this._uiPending.fromPlayback = this._uiPending.fromPlayback || fromPlayback;
        this._uiPending.centerView = this._uiPending.centerView || centerView;
        this._uiPending.emitSeek = this._uiPending.emitSeek || emitSeek;

        if (immediate) {
            if (this._uiFrameId) {
                cancelAnimationFrame(this._uiFrameId);
                this._uiFrameId = 0;
            }
            this._flushUiUpdate(performance.now());
            return;
        }
        if (this._uiFrameId) return;
        this._uiFrameId = requestAnimationFrame((ts) => this._flushUiUpdate(ts));
    }

    _flushUiUpdate(_ts: number) {
        this._uiFrameId = 0;
        const pending = this._uiPending;
        this._uiPending = null;
        if (!pending || !this.audioBuffer) return;
        this._perfOnFrame(_ts);
        this._perf.uiFlushes += 1;

        const duration = Math.max(0, this.audioBuffer.duration || 0);
        const t = clamp(pending.time || 0, 0, duration || pending.time || 0);
        this._updateTimeReadout(t);
        this._updatePlayhead(t, pending.fromPlayback);
        if (pending.centerView) this._centerViewportAtTime(t);
        if (pending.emitSeek) {
            this._perf.seekEvents += 1;
            this._emit('seek', {
                currentTime: t,
                duration: this.audioBuffer?.duration || 0,
            });
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  DOM Query (scoped to container)
    // ═════════════════════════════════════════════════════════════════

    _queryDom(root: HTMLElement) {
        const q = (id: string) => root.querySelector(`[data-aw="${id}"]`) as any;
        return {
            openFileBtn:            q('openFileBtn'),
            toolbarRoot:            q('toolbarRoot'),
            compactMoreBtn:         q('compactMoreBtn'),
            toolbarSecondary:       q('toolbarSecondary'),
            audioFile:              q('audioFile'),
            playPauseBtn:           q('playPauseBtn'),
            stopBtn:                q('stopBtn'),
            jumpStartBtn:           q('jumpStartBtn'),
            jumpEndBtn:             q('jumpEndBtn'),
            backwardBtn:            q('backwardBtn'),
            forwardBtn:             q('forwardBtn'),
            followToggleBtn:        q('followToggleBtn'),
            loopToggleBtn:          q('loopToggleBtn'),
            fitViewBtn:             q('fitViewBtn'),
            resetViewBtn:           q('resetViewBtn'),
            currentTimeDisplay:     q('currentTime'),
            totalTimeDisplay:       q('totalTime'),
            playStateDisplay:       q('playState'),
            viewRangeDisplay:       q('viewRange'),
            spectrogramCanvas:      q('spectrogramCanvas'),
            spectrogramContainer:   q('spectrogramContainer'),
            waveformContainer:      q('waveformContainer'),
            waveformWrapper:        q('waveformWrapper'),
            waveformContent:        q('waveformContent'),
            amplitudeLabels:        q('amplitudeLabels'),
            amplitudeCanvas:        q('amplitudeCanvas'),
            waveformTimelineCanvas: q('waveformTimelineCanvas'),
            waveformPlayhead:       q('waveformPlayhead'),
            audioEngineHost:        q('audioEngineHost'),
            playhead:               q('playhead'),
            canvasWrapper:          q('canvasWrapper'),
            canvasSizer:            q('canvasSizer'),
            viewSplitHandle:        q('viewSplitHandle'),
            spectrogramResizeHandle:q('spectrogramResizeHandle'),
            overviewCanvas:         q('overviewCanvas'),
            overviewContainer:      q('overviewContainer'),
            overviewWindow:         q('overviewWindow'),
            overviewHandleLeft:     q('overviewHandleLeft'),
            overviewHandleRight:    q('overviewHandleRight'),
            overviewLens:           q('overviewLens'),
            overviewDetail:         q('overviewDetail'),
            overviewDetailCanvas:   q('overviewDetailCanvas'),
            overviewDetailWindow:   q('overviewDetailWindow'),
            overviewDetailHandleLeft:  q('overviewDetailHandleLeft'),
            overviewDetailHandleRight: q('overviewDetailHandleRight'),
            overviewDetailRange:    q('overviewDetailRange'),
            overviewLabelTracks:    q('overviewLabelTracks'),
            overviewLabelSection:   q('overviewLabelSection'),
            overviewLabelToggle:    q('overviewLabelToggle'),
            overviewLabelTabs:      q('overviewLabelTabs'),
            overviewLabelTools:     q('overviewLabelTools'),
            overviewLabelTable:     q('overviewLabelTable'),
            overviewLabelTableResize: q('overviewLabelTableResize'),
            fileInfo:               q('fileInfo'),
            sampleRateInfo:         q('sampleRateInfo'),
            channelSelect:          q('channelSelect'),
            channelSettingRow:      q('channelSettingRow'),
            channelSettingSelect:   q('channelSettingSelect'),
            waveformScaleSelect:    q('waveformScaleSelect'),
            waveformRefSelect:      q('waveformRefSelect'),
            waveformDbRangeRow:     q('waveformDbRangeRow'),
            waveformDbRangeSelect:  q('waveformDbRangeSelect'),
            waveformRmsCheck:       q('waveformRmsCheck'),
            waveformBandSelect:     q('waveformBandSelect'),
            scaleSelect:            q('scaleSelect'),
            colourScaleSelect:      q('colourScaleSelect'),
            presetSelect:           q('presetSelect'),
            presetSaveBtn:          q('presetSaveBtn'),
            presetFavBtn:           q('presetFavBtn'),
            presetManageBtn:        q('presetManageBtn'),
            presetSaveRow:          q('presetSaveRow'),
            presetSaveInput:        q('presetSaveInput'),
            presetSaveConfirm:      q('presetSaveConfirm'),
            presetSaveCancel:       q('presetSaveCancel'),
            presetManagerPanel:     q('presetManagerPanel'),
            presetManagerList:      q('presetManagerList'),
            presetImportBtn:        q('presetImportBtn'),
            presetExportBtn:        q('presetExportBtn'),
            presetStatus:           q('presetStatus'),
            nMelsInput:             q('nMelsInput'),
            pcenGainInput:          q('pcenGainInput'),
            pcenBiasInput:          q('pcenBiasInput'),
            pcenRootInput:          q('pcenRootInput'),
            pcenTimeConstantInput:  q('pcenTimeConstantInput'),
            pcenEnabledCheck:       q('pcenEnabledCheck'),
            pcenSection:            q('pcenSection'),
            windowSizeSelect:       q('windowSize'),
            windowFunctionSelect:   q('windowFunction'),
            overlapSelect:          q('overlapSelect'),
            oversamplingSelect:     q('oversamplingSelect'),
            reassignedCheck:        q('reassignedCheck'),
            noiseReductionCheck:    q('noiseReductionCheck'),
            claheCheck:             q('claheCheck'),
            showCentroidCheck:      q('showCentroidCheck'),
            showF0Check:            q('showF0Check'),
            showRidgesCheck:        q('showRidgesCheck'),
            qualitySlider:          q('qualitySlider'),
            qualityLevelDisplay:    q('qualityLevelDisplay'),
            zoomSlider:             q('zoomSlider'),
            zoomValue:              q('zoomValue'),
            zoomInBtn:              q('zoomInBtn'),
            zoomOutBtn:             q('zoomOutBtn'),
            maxFreqModeSelect:      q('maxFreqModeSelect'),
            maxFreqSelect:          q('maxFreqSelect'),
            colorSchemeSelect:      q('colorSchemeSelect'),
            highlightRow:           q('highlightRow'),
            highlightColorInput:    q('highlightColorInput'),
            highlightFromSlider:    q('highlightFromSlider'),
            highlightFromValue:     q('highlightFromValue'),
            highlightBgInput:       q('highlightBgInput'),
            loupeModeSelect:        q('loupeModeSelect'),
            labelDenseSelect:       q('labelDenseSelect'),
            loupeDetailCheck:       q('loupeDetailCheck'),
            freqLabels:             q('freqLabels'),
            freqZoomResetBtn:       q('freqZoomResetBtn'),
            freqAxisSpacer:         q('freqAxisSpacer'),
            freqZoomSlider:         q('freqZoomSlider'),
            freqZoomInBtn:          q('freqZoomInBtn'),
            freqZoomOutBtn:         q('freqZoomOutBtn'),
            freqZoomValue:          q('freqZoomValue'),
            freqAutoBtn:            q('freqAutoBtn'),
            freqScrollbar:          q('freqScrollbar'),
            freqScrollbarThumb:     q('freqScrollbarThumb'),
            volumeToggleBtn:        q('volumeToggleBtn'),
            volumeIcon:             q('volumeIcon'),
            volumeWaves:            q('volumeWaves'),
            volumeSlider:           q('volumeSlider'),
            normalizeBtn:           q('normalizeBtn'),
            slowdownSelect:         q('slowdownSelect'),
            ultrasoundChip:         q('ultrasoundChip'),
            listenParam:            q('listenParam'),
            listenCarrierField:     q('listenCarrierField'),
            listenCarrier:          q('listenCarrier'),
            listenDivisor:          q('listenDivisor'),
            gainModeSelect:         q('gainModeSelect'),
            floorSlider:            q('floorSlider'),
            ceilSlider:             q('ceilSlider'),
            floorLabel:             q('floorLabel'),
            ceilLabel:              q('ceilLabel'),
            floorValue:             q('floorValue'),
            ceilValue:              q('ceilValue'),
            autoContrastBtn:        q('autoContrastBtn'),
            autoFreqBtn:            q('autoFreqBtn'),
            crosshairToggleBtn:     q('crosshairToggleBtn'),
            crosshairCanvas:        q('crosshairCanvas'),
            crosshairReadout:       q('crosshairReadout'),
            recomputingOverlay:     q('recomputingOverlay'),
            settingsToggleBtn:      q('settingsToggleBtn'),
            settingsPanel:          q('settingsPanel'),
            settingsPanelClose:     q('settingsPanelClose'),
        };
    }

    // ═════════════════════════════════════════════════════════════════
    //  Disposal
    // ═════════════════════════════════════════════════════════════════

    /** Band profile, ultrasound guess and amplitude peak of the selected channel(s). */
    async _updateChannelAnalysis() {
        const buf = this._engine.audioBuffer;
        const samples = buf ? selectedSamples(buf) : null;
        const sr = this.sampleRateHz;
        // Sliced: on hours of audio the scan would block the page for ~0.25 s.
        const profile = samples ? await computeBandProfileAsync(samples, sr) : null;
        if (this._engine.audioBuffer !== buf || (buf && selectedSamples(buf) !== samples)) return; // superseded
        this.bandProfile = profile;
        this.ultrasoundInfo = samples ? analyzeUltrasound(samples, sr, this._engine.guano, this.bandProfile) : null;
        this._updateUltrasoundChip();
        this._emit('ultrasoundinfo', this.ultrasoundInfo);
        this.amplitudePeakAbs = samples ? envelopePeakAbs(samples) : 0;
        this._updateNormalizeBtn();
        this._updateAmplitudeLabels();
    }

    /** Channel pickers (status bar, settings); only shown for multichannel recordings. */
    _updateChannelSelect() {
        const n = this._engine.audioBuffer?.numberOfChannels ?? 1;
        if (this.d.channelSettingRow) this.d.channelSettingRow.hidden = n <= 1;
        for (const sel of [this.d.channelSelect, this.d.channelSettingSelect]) {
            if (!sel) continue;
            if (sel === this.d.channelSelect) sel.hidden = n <= 1;
            if (n <= 1) continue;
            const opts: ChannelSelection[] = [{ mode: 'mix' }, ...Array.from({ length: n }, (_, c) => ({ mode: 'single' as const, channel: c }))];
            sel.replaceChildren(...opts.map((o) => new Option(channelLabel(o, n), channelSelectionKey(o))));
            sel.value = channelSelectionKey(effectiveSelection(getChannelSelection(), n));
        }
    }

    /** Number of channels of the loaded recording (0 before one is loaded). */
    get channelCount(): number { return this._engine.audioBuffer?.numberOfChannels ?? 0; }

    _onChannelSelectionChanged() {
        this._updateChannelSelect();
        if (!this._engine.audioBuffer) return;
        const buffer = this._engine.audioBuffer;
        this._drawMainWaveform();
        this._drawOverviewWaveform();
        // Hidden, the spectrogram is recomputed only when shown again.
        this._regenerateSpectrogram();
        // Same shape as BirdNETPlayer.getChannel().
        const sel = getChannelSelection(), n = this.channelCount;
        this._emit('channelselectionchange', {
            channel: toChannelOption(sel), effective: toChannelOption(effectiveSelection(sel, Math.max(1, n))), channels: n,
        });
        // The amplitude peak changes with the channel: draw again with it.
        void this._updateChannelAnalysis().then(() => {
            if (this._engine.audioBuffer !== buffer) return;
            this._drawMainWaveform();
            this._drawOverviewWaveform();
        });
    }

    _disposed = false;

    dispose() {
        this._disposed = true;
        this._usDialog?.dispose();
        this._usDialog = null;
        if (this._redrawFrame !== null) cancelAnimationFrame(this._redrawFrame);
        this._redrawFrame = null;
        this._offChannelSelection?.();
        this._stopCustomSegmentPlayback('stopped', this._getCurrentTime());
        this._viewport.dispose();
        this._crosshair.dispose();
        this._carrierLine.dispose();
        this._toolbarFit.dispose();
        this._viewResize.dispose();
        this._freqZoom.dispose();
        this._toolbar.dispose();
        if (this._uiFrameId) {
            cancelAnimationFrame(this._uiFrameId);
            this._uiFrameId = 0;
        }
        this._perf.dispose();
        for (let i = this._cleanups.length - 1; i >= 0; i--) this._cleanups[i]();
        this._cleanups.length = 0;
        this._presets.dispose();
        this._spectro.destroy();
        this._engine.destroy();
        for (const c of [this.d.amplitudeCanvas, this.d.overviewCanvas, this.d.overviewDetailCanvas]) releaseThemeRedraw(c);
        this._spectroGenerationFor = null;
    }

    // ═════════════════════════════════════════════════════════════════
    //  File Loading
    // ═════════════════════════════════════════════════════════════════

    /** Bumped whenever another recording starts loading: work begun on the old one can tell. */
    loadGeneration = 0;
    /** The generation whose audio the spectrogram shows. */
    _shownGeneration = 0;

    /**
     * Another recording is about to be opened (its file may still have to be fetched): what is
     * loading now must not appear or be reported as ready any more.
     */
    dropPendingLoad() {
        this.loadGeneration++;
        (this._engine as { dropPendingLoad?: () => void }).dropPendingLoad?.();
    }

    /** The recording opened now has no audio: the one before must not be taken for it. */
    unload() {
        this.dropPendingLoad();
        this._usDialog?.close(null);
        this._engine.unload();
        this._spectro.clearAudio();
        this._waveformRenderer.resetOverview();
        this._spectroGenerationFor = null;
        this.bandProfile = null;
        this.ultrasoundInfo = null;
        this._updateUltrasoundChip();
        this._emit('ultrasoundinfo', null);
        for (const c of [this.d.spectrogramCanvas, this.d.amplitudeCanvas, this.d.overviewCanvas, this.d.overviewDetailCanvas]) {
            releaseThemeRedraw(c);
            c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
        }
        if (this.d.recomputingOverlay) this.d.recomputingOverlay.hidden = true;
        if (this.d.totalTimeDisplay) this.d.totalTimeDisplay.textContent = formatTime(0);
        if (this.d.currentTimeDisplay) this.d.currentTimeDisplay.textContent = formatTime(0);
        if (this.d.sampleRateInfo) this.d.sampleRateInfo.textContent = '';
        if (this.d.channelSelect) this.d.channelSelect.hidden = true;
        // an error stays to be read
        if (this.d.fileInfo && this.transportState !== 'error') {
            this.d.fileInfo.innerHTML = '<span class="statusbar-label">No file</span>';
            this.d.fileInfo.classList.remove('loading');
        }
        this._setTransportEnabled(false);
        this._setTransportState('idle', 'unload');
    }

    async _handleFileSelect(e: Event) {
        const input = e.target as HTMLInputElement | null;
        const file = input?.files?.[0] ?? null;
        if (!file) return;
        await this.loadFile(file).catch(() => {}); // error already shown in the status bar
    }

    async loadFile(file: File) {
        if (!file) return;
        const generation = ++this.loadGeneration;

        this.d.fileInfo!.innerHTML = `<span class="statusbar-label">${escapeHtml(file.name)}</span>`;
        this.d.fileInfo!.classList.add('loading');
        this._setTransportState('loading', 'file-load');

        try {
            const result = await this._engine.loadFromFile(file);
            if (generation !== this.loadGeneration) return;
            await this._onAudioLoaded(result, file.name, 'file-loaded', file);
        } catch (error) {
            if (this._disposed || generation !== this.loadGeneration) return;   // another recording was opened meanwhile
            this._onAudioLoadError(error, 'file');
            throw error;
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  Load from URL (programmatic)
    // ═════════════════════════════════════════════════════════════════

    /** @param localPath  file path behind `url` (desktop app), enables the native spectrogram. */
    async loadUrl(url: string, localPath: string | null = null) {
        const generation = ++this.loadGeneration;
        this.d.fileInfo!.innerHTML = `<span class="statusbar-label">Loading…</span>`;
        this.d.fileInfo!.classList.add('loading');
        this._setTransportState('loading', 'url-load');

        try {
            const overlay = this.d.recomputingOverlay;
            const mb = (n: number) => (n / 1048576).toFixed(1);
            let lastPaint = 0;
            const result = await this._engine.loadFromUrl(url, (stage: 'download' | 'decode', loaded = 0, total = 0) => {
                if (!overlay) return;
                overlay.hidden = false;
                if (stage === 'decode') {
                    setOverlayContent(overlay, 'Decoding audio…', { progress: null });
                    return;
                }
                const now = performance.now();
                if (loaded && loaded !== total && now - lastPaint < 100) return;
                lastPaint = now;
                setOverlayContent(overlay, 'Loading audio…', {
                    detail: total ? `${mb(loaded)} / ${mb(total)} MB` : loaded ? `${mb(loaded)} MB` : '',
                    progress: total ? loaded / total : null,
                });
            });
            if (generation !== this.loadGeneration) return;
            const name = decodeURIComponent(
                new URL(url, location.href).pathname.split('/').pop() || 'audio',
            );
            // The downloaded bytes, named by the URL (identifies it for the WASM tile cache). WAVs are
            // then sliced straight from this blob; other formats use the decoded buffer.
            const blob = this._engine.sourceBlob;
            const sourceRef = blob
                ? new File([blob], url, { type: blob.type, lastModified: 0 })
                : new File([], url, { type: 'application/x-audio-url', lastModified: 0 });
            await this._onAudioLoaded(result, name, 'url-loaded', sourceRef, localPath);
        } catch (error) {
            if (this._disposed || generation !== this.loadGeneration) return;   // another recording was opened meanwhile
            this._onAudioLoadError(error, 'url');
            throw error;
        }
    }

    /**
     * The waveform canvases remember what they last drew, audio included, to redraw on a theme
     * change. A canvas that is not drawn for the new recording (the detail strip stays hidden
     * for short ones) would otherwise keep the previous recording in memory.
     */
    _forgetPreviousRecording() {
        for (const c of [this.d.amplitudeCanvas, this.d.overviewCanvas, this.d.overviewDetailCanvas]) {
            if (c) (c as any)._aw_lastRender = null;
        }
    }

    async _onAudioLoaded({ duration, sampleRate }: { duration: number; sampleRate: number }, displayName: string, readyReason?: string, sourceFile: File | null = null, sourcePath: string | null = null) {
        if (this._disposed) return;
        this.sampleRateHz = sampleRate;
        this._usDialog?.close(null);
        this._setTimeExpansion(1);
        this.detectorSettings.carrierHz = 0;
        this._freqZoom.resetSilent();
        const buffer = this._engine.audioBuffer, generation = this.loadGeneration;
        await this._updateChannelAnalysis();
        if (this._engine.audioBuffer !== buffer || generation !== this.loadGeneration) return; // another file was loaded meanwhile
        this._shownGeneration = generation;
        // Here, not earlier: until now a theme change still redraws the old waveforms
        this._forgetPreviousRecording();
        this._updateChannelSelect();
        if (this._engine.audioBuffer) {
            this._spectro.setAudio(this._engine.audioBuffer, sampleRate, sourceFile, sourcePath);
            this._presets.syncQualitySlider();
        }
        this._spectro.updateMaxFreqOptions(sampleRate);

        const start = this._engine.recordingStart ?? null;
        const startHtml = start
            ? ` <span title="Recording start (from ${escapeHtml(start.source === 'fileName' ? 'the file name' : `${start.source} metadata`)})">· ${escapeHtml(formatRecordingStart(start))}</span>`
            : '';
        this.d.fileInfo!.innerHTML = `<span class="statusbar-label">${escapeHtml(displayName)}</span> <span>${formatTime(duration)}</span>${startHtml}`;
        if (this.d.sampleRateInfo) this.d.sampleRateInfo.textContent = `${sampleRate} Hz`;
        if (this.d.totalTimeDisplay) this.d.totalTimeDisplay.textContent = formatTime(duration);
        if (this.d.currentTimeDisplay) this.d.currentTimeDisplay.textContent = formatTime(0);

        this._setPixelsPerSecond(DEFAULT_ZOOM_PPS, false);
        this._setTransportEnabled(true);
        this._updateToggleButtons();
        this._setTransportState('ready', readyReason);
        this.d.fileInfo?.classList.remove('loading');

        // The waveform only needs the decoded audio: show it while the
        // spectrogram (a pyramid for long files) is still being computed.
        this._syncTrackWidth();
        this._drawMainWaveform();
        this._waveformRenderer.resetOverview();
        this._drawOverviewWaveform();
        this._syncOverviewWindowToViewport();

        // Hidden, the spectrogram is computed only once it is shown (setViewMode);
        // until then nothing else ends the loading overlay.
        if (this._showSpectrogram) await this._generateSpectrogram();
        else if (this.d.recomputingOverlay) this.d.recomputingOverlay.hidden = true;
        if (this._disposed || generation !== this.loadGeneration) return;
        this._offerUltrasoundListening();
        this._drawMainWaveform();
        this._drawOverviewWaveform();
        this._seekToTime(0, true);
    }

    /** Too long for an in-memory spectrogram and no tile storage: show the waveform and say why. */
    _spectrogramUnavailable(detail: { reason: string }) {
        if (this._viewMode !== 'waveform') this._setViewMode('waveform');
        const info = this.d.fileInfo;
        if (info && !info.querySelector('[data-aw="spectrogramUnavailable"]')) {
            const note = document.createElement('span');
            note.dataset.aw = 'spectrogramUnavailable';
            note.textContent = '· Spectrogram unavailable';
            note.title = 'This recording is too long to compute its spectrogram in memory, and the browser '
                + 'has no storage space left for spectrogram tiles (e.g. in a private window). '
                + 'Use a normal window or free up disk space, then reload the file.';
            info.append(' ', note);
        }
        this._emit('spectrogramUnavailable', detail);
    }

    _redrawFrame: number | null = null;
    _spectroGeneration: Promise<void> | null = null;
    _spectroGenerationFor: AudioBuffer | null = null;
    _spectroStale = false;

    /**
     * Spectrogram settings the host app fixes (see HostSpectrogramSettings); replaces the
     * previous ones. A loaded recording is drawn again when they changed.
     */
    setSpectrogramSettings(settings: HostSpectrogramSettings | null, { redraw = true }: { redraw?: boolean } = {}) {
        const { dsp, contrastRangeDb } = parseHostSpectrogramSettings(settings);
        const before: Record<string, unknown> = this._presets.getCurrentPresetSettings();
        const rangeChanged = this._spectro.contrastRangeDb !== contrastRangeDb;
        this._presets.setHostSettings(dsp);
        this._spectro.contrastRangeDb = contrastRangeDb;
        if (!redraw || !this.audioBuffer) return;
        const after: Record<string, unknown> = this._presets.getCurrentPresetSettings();
        const changed = Object.keys({ ...before, ...after })
            .filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
        // Only the spectrogram values need a new run; colours and contrast reuse them.
        if (changed.some(k => k !== 'colorScheme')) {
            this._regenerateSpectrogram({ autoAdjust: true });
            return;
        }
        if (!this._spectro.hasData) return;
        const recontrast = rangeChanged && (this.d.gainModeSelect?.value || 'auto') === 'auto';
        // As the contrast button does: new sliders, then rebuild the colours.
        if (recontrast) this._spectro.autoContrast(false);
        if (changed.length) {
            this._rebuildStage1();
        } else if (recontrast) {
            this._spectro.buildBaseImage(this._presets.currentColorScheme);
            this._drawSpectrogram();
        }
    }

    /** Recolour the computed spectrogram (colour scheme, noise reduction, CLAHE). */
    _rebuildStage1() {
        if (!this._spectro.hasData || this._spectro.externalImage) return;
        this._spectro.buildGrayscale();
        this._spectro.buildBaseImage(this._presets.currentColorScheme);
        this._drawSpectrogram();
    }

    /** Recompute after a setting changed; a hidden spectrogram waits until it is shown. */
    _regenerateSpectrogram(opts?: unknown) {
        if (!this._showSpectrogram) { this._spectroStale = true; return; }
        void this._spectro.generate(opts as any);
    }

    _generateSpectrogram(): Promise<void> {
        const buffer = this.audioBuffer;
        // Until _onAudioLoaded hands the buffer to the controller it would compute the previous file.
        if (!buffer || this._spectro.currentAudio !== buffer) return Promise.resolve();
        if (this._spectroGeneration && this._spectroGenerationFor === buffer) {
            // A setting changed while hidden after this run started: compute again once it ends.
            if (!this._spectroStale) return this._spectroGeneration;
            return this._spectroGeneration.then(() => (this._spectroStale && this._showSpectrogram ? this._generateSpectrogram() : undefined));
        }
        this._spectroStale = false;
        this._spectroGenerationFor = buffer;
        const generation: Promise<void> = (async () => {
            await this._spectro.generate({ autoAdjust: true });
            if (this.audioBuffer !== buffer) return;
            if (this.autoFreqView) this.applyAutoFreqView();
            this._createFrequencyLabels();
            this._drawOverviewWaveform();
        })().finally(() => {
            if (this._spectroGeneration === generation) this._spectroGeneration = null;
        });
        this._spectroGeneration = generation;
        return generation;
    }

    /** Which analysis views are visible: 'both', 'waveform' or 'spectrogram'. */
    _setViewMode(mode: string) {
        const next = mode === 'waveform' || mode === 'spectrogram' ? mode : 'both';
        if (next === this._viewMode) return;
        const shell = this.container.classList.contains('daw-shell')
            ? this.container
            : this.container.querySelector('.daw-shell');
        shell?.classList.remove(`view-mode-${this._viewMode}`);
        shell?.classList.add(`view-mode-${next}`);
        this._viewMode = next;
        this.options.viewMode = next;
        this._showWaveform = next !== 'spectrogram';
        this._showSpectrogram = next !== 'waveform';
        this._viewport.updateLayout({ showSpectrogram: this._showSpectrogram, showWaveform: this._showWaveform });
        this._invalidateSpectrogramHeightCache();
        this._applyLocalViewHeights();
        this._drawnViewport = '';
        if (this._showSpectrogram && this.audioBuffer && (!this._spectro.hasData || this._spectroStale)) {
            void this._generateSpectrogram().then(() => this._drawViewport(false));
        }
        this._drawViewport(false);
        this._emit('viewmodechange', { mode: next });
    }

    _updateAutoFreqButton() {
        if (!this.d.freqAutoBtn) return;
        this.d.freqAutoBtn.setAttribute('aria-pressed', String(this.autoFreqView));
        this.d.freqAutoBtn.title = 'Auto frequency range: on fits every recording to where the calls are, off shows the full range';
    }

    toggleAutoFreqView() {
        this.options.autoFreqView = !this.autoFreqView;
        this.setAutoFreqView(!this.autoFreqView);
        prefs.setFlag(AUTO_FREQ_KEY, this.autoFreqView);
    }

    /** Whether a new spectrogram zooms the frequency view to its content; off shows the full range. */
    setAutoFreqView(on: boolean) {
        this.autoFreqView = on;
        if (this.autoFreqToggle) this._updateAutoFreqButton();
        if (on) {
            if (this.bandProfile) this.applyAutoFreqView();
        } else if (this.bandProfile || this.audioBuffer) {
            this._freqZoom.reset();
            this._freqZoom.refresh();
        }
    }

    /** Zoom the frequency axis to 0 … top of the activity (no-op when it spans the whole range). */
    applyAutoFreqView(): boolean {
        const top = this.bandProfile ? autoViewMaxHz(this.bandProfile) : null;
        const bounded = this.coords.boundedMaxFreq;
        if (top == null || !(bounded > 0) || top >= bounded * 0.85) {
            this._freqZoom.reset();
            this._freqZoom.refresh();
            return false;
        }
        this._freqZoom.set(0, top);
        return true;
    }

    _onAudioLoadError(error: any, source: string) {
        console.error(`Error loading audio (${source}):`, error);
        this._setTransportState('error', `${source}-load-failed`);
        if (this.d.fileInfo) {
            this.d.fileInfo.classList.remove('loading');
            const msg = error?.message || String(error);
            this.d.fileInfo.innerHTML = `<span class="statusbar-label" title="${escapeHtml(msg)}">⚠ Could not load audio: ${escapeHtml(msg)}</span>`;
        }
        if (this.d.recomputingOverlay) this.d.recomputingOverlay.hidden = true;
        this._emit('error', { message: error?.message || String(error), source });
    }

    // ═════════════════════════════════════════════════════════════════
    //  Transport Controls
    // ═════════════════════════════════════════════════════════════════

    _togglePlayPause() { this._engine.playPause(); }

    _stopPlayback() { this._engine.stop(); }

    playSegment(startSec: number, endSec: number, options: any = {}) {
        this._engine.playSegment(startSec, endSec, options);
    }

    playBandpassedSegment(startSec: number, endSec: number, freqMinHz: number, freqMaxHz: number, options: any = {}) {
        this._engine.playBandpassedSegment(startSec, endSec, freqMinHz, freqMaxHz, options);
    }

    updateActiveSegmentFromLabel(label: any) {
        this._engine.updateActiveSegmentFromLabel(label);
    }

    /**
     * Stop any custom segment playback.
     * @param {string} [reason]
     * @param {number|null} [targetTimeSec]
     */
    _stopCustomSegmentPlayback(reason = 'stopped', targetTimeSec = null) {
        this._engine.stopSegmentPlayback(reason, targetTimeSec);
    }

    _clearPlaybackFilter() {
        this._engine._clearPlaybackFilter();
    }

    _seekToTime(timeSec: number, centerView = false, options: any = {}) {
        if (!this.audioBuffer) return;
        if (options.userInitiated) {
            this._viewport.markSeekFocus();
        }
        // Delegate to engine — handles custom segment stop, clamp, wavesurfer.setTime, onUiUpdate
        this._engine.seekToTime(timeSec, centerView, options);
        // Paused click near the view edge: glide so the playhead sits at the follow target.
        if (options.userInitiated && !centerView && this.followPlayback && !this.wavesurfer?.isPlaying()) {
            this._viewport.revealSeekTarget(timeSec);
        }
    }

    _seekByDelta(deltaSec: number) {
        if (!this.audioBuffer) return;
        this._seekToTime(this._getCurrentTime() + deltaSec, false);
    }

    _getCurrentTime() { return this._engine.getCurrentTime(); }

    _updateTimeReadout(t: number) {
        const nextText = formatTime(t);
        if (nextText !== this._lastTimeReadoutText) {
            this._lastTimeReadoutText = nextText;
            if (this.d.currentTimeDisplay) this.d.currentTimeDisplay.textContent = nextText;
        }
        this._updateAriaPlaybackPosition(t);
    }

    _updateAriaPlaybackPosition(currentTimeSec: number) {
        const slider = this.d.canvasWrapper;
        if (!slider) return;
        const duration = this.audioBuffer?.duration || 0;
        const now = clamp(currentTimeSec || 0, 0, duration || currentTimeSec || 0);
        // Runs every frame during playback; the announced value has tenth-second steps.
        const key = `${formatTime(now)}|${duration}`;
        if (key === this._lastAriaKey && slider === this._lastAriaSlider) return;
        this._lastAriaKey = key;
        this._lastAriaSlider = slider;
        slider.setAttribute('aria-valuemin', '0');
        slider.setAttribute('aria-valuemax', String(duration.toFixed(3)));
        slider.setAttribute('aria-valuenow', String(now.toFixed(3)));
        slider.setAttribute('aria-valuetext', `${formatTime(now)} of ${formatTime(duration)}`);
    }

    // ═════════════════════════════════════════════════════════════════
    //  Playhead & Follow
    // ═════════════════════════════════════════════════════════════════

    _updatePlayhead(currentTime: number, fromPlayback: boolean) {
        if (!this.audioBuffer) return;

        // Smooth on every update while playing (follow scrolls also trigger
        // updates); resetting on those made the playhead flip raw/smoothed.
        const playing  = !!this.wavesurfer?.isPlaying();
        // Playback positions come from a coarse media clock; smooth them so the
        // playhead (and the follow scroll derived from it) moves evenly.
        // Known rate: recording seconds per real second = the media element's playback rate.
        const rate = Number(this.wavesurfer?.getPlaybackRate?.()) || 1;
        // Through the output context the media clock runs ahead of the sound by its latency.
        const latency = playing && !this._engine._customSegmentPlayback ? (this._engine.outputLatency?.() ?? 0) : 0;
        const position = this._viewport.smoothPlaybackPosition(this.coords.timeToScrollX(currentTime), playing,
            this.coords.timeToScrollX(rate) / 1000, this.coords.timeToScrollX(latency * rate));

        // Follow-mode scroll — delegated to ViewportManager
        if (fromPlayback && playing && this.followPlayback) {
            this._viewport.applyFollowScroll(position);
        }

        // Smooth follow pins the playhead to a screen spot once settled.
        const shownX = this._viewport.pinnedPlayheadX(playing) ?? position;
        if (this.d.playhead) this.d.playhead.style.transform = `translateX(${shownX}px)`;
        if (this.d.waveformPlayhead) this.d.waveformPlayhead.style.transform = `translateX(${shownX}px)`;

        this._syncOverviewWindowToViewport();

        if (!this._engine._customSegmentPlayback && this._engine._activeSegmentEnd != null && currentTime >= this._engine._activeSegmentEnd - 0.005) {
            const start = this._engine._activeSegmentStart ?? 0;
            const end = this._engine._activeSegmentEnd;
            if (this.loopPlayback && this.wavesurfer?.isPlaying()) {
                this._seekToTime(start, false, { allowCustomPlayback: true });
                this._emit('segmentloop', { start, end, filter: 'none' });
                return;
            }
            this._engine.endNormalSegment(end);
            this._setTransportState('stopped', 'segment-end');
            this._emit('segmentplayend', { end });
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  Spectrogram — thin wrappers around SpectrogramController
    // ═════════════════════════════════════════════════════════════════

    /** Build draw-params object from current viewport/layout state. */
    _getSpectrogramDrawParams() {
        return {
            show:           this._showSpectrogram,
            pixelsPerSecond: this.pixelsPerSecond,
            freqViewMin:    this._freqZoom.min,
            freqViewMax:    this._freqZoom.max,
            effectiveHeight: this._getEffectiveSpectrogramHeight(),
            colorScheme:    this._presets.currentColorScheme,
            currentTime:    this._getCurrentTime(),
            scrollLeft:     this.d.canvasWrapper?.scrollLeft ?? 0,
            viewportWidth:  this.d.canvasWrapper?.clientWidth ?? 0,
            coords:         this.coords,
        };
    }

    /** Render the spectrogram with current viewport state. */
    _drawSpectrogram() {
        if (!this._showSpectrogram) return;
        if (!this._spectro.hasData) return;
        // Not displayed (another tab of the page): a width of 0 would mean the full recording,
        // hundreds of MB of canvas. The resize observer draws once the player is shown again.
        if (this.d.canvasWrapper?.clientWidth === 0) return;
        // The bin mapping (nMels, maxFreq, zoom) must be current for draw(); the
        // second update picks up the canvas height draw() may have changed.
        this._updateCoords();
        this._spectro.draw(this._getSpectrogramDrawParams());
        // Display changes (colors, contrast, noise reduction) end here too; the image is cached.
        this._scheduleOverviewSpectrogram();
        this._updateCoords();
        this._carrierLine.update();
        this._scheduleUiUpdate({ time: this._getCurrentTime(), fromPlayback: false, immediate: true });
    }

    /**
     * Spectrogram + waveform for the current scroll / zoom, drawn once per view:
     * setting scrollLeft (overview drag, zoom) draws right away, and the scroll
     * event that follows (often a frame later) only echoes that position, so
     * `fromScroll` skips a view already drawn. Other requests skip it only
     * within the same frame, since other state may have changed meanwhile.
     */
    _drawViewport(fromScroll: boolean) {
        const key = `${this.pixelsPerSecond}|${this._viewport.getPrimaryScrollLeft()}`;
        const frame = document.timeline?.currentTime as number | null ?? null;
        if (key === this._drawnViewport && (fromScroll || frame === this._drawnViewportFrame)) return;
        if (this._spectro.hasData) this._drawSpectrogram();
        this._drawMainWaveform();
        this._drawnViewport = key;
        this._drawnViewportFrame = frame;
    }

    /** Scroll extent for the current zoom, ahead of the (per-frame) redraw. */
    _syncTrackWidth() {
        if (!this.audioBuffer) return;
        const w = `${Math.max(1, Math.floor(this.audioBuffer.duration * this.pixelsPerSecond))}px`;
        for (const el of [this.d.canvasSizer, this.d.waveformContent]) {
            if (el && el.style.width !== w) el.style.width = w;
        }
    }

    // The remaining pipeline methods (_generateSpectrogram, _setExternalSpectrogram,
    // _setExternalSpectrogramImage, _autoContrast, _autoFrequency, _buildSpectrogramGrayscale,
    // etc.) now live in SpectrogramController. PlayerState delegates via this._spectro.

    // ── OLD PIPELINE METHODS DELETED — see SpectrogramController.ts ──

    // ── Volume ──────────────────────────────────────────────────────

    _setVolume(val: unknown) {
        this._engine.setVolume(val);
        this._updateVolumeIcon();
    }

    get normalize() { return !!this._engine.normalize; }

    _setNormalize(on: boolean) {
        this._engine.setNormalize(on);
        this._updateNormalizeBtn();
    }

    _toggleNormalize() { this._setNormalize(!this.normalize); }

    _updateNormalizeBtn() {
        const btn = this.d.normalizeBtn;
        if (!btn) return;
        btn.classList.toggle('active', this.normalize);
        const db = 20 * Math.log10(this._engine.normGain || 1);
        btn.title = `Normalize playback to -1 dBFS peak (max +40 dB)${this._engine.audioBuffer ? ` - this file: ${db >= 0 ? '+' : ''}${db.toFixed(1)} dB` : ''}`;
    }

    _setTimeExpansion(factor: number) {
        this._setListenMode({ kind: 'expansion', factor });
    }

    _setListenMode(mode: any) {
        if (mode?.kind === 'heterodyne') this.detectorSettings.carrierHz = mode.carrierHz;
        if (mode?.kind === 'division') {
            this.detectorSettings.divisor = mode.divisor;
            this.detectorSettings.envelope = !!mode.envelope;
        }
        if (mode?.kind === 'pitch') this.detectorSettings.pitchFactor = mode.factor;
        this._engine.setListenMode(mode);
    }

    /** Transport-bar choice: a slowdown factor, 'heterodyne', 'division' or 'pitch'. */
    _selectListenMode(value: string) {
        if (value === 'heterodyne') {
            const peak = this.ultrasoundInfo?.peakHz;
            const carrierHz = this.detectorSettings.carrierHz || (peak ? Math.round(peak / 1000) * 1000 : 40000);
            this._setListenMode({ kind: 'heterodyne', carrierHz });
        } else if (value === 'division') {
            this._setListenMode({ kind: 'division', divisor: this.detectorSettings.divisor, envelope: this.detectorSettings.envelope });
        } else if (value === 'pitch') {
            this._setListenMode({ kind: 'pitch', factor: this.detectorSettings.pitchFactor });
        } else {
            this._setListenMode({ kind: 'expansion', factor: parseFloat(value) || 1 });
        }
    }

    /** Engine reports the mode it switched to (also after the WASM module loaded). */
    _onListenModeChange(mode: any) {
        if (this.d.slowdownSelect) {
            this.d.slowdownSelect.value = mode.kind === 'expansion' ? String(mode.factor) : mode.kind;
        }
        this._updateListenParam(mode);
        this._updateUltrasoundChip();
        this._carrierLine.update();
        this._emit('listenmodechange', { mode });
    }

    /** The one setting of the current mode next to the mode select: tuned frequency or divisor. */
    _updateListenParam(mode: any) {
        const { listenParam, listenCarrierField, listenCarrier, listenDivisor } = this.d;
        if (!listenParam) return;
        const tuned = mode?.kind === 'heterodyne';
        const divided = mode?.kind === 'division' || mode?.kind === 'pitch';
        listenParam.hidden = !tuned && !divided;
        if (listenCarrierField) listenCarrierField.hidden = !tuned;
        if (listenDivisor) listenDivisor.hidden = !divided;
        if (tuned && listenCarrier) listenCarrier.value = String(Math.round(mode.carrierHz / 100) / 10);
        if (divided && listenDivisor) listenDivisor.value = String(mode.kind === 'pitch' ? mode.factor : mode.divisor);
    }

    _setListenCarrier(kHz: number) {
        const nyquist = (this._engine.audioBuffer?.sampleRate ?? 384000) / 2000;
        const tuned = Number.isFinite(kHz) && kHz > 0 ? Math.min(Math.max(kHz, 10), nyquist) : this.detectorSettings.carrierHz / 1000;
        this._setListenMode({ kind: 'heterodyne', carrierHz: tuned * 1000 });
        this._updateListenParam(this._engine.listenMode);   // an unusable entry goes back to what plays
    }

    _setListenDivisor(n: number) {
        if (this._engine.listenMode?.kind === 'pitch') this._setListenMode({ kind: 'pitch', factor: n });
        else this._setListenMode({ kind: 'division', divisor: n, envelope: this.detectorSettings.envelope });
    }

    /** Chip click: choose (again) how to listen to the ultrasonic recording. */
    _applyUltrasoundSuggestion() {
        if (this.ultrasoundPrompt) this.openUltrasoundDialog();
    }

    /** After loading a bat recording: apply the remembered listening mode, or ask. */
    _offerUltrasoundListening() {
        const info = this.ultrasoundInfo;
        // Already slowed down by the detector (GUANO TE): audible as it is.
        if (!info?.isUltrasonic || info.storedExpansion > 1) return;
        // Without the dialog a remembered mode could not be changed any more.
        if (!this.ultrasoundPrompt) return;
        const remembered = loadUltrasoundDefault();
        if (remembered) this._applyUltrasoundChoice(remembered);
        else this.openUltrasoundDialog();
    }

    _applyUltrasoundChoice(choice: UltrasoundChoice) {
        const f = this.ultrasoundInfo?.suggestedExpansion && this.ultrasoundInfo.suggestedExpansion > 1
            ? this.ultrasoundInfo.suggestedExpansion : 10;
        if (choice === 'expansion') this._setTimeExpansion(f);
        else if (choice === 'none') this._setTimeExpansion(1);
        else this._selectListenMode(choice);
    }

    /** Popup: what was detected, the listening modes with a preview of the loudest calls. */
    openUltrasoundDialog() {
        const info = this.ultrasoundInfo;
        const buf = this._engine.audioBuffer;
        if (!info?.isUltrasonic || !buf) return;
        this._usDialog?.close(null);
        const before = this._engine.listenMode;
        const mode = before?.kind === 'expansion' ? (before.factor > 1 ? 'expansion' : 'none') : before?.kind;
        const host = this.container;
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        this._usDialog = new UltrasoundDialog({
            host,
            peakHz: info.peakHz,
            source: info.source,
            device: info.device,
            expansion: info.suggestedExpansion > 1 ? info.suggestedExpansion : 10,
            divisor: this.detectorSettings.divisor,
            pitchFactor: this.detectorSettings.pitchFactor,
            excerpt: findCallExcerpt(selectedSamples(buf), buf.sampleRate),
            remembered: loadUltrasoundDefault() != null,
            initial: loadUltrasoundDefault() ?? (mode && mode !== 'none' ? mode : 'heterodyne') as UltrasoundChoice,
            apply: (c) => this._applyUltrasoundChoice(c),
            preview: (start, end) => this.playSegment(start, end),
            stopPreview: () => this._engine.stopSegmentPlayback('stopped'),
            onClose: (choice, remember) => {
                this._usDialog = null;
                if (choice == null) {
                    if (before) this._setListenMode(before);
                    return;
                }
                this._applyUltrasoundChoice(choice);
                saveUltrasoundDefault(remember ? choice : null);
            },
        });
    }

    /** Offers the suggested slowdown while the recording is ultrasonic and still played at ×1. */
    _updateUltrasoundChip() {
        const chip = this.d.ultrasoundChip;
        if (!chip) return;
        const info = this.ultrasoundInfo;
        const mode = this._engine.listenMode;
        const plain = !mode || (mode.kind === 'expansion' && mode.factor === 1);
        const show = !!info && info.isUltrasonic && info.storedExpansion === 1;
        chip.hidden = !show;
        if (this.listenOnlyUltrasound) {
            if (this.d.slowdownSelect) this.d.slowdownSelect.hidden = !show;
            this.d.listenParam?.classList.toggle('listen-param--off', !show);
        }
        if (!show) return;
        const peak = info!.peakHz != null ? ` ≈ ${(info!.peakHz / 1000).toFixed(0)} kHz` : '';
        chip.disabled = !this.ultrasoundPrompt;
        chip.textContent = plain && this.ultrasoundPrompt ? `Ultrasound${peak} — listen…` : `Ultrasound${peak}`;
        chip.classList.toggle('ultrasound-chip--set', !plain);
        chip.title = `Ultrasonic recording detected (${info!.source === 'guano' ? 'GUANO metadata' : 'spectrum'}). `
            + (this.ultrasoundPrompt ? 'Click to choose how to listen (heterodyne, time expansion, …) with a preview.' : '');
        chip.title = chip.title.trim();
    }

    _toggleMute() {
        this._engine.toggleMute();
        if (!this.muted) {
            if (this.d.volumeSlider) this.d.volumeSlider.value = String(Math.round(this.volume * 100));
        }
        this._updateVolumeIcon();
    }

    _updateVolumeIcon() {
        const waves = this.d.volumeWaves;
        const btn = this.d.volumeToggleBtn;
        if (!waves || !btn) return;
        const vol = this.muted ? 0 : this.volume;
        waves.style.display = vol < 0.01 ? 'none' : '';
        waves.setAttribute('d',
            vol < 0.4
                ? 'M15 8.5a4 4 0 010 7'
                : 'M15 8.5a4 4 0 010 7M18 5a9 9 0 010 14'
        );
        btn.classList.toggle('muted', vol < 0.01);
    }

    _requestSpectrogramRedraw() { this._viewport._requestSpectrogramRedraw(); }

    // ═════════════════════════════════════════════════════════════════
    //  Waveform Rendering
    // ═════════════════════════════════════════════════════════════════

    // ═════════════════════════════════════════════════════════════════
    //  Waveform Rendering — thin delegates to WaveformRenderer
    // ═════════════════════════════════════════════════════════════════

    _drawMainWaveform()       { this._waveformRenderer.drawMainWaveform(); }
    _drawOverviewWaveform()   { this._waveformRenderer.drawOverviewWaveform(); }

    /** When the loaded recording started (file metadata or name), null when unknown. */
    get recordingStart(): RecordingStart | null { return this._engine.recordingStart ?? null; }

    /** Metadata chunks of the loaded file (GUANO, BWF, WAV INFO, AudioMoth, iXML). */
    get fileMetadata() { return this._engine.fileMetadata ?? []; }

    /** Overview strip: 'waveform' or a whole-file 'spectrogram' (max-pooled). */
    _setOverviewMode(mode: OverviewMode) {
        const next: OverviewMode = mode === 'spectrogram' ? 'spectrogram' : 'waveform';
        if (next === this._overviewMode) return;
        this._overviewMode = next;
        this.options.overviewMode = next;
        this._waveformRenderer.resetOverview();
        this._drawOverviewWaveform();
        this._emit('overviewmodechange', { mode: next });
    }

    /** Amplitude view: scale, reference, dB range, RMS body. Saved for the next session. */
    _setWaveformDisplay(patch: Partial<WaveformDisplay>) {
        const next = normalizeWaveformDisplay({ ...this._waveformDisplay, ...patch }, this._waveformDisplay);
        const cur = this._waveformDisplay;
        if (sameWaveformDisplay(next, cur)) return;
        this._waveformDisplay = next;
        prefs.setJson(WAVEFORM_DISPLAY_KEY, next);
        this._syncWaveformDisplayUi();
        this._updateAmplitudeLabels();
        this._drawMainWaveform();
        this._drawOverviewWaveform();
        this._emit('waveformdisplaychange', { ...next });
    }

    _syncWaveformDisplayUi() {
        const v = this._waveformDisplay, d = this.d;
        if (d.waveformScaleSelect) d.waveformScaleSelect.value = v.scale;
        if (d.waveformRefSelect) d.waveformRefSelect.value = v.reference;
        if (d.waveformDbRangeSelect) {
            if (![...d.waveformDbRangeSelect.options].some((o) => o.value === String(v.dbRange))) {
                d.waveformDbRangeSelect.add(new Option(`${v.dbRange} dB`, String(v.dbRange)));
            }
            d.waveformDbRangeSelect.value = String(v.dbRange);
        }
        if (d.waveformDbRangeRow) d.waveformDbRangeRow.hidden = v.scale !== 'db';
        if (d.waveformRmsCheck) d.waveformRmsCheck.checked = v.rms;
        if (d.waveformBandSelect) d.waveformBandSelect.value = v.band;
    }

    /** Spectrogram tiles/colors changed: redraw the spectrogram overview, at most a few times a second. */
    _scheduleOverviewSpectrogram() {
        if (this._overviewMode !== 'spectrogram' || this._overviewRedrawTimer) return;
        this._overviewRedrawTimer = setTimeout(() => {
            this._overviewRedrawTimer = null;
            this._drawOverviewWaveform();
        }, 200);
    }
    _createFrequencyLabels()  {
        this._waveformRenderer.createFrequencyLabels();
        // The frequency view changed: a band-filtered waveform follows it (this also runs per
        // spectrogram tile while loading, so only on a real change).
        const c = this.coords;
        const bandSig = `${c?.freqViewMin ?? ''}|${c?.freqViewMax ?? ''}|${c?.boundedMaxFreq ?? ''}`;
        if (bandSig === this._waveformBandSig) return;
        this._waveformBandSig = bandSig;
        if (this._waveformDisplay.band === 'visible') {
            this._updateAmplitudeLabels();
            this._drawMainWaveform();
            this._drawOverviewWaveform();
        }
    }
    _updateAmplitudeLabels()  { this._waveformRenderer.updateAmplitudeLabels(); }

    // ═════════════════════════════════════════════════════════════════
    //  Viewport & Scroll
    // ═════════════════════════════════════════════════════════════════

    // ── Viewport delegation ─────────────────────────────────────────
    // These methods are now owned by ViewportManager but kept as thin
    // wrappers so all internal callers continue to work unchanged.

    _getPrimaryScrollWrapper() { return this._viewport._getPrimaryScrollWrapper(); }
    _getSecondaryScrollWrapper() { return this._viewport._getSecondaryScrollWrapper(); }
    _getPrimaryScrollLeft() { return this._viewport.getPrimaryScrollLeft(); }
    _getViewportWidth() { return this._viewport.getViewportWidth(); }
    _setLinkedScrollLeft(nextLeft: unknown) { return this._viewport._setLinkedScrollLeft(nextLeft); }
    _setPixelsPerSecond(nextPps: number, redraw: boolean, anchorTime?: number, anchorPixel?: number) {
        return this._viewport.setPixelsPerSecond(nextPps, redraw, anchorTime, anchorPixel);
    }
    _fitEntireTrackInView() { this._viewport.fitEntireTrackInView(); }
    _zoomByScale(scale: number, centerClientX: number, source = 'spectrogram') {
        this._viewport.zoomByScale(scale, centerClientX, /** @type {'spectrogram'|'waveform'} */ (source));
    }
    _centerViewportAtTime(timeSec: number) { this._viewport.centerViewportAtTime(timeSec); }
    _clientXToTime(clientX: number, source = 'spectrogram') {
        return this._viewport.clientXToTime(clientX, /** @type {'spectrogram'|'waveform'} */ (source));
    }

    // ═════════════════════════════════════════════════════════════════
    //  Overview Navigator
    // ═════════════════════════════════════════════════════════════════

    _syncOverviewWindowToViewport() { this._viewport.syncOverviewWindowToViewport(); }
    _updateOverviewWindowElement() { this._viewport.updateOverviewWindowElement(); }
    _getOverviewSpanConstraints() { return this._viewport.getOverviewSpanConstraints(); }
    _startOverviewDrag(mode: unknown, clientX: unknown, scale = 1) { this._viewport.startOverviewDrag(mode, clientX, scale); }
    _updateOverviewDrag(clientX: unknown) { this._viewport.updateOverviewDrag(clientX); }
    _queueOverviewViewportApply(redrawFinal = false) { this._viewport.queueOverviewViewportApply(redrawFinal); }

    _toggleOverviewLabelSection(force?: boolean) {
        const section = this.d.overviewLabelSection;
        const btn     = this.d.overviewLabelToggle;
        if (!section) return;
        const collapsed = force !== undefined ? force : !section.classList.contains('collapsed');
        section.classList.toggle('collapsed', collapsed);
        if (btn) btn.setAttribute('aria-expanded', String(!collapsed));
        this._storage.setItem('aw-label-section-collapsed', collapsed ? '1' : '0');
        // Collapsing/expanding changes layout height — trigger spectrogram resize handling.
        this._afterLabelSectionLayoutChange();
        this._emit('labelviewchange', { view: this._labelView, collapsed });
    }

    // ── Label views below the overview: "Tracks" | "Table" ──
    _labelTableEnabled = false;
    _labelView: 'tracks' | 'table' = 'tracks';

    /** Turn on the "Table" tab; the app fills the returned host element. */
    _enableLabelTable(): HTMLElement | null {
        const section = this.d.overviewLabelSection;
        const tabs = this.d.overviewLabelTabs;
        if (!section || !tabs || !this.d.overviewLabelTable) return null;
        if (!this._labelTableEnabled) {
            this._labelTableEnabled = true;
            tabs.hidden = false;
            section.classList.add('has-view-tabs');
            const h = Number(this._storage.getItem('aw-label-table-height'));
            if (h > 0) this.d.overviewLabelTable.style.height = `${Math.round(h)}px`;
            const saved = this._storage.getItem('aw-label-view');
            this._setLabelView(saved === 'table' ? 'table' : 'tracks', false);
        }
        return this.d.overviewLabelTable;
    }

    _setLabelView(view: 'tracks' | 'table', emit = true) {
        const section = this.d.overviewLabelSection;
        if (!section) return;
        if (view === 'table' && !this._labelTableEnabled) view = 'tracks';
        this._labelView = view;
        const isTable = view === 'table';
        section.classList.toggle('view-table', isTable);
        if (this.d.overviewLabelTracks) this.d.overviewLabelTracks.hidden = isTable;
        if (this.d.overviewLabelTable) this.d.overviewLabelTable.hidden = !isTable;
        if (this.d.overviewLabelTableResize) this.d.overviewLabelTableResize.hidden = !isTable;
        if (this.d.overviewLabelTools) this.d.overviewLabelTools.hidden = !isTable;
        for (const b of this.d.overviewLabelTabs?.querySelectorAll<HTMLElement>('[data-view]') || []) {
            const on = b.dataset.view === view;
            b.classList.toggle('active', on);
            b.setAttribute('aria-selected', String(on));
        }
        this._storage.setItem('aw-label-view', view);
        this._afterLabelSectionLayoutChange();
        if (emit) this._emit('labelviewchange', { view });
    }

    /** Tab click: the active tab collapses/expands, the other one switches (and expands). */
    _onLabelViewTabClick(view: 'tracks' | 'table') {
        const collapsed = this.d.overviewLabelSection?.classList.contains('collapsed');
        if (view === this._labelView) { this._toggleOverviewLabelSection(); return; }
        this._setLabelView(view);
        if (collapsed) this._toggleOverviewLabelSection(false);
    }

    _afterLabelSectionLayoutChange() {
        requestAnimationFrame(() => {
            this._invalidateSpectrogramHeightCache?.();
            if (this.audioBuffer) {
                if (this._spectro.hasData) this._drawSpectrogram();
                this._drawMainWaveform();
            }
        });
    }

    _startLabelTableResize(e: PointerEvent) {
        const table = this.d.overviewLabelTable;
        const handle = this.d.overviewLabelTableResize;
        if (!table || !handle) return;
        e.preventDefault();
        const startY = e.clientY;
        const startH = table.getBoundingClientRect().height;
        handle.setPointerCapture(e.pointerId);
        handle.classList.add('dragging');
        const move = (ev: PointerEvent) => {
            const h = Math.max(60, Math.min(window.innerHeight * 0.7, startH + ev.clientY - startY));
            table.style.height = `${Math.round(h)}px`;
        };
        const up = () => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', up);
            handle.removeEventListener('pointercancel', up);
            handle.classList.remove('dragging');
            this._storage.setItem('aw-label-table-height', String(Math.round(table.getBoundingClientRect().height)));
            this._afterLabelSectionLayoutChange();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
    }

    _applyOverviewWindowToViewport(redraw = true) { this._viewport.applyOverviewWindowToViewport(redraw); }

    // ═════════════════════════════════════════════════════════════════
    //  Click / Pointer / Drag
    // ═════════════════════════════════════════════════════════════════

    _handleCanvasClick(e: MouseEvent | PointerEvent) {
        if (this.interaction.isSeekBlocked()) return;
        if (!this.audioBuffer) return;
        this._cancelFollowCatchupAnimation();
        this._seekToTime(this._clientXToTime(e.clientX, 'spectrogram'), false, { userInitiated: true });
    }

    _handleWaveformClick(e: MouseEvent | PointerEvent) {
        if (this.interaction.isSeekBlocked()) return;
        if (!this.audioBuffer) return;
        this._cancelFollowCatchupAnimation();
        this._seekToTime(this._clientXToTime(e.clientX, 'waveform'), false, { userInitiated: true });
    }

    _blockSeekClicks(ms = 220) {
        this.interaction.blockSeekClicks(ms);
    }

    _startPlayheadDrag(event: PointerEvent, source: string) {
        if (!this.audioBuffer) return;
        event.preventDefault();
        if (!this.interaction.enter('playhead-drag')) return;
        this.interaction.ctx.playheadSource = source;
        this._seekFromClientX(event.clientX, source);
    }

    _seekFromClientX(clientX: number, source: 'spectrogram'|'waveform'|string = 'spectrogram') {
        if (!this.audioBuffer) return;
        this._seekToTime(this._clientXToTime(clientX, source), false);
    }

    _startViewportPan(event: PointerEvent, source: string) {
        if (!this.audioBuffer) return;
        this._cancelFollowCatchupAnimation();
        if (event.target === this.d.playhead || event.target === this.d.waveformPlayhead) return;
        if (event.button !== 0 && event.button !== 1) return;
        if (event.button === 1) event.preventDefault();

        if (!this.interaction.enter('viewport-pan')) return;
        this.interaction.ctx.panStartX = event.clientX;
        this.interaction.ctx.panStartY = event.clientY;
        this.interaction.ctx.panStartScroll = source === 'waveform'
            ? (this.d.waveformWrapper?.scrollLeft ?? 0)
            : (this.d.canvasWrapper?.scrollLeft ?? 0);
        this.interaction.ctx.panStartFreqViewMin = this._freqZoom.min;
        this.interaction.ctx.panStartFreqViewMax = this._freqZoom.max;
        this.interaction.ctx.panIsMiddle = event.button === 1;
        this.interaction.ctx.panSource = source;
        document.body.style.cursor = 'grabbing';
    }

    _updateViewportPan(clientX: number, clientY: number) {
        const dx = clientX - (this.interaction.ctx.panStartX ?? 0);
        const dy = clientY - (this.interaction.ctx.panStartY ?? 0);
        this.interaction.ctx.panSuppressClick = Math.abs(dx) > 3 || Math.abs(dy) > 3;
        this._setLinkedScrollLeft((this.interaction.ctx.panStartScroll ?? 0) - dx);

        // Middle mouse: also pan vertically
        if (this.interaction.ctx.panIsMiddle && this.interaction.ctx.panSource !== 'waveform'
            && this._showSpectrogram && this._freqZoom.isZoomed) {
            const wrapper = this.d.canvasWrapper;
            const height = wrapper?.clientHeight || 1;
            const boundedMax = this.coords.boundedMaxFreq;
            const startMin = this.interaction.ctx.panStartFreqViewMin ?? 0;
            const startMax = this.interaction.ctx.panStartFreqViewMax ?? boundedMax;
            const range = startMax - startMin;
            // dy positive = mouse moves down = pan view down (show higher freqs)
            const deltaHz = (dy / height) * range;
            let newMin = startMin + deltaHz;
            let newMax = startMax + deltaHz;
            if (newMin < 0) { newMin = 0; newMax = range; }
            if (newMax > boundedMax) { newMax = boundedMax; newMin = boundedMax - range; }
            this._freqZoom.set(Math.max(0, newMin), Math.min(boundedMax, newMax));
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  Wheel Zoom / Scroll
    // ═════════════════════════════════════════════════════════════════

    _handleWheel(event: WheelEvent, source: 'spectrogram'|'waveform'|string) {
        if (!this.audioBuffer) return;
        this._cancelFollowCatchupAnimation();

        const wrapper = source === 'waveform' ? this.d.waveformWrapper : this.d.canvasWrapper;
        if (!wrapper) return;
        if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            // Wheels and touchpads send several events per frame: zoom once per frame.
            const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
            const pending = this._pendingWheelZoom;
            if (pending) {
                pending.factor *= factor;
                pending.clientX = event.clientX;
                return;
            }
            const next = { factor, clientX: event.clientX, source };
            requestAnimationFrame(() => {
                this._pendingWheelZoom = null;
                this._viewport.zoomByScale(next.factor, next.clientX, next.source);
                this._viewport._redrawNow();
            });
            this._pendingWheelZoom = next;
            return;
        }

        // Shift + Wheel = vertical frequency zoom (spectrogram only)
        if (event.shiftKey && source !== 'waveform' && this._showSpectrogram) {
            event.preventDefault();
            const rect = wrapper.getBoundingClientRect();
            const { freq } = this.coords.clientToTimeFreq(event.clientX, event.clientY, rect, wrapper.scrollLeft);
            const zoomIn = event.deltaY < 0;
            this._freqZoom.zoom(zoomIn ? 1.15 : 1 / 1.15, freq);
            return;
        }

        if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
            event.preventDefault();
            this._setLinkedScrollLeft(Math.max(0, wrapper.scrollLeft + event.deltaY));
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  View Resize
    // ═════════════════════════════════════════════════════════════════

    get waveformDisplayHeight()    { return this._viewResize.waveformDisplayHeight; }
    get spectrogramDisplayHeight()  { return this._viewResize.spectrogramDisplayHeight; }

    _applyLocalViewHeights()        { this._viewResize.applyLocalViewHeights(); }
    _getEffectiveWaveformHeight()   { return this._viewResize.getEffectiveWaveformHeight(); }
    _getEffectiveSpectrogramHeight(){ return this._viewResize.getEffectiveSpectrogramHeight(); }
    _invalidateSpectrogramHeightCache() { this._viewResize.invalidateSpectrogramHeightCache(); }
    _startViewResize(mode: string, clientY: number)  { this._viewResize.start(mode, clientY); }
    _updateViewResize(clientY: number)               { this._viewResize.update(clientY); }
    _stopViewResize()                                { this._viewResize.stop(); }
    _queueResizeRedraw(opts?: { redrawWaveform?: boolean; redrawSpectrogram?: boolean }) {
        this._viewResize.queueRedraw(opts);
    }

    /** Rebuild the shared CoordinateSystem whenever any mapping parameter changes. */
    _updateCoords() {
        const extCfg = this._spectro.externalImageConfig;
        // Note: coords reference is updated in ViewportManager after rebuild (see end of this method)
        // canvasWidth must be the TOTAL spectrogram width (duration × pps), not the
        // viewport-sized canvas element width. pixelXToTime / timeToPixelX rely on
        // canvasWidth representing the full scrollable range.
        const totalSpectrogramWidth = this.audioBuffer
            ? Math.max(1, Math.floor(this.audioBuffer.duration * this.pixelsPerSecond))
            : (this.d.spectrogramCanvas?.width || 0);
        this.coords = new CoordinateSystem({
            duration: this.audioBuffer?.duration || 0,
            sampleRate: this.sampleRateHz,
            pixelsPerSecond: this.pixelsPerSecond,
            canvasWidth: totalSpectrogramWidth,
            canvasHeight: this.d.spectrogramCanvas?.height || 0,
            maxFreq: parseFloat(this.d.maxFreqSelect?.value || '10000'),
            spectrogramMels: this._spectro.nMels,
            binFreqs: this._spectro.binFreqs,
            scale: this.d.scaleSelect?.value || 'mel',
            frameRate: PERCH_FRAME_RATE,
            hopSize: this._spectro.hopSize || 0,
            freqRange: extCfg?.freqRange || null,
            freqScale: extCfg?.freqScale || null,
            freqViewMin: this._freqZoom.min,
            freqViewMax: this._freqZoom.max,
        });
        // Keep ViewportManager in sync with the freshly rebuilt coords instance
        this._viewport?.updateCoords(this.coords);
    }

    // ═════════════════════════════════════════════════════════════════
    //  UI State Helpers — thin delegates to ToolbarController
    // ═════════════════════════════════════════════════════════════════

    _setPlayState(text: unknown) {
        if (this.d.playStateDisplay) this.d.playStateDisplay.textContent = String(text ?? '');
    }

    _shouldCompactToolbarBeActive() { return this._toolbar.isActive(); }
    _isCompactToolbarActive()       { return this._toolbar.isActive(); }
    _queueCompactToolbarLayoutRefresh() { this._toolbar.queueLayoutRefresh(); }
    _refreshCompactToolbarLayout()  { this._toolbar.refreshLayout(); }
    _setCompactToolbarOpen(v: unknown) {
        this._toolbar.setCompactToolbarOpen(v);
        this._compactToolbarOpen = this._toolbar.compactToolbarOpen;
    }
    _toggleSettingsPanel()           { this._toolbar.toggleSettingsPanel(); }
    _setSettingsPanelOpen(v: unknown) {
        this._toolbar.setSettingsPanelOpen(v);
        this._settingsPanelOpen = this._toolbar.settingsPanelOpen;
    }
    _setTransportEnabled(enabled: unknown) { this._toolbar.setTransportEnabled(enabled); }
    _updateToggleButtons()           { this._toolbar.updateToggleButtons(); }

    _cycleFollowMode() {
        this.followMode = this.followMode === 'free'
            ? 'follow'
            : this.followMode === 'follow'
                ? 'smooth'
                : 'free';
        if (this.followMode !== 'follow') this._cancelFollowCatchupAnimation();
        this._updateToggleButtons();
        this._emit('followmodechange', { mode: this.followMode });
    }

    // ─── Crosshair ─────────────────────────────────────────────────

    _toggleCrosshair() { this._crosshair.toggle(); }

    /** @param {MouseEvent|PointerEvent} e */
    _updateCrosshair(e: MouseEvent | PointerEvent) { this._crosshair.update(e); }



    _hideCrosshair() { this._crosshair.hide(); }

    _cancelFollowCatchupAnimation() { this._viewport._cancelFollowCatchupAnimation(); }
    _animateFollowCatchupTo(targetScrollLeft: number) { this._viewport._animateFollowCatchupTo(targetScrollLeft); }
    _applySmoothFollow(position: number, viewportWidth: number) { this._viewport._applySmoothFollow(position, viewportWidth); }

    _setInitialPlayheadPositions() {
        if (this.d.playhead) {
            this.d.playhead.style.left = '0px';
            this.d.playhead.style.transform = 'translateX(0px)';
        }
        if (this.d.waveformPlayhead) {
            this.d.waveformPlayhead.style.left = '0px';
            this.d.waveformPlayhead.style.transform = 'translateX(0px)';
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  Keyboard
    // ═════════════════════════════════════════════════════════════════

    _handleKeyboardShortcuts(event: KeyboardEvent) {
        // Close compact toolbar on Escape regardless of audio state
        if (event.key === 'Escape' && this._compactToolbarOpen) {
            this._setCompactToolbarOpen(false);
            return;
        }
        if (!this._keyboardEnabled || !this.audioBuffer || isTypingContext(event.target, event.key)) return;

        switch (event.code) {
            case 'Space':
                event.preventDefault();
                this._togglePlayPause();
                break;
            case 'Home':
                event.preventDefault();
                this._seekToTime(0, true);
                break;
            case 'End':
                event.preventDefault();
                this._seekToTime(this.audioBuffer.duration, true);
                break;
            case 'KeyJ':
                event.preventDefault();
                this._seekByDelta(-SEEK_COARSE_SEC);
                break;
            case 'KeyL':
                event.preventDefault();
                this._seekByDelta(SEEK_COARSE_SEC);
                break;
            case 'ArrowLeft':
                event.preventDefault();
                this._seekByDelta(-SEEK_FINE_SEC);
                break;
            case 'ArrowRight':
                event.preventDefault();
                this._seekByDelta(SEEK_FINE_SEC);
                break;
        }
    }

    // ═════════════════════════════════════════════════════════════════
    //  Event Binding
    // ═════════════════════════════════════════════════════════════════

    _bindEvents() {
        const on = (target: any, type: string, fn: any, opts: AddEventListenerOptions | boolean | undefined = undefined) => {
            target?.addEventListener(type, fn, opts as any);
            this._cleanups.push(() => target?.removeEventListener(type, fn, opts as any));
        };

        bindUiControllers(this.d, this, on);

        const d = this.d;
        for (const sel of [d.channelSelect, d.channelSettingSelect]) {
            on(sel, 'change', () => setChannelSelection(parseChannelSelection(sel!.value)));
        }
        // Settings → Waveform
        on(d.waveformScaleSelect, 'change', () => this._setWaveformDisplay({ scale: d.waveformScaleSelect!.value as WaveformDisplay['scale'] }));
        on(d.waveformRefSelect, 'change', () => this._setWaveformDisplay({ reference: d.waveformRefSelect!.value as WaveformDisplay['reference'] }));
        on(d.waveformDbRangeSelect, 'change', () => this._setWaveformDisplay({ dbRange: Number(d.waveformDbRangeSelect!.value) }));
        on(d.waveformRmsCheck, 'change', () => this._setWaveformDisplay({ rms: d.waveformRmsCheck!.checked }));
        on(d.waveformBandSelect, 'change', () => this._setWaveformDisplay({ band: d.waveformBandSelect!.value as WaveformDisplay['band'] }));
    }

    _bindTouchGestures() {
        const bindRecognizer = (element: HTMLElement | null, source: string) => {
            if (!element) return;
            const rec = new GestureRecognizer(element as HTMLElement);
            const offSwipe = rec.on('swipe', ({ dx }) => {
                if (!this.audioBuffer) return;
                this._seekByDelta(dx / Math.max(1, this.pixelsPerSecond));
            });
            const offPinch = rec.on('pinch', ({ scale, centerX }) => {
                if (!this.audioBuffer) return;
                // Clamp very noisy scale deltas from touch sensors
                const clampedScale = clamp(scale, 0.85, 1.15);
                this._zoomByScale(clampedScale, centerX, source);
            });
            const offDoubleTap = rec.on('doubletap', () => {
                if (!this.audioBuffer) return;
                this._fitEntireTrackInView();
            });

            this._cleanups.push(() => {
                offSwipe();
                offPinch();
                offDoubleTap();
                rec.dispose();
            });
        };

        bindRecognizer(this.d.waveformWrapper, 'waveform');
        bindRecognizer(this.d.canvasWrapper, 'spectrogram');
    }
}
