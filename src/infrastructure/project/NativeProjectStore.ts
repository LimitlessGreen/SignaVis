// ═══════════════════════════════════════════════════════════════════════
// infrastructure/project/NativeProjectStore.ts — IProjectStore on a real
// folder through the SignaVis Lite shell (src-tauri-lite/src/project_fs.rs).
//
// Same behaviour as DirectoryProjectStore (atomic writes, conflict guard),
// but addressed by an absolute path instead of a FileSystemDirectoryHandle,
// so it works in every webview and needs no permission prompts.
// ═══════════════════════════════════════════════════════════════════════

import type { IProjectStore, AudioFileInfo, ProjectStoreCapabilities } from '../../domain/project/IProjectStore.ts';
import { normalizeProjectPath } from '../../domain/project/IProjectStore.ts';
import type { WorkspaceProject } from '../../domain/project/workspaceProject.ts';
import { parseProject, stringifyProject, PROJECT_FILE_NAME } from '../../domain/project/workspaceProject.ts';
import { ProjectConflictError } from './DirectoryProjectStore.ts';
import {
    CATALOG_LABEL_SET, CATALOG_LABEL_SET_NAME, changedItems, fromRow, isOwnLabel, mergeOwn, ownKey, recRef, stripOwn,
    type LabelRow,
} from '../../domain/project/catalogLabels.ts';

type Invoke = <T>(cmd: string, args?: unknown, options?: { headers: Record<string, string> }) => Promise<T>;

interface FileInfo { path: string; size: number; lastModified: number }

async function tauriInvoke(): Promise<Invoke> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke as Invoke;
}

const MIME: Record<string, string> = {
    wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg',
    opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm',
};

