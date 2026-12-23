// ═══════════════════════════════════════════════════════════════════════
// app/lite/deliver.ts — page "Deliver": settings of an export and what
// follows from them (task for export.rs, size, one line that says it all)
// ═══════════════════════════════════════════════════════════════════════

import type { CallSource } from './calls-analysis.ts';
import type { ExportJob, ExportPreview, ExportWhat } from './analysis-types.ts';

export type DeliverKind = ExportWhat['kind'];

export interface DeliverSettings {
    kind: DeliverKind;
    /** Room before and after a call (s). */
    padS: number;
    /** Pieces of whole recordings (s, 0 = whole). */
    splitS: number;
    table: 'raven' | 'audacity' | 'csv';
    /** File name without ending; "/" makes folders. */
    name: string;
    format: ExportJob['format'];
    /** 0 = as recorded. */
    sampleRate: number;
    mono: boolean;
    filter: 'off' | 'band' | 'call';
    lowHz: number | null; highHz: number | null;
    normalize: boolean; peakDb: number;
    /** A CSV with everything about the files written. */
    list: boolean;
}

export const DELIVER_DEFAULTS: DeliverSettings = {
    kind: 'clips', padS: 1, splitS: 60, table: 'raven', name: '{species}/{recording}_{start}', format: 'pcm16', sampleRate: 0, mono: false,
    filter: 'off', lowHz: null, highHz: null, normalize: false, peakDb: -3, list: true,
};

export interface Recipe { id: string; title: string; hint: string; set: Partial<DeliverSettings> }

/** Ready-made settings to start from. */
export const RECIPES: Recipe[] = [
    { id: 'species', title: 'Clips by species', hint: 'One file per call with 1 s around it, a folder per species', set: { kind: 'clips' } },
    { id: 'training', title: 'Training data', hint: '48 kHz mono, a folder per species, as BirdNET and others read it', set: { kind: 'clips', padS: 0.5, sampleRate: 48_000, mono: true, name: '{species}/{site}_{date}_{time}_{n}' } },
    { id: 'listen', title: 'Clips to listen to', hint: 'Only the band of the call, equally loud', set: { kind: 'clips', padS: 2, sampleRate: 48_000, mono: true, filter: 'call', normalize: true, name: '{species} {date} {time} {site}' } },
    { id: 'split', title: 'Split recordings', hint: 'Every recording in pieces of one minute', set: { kind: 'recordings', splitS: 60, name: '{site}/{recording}_{start}' } },
    { id: 'convert', title: 'Convert recordings', hint: 'Whole recordings as WAV, 16 bit', set: { kind: 'recordings', splitS: 0, name: '{recording}' } },
    { id: 'raven', title: 'Raven tables', hint: 'A selection table per recording, with measurements', set: { kind: 'tables', table: 'raven', name: '{recording}' } },
    { id: 'csv', title: 'One CSV of all calls', hint: 'For R, Python and spreadsheets, with measurements', set: { kind: 'tables', table: 'csv', name: 'calls' } },
];
export const fromRecipe = (r: Recipe): DeliverSettings => ({ ...DELIVER_DEFAULTS, ...r.set });

/** Fields of a file name, with what they stand for. */
export const NAME_FIELDS: { key: string; label: string; calls?: boolean }[] = [
    { key: 'species', label: 'Species', calls: true }, { key: 'recording', label: 'Recording' }, { key: 'site', label: 'Site' }, { key: 'date', label: 'Date' }, { key: 'time', label: 'Time' },
    { key: 'start', label: 'Start (s)' }, { key: 'end', label: 'End (s)' }, { key: 'score', label: 'Score', calls: true }, { key: 'n', label: 'Number' },
];
/** Fields that say something for these files (a table covers a whole recording). */
export const fieldsFor = (s: Pick<DeliverSettings, 'kind' | 'table'>) =>
    (s.kind === 'tables' ? (s.table === 'csv' ? [] : NAME_FIELDS.filter((f) => ['recording', 'site', 'date', 'time'].includes(f.key))) : NAME_FIELDS.filter((f) => s.kind === 'clips' || !f.calls));

