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
 *   in overlapping analysis windows)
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
                : runs.findIndex((run, i) => ends[i] > l.start + EPS && groupOf(run[0]) === key);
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

/**
 * Overlapping windows of one species form a run that reads as one strip: its name shows the
 * best confidence, and hovering any part lists every window with its time and confidence.
 */
export function runStats<T extends LaneLabel & { label?: string; confidence?: number }>(
    labels: T[], places: Map<string, LanePlace>,
): Map<string, RunStats> {
    const runs = new Map<string, T[]>();
    for (const l of labels) {
        const p = places.get(l.id);
        if (!p?.run || !p.runId) continue;
        const run = runs.get(p.runId);
        if (run) run.push(l); else runs.set(p.runId, [l]);
    }
    const pct = (c: unknown) => (Number.isFinite(c) ? Math.round(Number(c) * 100) : null);
    const out = new Map<string, RunStats>();
    for (const [id, run] of runs) {
        run.sort((a, b) => a.start - b.start);
        const confs = run.map((l) => pct(l.confidence)).filter((c): c is number => c != null);
        const best = confs.length ? Math.max(...confs) : null;
        const lines = run.map((l) => {
            const c = pct(l.confidence);
            return `${l.start.toFixed(2)}–${l.end.toFixed(2)} s${c != null ? `  ${c} %` : ''}`;
        });
        const name = run[0].label || 'Label';
        const head = `${name} – ${run.length} overlapping windows${best != null ? `, best ${best} %` : ''}`;
        out.set(id, { best, title: [head, ...lines].join('\n') });
    }
    return out;
}
