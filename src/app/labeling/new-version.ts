// app/labeling/new-version.ts — "new version available" hint for a page that outlived a deployment
//
// Each deployment removes the previous build's files. A tab still running that build cannot load
// the parts it fetches on demand any more (the spectrogram engine among them). After a failed
// load the page compares its own version with the deployed one and offers to reload.

/** Version of the deployed site, or null (offline, no version.json, unreadable). */
export async function deployedVersion(url: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
    try {
        const res = await fetchFn(url, { cache: 'no-store' });
        if (!res.ok) return null;
        const v = (await res.json())?.version;
        return typeof v === 'string' && v ? v : null;
    } catch {
        return null;
    }
}

/** Whether a project read back from storage holds the labels and settings that were to be saved. */
export function sameSavedContent(wanted: any, stored: any): boolean {
    const content = (p: any) => JSON.stringify([p?.labels, p?.annotations, p?.settings]);
    return !!stored && content(stored) === content(wanted);
}

export interface NewVersionOptions {
    /** Version this page was built as; 'dev' never matches a deployment and is not checked. */
    running: string;
    versionUrl: string;
    banner: HTMLElement;
    text: HTMLElement;
    reloadBtn: HTMLButtonElement;
    laterBtn: HTMLButtonElement;
    /** Saves the project; resolves false if changes could not be saved. */
    save: () => Promise<boolean>;
    reload: () => void;
    fetchFn?: typeof fetch;
}

/** Returns the check to run after a failed load; it shows the banner only if another version is deployed. */
export function initNewVersionHint(o: NewVersionOptions): () => Promise<boolean> {
    let running: Promise<boolean> | null = null;
    let saveFailed = false;
    let later = false;   // "Later" also stops a reload that still waits for the save

    o.laterBtn.onclick = () => { later = true; o.banner.hidden = true; };
    o.reloadBtn.onclick = async () => {
        if (!saveFailed) {
            o.reloadBtn.disabled = true;
            later = false;
            const saved = await o.save().catch(() => false);
            o.reloadBtn.disabled = false;
            if (later) return;
            if (!saved) {
                saveFailed = true;
                o.text.textContent = 'Your latest changes could not be saved. Export your labels before reloading.';
                o.reloadBtn.textContent = 'Reload anyway';
                return;
            }
        }
        o.reload();
    };

    const check = async () => {
        if (o.running === 'dev') return false;
        const deployed = await deployedVersion(o.versionUrl, o.fetchFn);
        if (!deployed || deployed === o.running) return false;
        saveFailed = false;
        o.text.textContent = 'A new version of SignaVis is available. Reload the page to continue; your project is saved first.';
        o.reloadBtn.textContent = 'Reload';
        o.banner.hidden = false;
        return true;
    };
    // One failed load reports several errors: they share a check.
    return () => (running ??= check().finally(() => { running = null; }));
}
