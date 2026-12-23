# SignaVis server

For groups with many recorders: one **coordinator** knows the projects, recordings, results and jobs,
any number of **workers** compute. Audio stays where it is, on the file server; both only read it.

Status: first version. It indexes folders and runs BirdNET over them. SignaVis Lite cannot connect
to it yet; use the HTTP interface below. Decisions: [ADR 003](../docs/architecture/adr-003-coordinator.md).

| Folder | What |
|---|---|
| `coordinator/` | the service (Rust, axum, Postgres) with the job queue |
| `worker/` | claims tasks, runs BirdNET+ V3 with the same code and settings as SignaVis Lite |
| `protocol/` | messages between the two |

## Start with Docker

```sh
cd server
cp .env.example .env                 # set the password and the folder with the recordings
docker compose up -d --build
docker compose run --rm coordinator token create me --role admin
docker compose run --rm coordinator token create worker --role worker   # put it into .env
docker compose --profile worker up -d                                   # more: --scale worker=3
```

A token is shown once. Creating one with the same name again replaces it. Roles: `admin` (projects and
folders, and all of the following), `user` (read, scan, start and cancel jobs), `worker` (compute).

## Workers on other machines

```sh
SIGNAVIS_TOKEN=sv_… signavis-worker --server https://signavis.example.org --name lab-pc
```

With `--data-dir` (the same folder, mounted there) a worker reads the files directly; otherwise it fetches
them from the coordinator. The first start downloads the model (about 80 MB). Ctrl-C or SIGTERM gives the
task back; what was finished stays.

## Interface

`/api/v1`, JSON, `Authorization: Bearer <token>`. Lists come in pages: `?limit=` and `?after=<last id>`.

```sh
api() { curl -sS -X "$1" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "${3-}" "http://127.0.0.1:8790/api/v1$2"; }

api POST /projects '{"name": "Owls 2026"}'
# A folder below the data folder. The profile reads site, recorder and start time from the paths,
# as the import in SignaVis Lite.
api POST /projects/1/roots '{"name": "NAS", "path": "owls", "profile": {
  "name": "ours", "patterns": ["{site}/{rec}_{t:%Y%m%d_%H%M%S}.wav"], "utcOffsetMin": 60,
  "mappings": [{"field": "site", "role": "site"}, {"field": "rec", "role": "device"}, {"field": "t", "role": "start"}]}}'
# The scan is a job. Go on when its status is "done"; lastError says why it "failed".
api POST /roots/1/scan                                # answers with the job, here number 1
api GET /jobs/1
api PATCH /sites/1 '{"lat": 51.9, "lon": 8.7}'        # for BirdNET's location filter
api POST /projects/1/jobs '{"kind": "birdnet", "label": "Spring", "filter": {"sites": [1]}, "params": {"minConfidence": 0.25}}'
api GET /jobs/2
```

| Request | |
|---|---|
| `GET/POST /projects` | |
| `GET/POST /projects/{id}/roots`, `POST /roots/{id}/scan` | folders; scan again whenever files were added |
| `GET /projects/{id}/sites`, `PATCH /sites/{id}`, `GET /projects/{id}/devices` | |
| `GET /projects/{id}/recordings` | `root`, `site`, `device`, `fromMs`, `toMs` |
| `GET /recordings/{id}/audio` | the file, with Range |
| `GET/POST /projects/{id}/jobs` | `filter`: `ids`, `roots`, `sites`, `devices`, `fromMs`, `toMs`; `priority`: higher first |
| `GET /jobs/{id}`, `GET /jobs/{id}/errors`, `POST /jobs/{id}/cancel` | |
| `GET /projects/{id}/runs`, `GET /runs/{id}/classes` | |
| `GET /runs/{id}/detections` | `class`, `recording`, `minScore` |
| `GET /workers` | who computes what |
| `GET /healthz` | outside `/api/v1`, no token |

## Good to know

- The same model with the same settings is one run: a second job only computes what is missing.
- A scan drops the results of files whose content changed. Files that disappeared are only marked. As in Lite,
  the size and both ends of a file (64 KB each) decide whether its content is the same.
- A new position of a site (by more than about 100 m) drops the results made with the location filter there;
  start the job again to compute them. Recordings with a position of their own keep theirs.
- A recording at which workers disappear three times is noted as an error and left out of that job. A worker
  that cannot reach the coordinator for longer than the lease (two minutes) counts as disappeared.
- Run one coordinator per database.

## Development

```sh
docker run -d --rm --name sv-test -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 pgvector/pgvector:pg18
export SIGNAVIS_TEST_DATABASE_URL=postgres://postgres:test@$(docker port sv-test 5432)/postgres
cargo test
```

Without the variable the tests that need a database are skipped (in CI they fail).
