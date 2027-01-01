//! The coordinator over HTTP against a real Postgres. Needs SIGNAVIS_TEST_DATABASE_URL (a role that may
//! create databases); every test gets its own database and data folder. See server/README.md.

use reqwest::{Client, Method, StatusCode};
use serde_json::{Value, json};
use signavis_coordinator::{App, api, auth::{self, Role}, db, queue};
use std::path::PathBuf;
use std::time::Duration;

struct Server { base: String, app: App, http: Client, data: PathBuf, admin: String, user: String, worker: String, drop_db: (String, String) }

/// None without a database; in CI that is an error.
async fn server() -> Option<Server> {
    let Ok(url) = std::env::var("SIGNAVIS_TEST_DATABASE_URL") else {
        assert!(std::env::var("CI").is_err(), "SIGNAVIS_TEST_DATABASE_URL is not set");
        eprintln!("skipped: SIGNAVIS_TEST_DATABASE_URL is not set");
        return None;
    };
    let name = format!("sv_test_{}", uuid::Uuid::new_v4().simple());
    db::pool(&url).unwrap().get().await.unwrap().batch_execute(&format!("CREATE DATABASE {name}")).await.unwrap();
    let (server, _) = url.rsplit_once('/').unwrap();
    let pool = db::pool(&format!("{server}/{name}")).unwrap();
    db::migrate(&pool).await.unwrap();
    db::migrate(&pool).await.unwrap();   // a restart changes nothing
    let data = std::env::temp_dir().join(&name);
    std::fs::create_dir_all(&data).unwrap();
    let app = App::new(pool, data.clone(), 60);
    app.start_background();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/api/v1", listener.local_addr().unwrap());
    tokio::spawn({ let app = app.clone(); async move { axum::serve(listener, api::router(app)).await.unwrap() } });
    let token = |n: &'static str, r| { let p = app.pool.clone(); async move { auth::create_token(&p, n, r).await.unwrap() } };
    let (admin, user, worker) = (token("a", Role::Admin).await, token("u", Role::User).await, token("w", Role::Worker).await);
    Some(Server { base, app, http: Client::new(), data, admin, user, worker, drop_db: (url, name) })
}

impl Server {
    async fn call(&self, token: &str, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        let mut r = self.http.request(method.clone(), format!("{}{path}", self.base)).bearer_auth(token);
        if method != Method::GET { r = r.json(&body); }
        let r = r.send().await.unwrap();
        (r.status(), r.json().await.unwrap_or(Value::Null))
    }
    async fn ok(&self, token: &str, method: Method, path: &str, body: Value) -> Value {
        let (s, v) = self.call(token, method, path, body).await;
        assert!(s.is_success(), "{path}: {s} {v}");
        v
    }
    async fn get(&self, path: &str) -> Value { self.ok(&self.user, Method::GET, path, Value::Null).await }

    fn write(&self, path: &str, seconds: f64) { self.write_with(path, seconds, "") }

    /// `guano`: metadata as recorders write it into the file.
    fn write_with(&self, path: &str, seconds: f64, guano: &str) {
        let p = self.data.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        let n = (seconds * 8000.0) as u32 * 2;
        let mut b = b"RIFF".to_vec();
        b.extend((36 + n).to_le_bytes()); b.extend(b"WAVEfmt "); b.extend(16u32.to_le_bytes()); b.extend([1, 0, 1, 0]);
        b.extend(8000u32.to_le_bytes()); b.extend(16_000u32.to_le_bytes()); b.extend([2, 0, 16, 0]); b.extend(b"data"); b.extend(n.to_le_bytes());
        b.resize(b.len() + n as usize, 7);
        if !guano.is_empty() {
            b.extend(b"guan"); b.extend((guano.len() as u32).to_le_bytes()); b.extend(guano.as_bytes());
            b.resize(b.len().next_multiple_of(2), 0);
            let riff = b.len() as u32 - 8;
            b[4..8].copy_from_slice(&riff.to_le_bytes());
        }
        std::fs::write(p, b).unwrap();
    }

    async fn scan(&self, root: &Value) -> Value {
        let job = self.ok(&self.user, Method::POST, &format!("/roots/{}/scan", root["id"]), json!({})).await;
        for _ in 0..200 {
            let j = self.get(&format!("/jobs/{}", job["id"])).await;
            if !["queued", "running"].contains(&j["status"].as_str().unwrap()) { return j; }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("scan does not end");
    }

    /// Project with one scanned folder of `n` one-second recordings: (project id, root).
    async fn project(&self, n: usize) -> (i64, Value) {
        for i in 0..n { self.write(&format!("rec/S{}/20240501_{:02}{:02}00.wav", i % 2 + 1, i / 60, i % 60), 1.0); }
        let p = self.ok(&self.admin, Method::POST, "/projects", json!({"name": "Owls"})).await["id"].as_i64().unwrap();
        self.join(p, "u", "member").await;
        let root = self.ok(&self.admin, Method::POST, &format!("/projects/{p}/roots"), json!({"name": "NAS", "path": "rec", "profile": {
            "name": "p", "patterns": ["{site}/{t:%Y%m%d_%H%M%S}.wav"], "utcOffsetMin": 60,
            "mappings": [{"field": "site", "role": "site"}, {"field": "t", "role": "start"}]}})).await;
        let j = self.scan(&root).await;
        assert_eq!(j["status"], "done", "{j}");
        (p, root)
    }
    /// Who has the token of this name.
    async fn id_of(&self, name: &str) -> i64 {
        self.app.pool.get().await.unwrap().query_one("SELECT id FROM api_token WHERE name = $1", &[&name]).await.unwrap().get(0)
    }
    async fn join(&self, project: i64, name: &str, role: &str) {
        self.ok(&self.admin, Method::PUT, &format!("/projects/{project}/members/{}", self.id_of(name).await), json!({"role": role})).await;
    }
    async fn birdnet(&self, project: i64, extra: Value) -> i64 {
        let mut b = json!({"kind": "birdnet"});
        b.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        // only an administrator puts a job before others
        let who = if b["priority"].as_i64() > Some(0) { &self.admin } else { &self.user };
        self.ok(who, Method::POST, &format!("/projects/{project}/jobs"), b).await["id"].as_i64().unwrap()
    }
    async fn claim(&self, worker: &str, model: &str) -> Value {
        self.ok(&self.worker, Method::POST, "/worker/claim", json!({"worker": worker, "version": "1", "capabilities": [{"kind": "birdnet", "model": model, "hasGeo": true}]})).await
    }
    async fn task(&self, task: &Value, what: &str, mut body: Value) -> StatusCode {
        body["lease"] = task["lease"].clone();
        self.call(&self.worker, Method::POST, &format!("/worker/tasks/{}/{what}", task["id"]), body).await.0
    }
    async fn deliver(&self, task: &Value, rec: &Value, dets: usize) -> StatusCode {
        let d: Vec<Value> = (0..dets).map(|i| json!({"t0": i, "t1": i + 3, "class": "Strix aluco", "score": 0.5})).collect();
        self.task(task, "deliver", json!({"recordingId": rec["id"], "outcome": {"detections": d}})).await
    }
    /// As if the worker had not been heard of for too long.
    async fn lose_leases(&self) -> usize {
        let mut c = self.app.pool.get().await.unwrap();
        c.execute("UPDATE task SET lease_until = now() - interval '1 s' WHERE status = 'leased'", &[]).await.unwrap();
        let n = queue::reclaim(&mut c).await.unwrap();
        c.execute("UPDATE task SET not_before = now()", &[]).await.unwrap();
        n
    }
    async fn done(self) {
        self.app.pool.close();
        std::fs::remove_dir_all(&self.data).unwrap();
        let (url, name) = &self.drop_db;
        db::pool(url).unwrap().get().await.unwrap().batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)")).await.unwrap();
    }
}

fn recs(task: &Value) -> &Vec<Value> { task["recordings"].as_array().unwrap() }

#[tokio::test]
async fn a_folder_becomes_recordings_and_follows_its_files() {
    let Some(s) = server().await else { return };
    let (p, root) = s.project(4).await;
    let list = s.get(&format!("/projects/{p}/recordings")).await;
    assert_eq!(list.as_array().unwrap().len(), 4);
    let r = &list[0];
    assert_eq!((r["path"].as_str(), r["durationS"].as_f64(), r["sampleRate"].as_i64()), (Some("S1/20240501_000000.wav"), Some(1.0), Some(8000)));
    assert_eq!((r["startMs"].as_i64(), r["localOffsetMin"].as_i64(), r["tz"].as_str()), (Some(1_714_518_000_000), Some(60), Some("UTC+01:00")), "midnight at UTC+1");
    let sites = s.get(&format!("/projects/{p}/sites")).await;
    assert_eq!((sites[0]["name"].as_str(), sites[0]["recordings"].as_i64()), (Some("S1"), Some(2)));
    let of_site = s.get(&format!("/projects/{p}/recordings?site={}&limit=1", sites[1]["id"])).await;
    assert_eq!((of_site.as_array().unwrap().len(), of_site[0]["site"].as_i64()), (1, sites[1]["id"].as_i64()));

    // compute them, so there are results to keep or drop
    s.birdnet(p, json!({})).await;
    let t = s.claim("w1", "M").await;
    for r in recs(&t) { assert_eq!(s.deliver(&t, r, 1).await, 204); }
    let covered = |runs: Value| (runs[0]["recordings"].as_i64().unwrap(), runs[0]["detections"].as_i64().unwrap());
    let runs = format!("/projects/{p}/runs");
    assert_eq!(covered(s.get(&runs).await), (4, 4));

    // one replaced by other audio, one only touched, one removed, one new, one no audio at all
    s.write("rec/S1/20240501_000000.wav", 2.0);
    let touched = s.data.join("rec/S2/20240501_000100.wav");
    std::fs::File::open(&touched).unwrap().set_modified(std::time::SystemTime::now() + Duration::from_secs(99)).unwrap();
    std::fs::rename(s.data.join("rec/S1/20240501_000200.wav"), s.data.join("away.wav")).unwrap();
    s.write("rec/S3/20240502_000000.wav", 1.0);
    std::fs::write(s.data.join("rec/S3/notes.wav"), b"no audio").unwrap();
    let j = s.scan(&root).await;
    let rep = &j["report"];
    assert_eq!((j["status"].as_str(), rep["found"].as_i64(), rep["new"].as_i64(), rep["changed"].as_i64(), rep["missing"].as_i64()), (Some("done"), Some(5), Some(2), Some(1), Some(1)), "{j}");
    assert_eq!((rep["unmatched"].as_i64(), rep["unmatchedExamples"][0].as_str(), rep["headerErrors"].as_i64()), (Some(1), Some("S3/notes.wav"), Some(1)));
    assert_eq!(covered(s.get(&runs).await), (3, 3), "only the changed file lost its result");
    assert_eq!(s.get(&format!("/recordings/{}/audio", list[0]["id"])).await, Value::Null);

    // the file comes back with its result; an empty folder is a mount, not a clean-up
    std::fs::rename(s.data.join("away.wav"), s.data.join("rec/S1/20240501_000200.wav")).unwrap();
    assert_eq!(s.scan(&root).await["report"]["returned"], 1);
    std::fs::rename(s.data.join("rec"), s.data.join("rec2")).unwrap();
    std::fs::create_dir(s.data.join("rec")).unwrap();
    let j = s.scan(&root).await;
    assert!(j["status"] == "failed" && j["lastError"].as_str().unwrap().contains("mounted"), "{j}");
    assert_eq!(s.get(&format!("/projects/{p}/recordings")).await.as_array().unwrap().len(), 6);
    s.done().await;
}

