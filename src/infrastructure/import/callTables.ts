// ═══════════════════════════════════════════════════════════════════════
// infrastructure/import/callTables.ts — tables of calls from other programs
//
//   Raven          selection tables (also of several files: Begin Path / File Offset)
//   Kaleidoscope   id.csv, meta.csv, cluster.csv (IN FILE, OFFSET, DURATION, MANUAL ID …)
//   Audacity       label tracks with frequency ranges
//   BirdNET        result CSV and Raven tables; Lite's own CSV; most other CSVs with
//                  a header that names begin, end (or duration) and species
//
// Pure: text → rows with times inside the audio file, and the file they are
// from as far as the table says so (else the table's own name tells it).
// ═══════════════════════════════════════════════════════════════════════

export type TableFormat = 'raven' | 'kaleidoscope' | 'audacity' | 'csv';
export const FORMAT_NAMES: Record<TableFormat, string> = { raven: 'Raven', kaleidoscope: 'Kaleidoscope', audacity: 'Audacity', csv: 'CSV' };

export interface TableRow {
    /** Path or name of the audio file ("" = the table does not say). */
    file: string;
    t0: number; t1: number; f0: number | null; f1: number | null;
    score: number | null; channel: number | null; absent: boolean;
    author: string; remarks: string;
    /** Every text of the row by column title. */
    cells: Record<string, string>;
}

export interface CallTable {
    format: TableFormat;
    rows: TableRow[];
    /** Lines without a usable time. */
    skipped: number;
    /** Columns that can name the call, best first. */
    nameColumns: string[];
    /** Columns of no known meaning: kept as fields of the label. */
    extraColumns: string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[\s_.\-*]+/g, ' ').replace(/\s*[[(].*?[\])]\s*/g, ' ').trim();

/** Known titles (normalized: lower case, no units in brackets). */
const TITLES: Record<string, string[]> = {
    t0: ['begin time', 'start time', 'start s', 'start', 'begin', 'onset', 'offset', 'time start', 'start sec', 'tmin', 'time begin'],
    t1: ['end time', 'end s', 'end', 'time end', 'stop', 'stop time', 'end sec', 'tmax'],
    duration: ['duration', 'length', 'delta time', 'duration s', 'dur s'],
    f0: ['low freq', 'low hz', 'low frequency', 'freq low', 'min freq', 'freq min', 'fmin', 'low f', 'low', 'frequency low', 'min frequency'],
    f1: ['high freq', 'high hz', 'high frequency', 'freq high', 'max freq', 'freq max', 'fmax', 'high f', 'high', 'frequency high', 'max frequency'],
    score: ['confidence', 'score', 'match ratio', 'probability'],
    distance: ['top1dist'],
    path: ['begin path', 'path', 'filepath', 'file path', 'full path'],
    file: ['begin file', 'in file', 'file', 'filename', 'file name', 'recording', 'source file', 'audio file', 'wav', 'soundfile', 'sound files'],
    folder: ['folder'], indir: ['indir'],
    fileOffset: ['file offset'],
    author: ['annotator', 'author', 'observer', 'analyst', 'user'],
    remarks: ['remarks', 'notes', 'comments', 'comment', 'note'],
    channel: ['channel'],
    presence: ['presence', 'polarity'],
    view: ['view'], selection: ['selection'],
};
/** Titles that can name a call, best first; anything else textual comes after them. */
const NAMES = ['manual id', 'species', 'scientific name', 'scientificname', 'latin name', 'common name', 'commonname', 'label', 'annotation', 'class', 'name', 'top1match', 'auto id', 'species code', 'call type', 'type', 'tags', 'event'];
/** Known columns that mean nothing for a label (measurements are taken again from the audio). */
const IGNORED = ['begin date', 'begin clock time', 'end clock time', 'end date', 'date', 'time', 'date 12', 'time 12', 'hour', 'hour 12', 'outdir', 'out file', 'out file fs', 'out file zc', 'label id', 'set', 'site', 'week', 'lat', 'lon', 'latitude', 'longitude', 'sensitivity', 'min conf', 'overlap', 'species list', 'model', 'device', 'files', 'organid', 'userid', 'orgid', 'nvid', 'review orgid', 'review userid'];

