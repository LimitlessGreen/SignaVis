-- SignaVis catalog, schema 1 (draft, Phase 0 spike).
-- Portable to Postgres: INTEGER ids are local, `uid` (UUIDv7 text) identifies rows across
-- machines/sync; times are UTC milliseconds (BIGINT); no SQLite-only types.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS catalog_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Named roots; the absolute path is per machine (root_location), assets are relative to a root.
CREATE TABLE IF NOT EXISTS root (
    id      INTEGER PRIMARY KEY,
    uid     TEXT NOT NULL UNIQUE,
    name    TEXT NOT NULL UNIQUE,
    kind    TEXT NOT NULL CHECK (kind IN ('managed', 'referenced'))
);
CREATE TABLE IF NOT EXISTS root_location (
    root_id INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
    machine TEXT NOT NULL,
    path    TEXT NOT NULL,
    PRIMARY KEY (root_id, machine)
);

CREATE TABLE IF NOT EXISTS import_batch (
    id         INTEGER PRIMARY KEY,
    uid        TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    root_id    INTEGER REFERENCES root(id),
    source     TEXT NOT NULL,          -- folder / files / xc / csv
    pattern    TEXT,                   -- path template(s) used
    n_assets   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS asset (
    id          INTEGER PRIMARY KEY,
    uid         TEXT NOT NULL UNIQUE,
    root_id     INTEGER NOT NULL REFERENCES root(id),
    rel_path    TEXT NOT NULL,
    size        INTEGER NOT NULL,
    mtime       INTEGER NOT NULL,
    quick_hash  TEXT,                  -- size + head/tail hash, for re-link and duplicates
    full_hash   TEXT,                  -- 'sha256:<hex>' over the whole file
    status      TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'missing', 'changed')),
    derived_of  INTEGER REFERENCES asset(id),   -- normalised copy, excerpt, …
    import_id   INTEGER REFERENCES import_batch(id),
    UNIQUE (root_id, rel_path)
);
CREATE INDEX IF NOT EXISTS asset_quick_hash ON asset(quick_hash);
CREATE INDEX IF NOT EXISTS asset_full_hash ON asset(full_hash);

CREATE TABLE IF NOT EXISTS site (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE,
    lat REAL, lon REAL, elevation REAL, habitat TEXT, notes TEXT,
    tz TEXT,                                      -- recorder clock: IANA zone or 'UTC+01:00'
    photo TEXT                                    -- photo file (absolute or project-relative)
);
CREATE TABLE IF NOT EXISTS device (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE,
    model TEXT, serial TEXT, notes TEXT
);
-- Device × site × period.
CREATE TABLE IF NOT EXISTS deployment (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE,
    site_id INTEGER REFERENCES site(id), device_id INTEGER REFERENCES device(id),
    start_ms INTEGER, end_ms INTEGER, notes TEXT
);

-- Recorder clock over time: from wall time `from_wall_ms` (recorder clock, NULL = from the start) the
-- clock is `clock` (IANA zone or 'UTC+01:00'). Recorders get set by hand (e.g. to summer time at a visit).
CREATE TABLE IF NOT EXISTS clock_period (
    id           INTEGER PRIMARY KEY,
    device_id    INTEGER NOT NULL REFERENCES device(id) ON DELETE CASCADE,
    from_wall_ms INTEGER,
    -- First file under the new clock. Needed when the clock is set back while recording: the same
    -- wall times then occur twice, and file order (folder, name) decides which side a file is on.
    from_path    TEXT,
    clock        TEXT NOT NULL,
    note         TEXT,
    UNIQUE (device_id, from_wall_ms)
);

