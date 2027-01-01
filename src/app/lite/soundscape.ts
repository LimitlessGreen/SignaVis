// ═══════════════════════════════════════════════════════════════════════
// app/lite/soundscape.ts — page "Soundscape": numbers behind its pictures
//
// Pieces of all recordings (indices, levels, spectra) → put in order by
// time, hour, day, month or site; levels averaged as energy, indices as
// median; calibration as an offset in dB. Pure.
// ═══════════════════════════════════════════════════════════════════════

import type { Segment, SoundscapeRow } from './analysis-types.ts';
import { csv, quantile } from './calls-analysis.ts';

export interface Piece { seg: Segment; recordingId: number; path: string | null; site: string; nyquist: number; /** Local clock (ms as if UTC); null = unknown. */ ms: number | null }

export type SoundBy = 'time' | 'hour' | 'day' | 'month' | 'site';

export interface IndexField { key: keyof Segment; label: string; unit: string; digits: number; hint: string; level?: boolean }

export const INDEX_FIELDS: IndexField[] = [
    { key: 'aci', label: 'Acoustic complexity (ACI)', unit: '', digits: 0, hint: 'How much the intensity changes from moment to moment: high with bird song, low with constant noise. Per minute of sound, so pieces of different length compare.' },
    { key: 'adi', label: 'Acoustic diversity (ADI)', unit: '', digits: 2, hint: 'Shannon diversity of the share of loud moments per 1 kHz band (0–10 kHz, −50 dB)' },
    { key: 'aei', label: 'Acoustic evenness (AEI)', unit: '', digits: 2, hint: 'Gini index of the same shares: low = all bands equally busy' },
    { key: 'bi', label: 'Bioacoustic index (BI)', unit: '', digits: 1, hint: 'Area of the mean spectrum above its minimum, 2–8 kHz' },
    { key: 'ndsi', label: 'Biophony to anthrophony (NDSI)', unit: '', digits: 2, hint: '2–11 kHz against 1–2 kHz: 1 = only biophony, −1 = only anthrophony' },
    { key: 'h', label: 'Total entropy (H)', unit: '', digits: 3, hint: 'Entropy of spectrum × envelope: 1 = even noise, 0 = one pure tone' },
    { key: 'leq', label: 'Level Leq', unit: 'dB', digits: 1, hint: 'Energy-equivalent level, whole band, unweighted', level: true },
    { key: 'l10', label: 'Level L10', unit: 'dB', digits: 1, hint: 'Exceeded 10 % of the time: the loud events', level: true },
    { key: 'l50', label: 'Level L50', unit: 'dB', digits: 1, hint: 'Exceeded half of the time', level: true },
    { key: 'l90', label: 'Level L90', unit: 'dB', digits: 1, hint: 'Exceeded 90 % of the time: the background', level: true },
    { key: 'peak', label: 'Peak', unit: 'dB', digits: 1, hint: 'Loudest sample', level: true },
];

export function pieces(rows: SoundscapeRow[]): Piece[] {
    return rows.flatMap((r) => r.segments.map((seg) => ({
        seg, recordingId: r.recordingId, path: r.path, site: r.site ?? '', nyquist: r.sampleRate / 2,
        ms: r.startMs == null ? null : r.startMs + (r.localOffsetMin ?? 0) * 60_000 + seg.t0 * 1000,
    })));
}

const iso = (ms: number) => new Date(ms).toISOString();
export const clock = (ms: number | null) => (ms == null ? '' : `${iso(ms).slice(0, 10)} ${iso(ms).slice(11, 19)}`);

/** Largest value of a long list (a view has more pieces than a call can take arguments). */
const largest = (list: Piece[], of: (p: Piece) => number, least = 0) => list.reduce((m, p) => Math.max(m, of(p)), least);

/** Order of two cells of the table; an index that could not be computed (silence) comes last in both directions. */
export function compareCells(a: string | number | null, b: string | number | null, desc: boolean): number {
    const none = (v: string | number | null) => v == null || v === '' || Number.isNaN(v);
    if (none(a) || none(b)) return Number(none(a)) - Number(none(b));
    const d = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
    return desc ? -d : d;
}