const within = (v: unknown, min: number, max: number, or: number) => { const n = Number(v); return v !== '' && v != null && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : or; };
const oneOf = <T>(v: unknown, list: readonly T[], or: T): T => (list.includes(v as T) ? (v as T) : or);

/** Settings from anywhere (kept, typed) made valid. */
export function cleanDeliver(x: Partial<DeliverSettings> | null | undefined): DeliverSettings {
    const d = DELIVER_DEFAULTS, s = { ...d, ...(x && typeof x === 'object' ? x : {}) };
    const hz = (v: unknown) => (v == null || v === '' || !(Number(v) > 0) ? null : Math.min(384_000, Number(v)));
    let lowHz = hz(s.lowHz), highHz = hz(s.highHz);
    if (lowHz != null && highHz != null && lowHz > highHz) [lowHz, highHz] = [highHz, lowHz];
    const split = within(s.splitS, 0, 86_400, d.splitS);
    return {
        kind: oneOf(s.kind, ['clips', 'recordings', 'tables'] as const, d.kind), table: oneOf(s.table, ['raven', 'audacity', 'csv'] as const, d.table),
        padS: within(s.padS, 0, 600, d.padS), splitS: split && Math.max(1, split),
        name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : d.name,
        format: oneOf(s.format, ['pcm16', 'pcm24', 'float32'] as const, d.format),
        sampleRate: Number(s.sampleRate) ? within(s.sampleRate, 4000, 768_000, 0) : 0, mono: !!s.mono,
        filter: oneOf(s.filter, ['off', 'band', 'call'] as const, d.filter), lowHz, highHz,
        normalize: !!s.normalize, peakDb: within(s.peakDb, -60, 0, d.peakDb), list: !!s.list,
    };
}

/** What the backend is asked for. */
export function whatOf(s: DeliverSettings, source: CallSource, classes: string[]): ExportWhat {
    if (s.kind === 'recordings') return { kind: 'recordings', splitS: s.splitS };
    if (s.kind === 'tables') return { kind: 'tables', source, classes, table: s.table };
    return { kind: 'clips', source, classes, padS: s.padS };
}

export function jobOf(s: DeliverSettings, source: CallSource, classes: string[], folder: string): ExportJob {
    // whole recordings have no call whose band could be taken
    const filter = s.filter === 'call' && s.kind !== 'clips' ? 'off' : s.filter;
    return {
        what: whatOf(s, source, classes), folder, name: s.name, format: s.format, sampleRate: s.sampleRate, mono: s.mono,
        lowHz: filter === 'band' ? s.lowHz : null, highHz: filter === 'band' ? s.highHz : null, bandOfCall: filter === 'call',
        peakDb: s.normalize ? s.peakDb : null, table: s.list && s.kind !== 'tables',
    };
}

/** Bytes the audio will take (tables: null). */
export function exportBytes(s: DeliverSettings, p: ExportPreview): number | null {
    if (s.kind === 'tables') return null;
    const samples = s.sampleRate ? (s.mono ? p.seconds : p.channelSeconds) * s.sampleRate : s.mono ? p.samplesMono : p.samples;
    return Math.round(samples * { pcm16: 2, pcm24: 3, float32: 4 }[s.format]);
}

export function sizeText(bytes: number): string {
    const units = ['B', 'kB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (bytes >= 999.5 && i < 4) { bytes /= 1000; i++; }
    return `${bytes >= 100 || i === 0 ? Math.round(bytes) : bytes.toFixed(1)} ${units[i]}`;
}

export function lengthText(s: number): string {
    if (s < 60) return `${s < 10 ? Math.round(s * 10) / 10 : Math.round(s)} s`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

export interface KeptDeliver { name: string; settings: DeliverSettings }
export function parseKept(v: unknown): KeptDeliver[] {
    return Array.isArray(v) ? v.filter((x) => x && typeof x.name === 'string' && x.name.trim()).map((x) => ({ name: x.name.trim(), settings: cleanDeliver(x.settings) })) : [];
}
/** Add or replace by name, in the order of names. */
export const putKept = (list: KeptDeliver[], k: KeptDeliver) => [...list.filter((x) => x.name !== k.name), k].sort((a, b) => a.name.localeCompare(b.name));
