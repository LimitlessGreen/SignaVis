# SignaVis server

For groups with many recorders: one **coordinator** knows the projects, recordings, results and jobs,
any number of **workers** compute. Audio stays where it is, on the file server; both only read it.

Status: first version. It indexes folders and runs BirdNET over them. SignaVis Lite can connect to it and
manage it: projects, folders, people, jobs. Everything is also possible over the HTTP interface below. Decisions: [ADR 003](../docs/architecture/adr-003-coordinator.md).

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

A token is shown once. Creating one with the same name again replaces it. Roles: `admin` (everything), `user`
(works in the projects they are a member of), `worker` (computes).

## Who may do what

| | member | manager | administrator |
|---|---|---|---|
| see recordings and results, label, scan folders, start jobs, positions of sites | in their projects | in their projects | everywhere |
| cancel jobs | their own | all of the project | all |
| members of the project | see | add, remove, make managers | everywhere |
| projects, folders, access tokens, order of the jobs | | | yes |

Folders are for administrators because whoever can add one reaches every recording below the data folder. The order
of the jobs is, because all projects share the workers. For everyone else a project they do not belong to does not
exist (404).

**In Lite:** Browse, **Add › From a SignaVis server**, enter address and token, **Show projects**, **Manage server…**. An
administrator starts there with an empty server: create a project, **Add folder…** (Lite shows what it reads from the
file names before anything is stored), and under **Access** make a token for each person. Members and managers find
**Manage…** next to the connected project.

**On the command line:** `token create anna --role user --project "Owls 2026"` (`--project` can be repeated).

Update from a version without members: every `user` token becomes a member of every project there is, so nobody loses
access. Remove whom you do not want there. Tokens made later start without a project.

## Workers on other machines

```sh
SIGNAVIS_TOKEN=sv_… signavis-worker --server https://signavis.example.org --name lab-pc
```

With `--data-dir` (the same folder, mounted there) a worker reads the files directly; otherwise it fetches
them from the coordinator. The first start downloads the model (about 80 MB). Ctrl-C or SIGTERM gives the
task back; what was finished stays.

## SignaVis Lite

```sh
docker compose run --rm coordinator token create anna --role user --project "Owls 2026"   # one for each person
```

In Browse: **Add recordings › From a SignaVis server**, enter address and token, **Show projects**, choose one, **Connect**.
Lite copies recordings, sites and results into the open project and keeps them up to date while it runs (every
five minutes, every 30 seconds while the server computes). Browse, Review and Annotate work as with a folder:

- Audio stays on the server. Lite asks for the pieces it plays and shows, and fetches a whole file when it is
  opened in Annotate or analysed there. "Delete fetched audio" removes those again. If the data folder is also
  mounted on that computer, Lite can read it directly.
- **Run BirdNET** offers the server or this computer. Results of both with the same settings are one run.
- Coordinates, elevation and notes of a site go both ways. If a value was changed on both sides, the server's holds
  and Lite says what it replaced. The name of a site and sites added in Lite stay there.
- Labels stay in the Lite project until **Share labels with the others of this project** is ticked (in the same
  dialog). Then labels in "Mine" and what was accepted or rejected in Review go to everyone who ticked it as well,
  within about two minutes. Any of them can change and delete them. If two people change the same label, the first
  change holds; an edit wins over a deletion. Measurements, "unsure" and names of own layers are not shared. What
  was shared stays on the server, also after unticking.
- Without the server, everything copied can still be used.

The compose file publishes the service on its own machine only. `SIGNAVIS_PORT=8790` in `.env` opens it to the local
network. Lite accepts unencrypted `http://` only for addresses there; elsewhere put a reverse proxy with HTTPS in front.
Lite and the workers trust the certificate authorities the computer trusts, so one of your own works once it is
installed there. A certificate signed by itself does not.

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
| `GET /me` | whose token it is |
| `GET/POST /projects` | those one belongs to, with the own `role`; administrators: all |
| `GET /projects/{id}/members`, `PUT/DELETE /projects/{id}/members/{token id}` | `{"role": "member"}` or `"manager"`; `…/members/candidates`: who can be added |
| `GET/POST /tokens`, `POST /tokens/{id}/renew`, `DELETE /tokens/{id}` | administrators; `{"name": "anna", "role": "user"}`, the answer holds the token |
| `GET /folders?path=`, `POST /folders/look` | administrators; the folders in the data folder, and what a `profile` reads from the first 5000 file names of `path` |
| `GET/POST /projects/{id}/roots`, `POST /roots/{id}/scan` | folders; scan again whenever files were added |
| `GET /projects/{id}/sites`, `PATCH /sites/{id}`, `GET /projects/{id}/devices` | `lat`, `lon`, `elevation`, `notes`; `null` clears. With `was` (the values the change starts from) it is refused (409) if someone else changed them |
| `GET /projects/{id}/recordings` | `root`, `site`, `device`, `fromMs`, `toMs`; `before`: only smaller ids |
| `GET /projects/{id}/recordings/blocks` | a stamp for every 1000 ids: which part of the list changed |
| `GET/POST /projects/{id}/labels` | shared labels: changes after number `after`; send up to 1000 changes, one answer each |
| `GET /recordings/{id}/audio` | the file, with Range |
| `GET /recordings/{id}/clip` | `t0`, `t1`: a piece as WAV |
| `GET /recordings/{id}/picture` | `w`, `h`, `maxHz`, `t0`, `t1`: a spectrogram as bytes |
| `GET /projects/{id}/state` | what a copy needs to see what changed |
| `GET /runs/{id}/coverage`, `POST /runs/{id}/results` | what a run has computed; the results of up to 200 `recordings` |
| `GET/POST /projects/{id}/jobs` | `filter`: `ids`, `roots`, `sites`, `devices`, `fromMs`, `toMs`; `priority`: higher first (above 0: administrators) |
| `GET/PATCH /jobs/{id}`, `GET /jobs/{id}/errors`, `POST /jobs/{id}/cancel` | `PATCH`: `priority`, administrators |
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
