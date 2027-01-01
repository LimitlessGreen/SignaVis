// ═══════════════════════════════════════════════════════════════════════
// domain/dsp/DspSettings.ts — Typed DSP parameter value object
//
// Single source of truth for all DSP parameter names, types, and
// defaults.  Replaces 15+ scattered parseInt/parseFloat calls with
// hardcoded per-site defaults across PresetManager and PlayerState.
// ═══════════════════════════════════════════════════════════════════════

import type { DomRefs } from '../../app/domRefs.ts';
import { HIGHLIGHT_DEFAULTS, highlightSchemeKey, normalizeHighlightOptions } from '../spectrogram.ts';

export interface DspSettings {
    scale:             string;
    colourScale:       string;
    windowSize:        number;
    overlapLevel:      number;
    oversamplingLevel: number;
    windowFunction:    string;
    nMels:             number;
    usePcen:           boolean;
    pcenGain:          number;
    pcenBias:          number;
    pcenRoot:          number;
    pcenTimeConstant:  number;
    colorScheme:       string;
    /** Options of the 'highlight' colour scheme. */
    highlightColor?:      string;
    highlightFrom?:       number;
    highlightBackground?: string;
    reassigned:        boolean;
    noiseReduction:    boolean;
    clahe:             boolean;
    gainMode:          string;
    gainFloor?:        number;
    gainCeil?:         number;
    maxFreqMode:       string;
    maxFreqHz?:        number;
}

export const DSP_SETTINGS_DEFAULTS: Required<DspSettings> = {
    scale:             'mel',
    colourScale:       'dbSquared',
    windowSize:        1024,
    overlapLevel:      2,
    oversamplingLevel: 0,
    windowFunction:    'hann',
    nMels:             160,
    usePcen:           true,
    pcenGain:          0.8,
    pcenBias:          0.01,
    pcenRoot:          4.0,
    pcenTimeConstant:  0.4,
    colorScheme:       'grayscale',
    highlightColor:      HIGHLIGHT_DEFAULTS.color,
    highlightFrom:       HIGHLIGHT_DEFAULTS.from,
    highlightBackground: HIGHLIGHT_DEFAULTS.background,
    reassigned:        false,
    noiseReduction:    false,
    clahe:             false,
    gainMode:          'auto',
    gainFloor:         0,
    gainCeil:          100,
    maxFreqMode:       'auto',
    maxFreqHz:         10000,
};

/**
 * Version of saved settings and presets (field `settingsVersion`). Raise it when a stored value
 * changes its meaning or name, and add the step to migrateSavedSettings.
 *   1  before 1.0: fixed contrast in percent
 *   2  fixed contrast in dB; 'xenocanto' colours are called 'ember'
 */
export const SETTINGS_VERSION = 2;

/** Settings or a preset as saved by any version, in today's terms. */
export function migrateSavedSettings(saved: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = { ...saved };
    const version = typeof out.settingsVersion === 'number' ? out.settingsVersion : 1;
    if (version >= SETTINGS_VERSION) return out;
    if (out.colorScheme === 'xenocanto') out.colorScheme = 'ember';
    // Releases from 1.0 on saved dB values without a version; they always have a PCEN time
    // constant, older ones never do. Percent read as dB hides quiet calls: back to automatic.
    if (out.pcenTimeConstant == null && out.gainMode === 'fixed') {
        out.gainMode = 'auto';
        delete out.gainFloor;
        delete out.gainCeil;
    }
    out.settingsVersion = SETTINGS_VERSION;
    return out;
}

/** Read all DSP settings from the DOM controls into a plain value object. */
export function readDspSettings(d: DomRefs): DspSettings {
    const D = DSP_SETTINGS_DEFAULTS;
    const gainMode   = d.gainModeSelect?.value    || D.gainMode;
    const maxFreqMode = d.maxFreqModeSelect?.value || D.maxFreqMode;

    const settings: DspSettings = {
        scale:             d.scaleSelect?.value              || D.scale,
        colourScale:       d.colourScaleSelect?.value        || D.colourScale,
        windowSize:        parseInt(d.windowSizeSelect?.value    ?? String(D.windowSize),        10),
        overlapLevel:      parseInt(d.overlapSelect?.value       ?? String(D.overlapLevel),      10),
        oversamplingLevel: parseInt(d.oversamplingSelect?.value  ?? String(D.oversamplingLevel), 10),
        windowFunction:    d.windowFunctionSelect?.value     || D.windowFunction,
        nMels:             parseInt(d.nMelsInput?.value          ?? String(D.nMels),             10),
        usePcen:           d.pcenEnabledCheck?.checked           ?? D.usePcen,
        pcenGain:          parseFloat(d.pcenGainInput?.value     ?? String(D.pcenGain)),
        pcenBias:          parseFloat(d.pcenBiasInput?.value     ?? String(D.pcenBias)),
        pcenRoot:          parseFloat(d.pcenRootInput?.value     ?? String(D.pcenRoot)),
        pcenTimeConstant:  parseFloat(d.pcenTimeConstantInput?.value ?? String(D.pcenTimeConstant)),
        colorScheme:       d.colorSchemeSelect?.value        || D.colorScheme,
        ...readHighlightOptions(d),
        reassigned:        d.reassignedCheck?.checked            ?? D.reassigned,
        noiseReduction:    d.noiseReductionCheck?.checked        ?? D.noiseReduction,
        clahe:             d.claheCheck?.checked                 ?? D.clahe,
        gainMode,
        maxFreqMode,
    };

    if (gainMode === 'fixed') {
        settings.gainFloor = parseInt(d.floorSlider?.value ?? String(D.gainFloor), 10);
        settings.gainCeil  = parseInt(d.ceilSlider?.value  ?? String(D.gainCeil),  10);
    }
    if (maxFreqMode === 'fixed') {
        settings.maxFreqHz = parseFloat(d.maxFreqSelect?.value ?? String(D.maxFreqHz));
    }

    return settings;
}

