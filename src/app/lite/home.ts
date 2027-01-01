// app/lite/home.ts — start screen of SignaVis Lite
//
// Shown instead of an empty editor while no project folder and no recording is open: the ways to
// begin, what was open last, and quietly what used to be dialogs at start (beta note, setup, tips).
// Also reachable later (Project ▾ › Start screen); then Esc or ✕ returns to the work.
import { AudioLines, Bug, FolderOpen, Globe, Lightbulb, MessagesSquare, UserPen, X } from 'lucide-static';
import type { RecentItem } from '../recent-items.ts';

export type HomeAction = 'open-folder' | 'add-file' | 'add-xc' | 'setup' | 'tips' | 'report' | 'community';

export interface HomeOptions {
    version: string;
    recent(): RecentItem[];
    openRecent(item: RecentItem): void;
    act(id: HomeAction): void;
    /** Closed by the user (only possible with something to return to). */
    onClose(): void;
}

/** Name and place of a recent item: "Tropics 2019" · "/data/2019"; of a deep path only the end ("…/fieldwork/2019"). */
export function recentRow(item: RecentItem): { name: string; place: string } {
    const path = item.path.replace(/[\\/]+$/, '');
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const last = path.slice(cut + 1) || path;
    const parent = cut > 0 ? path.slice(0, cut) : '';
    const parts = parent.split(/[\\/]/);
    const place = parts.length > 4 ? `…${path[cut]}${parts.slice(-2).join(path[cut])}` : parent;
    return { name: item.kind === 'folder' ? item.name || last : last, place };
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
};

const WAYS: { id: HomeAction; icon: string; title: string; text: string; key?: string }[] = [
    { id: 'open-folder', icon: FolderOpen, title: 'Open a folder', text: 'Your recordings stay where they are. Browse them, run BirdNET over all, review species by species.' },
    { id: 'add-file', icon: AudioLines, title: 'Open one recording', text: 'Look at it, listen, label. You can also drop a file here.', key: 'Ctrl O' },
    { id: 'add-xc', icon: Globe, title: 'Xeno-canto recording', text: 'By number or link, with its annotation sets.' },
];

export class HomeScreen {
    readonly el = h('section', 'home');
    #o: HomeOptions;

    constructor(o: HomeOptions) {
        this.#o = o;
        this.el.setAttribute('aria-label', 'Start');
        this.el.hidden = true;
        this.el.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.el.querySelector('.home-close')) { e.preventDefault(); this.#o.onClose(); }
        });
    }

    show({ closable = false } = {}) {
        const box = h('div', 'home-box');
        const head = h('header', 'home-head');
        head.append(h('h1', '', 'SignaVis'), h('span', 'home-beta', `Lite ${this.#o.version} · beta`));
        if (closable) {
            const x = h('button', 'home-close');
            x.type = 'button'; x.title = 'Back (Esc)'; x.innerHTML = X;
            x.setAttribute('aria-label', 'Back');
            x.addEventListener('click', () => this.#o.onClose());
            head.appendChild(x);
        }
        const ways = h('div', 'home-ways');
        for (const w of WAYS) {
            const b = h('button', 'home-way');
            b.type = 'button';
            b.innerHTML = w.icon;
            const t = h('span');
            const title = h('b', '', w.title);
            if (w.key) title.appendChild(h('kbd', '', w.key));
            t.append(title, h('small', '', w.text));
            b.appendChild(t);
            b.addEventListener('click', () => this.#o.act(w.id));
            ways.appendChild(b);
        }
        const recent = h('div', 'home-recent');
        recent.appendChild(h('h2', '', 'Recent'));
        const items = this.#o.recent();
        items.forEach((item) => {
            const r = recentRow(item);
            const b = h('button', 'home-item');
            b.type = 'button';
            b.innerHTML = item.kind === 'folder' ? FolderOpen : AudioLines;
            b.append(h('b', '', r.name), h('small', '', r.place));
            b.title = item.path;
            b.addEventListener('click', () => this.#o.openRecent(item));
            recent.appendChild(b);
        });
        if (!items.length) recent.appendChild(h('p', 'home-none', 'Projects and recordings you open are listed here.'));
        const cols = h('div', 'home-cols');
        cols.append(ways, recent);

        const foot = h('footer', 'home-foot');
        foot.appendChild(h('span', '', 'Under active development: keep backups of your labels.'));
        for (const [id, icon, label] of [
            ['setup', UserPen, 'Author details for uploads'], ['tips', Lightbulb, 'Tips'],
            ['community', MessagesSquare, 'Community'], ['report', Bug, 'Report a problem'],
        ] as [HomeAction, string, string][]) {
            const b = h('button', 'home-link');
            b.type = 'button';
            b.innerHTML = icon;
            b.append(label);
            b.addEventListener('click', () => this.#o.act(id));
            foot.appendChild(b);
        }
        box.append(head, cols, foot);
        this.el.replaceChildren(box);
        this.el.hidden = false;
        this.el.querySelector<HTMLButtonElement>(items.length ? '.home-item' : '.home-way')?.focus({ preventScroll: true });
    }

    hide() { this.el.hidden = true; this.el.replaceChildren(); }
    get isOpen() { return !this.el.hidden; }
}
