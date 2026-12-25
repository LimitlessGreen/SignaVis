// ═══════════════════════════════════════════════════════════════════════
// server_source.rs — projects of a SignaVis server (server/) in Lite
//
// The catalog keeps a copy of recordings, sites, runs and detections
// (aw_catalog::server); this file is the HTTP side of it: connecting, copying
// in the background, jobs that the server's workers compute, and audio.
// Audio stays on the server: tiles and clips are asked for piece by piece, a
// whole file is fetched when something needs all of it (editor, detectors,
// export) and kept in <project>/.signavis/server/. The access token lives in
// the OS keychain, never in the project.
// ═══════════════════════════════════════════════════════════════════════

use aw_catalog::{Catalog, machine_name, query::Filter, runs::BirdnetParams, server::{self, Link, Place}, thumb::ThumbSpec};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::catalog::CatalogState;

pub const SERVER_EVENT: &str = "lite-server";
const KEYRING_SERVICE: &str = "SignaVis server";
const TICK: Duration = Duration::from_secs(15);
/// How often a project is compared with the server; while it computes something, more often.
const EVERY: Duration = Duration::from_secs(5 * 60);
const EVERY_WITH_JOBS: Duration = Duration::from_secs(30);
/// Labels alone, where they are shared: a small request, and people wait for each other's.
const EVERY_LABELS: Duration = Duration::from_secs(60);

type Cat = Arc<Mutex<Catalog>>;
/// Project folder and link.
type Key = (String, i64);

#[derive(Default)]
struct Copying { cancel: Arc<AtomicBool>, step: Option<server::Step> }

#[derive(Default)]
struct Shared {
    /// By server address; from the keychain on first use. None: there is none.
    tokens: Mutex<HashMap<String, Option<String>>>,
    copying: Mutex<HashMap<Key, Copying>>,
    /// When the background worker looks at a project again.
    next: Mutex<HashMap<Key, Instant>>,
    next_labels: Mutex<HashMap<Key, Instant>>,
    /// One fetch per file at a time.
    files: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    /// What a server last said about its jobs, for when it does not answer.
    jobs: Mutex<HashMap<Key, (u64, Vec<Value>)>>,
    /// Counts the questions about jobs: a late answer to an older one does not replace a newer one.
    asked: AtomicU64,
}
static SHARED: LazyLock<Shared> = LazyLock::new(Shared::default);
static APP: OnceLock<AppHandle> = OnceLock::new();

fn err(e: impl std::fmt::Display) -> String { e.to_string() }

/// Why there is no connection. A certificate is a matter for the administrator, not of the address.
fn unreachable(e: &dyn std::error::Error) -> String {
    let mut last = e;
    while let Some(c) = last.source() { last = c; }
    let why = last.to_string();
    if let Some(c) = why.split("invalid peer certificate: ").nth(1) {
        if c.starts_with("UnknownIssuer") { return "This computer does not trust the certificate of the server. If your institute has its own certificate authority, install it on this computer and start Lite again.".into(); }
        if c.contains("CaUsedAsEndEntity") { return "The server has made its certificate itself. It needs one from a certificate authority, which can be your institute's own.".into(); }
        return format!("The certificate of the server is not valid: {c}. Ask whoever runs the server.");
    }
    if why.contains("InvalidContentType") { return "There is something at this address, but it does not speak HTTPS. In a local network, try http://.".into(); }
    "The server does not answer. Is the address right, and this computer in its network?".into()
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)?
}

// ── HTTP ─────────────────────────────────────────────────────────────────

/// What was typed as the address, in the form it is stored: `https://host[:port][/path]`. Without a scheme
/// a host in the local network is taken as http (the server speaks http itself; TLS comes from a proxy).
pub fn normalize(input: &str) -> Result<String, String> {
    const WHAT: &str = "Enter the address of the server, for example signavis.example.org";
    let s = input.trim();
    // Judged and stored is what the HTTP client makes of the text, never the text itself.
    let parse = |s: &str| reqwest::Url::parse(s).ok().filter(|u| u.host_str().is_some_and(|h| !h.is_empty()));
    let url = match s.split_once("://") {
        Some(_) => parse(s),
        None => parse(&format!("http://{s}")).and_then(|u| if in_lan(&u) { Some(u) } else { parse(&format!("https://{s}")) }),
    }.filter(|u| matches!(u.scheme(), "http" | "https")).ok_or(WHAT)?;
    if !url.username().is_empty() || url.password().is_some() { return Err("The access token goes into its own field, not into the address".into()); }
    if url.scheme() == "http" && !in_lan(&url) { return Err("Plain http is only allowed for hosts in the local network; use https".into()); }
    let path = url.path().trim_end_matches('/');
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    Ok(format!("{}://{}{port}{}", url.scheme(), url.host_str().unwrap_or_default(), path.strip_suffix("/api/v1").unwrap_or(path)))
}
fn in_lan(u: &reqwest::Url) -> bool { u.host_str().is_some_and(crate::webdav_source::is_lan_host) }

