// app/file-replacements.ts — files that get other content while they are read

/** A read that was under way when files were replaced may bring the old content: it is done again. */
export class FileReplacements {
    #n = 0;

    /** Files were replaced. */
    note() { this.#n++; }

    async read<T>(read: () => Promise<T>): Promise<T> {
        for (;;) {
            const before = this.#n;
            const got = await read();
            if (before === this.#n) return got;
        }
    }
}
