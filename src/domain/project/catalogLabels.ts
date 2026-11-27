// ═══════════════════════════════════════════════════════════════════════
// domain/project/catalogLabels.ts — own labels between project file and catalog
//
// In a project with a catalog the own labels live in the catalog (`label`), the project
// file keeps everything else (recordings, imported sets, settings). Saving splits a project,
// loading merges the catalog's labels back into `recordings[].annotations`, so the rest of
// the app keeps reading entry.annotations as before.
//
// The label object travels unchanged in `extraJson`; the columns repeat what filters need.
// Pure functions only. See tests/catalog-labels.test.mjs, Rust side aw_catalog::labels.
// ═══════════════════════════════════════════════════════════════════════

import type { ProjectRecording, WorkspaceProject } from './workspaceProject.ts';

export const CATALOG_LABEL_SET = 'own';
export const CATALOG_LABEL_SET_NAME = 'Mine';

export interface RecRef { source: string; absPath: string | null; xcId: string | null; url: string | null }

export interface LabelRow {
    uid: string; t0: number; t1: number; f0: number | null; f1: number | null;
    class: string; polarity: string; source: string; layer: string | null; annotator: string | null;
    runId: number | null; detectionId: number | null; extraJson: string;
}

/** Same rule as label-sources.ts isOwnLabel (kept here so the domain layer has no app import). */
export function isOwnLabel(l: any) {
    if (!l) return false;
    if (l.setId) return l.setId === 'own';
    return !l.readonly && (!l.origin || l.origin === 'manual');
}

const joinPath = (root: string, rel: string) => {
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    return `${root.replace(/[\\/]+$/, '')}${sep}${rel.split('/').join(sep)}`;
};

/** How the catalog finds a project recording: file on disk, else XC number, else URL. */
export function recRef(rec: ProjectRecording, root: string): RecRef {
    const absPath = rec.filePath || (rec.path ? joinPath(root, rec.path) : null);
    return { source: rec.source, absPath, xcId: rec.xcId || null, url: rec.url || null };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function toRow(l: any): LabelRow {
    const full = !!l.fullBand;
    const origin = l.adoptedFrom?.origin;
    const source = l.adoptedFrom?.id ? 'accepted' : origin === 'Similar' ? 'agile' : 'manual';
    return {
        uid: String(l.id),
        t0: num(l.start) ?? 0,
        t1: num(l.end) ?? num(l.start) ?? 0,
        f0: full ? null : num(l.freqMin),
        f1: full ? null : num(l.freqMax),
        class: String(l.scientificName || l.label || ''),
        polarity: l.polarity === 'absent' ? 'absent' : 'present',
        source,
        layer: typeof l.layer === 'string' ? l.layer : null,
        annotator: typeof l.author === 'string' && l.author ? l.author : null,
        runId: num(l.adoptedFrom?.runId),
        detectionId: num(l.adoptedFrom?.detectionId),
        extraJson: JSON.stringify(l),
    };
}

export function fromRow(r: LabelRow): any {
    try {
        const l = JSON.parse(r.extraJson);
        if (l && typeof l === 'object') return { ...l, id: r.uid };
    } catch { /* fall through */ }
    return { id: r.uid, start: r.t0, end: r.t1, freqMin: r.f0 ?? undefined, freqMax: r.f1 ?? undefined,
        fullBand: r.f0 == null && r.f1 == null, label: r.class, origin: 'manual', setId: 'own', layer: r.layer ?? 'default',
        ...(r.polarity === 'absent' ? { polarity: 'absent' } : {}) };
}

/** Fingerprint of a recording's own labels (to send only what changed). */
export const ownKey = (labels: any[]) => JSON.stringify(labels);

export interface SplitItem { recordingId: string; rec: RecRef; labels: LabelRow[]; own: any[] }

/**
 * Own labels per recording that differ from `known` (recording id → fingerprint of what the
 * catalog holds). A recording whose own labels all went away is sent with an empty list.
 */
export function changedItems(project: WorkspaceProject, root: string, known: Map<string, string>): SplitItem[] {
    const out: SplitItem[] = [];
    for (const rec of project.recordings) {
        const own = (rec.annotations || []).filter(isOwnLabel);
        const key = ownKey(own);
        const before = known.get(rec.id) ?? ownKey([]);
        if (key === before) continue;
        out.push({ recordingId: rec.id, rec: recRef(rec, root), labels: own.map(toRow), own });
    }
    return out;
}

/** The project as written to the file: own labels left out where the catalog holds them. */
export function stripOwn(project: WorkspaceProject, inCatalog: (recordingId: string) => boolean): WorkspaceProject {
    return {
        ...project,
        recordings: project.recordings.map((r) => (inCatalog(r.id)
            ? { ...r, annotations: (r.annotations || []).filter((a: any) => !isOwnLabel(a)) }
            : r)),
    };
}

/**
 * Merge catalog labels into the loaded project. Own labels still in the file (older app
 * version, catalog not reachable when saving) win for their recording: they are newer.
 * Returns the merged project and which recordings' labels came from the file.
 */
export function mergeOwn(project: WorkspaceProject, rows: LabelRow[][]): { project: WorkspaceProject; fromFile: string[] } {
    const fromFile: string[] = [];
    const recordings = project.recordings.map((r, i) => {
        const fileOwn = (r.annotations || []).filter(isOwnLabel);
        if (fileOwn.length) { fromFile.push(r.id); return r; }
        const cat = (rows[i] || []).map(fromRow);
        return cat.length ? { ...r, annotations: [...(r.annotations || []), ...cat] } : r;
    });
    return { project: { ...project, recordings }, fromFile };
}
