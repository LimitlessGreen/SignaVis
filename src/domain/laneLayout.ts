// Vertical layout of the 'lanes' label display: strips along the top of the spectrogram.
//
// Labels that overlap in time (directly or through others) form a cluster, and each cluster is
// laid out on its own, so one busy moment does not squeeze the rest of the recording. A cluster
// with too many lanes for the space gets thin strips instead of lanes on top of each other.

/** Height of one strip including the gap above it. */
export const LANE_H = 18;
export const LANE_GAP = 2;
/** Below this pitch a strip has no room for its name. */
export const MIN_NAMED_PITCH = 14;
const THIN_PITCH = 8;
/** For a spectrogram without height; otherwise strips get as thin as it takes to stay apart. */
const MIN_PITCH = 0.1;
const EPS = 1e-6;

export interface LaneLabel { id: string; start: number; end: number; }

export interface LanePlace {
    lane: number;
    top: number;
    height: number;
    /** No room for the name: it shows on hover or selection only. */
    thin: boolean;
    /** Part of a run of overlapping labels sharing a lane. */
    run: boolean;
    /** Starts under an earlier label of its run, which shows the name. */
    follows: boolean;
    /** Id of the first label of the run. */
    runId?: string;
    /** Stacking order inside a run: earlier labels on top, so each keeps its tail visible. */
    z: number;
    /** Part of a group strip (laneGroups.ts): drawn below it only while hovered or selected. */
    grouped?: boolean;
}

export interface LaneLayout { places: Map<string, LanePlace>; maxLanes: number; }

/**
 * @param budget height in px the strips may take
 * @param groupOf overlapping labels with the same non-null key share a lane (e.g. the species
 *   in overlapping analysis windows). One that ends inside another gets its own lane: in a run
 *   each window is cut where the next starts, which would hide the longer one's tail.
 */
export function layoutLanes<T extends LaneLabel>(
    labels: T[], budget: number, groupOf: (label: T) => string | null = () => null,
): LaneLayout {
    const places = new Map<string, LanePlace>();
    const sorted = [...labels].sort((a, b) => a.start - b.start || b.end - a.end);
    let maxLanes = 0;

    const layCluster = (cluster: T[]) => {
        const ends: number[] = [];
        const runs: T[][] = [];             // the current run of each lane
        const laneOf = new Map<T, number>();
        const runOf = new Map<T, T[]>();
        for (const l of cluster) {
            const key = groupOf(l);
            let lane = key == null ? -1
                : runs.findIndex((run, i) => ends[i] > l.start + EPS && l.end >= ends[i] - EPS && groupOf(run[0]) === key);
            if (lane >= 0) {
                runs[lane].push(l);
            } else {
                lane = ends.findIndex((end) => end <= l.start + EPS);
                if (lane < 0) lane = ends.length;
                runs[lane] = [l];
            }
            ends[lane] = Math.max(ends[lane] ?? 0, l.end);
            laneOf.set(l, lane);
            runOf.set(l, runs[lane]);
        }
        const n = ends.length;
        maxLanes = Math.max(maxLanes, n);
        let pitch = Math.min(LANE_H, (budget - LANE_GAP) / n);
        const thin = n > 1 && pitch < MIN_NAMED_PITCH;
        if (thin) pitch = Math.min(THIN_PITCH, pitch);
        if (n === 1) pitch = LANE_H;
        pitch = Math.max(MIN_PITCH, pitch);
        for (const l of cluster) {
            const lane = laneOf.get(l)!;
            const run = runOf.get(l)!;
            const i = run.indexOf(l);
            places.set(l.id, {
                lane,
                top: LANE_GAP + lane * pitch,
                height: thin ? Math.max(pitch / 2, pitch - 1) : pitch - LANE_GAP,
                thin,
                run: run.length > 1,
                follows: i > 0,
                runId: run[0].id,
                z: run.length > 1 ? run.length - i : 0,
            });
        }
    };

    let cluster: T[] = [];
    let end = -Infinity;
    for (const l of sorted) {
        if (cluster.length && l.start >= end - EPS) { layCluster(cluster); cluster = []; end = -Infinity; }
        cluster.push(l);
        end = Math.max(end, l.end);
    }
    if (cluster.length) layCluster(cluster);
    return { places, maxLanes };
}

export interface RunStats {
    /** Highest confidence in the run, in %, or null without confidences. */
    best: number | null;
    /** Tooltip: the species, then one line per window. */
    title: string;
}

/** Where a window of a run meets its neighbours (seconds). */
export interface RunWindow {
    /** End of the windows before it, if it starts inside them: the overlap is [start, prevEnd]. */
    prevEnd: number | null;
    /** Start of the next window: this window has the strip up to there. */
    nextStart: number | null;
}

/**
 * Overlapping windows of one species form a run that shares a lane. Each window gets the strip
 * from its start to the start of the next, with its own confidence; the part it still shares
 * with the window before is marked as overlap. Hovering any part lists every window.
 */
export function runStats<T extends LaneLabel & { label?: string; confidence?: number }>(
    labels: T[], places: Map<string, LanePlace>,
): { runs: Map<string, RunStats>; windows: Map<string, RunWindow> } {
    const byRun = new Map<string, T[]>();
    for (const l of labels) {
        const p = places.get(l.id);
        if (!p?.run || !p.runId) continue;
        const run = byRun.get(p.runId);
        if (run) run.push(l); else byRun.set(p.runId, [l]);
    }
    const pct = (c: unknown) => (Number.isFinite(c) ? Math.round(Number(c) * 100) : null);
    const runs = new Map<string, RunStats>();
    const windows = new Map<string, RunWindow>();
    for (const [id, run] of byRun) {
        run.sort((a, b) => a.start - b.start || a.end - b.end);
        let reach = -Infinity;
        run.forEach((l, i) => {
            const next = run[i + 1];
            windows.set(l.id, {
                prevEnd: reach > l.start ? Math.min(reach, l.end) : null,
                nextStart: next && next.start < l.end ? next.start : null,
            });
            reach = Math.max(reach, l.end);
        });
        const confs = run.map((l) => pct(l.confidence)).filter((c): c is number => c != null);
        const best = confs.length ? Math.max(...confs) : null;
        const lines = run.map((l) => {
            const c = pct(l.confidence);
            return `${l.start.toFixed(2)}–${l.end.toFixed(2)} s${c != null ? `  ${c} %` : ''}`;
        });
        const name = run[0].label || 'Label';
        const head = `${name} – ${run.length} overlapping windows${best != null ? `, best ${best} %` : ''}`;
        runs.set(id, { best, title: [head, ...lines].join('\n') });
    }
    return { runs, windows };
}