#[tokio::test]
async fn a_job_is_computed_once_and_a_second_one_only_computes_the_rest() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(60).await;
    let sites = s.get(&format!("/projects/{p}/sites")).await;
    s.ok(&s.user, Method::PATCH, &format!("/sites/{}", sites[0]["id"]), json!({"lat": 52.0, "lon": 8.5})).await;
    let first = s.birdnet(p, json!({"filter": {"sites": [sites[0]["id"]]}, "label": "Site 1"})).await;
    let t = s.claim("w1", "M").await;
    assert_eq!((recs(&t).len(), recs(&t)[0]["lat"].as_f64(), recs(&t)[0]["path"].as_str()), (30, Some(52.0), Some("rec/S1/20240501_000000.wav")));
    assert!(s.claim("w2", "M").await.is_null(), "the only task is taken");
    for (i, r) in recs(&t).iter().enumerate() {
        assert_eq!(s.deliver(&t, r, i % 3).await, 204);
        if i == 9 {
            assert_eq!(s.deliver(&t, r, 7).await, 204, "the answer to the first try got lost");
            let j = s.get(&format!("/jobs/{first}")).await;
            assert_eq!((j["status"].as_str(), j["done"].as_i64(), j["total"].as_i64(), j["workers"].as_i64()), (Some("running"), Some(10), Some(30), Some(1)));
        }
    }
    let j = s.get(&format!("/jobs/{first}")).await;
    assert_eq!((j["status"].as_str(), j["done"].as_i64(), j["workers"].as_i64()), (Some("done"), Some(30), Some(0)));

    // everything, same settings: the same run, 30 recordings left, spread over two tasks
    let second = s.birdnet(p, json!({"params": {"minConfidence": 0.25}})).await;
    let mut seen = 0;
    loop {
        let t = s.claim("w1", "M").await;
        if t.is_null() { break; }
        for r in recs(&t) {
            seen += 1;
            assert!(r["path"].as_str().unwrap().starts_with("rec/S2/"));
            s.deliver(&t, r, 1).await;
        }
    }
    let j = s.get(&format!("/jobs/{second}")).await;
    assert_eq!((seen, j["status"].as_str(), j["done"].as_i64()), (30, Some("done"), Some(60)));
    let runs = s.get(&format!("/projects/{p}/runs")).await;
    assert_eq!((runs.as_array().unwrap().len(), runs[0]["recordings"].as_i64(), runs[0]["detections"].as_i64()), (1, Some(60), Some(60)));
    let spec = aw_catalog::runs::BirdnetParams::default().spec("M", true);
    assert_eq!(runs[0]["uid"], spec.key(), "the key Lite gives this run");
    let classes = s.get(&format!("/runs/{}/classes", runs[0]["id"])).await;
    assert_eq!((classes[0]["class"].as_str(), classes[0]["detections"].as_i64()), (Some("Strix aluco"), Some(60)));
    let page = s.get(&format!("/runs/{}/detections?class=Strix%20aluco&minScore=0.4&limit=50", runs[0]["id"])).await;
    let rest = s.get(&format!("/runs/{}/detections?after={}", runs[0]["id"], page[49]["id"])).await;
    assert_eq!((page.as_array().unwrap().len(), rest.as_array().unwrap().len()), (50, 10));

    // a third with nothing left ends at the first claim; other settings are another run
    let third = s.birdnet(p, json!({})).await;
    assert!(s.claim("w1", "M").await.is_null());
    assert_eq!(s.get(&format!("/jobs/{third}")).await["status"], "done");
    s.birdnet(p, json!({"params": {"overlap": 1.0}})).await;
    assert_eq!(recs(&s.claim("w1", "M").await).len(), 50);
    s.done().await;
}

#[tokio::test]
async fn a_lost_worker_loses_its_task_and_a_deadly_recording_is_given_up() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(5).await;
    let job = s.birdnet(p, json!({})).await;
    let old = s.claim("w1", "M").await;
    s.deliver(&old, &recs(&old)[0], 1).await;
    assert_eq!(s.task(&old, "heartbeat", json!({})).await, 204);
    assert_eq!(s.lose_leases().await, 1);
    assert_eq!(s.task(&old, "heartbeat", json!({})).await, 409);
    assert_eq!(s.deliver(&old, &recs(&old)[1], 1).await, 409);
    let t = s.claim("w2", "M").await;
    assert_eq!(recs(&t).len(), 4, "what was delivered stays");
    assert_eq!(s.deliver(&old, &recs(&old)[1], 1).await, 409, "the old lease does not work on the new one");

    // the worker dies at the next recording three times in all
    assert_eq!(s.lose_leases().await, 1);
    s.claim("w2", "M").await;
    assert_eq!(s.lose_leases().await, 1);
    let t = s.claim("w2", "M").await;
    assert_eq!((recs(&t).len(), &recs(&t)[0]["id"]), (3, &recs(&old)[2]["id"]), "the suspect is left out");
    let errors = s.get(&format!("/jobs/{job}/errors")).await;
    assert_eq!((errors.as_array().unwrap().len(), &errors[0]["recording"]), (1, &recs(&old)[1]["id"]));

    // trouble around the recordings is no error of theirs
    assert_eq!(s.task(&t, "release", json!({"reason": "NAS gone", "delaySeconds": 30})).await, 204);
    assert!(s.claim("w2", "M").await.is_null(), "not before 30 s have passed");
    assert_eq!(s.get(&format!("/jobs/{job}")).await["lastError"], "NAS gone");
    s.app.pool.get().await.unwrap().execute("UPDATE task SET not_before = now()", &[]).await.unwrap();
    let t = s.claim("w2", "M").await;
    assert_eq!(s.task(&t, "deliver", json!({"recordingId": recs(&t)[0]["id"], "outcome": {"error": "broken file"}})).await, 204);
    for r in &recs(&t)[1..] { s.deliver(&t, r, 0).await; }
    let j = s.get(&format!("/jobs/{job}")).await;
    assert_eq!((j["status"].as_str(), j["done"].as_i64(), j["errors"].as_i64()), (Some("done"), Some(5), Some(2)));

    // nothing but dying workers: the task fails instead of going on for ever
    let job = s.birdnet(p, json!({"params": {"minConfidence": 0.5}})).await;
    let mut lost = 0;
    while !s.claim("w3", "M").await.is_null() { lost += s.lose_leases().await; }
    let j = s.get(&format!("/jobs/{job}")).await;
    assert_eq!((lost, j["status"].as_str(), j["errors"].as_i64()), (9, Some("failed"), Some(3)), "{j}");
    s.done().await;
}

#[tokio::test]
async fn cancelling_takes_the_task_away_and_models_do_not_mix() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(60).await;
    let job = s.birdnet(p, json!({})).await;
    let t = s.claim("w1", "M1").await;
    assert!(s.claim("w2", "M2").await.is_null(), "the job belongs to model M1 now");
    assert_eq!(recs(&s.claim("w3", "M1").await).len(), 10);
    s.deliver(&t, &recs(&t)[0], 2).await;
    let urgent = s.birdnet(p, json!({"priority": 5})).await;
    let u = s.claim("w2", "M2").await;
    assert_eq!(u["jobId"].as_i64(), Some(urgent));
    let j = s.ok(&s.user, Method::POST, &format!("/jobs/{job}/cancel"), json!({})).await;
    assert_eq!((j["status"].as_str(), j["done"].as_i64()), (Some("cancelled"), Some(1)));
    assert_eq!(s.deliver(&t, &recs(&t)[1], 1).await, 409);
    assert!(s.claim("w1", "M1").await.is_null());
    assert_eq!(s.call(&s.user, Method::POST, &format!("/jobs/{job}/cancel"), json!({})).await.0, 409, "already ended");
    let foreign = json!({"recordingId": 999_999, "outcome": {"error": "x"}});
    assert_eq!(s.task(&u, "deliver", foreign).await, 400);
    let workers = s.get("/workers").await;
    assert_eq!((workers.as_array().unwrap().len(), workers[1]["tasks"][0]["job"].as_i64()), (3, Some(urgent)));
    s.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_workers_share_two_jobs_without_doing_anything_twice() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(600).await;
    let jobs = [s.birdnet(p, json!({})).await, s.birdnet(p, json!({"params": {"overlap": 1.0}})).await];
    let s = std::sync::Arc::new(s);
    let workers: Vec<_> = (0..12).map(|w| { let s = s.clone(); tokio::spawn(async move {
        let mut n = 0;
        loop {
            let t = s.claim(&format!("w{w}"), "M").await;
            if t.is_null() { return n; }
            for r in recs(&t) { assert_eq!(s.deliver(&t, r, 2).await, 204); n += 1; }
        }
    }) }).collect();
    let mut delivered = 0;
    for w in workers { delivered += w.await.unwrap(); }
    assert_eq!(delivered, 1200);
    for j in jobs {
        let j = s.get(&format!("/jobs/{j}")).await;
        assert_eq!((j["status"].as_str(), j["done"].as_i64(), j["errors"].as_i64()), (Some("done"), Some(600), Some(0)));
    }
    let runs = s.get(&format!("/projects/{p}/runs")).await;
    for r in runs.as_array().unwrap() { assert_eq!((r["recordings"].as_i64(), r["detections"].as_i64()), (Some(600), Some(1200))); }
    std::sync::Arc::into_inner(s).unwrap().done().await;
}

