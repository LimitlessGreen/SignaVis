// review-logic.ts — Space "Review" (Annotate v2, mockup B5): pure parts
//
// - hit rate of a checked sample (Wilson interval) and what it suggests for its band;
// - confidence bands from the two thresholds (accept ≥ hi, by hand lo…hi, leave < lo);
// - the own labels an accept / reject writes (same shape as adoptLabels in annotation-sets.ts,
//   so the editor treats them like labels accepted there).
// See tests/review-logic.test.mjs; data access in src/ui/panels/review/review-view.ts.

import { newLabelId } from './annotation-sets.ts';

export interface Band { min: number | null; max: number | null }
export interface BandSet { accept: Band; byHand: Band; leave: Band }

export function bands(hi: number, lo: number): BandSet {
    const h = Math.max(hi, lo), l = Math.min(hi, lo);
    return { accept: { min: h, max: null }, byHand: { min: l, max: h }, leave: { min: null, max: l } };
}

export const inBand = (score: number, b: Band) => (b.min == null || score >= b.min) && (b.max == null || score < b.max);

export interface HitRate { n: number; correct: number; p: number; lo: number; hi: number; plusMinus: number }

/** Share correct in a checked sample with a 95 % Wilson interval (null for an empty sample). */
export function hitRate(correct: number, n: number): HitRate | null {
    if (!(n > 0)) return null;
    const z = 1.96, p = correct / n, z2 = z * z;
    const den = 1 + z2 / n;
    const mid = (p + z2 / (2 * n)) / den;
    const half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / den;
    const lo = Math.max(0, mid - half), hi = Math.min(1, mid + half);
    return { n, correct, p, lo, hi, plusMinus: (hi - lo) / 2 };
}

/** What the sample says about a band: accept it, check by hand, or too few checked yet. */
export function verdict(rate: HitRate | null, { minN = 20, acceptAt = 0.9 } = {}): 'accept' | 'by-hand' | 'more' {
    if (!rate || rate.n < minN) return 'more';
    return rate.p >= acceptAt && rate.lo >= acceptAt - 0.1 ? 'accept' : 'by-hand';
}

export const pct = (x: number) => `${Math.round(x * 100)} %`;

/** Detection as the Review space knows it. */
export interface ReviewDet {
    id: number; t0: number; t1: number; f0: number | null; f1: number | null; score: number;
    cls: string; runUid: string;
}

export interface LabelOpts {
    /** Display name in the label language (scientific name when unknown). */
    name: string;
    layer?: string;
    author?: string;
    /** "accepted by sample, 94 %" etc. */
    note?: string;
    now?: Date;
}

const box = (d: ReviewDet) => (d.f0 == null && d.f1 == null
    ? { fullBand: true } : { fullBand: false, freqMin: d.f0 ?? 0, freqMax: d.f1 ?? undefined });

/** Own label for an accepted detection (as adoptLabels would copy it). */
export function acceptedLabel(d: ReviewDet, o: LabelOpts) {
    return {
        id: newLabelId(), start: d.t0, end: d.t1, ...box(d),
        label: o.name, scientificName: d.cls, confidence: d.score,
        origin: 'manual', setId: 'own', layer: o.layer || 'default', readonly: false,
        author: o.author || '', createdAt: (o.now || new Date()).toISOString(),
        adoptedFrom: { id: `det:${d.id}`, setId: `run:${d.runUid}`, origin: 'BirdNET', ...(o.note ? { review: o.note } : {}) },
    };
}

/** Own absent label for a rejected detection (kept for training; hidden in "Mine" like in B4). */
export function absentLabel(d: ReviewDet, o: LabelOpts) {
    return { ...acceptedLabel(d, o), polarity: 'absent' };
}

/** Catalog row of an own label (see catalogLabels.ts toRow; detection link set). */
export function labelRow(l: any, detectionId: number) {
    return {
        uid: String(l.id), t0: l.start, t1: l.end,
        f0: l.fullBand ? null : (l.freqMin ?? null), f1: l.fullBand ? null : (l.freqMax ?? null),
        class: String(l.scientificName || l.label || ''), polarity: l.polarity === 'absent' ? 'absent' : 'present',
        source: 'accepted', layer: l.layer ?? null, annotator: l.author || null,
        runId: null, detectionId, extraJson: JSON.stringify(l),
    };
}

/** One undo step of the Review space. */
export interface ReviewUndo {
    labels: string[];                          // label uids written
    reviews: [number, string | null][];        // detection review states before
    recordings: number[];                      // recordings touched (catalog ids)
}

