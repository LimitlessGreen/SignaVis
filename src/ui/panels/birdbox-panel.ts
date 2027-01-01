// ═══════════════════════════════════════════════════════════════════════
// ui/panels/birdbox-panel.ts — call boxes in the Analyse tab
//
// Runs the chosen model (call-box-models.ts: BirdBox Just-Bird, or SignaVis' own
// call detector) once per recording at the lowest confidence and keeps its raw
// rows. The confidence and phrase-gap sliders re-fuse them instantly, without
// another run; each model keeps its own rows, boxes and slider settings. While detection runs, the
// windows show evenly spaced (domain/detector/pacer.ts) and finished parts of
// the recording are fused once (FusionCache).
//
// Idea and behaviour from the BirdBox tab of the BirdNET website demo
// (https://github.com/birdnet-team/birdnet-website, MIT, BirdNET-Team).
// ═══════════════════════════════════════════════════════════════════════

import type { FusedBox, FusionCache } from '../../domain/detector/fusion.ts';
import { boxUnder, type BoxUnderCache } from '../../domain/detector/boxUnder.ts';
import { Pacer } from '../../domain/detector/pacer.ts';
import { SAMPLE_RATE } from '../../domain/detector/birdboxStream.ts';
import { NearbyRows, runCovers } from '../../domain/detector/nearby.ts';
import { BIRDBOX_RAW_CONF, type BirdBoxDetector, type RawRows } from '../../infrastructure/detector/birdboxDetector.ts';
import { resampleTo } from '../../infrastructure/birdnetInference.ts';
import { selectedSamples, onChannelSelectionChange, getChannelSelection, channelSelectionKey, parseChannelSelection, labelChannel } from '../../shared/channels.ts';
import { prefs } from '../../infrastructure/storage/prefs.ts';
import { CALL_BOX_MODELS, type CallBoxModel } from './call-box-models.ts';

const MODEL_KEY = 'signavis.callboxes.model';

/** The model picked last (the first one without a choice); known before the panel is built. */
export function savedCallBoxModel(): CallBoxModel {
    const id = prefs.json<string | null>(MODEL_KEY, null);
    return CALL_BOX_MODELS.find(m => m.id === id) ?? CALL_BOX_MODELS[0];
}

export interface BirdBoxPanelOptions {
    confInput: HTMLInputElement;
    confVal: HTMLElement;
    gapInput: HTMLInputElement;
    gapVal: HTMLElement;
    runBtn: HTMLButtonElement;
    progressWrap: HTMLElement;
    progressBar: HTMLElement;
    statusEl: HTMLElement;
    /** Model picker: buttons with data-value = CallBoxModel.id. */
    modelSeg?: HTMLElement | null;
    /** Another model was picked (also called for the restored one). */
    onModel?: (model: CallBoxModel) => void;
    getAudioBuffer: () => AudioBuffer | null | undefined;
    getRecordingId: () => string | null;
    getAuthor?: () => string;
    /** Replace this recording's labels of `model`; `running` while detection is in progress. */
    onBoxes: (recordingId: string | null, labels: object[], info: { running: boolean; model: CallBoxModel }) => void;
}

/**
 * `stopped`: Stop ended the run, its rows reach only raw.analyzedTo.
 * `channels`: channel selection the run analysed; Snap ignores runs on another selection.
 */
interface Result { raw: RawRows; cache: FusionCache; stopped?: boolean; channels: string }

/** One model's detector (created on first use), results and settings. */
class ModelRun {
    readonly results = new Map<string, Result>();
    readonly snapCache: BoxUnderCache = new Map();
    readonly nearby: NearbyRows<AudioBuffer>;
    conf: number;
    gap: number;
    private made: BirdBoxDetector | null = null;

    constructor(readonly model: CallBoxModel) {
        const p = prefs.json<any>(model.prefsKey, null);
        this.conf = Number.isFinite(p?.conf) ? p.conf : model.defaultConf;
        this.gap = Number.isFinite(p?.gap) ? p.gap : model.defaultGap;
        this.nearby = new NearbyRows<AudioBuffer>({
            prepare: buf => resampleTo(mono(buf), buf.sampleRate, SAMPLE_RATE),
            detect: (pcm, from, to) => this.detector.detect(pcm, { to }, from),
            windows: model.near,
        });
    }