CREATE TABLE IF NOT EXISTS recording (
    id            INTEGER PRIMARY KEY,
    uid           TEXT NOT NULL UNIQUE,
    asset_id      INTEGER REFERENCES asset(id),   -- NULL for remote-only (xc/url) entries
    source        TEXT NOT NULL CHECK (source IN ('file', 'xc', 'url', 'sample')),
    xc_id         TEXT,
    url           TEXT,
    duration_s    REAL,
    sample_rate   INTEGER,
    channels      INTEGER,
    start_ms      INTEGER,                         -- UTC
    local_offset_min INTEGER,                      -- local clock − UTC at start (for time-of-day filters)
    header_offset_min INTEGER,                     -- offset written by the recorder (GUANO/AudioMoth); wins over clock periods
    tz            TEXT,                            -- IANA zone of the local clock
    site_id       INTEGER REFERENCES site(id),
    device_id     INTEGER REFERENCES device(id),
    deployment_id INTEGER REFERENCES deployment(id),
    -- Own position (mobile recorder, GPS in the header, phone app); wins over the site's coordinates.
    lat REAL, lon REAL, alt REAL, pos_accuracy_m REAL,
    pos_origin TEXT,                               -- manual / header / track
    track_id INTEGER,                              -- track the position came from
    review TEXT,                                   -- NULL (new), 'open' (opened), 'done' (Annotate: Mark done)
    review_ms INTEGER                              -- when the review state was set (UTC ms)
);
CREATE INDEX IF NOT EXISTS recording_asset ON recording(asset_id);
CREATE INDEX IF NOT EXISTS recording_site_time ON recording(site_id, start_ms);
CREATE INDEX IF NOT EXISTS recording_time ON recording(start_ms, id);
CREATE INDEX IF NOT EXISTS recording_device ON recording(device_id);

-- Free metadata; `origin`: pattern / guano / header / manual / xc.
CREATE TABLE IF NOT EXISTS meta (
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    key          TEXT NOT NULL,
    value        TEXT NOT NULL,
    origin       TEXT NOT NULL,
    PRIMARY KEY (recording_id, key)
);
CREATE INDEX IF NOT EXISTS meta_key_value ON meta(key, value);

