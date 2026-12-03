// ═══════════════════════════════════════════════════════════════════════
// domain/catalog/track-profile.ts — elevation profile of a GPS track
//
// Pure helpers for the map: the profile chart (height over distance), where
// a detection lies on the track (by its time), and colours per species.
// ═══════════════════════════════════════════════════════════════════════

import type { MapDetection, ProfilePoint, TrackProfile } from './catalog-types.ts';

/** Index of the point closest in time to `t` (points sorted by time); -1 for none. */
export function nearestByTime(pts: ProfilePoint[], t: number): number {
    if (!pts.length) return -1;
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].tMs < t) lo = mid + 1; else hi = mid;
    }
    return lo > 0 && t - pts[lo - 1].tMs <= pts[lo].tMs - t ? lo - 1 : lo;
}

/** Index of the point closest along the track to `distM`; -1 for none. */
export function nearestByDist(pts: ProfilePoint[], distM: number): number {
    if (!pts.length) return -1;
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].distM < distM) lo = mid + 1; else hi = mid;
    }
    return lo > 0 && distM - pts[lo - 1].distM <= pts[lo].distM - distM ? lo - 1 : lo;
}

/** Detections made on the track: within its time span (plus `slackMs`), each with its distance along it. */
export function detectionsOnTrack(p: TrackProfile, dets: MapDetection[], slackMs = 60_000): { det: MapDetection; distM: number }[] {
    const pts = p.points;
    if (!pts.length) return [];
    const t0 = pts[0].tMs - slackMs, t1 = pts[pts.length - 1].tMs + slackMs;
    return dets.filter((d) => d.tMs != null && d.tMs >= t0 && d.tMs <= t1)
        .map((det) => ({ det, distM: pts[nearestByTime(pts, det.tMs!)].distM }))
        .sort((a, b) => a.distM - b.distM);
}

export interface ProfileScale { x: (distM: number) => number; y: (alt: number) => number; lo: number; hi: number }

/** Scales for a chart `w`×`h` (inner, without margins): heights padded so a flat track is not a line at the edge. */
export function profileScale(p: TrackProfile, w: number, h: number): ProfileScale {
    const span = Math.max(1, p.lengthM);
    let lo = p.minAlt ?? 0, hi = p.maxAlt ?? 1;
    const pad = Math.max(5, (hi - lo) * 0.1);
    lo -= pad; hi += pad;
    return { x: (d) => (d / span) * w, y: (a) => h - ((a - lo) / (hi - lo)) * h, lo, hi };
}

/** SVG path of the filled height area (gaps without height are bridged; none → ''). */
export function profilePath(p: TrackProfile, s: ProfileScale, h: number): string {
    const pts = p.points.filter((q) => q.alt != null);
    if (!pts.length) return '';
    const line = pts.map((q, i) => `${i ? 'L' : 'M'}${s.x(q.distM).toFixed(1)},${s.y(q.alt!).toFixed(1)}`).join('');
    return `${line}L${s.x(pts[pts.length - 1].distM).toFixed(1)},${h}L${s.x(pts[0].distM).toFixed(1)},${h}Z`;
}

/** Round axis steps (1, 2, 5 × 10ⁿ) with about `n` ticks between lo and hi. */
export function ticks(lo: number, hi: number, n = 4): number[] {
    if (!(hi > lo)) return [lo];
    const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw));
    const step = [5, 2, 1].map((m) => m * mag).find((x) => x <= raw + 1e-9)!;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1e6) / 1e6);
    return out;
}

export const fmtDist = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10_000 ? 2 : 1)} km`);
export function fmtDuration(ms: number): string {
    const min = Math.round(ms / 60_000);
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

/** Heatmap colours (light yellow → dark red), low to high. */
export const HEAT_COLORS = ['#ffffb2', '#fed976', '#feb24c', '#fd8d3c', '#f03b20', '#bd0026'];
/** Colour of a cell with `v` of at most `max` (log scale: a few busy cells do not wash out the rest). */
export function heatColor(v: number, max: number): string {
    if (max <= 1) return HEAT_COLORS[HEAT_COLORS.length - 1];
    const f = Math.log(Math.max(1, v)) / Math.log(max);
    return HEAT_COLORS[Math.min(HEAT_COLORS.length - 1, Math.max(0, Math.round(f * (HEAT_COLORS.length - 1))))];
}

/** Distinct colours for the most frequent species; the rest share grey. */
export const SPECIES_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#bfef45', '#469990', '#9a6324', '#800000', '#000075'];
export const OTHER_SPECIES_COLOR = '#8a8a8a';
export function speciesColors(classes: [string, number][]): Map<string, string> {
    return new Map(classes.slice(0, SPECIES_COLORS.length).map(([c], i) => [c, SPECIES_COLORS[i]]));
}
