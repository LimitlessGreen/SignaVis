// ═══════════════════════════════════════════════════════════════════════
// template.js — Player HTML template (injected into container)
// ═══════════════════════════════════════════════════════════════════════

/**
 * Default options for the player UI.
 * Every key corresponds to a visible section that can be toggled off.
 */
export const DEFAULT_OPTIONS = {
    showFileOpen:       true,   // Open-button + file input
    showTransport:      true,   // Play/Pause/Stop/Skip
    showTime:           true,   // Time display
    showVolume:         true,   // Volume slider + mute
    showViewToggles:    true,   // Follow / Loop / Fit / Reset
    showZoom:           true,   // Zoom slider
    showFFTControls:    true,   // FFT size, Freq, AF, Color
    showDisplayGain:    true,   // Floor / Ceil / AC sliders
    showStatusbar:      true,   // Bottom status bar
    showOverview:       true,   // Bottom overview navigator
    showLabelOverview:  true,   // Label tracks/table below the overview
    labelTracksMaxHeight: 0,    // Label tracks scroll above this height in px; 0 = no limit
    overviewMode:       'waveform', // waveform | spectrogram (whole file, max-pooled)
    viewMode:           'both', // both | waveform | spectrogram
    transportStyle:     'default', // default | hero
    transportOverlay:   false,  // Overlay mode: centered play button without toolbar height
    ultrasoundPrompt:   true,   // Ask how to listen when an ultrasonic recording was loaded
    locale:             'en',   // UI language: en | de (other languages show English)
    showWaveformTimeline: true, // Draw bottom timeline row in waveform view
    compactToolbar:     'auto', // auto | on | off
    followGuardLeftRatio: 0.35,       // Follow mode lower guard (0..1)
    followGuardRightRatio: 0.65,      // Follow mode upper guard (0..1)
    followTargetRatio: 0.5,           // Viewport target position for catchup
    followCatchupDurationMs: 240,     // Follow catchup animation duration
    followCatchupSeekDurationMs: 360, // Follow catchup duration after manual seek
    smoothLerp: 0.18,                 // Smooth mode interpolation factor
    smoothSeekLerp: 0.08,             // Smooth mode interpolation after manual seek
    smoothMinStepRatio: 0.03,         // Smooth mode minimum step ratio
    smoothSeekMinStepRatio: 0.008,    // Smooth mode minimum step ratio after seek
    smoothSeekFocusMs: 1400,          // Slow-follow focus window after manual seek
};

/**
 * @param {Partial<typeof DEFAULT_OPTIONS>} opts
 */
