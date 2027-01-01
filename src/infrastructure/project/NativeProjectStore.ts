// ═══════════════════════════════════════════════════════════════════════
// infrastructure/project/NativeProjectStore.ts — IProjectStore on a real
// folder through the SignaVis Lite shell (src-tauri-lite/src/project_fs.rs).
//
// Same behaviour as DirectoryProjectStore (atomic writes, conflict guard),
// but addressed by an absolute path instead of a FileSystemDirectoryHandle,
// so it works in every webview and needs no permission prompts.
// ═══════════════════════════════════════════════════════════════════════

import type { IProjectStore, AudioFileInfo, ProjectStoreCapabilities } from '../../domain/project/IProjectStore.ts';
import { normalizeProjectPath } from '../../domain/project/IProjectStore.ts';
import type { WorkspaceProject } from '../../domain/project/workspaceProject.ts';
import { parseProject, stringifyProject, PROJECT_FILE_NAME } from '../../domain/project/workspaceProject.ts';
import { ProjectConflictError } from './DirectoryProjectStore.ts';
import {
    CATALOG_LABEL_SET, CATALOG_LABEL_SET_NAME, changedItems, fromRow, isOwnLabel, mergeOwn, ownKey, recRef, stripOwn,
    mergeRuns, runReviews, reviewChanges, stripRuns, toDet, detLabel, runSet, legacyBirdnetSets, legacyRunSpec,
    detLabelId,
    type LabelRow, type RecRun, type ClassResolver,
} from '../../domain/project/catalogLabels.ts';
import type { ProjectRecording } from '../../domain/project/workspaceProject.ts';

type Invoke = <T>(cmd: string, args?: unknown, options?: { headers: Record<string, string> }) => Promise<T>;

interface FileInfo { path: string; size: number; lastModified: number }

async function tauriInvoke(): Promise<Invoke> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke as Invoke;
}

const MIME: Record<string, string> = {
    wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg',
    opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm',
};

