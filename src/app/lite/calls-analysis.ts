// ═══════════════════════════════════════════════════════════════════════
// app/lite/calls-analysis.ts — page "Analyse": numbers behind table and plots
//
// Calls of the view (own labels or a run's detections) with their
// measurements → columns, sorting, summary per species, histogram, scatter
// points, activity corrected for the recorded time, tables as CSV.
// Pure: data in, plain values out (drawing: ui/charts, ui/panels/analyse).
// ═══════════════════════════════════════════════════════════════════════

import { MEASURE_FIELDS, type MeasureKey } from '../../domain/callMeasurements.ts';

export type CallSource = { kind: 'labels' } | { kind: 'run'; runId: number; minScore: number };

export interface Call {
    item: string; recordingId: number;
    t0: number; t1: number; f0: number | null; f1: number | null;
    class: string; score: number | null; site: string | null; path: string | null;
    startMs: number | null; localOffsetMin: number | null;
    measured: boolean; values: Partial<Record<MeasureKey | 'snrDb', number>> | null;
    /** Fields of an own label. */
    tags?: Record<string, string>;
}

export interface Column {
    key: string; label: string; short: string; unit: string; digits: number; hint: string;
    /** A number (plots offer it) or text. */
    num: boolean;
    get: (c: Call) => number | string | null;
    /** Only there after measuring. */
    measured?: boolean;
    /** Shown before the user chose columns. */
    standard?: boolean;
}