    get detector(): BirdBoxDetector { return this.made ??= this.model.create(); }
    save(): void { prefs.setJson(this.model.prefsKey, { conf: this.conf, gap: this.gap }); }
    dispose(): void { this.made?.dispose(); }
}

export class BirdBoxPanel {
    private readonly o: BirdBoxPanelOptions;
    private readonly models = CALL_BOX_MODELS.map(m => new ModelRun(m));
    /** The picked model; it changes only while nothing runs. */
    private m = this.models[0];
    private abort: AbortController | null = null;
    private pacer: Pacer<RawRows> | null = null;
    private runningId: string | null = null;
    /** Snap rows were detected on the previously selected channel(s). */
    private readonly offChannel = onChannelSelectionChange(() => this.models.forEach(m => m.nearby.forgetAll()));

    constructor(opts: BirdBoxPanelOptions) {
        this.o = opts;
        const saved = savedCallBoxModel();
        this.m = this.models.find(m => m.model === saved) ?? this.m;
        this.showModel();
        const onSlider = () => {
            const conf = parseFloat(opts.confInput.value), gap = parseFloat(opts.gapInput.value);
            this.m.conf = conf || this.m.model.defaultConf;
            this.m.gap = Math.max(0, gap || 0);
            this.showValues();
            this.m.save();
            this.refuse();
        };
        opts.modelSeg?.addEventListener('click', e => {
            const id = (e.target as Element).closest<HTMLElement>('.seg-btn[data-value]')?.dataset.value;
            if (id) this.pick(id);
        });
        opts.modelSeg?.addEventListener('keydown', e => {
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (!step) return;
            e.preventDefault();
            this.pick(this.models[(this.models.indexOf(this.m) + step + this.models.length) % this.models.length].model.id);
            opts.modelSeg!.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
        });
        opts.confInput.addEventListener('input', onSlider);
        opts.gapInput.addEventListener('input', onSlider);
        opts.runBtn.addEventListener('click', () => (this.abort ? this.stop() : this.run()));
    }

    get conf(): number { return this.m.conf; }
    get gap(): number { return this.m.gap; }
    get running(): boolean { return !!this.abort; }
    /** The picked model. */
    get model(): CallBoxModel { return this.m.model; }

    /** Pick a model (CallBoxModel.id); ignored while a run is going. Boxes of both models stay. */
    pick(id: string): void {
        const m = this.models.find(x => x.model.id === id);
        if (!m || m === this.m || this.abort) return;
        this.m = m;
        prefs.setJson(MODEL_KEY, id);
        this.status('');
        this.showModel();
    }

    /** Detection results of a recording (e.g. after switching back to it). */
    hasResult(recordingId: string | null): boolean { return this.m.results.has(key(recordingId)); }

    /**
     * The most confident box under a point at confidence `conf` (Snap to call), fused with the
     * panel's gap setting. `weaker`: none at `conf`, but one at the lowest confidence.
     * Null without rows for the recording at that point (neither a run nor detectNear).
     */
    boxAt(recordingId: string | null, time: number, freq: number, conf: number): { box: { start: number; end: number; freqMin: number; freqMax: number } | null; weaker: boolean } | null {
        const res = this.covering(recordingId, time), m = this.m;
        const near = res ? null : m.nearby.at(key(recordingId), time);
        const raw = res?.raw ?? near?.raw;
        if (!raw) return null;
        const { box, weaker } = boxUnder(raw.data, raw.rows, time, freq,
            { conf, gap: m.gap, minConf: BIRDBOX_RAW_CONF, cache: near?.cache ?? m.snapCache, fuse: (c, cache) => m.model.fuse(raw, c, m.gap, cache) });
        return { box: box && { start: box.t0, end: box.t1, freqMin: box.flo, freqMax: box.fhi }, weaker };
    }