export function createPlayerHTML(opts = {}) {
    const o = { ...DEFAULT_OPTIONS, ...opts };
    const hide = (flag: unknown) => flag ? '' : ' style="display:none"';
    const viewMode = ['both', 'waveform', 'spectrogram'].includes(o.viewMode) ? o.viewMode : 'both';
    const transportStyle = o.transportStyle === 'hero' ? 'hero' : 'default';
    const compactToolbar = ['auto', 'on', 'off'].includes(o.compactToolbar) ? o.compactToolbar : 'auto';
    const shellClass = [
        'daw-shell',
        `view-mode-${viewMode}`,
        `transport-style-${transportStyle}`,
        `compact-toolbar-${compactToolbar}`,
        o.transportOverlay ? 'transport-overlay' : '',
    ].join(' ');

    return `<div class="${shellClass}">

    <!-- ═══ Top Toolbar ═══ -->
    <div class="toolbar" data-aw="toolbarRoot">
      <div class="toolbar-primary">
        <button class="toolbar-btn file-btn" data-aw="openFileBtn" title="Load audio file"${hide(o.showFileOpen)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M3 15v4a2 2 0 002 2h14a2 2 0 002-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            Open
        </button>
        <input type="file" data-aw="audioFile" accept="audio/*" hidden>

        <div class="toolbar-sep"${hide(o.showFileOpen)}></div>

        <!-- Transport -->
        <div class="transport"${hide(o.showTransport)}>
            <button class="transport-btn" data-aw="jumpStartBtn" disabled title="Jump to start (Home)">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="5" width="3" height="14"/><polygon points="20 5 10 12 20 19"/></svg>
            </button>
            <button class="transport-btn" data-aw="backwardBtn" disabled title="-5s (J)">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="19 5 9 12 19 19"/><polygon points="12 5 2 12 12 19"/></svg>
            </button>
            <button class="transport-btn play-btn" data-aw="playPauseBtn" disabled title="Play / Pause (Space)">
                <svg class="icon-play" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21"/></svg>
            </button>
            <button class="transport-btn" data-aw="stopBtn" disabled title="Stop">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>
            </button>
            <button class="transport-btn" data-aw="forwardBtn" disabled title="+5s (L)">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 5 15 12 5 19"/><polygon points="12 5 22 12 12 19"/></svg>
            </button>
            <button class="transport-btn" data-aw="jumpEndBtn" disabled title="Jump to end (End)">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="4 5 14 12 4 19"/><rect x="18" y="5" width="3" height="14"/></svg>
            </button>
        </div>

        <!-- Time -->
        <div class="time-display" data-aw="timeDisplay"${hide(o.showTime)}>
            <span data-aw="currentTime" data-fit-ignore>00:00.0</span><span class="time-sep">/</span><span data-aw="totalTime">00:00.0</span>
        </div>
        <button class="toolbar-btn compact-more-btn" data-aw="compactMoreBtn" aria-expanded="false" title="Show more controls">More</button>
      </div>

      <div class="toolbar-secondary" data-aw="toolbarSecondary">

        <div class="toolbar-sep"${hide(o.showVolume)}></div>

        <!-- Volume: inline when there is room; in the compact toolbar slider + Norm
             fold into a popover that opens on hover/focus of the speaker -->
        <span class="audio-ctl"${hide(o.showVolume)}>
        <button class="toolbar-btn icon-btn" data-aw="volumeToggleBtn" title="Mute / Unmute"${hide(o.showVolume)}>
            <svg data-aw="volumeIcon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <polygon points="6 9 2 9 2 15 6 15 11 19 11 5"/>
                <path data-aw="volumeWaves" d="M15 8.5a4 4 0 010 7M18 5a9 9 0 010 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            </svg>
        </button>
        <span class="audio-pop">
        <input type="range" data-aw="volumeSlider" class="toolbar-range toolbar-range-sm" min="0" max="100" value="80" title="Volume"${hide(o.showVolume)}>
        <button class="toolbar-btn toggle-btn" data-aw="normalizeBtn" title="Normalize playback: amplify to -1 dBFS peak (max +40 dB)"${hide(o.showVolume)}>Norm</button>
        </span>
        </span>
        <select data-aw="slowdownSelect" class="toolbar-select" title="Playback speed: slower also lowers the pitch (1/10× makes bat calls audible). For ultrasound also heterodyne, frequency division and pitch shift"${hide(o.showVolume)}>
            <option value="1">1×</option>
            <option value="2">1/2×</option>
            <option value="4">1/4×</option>
            <option value="8">1/8×</option>
            <option value="10">1/10×</option>
            <option value="16">1/16×</option>
            <option value="heterodyne">Heterodyne</option>
            <option value="division">Freq. division</option>
            <option value="pitch">Pitch ÷</option>
        </select>
        <span data-aw="listenParam" class="listen-param"${hide(o.showVolume)} hidden>
            <label data-aw="listenCarrierField" title="Tuned frequency: calls near it become audible. The dashed line in the spectrogram can be dragged, too."><input type="number" data-aw="listenCarrier" min="10" max="190" step="1" aria-label="Tuned frequency in kHz"> kHz</label>
            <select data-aw="listenDivisor" class="toolbar-select" title="All frequencies are divided by this factor" aria-label="Divisor">
                ${[4, 5, 8, 10, 16, 20, 32].map((n) => `<option value="${n}">÷${n}</option>`).join('')}
            </select>
        </span>
        <button type="button" data-aw="ultrasoundChip" class="toolbar-btn ultrasound-chip" hidden></button>

        <div class="toolbar-sep"${hide(o.showViewToggles)}></div>

        <!-- View toggles: inline; on very narrow toolbars they fold behind "⋯" (.tb-overflow) -->
        <span class="view-ctl"${hide(o.showViewToggles)}>
        <button type="button" class="toolbar-btn view-more-btn" title="View: follow, loop, crosshair, fit, reset" aria-label="View options"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg></button>
        <span class="toolbar-group view-group">
            <button class="toolbar-btn toggle-btn active" data-aw="followToggleBtn" disabled title="Toggle Free / Follow / Smooth"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h12M13 7l5 5-5 5"/><line x1="20" y1="4" x2="20" y2="20"/></svg><span class="tb-label">Follow</span></button>
            <button class="toolbar-btn toggle-btn" data-aw="loopToggleBtn" disabled title="Loop"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 013-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 01-3 3H3"/></svg><span class="tb-label">Loop</span></button>
            <button class="toolbar-btn toggle-btn" data-aw="crosshairToggleBtn" disabled title="Toggle crosshair"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/></svg><span class="tb-label">Crosshair</span></button>
            <button class="toolbar-btn" data-aw="fitViewBtn" disabled title="Fit: show the whole recording (time only)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/><path d="M3 4v16M21 4v16"/></svg><span class="tb-label">Fit</span></button>
            <button class="toolbar-btn" data-aw="resetViewBtn" disabled title="Reset: default time zoom, back to the start, full frequency range"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg><span class="tb-label">Reset</span></button>
        </span>
        </span>

        <div class="toolbar-sep"${hide(o.showZoom)}></div>

        <!-- Zoom -->
        <span${hide(o.showZoom)} class="zoom-widget" role="group" aria-label="Zoom">
            <span class="zoom-axis" title="Time zoom (horizontal) — also Ctrl + scroll">
                <svg class="zoom-axis-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/></svg>
                <span class="zoom-axis-name">Time</span>
                <button type="button" class="zoom-step" data-aw="zoomOutBtn" title="Show more time">−</button>
                <input type="range" data-aw="zoomSlider" class="toolbar-range toolbar-range-zoom" min="20" max="2000" value="100" step="5" aria-label="Time zoom">
                <button type="button" class="zoom-step" data-aw="zoomInBtn" title="Show less time (zoom in)">+</button>
                <span class="zoom-value" data-aw="zoomValue">–</span>
            </span>
            <span class="zoom-axis" title="Frequency zoom (vertical) — also Shift + scroll, or scroll over the frequency axis">
                <svg class="zoom-axis-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4"/></svg>
                <span class="zoom-axis-name">Freq</span>
                <button type="button" class="zoom-step" data-aw="freqZoomOutBtn" title="Show a wider frequency range">−</button>
                <input type="range" data-aw="freqZoomSlider" class="toolbar-range toolbar-range-zoom" min="0" max="100" value="0" step="1" aria-label="Frequency zoom">
                <button type="button" class="zoom-step" data-aw="freqZoomInBtn" title="Show a narrower frequency range (zoom in)">+</button>
                <span class="zoom-value zoom-value-freq" data-aw="freqZoomValue">full</span>
                <button type="button" class="zoom-auto-btn" data-aw="freqAutoBtn" title="Fit the frequency range to where the calls are">Auto</button>
            </span>
        </span>

        <div class="toolbar-sep"${hide(o.showFFTControls)}></div>

        <!-- Settings toggle (opens side panel) -->
        <button class="toolbar-btn settings-toggle-btn" data-aw="settingsToggleBtn" title="Open settings panel"${hide(o.showFFTControls)}>Settings</button>
      </div>
    </div>

    <!-- ═══ Settings Side-Panel ═══ -->
    <div class="settings-panel" data-aw="settingsPanel">
        <div class="settings-panel-header">
            <span class="settings-panel-title">Settings</span>
            <button class="settings-panel-close" data-aw="settingsPanelClose" title="Close">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
        </div>

        <div class="settings-section preset-section">
            <div class="settings-row">
                <label class="settings-label">Preset</label>
                <select data-aw="presetSelect" class="settings-select">
                </select>
                <button class="toolbar-btn mini-btn" data-aw="presetFavBtn" title="Set as default preset" disabled>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                </button>
                <button class="toolbar-btn mini-btn" data-aw="presetSaveBtn" title="Save current settings as preset">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15.2 3a2 2 0 011.4.6l3.8 3.8a2 2 0 01.6 1.4V19a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z"/><path d="M17 21v-7a1 1 0 00-1-1H8a1 1 0 00-1 1v7"/><path d="M7 3v4a1 1 0 001 1h7"/></svg>
                </button>
                <button class="toolbar-btn mini-btn" data-aw="presetManageBtn" title="Manage presets">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h18"/><path d="M3 18h18"/><path d="M3 6h18"/></svg>
                </button>
            </div>
            <div class="preset-save-row" data-aw="presetSaveRow" hidden>
                <input type="text" data-aw="presetSaveInput" class="settings-input" placeholder="Preset name…" maxlength="40">
                <button class="toolbar-btn mini-btn pm-confirm" data-aw="presetSaveConfirm" title="Save">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                </button>
                <button class="toolbar-btn mini-btn" data-aw="presetSaveCancel" title="Cancel">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </div>
            <div class="preset-manager-inline" data-aw="presetManagerPanel" hidden>
                <div class="preset-manager-list" data-aw="presetManagerList"></div>
                <div class="pm-actions">
                    <button class="pm-action-btn" data-aw="presetImportBtn" title="Import presets from JSON">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                        Import
                    </button>
                    <button class="pm-action-btn" data-aw="presetExportBtn" title="Export user presets as JSON">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                        Export
                    </button>
                    <span class="pm-status" data-aw="presetStatus"></span>
                </div>
            </div>
        </div>

        <div class="settings-section quality-slider-section">
            <h3 class="settings-section-title" title="Window length: short windows show fast song sharply in time, long windows separate close frequencies">Time ↔ Frequency</h3>
            <div class="settings-row quality-slider-row">
                <span class="quality-end-label">⏱</span>
                <input type="range" data-aw="qualitySlider" class="settings-range quality-range" min="0" max="4" value="2" step="1" list="qualityStops">
                <span class="quality-end-label">〰</span>
                <datalist id="qualityStops">
                    <option value="0"></option><option value="1"></option><option value="2"></option><option value="3"></option><option value="4"></option>
                </datalist>
            </div>
            <div class="quality-label-bar">
                <span>Time</span><span></span><span>Balanced</span><span></span><span>Frequency</span>
            </div>
            <div class="quality-level-display" data-aw="qualityLevelDisplay">Balanced</div>
        </div>

        <div class="settings-section">
            <h3 class="settings-section-title">Gain</h3>
            <div class="settings-row">
                <label class="settings-label">Mode</label>
                <select data-aw="gainModeSelect" class="settings-select" title="Auto: percentile-based contrast on each file. Fixed: use saved floor/ceil values.">
                    <option value="auto" selected>Auto</option>
                    <option value="fixed">Fixed</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label" data-aw="floorLabel">Floor</label>
                <input type="range" data-aw="floorSlider" class="settings-range" min="0" max="100" value="0" title="Spectrogram floor">
                <span class="settings-value" data-aw="floorValue"></span>
            </div>
            <div class="settings-row">
                <label class="settings-label" data-aw="ceilLabel">Ceiling</label>
                <input type="range" data-aw="ceilSlider" class="settings-range" min="0" max="100" value="100" title="Spectrogram ceiling">
                <span class="settings-value" data-aw="ceilValue"></span>
            </div>
            <div class="settings-row">
                <button class="toolbar-btn mini-btn" data-aw="autoContrastBtn" disabled title="Auto optimize contrast">Auto Contrast</button>
            </div>
        </div>

        <div class="settings-section">
            <h3 class="settings-section-title">Display</h3>
            <div class="settings-row" data-aw="channelSettingRow" hidden>
                <label class="settings-label" title="Channels shown and analysed. Playback keeps all channels.">Channel</label>
                <select data-aw="channelSettingSelect" class="settings-select" aria-label="Channel"></select>
            </div>
            <div class="settings-row">
                <label class="settings-label">Max Freq</label>
                <select data-aw="maxFreqModeSelect" class="settings-select" title="Auto: detect from content. Nyquist: full bandwidth. Fixed: use selected value.">
                    <option value="auto" selected>Auto</option>
                    <option value="nyquist">Nyquist</option>
                    <option value="fixed">Fixed</option>
                </select>
                <select data-aw="maxFreqSelect" class="settings-select">
                    <option value="10000" selected>10 kHz</option>
                </select>
                <button class="toolbar-btn mini-btn" data-aw="autoFreqBtn" disabled title="Auto-detect frequency range">AF</button>
            </div>
            <div class="settings-row">
                <label class="settings-label">Color</label>
                <select data-aw="colorSchemeSelect" class="settings-select">
                    <option value="grayscale" selected>B/W</option>
                    <option value="grayscaleInv">W/B</option>
                    <option value="spectroflare">SpectroFlare (spectrolipi)</option>
                    <option value="ember">Ember</option>
                    <option value="fire">Fire</option>
                    <option value="inferno">Inferno</option>
                    <option value="viridis">Viridis</option>
                    <option value="magma">Magma</option>
                    <option value="plasma">Plasma</option>
                    <option value="jet">Jet</option>
                    <option value="highlight">Highlight calls</option>
                </select>
            </div>
            <div class="settings-row" data-aw="highlightRow" hidden title="Loud energy (calls) in the highlight colour, quiet background. Works best with Noise Reduction on.">
                <label class="settings-label">Highlight</label>
                <input type="color" data-aw="highlightColorInput" value="#e8001c" aria-label="Highlight colour" title="Highlight colour">
                <input type="range" data-aw="highlightFromSlider" class="settings-range" min="40" max="95" step="1" value="85" aria-label="Highlight from" title="Share of the contrast range below the highlight colour – higher: only the loudest parts are highlighted">
                <span class="settings-value" data-aw="highlightFromValue">85 %</span>
                <input type="color" data-aw="highlightBgInput" value="#000010" aria-label="Background colour" title="Background colour">
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Median-based spectral noise floor subtraction">
                    <input type="checkbox" data-aw="noiseReductionCheck"> Noise Reduction
                </label>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Magnified view: next to the pointer while moving or resizing a label (hold Shift for fine 1/4-speed dragging), or in a movable window that follows the pointer">Loupe</label>
                <select data-aw="loupeModeSelect" class="settings-select">
                    <option value="pointer" selected>At pointer</option>
                    <option value="window">Window</option>
                    <option value="off">Off</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Loupe computes its own fine spectrogram (Hann ~11.6 ms) instead of magnifying the display pixels">
                    <input type="checkbox" data-aw="loupeDetailCheck"> Loupe Detail
                </label>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="With many overlapping labels (e.g. BirdNET's 3 s windows), unselected ones shrink to thin strokes from this many stacked rows; hover or select one to see its name">Compact labels from</label>
                <select data-aw="labelDenseSelect" class="settings-select">
                    <option value="3">3 rows</option>
                    <option value="4">4 rows</option>
                    <option value="5" selected>5 rows</option>
                    <option value="6">6 rows</option>
                    <option value="8">8 rows</option>
                    <option value="999">Never</option>
                </select>
            </div>
            <div class="settings-row" data-expert>
                <label class="settings-label" title="Contrast Limited Adaptive Histogram Equalization — enhances local detail">
                    <input type="checkbox" data-aw="claheCheck"> Adaptive Contrast
                </label>
            </div>
        </div>

        <div class="settings-section" data-aw="waveformSettingsSection">
            <h3 class="settings-section-title">Waveform</h3>
            <div class="settings-row">
                <label class="settings-label" title="Linear: sample values. dB: loudness in dBFS, so quiet calls above the noise stay visible.">Scale</label>
                <select data-aw="waveformScaleSelect" class="settings-select" aria-label="Waveform scale">
                    <option value="linear" selected>Linear</option>
                    <option value="db">dB</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Peak: the loudest sample fills the height. Full scale: the height is ±1 (0 dBFS), so files can be compared.">Height</label>
                <select data-aw="waveformRefSelect" class="settings-select" aria-label="Waveform height">
                    <option value="peak" selected>Fit to peak</option>
                    <option value="full">Full scale</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Visible band: the waveform is filtered to the frequency range the spectrogram shows (zoom the frequency axis to pick it), so calls stand out from wind and traffic rumble. Clipping is still judged on the unfiltered signal.">Band</label>
                <select data-aw="waveformBandSelect" class="settings-select" aria-label="Waveform band">
                    <option value="full" selected>Full signal</option>
                    <option value="visible">Visible band</option>
                </select>
            </div>
            <div class="settings-row" data-aw="waveformDbRangeRow" hidden>
                <label class="settings-label" title="dB shown from the top edge to the centre line; quieter samples sit on the centre line">dB range</label>
                <select data-aw="waveformDbRangeSelect" class="settings-select" aria-label="dB range">
                    <option value="36">36 dB</option>
                    <option value="48">48 dB</option>
                    <option value="60" selected>60 dB</option>
                    <option value="72">72 dB</option>
                    <option value="96">96 dB</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Solid body inside the lighter outline: RMS (average loudness) per pixel column. Clipped samples are always marked red.">
                    <input type="checkbox" data-aw="waveformRmsCheck" checked> RMS
                </label>
            </div>
        </div>

        <div class="settings-section" data-expert>
            <h3 class="settings-section-title">Overlay</h3>
            <div class="settings-row">
                <label class="settings-label" title="Weighted mean frequency of the magnitude spectrum per frame">
                    <input type="checkbox" data-aw="showCentroidCheck"> Spectral Centroid
                </label>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Fundamental frequency (F0) estimated via cepstral analysis">
                    <input type="checkbox" data-aw="showF0Check"> Cepstral Pitch (F0)
                </label>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Spectral ridges: continuous frequency tracks of local spectral maxima (harmonics and tonal components)">
                    <input type="checkbox" data-aw="showRidgesCheck"> Spectral Ridges
                </label>
            </div>
        </div>

        <div class="settings-section" data-expert>
            <h3 class="settings-section-title">DSP</h3>
            <div class="settings-row">
                <label class="settings-label">Frequency</label>
                <select data-aw="scaleSelect" class="settings-select">
                    <option value="mel" selected>Mel</option>
                    <option value="linear">Linear</option>
                    <option value="cqt">Log frequency</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label">Colour Scale</label>
                <select data-aw="colourScaleSelect" class="settings-select">
                    <option value="dbSquared" selected>dB²</option>
                    <option value="db">dB</option>
                    <option value="linear">Linear</option>
                    <option value="phase" data-expert title="Phase angle per bin: looks like noise on most recordings; only useful for analysing tonal/phase structure">Phase</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label">Window</label>
                <select data-aw="windowSize" class="settings-select" title="Window Size (samples)">
                    <option value="256">256</option>
                    <option value="512">512</option>
                    <option value="1024" selected>1024</option>
                    <option value="2048">2048</option>
                    <option value="4096">4096</option>
                    <option value="8192">8192</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label">Window Fn</label>
                <select data-aw="windowFunction" class="settings-select" title="Window Function">
                    <option value="hann" selected>Hann</option>
                    <option value="hamming">Hamming</option>
                    <option value="blackman">Blackman</option>
                    <option value="blackmanHarris">Blackman-Harris</option>
                    <option value="kaiser">Kaiser (β=6)</option>
                    <option value="flatTop">Flat Top</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Time-frequency reassignment sharpens spectral peaks">
                    <input type="checkbox" data-aw="reassignedCheck"> Reassigned
                </label>
            </div>
            <div class="settings-row">
                <label class="settings-label">Overlap</label>
                <select data-aw="overlapSelect" class="settings-select" title="Window Overlap — higher = smoother time axis">
                    <option value="0">None</option>
                    <option value="1">25 %</option>
                    <option value="2" selected>50 %</option>
                    <option value="3">75 %</option>
                    <option value="4">87.5 %</option>
                    <option value="5">93.75 %</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label">Oversampling</label>
                <select data-aw="oversamplingSelect" class="settings-select" title="Zero-pad FFT — higher = finer frequency resolution">
                    <option value="0" selected>1×</option>
                    <option value="1">2×</option>
                    <option value="2">4×</option>
                    <option value="3">8×</option>
                </select>
            </div>
            <div class="settings-row">
                <label class="settings-label">Mel Bins</label>
                <input type="number" data-aw="nMelsInput" class="settings-number" value="160" min="16" max="512" step="16" title="Number of mel bands">
            </div>
        </div>

        <div class="settings-section" data-aw="pcenSection" data-expert>
            <h3 class="settings-section-title">
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
                    <input type="checkbox" data-aw="pcenEnabledCheck" checked>
                    PCEN
                </label>
            </h3>
            <div class="settings-row">
                <label class="settings-label">Gain</label>
                <input type="number" data-aw="pcenGainInput" class="settings-number" value="0.8" min="0" max="2" step="0.05">
            </div>
            <div class="settings-row">
                <label class="settings-label">Bias</label>
                <input type="number" data-aw="pcenBiasInput" class="settings-number" value="0.01" min="0" max="1" step="0.005">
            </div>
            <div class="settings-row">
                <label class="settings-label">Root</label>
                <input type="number" data-aw="pcenRootInput" class="settings-number" value="4.0" min="1" max="10" step="0.5">
            </div>
            <div class="settings-row">
                <label class="settings-label" title="Smoother time constant in seconds (independent of hop size)">Time constant (s)</label>
                <input type="number" data-aw="pcenTimeConstantInput" class="settings-number" value="0.4" min="0.01" max="5" step="0.05">
            </div>
        </div>
    </div>

    <!-- ═══ Main Content ═══ -->
    <div class="views-panel">
        <!-- Waveform -->
        <div class="waveform-container" data-aw="waveformContainer">
            <div class="time-aligned-row">
                <div class="axis-spacer">
                    <div class="amplitude-labels" data-aw="amplitudeLabels"></div>
                </div>
                <div class="time-pane">
                    <div class="waveform-wrapper" data-aw="waveformWrapper">
                        <div class="waveform-content" data-aw="waveformContent">
                            <canvas data-aw="amplitudeCanvas"></canvas>
                            <canvas data-aw="waveformTimelineCanvas"></canvas>
                        </div>
                        <div class="playhead playhead-secondary" data-aw="waveformPlayhead"></div>
                    </div>
                </div>
            </div>
            <div data-aw="audioEngineHost" style="position:absolute;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;"></div>
        </div>

        <!-- Split handle -->
        <div class="view-split-handle" data-aw="viewSplitHandle" title="Adjust amplitude/spectrogram ratio"></div>

        <!-- Spectrogram -->
        <div class="spectrogram-container" data-aw="spectrogramContainer">
            <div class="time-aligned-row">
                <div class="axis-spacer freq-axis-spacer" data-aw="freqAxisSpacer">
                    <div class="frequency-labels" data-aw="freqLabels"></div>
                    <button class="freq-zoom-reset-btn" data-aw="freqZoomResetBtn" hidden title="Reset vertical zoom (Shift+DblClick)">⟷</button>
                </div>
                <div class="time-pane">
                    <div class="freq-scrollbar" data-aw="freqScrollbar" hidden>
                        <div class="freq-scrollbar-thumb" data-aw="freqScrollbarThumb"></div>
                    </div>
                    <div class="canvas-wrapper" data-aw="canvasWrapper"
                         role="slider"
                         aria-label="Playback position"
                         aria-valuemin="0"
                         aria-valuemax="0"
                         aria-valuenow="0"
                         aria-valuetext="00:00.0 of 00:00.0"
                         tabindex="0">
                        <div class="canvas-sizer" data-aw="canvasSizer" aria-hidden="true"></div>
                        <canvas data-aw="spectrogramCanvas"></canvas>
                        <canvas class="crosshair-overlay" data-aw="crosshairCanvas"></canvas>
                        <div class="crosshair-readout" data-aw="crosshairReadout"></div>
                        <div class="playhead" data-aw="playhead"></div>
                    </div>
                </div>
            </div>
            <div class="recomputing-overlay" data-aw="recomputingOverlay" aria-live="polite" hidden>
                <span class="recomputing-spinner"></span>
                <div class="recomputing-body">
                    <span class="recomputing-text">Computing…</span>
                    <span class="recomputing-detail" hidden></span>
                    <div class="recomputing-progress" hidden><div class="recomputing-progress-fill"></div></div>
                </div>
            </div>
            <div class="spectrogram-resize-handle" data-aw="spectrogramResizeHandle" title="Adjust spectrogram height"></div>
        </div>

        <!-- Zoom widget moves here when the toolbar is too narrow for it -->
        <div class="zoom-dock" data-aw="zoomDock" hidden></div>

        <!-- Overview -->
        <div class="overview-container" data-aw="overviewContainer"${hide(o.showOverview)}>
            <canvas data-aw="overviewCanvas"></canvas>
            <div class="overview-window" data-aw="overviewWindow">
                <div class="handle left" data-aw="overviewHandleLeft"></div>
                <div class="handle right" data-aw="overviewHandleRight"></div>
            </div>
            <div class="overview-lens" data-aw="overviewLens" hidden title="Drag to move the view"></div>
        </div>
        <div class="overview-detail" data-aw="overviewDetail"${hide(o.showOverview)} hidden>
            <canvas data-aw="overviewDetailCanvas"></canvas>
            <div class="overview-window" data-aw="overviewDetailWindow">
                <div class="handle left" data-aw="overviewDetailHandleLeft"></div>
                <div class="handle right" data-aw="overviewDetailHandleRight"></div>
            </div>
            <span class="overview-detail-range" data-aw="overviewDetailRange"></span>
        </div>
        <div class="overview-label-section${o.labelTracksMaxHeight > 0 ? ' tracks-limited' : ''}" data-aw="overviewLabelSection"${hide(o.showOverview && o.showLabelOverview)}>
            <div class="overview-label-bar">
                <button class="overview-label-tab" data-aw="overviewLabelToggle" type="button" title="Toggle label overview" aria-expanded="true">
                    <svg class="overview-label-tab-chevron" width="9" height="9" viewBox="0 0 9 9" fill="none" aria-hidden="true">
                        <polyline points="1,2.5 4.5,6.5 8,2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                    <span class="overview-label-tab-text">Labels</span>
                </button>
                <div class="overview-label-tabs" data-aw="overviewLabelTabs" role="tablist" hidden>
                    <button class="overview-label-view-tab" type="button" role="tab" data-view="tracks" title="Label tracks along the timeline">Tracks</button>
                    <button class="overview-label-view-tab" type="button" role="tab" data-view="table" title="Editable label table">Table</button>
                </div>
                <div class="overview-label-tools" data-aw="overviewLabelTools" hidden></div>
            </div>
            <div class="overview-label-tracks" data-aw="overviewLabelTracks"${o.labelTracksMaxHeight > 0 ? ` style="--label-tracks-max-height:${Number(o.labelTracksMaxHeight)}px"` : ''}></div>
            <div class="overview-label-table" data-aw="overviewLabelTable" hidden></div>
            <div class="overview-label-table-resize" data-aw="overviewLabelTableResize" title="Drag to resize the table" hidden></div>
        </div>
    </div>

    <!-- ═══ Status Bar ═══ -->
    <div class="statusbar"${hide(o.showStatusbar)}>
        <div class="statusbar-section" data-aw="fileInfo">
            <span class="statusbar-label">No file</span>
        </div>
        <div class="statusbar-section">
            <span class="statusbar-label" data-aw="sampleRateInfo"></span>
            <select class="statusbar-channel-select" data-aw="channelSelect" hidden
                    title="Channels shown and analysed (playback keeps all channels)" aria-label="Channel"></select>
        </div>
        <div class="statusbar-spacer"></div>
        <div class="statusbar-section">
            <span data-aw="viewRange"></span>
        </div>
        <div class="statusbar-section">
            <span data-aw="playState">Idle</span>
        </div>
    </div>
</div>`;
}