/// Where a server may send Lite on to: as with a typed address, http only in the local network; and never from https to http.
fn may_follow(from: &reqwest::Url, to: &reqwest::Url) -> bool { to.scheme() == "https" || to.scheme() == "http" && from.scheme() == "http" && in_lan(to) }

struct Http { client: reqwest::Client, base: String, token: String }

impl Http {
    fn new(address: &str, token: String) -> Result<Self, String> {
        static CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| reqwest::Client::builder()
            .user_agent(concat!("SignaVis-Lite/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            // A server that stops answering; a large file may take its time as long as data comes.
            .read_timeout(Duration::from_secs(90))
            .redirect(reqwest::redirect::Policy::custom(|a| {
                if a.previous().len() <= 5 && a.previous().last().is_some_and(|from| may_follow(from, a.url())) { a.follow() } else { a.error("redirect refused") }
            }))
            .build().map_err(err));
        Ok(Self { client: CLIENT.clone()?, base: format!("{address}/api/v1"), token })
    }

    /// For the server at `address`, with the token stored for it. Asks the keychain: not on an async worker.
    fn stored(address: &str) -> Result<Self, String> {
        Self::new(address, token(address).ok_or("The access token for this server is not on this computer: connect again.")?)
    }

    async fn send(&self, r: reqwest::RequestBuilder) -> Result<reqwest::Response, String> {
        let res = r.bearer_auth(&self.token).send().await.map_err(|e| {
            if e.is_redirect() { "The server sends Lite on to an address that is not allowed: plain http outside the local network, or in a circle.".into() } else if e.is_connect() || e.is_timeout() { unreachable(&e) } else { err(e.without_url()) }
        })?;
        let status = res.status();
        if status.is_success() { return Ok(res); }
        // The server explains itself; anything else in between (a proxy, another service) does not.
        let said = res.bytes().await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| Some(v.get("error")?.as_str()?.to_string()));
        Err(match (status.as_u16(), said) {
            (401, _) => "The server does not know this access token (401). Ask for a new one.".into(),
            (_, Some(e)) => e,
            (404, None) => "No SignaVis server of this version at this address (404).".into(),
            (s, None) => format!("The server answered with HTTP {s}."),
        })
    }
    async fn get(&self, path: &str) -> Result<reqwest::Response, String> { self.send(self.client.get(format!("{}{path}", self.base))).await }
    async fn post(&self, path: &str, body: &Value) -> Result<reqwest::Response, String> { self.with_body(reqwest::Method::POST, path, body).await }
    async fn with_body(&self, method: reqwest::Method, path: &str, body: &Value) -> Result<reqwest::Response, String> {
        self.send(self.client.request(method, format!("{}{path}", self.base)).header("Content-Type", "application/json").body(body.to_string())).await
    }
}

fn wait<T>(f: impl Future<Output = Result<T, String>>) -> Result<T, String> { tauri::async_runtime::block_on(f) }
async fn json_of<T: serde::de::DeserializeOwned>(r: reqwest::Response) -> Result<T, String> {
    serde_json::from_slice(&r.bytes().await.map_err(err)?).map_err(|_| "This is not a SignaVis server, or one of another version.".to_string())
}

/// For threads that may wait.
impl server::Remote for Http {
    fn get(&self, path: &str) -> aw_catalog::Result<Vec<u8>> { Ok(wait(async { Ok(Http::get(self, path).await?.bytes().await.map_err(err)?.to_vec()) })?) }
    fn post(&self, path: &str, body: &Value) -> aw_catalog::Result<Vec<u8>> { Ok(wait(async { Ok(Http::post(self, path, body).await?.bytes().await.map_err(err)?.to_vec()) })?) }
    fn patch(&self, path: &str, body: &Value) -> aw_catalog::Result<Vec<u8>> { Ok(wait(async { Ok(self.with_body(reqwest::Method::PATCH, path, body).await?.bytes().await.map_err(err)?.to_vec()) })?) }
}

// ── Token ────────────────────────────────────────────────────────────────

fn entry(address: &str) -> Result<keyring::Entry, String> { keyring::Entry::new(KEYRING_SERVICE, address).map_err(err) }

fn token(address: &str) -> Option<String> {
    if let Some(t) = SHARED.tokens.lock().ok()?.get(address) { return t.clone(); }
    // without the lock: the keychain may ask the user, or hang
    let t = entry(address).ok().and_then(|e| e.get_password().ok());
    SHARED.tokens.lock().ok()?.entry(address.into()).or_insert(t).clone()
}

/// Keep the token; false: only until Lite is closed (no keychain here).
fn remember(address: &str, token: &str) -> bool {
    if let Ok(mut t) = SHARED.tokens.lock() { t.insert(address.into(), Some(token.into())); }
    entry(address).and_then(|e| e.set_password(token).map_err(err)).inspect_err(|e| eprintln!("[server] keychain: {e}")).is_ok()
}

// ── Audio ────────────────────────────────────────────────────────────────

fn place(cat: &Mutex<Catalog>, id: i64) -> Result<Place, String> { server::place(&*cat.lock().map_err(err)?, id, &machine_name()).map_err(err) }

const NOWHERE: &str = "file not located on this computer";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileEvent<'a> { name: &'a str, bytes: u64, size: i64, finished: bool }