    /**
     * The model on the few seconds around `time` only (Snap on a recording without a run):
     * the windows there plus the 60 s of audio their noise floor needs, so the rows equal
     * the whole run's. Nothing is shown as boxes; boxAt reads them. False if nothing ran.
     */
    detectNear(recordingId: string | null, time: number): Promise<boolean> {
        const buf = this.o.getAudioBuffer();
        if (!buf || this.covering(recordingId, time)) return Promise.resolve(false);
        return this.m.nearby.detect(key(recordingId), buf, time);
    }

    /** The run's result if its rows reach the seconds around `time` (a stopped run may not). */
    private covering(recordingId: string | null, time: number): Result | null {
        const res = this.m.results.get(key(recordingId));
        return res && res.channels === channelSelectionKey(getChannelSelection())
            && runCovers(res.raw, !!res.stopped, time) ? res : null;
    }

    /** Fuse the active recording's rows again with the slider settings. */
    refuse(): void {
        const id = this.o.getRecordingId(), res = this.m.results.get(key(id));
        if (res) this.emit(this.m, id, res, !res.raw.done);
    }

    /** Detect call boxes on the open recording; does nothing while a run is going. */
    async run(): Promise<void> {
        if (this.abort) return;
        const audioBuffer = this.o.getAudioBuffer();
        if (!audioBuffer) { this.status('No audio loaded.'); return; }
        const id = this.o.getRecordingId();
        const m = this.m, abort = this.abort = new AbortController();
        this.showModel();   // the picker is locked while a run is going
        this.runningId = id;
        this.o.runBtn.textContent = '■ Stop';
        this.o.progressWrap.style.display = '';
        this.progress(0);
        let stoppedRun: (() => void) | null = null;   // keeps the rows received before Stop
        try {
            this.status(`Loading ${m.model.origin} model…`);
            await m.detector.load();
            this.status('Preparing audio (32 kHz)…');
            const channels = channelSelectionKey(getChannelSelection());
            const pcm = await resampleTo(mono(audioBuffer), audioBuffer.sampleRate, SAMPLE_RATE);
            if (abort.signal.aborted) return;
            const duration = pcm.length / SAMPLE_RATE;
            const res: Result = { raw: { data: new Float32Array(0), rows: 0, next: 0, analyzedTo: 0, done: false }, cache: {}, channels };
            m.results.set(key(id), res);
            const current = () => m.results.get(key(id)) === res;   // false once forgotten
            this.status('Detecting calls…');
            // Rows received so far; the pacer shows them a little later (res.raw)
            let latest = res.raw;
            stoppedRun = () => {
                if (!current()) return;
                res.raw = { ...latest, done: true };
                res.stopped = true;
                this.emit(m, id, res, false);
            };
            const pacer = this.pacer = new Pacer<RawRows>(raw => {
                if (abort.signal.aborted || !current()) return;
                res.raw = raw;
                this.progress(Math.min(100, (raw.analyzedTo / duration) * 100));
                this.emit(m, id, res, true);
            });
            const t0 = performance.now();
            const final = await m.detector.detect(pcm, {
                signal: abort.signal,
                // The rows view grows in place: hand the pacer a copy of the snapshot's bounds
                onRows: raw => { latest = { ...raw }; pacer.push(latest); },
            });
            latest = final;
            await untilAborted(pacer.finish(), abort.signal);   // Stop also ends the drain
            if (!current()) return;
            res.raw = final;
            this.progress(100);
            const boxes = this.emit(m, id, res, false);
            const secs = ((performance.now() - t0) / 1000).toFixed(1);
            this.status(`Done — ${boxes} call box${boxes === 1 ? '' : 'es'} (${secs} s). Sliders update without a new run.`);
        } catch (err) {
            if ((err as Error)?.name === 'AbortError') {
                stoppedRun?.();
                this.status('Stopped — boxes so far are kept.');
            } else {
                this.status(`Error: ${(err as Error)?.message || String(err)}`);
                m.dispose();
            }
        } finally {
            this.pacer?.stop();
            this.pacer = null;
            this.abort = null;
            this.runningId = null;
            this.o.runBtn.textContent = '▶ Detect calls';
            this.showModel();
            setTimeout(() => { if (!this.abort) this.o.progressWrap.style.display = 'none'; }, 600);
        }
    }