const pad = (x: number, n = 2) => String(x).padStart(n, '0');
/** Local clock of the recorder at a call: "2024-05-01 04:12:09". */
export function callClock(c: Pick<Call, 'startMs' | 'localOffsetMin' | 't0'>): string | null {
    if (c.startMs == null) return null;
    const d = new Date(c.startMs + (c.localOffsetMin ?? 0) * 60_000 + c.t0 * 1000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
export const fileName = (path: string | null) => (path || '').split(/[\\/]/).pop() || '';

const TIMES: string[] = ['peakTime', 'centerTime', 'time5', 'time95'];

/** Fields the labels have, the common ones first. */
export function tagKeys(calls: Call[]): string[] {
    const keys = new Set<string>();
    for (const c of calls) if (c.tags) for (const k of Object.keys(c.tags)) if (c.tags[k]) keys.add(k);
    const first = Object.keys(TAG_LABELS);
    return [...keys].sort((a, b) => ((first.indexOf(a) + 1 || 99) - (first.indexOf(b) + 1 || 99)) || a.localeCompare(b));
}
const TAG_LABELS: Record<string, string> = { soundType: 'Sound type', sex: 'Sex', lifeStage: 'Age', remarks: 'Remarks' };

export function columns(name: (cls: string) => string, tags: string[] = []): Column[] {
    const text = (key: string, label: string, get: Column['get'], hint = '', standard = true): Column => ({ key, label, short: label, unit: '', digits: 0, hint, num: false, get, standard });
    const num = (key: string, label: string, short: string, unit: string, digits: number, get: Column['get'], hint = '', standard = false): Column => ({ key, label, short, unit, digits, hint, num: true, get, standard });
    return [
        text('species', 'Species', (c) => name(c.class)),
        text('recording', 'Recording', (c) => fileName(c.path)),
        text('site', 'Site', (c) => c.site),
        text('clock', 'Date and time', callClock, 'Clock of the recorder when the call begins'),
        num('start', 'Start', 'Start s', 's', 2, (c) => c.t0, 'Begin in the file', true),
        num('duration', 'Duration', 'Dur s', 's', 3, (c) => c.t1 - c.t0, 'Length of the box', true),
        num('low', 'Low freq', 'Low Hz', 'Hz', 0, (c) => c.f0, 'Lower edge of the box'),
        num('high', 'High freq', 'High Hz', 'Hz', 0, (c) => c.f1, 'Upper edge of the box'),
        num('bandwidth', 'Bandwidth', 'BW Hz', 'Hz', 0, (c) => (c.f0 != null && c.f1 != null ? c.f1 - c.f0 : null), 'Height of the box'),
        num('score', 'Score', 'Score', '', 2, (c) => c.score, 'Score of the detection'),
        { ...num('snrDb', 'SNR', 'SNR dB', 'dB', 1, (c) => c.values?.snrDb ?? null, 'Loudest frame above the quiet part around the call, in the same band', true), measured: true },
        ...tags.map((k) => text(`tag:${k}`, TAG_LABELS[k] ?? k, (c) => c.tags?.[k] || null, 'Field of the label', false)),
        ...MEASURE_FIELDS.map((f): Column => ({
            // times count from the begin of the call here: comparable between calls
            key: f.key, label: f.label, short: f.short, unit: f.unit, digits: f.unit === 's' ? 3 : f.digits, num: true, measured: true, standard: !!f.standard,
            hint: TIMES.includes(f.key) ? f.hint.replace('file time', 'from the begin of the call') : f.hint,
            get: (c) => { const v = c.values?.[f.key]; return v == null ? null : TIMES.includes(f.key) ? v - c.t0 : v; },
        })),
    ];
}

export const format = (col: Column, v: number | string | null) => (v == null ? '' : typeof v === 'number' ? v.toFixed(col.digits) : v);

/** Rows in the order of a column; empty values last in both directions. */
export function sorted(calls: Call[], col: Column, desc: boolean): Call[] {
    const dir = desc ? -1 : 1;
    return calls.map((c, i) => ({ c, i, v: col.get(c) })).sort((a, b) => {
        const na = a.v == null || a.v === '', nb = b.v == null || b.v === '';
        if (na || nb) return na && nb ? a.i - b.i : na ? 1 : -1;
        const d = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : String(a.v).localeCompare(String(b.v));
        return d ? d * dir : a.i - b.i;
    }).map((x) => x.c);
}

/** Linear quantile (as in R type 7) of sorted values. */
export function quantile(s: number[], q: number): number {
    if (!s.length) return NaN;
    const p = (s.length - 1) * q, i = Math.floor(p);
    return s[i] + (p - i) * ((s[i + 1] ?? s[i]) - s[i]);
}

export interface Summary { n: number; mean: number; sd: number; min: number; q1: number; median: number; q3: number; max: number; /** Last values within 1.5 IQR of the middle half. */ low: number; high: number }

export function summary(values: (number | null)[]): Summary | null {
    const s = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!s.length) return null;
    const mean = s.reduce((a, b) => a + b, 0) / s.length;
    const sd = s.length > 1 ? Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / (s.length - 1)) : NaN;
    const q1 = quantile(s, 0.25), q3 = quantile(s, 0.75), reach = 1.5 * (q3 - q1);
    return { n: s.length, mean, sd, min: s[0], q1, median: quantile(s, 0.5), q3, max: s[s.length - 1],
        low: Math.min(q1, s.find((v) => v >= q1 - reach) ?? q1), high: Math.max(q3, s.reduce((m, v) => (v <= q3 + reach ? v : m), q3)) };
}

/** Classes with their calls, most first. */
export function classCounts(calls: Call[]): { cls: string; n: number }[] {
    const m = new Map<string, number>();
    for (const c of calls) m.set(c.class, (m.get(c.class) ?? 0) + 1);
    return [...m].map(([cls, n]) => ({ cls, n })).sort((a, b) => b.n - a.n || a.cls.localeCompare(b.cls));
}

/** Numbers of one column per class, classes in the given order. */
export function perClass(calls: Call[], col: Column, classes: string[]): { cls: string; s: Summary | null }[] {
    const m = new Map<string, (number | null)[]>(classes.map((c) => [c, []]));
    for (const c of calls) m.get(c.class)?.push(col.get(c) as number | null);
    return classes.map((cls) => ({ cls, s: summary(m.get(cls)!) }));
}