#[tokio::test]
async fn tokens_open_only_what_their_role_needs() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(1).await;
    let get = Method::GET;
    assert_eq!(s.call("sv_wrong", get.clone(), "/projects", Value::Null).await.0, 401);
    assert_eq!(s.http.get(format!("{}/projects", s.base)).send().await.unwrap().status(), 401);
    assert_eq!(s.call(&s.user, Method::POST, "/projects", json!({"name": "x"})).await.0, 403);
    assert_eq!(s.call(&s.worker, get.clone(), "/projects", Value::Null).await.0, 403);
    assert_eq!(s.call(&s.user, Method::POST, "/worker/claim", json!({"worker": "x", "version": "1", "capabilities": []})).await.0, 403);
    assert_eq!(s.call(&s.admin, Method::POST, "/projects", json!({"name": "Owls"})).await.0, 409);
    assert_eq!(s.call(&s.admin, Method::POST, "/projects", json!({"name": " "})).await.0, 400);
    for path in ["../..", "/etc", "rec/../../x"] {
        assert_eq!(s.call(&s.admin, Method::POST, &format!("/projects/{p}/roots"), json!({"name": "x", "path": path})).await.0, 400, "{path}");
    }
    assert_eq!(s.call(&s.admin, Method::POST, &format!("/projects/{p}/roots"), json!({"name": "x", "path": "gone"})).await.0, 404);
    for bad in [json!({"kind": "nope"}), json!({"kind": "birdnet", "params": {"overlap": 3.0}}), json!({"kind": "birdnet", "filter": {"ids": []}}), json!({"kind": "birdnet", "filter": {"site": 1}})] {
        assert!(s.call(&s.user, Method::POST, &format!("/projects/{p}/jobs"), bad.clone()).await.0.is_client_error(), "{bad}");
    }

    // audio: whole, in part, and 503 while the folder is gone
    let id = s.get(&format!("/projects/{p}/recordings")).await[0]["id"].clone();
    let url = format!("{}/recordings/{id}/audio", s.base);
    let whole = s.http.get(&url).bearer_auth(&s.worker).send().await.unwrap();
    assert_eq!((whole.status().as_u16(), whole.bytes().await.unwrap().len()), (200, 16_044));
    let part = s.http.get(&url).bearer_auth(&s.user).header("Range", "bytes=0-3").send().await.unwrap();
    assert_eq!((part.status().as_u16(), &part.bytes().await.unwrap()[..]), (206, &b"RIFF"[..]));
    std::fs::rename(s.data.join("rec"), s.data.join("off")).unwrap();
    assert_eq!(s.http.get(&url).bearer_auth(&s.worker).send().await.unwrap().status(), 503);
    std::fs::create_dir(s.data.join("rec")).unwrap();
    assert_eq!(s.http.get(&url).bearer_auth(&s.worker).send().await.unwrap().status(), 503, "an unmounted folder is still there, but empty");
    s.write("rec/other.wav", 1.0);
    assert_eq!(s.http.get(&url).bearer_auth(&s.worker).send().await.unwrap().status(), 404);

    // a new token of the same name replaces the old one
    let new = auth::create_token(&s.app.pool, "u", Role::User).await.unwrap();
    assert_eq!((s.call(&s.user, get.clone(), "/projects", Value::Null).await.0.as_u16(), s.call(&new, get, "/projects", Value::Null).await.0.as_u16()), (401, 200));
    s.done().await;
}

#[tokio::test]
async fn results_of_replaced_audio_do_not_come_back() {
    let Some(s) = server().await else { return };
    let name = "rec/S1/20240501_000000.wav";
    s.write_with(name, 1.0, "GUANO|Version: 1.0\nTimestamp: 2024-05-01T00:00:00+02:00\nLoc Position: 47.5 11.25\n");
    let p = s.ok(&s.admin, Method::POST, "/projects", json!({"name": "Owls"})).await["id"].as_i64().unwrap();
    s.join(p, "u", "member").await;
    let root = s.ok(&s.admin, Method::POST, &format!("/projects/{p}/roots"), json!({"name": "NAS", "path": "rec", "profile": {
        "name": "p", "patterns": ["{site}/{t:%Y%m%d_%H%M%S}.wav"], "utcOffsetMin": 60,
        "mappings": [{"field": "site", "role": "site"}, {"field": "t", "role": "start"}]}})).await;
    assert_eq!(s.scan(&root).await["status"], "done");
    let recording = async || s.get(&format!("/projects/{p}/recordings")).await[0].clone();
    let r = recording().await;
    assert_eq!((r["lat"].as_f64(), r["localOffsetMin"].as_i64(), r["startMs"].as_i64()), (Some(47.5), Some(120), Some(1_714_514_400_000)), "{r}");

    // the file is replaced while a worker computes the old one
    let job = s.birdnet(p, json!({})).await;
    let old = s.claim("w1", "M").await;
    s.write(name, 2.0);
    assert_eq!(s.scan(&root).await["report"]["changed"], 1);
    assert_eq!(s.deliver(&old, &r, 3).await, 409);
    let r = recording().await;
    assert_eq!((&r["lat"], r["localOffsetMin"].as_i64(), r["startMs"].as_i64(), r["durationS"].as_f64()), (&Value::Null, Some(60), Some(1_714_518_000_000), Some(2.0)), "nothing of the old header is left");
    let t = s.claim("w1", "M").await;
    assert_eq!(recs(&t)[0]["size"].as_i64(), Some(32_044));
    assert_eq!(s.deliver(&t, &r, 1).await, 204);
    assert_eq!((s.get(&format!("/jobs/{job}")).await["status"].as_str(), s.get(&format!("/projects/{p}/runs")).await[0]["detections"].as_i64()), (Some("done"), Some(1)));
    s.done().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_that_cannot_be_read_right_now_is_read_by_the_next_scan() {
    use std::os::unix::fs::PermissionsExt;
    let Some(s) = server().await else { return };
    let (p, root) = s.project(2).await;
    s.birdnet(p, json!({})).await;
    let t = s.claim("w1", "M").await;
    for r in recs(&t) { s.deliver(&t, r, 1).await; }

    let lock = |path: &str, mode| std::fs::set_permissions(s.data.join(path), std::fs::Permissions::from_mode(mode)).unwrap();
    let (known, new) = ("rec/S1/20240501_000000.wav", "rec/S1/20240503_000000.wav");
    std::fs::File::open(s.data.join(known)).unwrap().set_modified(std::time::SystemTime::now() + Duration::from_secs(99)).unwrap();
    s.write(new, 1.0);
    lock(known, 0); lock(new, 0);
    if std::fs::File::open(s.data.join(new)).is_ok() { eprintln!("skipped: root reads everything"); return s.done().await; }
    let rep = s.scan(&root).await["report"].clone();
    assert_eq!((rep["changed"].as_i64(), rep["headerErrors"].as_i64(), rep["errors"].as_array().unwrap().len()), (Some(0), Some(0), 2), "{rep}");
    assert_eq!(s.get(&format!("/projects/{p}/runs")).await[0]["detections"], 2, "unreadable is not changed");
    lock(known, 0o644); lock(new, 0o644);
    let rep = s.scan(&root).await["report"].clone();
    assert_eq!((rep["changed"].as_i64(), rep["headersRead"].as_i64(), rep["errors"].as_array().unwrap().len()), (Some(0), Some(1), 0), "{rep}");
    s.done().await;
}

#[tokio::test]
async fn a_new_position_of_a_site_drops_what_the_location_filter_decided() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(4).await;
    let site = s.get(&format!("/projects/{p}/sites")).await[0]["id"].clone();
    let place = async |lat: f64| s.ok(&s.user, Method::PATCH, &format!("/sites/{site}"), json!({"lat": lat, "lon": 8.5})).await;
    place(52.0).await;
    for params in [json!({}), json!({"useGeo": false})] {
        s.birdnet(p, json!({"params": params})).await;
        let t = s.claim("w1", "M").await;
        for r in recs(&t) { assert_eq!(s.deliver(&t, r, 1).await, 204); }
    }
    let results = async || { let r = s.get(&format!("/projects/{p}/runs")).await; (r[1]["detections"].as_i64().unwrap(), r[0]["detections"].as_i64().unwrap()) };
    place(52.0001).await;
    assert_eq!(results().await, (4, 4), "the same place");

    // a worker that still has the old position loses its task
    s.birdnet(p, json!({"params": {"minConfidence": 0.5}})).await;
    let t = s.claim("w1", "M").await;
    place(47.0).await;
    assert_eq!(s.deliver(&t, &recs(&t)[0], 1).await, 409);
    let r = s.get(&format!("/projects/{p}/runs")).await;
    assert_eq!((r[2]["detections"].as_i64(), r[1]["detections"].as_i64()), (Some(2), Some(4)), "the other site and the run without the filter stay");
    let t = s.claim("w1", "M").await;
    assert_eq!((recs(&t).len(), recs(&t)[0]["lat"].as_f64()), (4, Some(47.0)));
    for r in recs(&t) { s.deliver(&t, r, 1).await; }
    s.birdnet(p, json!({})).await;
    assert_eq!(recs(&s.claim("w1", "M").await).len(), 2, "only that site is computed again");

    // single fields; what is left out stays, null clears, coordinates only as a pair
    let patch = async |body: Value| s.call(&s.user, Method::PATCH, &format!("/sites/{site}"), body).await;
    let (_, v) = patch(json!({"notes": "pond"})).await;
    assert_eq!((v["lat"].as_f64(), v["notes"].as_str()), (Some(47.0), Some("pond")));
    for bad in [json!({"lat": 1.0}), json!({"lat": 1.0, "lon": null}), json!({"lat": 91.0, "lon": 1.0}), json!({"name": "x"})] { assert!(patch(bad.clone()).await.0.is_client_error(), "{bad}"); }
    assert_eq!(patch(json!({"notes": "x", "was": {"notes": "lake"}})).await.0, 409);
    let (_, v) = patch(json!({"notes": null, "was": {"notes": "pond", "lat": 47.0, "elevation": null}})).await;
    assert_eq!((v["notes"].clone(), v["lat"].as_f64()), (Value::Null, Some(47.0)));
    s.lose_leases().await;
    patch(json!({"lat": null, "lon": null})).await;
    let t = s.claim("w1", "M").await;
    assert!(recs(&t).iter().any(|r| r["lat"].is_null()), "{t}");
    s.done().await;
}