/** Write DSP settings back to the DOM controls. */
export function applyDspSettings(d: DomRefs, p: DspSettings): void {
    if (d.scaleSelect)          d.scaleSelect.value          = p.scale;
    if (d.windowSizeSelect    && p.windowSize        != null) d.windowSizeSelect.value    = String(p.windowSize);
    if (d.overlapSelect       && p.overlapLevel      != null) d.overlapSelect.value       = String(p.overlapLevel);
    if (d.oversamplingSelect  && p.oversamplingLevel != null) d.oversamplingSelect.value  = String(p.oversamplingLevel);
    if (d.windowFunctionSelect) d.windowFunctionSelect.value = p.windowFunction;
    if (d.nMelsInput)           d.nMelsInput.value           = String(p.nMels ?? DSP_SETTINGS_DEFAULTS.nMels);
    if (d.pcenEnabledCheck)     d.pcenEnabledCheck.checked   = !!p.usePcen;
    if (d.pcenGainInput)        d.pcenGainInput.value        = String(p.pcenGain      ?? DSP_SETTINGS_DEFAULTS.pcenGain);
    if (d.pcenBiasInput)        d.pcenBiasInput.value        = String(p.pcenBias      ?? DSP_SETTINGS_DEFAULTS.pcenBias);
    if (d.pcenRootInput)        d.pcenRootInput.value        = String(p.pcenRoot      ?? DSP_SETTINGS_DEFAULTS.pcenRoot);
    if (d.pcenTimeConstantInput) d.pcenTimeConstantInput.value = String(p.pcenTimeConstant ?? DSP_SETTINGS_DEFAULTS.pcenTimeConstant);
    if (p.colorScheme && d.colorSchemeSelect) d.colorSchemeSelect.value = p.colorScheme;
    applyHighlightOptions(d, p);
    if (d.reassignedCheck)      d.reassignedCheck.checked    = !!p.reassigned;
    if (p.colourScale    != null && d.colourScaleSelect)   d.colourScaleSelect.value     = p.colourScale;
    if (p.noiseReduction != null && d.noiseReductionCheck) d.noiseReductionCheck.checked = !!p.noiseReduction;
    if (p.clahe          != null && d.claheCheck)          d.claheCheck.checked          = !!p.clahe;

    const gainMode = p.gainMode || 'auto';
    if (d.gainModeSelect) d.gainModeSelect.value = gainMode;
    if (gainMode === 'fixed' && p.gainFloor != null && p.gainCeil != null) {
        if (d.floorSlider) d.floorSlider.value = String(p.gainFloor);
        if (d.ceilSlider)  d.ceilSlider.value  = String(p.gainCeil);
    }

    const maxFreqMode = p.maxFreqMode || 'auto';
    if (d.maxFreqModeSelect) d.maxFreqModeSelect.value = maxFreqMode;
    if (maxFreqMode === 'fixed' && p.maxFreqHz != null && d.maxFreqSelect) {
        d.maxFreqSelect.value = String(p.maxFreqHz);
    }
}

// ─── Highlight colour scheme ─────────────────────────────────────────

function readHighlightOptions(d: DomRefs) {
    const o = normalizeHighlightOptions({
        color: d.highlightColorInput?.value,
        from: d.highlightFromSlider ? Number(d.highlightFromSlider.value) : undefined,
        background: d.highlightBgInput?.value,
    });
    return { highlightColor: o.color, highlightFrom: o.from, highlightBackground: o.background };
}

/** Writes the highlight controls; older settings without them get the defaults. */
export function applyHighlightOptions(d: DomRefs, p: Partial<DspSettings>): void {
    const o = normalizeHighlightOptions({ color: p.highlightColor, from: p.highlightFrom, background: p.highlightBackground });
    if (d.highlightColorInput) d.highlightColorInput.value = o.color;
    if (d.highlightFromSlider) d.highlightFromSlider.value = String(o.from);
    if (d.highlightBgInput)    d.highlightBgInput.value    = o.background;
    syncHighlightRow(d);
}

/** Shows the highlight controls only for that scheme and updates the % label. */
export function syncHighlightRow(d: DomRefs): void {
    if (d.highlightRow) d.highlightRow.hidden = d.colorSchemeSelect?.value !== 'highlight';
    if (d.highlightFromValue && d.highlightFromSlider) d.highlightFromValue.textContent = `${d.highlightFromSlider.value} %`;
}

/**
 * Scheme string the renderers use: the select value, or for 'highlight' a key that
 * also carries its options (see highlightSchemeKey).
 */
export function effectiveColorScheme(d: DomRefs, fallback = 'grayscale'): string {
    const scheme = d.colorSchemeSelect?.value || fallback;
    return scheme === 'highlight' ? highlightSchemeFromControls(d) : scheme;
}

/** Highlight scheme key from the controls, whatever scheme is selected (swatch previews). */
export function highlightSchemeFromControls(d: DomRefs): string {
    const h = readHighlightOptions(d);
    return highlightSchemeKey({ color: h.highlightColor, from: h.highlightFrom, background: h.highlightBackground });
}