CREATE TABLE IF NOT EXISTS tag (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS recording_tag (
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    tag_id       INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
    PRIMARY KEY (recording_id, tag_id)
);

-- Static (members) or dynamic (filter JSON) dataset. Members may be a time range of a recording.
CREATE TABLE IF NOT EXISTS dataset (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE,
    description TEXT, kind TEXT NOT NULL CHECK (kind IN ('static', 'filter')),
    filter_json TEXT, color TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dataset_member (
    dataset_id   INTEGER NOT NULL REFERENCES dataset(id) ON DELETE CASCADE,
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    t0 REAL, t1 REAL                              -- NULL = whole recording
);
CREATE INDEX IF NOT EXISTS dataset_member_ds ON dataset_member(dataset_id, recording_id);

-- Runs: inference (birdnet, detector), classifier training/application, import of foreign results.
CREATE TABLE IF NOT EXISTS run (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,                -- inference / classifier / imported
    model TEXT NOT NULL, model_version TEXT, params_json TEXT,
    status TEXT NOT NULL, created_at INTEGER NOT NULL, finished_at INTEGER, notes TEXT
);
CREATE TABLE IF NOT EXISTS run_coverage (           -- which recordings a run has processed
    run_id INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    done_at INTEGER,                   -- when the run finished this recording (ms)
    server_done_at INTEGER,            -- copied from a server, which finished it then; NULL: computed here
    place TEXT,                        -- runs with the location filter: position and week it was set to (runs.rs); NULL: not known
    PRIMARY KEY (run_id, recording_id)
);
CREATE TABLE IF NOT EXISTS detection (
    id INTEGER PRIMARY KEY AUTOINCREMENT,   -- never given out twice: labels name the detection they came from
    run_id INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    t0 REAL NOT NULL, t1 REAL NOT NULL, f0 REAL, f1 REAL,
    class TEXT NOT NULL, score REAL NOT NULL,
    review TEXT                        -- NULL (open) / rejected / unsure; accepted = a label points here
);
CREATE INDEX IF NOT EXISTS detection_run_class_score ON detection(run_id, class, score);
CREATE INDEX IF NOT EXISTS detection_recording ON detection(recording_id);

-- One label model for editor boxes and agile window labels.
CREATE TABLE IF NOT EXISTS label_set (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'annotation', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS label (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE,
    label_set_id INTEGER NOT NULL REFERENCES label_set(id) ON DELETE CASCADE,
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    t0 REAL NOT NULL, t1 REAL NOT NULL, f0 REAL, f1 REAL,
    class TEXT NOT NULL,
    polarity TEXT NOT NULL DEFAULT 'present' CHECK (polarity IN ('present', 'absent', 'unsure')),
    source TEXT NOT NULL DEFAULT 'manual',          -- manual / accepted / agile
    run_id INTEGER REFERENCES run(id), detection_id INTEGER REFERENCES detection(id),
    annotator TEXT, extra_json TEXT, layer TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS label_recording ON label(recording_id);
CREATE INDEX IF NOT EXISTS label_set_class ON label(label_set_id, class, polarity);

-- Embedding stores stay files (vectors.f16 + optional usearch); the catalog maps rows.
CREATE TABLE IF NOT EXISTS embedding_store (
    id INTEGER PRIMARY KEY, model TEXT NOT NULL, model_hash TEXT NOT NULL,
    hop_s REAL NOT NULL, dim INTEGER NOT NULL, path TEXT NOT NULL,
    UNIQUE (model_hash, hop_s)
);
CREATE TABLE IF NOT EXISTS embedding_range (
    store_id INTEGER NOT NULL REFERENCES embedding_store(id) ON DELETE CASCADE,
    asset_id INTEGER NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
    row0 INTEGER NOT NULL, n_rows INTEGER NOT NULL,
    PRIMARY KEY (store_id, asset_id)
);

CREATE TABLE IF NOT EXISTS job (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL, target_json TEXT NOT NULL, params_json TEXT,
    status TEXT NOT NULL, progress REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS job_error (
    job_id INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    asset_id INTEGER REFERENCES asset(id), message TEXT NOT NULL
);

-- Saved import profiles (ProfileSpec JSON), reusable and exportable.
CREATE TABLE IF NOT EXISTS import_profile (
    name       TEXT PRIMARY KEY,
    spec_json  TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- GPS tracks (GPX), matched to recordings by time.
CREATE TABLE IF NOT EXISTS track (
    id INTEGER PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL, source TEXT,
    device_id INTEGER REFERENCES device(id) ON DELETE SET NULL,
    start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, n_points INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS track_point (
    track_id INTEGER NOT NULL REFERENCES track(id) ON DELETE CASCADE,
    t_ms INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, alt REAL
);
CREATE INDEX IF NOT EXISTS track_point_t ON track_point(track_id, t_ms);

-- Spectrogram thumbnails for the library grid (cache; safe to delete). `data`: w*h bytes, row 0 = top
-- (highest frequency), 0 = quiet .. 255 = loud.
CREATE TABLE IF NOT EXISTS thumb (
    recording_id INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    w INTEGER NOT NULL, h INTEGER NOT NULL, max_hz REAL NOT NULL, data BLOB NOT NULL, created_ms INTEGER NOT NULL,
    PRIMARY KEY (recording_id, w, h, max_hz)
);

-- Where recordings come from (plan: SignaVis-lab/plans/import-sources/plan.md). One source per root:
-- kind = transport (folder / webdav / phones / server), format = how files are read (profile / birdnet-live / server).
-- No secrets here: passwords stay in the system keychain.
CREATE TABLE IF NOT EXISTS source (
    id          INTEGER PRIMARY KEY,
    uid         TEXT NOT NULL UNIQUE,
    root_id     INTEGER NOT NULL UNIQUE REFERENCES root(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('folder', 'webdav', 'phones', 'server')),
    format      TEXT NOT NULL,
    name        TEXT NOT NULL,
    config_json TEXT,
    created_at  INTEGER NOT NULL,
    last_run_ms INTEGER,
    last_error  TEXT
);
-- Provenance, n:m: the same BirdNET Live session can arrive via an online folder and from the phone.
CREATE TABLE IF NOT EXISTS source_recording (
    source_id     INTEGER NOT NULL REFERENCES source(id) ON DELETE CASCADE,
    recording_id  INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    import_id     INTEGER REFERENCES import_batch(id),
    first_seen_ms INTEGER NOT NULL,
    PRIMARY KEY (source_id, recording_id)
);
CREATE INDEX IF NOT EXISTS source_recording_rec ON source_recording(recording_id);
CREATE INDEX IF NOT EXISTS source_recording_import ON source_recording(import_id);
CREATE INDEX IF NOT EXISTS asset_import ON asset(import_id);
CREATE INDEX IF NOT EXISTS label_detection ON label(detection_id);

-- Analysis results (crate aw-analysis). Both are caches: they can be computed again from the audio.
-- Measurements of a call: `item` = 'l:' + label uid or 'd:' + detection id; `box` is what was measured
-- ("t0|t1|f0|f1"), so a label moved afterwards is measured again; `v` = version of the definitions.
CREATE TABLE IF NOT EXISTS call_measure (
    item        TEXT PRIMARY KEY,
    box         TEXT NOT NULL,
    v           INTEGER NOT NULL,
    values_json TEXT                 -- NULL: nothing to measure (outside the file, silent)
);
-- SQLite gives the ids of deleted detections out again: their values must not wait for the next one.
CREATE TRIGGER IF NOT EXISTS detection_measure_gone AFTER DELETE ON detection
BEGIN DELETE FROM call_measure WHERE item = 'd:' || OLD.id; END;
-- Soundscape indices per piece of `segment_s` seconds of a recording.
CREATE TABLE IF NOT EXISTS soundscape (
    recording_id  INTEGER NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    segment_s     REAL NOT NULL,
    v             INTEGER NOT NULL,
    sample_rate   INTEGER NOT NULL,
    segments_json TEXT NOT NULL,     -- [] = digital silence
    PRIMARY KEY (recording_id, segment_s)
);

-- Projects on a SignaVis server that this catalog follows (server.rs). The token stays in the keychain.
CREATE TABLE IF NOT EXISTS server_link (
    id               INTEGER PRIMARY KEY,
    address          TEXT NOT NULL,
    project          INTEGER NOT NULL,           -- id on the server
    project_uid      TEXT NOT NULL UNIQUE,
    name             TEXT NOT NULL,
    mounts_json      TEXT NOT NULL DEFAULT '{}', -- machine -> the server's data folder as seen there
    active           INTEGER NOT NULL DEFAULT 1, -- 0: disconnected, the copy stays
    recordings_stamp TEXT,                       -- state of the recordings last copied completely
    last_sync_ms     INTEGER,
    last_error       TEXT,
    created_at       INTEGER NOT NULL,
    share_labels     INTEGER NOT NULL DEFAULT 0, -- own labels go to the server, those of others come here
    labels_rev       INTEGER NOT NULL DEFAULT 0, -- last change of a label on the server that was taken
    labels_seen      TEXT                        -- number and times of the own labels when all were sent
);
-- Rows here and their ids there. `stamp`: the server's row as last seen; only a changed one is written again.
CREATE TABLE IF NOT EXISTS server_root (
    root_id   INTEGER PRIMARY KEY REFERENCES root(id) ON DELETE CASCADE,
    link_id   INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL,
    UNIQUE (link_id, remote_id)
);
CREATE TABLE IF NOT EXISTS server_site (
    link_id   INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL,
    site_id   INTEGER NOT NULL REFERENCES site(id) ON DELETE CASCADE,
    stamp     TEXT NOT NULL,
    there_json TEXT,                             -- position, elevation and notes there, and those here, when they were last compared:
    here_json  TEXT,                             -- shows which side changed something since
    PRIMARY KEY (link_id, remote_id)
);
CREATE INDEX IF NOT EXISTS server_site_site ON server_site(site_id);
CREATE TABLE IF NOT EXISTS server_device (
    link_id   INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL,
    device_id INTEGER NOT NULL REFERENCES device(id) ON DELETE CASCADE,
    stamp     TEXT NOT NULL,
    PRIMARY KEY (link_id, remote_id)
);
CREATE INDEX IF NOT EXISTS server_device_device ON server_device(device_id);
CREATE TABLE IF NOT EXISTS server_recording (
    recording_id INTEGER PRIMARY KEY REFERENCES recording(id) ON DELETE CASCADE,
    link_id      INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    remote_id    INTEGER NOT NULL,
    stamp        TEXT NOT NULL,
    UNIQUE (link_id, remote_id)
);
-- Labels as the server has them (share.rs).
CREATE TABLE IF NOT EXISTS server_label (
    link_id      INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    uid          TEXT NOT NULL,
    recording_id INTEGER REFERENCES recording(id) ON DELETE CASCADE,  -- goes with it: that does not delete the label there
    rev          INTEGER NOT NULL,               -- its last change there
    sent         TEXT NOT NULL,                  -- stamp of the label here at that time; '': there was none
    det          TEXT,                           -- the detection it decides about: run (uid), t0, t1, class
    waiting      TEXT,                           -- the server's row while its recording is not here yet
    PRIMARY KEY (link_id, uid)
);
CREATE INDEX IF NOT EXISTS server_label_recording ON server_label(recording_id);
-- State of each block of recording ids last copied completely.
CREATE TABLE IF NOT EXISTS server_block (
    link_id INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    block   INTEGER NOT NULL,
    stamp   TEXT NOT NULL,
    PRIMARY KEY (link_id, block)
);
CREATE TABLE IF NOT EXISTS server_run (
    link_id   INTEGER NOT NULL REFERENCES server_link(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL,
    run_id    INTEGER REFERENCES run(id) ON DELETE SET NULL,   -- NULL: deleted here, not copied again
    stamp     TEXT,                                            -- state last copied completely
    PRIMARY KEY (link_id, remote_id)
);
CREATE INDEX IF NOT EXISTS server_run_run ON server_run(run_id);