/// The file of a recording on this computer, fetched from the server if it has to be. Waits: for threads only.
pub fn local_file(cat: &Mutex<Catalog>, id: i64) -> Result<PathBuf, String> {
    for _ in 0..3 {
        let (place, file) = {
            let c = cat.lock().map_err(err)?;
            (server::place(&c, id, &machine_name()).map_err(err)?, server::version(&c, id).map_err(err)?)
        };
        let (address, recording, size, target) = match place {
            Place::Here(p) => return Ok(p),
            Place::Nowhere => return Err(NOWHERE.into()),
            Place::Server { keep: None, .. } => return Err("The server's folder is not there: mount it, or connect again without it to fetch files over the network.".into()),
            Place::Server { address, recording, size, keep: Some(p) } => (address, recording, size, p),
        };
        let lock = SHARED.files.lock().map_err(err)?.entry(target.clone()).or_default().clone();
        let _one = lock.lock().map_err(err)?;
        // Replacing a file deletes the fetched one under the same lock: an old one cannot get there afterwards.
        let keep = |part: Option<&Path>| {
            let c = cat.lock().map_err(err)?;
            if server::outdated(&c, id, &file).map_err(err)? { return Ok(false); }
            if let Some(part) = part { std::fs::rename(part, &target).map_err(err)?; }
            Ok(true)
        };
        let r = if target.is_file() { keep(None) } else { Http::stored(&address).and_then(|h| wait(fetch(&h, recording, size, &target, |part| keep(Some(part))))) };
        // who waits for the file (two: the list and this one) has to find the same lock, or two would write one file
        if let Ok(mut f) = SHARED.files.lock() { if Arc::strong_count(&lock) <= 2 { f.remove(&target); } }
        if r? { return Ok(target); }
    }
    Err("The file is being replaced on the server. Try again in a moment.".into())
}

/// Fetches into a file next to `target`; `keep` puts it there, or says false if it is not wanted any more.
async fn fetch(http: &Http, recording: i64, size: i64, target: &Path, keep: impl Fn(&Path) -> Result<bool, String>) -> Result<bool, String> {
    use tokio::io::AsyncWriteExt;
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut res = http.get(&format!("/recordings/{recording}/audio")).await?;
    if let Some(d) = target.parent() { tokio::fs::create_dir_all(d).await.map_err(err)?; }
    let part = PathBuf::from(format!("{}.part", target.display()));
    let done = async {
        let mut f = tokio::fs::File::create(&part).await.map_err(err)?;
        let (mut n, mut told) = (0u64, Instant::now());
        while let Some(chunk) = res.chunk().await.map_err(|e| format!("{name}: {}", e.without_url()))? {
            f.write_all(&chunk).await.map_err(err)?;
            n += chunk.len() as u64;
            if told.elapsed() > Duration::from_millis(300) { told = Instant::now(); tell_file(&name, n, size, false); }
        }
        f.flush().await.map_err(err)?;
        if n != size as u64 { return Err(format!("{name}: the file on the server has changed. Copy the project again.")); }
        drop(f);
        keep(&part)
    }.await;
    if !matches!(done, Ok(true)) { let _ = tokio::fs::remove_file(&part).await; }
    tell_file(&name, if done == Ok(true) { size as u64 } else { 0 }, size, true);
    done
}
fn tell_file(name: &str, bytes: u64, size: i64, finished: bool) {
    if let Some(app) = APP.get() { let _ = app.emit("lite-server-file", FileEvent { name, bytes, size, finished }); }
}

/// Excerpt as WAV, cut by whoever has the file.
pub fn clip(cat: &Mutex<Catalog>, id: i64, t0: f64, t1: f64) -> Result<Vec<u8>, String> {
    match place(cat, id)? {
        Place::Here(p) => aw_catalog::clip::wav(&p, t0, t1).map_err(err),
        Place::Nowhere => Err("The file is not on this computer.".into()),
        Place::Server { address, recording, .. } => {
            if !(t0.is_finite() && t1.is_finite()) { return Err("empty time range".into()); }
            let h = Http::stored(&address)?;
            wait(async { Ok(h.get(&format!("/recordings/{recording}/clip?t0={t0}&t1={t1}")).await?.bytes().await.map_err(err)?.to_vec()) })
        }
    }
}

/// Spectrogram of a recording or a part of it (`range`, s): bytes and top frequency, as `thumb::render`.
pub fn picture(place: &Place, range: Option<(f64, f64)>, spec: ThumbSpec) -> Result<(Vec<u8>, f64), String> {
    match (place, range) {
        (Place::Here(p), None) => aw_catalog::thumb::render(p, spec).map_err(err),
        (Place::Here(p), Some((a, b))) => aw_catalog::thumb::render_window(p, a, b, spec).map_err(err),
        (Place::Nowhere, _) => Err(NOWHERE.into()),
        (Place::Server { address, recording, .. }, _) => {
            let spec = spec.clamp();
            let part = range.map(|(a, b)| format!("&t0={a}&t1={b}")).unwrap_or_default();
            let h = Http::stored(address)?;
            wait(async {
                let r = h.get(&format!("/recordings/{recording}/picture?w={}&h={}&maxHz={}{part}", spec.w, spec.h, spec.max_hz)).await?;
                let hz = r.headers().get("x-max-hz").and_then(|v| v.to_str().ok()?.parse().ok()).ok_or("not understood: the server's picture")?;
                let data = r.bytes().await.map_err(err)?.to_vec();
                if data.len() != (spec.w * spec.h) as usize { return Err("not understood: the server's picture".into()); }
                Ok((data, hz))
            })
        }
    }
}

