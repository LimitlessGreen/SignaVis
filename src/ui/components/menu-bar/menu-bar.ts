// ═══════════════════════════════════════════════════════════════════════
// ui/components/menu-bar/menu-bar.ts — a menu bar drawn by the app
//
// The same on every platform (WebKitGTK, WebView2, WKWebView). Click opens a
// menu; while one is open, moving over the bar or ← / → changes it. F10 or Alt
// puts the focus on the bar, Alt + first letter opens that menu.
// The menus are built when they open, so they show the state of that moment.
// ═══════════════════════════════════════════════════════════════════════

import { closeContextMenu, showContextMenu } from '../context-menu/context-menu.ts';
import type { MenuEntry } from '../../../app/lite/top-menus.ts';

export interface MenuBarOptions {
    titles: { id: string; label: string }[];
    entries: (id: string) => MenuEntry[];
    run: (id: string) => void;
    mac?: boolean;
}

/** "Ctrl Shift O" as the platform writes it. */
export function keyHint(hint: string | undefined, mac: boolean): string | undefined {
    if (!mac || !hint) return hint;
    return hint.replace(/\bCtrl ?/, '⌘').replace(/\bShift (?=\S)/, '⇧').replace(/\bAlt ?/, '⌥');
}

export class MenuBar {
    readonly el: HTMLElement;
    #o: MenuBarOptions;
    #buttons: HTMLButtonElement[] = [];
    #open = -1;
    #switching = false;
    #back: HTMLElement | null = null;   // had the focus before the bar

    constructor(o: MenuBarOptions) {
        this.#o = o;
        this.el = document.createElement('div');
        this.el.className = 'menu-bar';
        this.el.setAttribute('role', 'menubar');
        this.el.setAttribute('aria-label', 'Main menu');
        this.el.dataset.awOwnKeys = '';   // the player's keys do not run while the bar has the focus
        o.titles.forEach((t, i) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'menu-bar-item';
            b.setAttribute('role', 'menuitem');
            b.setAttribute('aria-haspopup', 'menu');
            b.setAttribute('aria-expanded', 'false');
            b.tabIndex = i ? -1 : 0;
            b.dataset.menu = t.id;
            b.innerHTML = '<u></u><span></span>';
            b.querySelector('u')!.textContent = t.label[0];
            b.querySelector('span')!.textContent = t.label.slice(1);
            b.addEventListener('pointerdown', (e) => {
                if (e.button) return;
                e.preventDefault();   // the editor keeps the focus
                if (this.#open === i) closeContextMenu(); else this.open(i);
            });
            b.addEventListener('click', (e) => { if (e.detail === 0) this.open(i, true); });   // Enter, Space, assistive tools
            b.addEventListener('pointerenter', () => { if (this.#open >= 0 && this.#open !== i) this.open(i); });
            this.el.appendChild(b);
            this.#buttons.push(b);
        });
        this.el.addEventListener('keydown', (e) => this.#onKey(e));
        if (!o.mac) this.#mnemonics();
    }

    get isOpen(): boolean { return this.#open >= 0; }

    open(i: number, focusFirst = false) {
        const b = this.#buttons[i];
        const t = this.#o.titles[i];
        if (!b || !t) return;
        if (this.#open < 0) this.#rememberFocus();
        this.#switching = true;
        closeContextMenu();
        this.#switching = false;
        this.#open = i;
        this.el.classList.remove('has-keys');
        this.#buttons.forEach((x, j) => {
            x.classList.toggle('is-open', j === i);
            x.setAttribute('aria-expanded', String(j === i));
            x.tabIndex = j === i ? 0 : -1;
        });
        const r = b.getBoundingClientRect();
        showContextMenu({
            x: r.left, y: r.bottom, items: this.#items(this.#o.entries(t.id)),
            className: 'ctx-menu--bar', owner: this.el, focusFirst,
            onEdge: (dir: number) => this.open((i + dir + this.#buttons.length) % this.#buttons.length, true),
            onClose: () => this.#closed(i),
        });
    }

    #items(entries: MenuEntry[]): any[] {
        return entries.map((e) => ({
            ...e,
            hint: keyHint(e.hint, !!this.#o.mac),
            ...(e.submenu ? { submenu: this.#items(e.submenu) } : e.id ? { action: () => this.#o.run(e.id!) } : {}),
        }));
    }

    #closed(i: number) {
        if (this.#switching || this.#open !== i) return;
        this.#open = -1;
        for (const b of this.#buttons) { b.classList.remove('is-open'); b.setAttribute('aria-expanded', 'false'); }
        this.#restoreFocus();
    }

    #rememberFocus() {
        const a = document.activeElement as HTMLElement | null;
        if (a && !this.el.contains(a)) this.#back = a === document.body ? null : a;
    }

    #restoreFocus() {
        this.el.classList.remove('has-keys');
        const a = document.activeElement as HTMLElement | null;
        if (a && a !== document.body && !this.el.contains(a) && !a.closest('.ctx-menu')) return;
        if (this.#back?.isConnected) this.#back.focus({ preventScroll: true }); else a?.blur?.();
        this.#back = null;
    }

    #focus(i: number) {
        const n = this.#buttons.length;
        this.#buttons[(i + n) % n].focus();
    }

    #onKey(e: KeyboardEvent) {
        const i = this.#buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (i < 0) return;
        if (e.key === 'ArrowRight') this.#focus(i + 1);
        else if (e.key === 'ArrowLeft') this.#focus(i - 1);
        else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') this.open(i, true);
        else if (e.key === 'Escape') this.#restoreFocus();
        else return;
        e.preventDefault();
        e.stopPropagation();
    }

    /** Alt or F10: focus on the bar and back; Alt + letter: that menu. */
    #mnemonics() {
        let alone = false;
        const toggle = () => {
            if (this.el.contains(document.activeElement) || this.isOpen) { closeContextMenu(); this.#restoreFocus(); return; }
            this.#rememberFocus();
            this.el.classList.add('has-keys');
            this.#focus(0);
        };
        const blocked = () => !this.el.offsetParent || !!document.querySelector('.app-modal-backdrop:not([hidden])');
        document.addEventListener('keydown', (e) => {
            alone = e.key === 'Alt' && !e.ctrlKey && !e.shiftKey && !e.metaKey && !e.repeat;
            if (e.key === 'Alt' && !e.repeat) this.el.classList.add('has-keys');
            if (e.key === 'F10' && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                if (blocked()) return;
                e.preventDefault();
                toggle();
                return;
            }
            if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.key.length !== 1 || e.getModifierState('AltGraph')) return;
            const i = this.#o.titles.findIndex((t) => t.label[0].toLowerCase() === e.key.toLowerCase());
            if (i < 0 || blocked()) return;
            e.preventDefault();
            e.stopPropagation();
            this.open(i, true);
        }, true);
        document.addEventListener('pointerdown', () => { alone = false; }, true);   // Alt + click and Alt + wheel are the player's
        document.addEventListener('wheel', () => { alone = false; }, { capture: true, passive: true });
        document.addEventListener('keyup', (e) => {
            if (e.key !== 'Alt') return;
            if (!this.isOpen) this.el.classList.remove('has-keys');
            if (alone && !blocked()) { e.preventDefault(); toggle(); }
            alone = false;
        }, true);
        window.addEventListener('blur', () => { alone = false; this.el.classList.remove('has-keys'); });   // Alt Tab
    }
}