/** Axis limits and ticks on clean numbers (1, 2, 5 × 10ⁿ). */
export function niceTicks(lo: number, hi: number, about = 5): { lo: number; hi: number; ticks: number[]; step: number } {
    if (!(hi > lo)) { const d = Math.abs(lo) * 0.1 || 1; lo -= d; hi += d; }
    const raw = (hi - lo) / Math.max(1, about), p = 10 ** Math.floor(Math.log10(raw));
    const step = ([1, 2, 5, 10].find((m) => m * p >= raw * 0.999) ?? 10) * p;
    const a = Math.floor(lo / step + 1e-9) * step, b = Math.ceil(hi / step - 1e-9) * step;
    const ticks: number[] = [];
    for (let i = 0; a + i * step <= b + step * 1e-6; i++) ticks.push(Number((a + i * step).toPrecision(12)));
    return { lo: a, hi: ticks[ticks.length - 1], ticks, step };
}

export interface Histogram { lo: number; width: number; bins: number[]; n: number }

/** Bins on clean borders (Freedman–Diaconis, 8 to 60 bins). */
export function histogram(values: (number | null)[]): Histogram | null {
    const s = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!s.length) return null;
    const lo = s[0], hi = s[s.length - 1];
    const fd = (2 * (quantile(s, 0.75) - quantile(s, 0.25))) / Math.cbrt(s.length);
    const want = Math.min(60, Math.max(8, fd > 0 ? (hi - lo) / fd : 12));
    const t = niceTicks(lo, hi, want);
    const bins = new Array(Math.max(1, t.ticks.length - 1)).fill(0);
    for (const v of s) bins[Math.min(bins.length - 1, Math.max(0, Math.floor((v - t.lo) / t.step + 1e-9)))]++;
    return { lo: t.lo, width: t.step, bins, n: s.length };
}

// ── Activity ──────────────────────────────────────────────────────────

export interface ActivityData {
    classes: [string, number][];
    cells: { class: string; site: string | null; day: string; hour: number; calls: number }[];
    effort: { site: string | null; day: string; hour: number; seconds: number }[];
    noTime: number;
}

export type ActivityBy = 'hour' | 'day' | 'week' | 'month' | 'site';
export interface ActivityRow { key: string; calls: number; hours: number; rate: number | null }

/** Monday of the week of a day. */
const monday = (day: string) => {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
};
const keyOf = (by: ActivityBy) => (x: { site: string | null; day: string; hour: number }) =>
    by === 'hour' ? pad(x.hour) : by === 'day' ? x.day : by === 'week' ? monday(x.day) : by === 'month' ? x.day.slice(0, 7) : x.site ?? '';

/** Days, weeks or months from the first to the last, the ones without recordings too. */
function range(keys: string[], by: ActivityBy): string[] {
    const s = [...new Set(keys)].sort();
    if (by === 'hour') return Array.from({ length: 24 }, (_, i) => pad(i));
    if (by === 'site' || s.length < 2) return s;
    const out: string[] = [];
    const d = new Date(`${by === 'month' ? `${s[0]}-01` : s[0]}T00:00:00Z`);
    for (let i = 0; i < 2000; i++) {
        const k = d.toISOString().slice(0, by === 'month' ? 7 : 10);
        if (k > s[s.length - 1]) return out;
        out.push(k);
        if (by === 'month') d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + (by === 'week' ? 7 : 1));
    }
    return s;   // clocks years apart: only the days there are
}

/** Calls, recorded hours and calls per recorded hour. `cls` null = all classes there are cells for. */
export function activity(a: ActivityData, by: ActivityBy, cls: string | null): ActivityRow[] {
    const key = keyOf(by);
    const calls = new Map<string, number>(), secs = new Map<string, number>();
    for (const c of a.cells) if (cls == null || c.class === cls) calls.set(key(c), (calls.get(key(c)) ?? 0) + c.calls);
    for (const e of a.effort) secs.set(key(e), (secs.get(key(e)) ?? 0) + e.seconds);
    return range([...secs.keys(), ...calls.keys()], by).map((k) => {
        const n = calls.get(k) ?? 0, hours = (secs.get(k) ?? 0) / 3600;
        return { key: k, calls: n, hours, rate: hours > 0 ? n / hours : null };
    });
}

