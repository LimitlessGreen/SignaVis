// ═══════════════════════════════════════════════════════════════════════
// app/lite/top-menus.ts — what the Lite top-bar menus hold (Annotate v2, mockup B3)
//
// "Project ▾" bundles adding recordings, the project folder, label import /
// export and upload; "⚙" holds the app settings. Pure: the entries carry an
// `id`; the app maps ids to actions (main.js), so the contents can be tested
// without a page. Entries follow the context-menu item shape.
// ═══════════════════════════════════════════════════════════════════════

export interface MenuEntry {
    id?: string;
    label?: string;
    heading?: string;
    separator?: boolean;
    hint?: string;
    checked?: boolean;
    more?: boolean;
    danger?: boolean;
    disabled?: boolean;
    submenu?: MenuEntry[];
}

export interface ProjectMenuContext {
    /** Project kind: a folder on disk, or the app's default (browser) project. */
    kind: 'folder' | 'browser' | string;
    /** The project has a catalog (library): recordings are imported there. */
    hasCatalog: boolean;
    /** The microphone can be used (record button available). */
    canRecord: boolean;
    /** Xeno-canto downloads are copied into the project folder. */
    xcToFolder: boolean;
    /** Entries in "Open recent". */
    recentCount: number;
    /** BirdNET results still kept in the project file (detections), offered to move into the catalog. */
    legacyBirdnet?: number;
}

export function projectMenu(c: ProjectMenuContext): MenuEntry[] {
    const folder = c.kind === 'folder';
    return [
        { heading: 'Project' },
        { id: 'open-folder', label: 'Open folder…', hint: 'Ctrl Shift O' },
        { id: 'open-recent', label: 'Open recent', more: true, disabled: c.recentCount === 0 },
        folder ? { id: 'close-project', label: 'Close project' } : { id: 'home', label: 'Start screen' },
        ...(folder && c.hasCatalog ? [{ id: 'sites', label: 'Sites & recorders…' }] : []),
        ...(folder ? [
            { id: 'rescan', label: 'Rescan folder' },
            { id: 'xc-to-folder', label: 'Save XC downloads in folder', checked: c.xcToFolder },
        ] : []),
        { separator: true },
        { heading: 'Recordings' },
        ...(folder ? [{ id: 'catalog-import', label: 'Add recordings…', hint: 'folder, online, phones, server' }] : []),
        { id: 'add-file', label: 'Open audio file…', hint: 'Ctrl O' },
        ...(c.canRecord ? [{ id: 'record', label: 'Record from microphone…' }] : []),
        { id: 'add-xc', label: 'Xeno-canto recording…', hint: 'number or link' },
        { separator: true },
        { heading: 'Labels' },
        { id: 'import-labels', label: 'Import labels…', hint: 'Annota JSON' },
        { id: 'export-labels', label: 'Export labels', more: true },
        { id: 'upload', label: 'Upload to Xeno-canto…', hint: 'U' },
        ...(c.legacyBirdnet ? [{ id: 'migrate-birdnet', label: 'Move BirdNET results to the catalog…', hint: `${c.legacyBirdnet} detections` }] : []),
        // Only the default project is emptied to start over; a folder project is closed instead.
        ...(folder ? [] : [
            { separator: true },
            { id: 'new-session', label: 'Remove all recordings and labels…', danger: true },
        ]),
    ];
}

export interface SettingsMenuContext {
    /** Current label language code (e.g. en_uk). */
    language: string;
    hasXcKey: boolean;
    dark: boolean;
    /** AI assistants (MCP server) on; undefined = not offered (browser build). */
    ai?: boolean;
    /** Updates come from here (not from a store). */
    updates?: boolean;
    /** Destructive AI actions run without asking (this session only). */
    aiNoAsk?: boolean;
}

export function settingsMenu(c: SettingsMenuContext): MenuEntry[] {
    return [
        { heading: 'Settings' },
        { id: 'language', label: 'Label language', hint: c.language, more: true },
        { id: 'xc-key', label: 'Xeno-canto API key', hint: c.hasXcKey ? 'saved ✓' : 'not set' },
        { id: 'theme', label: 'Dark theme', checked: c.dark },
        { id: 'reset-layout', label: 'Reset panel layout', hint: 'this project' },
        { id: 'fullscreen', label: 'Full screen', hint: 'F11' },
        { separator: true },
        { id: 'prefetch-model', label: 'Download BirdNET for offline use…' },
        ...(c.updates ? [{ id: 'check-updates', label: 'Check for updates…' }] : []),
        ...(c.ai === undefined ? [] : [{ id: 'ai-assistants', label: 'Allow AI assistants (MCP)', checked: c.ai, hint: 'Claude, Cursor, …' }]),
        ...(c.ai ? [{ id: 'ai-no-ask', label: 'Don\'t ask before AI deletes', checked: !!c.aiNoAsk, hint: 'until restart · undo stays' }] : []),
    ];
}