// ── Copying ──────────────────────────────────────────────────────────────

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncEvent { project_root: String, link: i64, name: String, step: Option<server::Step>, report: Option<server::Report>, error: Option<String>, finished: bool }

fn link_of(cat: &Mutex<Catalog>, link: i64) -> Result<Link, String> { server::link(&*cat.lock().map_err(err)?, link, &machine_name()).map_err(err) }

#[derive(Clone, Copy, PartialEq)]
enum What { All, Labels }

/// Copy what changed on the server, or only exchange labels; one at a time per project. Waits: for threads only.
fn sync(app: &AppHandle, cat: &Cat, root: &str, link: i64, what: What) -> Result<server::Report, String> {
    let key = (root.to_string(), link);
    let l = link_of(cat, link)?;
    if !l.active { return Err("This server project is disconnected.".into()); }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut c = SHARED.copying.lock().map_err(err)?;
        if c.contains_key(&key) { return Err("already copying".into()); }
        c.insert(key.clone(), Copying { cancel: cancel.clone(), step: None });
    }
    let event = |step, report, error, finished| { let _ = app.emit(SERVER_EVENT, SyncEvent { project_root: root.into(), link, name: l.name.clone(), step, report, error, finished }); };
    // Also of a copy that did not get to its end: what it changed is changed.
    let (mut rep, mut told) = (server::Report::default(), false);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let http = Http::stored(&l.address)?;
        let machine = machine_name();
        let s = server::Sync { cat, link, remote: &http, project_dir: Path::new(root), machine: &machine, cancel: &cancel };
        let mut progress = |step: server::Step| {
            if let Ok(mut c) = SHARED.copying.lock() { if let Some(c) = c.get_mut(&key) { c.step = Some(step.clone()); } }
            told = true;
            event(Some(step), None, None, false);
        };
        match what { What::All => s.run_into(&mut rep, &mut progress), What::Labels => s.labels_into(&mut rep, &mut progress) }.map_err(err)
    })).unwrap_or_else(|_| Err("copying stopped unexpectedly".into()));
    let report = (r.is_ok() || !rep.is_empty()).then(|| rep.clone());
    let r = r.map(|()| rep);
    if let Ok(mut c) = SHARED.copying.lock() { c.remove(&key); }
    let soon = if r.as_ref().is_ok_and(|r| r.open_jobs > 0) { EVERY_WITH_JOBS } else { EVERY };
    if let Ok(mut n) = SHARED.next_labels.lock() { n.insert(key.clone(), Instant::now() + EVERY_LABELS); }
    if what == What::Labels {
        // Nobody needs to hear that nothing has changed; that the server is away, the next complete copy says.
        if told || report.as_ref().is_some_and(|r| !r.is_empty()) { event(None, report, None, true); }
        return r;
    }
    if let Ok(mut n) = SHARED.next.lock() { n.insert(key, Instant::now() + soon); }
    if !r.as_ref().is_ok_and(|r| r.cancelled) {
        if let Ok(c) = cat.lock() { let _ = server::mark(&c, link, r.as_ref().err().map(|e| e.as_str())); }
    }
    event(None, report, r.as_ref().err().cloned(), true);
    r
}

/// Something that belongs on the server was changed in this project: look soon, not at the next turn.
pub fn soon(root: &str) {
    if let Ok(mut n) = SHARED.next.lock() {
        for (_, t) in n.iter_mut().filter(|(k, _)| k.0 == root) { *t = (*t).min(Instant::now() + Duration::from_secs(5)); }
    }
}

/// Keeps the copies of the open projects up to date.
pub fn spawn_worker(app: AppHandle) {
    let _ = APP.set(app.clone());
    std::thread::Builder::new().name("server-sync".into()).spawn(move || loop {
        std::thread::sleep(TICK);
        for (root, cat) in app.state::<CatalogState>().open_ones() {
            let links = cat.lock().ok().and_then(|c| server::links(&c, &machine_name()).ok()).unwrap_or_default();
            for l in links.into_iter().filter(|l| l.active) {
                let due = SHARED.next.lock().is_ok_and(|n| n.get(&(root.clone(), l.id)).is_none_or(|t| Instant::now() >= *t));
                let labels_due = l.share_labels && SHARED.next_labels.lock().is_ok_and(|n| n.get(&(root.clone(), l.id)).is_none_or(|t| Instant::now() >= *t));
                let what = if due { What::All } else if labels_due { What::Labels } else { continue };
                if let Err(e) = sync(&app, &cat, &root, l.id, what) { eprintln!("[server] {}: {e}", l.name); }
            }
        }
    }).expect("thread");
}

