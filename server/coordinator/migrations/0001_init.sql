-- SignaVis coordinator, schema 1. Follows the Lite catalog (aw-catalog, ADR 002): same names and
-- meanings, `uid` identifies rows across machines, times are UTC milliseconds. Added: projects,
-- tokens, workers, and a job queue many workers share.

CREATE TABLE project (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    created_at BIGINT NOT NULL
);

CREATE TABLE api_token (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user', 'worker')),
    hash BYTEA NOT NULL UNIQUE,         -- SHA-256; the token itself is shown once and never stored
    created_at BIGINT NOT NULL
);

-- A folder with recordings below the coordinator's data folder.
CREATE TABLE root (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    path TEXT NOT NULL,                 -- relative to the data folder
    profile JSONB NOT NULL,             -- import profile (aw_catalog::profile_spec)
    created_at BIGINT NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE asset (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    root_id BIGINT NOT NULL REFERENCES root(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    size BIGINT NOT NULL,
    mtime BIGINT NOT NULL,
    quick_hash TEXT,
    status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'missing')),
    UNIQUE (root_id, rel_path)
);

CREATE TABLE site (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    lat DOUBLE PRECISION, lon DOUBLE PRECISION, elevation DOUBLE PRECISION,
    notes TEXT,
    UNIQUE (project_id, name)
);
CREATE TABLE device (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    model TEXT, serial TEXT, notes TEXT,
    UNIQUE (project_id, name)
);

CREATE TABLE recording (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    asset_id BIGINT NOT NULL UNIQUE REFERENCES asset(id) ON DELETE CASCADE,
    duration_s DOUBLE PRECISION, sample_rate INTEGER, channels INTEGER,
    header_error TEXT,                  -- the file can be read but not understood; not tried again until it changes
    start_ms BIGINT,
    local_offset_min INTEGER,
    header_offset_min INTEGER,          -- written by the recorder; wins over the profile's clock
    wall_ms BIGINT,                     -- recorder clock as if UTC
    tz TEXT,
    site_id BIGINT REFERENCES site(id) ON DELETE SET NULL,
    device_id BIGINT REFERENCES device(id) ON DELETE SET NULL,
    lat DOUBLE PRECISION, lon DOUBLE PRECISION, alt DOUBLE PRECISION   -- own position; wins over the site's
);
CREATE INDEX recording_project ON recording(project_id, id);
CREATE INDEX recording_site_time ON recording(site_id, start_ms);
CREATE INDEX recording_device ON recording(device_id);

CREATE TABLE meta (
    recording_id BIGINT NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    origin TEXT NOT NULL,
    PRIMARY KEY (recording_id, key)
);

-- One model with one parameter set. `uid` is the key Lite computes for the same run.
CREATE TABLE run (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, model TEXT NOT NULL, model_version TEXT, params_json TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    UNIQUE (project_id, uid)
);
CREATE TABLE run_coverage (
    run_id BIGINT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    recording_id BIGINT NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    done_at BIGINT NOT NULL,
    PRIMARY KEY (run_id, recording_id)
);
CREATE INDEX run_coverage_recording ON run_coverage(recording_id);
CREATE TABLE detection (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id BIGINT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    recording_id BIGINT NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    t0 DOUBLE PRECISION NOT NULL, t1 DOUBLE PRECISION NOT NULL,
    f0 DOUBLE PRECISION, f1 DOUBLE PRECISION,
    class TEXT NOT NULL, score DOUBLE PRECISION NOT NULL,
    review TEXT
);
CREATE INDEX detection_run_class_score ON detection(run_id, class, score);
CREATE INDEX detection_recording ON detection(recording_id);

CREATE TABLE worker (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    version TEXT NOT NULL,
    capabilities JSONB NOT NULL,
    last_seen TIMESTAMPTZ NOT NULL
);

CREATE TABLE job (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,                 -- scan (done by the coordinator) / birdnet (done by workers)
    label TEXT NOT NULL,
    root_id BIGINT REFERENCES root(id) ON DELETE CASCADE,   -- scan
    params JSONB NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,                    -- higher first
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    run_id BIGINT REFERENCES run(id) ON DELETE SET NULL,    -- both set by the first worker
    model TEXT,
    total INTEGER NOT NULL DEFAULT 0,                       -- recordings
    report JSONB,                                           -- scan: what was found
    last_error TEXT,
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL, started_at BIGINT, finished_at BIGINT
);
CREATE INDEX job_project ON job(project_id, id);
-- one scan per folder at a time
CREATE UNIQUE INDEX job_open_scan ON job(root_id) WHERE kind = 'scan' AND status IN ('queued', 'running');

-- Part of a job, held by one worker at a time under a lease.
CREATE TABLE task (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    job_id BIGINT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    recording_ids BIGINT[] NOT NULL,
    n_done INTEGER NOT NULL DEFAULT 0,                      -- computed, failed or known before
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'leased', 'done', 'failed', 'cancelled')),
    not_before TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease UUID, lease_until TIMESTAMPTZ,
    worker_id BIGINT REFERENCES worker(id) ON DELETE SET NULL,
    current_id BIGINT,                  -- recording being computed: the suspect when the worker disappears; kept while the task waits
    lost INTEGER NOT NULL DEFAULT 0,    -- leases that ran out at this recording
    given_up INTEGER NOT NULL DEFAULT 0 -- recordings given up in a row
);
CREATE INDEX task_job ON task(job_id, status);
CREATE INDEX task_queued ON task(job_id, id) WHERE status = 'queued';
CREATE INDEX task_leased ON task(lease_until) WHERE status = 'leased';

-- Recordings a job could not compute.
CREATE TABLE job_error (
    job_id BIGINT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    recording_id BIGINT NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    message TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (job_id, recording_id)
);
