// app/lite/server-admin.ts — running a SignaVis server from Lite: types, who may do what, texts.
// The server decides (server/coordinator/src/people.rs); here only what is offered.

import { emptyProfile, firstFolderAsSite, type FieldRole, type Preview, type ProfileSpec, type Suggestion } from '../../domain/catalog/catalog-types.ts';
import { n } from './jobs.ts';

export interface Me { id: number; name: string; role: 'admin' | 'user' }
export interface Login { address: string; me: Me; remembered: boolean }
export type ProjectRole = 'admin' | 'manager' | 'member';
export interface AdminProject { id: number; name: string; role: ProjectRole; recordings: number; members: number; openJobs: number }
export interface Member { id: number; name: string; role: 'manager' | 'member'; labels: number; lastLabel: number | null }
export interface Person { id: number; name: string }
export interface Access { id: number; name: string; role: 'admin' | 'user' | 'worker'; createdAt: number; lastSeen: number | null; projects: string[] }
export interface NewAccess { id: number; name: string; role: Access['role']; token: string }
export interface Root { id: number; name: string; path: string; recordings: number }
export interface Job {
    id: number; kind: string; label: string; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; priority: number; total: number; done: number; errors: number; workers: number;
    report: { found?: number; new?: number; unmatched?: number } | null; lastError: string | null; createdBy: string; createdAt: number;
}
export interface Worker { id: number; name: string; version: string; lastSeen: number; busy: boolean }
export interface Folders { path: string; folders: string[]; more: boolean }
export interface Look { files: number; more: boolean; /** Folders and files that could not be looked at. */ unreadable: number; suggestions: Suggestion[]; preview: Preview | null }

export const ACCESS_NAMES: Record<Access['role'], string> = { user: 'Person', admin: 'Administrator', worker: 'Worker (computer)' };

export const isOpen = (j: Job) => j.status === 'queued' || j.status === 'running';
export const manages = (p: AdminProject) => p.role !== 'member';
export const canCancel = (j: Job, p: AdminProject, me: Me) => isOpen(j) && (manages(p) || j.createdBy === me.name);
/** All projects share the workers: their order is for administrators. */
export const canPutFirst = (j: Job, jobs: Job[], me: Me) => me.role === 'admin' && j.kind !== 'scan' && isOpen(j) && jobs.some((x) => x !== j && isOpen(x) && x.kind !== 'scan' && (x.priority > j.priority || x.priority === j.priority && x.id < j.id));
export const firstPriority = (jobs: Job[]) => Math.max(0, ...jobs.filter(isOpen).map((j) => j.priority)) + 1;

const many = (x: number, one: string) => `${n(x)} ${one}${x === 1 ? '' : 's'}`;

export function jobText(j: Job): string {
    const failed = j.errors ? `, ${many(j.errors, 'error')}` : '';
    if (j.kind === 'scan') {
        const r = j.report;
        if (j.status === 'done') return `${many(r?.found ?? 0, 'file')}, ${n(r?.new ?? 0)} new${r?.unmatched ? `, ${n(r.unmatched)} without site or time: their names do not fit` : ''}`;
        return j.status === 'failed' ? `failed: ${j.lastError ?? 'see the server’s log'}` : j.status === 'queued' ? 'waiting' : j.status === 'running' ? `reading, ${n(r?.new ?? 0)} new so far` : 'cancelled';
    }
    switch (j.status) {
        case 'queued': return `waiting, ${many(j.total, 'recording')}`;
        case 'running': return `${n(j.done)} of ${n(j.total)}${failed}${j.workers ? `, ${many(j.workers, 'worker')}` : ', no worker is on it'}`;
        case 'done': return `done, ${many(j.total, 'recording')}${failed}`;
        case 'cancelled': return `cancelled at ${n(j.done)} of ${n(j.total)}`;
        case 'failed': return `failed${j.lastError ? `: ${j.lastError}` : ''}`;
    }
}

export function agoText(ms: number | null, now = Date.now()): string {
    if (ms == null) return 'never';
    const min = Math.floor((now - ms) / 60_000);
    if (min < 2) return 'just now';
    if (min < 120) return `${min} min ago`;
    if (min < 48 * 60) return `${Math.floor(min / 60)} h ago`;
    return `${Math.floor(min / 1440)} days ago`;
}
/** A worker asks for work or reports at least every two minutes. */
export function workerText(w: Worker, now = Date.now()): string {
    if (now - w.lastSeen > 3 * 60_000) return `away, last heard ${agoText(w.lastSeen, now)}`;
    return w.busy ? 'computing' : 'waiting for work';
}

