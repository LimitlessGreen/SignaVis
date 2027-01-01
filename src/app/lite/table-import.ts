// ═══════════════════════════════════════════════════════════════════════
// app/lite/table-import.ts — tables of other programs into the project
//
// Files are read (callTables.ts), their rows sorted to recordings, and become
// own labels or a run whose suggestions are decided on in Review. Pure apart
// from ids and the time; the dialog is ui/panels/import-tables-dialog.ts.
// ═══════════════════════════════════════════════════════════════════════

import { newLabelId } from '../annotation-sets.ts';
import { toRow, type LabelRow } from '../../domain/project/catalogLabels.ts';
import { FORMAT_NAMES, audioNameOf, readCallTable, rowName, type CallTable, type TableRow } from '../../infrastructure/import/callTables.ts';

export interface ReadFile { name: string; table: CallTable }
export interface ReadResult { files: ReadFile[]; failed: string[] }

/** Text of a file as other programs write it: UTF-8, UTF-16 with a mark, else Windows. */
export function decodeText(bytes: ArrayBuffer): string {
    const b = new Uint8Array(bytes);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

export function readTables(files: { name: string; bytes: ArrayBuffer }[]): ReadResult {
    const out: ReadResult = { files: [], failed: [] };
    for (const f of files) {
        const table = readCallTable(decodeText(f.bytes));
        if (table && (table.rows.length || table.skipped)) out.files.push({ name: f.name, table }); else out.failed.push(f.name);
    }
    return out;
}

/** The audio file a row is from, as its table says or by the table's name. */
export const fileOf = (f: ReadFile, r: TableRow) => r.file || audioNameOf(f.name);
export const audioFiles = (r: ReadResult) => [...new Set(r.files.flatMap((f) => f.table.rows.map((x) => fileOf(f, x))))];

/** Columns the name can be taken from, over all files, best first. */
export function nameColumns(r: ReadResult): string[] {
    const rank = new Map<string, number>();
    for (const f of r.files) f.table.nameColumns.forEach((c, i) => rank.set(c, Math.min(rank.get(c) ?? 99, i)));
    return [...rank].sort((a, b) => a[1] - b[1]).map(([c]) => c);
}

export const hasScores = (r: ReadResult) => r.files.some((f) => f.table.rows.some((x) => x.score != null && x.score >= 0 && x.score <= 1));

export interface ImportOptions {
    /** Column that names the call. */
    column: string;
    /** Name in a table → species (null: keep the text). */
    resolve(name: string): { scientific: string; label: string } | null;
    layer?: string;
    now?: Date;
}
export interface Placed<T> { items: Map<number, T[]>; count: number; unknown: number; unnamed: number; /** Rows that say a species is not there: no suggestion. */ absent: number; unknownFiles: string[] }

/** Rows by recording. `at`: catalog id per audio file. */
function place<T>(r: ReadResult, at: Map<string, number | null>, column: string, make: (row: TableRow, name: string, f: ReadFile) => T | null): Placed<T> {
    const out: Placed<T> = { items: new Map(), count: 0, unknown: 0, unnamed: 0, absent: 0, unknownFiles: [] };
    const lost = new Set<string>();
    for (const f of r.files) for (const row of f.table.rows) {
        const file = fileOf(f, row), id = at.get(file);
        if (id == null) { out.unknown++; lost.add(file); continue; }
        const name = rowName(row, f.table, column);
        if (!name) { out.unnamed++; continue; }
        const list = out.items.get(id) ?? [];
        const item = make(row, name, f);
        if (item == null) { out.absent++; continue; }
        list.push(item);
        out.items.set(id, list);
        out.count++;
    }
    out.unknownFiles = [...lost];
    return out;
}

/** Own label of a row; columns the app has no field for stay as fields of the label. */
export function labelOf(row: TableRow, name: string, f: ReadFile, o: ImportOptions): any {
    const sp = o.resolve(name);
    const tags: Record<string, string> = {};
    if (row.remarks) tags.remarks = row.remarks;
    for (const c of f.table.extraColumns) if (c !== o.column && row.cells[c]) tags[c] = row.cells[c];
    return {
        id: newLabelId(), start: row.t0, end: row.t1,
        ...(row.f1 == null ? { fullBand: true } : { fullBand: false, freqMin: row.f0 ?? 0, freqMax: row.f1 }),
        label: sp?.label ?? name, ...(sp ? { scientificName: sp.scientific } : {}),
        ...(row.score != null ? { confidence: row.score } : {}), ...(row.channel != null ? { channel: row.channel } : {}),
        ...(row.absent ? { polarity: 'absent' } : {}), ...(Object.keys(tags).length ? { tags } : {}),
        origin: 'manual', setId: 'own', readonly: false, layer: o.layer || 'default', author: row.author, createdAt: (o.now ?? new Date()).toISOString(),
        adoptedFrom: { id: null, setId: null, origin: `${FORMAT_NAMES[f.table.format]} table` },
    };
}

export const placeLabels = (r: ReadResult, at: Map<string, number | null>, o: ImportOptions) => place(r, at, o.column, (row, name, f) => labelOf(row, name, f, o));
export const labelRows = (p: Placed<any>): [number, LabelRow][] => [...p.items].flatMap(([id, l]) => l.map((x): [number, LabelRow] => [id, toRow(x)]));

export interface ImportedDet { t0: number; t1: number; f0: number | null; f1: number | null; class: string; score: number }
/** Rows as detections; without a score they count as sure. */
export const placeDetections = (r: ReadResult, at: Map<string, number | null>, o: ImportOptions): Placed<ImportedDet> =>
    place(r, at, o.column, (row, name) => (row.absent ? null
        : { t0: row.t0, t1: row.t1, f0: row.f0, f1: row.f1, class: o.resolve(name)?.scientific ?? name, score: Math.min(1, Math.max(0, row.score ?? 1)) }));

/** Is a label already there? Same time (to 10 ms), frequency range (to 1 Hz), name and polarity: importing a table twice adds nothing. */
export const sameKey = (l: { t0?: number; t1?: number; f0?: number | null; f1?: number | null; class?: string; polarity?: string }) =>
    `${[(l.t0 ?? 0) * 100, (l.t1 ?? 0) * 100, l.f0, l.f1].map((v) => (v == null ? '' : Math.round(v))).join('|')}|${l.class ?? ''}${l.polarity === 'absent' ? '|absent' : ''}`;

/** Rows that are no label yet (`own`: what the recordings have); a call that two of the tables hold comes once. */
export function freshRows(rows: [number, LabelRow][], own: ({ recordingId: number } & Parameters<typeof sameKey>[0])[]): [number, LabelRow][] {
    const have = new Set(own.map((l) => `${l.recordingId}|${sameKey(l)}`));
    return rows.filter(([id, r]) => { const k = `${id}|${sameKey(r)}`; return !have.has(k) && have.add(k); });
}

/** "Raven 3 tables", "Kaleidoscope" … for the head of the dialog and the name of a run. */
export function sourceText(r: ReadResult): string {
    const n = new Map<string, number>();
    for (const f of r.files) { const k = FORMAT_NAMES[f.table.format]; n.set(k, (n.get(k) ?? 0) + 1); }
    return [...n].map(([k, c]) => `${k}${c > 1 ? ` (${c} files)` : ''}`).join(', ');
}

// ── The whole way: choose files, ask, write ───────────────────────────

export interface ImportHost {
    /** Project with a catalog, null for single recordings. */
    root: string | null;
    /** Without a catalog everything goes to the open recording (null: none). */
    openName: string | null;
    match(files: string[]): Promise<(number | null)[]>;
    /** Labels these recordings have, points in time and "not here" included. */
    own(ids: number[]): Promise<{ recordingId: number; t0: number; t1: number; f0: number | null; f1: number | null; class: string; polarity: string }[]>;
    resolve: ImportOptions['resolve'];
    layer(): string;
    addLabels(rows: [number, LabelRow][], what: string): Promise<void>;
    addToOpen(labels: any[], what: string): void;
    addRun(name: string, items: [number, ImportedDet[]][]): Promise<void>;
    say(text: string): void;
    alert(text: string): Promise<unknown>;
}

const some = (n: number, one: string) => `${n.toLocaleString('en-US').replace(/,/g, ' ')} ${one}${n === 1 ? '' : 's'}`;

export async function importTables(files: File[], h: ImportHost): Promise<void> {
    if (!files.length) return;
    const read = readTables(await Promise.all(files.map(async (f) => ({ name: f.name, bytes: await f.arrayBuffer() }))));
    if (!read.files.length) { await h.alert(`${files.length === 1 ? files[0].name : 'These files'}: no table of calls. Raven selection tables, Audacity label tracks, Kaleidoscope and BirdNET results and other CSV tables with begin, end and species can be read.`); return; }
    if (!h.root && !h.openName) { await h.alert('Open the recording these calls belong to first, or a folder with the recordings.'); return; }
    const names = audioFiles(read);
    const ids = h.root ? await h.match(names) : names.map(() => 0);
    const at = new Map(names.map((n, i) => [n, ids[i]]));
    const { openImportTables } = await import('../../ui/panels/import-tables-dialog.ts');
    const species = (n: string) => { const s = h.resolve(n); return s ? (s.label === s.scientific ? s.label : `${s.label} (${s.scientific})`) : ''; };
    const c = await openImportTables({ read, at, species, runs: !!h.root });
    if (!c) return;
    const o: ImportOptions = { column: c.column, resolve: h.resolve, layer: h.layer() };
    const what = sourceText(read).replace(/ \(.*?\)/g, '');
    if (c.as === 'run') {
        const p = placeDetections(read, at, o);
        await h.addRun(c.run, [...p.items]);
        h.say(`${some(p.count, 'suggestion')} imported as “${c.run}”${p.absent ? `, ${p.absent} marked as absent left out` : ''}`);
        return;
    }
    const p = placeLabels(read, at, o);
    if (!h.root) { h.addToOpen([...p.items.values()].flat(), what); return; }
    const rows = labelRows(p), fresh = freshRows(rows, await h.own([...p.items.keys()]));
    const twice = rows.length - fresh.length;
    if (!fresh.length) { h.say(`All ${some(twice, 'label')} are there already`); return; }
    await h.addLabels(fresh, `${some(fresh.length, 'label')} imported from ${what}${twice ? `, ${twice} were there already` : ''}`);
}