/** Recording start as "15 Mar 21:00" in its own clock (local offset), as on the tiles. */
export function tileTime(startMs: number | null, offsetMin: number | null, t0 = 0) {
    if (startMs == null) return '';
    const d = new Date(startMs + (offsetMin || 0) * 60_000 + t0 * 1000);
    const mon = d.toLocaleString('en', { month: 'short', timeZone: 'UTC' });
    const hh = String(d.getUTCHours()).padStart(2, '0'), mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${d.getUTCDate()} ${mon} ${hh}:${mm}`;
}

export type Decision = 'accepted' | 'rejected' | 'unsure' | 'open';
export interface CatalogLabelRow { uid: string; polarity: string; detectionId: number | null; [k: string]: unknown }

export interface DecisionPlan {
    add: [number, ReturnType<typeof labelRow>][];   // [recording id, row]
    remove: string[];
    reviews: [number, string | null][];
    /** What undoes it: rows to put back, uids to delete, reviews to restore. */
    undo: { add: [number, CatalogLabelRow][]; remove: string[]; reviews: [number, string | null][] };
}

/**
 * What a decision writes, given the labels that already point at the detections
 * (`existing`: [recording id, row]) and each detection's recording and current review.
 * accepted → one present label (an absent copy goes), review cleared;
 * rejected → an absent label (a present one goes), review 'rejected';
 * unsure → review 'unsure', labels go; open → review cleared, labels go.
 */
export function planDecision(
    dets: (ReviewDet & { recordingId: number; review: string | null })[], d: Decision,
    existing: [number, CatalogLabelRow][], opts: LabelOpts,
): DecisionPlan {
    const plan: DecisionPlan = { add: [], remove: [], reviews: [], undo: { add: [], remove: [], reviews: [] } };
    const byDet = new Map<number, [number, CatalogLabelRow][]>();
    for (const e of existing) {
        const id = e[1].detectionId;
        if (id == null) continue;
        if (!byDet.has(id)) byDet.set(id, []);
        byDet.get(id)!.push(e);
    }
    for (const det of dets) {
        const have = byDet.get(det.id) || [];
        const present = have.filter(([, r]) => r.polarity === 'present');
        const absent = have.filter(([, r]) => r.polarity === 'absent');
        const drop = (list: [number, CatalogLabelRow][]) => {
            for (const e of list) { plan.remove.push(e[1].uid); plan.undo.add.push(e); }
        };
        const review = d === 'rejected' || d === 'unsure' ? d : null;
        if ((det.review ?? null) !== review) {
            plan.reviews.push([det.id, review]);
            plan.undo.reviews.push([det.id, det.review ?? null]);
        }
        if (d === 'accepted') {
            drop(absent);
            if (!present.length) {
                const row = labelRow(acceptedLabel(det, opts), det.id);
                plan.add.push([det.recordingId, row]);
                plan.undo.remove.push(row.uid);
            }
        } else if (d === 'rejected') {
            drop(present);
            if (!absent.length) {
                const row = labelRow(absentLabel(det, opts), det.id);
                plan.add.push([det.recordingId, row]);
                plan.undo.remove.push(row.uid);
            }
        } else {
            drop(have);
        }
    }
    return plan;
}

/**
 * Labels made from finds that got the name `to` (`before`: [find, name it had]) go along: renamed in
 * place, so box, fields and everything else the user set stay. Not those the user named otherwise.
 */
export function planRename(before: [number, string][], existing: [number, CatalogLabelRow][], to: string, name: string) {
    const was = new Map(before);
    const old = existing.filter(([, r]) => r.polarity === 'present' && r.detectionId != null && r.class === was.get(r.detectionId));
    const add = old.map(([rec, r]): [number, CatalogLabelRow] => {
        let l: any = {};
        try { l = JSON.parse(String(r.extraJson)) || {}; } catch { /* only the columns then */ }
        const { commonName: _, ...rest } = l;
        return [rec, { ...r, class: to, extraJson: JSON.stringify({ ...rest, label: name, scientificName: to }) }];
    });
    const remove = old.map(([, r]) => r.uid);
    return { add, remove, undo: { add: old, remove } };
}

/** Surroundings of a call in its tile and when it is played (s on each side): a short call alone is
 * neither seen nor heard. Windows without a frequency range (BirdNET) are shown as they are. */
export function tilePad(t: { t0: number; t1: number; f1: number | null }): number {
    const dur = t.t1 - t.t0;
    if (t.f1 == null || !(dur > 0)) return 0;
    return (Math.max(Math.min(1, dur * 12), dur * 1.5) - dur) / 2;
}
/** Passage a tile shows. */
export function tileSpan(t: { t0: number; t1: number; f1: number | null }): { t0: number; t1: number } {
    const pad = tilePad(t);
    return { t0: Math.max(0, t.t0 - pad), t1: t.t1 + pad };
}

/** Highest frequency of the tile pictures: 12 kHz for windows without a range, else some room above the boxes (owls low, bats high). */
export function tileTop(tiles: { f1: number | null }[]): number {
    // a stray that reaches higher than nine of ten must not squeeze all the others
    const tops = tiles.map((t) => t.f1 ?? 0).sort((a, b) => a - b);
    const top = tops[Math.ceil(tops.length * 0.9) - 1] ?? 0;
    if (!top || tiles.some((t) => t.f1 == null)) return Math.max(12_000, top);
    return Math.max(2000, Math.ceil((top * 1.6) / 1000) * 1000);
}

/** Name of a run in lists: model and the setting that tells runs of one model apart. */
export function runLabel(r: { model: string; paramsJson: string | null }): string {
    let p: any = {};
    try { p = JSON.parse(r.paramsJson || '{}') || {}; } catch { /* plain */ }
    const min = typeof p.minConfidence === 'number' ? p.minConfidence : typeof p.minScore === 'number' ? p.minScore : null;
    const db = p.params && (typeof p.params.levelDb === 'number' ? `${p.params.levelDb} dB` : typeof p.params.snrDb === 'number' ? `${p.params.snrDb} dB` : '');
    return `${r.model.replace(/ Global.*$/, '')}${min != null ? ` ≥ ${min}` : ''}${db ? ` · ${db}` : ''}${typeof p.groups === 'number' ? ` · ${p.groups} groups` : ''}${p.set ? ' · from project' : ''}`;
}