#[tokio::test]
async fn a_worker_with_two_models_gets_the_one_the_job_is_bound_to() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(60).await;
    s.birdnet(p, json!({})).await;
    s.claim("w1", "M2").await;
    let both = json!({"worker": "w2", "version": "1", "capabilities": [{"kind": "birdnet", "model": "M1"}, {"kind": "birdnet", "model": "M2"}]});
    let t = tokio::time::timeout(Duration::from_secs(10), s.ok(&s.worker, Method::POST, "/worker/claim", both)).await.expect("the claim never ends");
    assert_eq!(recs(&t).len(), 10);
    s.done().await;
}

#[tokio::test]
async fn lost_leases_count_against_the_recording_they_were_lost_at() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(3).await;
    let job = s.birdnet(p, json!({})).await;
    let first = recs(&s.claim("w1", "M").await)[0].clone();
    s.lose_leases().await;
    // given back in between: still the same suspect
    let t = s.claim("w1", "M").await;
    s.task(&t, "release", json!({})).await;
    s.claim("w1", "M").await;
    s.lose_leases().await;
    // another job computes that recording meanwhile
    s.birdnet(p, json!({"priority": 5, "filter": {"ids": [first["id"]]}})).await;
    let t = s.claim("w2", "M").await;
    assert_eq!((recs(&t).len(), s.deliver(&t, &first, 1).await.as_u16()), (1, 204));
    let next = recs(&s.claim("w1", "M").await)[0].clone();
    assert_ne!(next["id"], first["id"]);
    s.lose_leases().await;
    assert_eq!(s.get(&format!("/jobs/{job}/errors")).await, json!([]), "one loss at this recording, not three");
    s.lose_leases().await;
    for _ in 0..2 { s.claim("w1", "M").await; s.lose_leases().await; }
    assert_eq!(s.get(&format!("/jobs/{job}/errors")).await[0]["recording"], next["id"]);
    s.done().await;
}

// ── A client with a copy (SignaVis Lite) ──────────────────────────────────

