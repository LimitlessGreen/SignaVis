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

/** Scientific name for a label that only has a display name (set by the app once the taxonomy is loaded). */
export type ClassResolver = (name: string) => string | null;

export function toRow(l: any, resolveClass?: ClassResolver | null): LabelRow {
    // adopted BirdNET windows saved before 'fullBand' existed have no flag (main.js isFullBandOwn)
    const full = l.fullBand ?? (l.adoptedFrom?.origin === 'BirdNET' && !l.adoptedFrom.box);
    const origin = l.adoptedFrom?.origin;
    // without an id: its run was deleted
    const source = l.adoptedFrom?.id || String(l.adoptedFrom?.setId || '').startsWith('run:') ? 'accepted' : origin === 'Similar' ? 'agile' : 'manual';
    return {
        uid: String(l.id),
        t0: num(l.start) ?? 0,
        t1: num(l.end) ?? num(l.start) ?? 0,
        f0: full ? null : num(l.freqMin),
        f1: full ? null : num(l.freqMax),
        class: String(l.scientificName || (l.label && resolveClass?.(String(l.label))) || l.label || ''),
        polarity: l.polarity === 'absent' ? 'absent' : 'present',
        source,
        layer: typeof l.layer === 'string' ? l.layer : null,
        annotator: typeof l.author === 'string' && l.author ? l.author : null,
        runId: null,
        detectionId: detIdOf(l.adoptedFrom?.id),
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

/** Fingerprint of own labels (to send only what changed). */
export const ownKey = (labels: any) => JSON.stringify(labels);

/** `labels`: new and changed ones, `remove`: ids of those that went away, `own`: all as they are now. */
export interface SplitItem { recordingId: string; rec: RecRef; labels: LabelRow[]; remove: string[]; own: any[] }

/**
 * What changed about the own labels per recording since `known` (recording id → fingerprint of what the
 * editor knows to be in the catalog). Only that is sent: the catalog can hold labels the editor has
 * not seen yet, from Review or from others on a server, and saving must not touch them.
 * `resend`: recordings whose labels are all sent again.
 */
export function changedItems(project: WorkspaceProject, root: string, known: Map<string, string>,
    resolveClass?: ClassResolver | null, resend?: Set<string>): SplitItem[] {
    const out: SplitItem[] = [];
    for (const rec of project.recordings) {
        const own = (rec.annotations || []).filter(isOwnLabel);
        const key = ownKey(own);
        const before = known.get(rec.id) ?? ownKey([]);
        const all = !!resend?.has(rec.id);
        if (key === before && !(all && own.length)) continue;
        const was = new Map<string, string>((JSON.parse(before) as any[]).map((l) => [String(l.id), ownKey(l)]));
        const ids = new Set(own.map((l: any) => String(l.id)));
        out.push({ recordingId: rec.id, rec: recRef(rec, root), own,
            labels: own.filter((l: any) => all || was.get(String(l.id)) !== ownKey(l)).map((l) => toRow(l, resolveClass)),
            remove: [...was.keys()].filter((id) => !ids.has(id)) });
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
 * version, recording not in the catalog when saving) are newer than the catalog's of the same id.
 * Returns the merged project and which recordings' labels came from the file.
 */
export function mergeOwn(project: WorkspaceProject, rows: LabelRow[][]): { project: WorkspaceProject; fromFile: string[] } {
    const fromFile: string[] = [];
    const recordings = project.recordings.map((r, i) => {
        const fileOwn = (r.annotations || []).filter(isOwnLabel);
        if (fileOwn.length) fromFile.push(r.id);
        const inFile = new Set(fileOwn.map((l: any) => String(l.id)));
        const cat = (rows[i] || []).map(fromRow).filter((l) => !inFile.has(String(l.id)));
        return cat.length ? { ...r, annotations: [...(r.annotations || []), ...cat] } : r;
    });
    return { project: { ...project, recordings }, fromFile };
}

// ── Runs: detections of the newest run per recording as a locked BirdNET set ──────────

export const RUN_SET_PREFIX = 'run:';
export const isRunLabel = (l: any) => typeof l?.setId === 'string' && l.setId.startsWith(RUN_SET_PREFIX);
const DETECTION_COLOR = '#f59e0b';

export interface DetOut { id: number; t0: number; t1: number; f0: number | null; f1: number | null; class: string; score: number; review: string | null }
export interface RecRun { runUid: string; kind: string; model: string; paramsJson: string | null; createdAt: number; dets: DetOut[] }
export interface DetIn { t0: number; t1: number; f0: number | null; f1: number | null; class: string; score: number; review?: string | null }

/** Short readable name of a run: model and the parameters that matter. */
export function runName(run: Pick<RecRun, 'model' | 'paramsJson'>) {
    let p: any = {};
    try { p = JSON.parse(run.paramsJson || '{}') || {}; } catch { /* keep {} */ }
    const bits = [run.model];
    if (typeof p.minConfidence === 'number') bits.push(`≥ ${p.minConfidence}`);
    if (p.speciesList) bits.push(String(p.speciesList));
    if (p.set) bits.push('from project');
    return bits.join(' · ');
}

export function runSet(run: RecRun) {
    return { id: RUN_SET_PREFIX + run.runUid, name: runName(run), origin: 'BirdNET', locked: true, status: 'draft',
        run: { uid: run.runUid, kind: run.kind, model: run.model, params: run.paramsJson } };
}

export const detLabelId = (id: number) => `det:${id}`;
export const detIdOf = (labelId: unknown) => {
    const m = /^det:(\d+)$/.exec(String(labelId ?? ''));
    return m ? Number(m[1]) : null;
};

export function detLabel(d: DetOut, run: RecRun, recordingId: string | null = null) {
    const full = d.f0 == null && d.f1 == null;
    return {
        id: detLabelId(d.id), start: d.t0, end: d.t1,
        ...(full ? { fullBand: true } : { fullBand: false, freqMin: d.f0 ?? 0, freqMax: d.f1 ?? undefined }),
        label: d.class, scientificName: d.class, color: DETECTION_COLOR, confidence: d.score,
        origin: 'BirdNET', readonly: true, author: '',
        aiSuggested: { model: run.model, confidence: d.score },
        // same handling as BirdNET suggestions, but shown under its own name
        ...(run.kind !== 'inference' ? { sourceName: run.model } : {}),
        setId: RUN_SET_PREFIX + run.runUid, recordingId,
        ...(d.review === 'rejected' || d.review === 'unsure' ? { review: d.review } : {}),
    };
}

/** A BirdNET label of the app as a detection to store. */
export function toDet(l: any): DetIn {
    const full = l.fullBand !== false;
    return {
        t0: num(l.start) ?? 0, t1: num(l.end) ?? num(l.start) ?? 0,
        f0: full ? null : num(l.freqMin), f1: full ? null : num(l.freqMax),
        class: String(l.scientificName || l.label || ''), score: num(l.confidence) ?? num(l.aiSuggested?.confidence) ?? 0,
        review: l.review === 'rejected' || l.review === 'unsure' ? l.review : null,
    };
}

/** Merge each recording's newest run into the project (labels + one set per run). */
export function mergeRuns(project: WorkspaceProject, runs: (RecRun | null)[]): WorkspaceProject {
    const sets = new Map<string, any>();
    const recordings = project.recordings.map((r, i) => {
        const run = runs[i];
        if (!run) return r;
        const set = runSet(run);
        sets.set(set.id, set);
        return { ...r, annotations: [...(r.annotations || []).filter((a: any) => !isRunLabel(a)), ...run.dets.map((d) => detLabel(d, run, r.id))] };
    });
    return { ...project, recordings, sets: [...project.sets.filter((s: any) => !String(s?.id).startsWith(RUN_SET_PREFIX)), ...sets.values()] };
}

/** Review state per detection id of the run labels in a project. */
export function runReviews(project: WorkspaceProject): Map<number, string | null> {
    const out = new Map<number, string | null>();
    for (const r of project.recordings) for (const a of r.annotations || []) {
        if (!isRunLabel(a)) continue;
        const id = detIdOf((a as any).id);
        if (id != null) out.set(id, (a as any).review === 'rejected' || (a as any).review === 'unsure' ? (a as any).review : null);
    }
    return out;
}

/** Changed review states, as [detection id, state|null]. */
export function reviewChanges(now: Map<number, string | null>, known: Map<number, string | null>): [number, string | null][] {
    const out: [number, string | null][] = [];
    for (const [id, r] of now) if ((known.get(id) ?? null) !== r) out.push([id, r]);
    return out;
}

/** Run labels and run sets never go into the project file. */
export function stripRuns(project: WorkspaceProject): WorkspaceProject {
    return {
        ...project,
        recordings: project.recordings.map((r) => ((r.annotations || []).some(isRunLabel)
            ? { ...r, annotations: r.annotations.filter((a: any) => !isRunLabel(a)) } : r)),
        sets: project.sets.filter((s: any) => !String(s?.id).startsWith(RUN_SET_PREFIX)),
    };
}

// ── Migration of BirdNET sets kept in the project file (on request) ───────────────────

/** BirdNET sets still in the project file, with their label count. */
export function legacyBirdnetSets(project: WorkspaceProject) {
    const counts = new Map<string, number>();
    for (const r of project.recordings) for (const a of r.annotations || []) {
        const sid = (a as any)?.setId;
        if (sid && !isRunLabel(a) && (a as any).origin === 'BirdNET') counts.set(sid, (counts.get(sid) || 0) + 1);
    }
    return project.sets.filter((s: any) => s?.origin === 'BirdNET' && !String(s.id).startsWith(RUN_SET_PREFIX))
        .map((s: any) => ({ id: s.id as string, name: String(s.name || 'BirdNET'), labels: counts.get(s.id) || 0 }));
}

/** Run spec under which a project set is kept: one run per set, model from its labels. */
export function legacyRunSpec(set: { id: string; name: string }, labels: any[]) {
    const v = labels.find((l) => l?.aiSuggested?.version)?.aiSuggested?.version;
    return { kind: 'imported', model: `BirdNET ${v || ''}`.trim(), modelVersion: v || null,
        paramsJson: JSON.stringify({ set: set.id, name: set.name }) };
}
