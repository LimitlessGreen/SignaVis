// ═══════════════════════════════════════════════════════════════════════
// app/lite/looks.ts — grouping similar calls and naming calls by labels
//
// Settings and texts around the tasks "group" and "name" (src-tauri-lite
// looks.rs). The numbers in the texts were measured on 16 000 hand-marked
// calls of 48 species (SignaVis-lab, experiments/2026-12-23-call-groups).
// Pure.
// ═══════════════════════════════════════════════════════════════════════

import type { Call } from './calls-analysis.ts';

export interface Cut { id: string; label: string; cut: number; hint: string }
export const CUTS: Cut[] = [
    { id: 'strict', label: 'Strict', cut: 0.5, hint: 'Only calls that are nearly the same. Many small groups, few strays, more calls left over.' },
    { id: 'normal', label: 'Normal', cut: 0.65, hint: 'Good start: in our test 9 of 10 calls of a group were of one species.' },
    { id: 'loose', label: 'Loose', cut: 0.8, hint: 'Fewer, larger groups and hardly a call left over, but more strays to sort out.' },
];

export interface GroupChoice { cut: number; minSize: number }
export interface NameChoice { minScore: number }

/** Smallest group as typed → what the task takes. */
export const cleanMinSize = (v: string | number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(1000, Math.max(2, n)) : 3; };

/** Share of the calls that have a frequency range; without one a call cannot be told from what sounds beside it. */
export const rangeShare = (calls: Pick<Call, 'f1'>[]) => (calls.length ? calls.filter((c) => c.f1 != null && c.f1 > 0).length / calls.length : 1);
/** Warning when most calls are windows of time only (BirdNET), null when all is well. */
export const rangeWarning = (share: number): string | null => (share >= 0.5 ? null
    : 'Most of these calls have no frequency range (BirdNET marks windows of 3 s). What else sounds in the window gets in the way, and the result will be poor. Run a detector on the view first (Analyse › Detectors) and use its finds.');

export interface Teacher { cls: string; n: number; recordings: number }
/** Own labels as examples: per class how many there are, in how many recordings; most first. */
export function teachers(labels: Pick<Call, 'class' | 'recordingId'>[]): Teacher[] {
    const by = new Map<string, { n: number; rec: Set<number> }>();
    for (const l of labels) {
        let t = by.get(l.class);
        if (!t) by.set(l.class, t = { n: 0, rec: new Set() });
        t.n++; t.rec.add(l.recordingId);
    }
    return [...by].map(([cls, t]) => ({ cls, n: t.n, recordings: t.rec.size })).sort((a, b) => b.n - a.n || a.cls.localeCompare(b.cls));
}

export interface CheckRow { cls: string; n: number; right: number }
export interface RunCheck { rows: CheckRow[]; n: number; right: number }
/** How the labels named each other, from the parameters of a run made by task "name"; null for other runs. */
export function runCheck(paramsJson: string | null): RunCheck | null {
    try {
        const list = JSON.parse(paramsJson || '{}')?.check;
        if (!Array.isArray(list)) return null;
        const rows = list.filter((x: any) => Array.isArray(x) && typeof x[0] === 'string' && x[1] > 0).map(([cls, n, right]: [string, number, number]) => ({ cls, n, right }));
        return { rows, n: rows.reduce((s, r) => s + r.n, 0), right: rows.reduce((s, r) => s + r.right, 0) };
    } catch { return null; }
}

/** Classes of a run can be named and joined, except those a species model gave. */
export const canName = (kind: string) => kind !== 'inference';
export const UNGROUPED = 'Not grouped';
/** A name the task gave ("Group 03 · 4.1 kHz · 0.3 s"), not a person. */
export const isGroupName = (cls: string) => /^Group \d+ · /.test(cls) || cls === UNGROUPED;