/** Columns of numbers that were measured (most name their unit) or only number the rows. */
const isMeasured = (title: string, key: string) => /[[(].*[\])]/.test(title)
    || /\b(freq|frequency|time|power|energy|entropy|amp|amplitude|samples?|delta|bandwidth|bw|dur|duration|length|start|end|snr|rms|q[13]|peak|pfc|slope|hz|khz|db)\b/.test(key)
    || /^(#|nr|no|n|number|index|id|row|selec)?$/.test(key);

/** Split a line of delimited text; quotes as in CSV. */
export const splitLine = (line: string, sep: string): string[] => split(line, sep).cells;

/** `open`: the last cell has a quote that does not end in this line; `odd`: text goes on behind a closing quote. */
function split(line: string, sep: string): { cells: string[]; open: boolean; odd: boolean } {
    if (!line.includes('"')) return { cells: line.split(sep).map((x) => x.trim()), open: false, odd: false };
    const out: string[] = [];
    let cur = '', quoted = false, closed = false, odd = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quoted) { if (c !== '"') cur += c; else if (line[i + 1] === '"') { cur += '"'; i++; } else { quoted = false; closed = true; } }
        else if (c === '"' && !cur.trim() && !closed) { quoted = true; cur = ''; }
        else if (c === sep) { out.push(cur.trim()); cur = ''; closed = false; }
        else { cur += c; if (closed && c.trim()) odd = true; }
    }
    out.push(cur.trim());
    return { cells: out, open: quoted, odd };
}

const sepOf = (head: string) => (head.includes('\t') ? '\t' : head.split(';').length > head.split(',').length ? ';' : ',');

/** Most lines of one quoted cell. */
const MOST = 200;
/** Lines under the head, in cells; a quoted cell may go over several lines. */
function records(lines: string[], sep: string, width: number): string[][] {
    const out: string[][] = [];
    for (let i = 0; i < lines.length; i++) {
        let r = split(lines[i], sep);
        // a single quote mark in a remark is no open cell: then the line stays as it is
        for (let k = i + 1, text = lines[i]; r.open && k < lines.length && k <= i + MOST; k++) {
            const more = split(text += `\n${lines[k]}`, sep);
            if (more.cells.length > width) break;
            if (more.odd) break;
            if (!more.open) { r = more; i = k; }
        }
        if (r.cells.some(Boolean)) out.push(r.cells);
    }
    return out;
}

/** Name of the audio file a table belongs to, by its own name ("x.Table.1.selections.txt" → "x"). */
export function audioNameOf(tableName: string): string {
    return (tableName.split(/[\\/]/).pop() || '')
        .replace(/\.(txt|csv|tsv)$/i, '').replace(/\.selections?$/i, '').replace(/\.Table\.\d+$/i, '')
        .replace(/\.BirdNET\.(selection\.table|results?)$/i, '').replace(/[ _.]labels?$/i, '');
}

function audacity(lines: string[]): CallTable | null {
    const rows: TableRow[] = [];
    let skipped = 0;
    for (const l of lines) {
        const c = l.split('\t');
        if (c[0] === '\\') {
            const last = rows[rows.length - 1], lo = Number(c[1]), hi = Number(c[2]);
            if (last && Number.isFinite(lo) && hi > 0) { last.f0 = Math.max(0, lo); last.f1 = hi; }
            continue;
        }
        const t0 = Number(c[0]), t1 = Number(c[1]);
        if (c.length < 2 || c[0].trim() === '' || !Number.isFinite(t0) || !Number.isFinite(t1)) { if (!rows.length) return null; skipped++; continue; }
        rows.push({ file: '', t0, t1, f0: null, f1: null, score: null, channel: null, absent: false, author: '', remarks: '', cells: { Label: (c[2] || '').trim() } });
    }
    return rows.length ? { format: 'audacity', rows, skipped, nameColumns: ['Label'], extraColumns: [] } : null;
}