/** Last path segment of an absolute OS path (either separator). */
export function folderName(path: string): string {
    return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

export class NativeProjectStore implements IProjectStore {
    readonly label: string;
    readonly capabilities: ProjectStoreCapabilities = { writeAudio: true, userVisible: true };
    readonly rootPath: string;
    #guard: boolean;
    #knownModified: number | null = null;
    #invoke: Promise<Invoke>;
    /** Keep own labels in the project catalog when the project has one (Lite 2.0). */
    #catalogLabels: boolean;
    /** Recording id → fingerprint of the own labels the catalog holds for it. */
    #known = new Map<string, string>();
    /** Recordings the catalog could not take (labels stay in the file). */
    #notInCatalog = new Set<string>();
    #backedUp = false;
    /** Detection id → review state the catalog holds. */
    #reviews = new Map<number, string | null>();
    /** Recording id → run last handed to the editor by runsFor / reloadFromCatalog. */
    #shownRun = new Map<string, string>();
    #resolveClass: ClassResolver | null = null;
    /** Recordings whose stored labels name a class by its display name (re-sent once a resolver is set). */
    #unresolved = new Set<string>();

    constructor(rootPath: string, { label, guardConflicts = false, invoke, catalogLabels = false }:
        { label?: string; guardConflicts?: boolean; invoke?: Invoke; catalogLabels?: boolean } = {}) {
        this.rootPath = rootPath;
        this.label = label ?? folderName(rootPath);
        this.#guard = guardConflicts;
        this.#catalogLabels = catalogLabels;
        this.#invoke = invoke ? Promise.resolve(invoke) : tauriInvoke();
    }

    async #call<T>(cmd: string, args?: unknown, options?: { headers: Record<string, string> }) {
        return (await this.#invoke)<T>(cmd, args, options);
    }

    async #stat(path: string) {
        return this.#call<FileInfo | null>('project_stat', { root: this.rootPath, path: normalizeProjectPath(path) });
    }

    /** File bytes, or null when the file does not exist. */
    async #read(path: string): Promise<ArrayBuffer | null> {
        try {
            return await this.#call<ArrayBuffer>('project_read', { root: this.rootPath, path: normalizeProjectPath(path) });
        } catch (e) {
            if (String(e) === 'not-found') return null;
            throw e;
        }
    }

    async #write(path: string, data: ArrayBuffer | string) {
        const body = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
        await this.#call('project_write', body, {
            headers: { 'x-root': encodeURIComponent(this.rootPath), 'x-path': encodeURIComponent(normalizeProjectPath(path)) },
        });
    }

    async loadProject(): Promise<WorkspaceProject | null> {
        const stat = await this.#stat(PROJECT_FILE_NAME);
        const bytes = stat ? await this.#read(PROJECT_FILE_NAME) : null;
        if (!stat || !bytes) { this.#knownModified = null; return null; }
        this.#knownModified = stat.lastModified;
        const project = parseProject(new TextDecoder().decode(bytes));
        if (!(await this.#hasCatalog())) return project;
        const rows = await this.#call<LabelRow[][]>('catalog_labels_get', {
            projectRoot: this.rootPath, setUid: CATALOG_LABEL_SET, recs: project.recordings.map((r) => recRef(r, this.rootPath)),
        });
        this.#known.clear();
        this.#unresolved.clear();
        project.recordings.forEach((r, i) => {
            if (!rows[i]?.length) return;
            this.#known.set(r.id, ownKey(rows[i].map(fromRow)));
            if (rows[i].some((row) => { const l = fromRow(row); return !l.scientificName && row.class === l.label; })) this.#unresolved.add(r.id);
        });
        const { project: withOwn, fromFile } = mergeOwn(project, rows);
        const runs = await this.#call<(RecRun | null)[]>('catalog_recording_runs', {
            projectRoot: this.rootPath, recs: project.recordings.map((r) => recRef(r, this.rootPath)),
        });
        const merged = mergeRuns(withOwn, runs);
        this.#shownRun.clear();
        runs.forEach((run, i) => { if (run) this.#shownRun.set(project.recordings[i].id, run.runUid); });
        this.#reviews = runReviews(merged);
        // own labels still in the file (first open with a catalog, older app version): move them now
        // (a failing catalog must not keep the project from opening: they stay in the file for the next save)
        if (fromFile.length) {
            try { await this.saveProject(merged); } catch (e) { console.warn('[project] labels not moved to the catalog yet', e); }
        }
        return merged;
    }

    async saveProject(project: WorkspaceProject) {
        if (this.#guard) {
            const current = await this.projectModifiedAt();
            if (current !== null && current !== this.#knownModified) throw new ProjectConflictError();
        }
        let file = project;
        if (await this.#hasCatalog()) {
            const resend = this.#resolveClass ? this.#unresolved : new Set<string>();   // now their classes can be resolved
            const items = changedItems(project, this.rootPath, this.#known, this.#resolveClass, resend);
            if (items.length) {
                if (!this.#backedUp && project.recordings.some((r) => (r.annotations || []).some(isOwnLabel) && !this.#known.has(r.id))) {
                    await this.#backup();
                }
                const stored = await this.#call<boolean[]>('catalog_labels_put', {
                    projectRoot: this.rootPath, setUid: CATALOG_LABEL_SET, setName: CATALOG_LABEL_SET_NAME,
                    items: items.map(({ rec, labels, remove }) => ({ rec, labels, remove })),
                });
                items.forEach((it, i) => {
                    if (stored[i]) { this.#known.set(it.recordingId, ownKey(it.own)); this.#notInCatalog.delete(it.recordingId); }
                    else this.#notInCatalog.add(it.recordingId);
                });
            }
            resend.clear();
            const now = runReviews(project);
            const changes = reviewChanges(now, this.#reviews);
            if (changes.length) {
                await this.#call<number>('catalog_detection_reviews', { projectRoot: this.rootPath, changes });
                for (const [id, r] of changes) this.#reviews.set(id, r);
            }
            file = stripRuns(stripOwn(project, (id) => !this.#notInCatalog.has(id) && this.#known.has(id)));
        }
        await this.#write(PROJECT_FILE_NAME, stringifyProject(file));
        this.#knownModified = await this.projectModifiedAt();
    }

    /**
     * How a label's display name maps to a scientific name (the taxonomy). Returns whether stored
     * labels wait for it: then the next save corrects their class.
     */
    setClassResolver(resolve: ClassResolver | null) {
        this.#resolveClass = resolve;
        return !!resolve && this.#unresolved.size > 0;
    }

    /** Own labels and runs are kept in the project catalog (Lite with a catalog). */
    async catalogActive() { return this.#hasCatalog(); }

    /**
     * Store BirdNET results of one recording as a run. Returns the run's set and the labels
     * (ids = detection ids) to show instead of `labels`; null when the catalog cannot take them.
     */
    async storeRun(spec: { kind: string; model: string; modelVersion?: string | null; paramsJson: string },
        rec: ProjectRecording, labels: any[]) {
        if (!(await this.#hasCatalog())) return null;
        const dets = labels.map(toDet);
        const res = await this.#call<[string, number[]] | null>('catalog_run_store', {
            projectRoot: this.rootPath, spec: { modelVersion: null, ...spec }, rec: recRef(rec, this.rootPath), dets,
        });
        if (!res) return null;
        const [runUid, ids] = res;
        const run: RecRun = { runUid, kind: spec.kind, model: spec.model, paramsJson: spec.paramsJson, createdAt: Date.now(),
            dets: dets.map((d, i) => ({ id: ids[i], ...d, review: d.review ?? null })) };
        for (const d of run.dets) this.#reviews.set(d.id, d.review);
        this.#shownRun.set(rec.id, runUid);
        // the app's own fields (common name, channel, author) stay on the labels
        const shown = run.dets.map((d, i) => ({ ...labels[i], ...detLabel(d, run, rec.id), label: labels[i].label ?? d.class }));
        return { set: runSet(run), labels: shown };
    }

    /**
     * The newest run of each recording, as shown in the editor (e.g. after a queue run finished):
     * per recording its run set and labels, null where no run covers it.
     */
    async runsFor(recs: ProjectRecording[]) {
        if (!(await this.#hasCatalog())) return recs.map(() => null);
        return (await this.#runs(recs)).map((run, i) => this.#seeRun(run, recs[i].id).run);
    }

    async #runs(recs: ProjectRecording[]) {
        return this.#call<(RecRun | null)[]>('catalog_recording_runs', { projectRoot: this.rootPath, recs: recs.map((r) => recRef(r, this.rootPath)) });
    }

    /** A run as the editor shows it; what it says about reviews is known from now on. */
    #seeRun(run: RecRun | null, recId: string) {
        if (!run) return { run: null, same: !this.#shownRun.delete(recId) };   // the last one is gone: once that is news
        let same = this.#shownRun.get(recId) === run.runUid;
        for (const d of run.dets) {
            const review = d.review === 'rejected' || d.review === 'unsure' ? d.review : null;
            if (this.#reviews.get(d.id) !== review) same = false;   // also detections not seen before
            this.#reviews.set(d.id, review);
        }
        this.#shownRun.set(recId, run.runUid);
        return { run: { set: runSet(run), labels: run.dets.map((d) => detLabel(d, run, recId)) }, same };
    }

    /**
     * Own labels and newest run of these recordings as the catalog holds them now (labels written
     * elsewhere: the Review space, others on a server). Updates what the store knows, so the next save sends
     * nothing new; the caller has to take the labels over at once. `same`: nothing is different from before.
     * `ready` is asked when the catalog has answered: if false (the editor has edits of its own by now),
     * nothing is updated and the result is null.
     */
    async reloadFromCatalog(recs: ProjectRecording[], ready: () => boolean = () => true) {
        if (!(await this.#hasCatalog()) || !recs.length) return recs.map(() => null);
        const refs = recs.map((r) => recRef(r, this.rootPath));
        const [rows, runs] = await Promise.all([
            this.#call<LabelRow[][]>('catalog_labels_get', { projectRoot: this.rootPath, setUid: CATALOG_LABEL_SET, recs: refs }),
            this.#runs(recs),
        ]);
        if (!ready()) return null;
        return recs.map((r, i) => {
            const { run, same: sameRun } = this.#seeRun(runs[i], r.id);
            if (this.#notInCatalog.has(r.id)) return { own: null, run, same: sameRun };   // its labels are in the file
            const own = (rows[i] || []).map(fromRow);
            const same = sameRun && ownKey(own) === (this.#known.get(r.id) ?? ownKey([]));
            if (own.length) this.#known.set(r.id, ownKey(own)); else this.#known.delete(r.id);
            return { own, run, same };
        });
    }

    /** BirdNET sets still kept in the project file (see migrateBirdnetSets). */
    async legacyBirdnetSets(project: WorkspaceProject) {
        return (await this.#hasCatalog()) ? legacyBirdnetSets(project) : [];
    }

    /**
     * Move the project file's BirdNET sets into the catalog, one run per set; review states and
     * adopted labels' links come along. Saves the project; returns how many detections moved.
     */
    async migrateBirdnetSets(project: WorkspaceProject) {
        const sets = await this.legacyBirdnetSets(project);
        if (!sets.length) return { runs: 0, detections: 0 };
        await this.#backup();
        const ids = new Set(sets.map((s) => s.id));
        const relink = new Map<string, string>();   // old label id → det:<id>
        let detections = 0;
        for (const set of sets) {
            const spec = legacyRunSpec(set, project.recordings.flatMap((r) => r.annotations || []).filter((a: any) => a?.setId === set.id));
            for (const rec of project.recordings) {
                const labels = (rec.annotations || []).filter((a: any) => a?.setId === set.id);
                if (!labels.length) continue;
                const res = await this.#call<[string, number[]] | null>('catalog_run_store', {
                    projectRoot: this.rootPath, spec, rec: recRef(rec, this.rootPath), dets: labels.map(toDet),
                });
                if (!res) continue;   // not in the catalog: stays in the file
                labels.forEach((l: any, i) => relink.set(String(l.id), detLabelId(res[1][i])));
                detections += labels.length;
            }
        }
        const moved = new Set(relink.keys());
        const recordings = project.recordings.map((r) => ({
            ...r,
            annotations: (r.annotations || [])
                .filter((a: any) => !(ids.has(a?.setId) && moved.has(String(a.id))))
                .map((a: any) => (a?.adoptedFrom?.id && relink.has(String(a.adoptedFrom.id))
                    ? { ...a, adoptedFrom: { ...a.adoptedFrom, id: relink.get(String(a.adoptedFrom.id)) } } : a)),
        }));
        const left = new Set(recordings.flatMap((r) => r.annotations.map((a: any) => a?.setId)));
        const out = { ...project, recordings, sets: project.sets.filter((s: any) => !ids.has(s.id) || left.has(s.id)) };
        await this.saveProject(out);
        return { runs: sets.length, detections };
    }

    #catalogSeen = false;
    async #hasCatalog() {
        if (!this.#catalogLabels) return false;
        if (!this.#catalogSeen) this.#catalogSeen = await this.#call<boolean>('catalog_exists', { projectRoot: this.rootPath });
        return this.#catalogSeen;
    }

    /** Copy of the project file before own labels first move into the catalog (once per day). */
    async #backup() {
        const name = `${PROJECT_FILE_NAME}.bak-${new Date().toISOString().slice(0, 10)}`;
        if (!(await this.#stat(name))) {
            const bytes = await this.#read(PROJECT_FILE_NAME);
            if (bytes) await this.#write(name, bytes);
        }
        this.#backedUp = true;
    }

    /** Accept the file on disk as known (user chose "overwrite"). */
    async acceptExternalChange() {
        this.#knownModified = await this.projectModifiedAt();
    }

    async projectModifiedAt() {
        return (await this.#stat(PROJECT_FILE_NAME))?.lastModified ?? null;
    }

    async listAudio(): Promise<AudioFileInfo[]> {
        return this.#call<AudioFileInfo[]>('project_list_audio', { root: this.rootPath });
    }

    async readAudio(path: string): Promise<File | null> {
        // Read first: audio of a server project may only be fetched now, and has no file before.
        const bytes = await this.#read(path);
        if (!bytes) return null;
        const stat = await this.#stat(path);
        if (!stat) return null;
        const name = path.split('/').pop() || path;
        const ext = name.split('.').pop()?.toLowerCase() || '';
        return new File([bytes], name, { type: MIME[ext] || '', lastModified: stat.lastModified });
    }

    async writeAudio(path: string, data: ArrayBuffer) { await this.#write(path, data); }
    async writeText(path: string, text: string) { await this.#write(path, text); }
    /** Text of a small project file (e.g. .signavis/spaces.json), null when it does not exist. */
    async readText(path: string): Promise<string | null> {
        const bytes = await this.#read(path);
        return bytes ? new TextDecoder().decode(bytes) : null;
    }
}

/** The Lite default project: <app data>/projects/default. */
export async function openDefaultNativeStore(invoke?: Invoke): Promise<NativeProjectStore> {
    const call = invoke ?? await tauriInvoke();
    const dir = await call<string>('default_project_dir');
    return new NativeProjectStore(dir, { label: 'Default project', invoke: call, catalogLabels: true });
}
