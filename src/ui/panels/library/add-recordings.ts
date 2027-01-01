// ═══════════════════════════════════════════════════════════════════════
// ui/panels/library/add-recordings.ts — "Add recordings": where from?
//
// First question of every import: a folder or ZIP (SD card, hard disk, an
// export), a shared online folder (Nextcloud/WebDAV), straight from phones
// (BirdNET Live) or the group's SignaVis server. A drop zone takes the quick case. The format (AudioMoth,
// Song Meter, BirdNET Live) is recognised afterwards, not asked here.
// Mockup S2: SignaVis-lab/plans/import-sources/mockup.html.
// ═══════════════════════════════════════════════════════════════════════

import { pickFile, pickFolder } from '../../../infrastructure/tauri/catalogApi.ts';

export type AddWay = { kind: 'folder'; path?: string } | { kind: 'webdav' } | { kind: 'phones' } | { kind: 'server' };

export interface AddRecordingsOptions {
    onPick: (way: AddWay) => void;
    /** The project folder itself holds this many audio files that are not in the catalog: offered first. */
    here?: { path: string; files: number } | null;
}

export class AddRecordings {
    readonly el: HTMLElement;
    #o: AddRecordingsOptions;
    #unlisten: (() => void) | null = null;
    #disposed = false;

    constructor(o: AddRecordingsOptions) {
        this.#o = o;
        this.el = document.createElement('div');
        this.el.className = 'lib-add';
        const n = o.here?.files ?? 0;
        this.el.innerHTML = `
          ${n ? `<button class="lib-add-here" data-act="add-here">
              <span><b>${n.toLocaleString()} audio file${n === 1 ? '' : 's'} in this project folder</b>
              <span>Read ${n === 1 ? 'it' : 'them'} in to see spectrograms, run BirdNET and review. ${n === 1 ? 'It stays' : 'They stay'} where ${n === 1 ? 'it is' : 'they are'}.</span></span>
              <span class="btn btn--primary">Add ${n === 1 ? 'it' : 'them'}…</span></button>
            <p class="lib-hint">or from somewhere else</p>` : ''}
          <div class="lib-add-ways">
            <button class="lib-add-card" data-way="folder">
              <span class="lib-add-icon" aria-hidden="true">🗀</span>
              <b>From a folder or ZIP</b>
              <span>SD card, hard drive, an export someone sent you. Imported once; you can re-scan later.</span>
              <span class="lib-add-tags"><i>AudioMoth</i><i>Song Meter</i><i>BirdNET Live ZIP</i><i>any WAV/FLAC</i></span>
            </button>
            <button class="lib-add-card" data-way="webdav">
              <span class="lib-add-icon" aria-hidden="true">☁</span>
              <b>From a shared online folder</b>
              <span>Nextcloud or any WebDAV folder your team uploads to. Stays connected and fetches new sessions.</span>
              <span class="lib-add-tags"><i>Nextcloud</i><i>ownCloud</i><i>WebDAV</i></span>
            </button>
            <button class="lib-add-card" data-way="phones">
              <span class="lib-add-icon" aria-hidden="true">📱</span>
              <b>Straight from phones</b>
              <span>Phones with BirdNET Live upload to this computer while in the same Wi‑Fi. No cloud needed.</span>
              <span class="lib-add-tags"><i>BirdNET Live app</i><i>QR invite</i></span>
            </button>
            <button class="lib-add-card" data-way="server">
              <span class="lib-add-icon" aria-hidden="true">🖧</span>
              <b>From a SignaVis server</b>
              <span>A project your group keeps on its server, with what it has computed. The audio stays there.</span>
              <span class="lib-add-tags"><i>many recorders</i><i>shared results</i></span>
            </button>
          </div>
          <div class="lib-add-drop">
            <b>Drop a folder or ZIP here</b>
            <span class="lib-row">or <button class="btn btn--sm" data-act="add-folder">Choose folder…</button>
              <button class="btn btn--sm" data-act="add-zip">Choose ZIP…</button></span>
          </div>
          <p class="lib-hint">Files are referenced, not copied — unless they come from a phone, an online folder or a server.</p>`;
        this.el.addEventListener('click', (e) => void this.#onClick(e));
        void this.#listenDrop();
    }

    dispose() { this.#disposed = true; this.#unlisten?.(); this.#unlisten = null; }

    async #onClick(e: Event) {
        const t = e.target as HTMLElement;
        const card = t.closest<HTMLElement>('[data-way]');
        if (card) {
            const w = card.dataset.way as AddWay['kind'];
            this.#pick(w === 'folder' ? { kind: 'folder' } : { kind: w });
            return;
        }
        const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'add-here') this.#pick({ kind: 'folder', path: this.#o.here!.path });
        else if (act === 'add-folder') {
            const p = await pickFolder('Folder to import');
            if (p) this.#pick({ kind: 'folder', path: p });
        } else if (act === 'add-zip') {
            const p = await pickFile('BirdNET Live export or ZIP', ['zip']);
            if (p) this.#pick({ kind: 'folder', path: p });
        }
    }

    #pick(w: AddWay) { this.dispose(); this.#o.onPick(w); }

    /** Lite: the window reports dropped paths (the page only sees file names). */
    async #listenDrop() {
        try {
            const { getCurrentWebview } = await import('@tauri-apps/api/webview');
            const zone = this.el.querySelector<HTMLElement>('.lib-add-drop')!;
            const un = await getCurrentWebview().onDragDropEvent((ev) => {
                if (!this.el.isConnected) { this.dispose(); return; }
                if (!this.el.offsetParent) return;   // another space is shown: the drop is not meant for this
                const p = ev.payload;
                zone.classList.toggle('is-over', p.type === 'over' || p.type === 'enter');
                if (p.type === 'leave') zone.classList.remove('is-over');
                if (p.type === 'drop' && p.paths[0]) this.#pick({ kind: 'folder', path: p.paths[0] });
            });
            if (this.#disposed) un(); else this.#unlisten = un;
        } catch { /* not in Lite */ }
    }
}