// ── Commands ─────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
pub struct ServerProject { id: i64, uid: String, name: String, /** admin / manager / member; servers before members do not say. */ #[serde(default)] role: Option<String> }

/// Projects on a server. Without a token the stored one is used.
#[tauri::command]
pub async fn server_projects(address: String, token: Option<String>) -> Result<Vec<ServerProject>, String> {
    let address = normalize(&address)?;
    let http = blocking(move || match given(token) { Some(t) => Http::new(&address, t), None => Http::stored(&address) }).await?;
    json_of(http.get("/projects").await?).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Login { address: String, me: Value, /** False: the token is only known until Lite is closed. */ remembered: bool }

/// Who the token belongs to; a new one is kept. For running the server, before or without following a project.
#[tauri::command]
pub async fn server_login(address: String, token: Option<String>) -> Result<Login, String> {
    let address = normalize(&address)?;
    blocking(move || {
        let token = given(token);
        let http = match &token { Some(t) => Http::new(&address, t.clone())?, None => Http::stored(&address)? };
        let me = wait(async { json_of(http.get("/me").await?).await })?;
        let remembered = token.is_none_or(|t| remember(&address, &t));
        Ok(Login { address, me, remembered })
    }).await
}

/// What the page may ask for by itself: people, folders, jobs. Nothing that belongs into the catalog.
fn is_admin_path(path: &str) -> bool {
    let p = path.split('?').next().unwrap_or("");
    let first = p.strip_prefix('/').unwrap_or("").split('/').next().unwrap_or("");
    matches!(first, "projects" | "roots" | "jobs" | "tokens" | "folders" | "workers") && p.split('/').all(|s| s != ".." && s != ".") && !p.contains(['%', '\\', '#'])
}

/// A request for running the server, with the token stored for it. No content is `null`.
#[tauri::command]
pub async fn server_admin(address: String, method: String, path: String, body: Option<Value>) -> Result<Value, String> {
    if !is_admin_path(&path) { return Err("not a request for running the server".into()); }
    let method = match method.as_str() { "GET" => reqwest::Method::GET, "POST" => reqwest::Method::POST, "PUT" => reqwest::Method::PUT, "PATCH" => reqwest::Method::PATCH, "DELETE" => reqwest::Method::DELETE, m => return Err(format!("unknown method {m}")) };
    let address = normalize(&address)?;
    let http = blocking(move || Http::stored(&address)).await?;
    let r = if method == reqwest::Method::GET { http.get(&path).await? } else { http.with_body(method, &path, &body.unwrap_or(json!({}))).await? };
    if r.status() == reqwest::StatusCode::NO_CONTENT { return Ok(Value::Null); }
    json_of(r).await
}
fn given(token: Option<String>) -> Option<String> { token.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected { link: i64, /** False: the token is only known until Lite is closed. */ remembered: bool }

/// Follow a project of the server in this one. `mount`: the server's data folder on this computer.
#[tauri::command]
pub async fn server_connect(state: tauri::State<'_, CatalogState>, project_root: String, address: String, token: Option<String>, project: i64, mount: Option<String>) -> Result<Connected, String> {
    let address = normalize(&address)?;
    let cat = state.get(&project_root)?;
    blocking(move || {
        let token = given(token);
        let http = match &token { Some(t) => Http::new(&address, t.clone())?, None => Http::stored(&address)? };
        let s: server::State = wait(async { json_of(http.get(&format!("/projects/{project}/state")).await?).await })?;
        let link = server::connect(&*cat.lock().map_err(err)?, &address, &s, mount.as_deref().filter(|m| !m.trim().is_empty()), &machine_name()).map_err(err)?;
        Ok(Connected { link, remembered: token.is_none_or(|t| remember(&address, &t)) })
    }).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkInfo {
    #[serde(flatten)]
    link: Link,
    copying: bool,
    step: Option<server::Step>,
    /// Audio fetched so far.
    cached_bytes: u64,
}

fn size_of(dir: &Path) -> u64 { walkdir::WalkDir::new(dir).into_iter().flatten().filter_map(|e| e.metadata().ok().filter(|m| m.is_file())).map(|m| m.len()).sum() }

/// Server projects of this project.
#[tauri::command]
pub async fn server_links(state: tauri::State<'_, CatalogState>, project_root: String) -> Result<Vec<LinkInfo>, String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let (links, dirs) = {
            let c = cat.lock().map_err(err)?;
            let links = server::links(&c, &machine_name()).map_err(err)?;
            let dirs = links.iter().map(|l| server::cache_dirs(&c, l.id, Path::new(&project_root))).collect::<Result<Vec<_>, _>>().map_err(err)?;
            (links, dirs)
        };
        let copying = SHARED.copying.lock().map_err(err)?;
        Ok(links.into_iter().zip(dirs).map(|(link, dirs)| {
            let c = copying.get(&(project_root.clone(), link.id));
            LinkInfo { copying: c.is_some(), step: c.and_then(|c| c.step.clone()), cached_bytes: dirs.iter().map(|d| size_of(d)).sum(), link }
        }).collect())
    }).await
}

#[tauri::command]
pub async fn server_sync(app: AppHandle, state: tauri::State<'_, CatalogState>, project_root: String, link: i64) -> Result<server::Report, String> {
    let cat = state.get(&project_root)?;
    blocking(move || sync(&app, &cat, &project_root, link, What::All)).await
}

/// Share the own labels on recordings of a server project with the others there, or stop.
#[tauri::command]
pub async fn server_share_labels(state: tauri::State<'_, CatalogState>, project_root: String, link: i64, on: bool) -> Result<(), String> {
    let cat = state.get(&project_root)?;
    blocking(move || server::share_labels(&*cat.lock().map_err(err)?, link, on).map_err(err)).await
}

#[tauri::command]
pub fn server_sync_cancel(project_root: String, link: i64) {
    if let Ok(c) = SHARED.copying.lock() { if let Some(c) = c.get(&(project_root, link)) { c.cancel.store(true, Ordering::SeqCst); } }
}

/// Stop following a server project; recordings, results and labels stay.
#[tauri::command]
pub async fn server_disconnect(state: tauri::State<'_, CatalogState>, project_root: String, link: i64) -> Result<(), String> {
    let cat = state.get(&project_root)?;
    server_sync_cancel(project_root, link);
    blocking(move || server::disconnect(&*cat.lock().map_err(err)?, link).map_err(err)).await
}

/// Delete the audio fetched from the server; it is fetched again when needed.
#[tauri::command]
pub async fn server_clear_audio(state: tauri::State<'_, CatalogState>, project_root: String, link: i64) -> Result<(), String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let dirs = server::cache_dirs(&*cat.lock().map_err(err)?, link, Path::new(&project_root)).map_err(err)?;
        for d in dirs.iter().filter(|d| d.is_dir()) { std::fs::remove_dir_all(d).map_err(err)?; }
        Ok(())
    }).await
}

