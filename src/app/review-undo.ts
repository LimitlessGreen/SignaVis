// review-undo.ts — decisions of this session that can be taken back (Lite: Review), newest last

export interface UndoStep {
    /** Taken back (from its toast or with Ctrl+Z). */
    done: boolean;
    /** Detections it was about. */
    ids: number[];
    /** The run they are from: with it they are gone. */
    runId: number | null;
    /** Take it back. Runs once however often it is asked for, and again only if it failed. */
    run(): Promise<void>;
    /** Only write what was there before (part of a larger step). */
    back(): Promise<void>;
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
    /** Changes that will be one step are being made. */
    #open = 0;
    constructor(o: ReviewUndoOptions) { this.#o = o; }

    /** A decision on finds of `run` was stored; `undo` writes what was there before. */
    add(ids: number[], undo: () => Promise<unknown>, runId: number | null = null): UndoStep {
        let running: Promise<void> | null = null;
        const take = async () => {
            if (step.done || !await this.#o.ready()) return;
            await step.back();
            try { await this.#o.refresh(); } catch (e) { console.warn('[review] refresh after undo', e); }
        };
        const back = async () => { if (!step.done) { await undo(); step.done = true; } };
        const step: UndoStep = { done: false, ids, runId, back, run: () => (running ??= take().finally(() => { running = null; })) };
        this.#steps.push(step);
        if (!this.#open && this.#steps.length > KEEP) this.#steps = this.#steps.slice(-KEEP);
        return step;
    }

    /** Everything `change` adds becomes one step, also what it did before it failed; `then` gets that step. */
    async together(change: () => Promise<void>, then: (step: UndoStep) => void): Promise<void> {
        const before = new Set(this.#steps);
        this.#open++;
        try { await change(); } finally {
            this.#open--;
            const parts = this.#steps.filter((s) => !before.has(s) && !s.done);
            if (parts.length) {
                this.#steps = this.#steps.filter((s) => !parts.includes(s));
                const ids = [...new Set(parts.flatMap((s) => s.ids))];
                // last first; after a failure it goes on where it stopped
                then(this.add(ids, async () => { for (const s of [...parts].reverse()) await s.back(); }, parts[0].runId));
            }
        }
    }

    /** A run was deleted: nothing of it can be taken back, and its numbers may be given to another one. */
    forgetRun(runId: number) {
        for (const s of this.#steps) if (s.runId === runId) s.done = true;
        this.#steps = this.#steps.filter((s) => !s.done);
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
