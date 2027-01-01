// finds-overlay.ts — boxes of a detector over the spectrogram (not labels: nothing is stored)

export interface FindBox { t0: number; t1: number; f0: number; f1: number; score: number }

export class FindsOverlay {
    #el = document.createElement('div');
    #raf = 0;
    #key = '';
    #coords: unknown = null;
    #boxes: FindBox[] = [];
    #player: any;

    constructor(player: any) { this.#player = player; this.#el.className = 'finds-layer'; this.#el.setAttribute('aria-hidden', 'true'); }

    show(boxes: FindBox[]) {
        this.#boxes = boxes;
        this.#key = '';
        cancelAnimationFrame(this.#raf);
        if (!boxes.length) { this.#el.remove(); return; }
        const tick = () => { this.#place(); this.#raf = requestAnimationFrame(tick); };
        tick();
    }

    /** Boxes follow zoom, scroll and frequency range; only the visible ones are in the page. */
    #place() {
        const st = this.#player?._state, c = st?.coords, w = st?.d?.canvasWrapper as HTMLElement | null;
        if (!c || !w || !w.clientWidth) return;
        // the player makes new coordinates whenever zoom, size or the frequency axis change
        const key = `${st.pixelsPerSecond}|${w.scrollLeft}|${w.clientWidth}`;
        if (c === this.#coords && key === this.#key && this.#el.isConnected) return;
        this.#key = key; this.#coords = c;
        if (this.#el.parentElement !== w) w.append(this.#el);
        const a = w.scrollLeft - 50, b = w.scrollLeft + w.clientWidth + 50, H = c.canvasHeight;
        this.#el.replaceChildren(...this.#boxes.flatMap((f) => {
            const l = c.timeToScrollX(f.t0), r = c.timeToScrollX(f.t1);
            if (r < a || l > b) return [];
            const top = Math.max(0, c.frequencyToPixelY(f.f1)), bottom = Math.min(H, c.frequencyToPixelY(f.f0));
            if (!(bottom > top)) return [];
            const e = document.createElement('i');
            Object.assign(e.style, { left: `${l}px`, width: `${Math.max(2, r - l)}px`, top: `${top}px`, height: `${bottom - top}px`, opacity: String(0.45 + 0.55 * Math.min(1, f.score)) });
            return [e];
        }).slice(0, 2000));
    }
}
