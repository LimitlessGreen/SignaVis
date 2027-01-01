// infrastructure/tauri/catalogApi.ts — Lite commands of the project catalog (src-tauri-lite/src/catalog.rs)

import type {
    CatalogCursor, CatalogFilter, CatalogPage, CatalogSort, Facets, HashProgress, HeatCell, ImportResult, Integrity, Preview, ProfileSpec, RootInfo, Suggestion, SiteInfo, ClockReport, ClockPeriod, ClockShift, DeviceInfo,
    SiteFields, DeviceFields, DeploymentInfo, DeriveReport, TagInfo, Selection, BulkEdit, BulkReport, RecordingDetail, CatalogStats,
    MapData, MapDetections, DetectionGrid, TrackDetections, TrackProfile, TrackInfo, MatchReport, TrackImport, DatasetInfo, DatasetEdit, Membership, BnlScan, BnlImportReport, BnlDavInput, BnlDavProbe, BnlDavSync, OnlineSource, DropStatus, DropNewInvite, DropImported, SourceInfo, ReceiverSettings, ReceiverSettingsPatch,
} from '../../domain/catalog/catalog-types.ts';
import type { ThumbResult, ThumbSpec } from '../../domain/catalog/thumb-grid.ts';

import type { ActivityData, Call, CallSource } from '../../app/lite/calls-analysis.ts';
import type { ExportPreview, ExportWhat, Signal, SoundscapeRow, DetectParams, Template, TemplateMatch } from '../../app/lite/analysis-types.ts';

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
let invokeP: Promise<Invoke> | null = null;
const call = async <T>(cmd: string, args?: Record<string, unknown>) => {
    invokeP ??= import('@tauri-apps/api/core').then((m) => m.invoke as Invoke);
    return (await invokeP)<T>(cmd, args);
};

