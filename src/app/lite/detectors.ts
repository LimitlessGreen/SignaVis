// ═══════════════════════════════════════════════════════════════════════
// app/lite/detectors.ts — settings of the detectors (panel "Detectors")
//
// Energy: louder than the background around it. Amplitude: louder than a
// fixed level. Template: looks like a marked call. Defaults for groups of
// animals, settings taken from a marked call, kept detectors. Pure.
// ═══════════════════════════════════════════════════════════════════════

import type { DetectParams, Template } from './analysis-types.ts';

export type DetectorKind = 'energy' | 'amplitude' | 'template';

export interface Detector {
    name: string;
    kind: DetectorKind;
    params: DetectParams;
    /** Template matching: the call and the least similarity. */
    template: (Template & { from: string }) | null;
    minScore: number;
}

export const DETECT_DEFAULTS: DetectParams = { freqMin: 1000, freqMax: 10_000, minDuration: 0.05, maxDuration: 5, minGap: 0.1, minOccupancy: 0.5, snrDb: 10, noiseBlock: 10, noisePercentile: 0.2, levelDb: null, tighten: true };

/** Starting points; the band and the length do most of the work. */
export const STARTS: { name: string; hint: string; params: Partial<DetectParams> }[] = [
    { name: 'Songbirds', hint: '2–9 kHz, 0.1–5 s', params: { freqMin: 2000, freqMax: 9000, minDuration: 0.1, maxDuration: 5, minGap: 0.2 } },
    { name: 'Flight calls at night', hint: '2–10 kHz, 20–400 ms', params: { freqMin: 2000, freqMax: 10_000, minDuration: 0.02, maxDuration: 0.4, minGap: 0.05, snrDb: 8 } },
    { name: 'Owls and doves', hint: '200–1200 Hz, 0.2–4 s', params: { freqMin: 200, freqMax: 1200, minDuration: 0.2, maxDuration: 4, minGap: 0.3, snrDb: 8 } },
    { name: 'Frogs', hint: '500–4000 Hz, 0.1–20 s', params: { freqMin: 500, freqMax: 4000, minDuration: 0.1, maxDuration: 20, minGap: 0.4, noiseBlock: 60 } },
    { name: 'Bats', hint: '18–120 kHz, 2–60 ms', params: { freqMin: 18_000, freqMax: 120_000, minDuration: 0.002, maxDuration: 0.06, minGap: 0.004, snrDb: 12, noiseBlock: 2 } },
    { name: 'Engines and boats', hint: '50–500 Hz, 5–120 s', params: { freqMin: 50, freqMax: 500, minDuration: 5, maxDuration: 120, minGap: 3, snrDb: 6, noiseBlock: 300, tighten: false } },
];

const clamp = (v: number, lo: number, hi: number, or: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or);

/** Values the detector can work with, whatever was typed. */
export function clean(p: Partial<DetectParams>): DetectParams {
    const d = DETECT_DEFAULTS, q = { ...d, ...p };
    const freqMin = clamp(q.freqMin, 0, 400_000, d.freqMin);
    const minDuration = clamp(q.minDuration, 0.001, 600, d.minDuration);
    return {
        freqMin, freqMax: q.freqMax ? clamp(q.freqMax, freqMin + 50, 500_000, Math.max(d.freqMax, freqMin + 50)) : 0,
        minDuration, maxDuration: clamp(q.maxDuration, minDuration, 3600, Math.max(d.maxDuration, minDuration)),
        minGap: clamp(q.minGap, 0, 60, d.minGap), minOccupancy: clamp(q.minOccupancy, 0.05, 1, d.minOccupancy),
        snrDb: clamp(q.snrDb, 1, 60, d.snrDb), noiseBlock: clamp(q.noiseBlock, 0.5, 600, d.noiseBlock), noisePercentile: clamp(q.noisePercentile, 0.02, 0.9, d.noisePercentile),
        levelDb: q.levelDb == null ? null : clamp(q.levelDb, -140, 0, -50), tighten: !!q.tighten,
    };
}

const nice = (v: number, up: boolean) => { const s = v >= 10_000 ? 500 : v >= 1000 ? 100 : 10; return (up ? Math.ceil : Math.floor)(v / s) * s; };

/** Band and length around a marked call: some room on every side. */
export function fromCall(p: DetectParams, c: { start: number; end: number; freqMin: number | null; freqMax: number | null }): DetectParams {
    const len = c.end - c.start;
    const band = c.freqMax != null && c.freqMax > 0 ? { freqMin: nice((c.freqMin ?? 0) * 0.85, false), freqMax: nice(c.freqMax * 1.15, true) } : {};
    const r = (v: number) => Number(v.toPrecision(2));
    return clean({ ...p, ...band, minDuration: r(len * 0.4), maxDuration: r(len * 2.5), minGap: r(Math.min(p.minGap, len * 0.5)) });
}

export function parseDetectors(text: string | null): Detector[] {
    try {
        const v = JSON.parse(text || '[]');
        return (Array.isArray(v) ? v : []).filter((d) => d && typeof d.name === 'string' && d.name && ['energy', 'amplitude', 'template'].includes(d.kind) && (d.kind !== 'template' || Array.isArray(d.template?.data)))
            .map((d) => ({ name: d.name, kind: d.kind, params: clean(d.params || {}), template: d.kind === 'template' ? d.template : null, minScore: clamp(d.minScore, 0.05, 1, 0.5) }));
    } catch { return []; }
}

/** Keep a detector; one with the same name is replaced. Newest first, 40 at most. */
export const putDetector = (list: Detector[], d: Detector) => [d, ...list.filter((x) => x.name.toLowerCase() !== d.name.toLowerCase())].slice(0, 40);
