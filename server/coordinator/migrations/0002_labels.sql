-- Labels that the people of a project share. `rev` counts the changes of a project: a client asks for
-- everything after the last one it has seen. Deleted labels stay as a mark, with what they were.
ALTER TABLE project ADD COLUMN label_rev BIGINT NOT NULL DEFAULT 0;
CREATE TABLE label (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,                  -- given by the client that made it
    recording_id BIGINT NOT NULL REFERENCES recording(id) ON DELETE CASCADE,
    t0 DOUBLE PRECISION NOT NULL, t1 DOUBLE PRECISION NOT NULL,
    f0 DOUBLE PRECISION, f1 DOUBLE PRECISION,
    class TEXT NOT NULL,
    polarity TEXT NOT NULL CHECK (polarity IN ('present', 'absent', 'unsure')),
    source TEXT NOT NULL,               -- manual / accepted / agile
    layer TEXT, annotator TEXT,
    det JSONB,                          -- the detection it decides about: run (uid), t0, t1, class
    extra JSONB NOT NULL,               -- the label as the editor keeps it
    created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
    updated_by TEXT NOT NULL,           -- name of the access token
    deleted BOOLEAN NOT NULL DEFAULT false,
    rev BIGINT NOT NULL,
    UNIQUE (project_id, uid)
);
CREATE INDEX label_rev ON label(project_id, rev);
CREATE INDEX label_recording ON label(recording_id);
