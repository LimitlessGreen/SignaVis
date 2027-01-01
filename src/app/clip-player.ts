// clip-player.ts — listen to catalog recordings outside the editor (Lite: Review tiles, large library view)
//
// One player for the whole app: starting a clip stops the one before. A passage is fetched as WAV
// excerpts of CHUNK_S seconds (Rust: catalog_clip) and played one after the other, so a night
// recording starts as fast as a one-minute clip.

/** A passage of a catalog recording (ids are per project, so the project belongs to it). */
export interface ClipRef { root: string; recordingId: number; t0: number; t1: number }
export interface ClipHandlers {
    /** Position in the recording (seconds), about once per animation frame. */
    onTime?(t: number): void;
    /** Ended by itself (`finished`), was stopped or replaced, or could not be read (`error`). Called once. */
    onEnd?(why: { finished: boolean; error?: string }): void;
}
export interface ClipPlayerOptions {
    load(clip: ClipRef): Promise<ArrayBuffer>;
    context?: () => AudioContext;
    /** Playback volume 0..1 (the editor's volume control). */
    volume?: () => number;
    /** A clip starts: other sound (the editor) stops. */
    onStart?: () => void;
}

export const CHUNK_S = 20;
const KEEP = 16;           // decoded excerpts kept (tiles: ~0.3 MB each)
const AHEAD = 2;           // excerpts sounding or waiting: the next one is ready in time, an hour is not in memory
const MAX_BOOST = 10;      // +20 dB: distant calls become audible, noise-only clips do not blare
const TARGET_PEAK = 0.7;

/** Gain that raises a quiet clip to TARGET_PEAK (never lowers, at most MAX_BOOST). */
export function boostFor(peak: number): number {
    return peak > 0 ? Math.min(MAX_BOOST, Math.max(1, TARGET_PEAK / peak)) : 1;
}

/** Excerpts that make up a passage. */
export function chunksOf(c: ClipRef, size = CHUNK_S): ClipRef[] {
    const out: ClipRef[] = [];
    for (let i = 0, a = c.t0; a < c.t1 - 1e-3; a = c.t0 + ++i * size) out.push({ ...c, t0: a, t1: Math.min(c.t1, a + size) });
    return out;
}

const keyOf = (c: ClipRef) => `${c.root}|${c.recordingId}:${c.t0.toFixed(3)}:${c.t1.toFixed(3)}`;
const peakOf = (b: AudioBuffer) => {
    const d = b.getChannelData(0);
    let p = 0;
    for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > p) p = v; }
    return p;
};

interface Span { at: number; t0: number; dur: number }
interface Playing { gen: number; h: ClipHandlers; nodes: AudioBufferSourceNode[]; spans: Span[]; raf: number }

export class ClipPlayer {
    #o: ClipPlayerOptions;
    #ctx: AudioContext | null = null;
    #cache = new Map<string, Promise<AudioBuffer>>();
    #gen = 0;
    #cur: Playing | null = null;
    #clip: ClipRef | null = null;

    constructor(o: ClipPlayerOptions) { this.#o = o; }

    /** The passage playing (or loading), else null. */
    get clip() { return this.#clip; }

    #context() { return (this.#ctx ??= this.#o.context?.() ?? new AudioContext()); }

    #buffer(c: ClipRef): Promise<AudioBuffer> {
        const k = keyOf(c);
        let p = this.#cache.get(k);
        if (p) this.#cache.delete(k);   // most recently used goes to the end
        else {
            p = this.#o.load(c).then((b) => this.#context().decodeAudioData(b));
            p.catch(() => { if (this.#cache.get(k) === p) this.#cache.delete(k); });
        }
        this.#cache.set(k, p);
        while (this.#cache.size > KEEP) this.#cache.delete(this.#cache.keys().next().value!);
        return p;
    }

    /** Fetch the start of a passage ahead (the next tile), so it plays at once. */
    preload(c: ClipRef) {
        const first = chunksOf(c)[0];
        if (first) this.#buffer(first).catch(() => { /* reported when it is played */ });
    }

    /** Play a passage; `boost` raises quiet ones. Resolves when it sounds or failed. */
    async play(c: ClipRef, h: ClipHandlers = {}, { boost = false } = {}): Promise<void> {
        this.stop();
        const chunks = chunksOf(c);
        const p: Playing = { gen: ++this.#gen, h, nodes: [], spans: [], raf: 0 };
        this.#cur = p;
        this.#clip = c;
        if (!chunks.length) { this.#end(p, { finished: true }); return; }
        this.#o.onStart?.();
        const live = () => this.#cur === p;
        const ctx = this.#context();
        const vol = ctx.createGain();
        vol.gain.value = this.#o.volume?.() ?? 1;
        vol.connect(ctx.destination);
        const fail = (e: any) => { if (live()) this.#end(p, { finished: false, error: String(e?.message ?? e) }); };
        let i = 0, at = 0, loading = false, over = false;
        /** Next excerpt, unless enough are waiting; an excerpt that has ended makes room for another. */
        const more = async (): Promise<void> => {
            if (loading || over || !live() || p.nodes.length >= AHEAD) return;
            loading = true;
            const chunk = chunks[i++];
            const buf = await this.#buffer(chunk).finally(() => { loading = false; });
            if (!live()) return;
            const n = ctx.createBufferSource();
            n.buffer = buf;
            const g = ctx.createGain();
            g.gain.value = boost ? boostFor(peakOf(buf)) : 1;
            n.connect(g); g.connect(vol);
            const start = Math.max(at, ctx.currentTime);   // late data: a gap instead of an overlap
            n.start(start);
            at = start + buf.duration;
            p.nodes.push(n);
            const span: Span = { at: start, t0: chunk.t0, dur: buf.duration };
            p.spans.push(span);
            // a short excerpt means the file ended
            const last = i === chunks.length || buf.duration < chunk.t1 - chunk.t0 - 0.1;
            over = last;
            n.onended = () => {
                if (!live()) return;
                if (last) { this.#end(p, { finished: true }); return; }
                n.disconnect(); g.disconnect();   // with them the decoded sound can go
                p.nodes = p.nodes.filter((x) => x !== n);
                if (p.spans[p.spans.length - 1] !== span) p.spans = p.spans.filter((x) => x.at > span.at);   // the playhead needs one
                void more().catch(fail);
            };
            void more().catch(fail);
        };
        try {
            if (ctx.state === 'suspended') await ctx.resume();
            await more();
        } catch (e: any) { fail(e); return; }
        if (live()) this.#tick(p);
    }

    #tick(p: Playing) {
        if (this.#cur !== p) return;
        const now = this.#ctx!.currentTime;
        const s = p.spans.filter((x) => x.at <= now).pop() ?? p.spans[0];
        if (s) p.h.onTime?.(s.t0 + Math.min(s.dur, Math.max(0, now - s.at)));
        p.raf = requestAnimationFrame(() => this.#tick(p));
    }

    #end(p: Playing, why: { finished: boolean; error?: string }) {
        if (this.#cur !== p) return;
        this.#cur = null;
        this.#clip = null;
        cancelAnimationFrame(p.raf);
        for (const n of p.nodes) { n.onended = null; try { n.stop(); } catch { /* never started */ } n.disconnect(); }
        p.h.onEnd?.(why);
    }

    stop() { if (this.#cur) this.#end(this.#cur, { finished: false }); }
}