// ── Jobs on the server ───────────────────────────────────────────────────

/// The recordings of a view that are on a server: link → their ids there.
fn on_servers(cat: &Mutex<Catalog>, filter: &Filter) -> Result<Vec<(Link, Vec<i64>)>, String> {
    let c = cat.lock().map_err(err)?;
    let links: Vec<Link> = server::links(&c, &machine_name()).map_err(err)?.into_iter().filter(|l| l.active).collect();
    if links.is_empty() { return Ok(vec![]); }
    let ids = aw_catalog::query::ids(&c, filter).map_err(err)?;
    let mut by_link = server::remote_ids(&c, &ids).map_err(err)?;
    Ok(links.into_iter().filter_map(|l| by_link.remove(&l.id).map(|v| (l, v))).collect())
}

#[derive(Serialize)]
pub struct OnServer { link: i64, name: String, count: usize }

/// How many recordings of the view a server could compute.
#[tauri::command]
pub async fn server_count(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter) -> Result<Vec<OnServer>, String> {
    let cat = state.get(&project_root)?;
    blocking(move || Ok(on_servers(&cat, &filter)?.into_iter().map(|(l, v)| OnServer { link: l.id, name: l.name, count: v.len() }).collect())).await
}

/// Have the server's workers run BirdNET over the recordings of the view that are there. Returns how many.
#[tauri::command]
pub async fn server_run_birdnet(state: tauri::State<'_, CatalogState>, project_root: String, filter: Filter, label: String, params: BirdnetParams) -> Result<usize, String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let mut n = 0;
        for (l, ids) in on_servers(&cat, &filter)? {
            let label: String = label.chars().filter(|c| !c.is_control()).take(100).collect();
            // through text: an f32 written into a JSON value directly would become 0.029999999329447746
            let params: Value = serde_json::from_str(&serde_json::to_string(&params).map_err(err)?).map_err(err)?;
            let body = json!({ "kind": "birdnet", "label": if label.trim().is_empty() { "BirdNET".into() } else { label }, "filter": { "ids": ids }, "params": params });
            let http = Http::stored(&l.address)?;
            wait(async { http.post(&format!("/projects/{}/jobs", l.project), &body).await.map(|_| ()) })?;
            if let Ok(mut next) = SHARED.next.lock() { next.insert((project_root.clone(), l.id), Instant::now() + EVERY_WITH_JOBS); }
            n += ids.len();
        }
        if n == 0 { return Err("No recording of this view is on a server.".into()); }
        Ok(n)
    }).await
}

/// What a server said about its jobs, or if it did not answer, the last time.
fn last_jobs(key: Key, asked: u64, now: Option<Vec<Value>>) -> Vec<Value> {
    let Ok(mut known) = SHARED.jobs.lock() else { return now.unwrap_or_default() };
    let last = known.entry(key).or_default();
    if let Some(v) = now { if asked > last.0 { *last = (asked, v); } }
    last.1.clone()
}