export interface Group { key: string; label: string; pieces: Piece[] }

/** Pieces in columns. By time: in order, `most` columns at most (gaps between recordings are left out). */
export function groups(list: Piece[], by: SoundBy, most: number): Group[] {
    if (by === 'time') {
        const timed = [...list].sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity) || a.recordingId - b.recordingId || a.seg.t0 - b.seg.t0);
        const n = Math.min(Math.max(1, most), timed.length);
        return Array.from({ length: n }, (_, i) => {
            const part = timed.slice(Math.floor((i * timed.length) / n), Math.floor(((i + 1) * timed.length) / n));
            return { key: String(i), label: clock(part[0].ms).slice(0, 16) || 'no date', pieces: part };
        });
    }
    const m = new Map<string, Piece[]>();
    if (by === 'hour') for (let i = 0; i < 24; i++) m.set(String(i).padStart(2, '0'), []);
    for (const p of list) {
        if (by !== 'site' && p.ms == null) continue;
        const k = by === 'site' ? p.site : by === 'hour' ? iso(p.ms!).slice(11, 13) : iso(p.ms!).slice(0, by === 'day' ? 10 : 7);
        (m.get(k) ?? m.set(k, []).get(k)!).push(p);
    }
    return [...m].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true })).map(([key, p]) => ({ key, label: by === 'day' ? key.slice(5) : by === 'site' ? key || 'no site' : key, pieces: p }));
}

/** Labels under columns in time: clock within one day (seconds for pieces under a minute), day and clock within a week, else the day. */
export function timeLabels(gs: Group[]): string[] {
    const at = gs.map((g) => clock(g.pieces[0]?.ms ?? null));
    const days = new Set(at.filter(Boolean).map((s) => s.slice(0, 10))).size;
    const end = gs.some((g) => g.pieces[0]?.seg.seconds < 60) ? 19 : 16;
    return at.map((s) => (!s ? 'no date' : days === 1 ? s.slice(11, end) : days <= 7 ? s.slice(5, 16) : s.slice(0, 10)));
}

/** Mean of levels as energy (dB). */
export function meanDb(v: number[]): number | null {
    const s = v.filter(Number.isFinite);
    return s.length ? 10 * Math.log10(s.reduce((a, x) => a + 10 ** (x / 10), 0) / s.length) : null;
}
export const median = (v: number[]) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? quantile(s, 0.5) : null; };

/** One value per group: Leq as energy, everything else as median. `cal` is added to levels. */
export function indexOf(g: Group, f: IndexField, cal: number): number | null {
    const v = g.pieces.map((p) => p.seg[f.key] as number);
    const x = f.key === 'leq' ? meanDb(v) : median(v);
    return x == null ? null : x + (f.level ? cal : 0);
}

export interface Picture { cols: number; bands: number; /** Hz at the top. */ top: number; data: Float32Array }

/**
 * Mean spectrum per group, bands × groups; recordings with a lower sample rate leave the top empty (NaN).
 * Their bands are narrower: a band of the picture gets the energy of all it covers, split where one ends in between.
 */
export function picture(gs: Group[], bands = 128): Picture {
    const top = largest(gs.flatMap((g) => g.pieces), (p) => p.nyquist, 1);
    const data = new Float32Array(gs.length * bands).fill(NaN);
    gs.forEach((g, x) => {
        const sum = new Float64Array(bands), n = new Uint32Array(bands);
        for (const p of g.pieces) {
            const own = p.seg.ltsa.length, per = (top / bands / p.nyquist) * own;   // own bands in one of the picture
            for (let b = 0; b < bands && (b + 0.5) * per < own; b++) {
                let e = 0, any = false;
                for (let k = Math.floor(b * per + 1e-9); k < own && k < (b + 1) * per - 1e-9; k++) {
                    const v = p.seg.ltsa[k];
                    if (v == null || !Number.isFinite(v)) continue;
                    e += 10 ** (v / 10) * (Math.min(k + 1, (b + 1) * per) - Math.max(k, b * per));
                    any = true;
                }
                if (any) { sum[b] += e; n[b]++; }
            }
        }
        for (let b = 0; b < bands; b++) if (n[b]) data[x * bands + b] = 10 * Math.log10(sum[b] / n[b]);
    });
    return { cols: gs.length, bands, top, data };
}