    stop(): void { this.abort?.abort(); }

    /**
     * Forget a recording's rows (its labels were removed), of the model with this label
     * origin or of all; a run on it stops without emitting.
     */
    forget(recordingId: string | null, origin?: string): void {
        for (const m of this.of(origin)) {
            m.results.delete(key(recordingId));
            m.nearby.forget(key(recordingId));
            if (m === this.m && this.runningId === recordingId) this.stop();
        }
    }

    /** Forget all rows (a model's set was deleted, or the session was reset). */
    forgetAll(origin?: string): void {
        for (const m of this.of(origin)) {
            m.results.clear();
            m.nearby.forgetAll();
            if (m === this.m) this.stop();
        }
    }

    dispose(): void { this.offChannel(); this.forgetAll(); this.models.forEach(m => m.dispose()); }

    // ── internals ─────────────────────────────────────────────────────

    private of(origin?: string): ModelRun[] { return this.models.filter(m => !origin || m.model.origin === origin); }

    private emit(m: ModelRun, id: string | null, res: Result, running: boolean): number {
        const boxes = m.model.fuse(res.raw, m.conf, m.gap, res.cache);
        // The channel the run analysed, not the one shown now
        const channel = labelChannel(this.o.getAudioBuffer(), parseChannelSelection(res.channels));
        this.o.onBoxes(id, boxes.map((b, i) => this.toLabel(m.model, id, b, i, channel)), { running, model: m.model });
        return boxes.length;
    }

    private toLabel(model: CallBoxModel, id: string | null, b: FusedBox, i: number, channel?: number) {
        const author = String(this.o.getAuthor?.() ?? '').trim();
        return {
            id: `${model.idPrefix}_${key(id)}_${i}`,
            start: b.t0,
            end: b.t1,
            freqMin: b.flo,
            freqMax: b.fhi,
            label: 'Bird',
            color: model.color,
            confidence: b.max,
            origin: model.origin,
            author,
            aiSuggested: { model: model.origin, version: model.tag, confidence: b.max, avgConfidence: b.avg, rawBoxes: b.n },
            ...(channel !== undefined ? { channel } : {}),
        };
    }

    private showValues(): void {
        this.o.confVal.textContent = this.conf.toFixed(2);
        this.o.gapVal.textContent = this.gap === 0 ? 'calls' : `${this.gap.toFixed(2)} s`;
    }

    private status(msg: string): void { this.o.statusEl.textContent = msg; }
    private progress(pct: number): void { this.o.progressBar.style.width = `${pct}%`; }

    private shown: ModelRun | null = null;
    /** Picker and sliders of the picked model; the picker is locked during a run. */
    private showModel(): void {
        for (const b of this.o.modelSeg?.querySelectorAll<HTMLButtonElement>('.seg-btn[data-value]') ?? []) {
            const on = b.dataset.value === this.m.model.id;
            b.classList.toggle('active', on);
            b.setAttribute('aria-checked', String(on));
            b.tabIndex = on ? 0 : -1;
            b.disabled = !!this.abort && !on;
        }
        this.o.confInput.value = String(this.m.conf);
        this.o.gapInput.value = String(this.m.gap);
        this.showValues();
        if (this.shown !== this.m) { this.shown = this.m; this.o.onModel?.(this.m.model); }
    }
}

const key = (id: string | null) => id ?? '_';

/** `promise`, or an AbortError as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new DOMException('Detection cancelled', 'AbortError'));
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Detection cancelled', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(v => { signal.removeEventListener('abort', onAbort); resolve(v); },
            e => { signal.removeEventListener('abort', onAbort); reject(e); });
    });
}

/** Samples of the selected channel(s). */
function mono(buf: AudioBuffer): Float32Array {
    return selectedSamples(buf);
}