/** Last path segment of an absolute OS path (either separator). */
export function folderName(path: string): string {
    return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

export class NativeProjectStore implements IProjectStore {
    readonly label: string;
    readonly capabilities: ProjectStoreCapabilities = { writeAudio: true, userVisible: true };
    readonly rootPath: string;
    #guard: boolean;
    #knownModified: number | null = null;
    #invoke: Promise<Invoke>;
    /** Keep own labels in the project catalog when the project has one (Lite 2.0). */
    #catalogLabels: boolean;
    /** Recording id → fingerprint of the own labels the catalog holds for it. */
    #known = new Map<string, string>();
    /** Recordings the catalog could not take (labels stay in the file). */
    #notInCatalog = new Set<string>();
    #backedUp = false;

    constructor(rootPath: string, { label, guardConflicts = false, invoke, catalogLabels = false }:
        { label?: string; guardConflicts?: boolean; invoke?: Invoke; catalogLabels?: boolean } = {}) {
        this.rootPath = rootPath;
        this.label = label ?? folderName(rootPath);
        this.#guard = guardConflicts;
        this.#catalogLabels = catalogLabels;
        this.#invoke = invoke ? Promise.resolve(invoke) : tauriInvoke();
    }

    async #call<T>(cmd: string, args?: unknown, options?: { headers: Record<string, string> }) {
        return (await this.#invoke)<T>(cmd, args, options);
    }

    async #stat(path: string) {
        return this.#call<FileInfo | null>('project_stat', { root: this.rootPath, path: normalizeProjectPath(path) });
    }

    /** File bytes, or null when the file does not exist. */
    async #read(path: string): Promise<ArrayBuffer | null> {
        try {
            return await this.#call<ArrayBuffer>('project_read', { root: this.rootPath, path: normalizeProjectPath(path) });
        } catch (e) {
            if (String(e) === 'not-found') return null;
            throw e;
        }
    }

    async #write(path: string, data: ArrayBuffer | string) {
        const body = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
        await this.#call('project_write', body, {
            headers: { 'x-root': encodeURIComponent(this.rootPath), 'x-path': encodeURIComponent(normalizeProjectPath(path)) },
        });
    }

    async loadProject(): Promise<WorkspaceProject | null> {
        const stat = await this.#stat(PROJECT_FILE_NAME);
        const bytes = stat ? await this.#read(PROJECT_FILE_NAME) : null;
        if (!stat || !bytes) { this.#knownModified = null; return null; }
        this.#knownModified = stat.lastModified;
        const project = parseProject(new TextDecoder().decode(bytes));
        if (!(await this.#hasCatalog())) return project;
        const rows = await this.#call<LabelRow[][]>('catalog_labels_get', {
            projectRoot: this.rootPath, setUid: CATALOG_LABEL_SET, recs: project.recordings.map((r) => recRef(r, this.rootPath)),
        });
        this.#known.clear();
        project.recordings.forEach((r, i) => { if (rows[i]?.length) this.#known.set(r.id, ownKey(rows[i].map(fromRow))); });
        const { project: merged, fromFile } = mergeOwn(project, rows);
        // own labels still in the file (first open with a catalog, older app version): move them now
        if (fromFile.length) await this.saveProject(merged);
        return merged;
    }

    async saveProject(project: WorkspaceProject) {
        if (this.#guard) {
            const current = await this.projectModifiedAt();
            if (current !== null && current !== this.#knownModified) throw new ProjectConflictError();
        }
        let file = project;
        if (await this.#hasCatalog()) {
            const items = changedItems(project, this.rootPath, this.#known);
            if (items.length) {
                if (!this.#backedUp && project.recordings.some((r) => (r.annotations || []).some(isOwnLabel) && !this.#known.has(r.id))) {
                    await this.#backup();
                }
                const stored = await this.#call<boolean[]>('catalog_labels_put', {
                    projectRoot: this.rootPath, setUid: CATALOG_LABEL_SET, setName: CATALOG_LABEL_SET_NAME,
                    items: items.map(({ rec, labels }) => ({ rec, labels })),
                });
                items.forEach((it, i) => {
                    if (stored[i]) { this.#known.set(it.recordingId, ownKey(it.own)); this.#notInCatalog.delete(it.recordingId); }
                    else this.#notInCatalog.add(it.recordingId);
                });
            }
            file = stripOwn(project, (id) => !this.#notInCatalog.has(id) && this.#known.has(id));
        }
        await this.#write(PROJECT_FILE_NAME, stringifyProject(file));
        this.#knownModified = await this.projectModifiedAt();
    }

    #catalogSeen = false;
    async #hasCatalog() {
        if (!this.#catalogLabels) return false;
        if (!this.#catalogSeen) this.#catalogSeen = await this.#call<boolean>('catalog_exists', { projectRoot: this.rootPath });
        return this.#catalogSeen;
    }

    /** Copy of the project file before own labels first move into the catalog (once per day). */
    async #backup() {
        this.#backedUp = true;
        const name = `${PROJECT_FILE_NAME}.bak-${new Date().toISOString().slice(0, 10)}`;
        if (await this.#stat(name)) return;
        const bytes = await this.#read(PROJECT_FILE_NAME);
        if (bytes) await this.#write(name, bytes);
    }

    /** Accept the file on disk as known (user chose "overwrite"). */
    async acceptExternalChange() {
        this.#knownModified = await this.projectModifiedAt();
    }

    async projectModifiedAt() {
        return (await this.#stat(PROJECT_FILE_NAME))?.lastModified ?? null;
    }

    async listAudio(): Promise<AudioFileInfo[]> {
        return this.#call<AudioFileInfo[]>('project_list_audio', { root: this.rootPath });
    }

    async readAudio(path: string): Promise<File | null> {
        const stat = await this.#stat(path);
        if (!stat) return null;
        const bytes = await this.#read(path);
        if (!bytes) return null;
        const name = path.split('/').pop() || path;
        const ext = name.split('.').pop()?.toLowerCase() || '';
        return new File([bytes], name, { type: MIME[ext] || '', lastModified: stat.lastModified });
    }

    async writeAudio(path: string, data: ArrayBuffer) { await this.#write(path, data); }
    async writeText(path: string, text: string) { await this.#write(path, text); }
    /** Text of a small project file (e.g. .signavis/spaces.json), null when it does not exist. */
    async readText(path: string): Promise<string | null> {
        const bytes = await this.#read(path);
        return bytes ? new TextDecoder().decode(bytes) : null;
    }
}

/** The Lite default project: <app data>/projects/default. */
export async function openDefaultNativeStore(invoke?: Invoke): Promise<NativeProjectStore> {
    const call = invoke ?? await tauriInvoke();
    const dir = await call<string>('default_project_dir');
    return new NativeProjectStore(dir, { label: 'Default project', invoke: call, catalogLabels: true });
}