/** Every band against its own quiet level (10th percentile of the columns): constant hum disappears. */
export function relative(p: Picture): Picture {
    const data = new Float32Array(p.data);
    for (let b = 0; b < p.bands; b++) {
        const v: number[] = [];
        for (let x = 0; x < p.cols; x++) if (Number.isFinite(data[x * p.bands + b])) v.push(data[x * p.bands + b]);
        const q = quantile(v.sort((a, c) => a - c), 0.1);
        for (let x = 0; x < p.cols; x++) data[x * p.bands + b] -= q;
    }
    return { ...p, data };
}

/** Limits of the colours: nearly the lowest to nearly the highest value. */
export function limits(p: Picture): [number, number] {
    const v = Array.from(p.data).filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return [-90, 0];
    const lo = quantile(v, 0.03), hi = quantile(v, 0.997);
    return hi - lo > 1 ? [lo, hi] : [lo - 1, lo + 1];
}

/** Third-octave bands: nominal centres from 50 Hz (as the levels). */
const NOMINAL = [1, 1.25, 1.6, 2, 2.5, 3.15, 4, 5, 6.3, 8];
export function thirdLabels(n: number): string[] {
    return Array.from({ length: n }, (_, i) => {
        const k = i + 17, hz = NOMINAL[k % 10] * 10 ** Math.floor(k / 10);   // band 17 of ISO 266 is 50 Hz
        return hz >= 1000 ? `${Number((hz / 1000).toPrecision(3))}k` : String(Number(hz.toPrecision(3)));
    });
}

export interface Thirds { labels: string[]; mean: (number | null)[]; l10: (number | null)[]; l50: (number | null)[]; l90: (number | null)[] }

/** Third-octave spectrum of pieces: energy mean and the levels exceeded by 10 / 50 / 90 % of the pieces. */
export function thirds(list: Piece[], cal: number): Thirds {
    const n = largest(list, (p) => p.seg.thirds.length);
    const out: Thirds = { labels: thirdLabels(n), mean: [], l10: [], l50: [], l90: [] };
    for (let b = 0; b < n; b++) {
        const v = list.map((p) => p.seg.thirds[b]).filter((x) => Number.isFinite(x)).sort((a, c) => a - c);
        const add = (x: number | null) => (x == null || Number.isNaN(x) ? null : x + cal);
        out.mean.push(add(meanDb(v)));
        out.l10.push(add(quantile(v, 0.9))); out.l50.push(add(quantile(v, 0.5))); out.l90.push(add(quantile(v, 0.1)));
    }
    return out;
}

/** Table of all pieces; `full` adds the third-octave levels. */
export function soundscapeCsv(list: Piece[], cal: number, full: boolean): string {
    const n = full ? largest(list, (p) => p.seg.thirds.length) : 0;
    const r = (v: number | null, d: number, add = 0) => (v != null && Number.isFinite(v) ? Number((v + add).toFixed(d)) : null);
    const unit = cal ? 'dB' : 'dB FS';
    return csv([
        ['File', 'Site', 'Date and time', 'Start (s)', 'Length (s)', ...INDEX_FIELDS.map((f) => (f.level ? `${f.label} (${unit})` : f.label)), ...thirdLabels(n).map((l) => `${l} Hz (${unit})`)],
        ...list.map((p) => [p.path, p.site, clock(p.ms), r(p.seg.t0, 2), r(p.seg.seconds, 2),
            ...INDEX_FIELDS.map((f) => r(p.seg[f.key] as number | null, f.level ? 2 : 4, f.level ? cal : 0)),
            ...Array.from({ length: n }, (_, b) => r(p.seg.thirds[b] ?? null, 1, cal))]),
    ]);
}
