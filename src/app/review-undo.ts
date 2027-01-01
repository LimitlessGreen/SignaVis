// review-undo.ts — decisions of this session that can be taken back (Lite: Review), newest last

export interface UndoStep {
    /** Taken back (from its toast or with Ctrl+Z). */
    done: boolean;
    /** Detections it was about. */
    ids: number[];
    /** Take it back. Runs once however often it is asked for, and again only if it failed. */
    run(): Promise<void>;
}
export interface ReviewUndoOptions {
    /** Is it safe to write now? false: the user was told why not, the step stays. */
    ready(): Promise<boolean>;
    /** Show what the catalog holds now. An error here does not bring the step back. */
    refresh(): Promise<void>;
}
const KEEP = 100;

export class ReviewUndo {
    #o: ReviewUndoOptions;
    #steps: UndoStep[] = [];
    constructor(o: ReviewUndoOptions) { this.#o = o; }

    /** A decision was stored; `undo` writes what was there before. */
    add(ids: number[], undo: () => Promise<unknown>): UndoStep {
        let running: Promise<void> | null = null;
        const take = async () => {
            if (step.done || !await this.#o.ready()) return;
            await undo();
            step.done = true;
            try { await this.#o.refresh(); } catch (e) { console.warn('[review] refresh after undo', e); }
        };
        const step: UndoStep = { done: false, ids, run: () => (running ??= take().finally(() => { running = null; })) };
        this.#steps.push(step);
        if (this.#steps.length > KEEP) this.#steps.shift();
        return step;
    }

    /** Take back the newest one still standing: its ids (none: not possible now), or null when there is none. */
    async undo(): Promise<number[] | null> {
        const step = this.#steps.filter((s) => !s.done).pop();
        this.#steps = this.#steps.filter((s) => !s.done);
        if (!step) return null;
        await step.run();   // an error leaves it in place
        return step.done ? step.ids : [];
    }
}