/** Read a table; null when it is none of these. */
export function readCallTable(text: string): CallTable | null {
    const lines = text.replace(/^﻿/, '').split(/\r\n|\n|\r/), at0 = lines.findIndex((l) => l.trim());
    if (at0 < 0) return null;
    const first = lines[at0];
    if (/^\s*-?[\d.]+\t-?[\d.]+/.test(first)) return audacity(lines.filter((l) => l.trim()));
    const sep = sepOf(first);
    const head = splitLine(first, sep), keys = head.map(norm);
    const col: Record<string, number> = {};
    for (const [k, titles] of Object.entries(TITLES)) {
        const i = titles.map((t) => keys.indexOf(t)).find((x) => x >= 0);
        if (i !== undefined) col[k] = i;
    }
    const kaleidoscope = keys.includes('in file') && (keys.includes('indir') || keys.includes('folder') || keys.includes('offset') || keys.includes('duration'));
    // "offset" is Kaleidoscope's begin; Raven's begins are named
    const raven = 'selection' in col && keys.includes('begin time');
    const format: TableFormat = kaleidoscope ? 'kaleidoscope' : raven ? 'raven' : 'csv';
    if (!('t0' in col) && !kaleidoscope) return null;
    if (!('t1' in col) && !('duration' in col)) return null;

    const comma = sep === ';';
    const num = (v: string | undefined) => { const s = (v ?? '').trim(); const x = Number(comma ? s.replace(',', '.') : s); return s && Number.isFinite(x) ? x : null; };
    const body = records(lines.slice(at0 + 1), sep, head.length);
    const at = (c: string[], k: string) => (k in col ? c[col[k]] ?? '' : '');

    // Raven writes a line per view: one of them is enough
    const seen = new Map<string, string>();
    const views = raven && 'view' in col;
    if (views) for (const c of body) { const id = at(c, 'selection'), v = at(c, 'view'); if (!seen.has(id) || (/spectrogram/i.test(v) && !/spectrogram/i.test(seen.get(id)!))) seen.set(id, v); }

    // Kaleidoscope gives bat frequencies in kHz
    const highest = 'f1' in col ? body.reduce((m, c) => Math.max(m, num(at(c, 'f1')) ?? 0), 0) : 0;
    const khz = highest > 0 && (kaleidoscope && highest < 500 || /khz/i.test(head[col.f1] ?? '')) ? 1000 : 1;

    // a table that names only the first channel says nothing (programs write it for mono too)
    const channels = 'channel' in col && body.some((c) => (num(at(c, 'channel')) ?? 0) > (kaleidoscope ? 0 : 1));
    const rows: TableRow[] = [];
    let skipped = 0;
    for (const c of body) {
        if (views && seen.get(at(c, 'selection')) !== at(c, 'view')) continue;
        let t0 = num(at(c, 't0')) ?? (kaleidoscope ? 0 : null);
        const dur = num(at(c, 'duration'));
        let t1 = num(at(c, 't1')) ?? (t0 != null && dur != null ? t0 + dur : null);
        if (t0 == null || t1 == null || t1 < t0) { skipped++; continue; }
        // times over several files count from the first one; the offset is the time in this file
        const off = raven ? num(at(c, 'fileOffset')) : null;
        if (off != null) { t1 = off + (t1 - t0); t0 = off; }
        const f0 = num(at(c, 'f0')), f1 = num(at(c, 'f1'));
        const inFile = at(c, 'file'), dir = [at(c, 'indir'), at(c, 'folder')].filter(Boolean).join('/');
        const ch = num(at(c, 'channel'));
        rows.push({
            file: at(c, 'path') || (inFile && dir ? `${dir}/${inFile}` : inFile),
            t0, t1, f0: f1 && f0 != null ? f0 * khz : null, f1: f1 ? f1 * khz : null,
            // Kaleidoscope's distance to the cluster goes from 0 (the same) to 2
            score: num(at(c, 'score')) ?? (at(c, 'distance') ? Math.max(0, 1 - (num(at(c, 'distance')) ?? 2) / 2) : null), channel: channels && ch != null && ch >= 0 ? Math.max(0, Math.round(ch) - (kaleidoscope ? 0 : 1)) : null,
            absent: /^absent$/i.test(at(c, 'presence')), author: at(c, 'author'), remarks: at(c, 'remarks'),
            cells: Object.fromEntries(head.map((t, i) => [t, c[i] ?? ''] as const).filter(([, v]) => v !== '')),
        });
    }
    if (!rows.length && !skipped) return { format, rows, skipped, nameColumns: [], extraColumns: [] };

    // columns with text in them
    const used = new Set(Object.values(col)), textual = (t: string) => rows.some((r) => { const v = r.cells[t]; return v && Number.isNaN(Number(v)); });
    const known = head.filter((_, i) => NAMES.includes(keys[i])).sort((a, b) => NAMES.indexOf(norm(a)) - NAMES.indexOf(norm(b))).filter((t) => rows.some((r) => r.cells[t]));
    // a second column for the file says nothing new
    const own = head.filter((t, i) => t && !used.has(i) && !NAMES.includes(keys[i]) && !IGNORED.includes(keys[i]) && !TITLES.file.includes(keys[i]) && !TITLES.path.includes(keys[i]));
    const other = own.filter(textual);
    // ratings and counts are fields too, measurements are not
    const numbers = kaleidoscope ? [] : own.filter((t) => !isMeasured(t, norm(t)) && !textual(t) && rows.some((r) => r.cells[t]));
    return { format, rows, skipped, nameColumns: [...known, ...other], extraColumns: head.filter((t) => other.includes(t) || numbers.includes(t)) };
}

/** Name of a row: the chosen column, else the next one that has something. */
export function rowName(r: TableRow, t: Pick<CallTable, 'nameColumns'>, column: string): string {
    const order = [column, ...t.nameColumns.filter((c) => c !== column)];
    for (const c of order) {
        const v = r.cells[c]?.trim();
        if (v && !/^(noid|no id|\?)$/i.test(v)) return v;
    }
    return '';
}