export const join = (path: string, name: string) => (path ? `${path}/${name}` : name);
export const parent = (path: string) => path.split('/').slice(0, -1).join('/');

/** File names only: no site, no time. */
export const namesOnly = (offsetMin: number): ProfileSpec => ({ ...emptyProfile('file names'), utcOffsetMin: offsetMin });

export const MEANINGS: [value: string, text: string][] = [['site', 'Site'], ['device', 'Recorder'], ['start', 'Date and time'], ['date', 'Date'], ['time', 'Time'], ['meta', 'Keep as a note'], ['ignore', 'Nothing']];

/** Sites and recorders are called as in the path: `SK{sk}/…` gives "SK1", not "1". */
export function nameFormat(patterns: string[], field: string): string | undefined {
    const before = patterns.map((p) => p.match(new RegExp(`([\\p{L}]+[ _-]?)\\{\\s*${field}\\s*[:}]`, 'u'))?.[1]).find(Boolean);
    return before ? `${before}{}` : undefined;
}

export function withMeaning(p: ProfileSpec, field: string, meaning: string): ProfileSpec {
    return { ...p, mappings: p.mappings.map((m) => {
        if (m.field !== field) return m;
        const role = (meaning === 'meta' ? `meta:${field}` : meaning) as FieldRole;
        if (role !== 'site' && role !== 'device') return { field, role };
        const format = m.format ?? nameFormat(p.patterns, field);
        return format ? { field, role, format } : { field, role };
    }) };
}

/** Where the names do not say what the site is: the part that differs in the first folder, or that folder. Shown to be checked. */
export function guessSite(p: ProfileSpec): ProfileSpec {
    if (p.mappings.some((m) => m.role === 'site')) return p;
    const first = p.patterns.map((x) => x.match(/^[^/{}*]*\{\s*(\w+)\s*(?::int)?\}[^/{}*]*\//)?.[1]).find(Boolean);
    if (first && p.mappings.some((m) => m.field === first && m.role.startsWith('meta:'))) return withMeaning(p, first, 'site');
    return firstFolderAsSite(p) ?? p;
}

/** What will be read from the names, in one sentence; `bad`: worth a second look before adding. */
export function lookText(l: Look): { text: string; bad: boolean } {
    const closed = l.unreadable ? ` ${n(l.unreadable)} ${l.unreadable === 1 ? 'folder or file' : 'folders or files'} could not be read by the server.` : '';
    if (!l.files) return { text: closed ? `No audio found.${closed}` : 'There is no audio in this folder.', bad: true };
    const files = `${l.more ? 'The first ' : ''}${many(l.files, 'audio file')}`;
    const p = l.preview;
    if (!p) return { text: `${files}.${closed}`, bad: !!closed };
    if (!p.perPattern.length) return { text: `${files}. No site and no time is read from the names.${closed}`, bad: true };
    const sites = new Set(p.groups.map((g) => g.site).filter(Boolean)).size;
    const untimed = p.issues.find((i) => i.kind === 'no-start')?.count ?? 0;
    const wrong = p.issues.find((i) => i.kind === 'implausible-time')?.count ?? 0;
    const parts = [files, sites ? many(sites, 'site') : 'no site',
        p.unmatched ? `${n(p.unmatched)} with other names, for which nothing is read` : '', untimed ? `${n(untimed)} without a time` : '', wrong ? `${n(wrong)} with an impossible time` : ''];
    return { text: `${parts.filter(Boolean).join(', ')}.${closed}`, bad: !!closed || !sites || p.unmatched + untimed + wrong > 0 };
}

/** One word of a shell command. */
const shellWord = (s: string) => (/^[\w.:/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** What someone needs to connect, to be sent to them. */
export const inviteText = (address: string, a: NewAccess, project?: string) => a.role === 'worker'
    ? `SIGNAVIS_TOKEN=${a.token} signavis-worker --server ${shellWord(address)} --name ${shellWord(a.name)}`
    : `SignaVis server: ${address}\nAccess token: ${a.token}\nIn SignaVis Lite: Browse, Add, From a SignaVis server${project ? `, project “${project}”` : ''}. The token is yours alone.`;
