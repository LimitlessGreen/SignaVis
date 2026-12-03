// ═══════════════════════════════════════════════════════════════════════
// app/callMeasureComputer.ts — measures labels (domain/callMeasurements.ts)
//
// Debounced per label like SnrComputer; the box is cut from the label's
// channel (mix when it has none) (with one window of margin) and measured in a worker. Where
// workers are unavailable (Node tests) it measures in place.
// The result goes to onResult(id, StoredMeasure | null).
// ═══════════════════════════════════════════════════════════════════════

import { DEFAULT_MEASURE_PARAMS, analyzeCall, measureKey, shiftCurves, shiftMeasure, toStoredMeasure, type CallMeasurements, type MeasureCurves, type MeasureParams, type StoredMeasure } from '../domain/callMeasurements.ts';
import { selectedSamples, validLabelChannel } from '../shared/channels.ts';

export { shiftCurves, shiftMeasure } from '../domain/callMeasurements.ts';

let _ctor: any;
async function workerCtor() {
    if (_ctor !== undefined) return _ctor;
    try { _ctor = (await import('../infrastructure/callMeasure.worker.ts?worker&inline')).default; } catch { _ctor = null; }
    return _ctor;
}

/** Stored values (null: nothing measurable) and the curves behind them (for the analysis view). */
type OnResult = (id: string, m: StoredMeasure | null, curves: MeasureCurves | null) => void;
type Result = { m: CallMeasurements; curves: MeasureCurves } | null;

export class CallMeasureComputer {
    private timers = new Map<string, ReturnType<typeof setTimeout>>();
    private pending = new Map<string, string>();   // id → box key in flight
    private worker: Worker | null = null;
    private onResult: OnResult | null = null;
    params: MeasureParams = DEFAULT_MEASURE_PARAMS;

    setOnResult(cb: OnResult) { this.onResult = cb; }

    /** True while a label's measurement is queued or running. */
    isPending(id: string) { return this.timers.has(id) || this.pending.has(id); }

    request(label: any, audioBuffer: any, delayMs = 300) {
        if (!label?.id || !audioBuffer) return;
        clearTimeout(this.timers.get(label.id));
        this.timers.set(label.id, setTimeout(() => {
            this.timers.delete(label.id);
            void this.compute({ ...label }, audioBuffer);
        }, delayMs));
    }

    invalidate(id: string) {
        clearTimeout(this.timers.get(id));
        this.timers.delete(id);
        this.pending.delete(id);
    }

    dispose() {
        for (const t of this.timers.values()) clearTimeout(t);
        this.timers.clear();
        this.pending.clear();
        this.worker?.terminate();
        this.worker = null;
    }

    private async compute(label: any, audioBuffer: any) {
        const { id } = label;
        const start = Math.min(label.start, label.end), end = Math.max(label.start, label.end);
        if (!Number.isFinite(start) || !(end > start)) return;
        const sr = audioBuffer.sampleRate;
        // The label's own channel; labels without one were made on all channels → mix.
        // Independent of the channel shown, so values match measureKey() (which holds the channel).
        const ch = validLabelChannel(label.channel);
        const channel = selectedSamples(audioBuffer, ch === undefined ? { mode: 'mix' } : { mode: 'single', channel: ch });
        const pad = this.params.fftSize;
        const i0 = Math.max(0, Math.floor(start * sr) - pad);
        const i1 = Math.min(channel.length, Math.ceil(end * sr) + pad);
        const samples = channel.slice(i0, i1);
        const offset = i0 / sr;
        const sel = { start, end, freqMin: label.freqMin, freqMax: label.freqMax };
        const box = measureKey(label);
        this.pending.set(id, box);
        const done = (r: Result) => {
            if (this.pending.get(id) !== box) return;   // invalidated or re-requested meanwhile
            this.pending.delete(id);
            this.onResult?.(id, r ? toStoredMeasure(r.m, this.params, box) : null, r?.curves ?? null);
        };

        // In place: no worker (Node), worker failed to start or crashed. Errors settle as "nothing measured".
        const inPlace = () => {
            try {
                const r = analyzeCall(samples, sr, { ...sel, start: start - offset, end: end - offset }, this.params);
                done(r && { m: shiftMeasure(r.m, offset), curves: shiftCurves(r.curves, offset) });
            } catch (err) {
                console.warn('[CallMeasureComputer]', err);
                done(null);
            }
        };
        const Ctor = this.workerBroken ? null : (this.workerCtorOverride !== undefined ? this.workerCtorOverride : await workerCtor());
        const worker = Ctor ? this.ensureWorker(Ctor) : null;
        if (!worker) { inPlace(); return; }
        // the worker gets a copy: `samples` stays usable for the fallback
        const rid = `${id}#${++this.seq}`;
        this.callbacks.set(rid, { done, fallback: inPlace });
        try {
            worker.postMessage({ id: rid, samples: samples.slice(), sampleRate: sr, offset, sel, params: this.params });
        } catch (err) {
            this.callbacks.delete(rid);
            console.warn('[CallMeasureComputer] worker dispatch failed', err);
            inPlace();
        }
    }

    /** Test hook: worker constructor (null = none). */
    workerCtorOverride: any = undefined;
    private workerBroken = false;

    private ensureWorker(Ctor: any): Worker | null {
        if (this.worker) return this.worker;
        try {
            const w = new Ctor() as Worker;
            w.onmessage = (e: MessageEvent) => {
                const { id: rid, r, error } = e.data;
                const cb = this.callbacks.get(rid);
                this.callbacks.delete(rid);
                if (error) console.warn('[CallMeasureComputer]', error);
                cb?.done(error ? null : r);
            };
            // Startup/load failure or crash: settle everything in flight in place, stop using workers.
            w.onerror = (ev: any) => {
                ev?.preventDefault?.();
                console.warn('[CallMeasureComputer] worker failed, measuring in place', ev?.message ?? ev);
                this.failWorker();
            };
            this.worker = w;
            return w;
        } catch (err) {
            console.warn('[CallMeasureComputer] worker start failed, measuring in place', err);
            this.workerBroken = true;
            return null;
        }
    }

    private failWorker() {
        this.workerBroken = true;
        try { this.worker?.terminate(); } catch { /* gone */ }
        this.worker = null;
        const cbs = [...this.callbacks.values()];
        this.callbacks.clear();
        for (const cb of cbs) cb.fallback();
    }

    private seq = 0;
    private callbacks = new Map<string, { done: (r: Result) => void; fallback: () => void }>();
}
