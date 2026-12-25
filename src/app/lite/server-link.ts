// app/lite/server-link.ts — projects of a SignaVis server in Lite: types and texts

import { n, type JobRow } from './jobs.ts';

export interface ServerProject { id: number; uid: string; name: string; /** What the token is in it; older servers do not say. */ role?: 'admin' | 'manager' | 'member' | null }
export interface SyncStep { what: 'recordings' | 'results' | 'labels'; done: number; total: number }
export interface ServerLink {
    id: number; address: string; project: number; name: string;
    /** Off: disconnected, the copy stays. */
    active: boolean;
    /** The server's data folder on this computer, if it is mounted here. */
    mount: string | null;
    recordings: number; lastSyncMs: number | null; lastError: string | null;
    copying: boolean; step: SyncStep | null; cachedBytes: number;
    /** Own labels are shared with the others of the project; how many own labels are on its recordings. */
    shareLabels: boolean; labels: number;
}
export interface SyncReport {
    new: number; changed: number; missing: number; refused: number; results: number; detections: number; dropped: number;
    openJobs: number; cancelled: boolean;
    /** Recordings whose file has other content now; `path`: where its audio is, or comes to. */
    replaced: { id: number; path: string | null }[];
    /** Sites changed here and sent, and those changed there. */
    sitesSent: number; sitesChanged: number;
    /** Labels sent, changed here by news from others, and tied to detections that came after them. */
    labelsSent: number; labelsReceived: number; labelsTied: number;
    /** Sentences about changes that were not taken over. */
    notes: string[];
}
export interface SyncEvent { projectRoot: string; link: number; name: string; step: SyncStep | null; report: SyncReport | null; error: string | null; finished: boolean }
export interface FileEvent { name: string; bytes: number; size: number; finished: boolean }
/** A job as the server lists it, with the link it belongs to. */
export interface ServerJob {
    id: number; link: number; server: string; kind: string; label: string; status: JobRow['status']; total: number; done: number; errors: number;
    workers: number; lastError: string | null; createdBy: string; createdAt: number; startedAt: number | null; finishedAt: number | null;
}

const many = (x: number, one: string) => `${n(x)} ${one}${x === 1 ? '' : 's'}`;

/** The recordings of the editor that hold audio of a replaced file, with their ids in the catalog. */
export function outdatedAudio<E extends { path?: string | null; filePath?: string | null; audioUrl?: string | null }>(
    entries: E[], replaced: SyncReport['replaced'], inProject: (path: string) => string | null): { entry: E; id: number }[] {
    return replaced.flatMap(({ id, path }) => {
        if (!path) return [];
        const rel = inProject(path);
        return entries.filter((e) => e.audioUrl?.startsWith('blob:') && (rel ? e.path === rel : !e.path && e.filePath === path)).map((entry) => ({ entry, id }));
    });
}
/** Something in the catalog is different now: views have to be read again. */
export const changedCatalog = (r: SyncReport | null) => !!r && r.new + r.changed + r.missing + r.results + r.dropped + r.sitesChanged + r.labelsReceived + r.labelsTied > 0;
/** The user should hear of it, whether views changed or not. */
export const worthSaying = (r: SyncReport | null) => changedCatalog(r) || !!r && r.sitesSent + r.labelsSent + r.notes.length > 0;

export function stepText(s: SyncStep | null): string {
    return s ? `${s.what === 'labels' ? 'Sending' : 'Copying'} ${s.what}: ${n(s.done)} of ${n(s.total)}` : 'Asking the server…';
}

/** "12 new recordings, results for 40 (310 detections)" */
export function reportText(r: SyncReport): string {
    const parts = [
        r.new && many(r.new, 'new recording'), r.changed && `${n(r.changed)} changed`, r.missing && `${n(r.missing)} no longer on the server`,
        r.results && `results for ${many(r.results, 'recording')} (${many(r.detections, 'detection')})`, r.dropped && `outdated results of ${n(r.dropped)} removed`,
        r.sitesChanged && many(r.sitesChanged, 'changed site'), r.sitesSent && `${many(r.sitesSent, 'site')} sent to the server`,
        r.labelsReceived && `${many(r.labelsReceived, 'label')} from others`, r.labelsSent && `${many(r.labelsSent, 'label')} shared`,
        r.refused && `${n(r.refused)} left out: their file names are not possible here`,
    ].filter(Boolean);
    const text = parts.length ? parts.join(', ') : 'Everything is up to date';
    return [`${r.cancelled ? 'Stopped. So far: ' : ''}${text}.`, ...r.notes.map((s) => `${s}.`)].join(' ');
}

/** Server job as a row of the task list. */
export function jobRow(j: ServerJob): JobRow {
    return {
        id: j.id, kind: j.kind, status: j.status, progress: j.total ? j.done / j.total : 0, label: j.label, total: j.total, createdAt: j.createdAt,
        startedAt: j.startedAt, finishedAt: j.finishedAt, errors: j.errors, server: { link: j.link, name: j.server, done: j.done, workers: j.workers },
    };
}

/**
 * Server jobs without waiting for the server: `get` answers with what is known and asks again in the background when
 * that is older than `maxAge`; `changed` is called when the answer is a different one. A server that does not answer
 * leaves the list as it was.
 */
export class ServerJobs {
    #load: (root: string) => Promise<ServerJob[]>;
    #changed: () => void;
    #maxAge: number;
    #now: () => number;
    #root = '';
    #rows: JobRow[] = [];
    #text = '[]';
    #asked = -Infinity;
    #asking = false;
    /** The newest request; only its answer counts. */
    #newest = 0;

    constructor(load: (root: string) => Promise<ServerJob[]>, changed: () => void, maxAge = 4000, now: () => number = () => performance.now()) {
        this.#load = load; this.#changed = changed; this.#maxAge = maxAge; this.#now = now;
    }

    get(root: string): JobRow[] {
        this.#to(root);
        if (root && !this.#asking && this.#now() - this.#asked >= this.#maxAge) void this.refresh(root);
        return this.#rows;
    }

    #to(root: string) {
        if (root !== this.#root) { this.#root = root; this.#rows = []; this.#text = '[]'; this.#asked = -Infinity; this.#asking = false; this.#newest++; }
    }

    async refresh(root: string): Promise<void> {
        this.#to(root);
        this.#asking = true;
        const mine = ++this.#newest;
        const jobs = await this.#load(root).catch(() => null);
        if (mine !== this.#newest) return;   // asked again, or another project was opened meanwhile
        this.#asking = false;
        this.#asked = this.#now();
        const text = JSON.stringify(jobs);
        if (!jobs || text === this.#text) return;
        this.#text = text;
        this.#rows = jobs.map(jobRow);
        this.#changed();
    }
}