export interface DayHour { days: string[]; /** [day index, hour, calls per recorded hour, calls, hours] */ cells: [number, number, number, number, number][]; max: number;
    /** Days without recordings are left out. */
    gaps: boolean }

/** Day × hour picture of one class; hours without recordings are missing, silent ones are 0. */
export function dayHour(a: ActivityData, cls: string | null): DayHour {
    const calls = new Map<string, number>(), secs = new Map<string, number>();
    const k = (x: { day: string; hour: number }) => `${x.day}|${x.hour}`;
    for (const c of a.cells) if (cls == null || c.class === cls) calls.set(k(c), (calls.get(k(c)) ?? 0) + c.calls);
    for (const e of a.effort) secs.set(k(e), (secs.get(k(e)) ?? 0) + e.seconds);
    // scattered days over months would become hairlines: then only the days with recordings
    const all = range(a.effort.map((e) => e.day), 'day'), recorded = new Set(a.effort.map((e) => e.day));
    const gaps = all.length > 60 && recorded.size < all.length / 2;
    const days = gaps ? all.filter((d) => recorded.has(d)) : all;
    const at = new Map(days.map((d, i) => [d, i]));
    let max = 0;
    const cells: DayHour['cells'] = [];
    for (const [key, s] of secs) {
        const [day, hour] = key.split('|');
        const n = calls.get(key) ?? 0, rate = n / (s / 3600);
        max = Math.max(max, rate);
        cells.push([at.get(day)!, Number(hour), rate, n, s / 3600]);
    }
    return { days, cells, max, gaps };
}

// ── Tables ────────────────────────────────────────────────────────────

/** RFC 4180; text that a spreadsheet would run as a formula gets an apostrophe. */
export function csv(rows: (string | number | null)[][]): string {
    const cell = (v: string | number | null) => {
        if (v == null) return '';
        if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
        const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

const head = (c: Column) => (c.unit ? `${c.label} (${c.unit})` : c.label);
const round = (v: number, d: number) => Number(v.toFixed(d));

/** All columns that hold something, whatever the table shows; the class as stored comes with it. */
export function callsCsv(calls: Call[], cols: Column[]): string {
    const used = cols.filter((c) => calls.some((x) => { const v = c.get(x); return v != null && v !== ''; }));
    return csv([[...used.map(head), 'Class', 'File'],
        ...calls.map((c) => [...used.map((k) => { const v = k.get(c); return typeof v === 'number' ? round(v, Math.max(k.digits, k.unit === 's' ? 4 : 0)) : v; }), c.class, c.path])]);
}

export function summaryCsv(calls: Call[], cols: Column[], classes: string[], name: (cls: string) => string): string {
    const rows: (string | number | null)[][] = [['Species', 'Measurement', 'Unit', 'n', 'Mean', 'SD', 'Min', 'Q1', 'Median', 'Q3', 'Max']];
    for (const col of cols.filter((c) => c.num)) {
        for (const { cls, s } of perClass(calls, col, classes)) {
            if (s) rows.push([name(cls), col.label, col.unit, s.n, ...[s.mean, s.sd, s.min, s.q1, s.median, s.q3, s.max].map((v) => (Number.isFinite(v) ? round(v, col.digits + 1) : null))]);
        }
    }
    return csv(rows);
}

export function activityCsv(a: ActivityData, by: ActivityBy, classes: string[], name: (cls: string) => string): string {
    const rows: (string | number | null)[][] = [['Species', { hour: 'Hour', day: 'Day', week: 'Week from', month: 'Month', site: 'Site' }[by], 'Calls', 'Recorded hours', 'Calls per recorded hour']];
    for (const cls of classes) for (const r of activity(a, by, cls)) rows.push([name(cls), r.key || 'no site', r.calls, round(r.hours, 3), r.rate == null ? null : round(r.rate, 3)]);
    return csv(rows);
}