/// What Lite does over HTTP, with the code that Lite uses.
struct LiteClient { base: String, token: String, http: Client, rt: tokio::runtime::Handle }
impl LiteClient {
    fn send(&self, r: reqwest::RequestBuilder) -> aw_catalog::Result<Vec<u8>> {
        self.rt.block_on(async { Ok(r.bearer_auth(&self.token).send().await?.error_for_status()?.bytes().await?.to_vec()) })
    }
}
impl aw_catalog::server::Remote for LiteClient {
    fn get(&self, path: &str) -> aw_catalog::Result<Vec<u8>> { self.send(self.http.get(format!("{}{path}", self.base))) }
    fn post(&self, path: &str, body: &Value) -> aw_catalog::Result<Vec<u8>> { self.send(self.http.post(format!("{}{path}", self.base)).json(body)) }
    fn patch(&self, path: &str, body: &Value) -> aw_catalog::Result<Vec<u8>> { self.send(self.http.patch(format!("{}{path}", self.base)).json(body)) }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_keeps_a_copy() {
    use aw_catalog::{Catalog, server};
    use std::sync::{Arc, Mutex, atomic::AtomicBool};
    let Some(s) = server().await else { return };
    let (p, root) = s.project(5).await;
    let remote = Arc::new(LiteClient { base: s.base.clone(), token: s.user.clone(), http: s.http.clone(), rt: tokio::runtime::Handle::current() });
    let cat = Arc::new(Mutex::new(Catalog::open_in_memory().unwrap()));
    let state: server::State = serde_json::from_value(s.get(&format!("/projects/{p}/state")).await).unwrap();
    let link = server::connect(&cat.lock().unwrap(), &s.base, &state, None, "m").unwrap();
    let copy = || {
        let (cat, remote, dir) = (cat.clone(), remote.clone(), s.data.join("lite"));
        async move {
            tokio::task::spawn_blocking(move || server::Sync { cat: &cat, link, remote: &*remote, project_dir: &dir, machine: "m", cancel: &AtomicBool::new(false) }.run(&mut |_| {}).unwrap()).await.unwrap()
        }
    };
    let get = |sql: &str| cat.lock().unwrap().conn.query_row(sql, [], |r| r.get::<_, String>(0)).unwrap();

    let r = copy().await;
    assert_eq!((r.new, r.results), (5, 0));
    // the list in parts: what one part says is what the ids in it are
    let blocks = s.get(&format!("/projects/{p}/recordings/blocks")).await;
    assert_eq!((blocks[0][0].clone(), blocks[0][1].clone()), (json!(0), s.get(&format!("/projects/{p}/state")).await["recordings"].clone()));
    let all = s.get(&format!("/projects/{p}/recordings")).await;
    assert_eq!(s.get(&format!("/projects/{p}/recordings?before={}", all[2]["id"])).await.as_array().unwrap().len(), 2);
    assert_eq!(get("SELECT group_concat(x) FROM (SELECT s.name || ' ' || r.duration_s || ' ' || r.start_ms x FROM recording r JOIN site s ON s.id = r.site_id ORDER BY r.start_ms LIMIT 2)"),
        "S1 1.0 1714518000000,S2 1.0 1714518060000");
    assert!(copy().await.is_empty());

    // results come as they are delivered, also of recordings without a find
    let job = s.birdnet(p, json!({})).await;
    let task = s.claim("w1", "BirdNET").await;
    for (i, r) in recs(&task).iter().take(3).enumerate() { assert_eq!(s.deliver(&task, r, i).await, StatusCode::NO_CONTENT); }
    let r = copy().await;
    assert_eq!((r.new + r.changed, r.results, r.detections, r.open_jobs), (0, 3, 3, 1));
    for (i, r) in recs(&task).iter().skip(3).enumerate() { assert_eq!(s.deliver(&task, r, i).await, StatusCode::NO_CONTENT); }
    let r = copy().await;
    assert_eq!((r.results, r.detections, r.open_jobs), (2, 1, 0));
    assert_eq!(s.get(&format!("/jobs/{job}")).await["status"], "done");
    // the key of the run is the one Lite computes for the same settings: it will not compute them again
    let spec = aw_catalog::runs::BirdnetParams::default().spec("BirdNET", true);
    {
        let c = cat.lock().unwrap();
        let run = aw_catalog::runs::ensure_run(&c, &spec).unwrap();
        let all: Vec<i64> = c.conn.prepare("SELECT id FROM recording").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!((aw_catalog::runs::list_runs(&c).unwrap().len(), aw_catalog::runs::uncovered(&c, run, &all).unwrap().len()), (1, 0));
    }

    // a new position of a site drops the results made with it; a file with other content its own; a file goes
    let site = s.get(&format!("/projects/{p}/sites")).await[1]["id"].clone();
    s.ok(&s.user, Method::PATCH, &format!("/sites/{site}"), json!({"lat": 51.9, "lon": 8.7})).await;
    s.write("rec/S1/20240501_000000.wav", 2.0);
    std::fs::remove_file(s.data.join("rec/S1/20240501_000200.wav")).unwrap();
    s.scan(&root).await;
    let r = copy().await;
    assert_eq!((r.new, r.changed, r.missing, r.dropped), (0, 1, 1, 2), "{r:?}");
    assert_eq!(get("SELECT group_concat(name || ':' || COALESCE(lat, '-')) FROM (SELECT name, lat FROM site ORDER BY name)"), "S1:-,S2:51.9");
    assert_eq!(get("SELECT CAST(COUNT(*) AS TEXT) FROM run_coverage"), "2", "changed: 1, new position: 2 of 5; the missing file keeps its own");
    assert!(copy().await.is_empty());

    // a position set in Lite goes to the server, which drops what the location filter decided there
    s.birdnet(p, json!({})).await;
    let task = s.claim("w1", "BirdNET").await;
    for r in recs(&task) { s.deliver(&task, r, 0).await; }
    copy().await;
    let run: i64 = get("SELECT CAST(id AS TEXT) FROM run").parse().unwrap();
    let todo = || { let c = cat.lock().unwrap(); let all: Vec<i64> = c.conn.prepare("SELECT r.id FROM recording r JOIN asset a ON a.id = r.asset_id WHERE a.status = 'ok'").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect(); aw_catalog::runs::uncovered(&c, run, &all).unwrap().len() };
    assert_eq!(todo(), 0, "places are noted alike on both sides");
    cat.lock().unwrap().conn.execute("UPDATE site SET lat = 48.0, lon = 11.0, notes = 'ridge' WHERE name = 'S2'", []).unwrap();
    assert_eq!(todo(), 2);
    let r = copy().await;
    assert_eq!((r.sites_sent, r.dropped, r.notes.len()), (1, 2, 0), "{r:?}");
    let there = s.get(&format!("/projects/{p}/sites")).await[1].clone();
    assert_eq!((there["lat"].as_f64(), there["notes"].as_str()), (Some(48.0), Some("ridge")));
    assert!(copy().await.is_empty());
    s.done().await;
}

/// A Lite project of one person, connected to the server.
struct Person { cat: std::sync::Arc<std::sync::Mutex<aw_catalog::Catalog>>, link: i64, remote: std::sync::Arc<LiteClient>, dir: PathBuf }
impl Person {
    async fn new(s: &Server, project: i64, name: &str) -> Person {
        let cat = aw_catalog::Catalog::open_in_memory().unwrap();
        let state: aw_catalog::server::State = serde_json::from_value(s.get(&format!("/projects/{project}/state")).await).unwrap();
        let link = aw_catalog::server::connect(&cat, &s.base, &state, None, "m").unwrap();
        aw_catalog::server::share_labels(&cat, link, true).unwrap();
        let remote = LiteClient { base: s.base.clone(), token: s.user.clone(), http: s.http.clone(), rt: tokio::runtime::Handle::current() };
        Person { cat: std::sync::Arc::new(std::sync::Mutex::new(cat)), link, remote: std::sync::Arc::new(remote), dir: s.data.join(name) }
    }
    async fn go(&self, only_labels: bool) -> aw_catalog::server::Report {
        let (cat, link, remote, dir) = (self.cat.clone(), self.link, self.remote.clone(), self.dir.clone());
        tokio::task::spawn_blocking(move || {
            let sync = aw_catalog::server::Sync { cat: &cat, link, remote: &*remote, project_dir: &dir, machine: "m", cancel: &std::sync::atomic::AtomicBool::new(false) };
            if only_labels { sync.labels(&mut |_| {}) } else { sync.run(&mut |_| {}) }.unwrap()
        }).await.unwrap()
    }
    async fn sync(&self) -> aw_catalog::server::Report { self.go(false).await }
    fn sql(&self, sql: &str) { self.cat.lock().unwrap().conn.execute_batch(sql).unwrap(); }
    fn get<T: rusqlite::types::FromSql>(&self, sql: &str) -> T { self.cat.lock().unwrap().conn.query_row(sql, [], |r| r.get(0)).unwrap() }
    /// Own labels: uid, start, class, polarity.
    fn labels(&self) -> String { self.get("SELECT COALESCE(group_concat(uid || ' ' || t0 || ' ' || class || ' ' || polarity, ', '), '') FROM (SELECT * FROM label ORDER BY uid)") }
    /// As the editor and Review write them. `det`: decide about the detection of this start in the first recording.
    fn label(&self, uid: &str, t0: f64, class: &str, det: Option<(f64, &str)>) {
        let mut c = self.cat.lock().unwrap();
        let rec: i64 = c.conn.query_row("SELECT MIN(recording_id) FROM server_recording", [], |r| r.get(0)).unwrap();
        let id: Option<i64> = det.map(|d| c.conn.query_row("SELECT id FROM detection WHERE recording_id = ?1 AND t0 = ?2", rusqlite::params![rec, d.0], |r| r.get(0)).unwrap());
        let polarity = det.map_or("present", |d| d.1);
        let extra = json!({"id": uid, "label": "in my language", "scientificName": class, "start": t0, "adoptedFrom": id.map(|i| json!({"id": format!("det:{i}")}))});
        aw_catalog::labels::remove_labels(&mut c, &[uid.to_string()]).unwrap();
        let row = aw_catalog::labels::LabelRow { uid: uid.into(), t0, t1: t0 + 3.0, f0: None, f1: None, class: class.into(), polarity: polarity.into(), source: "manual".into(),
            layer: Some("default".into()), annotator: None, run_id: None, detection_id: id, extra_json: extra.to_string() };
        let reviews: Vec<_> = id.into_iter().map(|i| (i, (polarity == "absent").then(|| "rejected".to_string()))).collect();
        aw_catalog::labels::apply_review(&mut c, "own", "Mine", &[], &[(rec, row)], &reviews).unwrap();
    }
    fn remove(&self, uid: &str) { aw_catalog::labels::remove_labels(&mut self.cat.lock().unwrap(), &[uid.to_string()]).unwrap(); }
}

/// Something happens here while the server is sent labels.
struct Meanwhile<F> { to: std::sync::Arc<LiteClient>, then: F }
impl<F: Fn()> aw_catalog::server::Remote for Meanwhile<F> {
    fn get(&self, path: &str) -> aw_catalog::Result<Vec<u8>> { self.to.get(path) }
    fn post(&self, path: &str, body: &Value) -> aw_catalog::Result<Vec<u8>> { let r = self.to.post(path, body); (self.then)(); r }
    fn patch(&self, path: &str, body: &Value) -> aw_catalog::Result<Vec<u8>> { self.to.patch(path, body) }
}

#[tokio::test(flavor = "multi_thread")]
async fn people_share_their_labels() {
    let Some(s) = server().await else { return };
    let (p, root) = s.project(2).await;
    let (ann, ben) = (Person::new(&s, p, "ann").await, Person::new(&s, p, "ben").await);
    ann.sync().await;
    ben.sync().await;
    s.birdnet(p, json!({})).await;
    let task = s.claim("w1", "BirdNET").await;
    for r in recs(&task) { s.deliver(&task, r, 3).await; }
    ann.sync().await;

    // Ben gets the labels before the detections they decide about
    ann.label("a1", 0.30000000000000004, "Parus major", None);
    ann.label("a2", 0.0, "Strix aluco", Some((0.0, "present")));
    ann.label("a3", 1.0, "Strix aluco", Some((1.0, "absent")));
    assert_eq!(ann.go(true).await.labels_sent, 3);
    let r = ben.go(true).await;
    assert_eq!((r.labels_received, r.labels_tied), (3, 0));
    let all = "a1 0.3 Parus major present, a2 0.0 Strix aluco present, a3 1.0 Strix aluco absent";
    assert_eq!((ben.labels(), ann.labels()), (all.into(), all.into()));
    assert_eq!(ben.get::<f64>("SELECT t0 FROM label WHERE uid = 'a1'"), 0.30000000000000004);
    let r = ben.sync().await;
    assert_eq!((r.detections, r.labels_tied), (6, 2));
    assert_eq!(ben.get::<String>("SELECT group_concat(d.t0 || COALESCE(d.review, '-') || (l.extra_json LIKE '%\"det:' || d.id || '\"%'), ' ') FROM (SELECT * FROM label ORDER BY uid) l JOIN detection d ON d.id = l.detection_id"), "0.0-1 1.0rejected1");
    assert_eq!(ben.get::<String>("SELECT json_extract(extra_json, '$.label') FROM label WHERE uid = 'a1'"), "Parus major", "not in Ann's language");
    for who in [&ann, &ben, &ann, &ben] { let r = who.sync().await; assert!(r.is_empty(), "nothing goes back and forth: {r:?}"); }

    // Ben opens the recording: the editor measures the labels, which is no change
    ben.sql("UPDATE label SET extra_json = json_set(extra_json, '$.snr', 3.5, '$.measure', json('{\"v\": 2}')), updated_at = updated_at + 1");
    let r = ben.sync().await;
    assert!(r.is_empty(), "{r:?}");
    // the measurements stay as long as the box is the same
    let snr = "SELECT group_concat(uid || COALESCE(json_extract(extra_json, '$.snr') || json_extract(extra_json, '$.measure.v'), '-'), ' ') FROM (SELECT * FROM label ORDER BY uid)";
    ann.sql("UPDATE label SET annotator = 'Ann', updated_at = updated_at + 1 WHERE uid = 'a2'");
    ann.sync().await;
    assert_eq!(ben.sync().await.labels_received, 1);
    assert_eq!(ben.get::<String>(snr), "a13.52 a23.52 a33.52");

    // the same label changed by both: the first one holds, and the second one hears of it
    ben.label("a1", 5.0, "Parus major", None);
    ann.label("a1", 7.0, "Parus major", None);
    assert_eq!(ben.sync().await.labels_sent, 1);
    let r = ann.sync().await;
    assert_eq!((r.labels_received, r.labels_sent, r.notes.len()), (1, 0, 1), "{r:?}");
    assert_eq!(ann.get::<String>("SELECT t0 || json_extract(extra_json, '$.label') FROM label WHERE uid = 'a1'"), "5.0in my language", "her own name for the species stays");
    // deleted by one, changed by the other: it stays, whoever comes first
    ann.remove("a1");
    ben.label("a1", 6.0, "Parus major", None);
    ann.sync().await;
    let r = ben.sync().await;
    assert_eq!((r.labels_sent, r.notes.len()), (1, 0), "{r:?}");
    ann.sync().await;
    assert_eq!(ann.get::<f64>("SELECT t0 FROM label WHERE uid = 'a1'"), 6.0);
    ben.label("a1", 8.0, "Parus major", None);
    ben.sync().await;
    ann.remove("a1");
    ann.sync().await;
    assert_eq!(ann.get::<f64>("SELECT t0 FROM label WHERE uid = 'a1'"), 8.0);
    // deleted for good; the rejected find is open again
    ann.remove("a1");
    ann.remove("a3");
    assert_eq!(ann.sync().await.labels_sent, 2);
    assert_eq!(ben.sync().await.labels_received, 2);
    assert_eq!((ben.labels().as_str(), ben.get::<i64>("SELECT COUNT(*) FROM detection WHERE review IS NOT NULL")), ("a2 0.0 Strix aluco present", 0));

    // both decide about the same find: one label is enough
    ann.label("a4", 2.0, "Strix aluco", Some((2.0, "present")));
    ben.label("b4", 2.0, "Strix aluco", Some((2.0, "present")));
    ann.label("a5", 1.0, "Strix aluco", Some((1.0, "absent")));
    ben.label("b5", 1.0, "Strix aluco", Some((1.0, "present")));
    ann.sync().await;
    let r = ben.sync().await;
    assert!(r.notes.len() == 1 && r.notes[0].starts_with("1 label "), "only the one they do not agree on: {:?}", r.notes);
    ann.sync().await;
    let all = "a2 0.0 Strix aluco present, a4 2.0 Strix aluco present, a5 1.0 Strix aluco absent";
    assert_eq!((ben.labels(), ann.labels()), (all.into(), all.into()));
    assert_eq!(ben.get::<i64>("SELECT COUNT(*) FROM detection WHERE review = 'rejected'"), 1);

    // the run computed again: labels keep their finds, and nobody has to hear of it
    ben.sql("UPDATE run_coverage SET server_done_at = 1; UPDATE server_run SET stamp = NULL");
    let r = ben.sync().await;
    assert_eq!((r.results, r.labels_tied, r.labels_sent), (2, 3, 0), "{r:?}");

    // Ben deletes the run: his labels stay and lose their finds, which is no change either; connected again, he gets both back
    {
        let mut c = ben.cat.lock().unwrap();
        let run = c.conn.query_row("SELECT id FROM run", [], |r| r.get(0)).unwrap();
        aw_catalog::runs::delete_run(&mut c, run).unwrap();
        c.conn.execute("UPDATE label SET updated_at = updated_at + 1", []).unwrap();
    }
    let r = ben.sync().await;
    assert!(r.is_empty(), "{r:?}");
    let state: aw_catalog::server::State = serde_json::from_value(s.get(&format!("/projects/{p}/state")).await).unwrap();
    aw_catalog::server::connect(&ben.cat.lock().unwrap(), &s.base, &state, None, "m").unwrap();
    let r = ben.sync().await;
    assert_eq!((r.results, r.labels_tied, r.labels_sent), (2, 3, 0), "{r:?}");

    // a new recording with a label reaches Ben with the labels first
    s.write("rec/S1/20240503_000000.wav", 1.0);
    s.scan(&root).await;
    ann.sync().await;
    ann.sql("UPDATE label SET recording_id = (SELECT MAX(recording_id) FROM server_recording), updated_at = updated_at + 1 WHERE uid = 'a4'");
    ann.go(true).await;
    assert_eq!(ben.go(true).await.labels_received, 0);
    assert_eq!(ben.sync().await.labels_received, 1);
    assert_eq!(ben.get::<i64>("SELECT recording_id = (SELECT MAX(recording_id) FROM server_recording) FROM label WHERE uid = 'a4'"), 1);

    // recordings removed here take their labels along, but only here
    ben.sql("DELETE FROM recording");
    let r = ben.go(true).await;
    assert_eq!((r.labels_sent, ben.labels().as_str()), (0, ""));
    assert!(ann.sync().await.is_empty());
    // connected again, everything is back
    let state: aw_catalog::server::State = serde_json::from_value(s.get(&format!("/projects/{p}/state")).await).unwrap();
    aw_catalog::server::connect(&ben.cat.lock().unwrap(), &s.base, &state, None, "m").unwrap();
    ben.sync().await;
    assert_eq!(ben.labels(), ann.labels());

    // sharing switched off: nothing leaves, nothing comes
    aw_catalog::server::share_labels(&ben.cat.lock().unwrap(), ben.link, false).unwrap();
    ben.label("b9", 9.0, "Parus major", None);
    ann.label("a9", 9.0, "Parus major", None);
    assert_eq!((ben.sync().await.labels_sent, ann.sync().await.labels_received), (0, 0));
    assert!(!ben.labels().contains("a9"));
    s.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_labels_follow_what_happens_in_between() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(1).await;
    let (ann, ben) = (Person::new(&s, p, "ann").await, Person::new(&s, p, "ben").await);
    s.birdnet(p, json!({})).await;
    let task = s.claim("w1", "BirdNET").await;
    for r in recs(&task) { s.deliver(&task, r, 3).await; }
    ann.sync().await;
    ben.sync().await;

    // a rejection is moved to another find: the first one is open again, unless someone else rejects it, too
    let rejected = "SELECT COALESCE(group_concat(t0, ' '), '') FROM (SELECT t0 FROM detection WHERE review = 'rejected' ORDER BY t0)";
    ann.label("a1", 0.0, "Strix aluco", Some((0.0, "absent")));
    ann.sync().await;
    ben.sync().await;
    assert_eq!(ben.get::<String>(rejected), "0.0");
    ann.label("a1", 1.0, "Strix aluco", Some((1.0, "absent")));
    ann.sync().await;
    ben.sync().await;
    assert_eq!(ben.get::<String>(rejected), "1.0");
    ben.sql("INSERT INTO label(uid, label_set_id, recording_id, t0, t1, class, polarity, source, layer, detection_id, created_at, updated_at)
             SELECT 'other', label_set_id, recording_id, t0, t1, class, polarity, source, 'second', detection_id, 1, 1 FROM label WHERE uid = 'a1'");
    ann.remove("a1");
    ann.sync().await;
    ben.sync().await;
    assert_eq!(ben.get::<String>(rejected), "1.0", "the other label still says so");
    // someone accepts it on another layer: it stays rejected, also when that is taken back
    ann.label("a3", 1.0, "Strix aluco", Some((1.0, "present")));
    ann.sync().await;
    ben.sync().await;
    assert!(ben.labels().contains("a3 1.0 Strix aluco present"), "{}", ben.labels());
    assert_eq!(ben.get::<String>(rejected), "1.0");
    ann.remove("a3");
    ann.sync().await;
    ben.sync().await;
    assert_eq!(ben.get::<String>(rejected), "1.0");
    ben.remove("other");
    ben.sync().await;
    ann.sync().await;

    // deleted here while it is sent: nobody keeps it
    assert!(ann.sync().await.is_empty());
    ann.label("a2", 2.0, "Parus major", None);
    let (cat, link, dir) = (ann.cat.clone(), ann.link, ann.dir.clone());
    let once = std::sync::Once::new();
    let gone = ann.cat.clone();
    let remote = Meanwhile { to: ann.remote.clone(), then: move || once.call_once(|| { aw_catalog::labels::remove_labels(&mut gone.lock().unwrap(), &["a2".to_string()]).unwrap(); }) };
    tokio::task::spawn_blocking(move || {
        aw_catalog::server::Sync { cat: &cat, link, remote: &remote, project_dir: &dir, machine: "m", cancel: &std::sync::atomic::AtomicBool::new(false) }.labels(&mut |_| {}).unwrap()
    }).await.unwrap();
    ben.sync().await;
    ann.sync().await;
    assert_eq!((ann.labels().as_str(), ben.labels().as_str()), ("", ""));
    s.done().await;
}

#[tokio::test]
async fn changes_of_labels_are_counted_and_checked() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(1).await;
    let rec = s.get(&format!("/projects/{p}/recordings")).await[0]["id"].clone();
    let label = |t0: f64| json!({"recording": rec, "t0": t0, "t1": t0 + 1.0, "class": "x", "polarity": "present", "source": "manual", "extra": {"n": 0.1, "o": {"b": 1, "a": 2}}});
    let send = async |changes: Value| s.ok(&s.user, Method::POST, &format!("/projects/{p}/labels"), json!({"changes": changes})).await;
    let one = async |uid: &str, base: Value, l: Value| send(json!([{"uid": uid, "base": base, "createdAt": 5, "label": l}])).await[0].clone();
    assert_eq!(one("a", Value::Null, label(1.0)).await["rev"], 1);
    assert_eq!(one("a", Value::Null, label(1.0)).await["rev"], 1, "sent again because the answer was lost");
    let r = one("a", Value::Null, label(2.0)).await;
    assert_eq!((r["rev"].clone(), r["other"]["rev"].clone(), r["other"]["by"].clone()), (Value::Null, json!(1), json!("u")));
    assert_eq!(one("a", json!(1), label(2.0)).await["rev"], 2);
    assert_eq!(one("a", json!(1), Value::Null).await["other"]["label"]["t0"].as_f64(), Some(2.0), "not deleted: changed since");
    assert_eq!(one("a", json!(2), Value::Null).await["rev"], 3);
    assert_eq!(one("a", json!(1), Value::Null).await["rev"], 3);
    assert_eq!(one("a", json!(2), label(4.0)).await["rev"], 4, "an edit beats a deletion");
    // what is wrong with one does not hold up the others
    let mut bad = [label(1.0), label(1.0), label(1.0), label(1.0), label(1.0)];
    bad[0]["recording"] = json!(999); bad[1]["polarity"] = json!("maybe"); bad[2]["t1"] = json!(0.5); bad[3]["extra"] = json!({"x": "\u{0}"}); bad[4]["class"] = json!("x\u{0}");
    let mut v: Vec<Value> = bad.into_iter().enumerate().map(|(i, l)| json!({"uid": format!("bad{i}"), "createdAt": 5, "label": l})).collect();
    v.push(json!({"uid": "\u{0}", "createdAt": 5, "label": label(1.0)}));
    v.push(json!({"uid": "good", "createdAt": 5, "label": label(1.0)}));
    let r = send(json!(v)).await;
    assert!(r.as_array().unwrap()[..6].iter().all(|a| a["error"].is_string() && a["rev"].is_null()), "{r}");
    assert_eq!(r[6]["rev"], 5);
    let all = s.get(&format!("/projects/{p}/labels?after=3")).await;
    assert_eq!(all.as_array().unwrap().iter().map(|r| r["rev"].as_i64().unwrap()).collect::<Vec<_>>(), [4, 5]);
    assert_eq!(all[1]["label"]["extra"], json!({"n": 0.1, "o": {"a": 2, "b": 1}}));
    assert_eq!(s.call(&s.worker, Method::GET, &format!("/projects/{p}/labels"), Value::Null).await.0, 403);
    // many at once: nobody who follows the numbers misses one
    let writers = (0..8).map(|w| { let (http, base, user, l) = (s.http.clone(), s.base.clone(), s.user.clone(), label(1.0)); tokio::spawn(async move {
        for i in 0..20 { http.post(format!("{base}/projects/{p}/labels")).bearer_auth(&user).json(&json!({"changes": [{"uid": format!("w{w}-{i}"), "createdAt": 5, "label": l}]})).send().await.unwrap().error_for_status().unwrap(); }
    }) }).collect::<Vec<_>>();
    let (mut after, mut seen) = (5, 0);
    while seen < 160 {
        let r = s.get(&format!("/projects/{p}/labels?after={after}")).await;
        for x in r.as_array().unwrap() { assert_eq!(x["rev"], after + 1); after += 1; seen += 1; }
    }
    for w in writers { w.await.unwrap(); }
    s.done().await;
}

#[tokio::test]
async fn pieces_of_a_recording_without_the_file() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(1).await;
    let id = s.get(&format!("/projects/{p}/recordings")).await[0]["id"].clone();
    let get = |path: String, token: String| { let r = s.http.get(format!("{}/recordings/{id}/{path}", s.base)).bearer_auth(token); async move { r.send().await.unwrap() } };
    let wav = get("clip?t0=0.25&t1=0.75".into(), s.user.clone()).await;
    assert_eq!((wav.status(), wav.headers()["content-type"].to_str().unwrap()), (StatusCode::OK, "audio/wav"));
    assert_eq!(wav.bytes().await.unwrap().len(), 44 + 4000 * 2);
    for part in ["", "&t0=0&t1=0.5"] {
        let pic = get(format!("picture?w=40&h=20&maxHz=12000{part}"), s.user.clone()).await;
        assert_eq!((pic.status(), pic.headers()["x-width"].to_str().unwrap(), pic.headers()["x-max-hz"].to_str().unwrap()), (StatusCode::OK, "40", "4000"));
        assert_eq!(pic.bytes().await.unwrap().len(), 800);
    }
    for bad in ["clip?t0=1&t1=1", "clip?t0=NaN&t1=1", "picture?w=40&h=20&maxHz=12000&t0=0", "picture?w=40&h=20&maxHz=12000&t0=0&t1=9999"] {
        assert_eq!(get(bad.into(), s.user.clone()).await.status(), StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(get("clip?t0=0&t1=1".into(), s.worker.clone()).await.status(), StatusCode::FORBIDDEN);
    std::fs::write(s.data.join("rec/S1/20240501_000000.wav"), b"no audio").unwrap();
    assert_eq!(get("clip?t0=0&t1=1".into(), s.user.clone()).await.status(), StatusCode::UNPROCESSABLE_ENTITY);
    s.done().await;
}

#[tokio::test]
async fn a_project_is_open_to_its_members_only() {
    let Some(s) = server().await else { return };
    let (p, root) = s.project(2).await;
    let job = s.birdnet(p, json!({})).await;
    let t = s.claim("w1", "m").await;
    for rec in recs(&t) { assert_eq!(s.deliver(&t, rec, 1).await, 204); }
    let run = s.get(&format!("/jobs/{job}")).await["run"].clone();
    let (rec, site) = (recs(&t)[0]["id"].clone(), s.get(&format!("/projects/{p}/sites")).await[0]["id"].clone());
    let other = auth::create_token(&s.app.pool, "other", Role::User).await.unwrap();

    // every address of the interface that leads into a project
    let (get, post, patch, put, del) = (Method::GET, Method::POST, Method::PATCH, Method::PUT, Method::DELETE);
    let u = s.id_of("u").await;
    let mut all: Vec<(Method, String, Value)> = ["/state", "/roots", "/sites", "/devices", "/recordings", "/recordings/blocks", "/labels", "/jobs", "/runs", "/members", "/members/candidates"].iter()
        .map(|x| (get.clone(), format!("/projects/{p}{x}"), Value::Null)).collect();
    all.extend([
        (post.clone(), format!("/projects/{p}/labels"), json!({"changes": []})),
        (post.clone(), format!("/projects/{p}/jobs"), json!({"kind": "birdnet"})),
        (put, format!("/projects/{p}/members/{u}"), json!({"role": "manager"})),
        (del, format!("/projects/{p}/members/{u}"), json!({})),
        (post.clone(), format!("/roots/{}/scan", root["id"]), json!({})),
        (patch.clone(), format!("/sites/{site}"), json!({"notes": "x"})),
        (get.clone(), format!("/recordings/{rec}/audio"), Value::Null),
        (get.clone(), format!("/recordings/{rec}/clip?t0=0&t1=1"), Value::Null),
        (get.clone(), format!("/recordings/{rec}/picture?w=10&h=10&maxHz=4000"), Value::Null),
        (get.clone(), format!("/jobs/{job}"), Value::Null),
        (patch, format!("/jobs/{job}"), json!({"priority": 1})),
        (get.clone(), format!("/jobs/{job}/errors"), Value::Null),
        (post.clone(), format!("/jobs/{job}/cancel"), json!({})),
        (get.clone(), format!("/runs/{run}/classes"), Value::Null),
        (get.clone(), format!("/runs/{run}/detections"), Value::Null),
        (get.clone(), format!("/runs/{run}/coverage"), Value::Null),
        (post, format!("/runs/{run}/results"), json!({"recordings": [rec]})),
    ]);
    // none forgotten: a new address has to be added here or named as one that is about no project
    let source = include_str!("../src/api.rs");
    let handlers: usize = source.lines().filter(|l| l.trim_start().starts_with(".route(\"/")).map(|l| ["get(", "post(", "put(", "patch(", "delete("].iter().map(|m| l.matches(*m).count()).sum::<usize>()).sum();
    // /me; tokens 2 + 1 + 1; /folders 2; projects 2; new folder 1 (administrators); workers 1; worker/* 4
    const ELSEWHERE: usize = 15;
    assert_eq!(all.len() + ELSEWHERE, handlers, "addresses of the interface");
    for (m, path, body) in &all {
        let (status, v) = s.call(&other, m.clone(), path, body.clone()).await;
        assert_eq!(status, 404, "{m} {path}: {v}");
        assert!(v["error"].as_str().unwrap().contains("not a member"), "{m} {path}: {v}");
    }
    assert_eq!(s.ok(&other, get.clone(), "/projects", Value::Null).await, json!([]));
    assert_eq!(s.get("/projects").await[0]["role"], "member");
    assert_eq!(s.get("/projects").await[0]["recordings"], 2);
    assert_eq!(s.ok(&s.admin, get.clone(), "/projects", Value::Null).await[0]["role"], "admin");
    // what does not exist answers the same
    assert_eq!(s.call(&other, get.clone(), "/recordings/999999/audio", Value::Null).await, s.call(&other, get.clone(), &format!("/recordings/{rec}/audio"), Value::Null).await);

    // others learn that a worker is busy, not with what
    s.birdnet(p, json!({"params": {"minConfidence": 0.5}})).await;
    assert!(!s.claim("w1", "m").await.is_null());
    let w = s.ok(&other, get.clone(), "/workers", Value::Null).await;
    assert_eq!((&w[0]["busy"], &w[0]["tasks"]), (&json!(true), &Value::Null));
    assert_eq!(s.get("/workers").await[0]["tasks"].as_array().unwrap().len(), 1);

    s.join(p, "other", "member").await;
    s.ok(&other, get, &format!("/projects/{p}/state"), Value::Null).await;
    s.done().await;
}

#[tokio::test]
async fn managers_run_their_project_and_nothing_else() {
    let Some(s) = server().await else { return };
    let (p, root) = s.project(1).await;
    let (get, post, patch, put, del) = (Method::GET, Method::POST, Method::PATCH, Method::PUT, Method::DELETE);
    let person = |n: &'static str| { let s = &s; async move { let v = s.ok(&s.admin, Method::POST, "/tokens", json!({"name": n, "role": "user"})).await; (v["id"].as_i64().unwrap(), v["token"].as_str().unwrap().to_string()) } };
    let ((boss_id, boss), (ben_id, ben)) = (person("boss").await, person("ben").await);
    let members = format!("/projects/{p}/members");
    let u = s.id_of("u").await;

    // a member can neither add anyone nor promote themselves
    assert_eq!(s.call(&s.user, put.clone(), &format!("{members}/{ben_id}"), json!({"role": "member"})).await.0, 403);
    assert_eq!(s.call(&s.user, put.clone(), &format!("{members}/{u}"), json!({"role": "manager"})).await.0, 403);
    assert_eq!(s.call(&s.user, get.clone(), &format!("{members}/candidates"), Value::Null).await.0, 403);
    assert_eq!(s.call(&s.user, del.clone(), &format!("{members}/{u}"), json!({})).await.0, 403);
    s.join(p, "boss", "manager").await;
    let names = |v: &Value| v.as_array().unwrap().iter().map(|x| x["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(names(&s.ok(&boss, get.clone(), &format!("{members}/candidates"), Value::Null).await), ["ben"], "neither administrators nor workers");
    assert_eq!(names(&s.ok(&boss, put.clone(), &format!("{members}/{ben_id}"), json!({"role": "member"})).await), ["boss", "ben", "u"], "managers first");
    for nobody in [s.id_of("w").await, s.id_of("a").await, 999_999] { assert_eq!(s.call(&boss, put.clone(), &format!("{members}/{nobody}"), json!({"role": "member"})).await.0, 404); }
    assert_eq!(s.call(&boss, put.clone(), &format!("{members}/{ben_id}"), json!({"role": "admin"})).await.0, 422);

    // the rest of the server stays closed to managers
    for (m, path, body) in [(get.clone(), "/tokens".to_string(), Value::Null), (post.clone(), "/tokens".into(), json!({"name": "x", "role": "admin"})), (post.clone(), format!("/tokens/{ben_id}/renew"), json!({})),
        (del.clone(), format!("/tokens/{ben_id}"), json!({})), (post.clone(), "/projects".into(), json!({"name": "x"})), (post.clone(), format!("/projects/{p}/roots"), json!({"name": "x", "path": ""})),
        (get.clone(), "/folders".into(), Value::Null), (post.clone(), "/folders/look".into(), json!({"path": ""}))] {
        assert_eq!(s.call(&boss, m.clone(), &path, body).await.0, 403, "{m} {path}");
    }

    // jobs: everyone their own, managers all; the order is for administrators
    let job = |b| { let s = &s; async move { s.birdnet(p, b).await } };
    let j = job(json!({"params": {"minConfidence": 0.3}})).await;
    let (status, v) = s.call(&ben, post.clone(), &format!("/jobs/{j}/cancel"), json!({})).await;
    assert_eq!(status, 403, "{v}");
    assert_eq!(s.ok(&s.user, post.clone(), &format!("/jobs/{j}/cancel"), json!({})).await["status"], "cancelled");
    let (first, second) = (job(json!({"params": {"minConfidence": 0.4}})).await, job(json!({"params": {"minConfidence": 0.5}})).await);
    assert_eq!(s.call(&boss, patch.clone(), &format!("/jobs/{second}"), json!({"priority": 1})).await.0, 403);
    assert_eq!(s.call(&boss, post.clone(), &format!("/projects/{p}/jobs"), json!({"kind": "birdnet", "priority": 1})).await.0, 403);
    assert_eq!(s.ok(&s.admin, patch.clone(), &format!("/jobs/{second}"), json!({"priority": 1})).await["priority"], 1);
    assert!(!s.claim("w1", "m").await.is_null());
    assert_eq!(s.get(&format!("/jobs/{second}")).await["status"], "running");
    assert_eq!(s.get(&format!("/jobs/{first}")).await["status"], "queued");
    s.ok(&boss, post.clone(), &format!("/jobs/{first}/cancel"), json!({})).await;
    assert_eq!(s.call(&s.admin, patch, &format!("/jobs/{first}"), json!({"priority": 1})).await.0, 409);

    // out of the project at once; what they labelled stays and is counted for whoever is still there
    let rec = s.get(&format!("/projects/{p}/recordings")).await[0]["id"].clone();
    let label = json!({"changes": [{"uid": "l1", "createdAt": 1, "label": {"recording": rec, "t0": 0.0, "t1": 1.0, "class": "Strix aluco", "polarity": "present", "source": "manual", "extra": {}}}]});
    let a = s.ok(&ben, post.clone(), &format!("/projects/{p}/labels"), label).await;
    assert_eq!(a[0]["rev"], 1, "{a}");
    let count = |v: &Value, n: &str| v.as_array().unwrap().iter().find(|x| x["name"] == n).map(|x| x["labels"].as_i64().unwrap());
    let v = s.get(&members).await;
    assert_eq!((count(&v, "ben"), count(&v, "u")), (Some(1), Some(0)));
    assert_eq!(s.call(&boss, del.clone(), &format!("{members}/{ben_id}"), json!({})).await.0, 204);
    assert_eq!(s.call(&boss, del.clone(), &format!("{members}/{ben_id}"), json!({})).await.0, 404);
    assert_eq!(s.call(&ben, get.clone(), &format!("/projects/{p}/labels"), Value::Null).await.0, 404);
    assert_eq!(s.get(&format!("/projects/{p}/labels")).await.as_array().unwrap().len(), 1);
    s.join(p, "boss", "member").await;
    assert_eq!(s.call(&boss, put, &format!("{members}/{ben_id}"), json!({"role": "member"})).await.0, 403, "no longer a manager");
    assert_eq!(s.ok(&boss, get, "/me", Value::Null).await, json!({"id": boss_id, "name": "boss", "role": "user"}));
    assert_eq!(s.ok(&s.user, post, &format!("/roots/{}/scan", root["id"]), json!({})).await["createdBy"], "u");
    s.done().await;
}

#[tokio::test]
async fn administrators_hand_out_and_take_back_access() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(1).await;
    let (get, post, del) = (Method::GET, Method::POST, Method::DELETE);
    let t = s.ok(&s.admin, post.clone(), "/tokens", json!({"name": " anna ", "role": "user"})).await;
    assert_eq!((t["name"].as_str(), t["role"].as_str()), (Some("anna"), Some("user")));
    let (id, first) = (t["id"].as_i64().unwrap(), t["token"].as_str().unwrap().to_string());
    assert_eq!(s.call(&s.admin, post.clone(), "/tokens", json!({"name": "anna", "role": "admin"})).await.0, 409, "nobody's token is replaced by accident");
    assert_eq!(s.call(&s.admin, post.clone(), "/tokens", json!({"name": " ", "role": "user"})).await.0, 400);
    s.join(p, "anna", "member").await;

    let row = |v: Value| v.as_array().unwrap().iter().find(|x| x["name"] == "anna").cloned().unwrap();
    let before = row(s.ok(&s.admin, get.clone(), "/tokens", Value::Null).await);
    assert_eq!((&before["lastSeen"], &before["projects"]), (&Value::Null, &json!(["Owls"])));
    assert!(before.get("hash").is_none() && !before.to_string().contains("sv_"), "{before}");
    s.ok(&first, get.clone(), "/projects", Value::Null).await;
    assert!(row(s.ok(&s.admin, get.clone(), "/tokens", Value::Null).await)["lastSeen"].as_i64() > Some(1_700_000_000_000));

    // lost: a new one for the same person, who stays in the project
    let second = s.ok(&s.admin, post.clone(), &format!("/tokens/{id}/renew"), json!({})).await["token"].as_str().unwrap().to_string();
    assert_eq!(s.call(&first, get.clone(), "/projects", Value::Null).await.0, 401);
    assert_eq!(s.ok(&second, get.clone(), "/projects", Value::Null).await.as_array().unwrap().len(), 1);
    // the command line replaces a token the same way
    let third = auth::create_token(&s.app.pool, "anna", Role::User).await.unwrap();
    assert_eq!(row(s.ok(&s.admin, get.clone(), "/tokens", Value::Null).await)["lastSeen"], Value::Null, "the new one was never used");
    assert_eq!(s.ok(&third, get.clone(), "/projects", Value::Null).await.as_array().unwrap().len(), 1);

    assert_eq!(s.call(&s.admin, del.clone(), &format!("/tokens/{}", s.id_of("a").await), json!({})).await.0, 409, "not the own one");
    assert_eq!(s.call(&s.admin, del.clone(), &format!("/tokens/{id}"), json!({})).await.0, 204);
    assert_eq!(s.call(&third, get, "/projects", Value::Null).await.0, 401);
    assert_eq!(s.call(&s.admin, del, &format!("/tokens/{id}"), json!({})).await.0, 404);
    assert_eq!(s.call(&s.admin, post, &format!("/tokens/{id}/renew"), json!({})).await.0, 404);

    // on the command line: into projects by name
    assert!(auth::project_exists(&s.app.pool, "Owls").await.unwrap() && !auth::project_exists(&s.app.pool, "Bats").await.unwrap());
    let carl = auth::create_token(&s.app.pool, "carl", Role::User).await.unwrap();
    s.app.pool.get().await.unwrap().execute("INSERT INTO project_member SELECT $1, id, 'manager', 0 FROM api_token WHERE name = 'carl'", &[&p]).await.unwrap();
    auth::join(&s.app.pool, "carl", "Owls").await.unwrap();
    assert_eq!(s.ok(&carl, Method::GET, "/projects", Value::Null).await[0]["role"], "manager", "a manager stays one");
    assert!(auth::join(&s.app.pool, "carl", "Bats").await.is_err());
    s.done().await;
}

#[tokio::test]
async fn administrators_who_remove_each_other_leave_one() {
    let Some(s) = server().await else { return };
    let other = auth::create_token(&s.app.pool, "b", Role::Admin).await.unwrap();
    let (a, b) = (s.id_of("a").await, s.id_of("b").await);
    for t in [&s.admin, &other] { s.ok(t, Method::GET, "/me", Value::Null).await; }   // last_seen is written now and not again below
    // both are let in before either is gone
    let mut c = s.app.pool.get().await.unwrap();
    let tx = c.transaction().await.unwrap();
    tx.execute("SELECT 1 FROM api_token FOR UPDATE", &[]).await.unwrap();
    let hold = async { tokio::time::sleep(Duration::from_millis(500)).await; tx.commit().await.unwrap(); };
    let (pa, pb) = (format!("/tokens/{a}"), format!("/tokens/{b}"));
    let (_, x, y) = tokio::join!(hold, s.call(&s.admin, Method::DELETE, &pb, json!({})), s.call(&other, Method::DELETE, &pa, json!({})));
    let mut said = [x.0.as_u16(), y.0.as_u16()];
    said.sort_unstable();
    assert_eq!(said, [204, 401]);
    let n: i64 = s.app.pool.get().await.unwrap().query_one("SELECT COUNT(*) FROM api_token WHERE role = 'admin'", &[]).await.unwrap().get(0);
    assert_eq!(n, 1);
    drop(c);
    s.done().await;
}

#[tokio::test]
async fn an_update_takes_no_project_away_from_anyone() {
    let Some(s) = server().await else { return };
    let (p, _) = s.project(1).await;
    // as before the update
    s.app.pool.get().await.unwrap().batch_execute("DROP TABLE project_member; ALTER TABLE api_token DROP COLUMN last_seen; DELETE FROM schema_version WHERE version >= 3").await.unwrap();
    db::migrate(&s.app.pool).await.unwrap();
    s.get(&format!("/projects/{p}/state")).await;
    let m = s.ok(&s.admin, Method::GET, &format!("/projects/{p}/members"), Value::Null).await;
    assert_eq!((m.as_array().unwrap().len(), &m[0]["name"], &m[0]["role"]), (1, &json!("u"), &json!("member")), "{m}");
    s.done().await;
}

#[tokio::test]
async fn a_folder_is_looked_at_before_it_is_added() {
    let Some(s) = server().await else { return };
    for i in 0..4 { s.write(&format!("nas/Owls 2026/SK{}/2024050{}_043000.wav", i % 2 + 1, i + 1), 0.1); }
    for d in ["nas/@eaDir", "nas/.hidden", "nas/bats"] { std::fs::create_dir_all(s.data.join(d)).unwrap(); }
    s.write("nas/loose.wav", 0.1);
    let folders = |p: &str| { let s = &s; let p = format!("/folders?path={p}"); async move { s.ok(&s.admin, Method::GET, &p, Value::Null).await } };
    assert_eq!(folders("").await, json!({"path": "", "folders": ["nas"], "more": false}));
    assert_eq!(folders("nas/").await, json!({"path": "nas", "folders": ["bats", "Owls 2026"], "more": false}));
    assert_eq!(s.call(&s.admin, Method::GET, "/folders?path=../..", Value::Null).await.0, 400);
    assert_eq!(s.call(&s.admin, Method::GET, "/folders?path=gone", Value::Null).await.0, 404);
    assert_eq!(s.call(&s.admin, Method::GET, "/folders?path=nas/loose.wav", Value::Null).await.0, 400);
    #[cfg(unix)] {
        std::os::unix::fs::symlink("/", s.data.join("nas/out")).unwrap();
        assert_eq!(folders("nas").await["folders"], json!(["bats", "Owls 2026"]));
        assert_eq!(s.call(&s.admin, Method::GET, "/folders?path=nas/out/etc", Value::Null).await.0, 403);
        assert_eq!(s.call(&s.admin, Method::POST, "/folders/look", json!({"path": "nas/out/etc"})).await.0, 403);
    }

    let look = |b| { let s = &s; async move { s.ok(&s.admin, Method::POST, "/folders/look", b).await } };
    let v = look(json!({"path": "nas/Owls 2026"})).await;
    assert_eq!((&v["files"], &v["more"], &v["preview"], &v["unreadable"]), (&json!(4), &json!(false), &Value::Null, &json!(0)));
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        let (dir, mode) = (s.data.join("closed"), |m| std::fs::Permissions::from_mode(m));
        s.write("closed/a.wav", 0.1);
        std::fs::set_permissions(&dir, mode(0o000)).unwrap();
        if std::fs::read_dir(&dir).is_err() {   // root may do everything
            let v = look(json!({"path": "closed"})).await;
            assert_eq!((&v["files"], &v["unreadable"]), (&json!(0), &json!(1)));
            assert_eq!(s.call(&s.admin, Method::GET, "/folders?path=closed", Value::Null).await.0, 503);
        }
        std::fs::set_permissions(&dir, mode(0o755)).unwrap();
    }
    let best = &v["suggestions"][0];
    assert_eq!(best["matches"], 4, "{v}");
    let profile = json!({"name": "p", "patterns": [best["pattern"]], "mappings": best["mappings"], "utcOffsetMin": 60});
    let v = look(json!({"path": "nas/Owls 2026", "profile": profile})).await;
    assert_eq!((&v["preview"]["unmatched"], &v["preview"]["samples"][0]["start"]), (&json!(0), &json!("2024-05-01T04:30:00")), "{v}");
    assert_eq!(s.call(&s.admin, Method::POST, "/folders/look", json!({"path": "nas", "profile": {"name": "p", "patterns": ["{"]}})).await.0, 400);
    s.done().await;
}
