// infrastructure/tauri/serverApi.ts — Lite commands for projects of a SignaVis server (src-tauri-lite/src/server_source.rs)

import type { CatalogFilter } from '../../domain/catalog/catalog-types.ts';
import type { BirdnetParams } from '../../app/lite/jobs.ts';
import type { Login } from '../../app/lite/server-admin.ts';
import type { FileEvent, ServerJob, ServerLink, ServerProject, SyncEvent, SyncReport } from '../../app/lite/server-link.ts';

const call = async <T>(cmd: string, args?: Record<string, unknown>) =>
    (await import('@tauri-apps/api/core')).invoke<T>(cmd, args);
const on = async <T>(event: string, cb: (p: T) => void): Promise<() => void> =>
    (await import('@tauri-apps/api/event')).listen<T>(event, (e) => cb(e.payload));

export const serverApi = {
    /** Projects on the server; without a token the one in the keychain is used. */
    projects: (address: string, token: string | null) => call<ServerProject[]>('server_projects', { address, token }),
    connect: (projectRoot: string, address: string, token: string | null, project: number, mount: string | null) =>
        call<{ link: number; remembered: boolean }>('server_connect', { projectRoot, address, token, project, mount }),
    /** Who the token belongs to; a new one is kept. Without a token the one in the keychain is used. */
    login: (address: string, token: string | null) => call<Login>('server_login', { address, token }),
    /** People, folders and jobs of the server itself (`/api/v1` + path); needs the token of a login. */
    admin: <T>(address: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => call<T>('server_admin', { address, method, path, body: body ?? null }),
    links: (projectRoot: string) => call<ServerLink[]>('server_links', { projectRoot }),
    sync: (projectRoot: string, link: number) => call<SyncReport>('server_sync', { projectRoot, link }),
    cancelSync: (projectRoot: string, link: number) => call<void>('server_sync_cancel', { projectRoot, link }),
    /** Share the own labels on its recordings with everyone who does, or stop. */
    shareLabels: (projectRoot: string, link: number, on: boolean) => call<void>('server_share_labels', { projectRoot, link, on }),
    disconnect: (projectRoot: string, link: number) => call<void>('server_disconnect', { projectRoot, link }),
    clearAudio: (projectRoot: string, link: number) => call<void>('server_clear_audio', { projectRoot, link }),
    /** How many recordings of the view a server could compute. */
    count: (projectRoot: string, filter: CatalogFilter) => call<{ link: number; name: string; count: number }[]>('server_count', { projectRoot, filter }),
    runBirdnet: (projectRoot: string, filter: CatalogFilter, label: string, params: BirdnetParams) =>
        call<number>('server_run_birdnet', { projectRoot, filter, label, params }),
    jobs: (projectRoot: string) => call<ServerJob[]>('server_jobs', { projectRoot }),
    cancelJob: (projectRoot: string, link: number, job: number) => call<void>('server_job_cancel', { projectRoot, link, job }),
    jobErrors: (projectRoot: string, link: number, job: number) => call<[string | null, string][]>('server_job_errors', { projectRoot, link, job }),
    /** Copying goes on or has ended, also in the background. */
    onSync: (cb: (e: SyncEvent) => void) => on<SyncEvent>('lite-server', cb),
    /** A whole file is being fetched. */
    onFile: (cb: (e: FileEvent) => void) => on<FileEvent>('lite-server-file', cb),
};