/// Jobs of the connected projects, newest first, as the task list shows them. Of a server that does not answer,
/// those it had last.
#[tauri::command]
pub async fn server_jobs(state: tauri::State<'_, CatalogState>, project_root: String) -> Result<Vec<Value>, String> {
    let cat = state.get(&project_root)?;
    blocking(move || {
        let links = server::links(&*cat.lock().map_err(err)?, &machine_name()).map_err(err)?;
        let mut out: Vec<Value> = Vec::new();
        for l in links.into_iter().filter(|l| l.active) {
            let question = SHARED.asked.fetch_add(1, Ordering::SeqCst) + 1;
            let answer = Http::stored(&l.address).and_then(|h| wait(async { json_of::<Vec<Value>>(h.get(&format!("/projects/{}/jobs", l.project)).await?).await })).ok();
            let jobs = last_jobs((project_root.clone(), l.id), question, answer);
            for mut j in jobs.into_iter().filter(|j| j["kind"] != "scan" || matches!(j["status"].as_str(), Some("queued" | "running"))) {
                j["link"] = json!(l.id);
                j["server"] = json!(l.name);
                out.push(j);
            }
        }
        out.sort_by_key(|j| std::cmp::Reverse(j["createdAt"].as_i64()));
        out.truncate(20);
        Ok(out)
    }).await
}

async fn http_of(state: &CatalogState, project_root: &str, link: i64) -> Result<Http, String> {
    let cat = state.get(project_root)?;
    blocking(move || Http::stored(&link_of(&cat, link)?.address)).await
}

#[tauri::command]
pub async fn server_job_cancel(state: tauri::State<'_, CatalogState>, project_root: String, link: i64, job: i64) -> Result<(), String> {
    http_of(&state, &project_root, link).await?.post(&format!("/jobs/{job}/cancel"), &json!({})).await.map(|_| ())
}

