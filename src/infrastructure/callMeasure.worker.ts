// callMeasure.worker.ts — Raven-style measurements off the main thread (app/callMeasureComputer.ts).
//   { id, samples, sampleRate, offset, sel, params } → { id, r: { m, curves } | null } or { id, error }
// `samples` is a slice of the channel starting at `offset` seconds; times come back in file time.
import { analyzeCall } from '../domain/callMeasurements.ts';
import { shiftCurves, shiftMeasure } from '../app/callMeasureComputer.ts';

self.onmessage = (e: MessageEvent) => {
    const { id, samples, sampleRate, offset, sel, params } = e.data;
    try {
        const r = analyzeCall(samples, sampleRate, { ...sel, start: sel.start - offset, end: sel.end - offset }, params);
        (self as any).postMessage({ id, r: r && { m: shiftMeasure(r.m, offset), curves: shiftCurves(r.curves, offset) } });
    } catch (err: any) {
        (self as any).postMessage({ id, error: String(err?.message || err) });
    }
};
