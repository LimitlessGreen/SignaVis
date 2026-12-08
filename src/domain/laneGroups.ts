// 'lanes' label display of a read-only player: where the names of the labels would not fit, the
// labels of a stretch of time become one group strip. It names the most confident species and
// lists all of them on hover (laneGroupLayer.ts).

import { layoutLanes, MIN_NAMED_PITCH, LANE_GAP, type LaneLabel } from './laneLayout.ts';

/** Narrower than this a strip has no room for its name. */
export const MIN_NAME_W = 64;
/** A group covers at least this much of the time axis, so its own name can be read. */
export const MIN_GROUP_W = 120;
const EPS = 1e-6;

export interface GroupableLabel extends LaneLabel { confidence?: number | null; }

export interface LaneGroup<T> {
    start: number;
    end: number;
    /** The most confident label of each species, best first. */
    members: T[];
}

/** Rows of names a group strip may have. */
export const MAX_GROUP_ROWS = 3;

/**
 * The number of entries in each row of a group strip. Every row has at least one, shortened if
 * it must be, and the last leaves room for the "+N" that stands for entries not shown.
 * @param widths width in px of each entry
 * @param more width of the "+N"
 */
export function entryRows(widths: number[], available: number, more: number, maxRows = MAX_GROUP_ROWS): number[] {
    const fill = (from: number, room: number) => {
        let n = 0;
        let used = 0;
        while (from + n < widths.length && (n === 0 || used + widths[from + n] <= room)) used += widths[from + n++];
        return n;
    };
    const rows: number[] = [];
    for (let next = 0; next < widths.length && rows.length < maxRows;) {
        let n = fill(next, available);
        if (rows.length === maxRows - 1 && next + n < widths.length) n = fill(next, available - more);
        rows.push(n);
        next += n;
    }
    return rows;
}

const conf = (l: GroupableLabel) => (Number.isFinite(l.confidence) ? Number(l.confidence) : -1);

/**
 * @param budget height in px the strips may take
 * @param keyOf species of a label
 * @returns the groups, and the ids of the labels in them; the others are drawn as strips
 */
export function groupLanes<T extends GroupableLabel>(
    labels: T[], budget: number, pxPerSec: number, keyOf: (label: T) => string,
): { groups: LaneGroup<T>[]; grouped: Set<string> } {
    const groups: LaneGroup<T>[] = [];
    const grouped = new Set<string>();
    if (!(pxPerSec > 0)) return { groups, grouped };
    const fitting = Math.floor((budget - LANE_GAP) / MIN_NAMED_PITCH);
    const narrow = (l: T) => (l.end - l.start) * pxPerSec < MIN_NAME_W;
    // Labels too narrow for a name reach as far as a group would, so close ones come together.
    const reach = (l: T) => (narrow(l) ? Math.max(l.end, l.start + MIN_GROUP_W / pxPerSec) : l.end);

    const split = (cluster: T[]) => {
        const crowded = cluster.length > 1
            && (cluster.some(narrow) || layoutLanes(cluster, budget, keyOf).maxLanes > fitting);
        if (!crowded) return;
        const start = cluster[0].start;
        const end = Math.max(...cluster.map((l) => l.end));
        // As many whole analysis windows per group as it takes to be wide enough.
        const lengths = cluster.map((l) => l.end - l.start).sort((a, b) => a - b);
        const window = Math.max(lengths[lengths.length >> 1], EPS);
        const size = window * Math.max(1, Math.ceil(MIN_GROUP_W / pxPerSec / window - EPS));
        const count = Math.max(1, Math.round((end - start) / size));
        const step = (end - start) / count;
        const bins: T[][] = Array.from({ length: count }, () => []);
        for (const l of cluster) {
            grouped.add(l.id);
            // In every group it covers half of, or that covers half of it.
            const half = Math.min(step, l.end - l.start) / 2 - EPS;
            const first = Math.max(0, Math.floor((l.start - start) / step - EPS));
            const last = Math.min(count - 1, Math.floor((l.end - start) / step + EPS));
            for (let i = first; i <= last; i++) {
                const from = start + i * step;
                if (Math.min(l.end, from + step) - Math.max(l.start, from) >= half) bins[i].push(l);
            }
        }
        bins.forEach((bin, i) => {
            if (!bin.length) return;
            const best = new Map<string, T>();
            for (const l of bin) {
                const known = best.get(keyOf(l));
                if (!known || conf(l) > conf(known)) best.set(keyOf(l), l);
            }
            const from = start + i * step;
            groups.push({
                start: Math.max(from, Math.min(...bin.map((l) => l.start))),
                end: Math.min(from + step, Math.max(...bin.map((l) => l.end))),
                members: [...best.values()].sort((a, b) => conf(b) - conf(a) || a.start - b.start),
            });
        });
    };

    let cluster: T[] = [];
    let end = -Infinity;
    for (const l of [...labels].sort((a, b) => a.start - b.start || b.end - a.end)) {
        if (cluster.length && l.start >= end - EPS) { split(cluster); cluster = []; end = -Infinity; }
        cluster.push(l);
        end = Math.max(end, reach(l));
    }
    if (cluster.length) split(cluster);
    return { groups, grouped };
}