/// [file, message], as `jobs_errors`.
#[tauri::command]
pub async fn server_job_errors(state: tauri::State<'_, CatalogState>, project_root: String, link: i64, job: i64) -> Result<Vec<(Option<String>, String)>, String> {
    all_errors(&http_of(&state, &project_root, link).await?, job).await
}
async fn all_errors(http: &Http, job: i64) -> Result<Vec<(Option<String>, String)>, String> {
    #[derive(Deserialize)]
    struct E { recording: i64, path: Option<String>, message: String }
    const PAGE: usize = 1000;
    let (mut out, mut after) = (Vec::new(), 0);
    loop {
        let page: Vec<E> = json_of(http.get(&format!("/jobs/{job}/errors?limit={PAGE}&after={after}")).await?).await?;
        let n = page.len();
        // the server may give fewer at a time than asked for: done when there are no more
        let Some(last) = page.last().map(|e| e.recording).filter(|l| *l > after) else { return Ok(out) };
        after = last;
        out.extend(page.into_iter().map(|e| (e.path, e.message)));
        if n < 200 { return Ok(out); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        let ok = |s: &str| normalize(s).unwrap();
        assert_eq!(ok(" 10.9.8.5:8790/ "), "http://10.9.8.5:8790");
        assert_eq!(ok("signavis.example.org"), "https://signavis.example.org");
        assert_eq!(ok("HTTPS://x.org/signavis/api/v1/"), "https://x.org/signavis");
        assert_eq!(ok("http://nas.local:8790"), "http://nas.local:8790");
        assert_eq!(ok("nas.local/x?y#z"), "http://nas.local/x");
        // what would be asked, not what it looks like
        assert_eq!(ok("https://x.org\\.local"), "https://x.org/.local");
        assert_eq!(ok("x.org\\.local"), "https://x.org/.local");
        assert_eq!(ok("http://0x7f.1:80"), "http://127.0.0.1");
        for bad in ["http://x.org\\.local", "http://x.org\\@10.0.0.1", "http://ex\tample.org", "http://u:p@10.0.0.1", "sv_abc@nas.local"] { assert!(normalize(bad).is_err(), "{bad}"); }
        for bad in ["", "http://", "http://example.org", "ftp://10.0.0.1", "https://sv_abc@x.org", "a b"] { assert!(normalize(bad).is_err(), "{bad}"); }
    }

    #[test]
    fn why_there_is_no_connection() {
        #[derive(Debug)]
        struct E(&'static str, Option<Box<E>>);
        impl std::fmt::Display for E { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str(self.0) } }
        impl std::error::Error for E { fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { self.1.as_deref().map(|e| e as _) } }
        let why = |s| unreachable(&E("error sending request", Some(Box::new(E(s, None)))));
        assert!(why("invalid peer certificate: UnknownIssuer").contains("does not trust"));
        assert!(why("invalid peer certificate: Other(OtherError(CaUsedAsEndEntity))").contains("made its certificate itself"));
        assert!(why("invalid peer certificate: certificate expired: verification time 1 (UNIX), but certificate is not valid after 0").contains("certificate expired"));
        assert!(why("received corrupt message of type InvalidContentType").contains("does not speak HTTPS"));
        assert!(why("Connection refused (os error 111)").contains("does not answer"));
    }

    /// One server thread: answers `n` requests with what `f` makes of the request line.
    fn serve(n: usize, f: impl Fn(&str) -> (u16, Vec<u8>) + Send + 'static) -> String {
        let s = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let at = format!("http://{}", s.server_addr());
        std::thread::spawn(move || for _ in 0..n {
            let r = s.recv().unwrap();
            let auth = r.headers().iter().any(|h| h.field.equiv("Authorization") && h.value.as_str() == "Bearer sv_t");
            let (code, body) = if auth { f(r.url()) } else { (401, br#"{"error":"x"}"#.to_vec()) };
            let _ = r.respond(tiny_http::Response::from_data(body).with_status_code(code));
        });
        at
    }

    #[test]
    fn a_server_cannot_send_lite_just_anywhere() {
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        for (from, to, ok) in [("http://nas.local", "https://x.org", true), ("http://nas.local", "http://10.0.0.1/a", true), ("https://x.org", "https://y.org", true),
            ("http://nas.local", "http://x.org", false), ("https://x.org", "http://x.org", false), ("https://x.org", "http://10.0.0.1", false)] { assert_eq!(may_follow(&u(from), &u(to)), ok, "{from} {to}"); }
        let s = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let at = format!("http://{}", s.server_addr());
        std::thread::spawn(move || {
            let to = tiny_http::Header::from_bytes("Location", "http://signavis.invalid/api/v1/projects").unwrap();
            let _ = s.recv().unwrap().respond(tiny_http::Response::empty(307).with_header(to));
        });
        // had it been asked, the message would be that it does not answer
        assert!(wait(Http::new(&at, "sv_t".into()).unwrap().get("/projects")).err().unwrap().contains("not allowed"));
    }

    #[test]
    fn all_errors_of_a_job_are_read() {
        let at = serve(4, |url| {
            let after: i64 = url.split("after=").nth(1).unwrap().parse().unwrap();
            let page: Vec<Value> = (after + 1..=450).take(200).map(|i| json!({"recording": i, "path": format!("{i}.wav"), "message": "x"})).collect();
            (200, serde_json::to_vec(&page).unwrap())
        });
        let all = wait(all_errors(&Http::new(&at, "sv_t".into()).unwrap(), 1)).unwrap();
        assert_eq!((all.len(), all[449].0.as_deref()), (450, Some("450.wav")));
    }

    #[test]
    fn jobs_of_a_server_that_is_away_are_still_known() {
        let key = || ("/jobs-test".to_string(), 1);
        assert!(last_jobs(key(), 1, None).is_empty());
        last_jobs(key(), 3, Some(vec![json!({"id": 1})]));
        assert_eq!(last_jobs(key(), 4, None), [json!({"id": 1})]);
        assert_eq!(last_jobs(key(), 2, Some(vec![json!({"id": 9})])), [json!({"id": 1})], "the answer to an older question");
        assert!(last_jobs(key(), 5, Some(vec![])).is_empty() && last_jobs(key(), 6, None).is_empty());
    }

    #[test]
    fn a_file_is_fetched_whole_or_not_at_all() {
        let at = serve(5, |url| match url { "/api/v1/recordings/1/audio" => (200, b"0123456789".to_vec()), _ => (404, b"<html>".to_vec()) });
        let dir = std::env::temp_dir().join(format!("sv-fetch-{}", new_id()));
        let (file, http) = (dir.join("S1/a.wav"), Http::new(&at, "sv_t".into()).unwrap());
        let put = |part: &Path| std::fs::rename(part, &file).map(|_| true).map_err(err);
        assert!(wait(fetch(&http, 1, 11, &file, put)).unwrap_err().contains("changed"));
        assert!(!file.exists() && std::fs::read_dir(dir.join("S1")).unwrap().next().is_none(), "no remains");
        // replaced on the server meanwhile
        assert_eq!(wait(fetch(&http, 1, 10, &file, |_| Ok(false))), Ok(false));
        assert!(std::fs::read_dir(dir.join("S1")).unwrap().next().is_none(), "no remains");
        assert_eq!(wait(fetch(&http, 1, 10, &file, put)), Ok(true));
        assert_eq!(std::fs::read(&file).unwrap(), b"0123456789");
        assert!(wait(http.get("/projects")).unwrap_err().contains("No SignaVis server"));
        assert!(wait(Http::new(&at, "other".into()).unwrap().get("/projects")).unwrap_err().contains("401"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_requests_for_running_the_server() {
        for ok in ["/projects", "/projects/1/members/2", "/folders?path=a%20b/../c", "/tokens/3/renew", "/jobs/1", "/workers", "/roots/1/scan"] { assert!(is_admin_path(ok), "{ok}"); }
        for bad in ["", "projects", "/", "/worker/claim", "/recordings/1/audio", "//x/projects", "/projects/../recordings/1", "/projects/%2e%2e/recordings/1", "/projects/1#x", "/projects\\x"] { assert!(!is_admin_path(bad), "{bad}"); }
    }

    #[test]
    fn the_server_says_itself_what_is_not_allowed() {
        let at = serve(1, |_| (403, br#"{"error":"only a manager of the project can do that"}"#.to_vec()));
        assert_eq!(wait(Http::new(&at, "sv_t".into()).unwrap().get("/projects/1/members/candidates")).unwrap_err(), "only a manager of the project can do that");
    }
    fn new_id() -> String { aw_catalog::new_uid() }
}