export const catalogApi = {
    preview: (source: string, profile: ProfileSpec, refresh = false) =>
        call<Preview>('catalog_preview', { source, profile, refresh }),
    suggest: (source: string, refresh = false) => call<Suggestion[]>('catalog_suggest', { source, refresh }),
    import: (projectRoot: string, source: string, rootName: string, profile: ProfileSpec, importTables: boolean) =>
        call<ImportResult>('catalog_import', { projectRoot, source, rootName, profile, importTables }),
    /** BirdNET Live upload folder: session ZIPs and phones (nothing written). */
    birdnetLiveScan: (source: string) => call<BnlScan>('catalog_birdnet_live_scan', { source }),
    /** Import its sessions; audio is unpacked into the project, the folder is only read. */
    birdnetLiveImport: (projectRoot: string, source: string) =>
        call<BnlImportReport>('catalog_birdnet_live_import', { projectRoot, source }),
    /** List a WebDAV upload folder (nothing downloaded). */
    birdnetLiveDavProbe: (input: BnlDavInput) => call<BnlDavProbe>('birdnet_live_webdav_probe', { input }),
    /** Download new session ZIPs into the project mirror; import the mirror with birdnetLiveImport. */
    birdnetLiveDavSync: (projectRoot: string, input: BnlDavInput) =>
        call<BnlDavSync>('birdnet_live_webdav_sync', { projectRoot, input }),
    onlineSources: (projectRoot: string) => call<OnlineSource[]>('online_sources', { projectRoot }),
    onlineConnect: (projectRoot: string, address: string, user: string | undefined, intervalMin: number) =>
        call<OnlineSource[]>('online_connect', { projectRoot, address, user: user ?? null, intervalMin }),
    onlineSetInterval: (id: string, intervalMin: number) => call<void>('online_set_interval', { id, intervalMin }),
    onlineSyncNow: (id: string) => call<{ sessions: number; warning: string | null }>('online_sync_now', { id }),
    onlineDisconnect: (id: string) => call<void>('online_disconnect', { id }),
    birdnetLiveDavForget: (address: string, user?: string) => call<void>('birdnet_live_webdav_forget', { address, user }),
    /** Where the project's recordings came from (folders, online folders, phones). */
    sources: (projectRoot: string) => call<SourceInfo[]>('catalog_sources', { projectRoot }),
    profiles: (projectRoot: string) => call<ProfileSpec[]>('catalog_profiles', { projectRoot }),
    roots: (projectRoot: string) => call<RootInfo[]>('catalog_roots', { projectRoot }),
    /** The project has a catalog (asking does not create one, unlike the other calls). */
    exists: (projectRoot: string) => call<boolean>('catalog_exists', { projectRoot }),
    facets: (projectRoot: string, filter: CatalogFilter) => call<Facets>('catalog_facets', { projectRoot, filter }),
    list: (projectRoot: string, filter: CatalogFilter, sort: CatalogSort, after: CatalogCursor | null, limit: number) =>
        call<CatalogPage>('catalog_list', { projectRoot, filter, sort, after, limit }),
    heatmap: (projectRoot: string, filter: CatalogFilter) => call<HeatCell[]>('catalog_heatmap', { projectRoot, filter }),
    hashStart: (projectRoot: string, full = false) => call<void>('catalog_hash_start', { projectRoot, full }),
    hashCancel: () => call<void>('catalog_hash_cancel'),
    integrity: (projectRoot: string) => call<Integrity>('catalog_integrity', { projectRoot }),
    /** Subscribe to hashing progress; returns an unsubscribe function. */
    dropStatus: (projectRoot: string) => call<DropStatus>('drop_server_status', { projectRoot }),
    dropStart: (projectRoot: string, host: string, port: number) => call<DropStatus>('drop_server_start', { projectRoot, host, port }),
    dropStop: (projectRoot: string) => call<DropStatus>('drop_server_stop', { projectRoot }),
    receiverSetSettings: (patch: ReceiverSettingsPatch) => call<ReceiverSettings>('receiver_set_settings', { patch }),
    /** New invite; the link (with its secret) exists only in this answer. */
    dropInvite: (projectRoot: string, label: string, audio: boolean, wifi: boolean) =>
        call<DropNewInvite>('drop_server_invite', { projectRoot, label, audio, wifi }),
    dropRevoke: (projectRoot: string, id: string) => call<DropStatus>('drop_server_revoke', { projectRoot, id }),
    dropImport: (projectRoot: string) => call<BnlImportReport>('drop_server_import', { projectRoot }),
    /** Uploads were imported automatically (a few seconds after the last one). */
    onDropImported: async (cb: (p: DropImported) => void): Promise<() => void> => {
        const { listen } = await import('@tauri-apps/api/event');
        return listen<DropImported>('birdnet-live-received', (e) => cb(e.payload));
    },
    onHashProgress: async (cb: (p: HashProgress) => void): Promise<() => void> => {
        const { listen } = await import('@tauri-apps/api/event');
        return listen<HashProgress>('lite-catalog-hash', (e) => cb(e.payload));
    },
    sites: (projectRoot: string) => call<SiteInfo[]>('catalog_sites', { projectRoot }),
    setSiteClock: (projectRoot: string, siteId: number, clock: string) =>
        call<ClockReport>('catalog_set_site_clock', { projectRoot, siteId, clock }),
    devices: (projectRoot: string) => call<DeviceInfo[]>('catalog_devices', { projectRoot }),
    clockShifts: (projectRoot: string) => call<ClockShift[]>('catalog_clock_shifts', { projectRoot }),
    setDeviceClocks: (projectRoot: string, deviceId: number, periods: ClockPeriod[]) =>
        call<ClockReport>('catalog_set_device_clocks', { projectRoot, deviceId, periods }),
    siteFields: (projectRoot: string, siteId: number) => call<SiteFields>('catalog_site_fields', { projectRoot, siteId }),
    saveSite: (projectRoot: string, siteId: number | null, fields: SiteFields) => call<number>('catalog_save_site', { projectRoot, siteId, fields }),
    /** Recordings whose results come from a location filter set to another place or week than they have now. */
    movedSince: (projectRoot: string) => call<number>('catalog_moved_since', { projectRoot }),
    deviceFields: (projectRoot: string, deviceId: number) => call<DeviceFields>('catalog_device_fields', { projectRoot, deviceId }),
    saveDevice: (projectRoot: string, deviceId: number | null, fields: DeviceFields) => call<number>('catalog_save_device', { projectRoot, deviceId, fields }),
    deleteEntity: (projectRoot: string, table: 'site' | 'device', id: number) => call<void>('catalog_delete_entity', { projectRoot, table, id }),
    merge: (projectRoot: string, table: 'site' | 'device', from: number[], into: number) => call<number>('catalog_merge', { projectRoot, table, from, into }),
    deriveDeployments: (projectRoot: string, gapDays: number) => call<DeriveReport>('catalog_derive_deployments', { projectRoot, gapDays }),
    deployments: (projectRoot: string) => call<DeploymentInfo[]>('catalog_deployments', { projectRoot }),
    setDeploymentNotes: (projectRoot: string, id: number, notes: string | null) => call<void>('catalog_set_deployment_notes', { projectRoot, id, notes }),
    tags: (projectRoot: string) => call<TagInfo[]>('catalog_tags', { projectRoot }),
    metaKeys: (projectRoot: string) => call<[string, number][]>('catalog_meta_keys', { projectRoot }),
    bulkEdit: (projectRoot: string, selection: Selection, edit: BulkEdit) => call<BulkReport>('catalog_bulk_edit', { projectRoot, selection, edit }),
    /** Review state (null: back to new); `onlyNew` keeps recordings that already have one. Returns how many changed. */
    setReview: (projectRoot: string, ids: number[], review: 'open' | 'done' | null, onlyNew = false) =>
        call<number>('catalog_set_review', { projectRoot, ids, review, onlyNew }),
    recordingDetail: (projectRoot: string, recordingId: number) => call<RecordingDetail>('catalog_recording_detail', { projectRoot, recordingId }),
    stats: (projectRoot: string, filter: CatalogFilter) => call<CatalogStats>('catalog_stats', { projectRoot, filter }),
    importTrack: (projectRoot: string, path: string, deviceId: number | null, selection: Selection, maxGapS: number) =>
        call<TrackImport>('catalog_import_track', { projectRoot, path, name: null, deviceId, selection, maxGapS }),
    matchTrack: (projectRoot: string, trackId: number, selection: Selection, maxGapS: number) =>
        call<MatchReport>('catalog_match_track', { projectRoot, trackId, selection, maxGapS }),
    tracks: (projectRoot: string) => call<TrackInfo[]>('catalog_tracks', { projectRoot }),
    trackLine: (projectRoot: string, trackId: number) => call<[number, number][]>('catalog_track_line', { projectRoot, trackId }),
    trackProfile: (projectRoot: string, trackId: number) => call<TrackProfile>('catalog_track_profile', { projectRoot, trackId }),
    mapDetections: (projectRoot: string, filter: CatalogFilter, minScore: number, limit = 5000) =>
        call<MapDetections>('catalog_map_detections', { projectRoot, filter, minScore, limit }),
    trackDetections: (projectRoot: string, trackId: number, filter: CatalogFilter, minScore: number, limit = 2000) =>
        call<TrackDetections>('catalog_track_detections', { projectRoot, trackId, filter, minScore, limit }),
    detectionGrid: (projectRoot: string, filter: CatalogFilter, minScore: number, cls: string | null, cellDeg: number) =>
        call<DetectionGrid>('catalog_detection_grid', { projectRoot, filter, minScore, class: cls, cellDeg }),
    deleteTrack: (projectRoot: string, trackId: number) => call<void>('catalog_delete_track', { projectRoot, trackId }),
    map: (projectRoot: string, filter: CatalogFilter, cellDeg: number) => call<MapData>('catalog_map', { projectRoot, filter, cellDeg }),
    thumbs: (projectRoot: string, ids: number[], spec: ThumbSpec) => call<ThumbResult[]>('catalog_thumbs', { projectRoot, ids, spec }),
    clearThumbs: (projectRoot: string) => call<number>('catalog_thumbs_clear', { projectRoot }),
    recordingPath: (projectRoot: string, recordingId: number) =>
        call<string | null>('catalog_recording_path', { projectRoot, recordingId }),
    /** Excerpt of a recording as WAV bytes (at most 60 s). */
    clip: (projectRoot: string, recordingId: number, t0: number, t1: number) => call<ArrayBuffer>('catalog_clip', { projectRoot, recordingId, t0, t1 }),
    idsForPaths: (projectRoot: string, paths: string[]) => call<number[]>('catalog_ids_for_paths', { projectRoot, paths }),
    datasets: (projectRoot: string) => call<DatasetInfo[]>('catalog_datasets', { projectRoot }),
    createDataset: (projectRoot: string, kind: 'static' | 'filter', dataset: DatasetEdit) =>
        call<number>('catalog_create_dataset', { projectRoot, kind, dataset }),
    updateDataset: (projectRoot: string, id: number, dataset: DatasetEdit) => call<void>('catalog_update_dataset', { projectRoot, id, dataset }),
    deleteDataset: (projectRoot: string, id: number) => call<void>('catalog_delete_dataset', { projectRoot, id }),
    datasetAdd: (projectRoot: string, id: number, selection: Selection, range: [number, number] | null = null) =>
        call<number>('catalog_dataset_add', { projectRoot, id, selection, range }),
    datasetRemove: (projectRoot: string, id: number, selection: Selection) => call<number>('catalog_dataset_remove', { projectRoot, id, selection }),
    duplicateDataset: (projectRoot: string, id: number, name: string, freeze: boolean) =>
        call<number>('catalog_duplicate_dataset', { projectRoot, id, name, freeze }),
    datasetRemoveRange: (projectRoot: string, id: number, recordingId: number, range: [number, number]) =>
        call<number>('catalog_dataset_remove_range', { projectRoot, id, recordingId, range }),
    // Analysis over the view (src-tauri-lite/src/analysis.rs, export.rs)
    analysisStart: (projectRoot: string, filter: CatalogFilter, label: string, kind: 'measure' | 'soundscape' | 'detect' | 'template' | 'group' | 'name' | 'export', params: unknown) =>
        call<number>('analysis_start', { projectRoot, filter, label, kind, params }),
    analysisCalls: (projectRoot: string, filter: CatalogFilter, source: CallSource, floorHz: number, limit: number) =>
        call<{ calls: Call[]; total: number }>('analysis_calls', { projectRoot, filter, source, floorHz, limit }),
    analysisActivity: (projectRoot: string, filter: CatalogFilter, source: CallSource, top: number) =>
        call<ActivityData>('analysis_activity', { projectRoot, filter, source, top }),
    soundscapeRows: (projectRoot: string, filter: CatalogFilter, segmentS: number) =>
        call<{ rows: SoundscapeRow[]; total: number }>('soundscape_rows', { projectRoot, filter, segmentS }),
    detectPreview: (projectRoot: string, recordingId: number, params: DetectParams) =>
        call<Signal[]>('detect_preview', { projectRoot, file: { recordingId }, params }),
    templatePreview: (projectRoot: string, recordingId: number, t0: number, t1: number, f0: number | null, f1: number | null, minScore: number) =>
        call<{ template: Template; matches: TemplateMatch[] }>('template_preview', { projectRoot, file: { recordingId }, t0, t1, f0, f1, minScore }),
    exportPreview: (projectRoot: string, filter: CatalogFilter, what: ExportWhat, name: string) =>
        call<ExportPreview>('export_preview', { projectRoot, filter, what, name }),
    /** Recordings meant by names or paths in other programs' tables. */
    matchFiles: (projectRoot: string, files: string[]) => call<(number | null)[]>('catalog_match_files', { projectRoot, files }),
    /** Every label of these recordings, points in time and "not here" included. */
    labelKeys: (projectRoot: string, ids: number[]) => call<{ recordingId: number; t0: number; t1: number; f0: number | null; f1: number | null; class: string; polarity: string }[]>('catalog_label_keys', { projectRoot, ids }),
    deleteRun: (projectRoot: string, runId: number) => call<number>('catalog_delete_run', { projectRoot, runId }),
    /** Name a class of a run, or move single detections; gives [id, class before]. */
    moveClass: (projectRoot: string, runId: number, which: { class: string } | { ids: number[] }, to: string) =>
        call<[number, string][]>('catalog_move_class', { projectRoot, runId, which, to }),
    /** Suggestions of another program as a run. */
    importRun: (projectRoot: string, name: string, items: [number, { t0: number; t1: number; f0: number | null; f1: number | null; class: string; score: number }[]][]) =>
        call<number>('catalog_import_run', { projectRoot, name, items }),
    recordingDatasets: (projectRoot: string, recordingId: number) => call<Membership[]>('catalog_recording_datasets', { projectRoot, recordingId }),
};

export async function pickFile(title: string, extensions: string[]): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const p = await open({ directory: false, multiple: false, title, filters: [{ name: extensions.join(', '), extensions }] });
    return typeof p === 'string' && p ? p : null;
}

export async function pickFolder(title: string): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const p = await open({ directory: true, multiple: false, title });
    return typeof p === 'string' && p ? p : null;
}
