-- Who takes part in which project. Administrators of the server see every project without being listed.
CREATE TABLE project_member (
    project_id BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    token_id BIGINT NOT NULL REFERENCES api_token(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('manager', 'member')),
    added_at BIGINT NOT NULL,
    PRIMARY KEY (project_id, token_id)
);
CREATE INDEX project_member_token ON project_member(token_id);

-- To the minute; tells which tokens nobody uses any more.
ALTER TABLE api_token ADD COLUMN last_seen BIGINT;

-- Until now every token opened every project: nobody loses one by the update.
INSERT INTO project_member(project_id, token_id, role, added_at)
    SELECT p.id, t.id, 'member', (EXTRACT(EPOCH FROM now()) * 1000)::bigint FROM project p CROSS JOIN api_token t WHERE t.role = 'user';
