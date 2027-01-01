// app/lite/jobs.ts — task queue in the Lite UI: texts and state from the runner's events (phase 4)

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface JobEvent {
    projectRoot: string; jobId: number; kind?: string; status: JobStatus;
    done: number; total: number; skipped: number; detections: number; errors: number;
    current: string | null; error: string | null;
}

export interface JobRow {
    id: number; kind: string; status: JobStatus; progress: number; label: string; total: number;
    createdAt: number; startedAt: number | null; finishedAt: number | null; errors: number;
    /** Computed by a SignaVis server. */
    server?: { link: number; name: string; done: number; workers: number };
}

export interface BirdnetParams { minConfidence: number; overlap: number; useGeo: boolean; geoThreshold: number }
export const BIRDNET_DEFAULTS: BirdnetParams = { minConfidence: 0.25, overlap: 0, useGeo: true, geoThreshold: 0.03 };

/** Number with thin spaces between the thousands. */
export const n = (x: number) => x.toLocaleString('en-US').replace(/,/g, ' ');

/** Tasks that have not ended, so a page knows of its own although another one runs before it. */
export class OpenJobs {
    #open = new Map<string, JobEvent>();
    /** Returns whether the task has ended. */
    take(e: JobEvent): boolean {
        const key = `${e.projectRoot}|${e.jobId}`, ended = ['done', 'failed', 'cancelled'].includes(e.status);
        if (ended) this.#open.delete(key); else this.#open.set(key, e);
        return ended;
    }
    /** The task of these kinds that runs, else the one that waits first. */
    of(projectRoot: string, ...kinds: string[]): JobEvent | null {
        const mine = [...this.#open.values()].filter((e) => e.projectRoot === projectRoot && kinds.includes(e.kind || 'birdnet'));
        return mine.find((e) => e.status === 'running') ?? mine[0] ?? null;
    }
}

/** What each kind of task is called, and what it makes. */
const KINDS: Record<string, { name: string; verb: string; one?: string; many?: string; skipped?: string }> = {
    scan: { name: 'Reading folder', verb: 'read' },
    birdnet: { name: 'BirdNET', verb: 'analysed', one: 'detection', many: 'detections' },
    measure: { name: 'Measurements', verb: 'worked on', one: 'call measured', many: 'calls measured' },
    soundscape: { name: 'Soundscape', verb: 'analysed' },
    detect: { name: 'Detector', verb: 'searched', one: 'signal found', many: 'signals found' },
    template: { name: 'Template', verb: 'searched', one: 'match', many: 'matches' },
    group: { name: 'Groups', verb: 'compared', one: 'group', many: 'groups', skipped: 'without calls' },
    name: { name: 'Names', verb: 'compared', one: 'call named', many: 'calls named', skipped: 'without calls' },
    export: { name: 'Export', verb: 'worked on', one: 'file written', many: 'files written', skipped: 'without calls' },
};
const kindOf = (kind?: string): (typeof KINDS)[string] => KINDS[kind || 'birdnet'] ?? { name: kind!, verb: 'worked on' };
export const jobName = (kind?: string) => kindOf(kind).name;
/** Kinds that add detections to the catalog (Review, facets and suggestions change). */
export const makesDetections = (kind?: string) => ['birdnet', 'detect', 'template', 'group', 'name'].includes(kind || 'birdnet');

/** Chip text while a job runs: "BirdNET 34 / 160", with errors; null when nothing runs. */
export function chipText(e: JobEvent | null): string | null {
    if (!e || e.status !== 'running') return null;
    const err = e.errors ? ` · ${e.errors} error${e.errors === 1 ? '' : 's'}` : '';
    return `${jobName(e.kind)} ${n(e.done)} / ${n(e.total)}${err}`;
}

/** One line for the job list. */
export function jobLine(j: JobRow, live?: JobEvent | null): string {
    const what = `${jobName(j.kind)} on ${j.label || 'view'} (${n(j.total)})${j.server ? ` · on the server, ${j.server.name}` : ''}`;
    switch (j.status) {
        case 'running': if (j.server) return `${what} · ${n(j.server.done)} / ${n(j.total)}${j.server.workers ? '' : ' · no worker is on it'}`;
            return live ? `${what} · ${n(live.done)} / ${n(live.total)}${live.skipped ? ` (${n(live.skipped)} ${kindOf(j.kind).skipped ?? 'already done'})` : ''}` : `${what} · running`;
        case 'queued': return `${what} · waiting`;
        case 'done': return `${what} · done${j.errors ? ` · ${j.errors} errors` : ''}`;
        case 'cancelled': return `${what} · cancelled at ${Math.round(j.progress * 100)} %`;
        case 'failed': return `${what} · failed`;
    }
}

/** Message when a job ends (toast). */
export function endText(e: JobEvent): string | null {
    if (e.status === 'done') {
        const fresh = e.total - e.skipped;
        const k = kindOf(e.kind);
        return `${k.name}: ${n(fresh)} recording${fresh === 1 ? '' : 's'} ${k.verb}`
            + (k.one ? `, ${n(e.detections)} ${e.detections === 1 ? k.one : k.many}` : '')
            + (e.skipped ? `, ${n(e.skipped)} ${k.skipped ?? 'already done'}` : '') + (e.errors ? `, ${e.errors} failed` : '');
    }
    if (e.status === 'failed') return `${jobName(e.kind)} stopped: ${e.error || 'unknown error'}`;
    if (e.status === 'cancelled') return `${jobName(e.kind)} cancelled after ${n(e.done)} of ${n(e.total)}`;
    return null;
}

/** Dialog input → parameters (clamped as the runner expects). */
export function parseParams(minConfidence: string, overlap: string, useGeo: boolean): BirdnetParams {
    const mc = Number(minConfidence);
    const ov = Number(overlap);
    return {
        minConfidence: Number.isFinite(mc) ? Math.min(1, Math.max(0.01, mc)) : BIRDNET_DEFAULTS.minConfidence,
        overlap: Number.isFinite(ov) ? Math.min(2.5, Math.max(0, ov)) : 0,
        useGeo,
        geoThreshold: BIRDNET_DEFAULTS.geoThreshold,
    };
}
