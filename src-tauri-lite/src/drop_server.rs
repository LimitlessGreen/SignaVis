// ═══════════════════════════════════════════════════════════════════════
// drop_server.rs — Lite receives BirdNET Live uploads itself
//
// A small write-only WebDAV endpoint (the subset the BirdNET Live app and
// upstream tools/webdav_drop_server speak): OPTIONS, MKCOL, PUT, HEAD for
// contributors; PROPFIND/GET/DELETE/MOVE/COPY/PROPPATCH are always refused.
// Each invite is a token (id + secret, salted SHA-256, constant-time compare,
// revocable); its writes land in <project>/.signavis/phone-uploads/<token>/
// whatever path the phone sends. Finished session ZIPs are imported into the
// catalog automatically (aw_catalog::birdnet_live) a few seconds after the
// last upload. Off by default; bound to the LAN address the user picks.
// Nobody needs an invite to connect, so connections, waiting times and the
// data read from strangers are bounded.
// Plain http is fine for the app on LAN hosts only (its isLanHost rule).
// ═══════════════════════════════════════════════════════════════════════

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use hyper::body::{Body as _, Bytes, Incoming};
use http_body_util::{BodyExt as _, Empty};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

pub const SLUG: &str = "birdnet-live";
const CONFIG_FILE: &str = ".signavis/drop-server.json";
pub const UPLOADS_DIR: &str = ".signavis/phone-uploads";
const JOIN_LINK_BASE: &str = "https://birdnet-team.github.io/birdnet-live-app/join";
const DEFAULT_PORT: u16 = 8787;
const CONTRIBUTOR_METHODS: &str = "OPTIONS, MKCOL, PUT, HEAD";
/// Quiet time after the last finished session upload before importing.
const IMPORT_DEBOUNCE: Duration = Duration::from_secs(3);
/// Uploads that keep coming put the import off no longer than this.
const IMPORT_MAX_WAIT: Duration = Duration::from_secs(30);
/// Open connections, in all and from one address. Each carries one request; more have to wait or are closed.
const MAX_CONNECTIONS: usize = 64;
const MAX_PER_ADDRESS: usize = 16;
/// A request whose head takes longer is dropped.
const HEAD_TIMEOUT: Duration = Duration::from_secs(15);
/// An upload of which nothing arrives for this long has failed.
const BODY_STALLED: Duration = Duration::from_secs(60);
/// What is read of a refused upload, so that the phone gets the answer instead of a broken connection.
const DRAIN_BYTES: u64 = 16 << 20;
const DRAIN_TIME: Duration = Duration::from_secs(20);

// ── Config (per project) ─────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    pub id: String,
    pub label: String,
    hash: String,
    pub created_at: String,
    #[serde(default)] pub revoked: bool,
    #[serde(default)] pub uploads: u64,
    #[serde(default)] pub last_upload: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DropConfig {
    salt: String,
    #[serde(default = "default_port")] pub port: u16,
    #[serde(default)] pub host: Option<String>,
    #[serde(default = "default_max_mb")] pub max_file_mb: u64,
    #[serde(default = "default_rate")] pub rate_per_minute: usize,
    #[serde(default)] pub tokens: Vec<Token>,
}
fn default_port() -> u16 { DEFAULT_PORT }
fn default_max_mb() -> u64 { 600 }
fn default_rate() -> usize { 600 }

impl DropConfig {
    fn new() -> Result<Self, String> {
        Ok(Self { salt: random_hex(16)?, port: DEFAULT_PORT, host: None, max_file_mb: 600, rate_per_minute: 600, tokens: vec![] })
    }
    fn load(project_root: &Path) -> Result<Self, String> {
        match std::fs::read(project_root.join(CONFIG_FILE)) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("{CONFIG_FILE}: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::new(),
            Err(e) => Err(e.to_string()),
        }
    }
    fn save(&self, project_root: &Path) -> Result<(), String> {
        let path = project_root.join(CONFIG_FILE);
        if let Some(p) = path.parent() { std::fs::create_dir_all(p).map_err(|e| e.to_string())?; }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).unwrap()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
    }
    /// Contributor token id when the credentials match a live token.
    fn verify(&self, id: &str, secret: &str) -> Option<&Token> {
        let digest = hash_secret(&self.salt, secret);
        self.tokens.iter().find(|t| t.id == id && !t.revoked).filter(|t| ct_eq(t.hash.as_bytes(), digest.as_bytes()))
    }
}

fn hash_secret(salt: &str, secret: &str) -> String {
    Sha256::digest(format!("{salt}:{secret}").as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut b = vec![0u8; bytes];
    getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// URL-safe secret (base64url without padding, 24 random bytes like upstream).
fn new_secret() -> Result<String, String> {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut b = [0u8; 24];
    getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
    Ok(b.chunks(3).flat_map(|c| {
        let n = (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
        [18, 12, 6, 0].map(|s| A[((n >> s) & 63) as usize] as char)
    }).collect())
}

pub(crate) fn now_iso() -> String { chrono_like_now() }
fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()) as i64;
    let (d, s) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // civil-from-days (Howard Hinnant)
    let z = d + 719468; let era = z.div_euclid(146097); let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153; let day = doy - (153 * mp + 2) / 5 + 1; let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}Z", s / 3600, s / 60 % 60, s % 60)
}

// ── Paths ────────────────────────────────────────────────────────────────

/// Same rule as upstream SEGMENT_RE: letters, digits and a few signs; may start with a dot
/// (the app's `.birdnet-live` folder) but `.`/`..` are refused.
fn segment_ok(s: &str) -> bool {
    if s == "." || s == ".." || s.is_empty() || s.len() > 255 { return false; }
    let mut chars = s.chars();
    let first = chars.next().unwrap();
    (first.is_ascii_alphanumeric() || first == '_' || first == '.')
        && chars.all(|c| c.is_ascii_alphanumeric() || "._#@()[]+=,& -".contains(c))
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else { out.push(b[i]); i += 1; }
    }
    String::from_utf8(out).ok()
}

/// Request path → segments below the slug, or None (404). Segments are checked separately.
fn route(url: &str) -> Option<(Vec<String>, bool)> {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let is_dir = path.ends_with('/');
    let segs: Option<Vec<String>> = path.split('/').filter(|s| !s.is_empty()).map(percent_decode).collect();
    let segs = segs?;
    if segs.first().map(String::as_str) != Some(SLUG) { return None; }
    Some((segs[1..].to_vec(), is_dir))
}

// ── Request handling ─────────────────────────────────────────────────────

#[derive(Default)]
struct RateLimiter { hits: HashMap<String, VecDeque<Instant>> }
impl RateLimiter {
    fn allow(&mut self, key: &str, per_minute: usize) -> bool {
        let now = Instant::now();
        let q = self.hits.entry(key.to_string()).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) { q.pop_front(); }
        if q.len() >= per_minute { return false; }
        q.push_back(now);
        true
    }
}

const AUTH_FAILS_PER_MINUTE: usize = 30;

struct Shared {
    /// Projects this server receives for, with their invites. The invite (user name) picks the project.
    projects: Mutex<HashMap<PathBuf, DropConfig>>,
    token_limit: Mutex<RateLimiter>,
    /// Failed logins per client address (guessing).
    auth_fail: Mutex<RateLimiter>,
    /// What arrived, per project.
    stats: Mutex<HashMap<PathBuf, Stats>>,
    /// Uploads being written right now.
    uploading: AtomicUsize,
    on_session: Mutex<Option<mpsc::Sender<PathBuf>>>,
}

impl Shared {
    /// Project, token and requests per minute of matching credentials.
    fn verify(&self, id: &str, secret: &str) -> Option<(PathBuf, String, usize)> {
        let projects = self.projects.lock().unwrap();
        projects.iter().find_map(|(root, cfg)| cfg.verify(id, secret).map(|t| (root.clone(), t.id.clone(), cfg.rate_per_minute)))
    }
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub files: u64,
    pub sessions: u64,
    pub bytes: u64,
    pub last_upload: Option<String>,
    pub last_import: Option<String>,
    pub last_error: Option<String>,
}

impl Stats {
    fn imported(&mut self, res: &Result<aw_catalog::birdnet_live::ImportReport, String>) {
        match res {
            Ok(r) => {
                self.last_import = Some(format!("{} at {}", r.sessions, now_iso()));
                if let Some(p) = crate::online_sources::problem(&r.failed, "could not be imported") { self.last_error = Some(p); }
            }
            Err(e) => self.last_error = Some(e.clone()),
        }
    }
}

fn uploads_root(project_root: &Path) -> PathBuf { project_root.join(UPLOADS_DIR) }

type Resp = hyper::Response<Empty<Bytes>>;
type Req = hyper::Request<Incoming>;
fn resp(code: u16) -> Resp {
    let mut r = Resp::new(Empty::new());
    *r.status_mut() = hyper::StatusCode::from_u16(code).unwrap_or(hyper::StatusCode::INTERNAL_SERVER_ERROR);
    r
}
fn with_header(mut r: Resp, k: &'static str, v: &'static str) -> Resp {
    r.headers_mut().insert(k, hyper::header::HeaderValue::from_static(v));
    r
}

fn basic_auth(req: &Req) -> Option<(String, String)> {
    use base64_lite::decode;
    let v = req.headers().get(hyper::header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Basic ")?;
    let raw = String::from_utf8(decode(v.trim())?).ok()?;
    let (u, p) = raw.split_once(':')?;
    Some((u.to_string(), p.to_string()))
}

/// Minimal base64 decoder (std only) for the Authorization header.
mod base64_lite {
    pub fn decode(s: &str) -> Option<Vec<u8>> {
        let val = |c: u8| -> Option<u32> { Some(match c {
            b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62, b'/' | b'_' => 63, _ => return None }.into()) };
        let s = s.trim_end_matches('=').as_bytes();
        let mut out = Vec::with_capacity(s.len() * 3 / 4);
        for chunk in s.chunks(4) {
            let mut n = 0u32;
            for (i, &c) in chunk.iter().enumerate() { n |= val(c)? << (18 - 6 * i); }
            let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
            match chunk.len() { 4 => out.extend_from_slice(&bytes), 3 => out.extend_from_slice(&bytes[..2]), 2 => out.push(bytes[0]), _ => return None }
        }
        Some(out)
    }
}

async fn drain(body: &mut Incoming) {
    let _ = tokio::time::timeout(DRAIN_TIME, async {
        let mut n = 0;
        while let Some(Ok(f)) = body.frame().await {
            n += f.data_ref().map_or(0, |d| d.len() as u64);
            if n > DRAIN_BYTES { break; }
        }
    }).await;
}

async fn handle(shared: Arc<Shared>, client: IpAddr, mut req: Req) -> Result<Resp, std::convert::Infallible> {
    let r = process(&shared, client, &mut req).await;
    if !req.body().is_end_stream() { drain(req.body_mut()).await; }
    Ok(r)
}

async fn process(shared: &Shared, client: IpAddr, req: &mut Req) -> Resp {
    // Credentials first: nothing is revealed (not even 404) without a valid token.
    let Some((project_root, token_id, per_minute)) = basic_auth(req).and_then(|(u, p)| shared.verify(&u, &p)) else {
        let allowed = shared.auth_fail.lock().unwrap().allow(&client.to_string(), AUTH_FAILS_PER_MINUTE);
        return if allowed { with_header(resp(401), "WWW-Authenticate", "Basic realm=\"SignaVis Lite\"") } else { resp(429) };
    };
    if !shared.token_limit.lock().unwrap().allow(&token_id, per_minute) { return resp(429); }
    let Some((rest, is_dir)) = route(req.uri().path()) else { return resp(404) };
    if !rest.iter().all(|s| segment_ok(s)) { return resp(403); }
    let base = uploads_root(&project_root).join(&token_id);
    let local = rest.iter().fold(base.clone(), |p, s| p.join(s));

    match req.method().as_str().to_ascii_uppercase().as_str() {
        "OPTIONS" => with_header(with_header(resp(200), "DAV", "1"), "Allow", CONTRIBUTOR_METHODS),
        "MKCOL" => {
            if rest.is_empty() || local.exists() { return resp(405); }
            if let Some(parent) = local.parent() {
                if parent == base { let _ = std::fs::create_dir_all(&base); }
                if !parent.is_dir() { return resp(409); }
            }
            match std::fs::create_dir(&local) { Ok(()) => resp(201), Err(_) => resp(500) }
        }
        "HEAD" => {
            if local.is_file() || local.is_dir() { resp(200) } else { resp(404) }
        }
        "PUT" => {
            let _busy = Uploading::new(&shared.uploading);
            put(shared, req, &project_root, &token_id, &base, &local, rest.is_empty() || is_dir).await
        }
        // Reading, listing, deleting, moving: never over HTTP.
        _ => resp(403),
    }
}

/// Counts an upload as long as it runs, also when its connection breaks.
struct Uploading<'a>(&'a AtomicUsize);
impl<'a> Uploading<'a> { fn new(n: &'a AtomicUsize) -> Self { n.fetch_add(1, Ordering::SeqCst); Self(n) } }
impl Drop for Uploading<'_> { fn drop(&mut self) { self.0.fetch_sub(1, Ordering::SeqCst); } }

/// A file being written; gone again unless it was completed (the phone left, the receiver was stopped).
struct Part(PathBuf);
impl Drop for Part { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }

async fn write_body(body: &mut Incoming, len: u64, tmp: &Path) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    use tokio::io::AsyncWriteExt as _;
    let mut f = tokio::io::BufWriter::with_capacity(256 << 10, tokio::fs::File::create(tmp).await?);
    let mut n = 0;
    while let Some(frame) = tokio::time::timeout(BODY_STALLED, body.frame()).await.map_err(|_| Error::new(ErrorKind::TimedOut, "nothing more arrived"))? {
        let Ok(data) = frame.map_err(Error::other)?.into_data() else { continue };
        n += data.len() as u64;
        f.write_all(&data).await?;
    }
    if n != len { return Err(Error::new(ErrorKind::UnexpectedEof, "client closed early")); }
    f.flush().await?;
    let f = f.into_inner();
    f.sync_all().await?;
    drop(f.into_std().await);   // closed before it is renamed
    Ok(())
}

async fn put(shared: &Shared, req: &mut Req, project_root: &Path, token_id: &str, base: &Path, local: &Path, is_dir: bool) -> Resp {
    let Some(len) = req.headers().get(hyper::header::CONTENT_LENGTH).and(req.body().size_hint().exact()) else { return resp(411) };
    if is_dir { return resp(403); }
    let max = shared.projects.lock().unwrap().get(project_root).map_or(600, |c| c.max_file_mb) * 1024 * 1024;
    // A registration the importer would not read does not have to be stored.
    let registration = local.strip_prefix(base).is_ok_and(|rel| {
        aw_catalog::birdnet_live::registration_code(&rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")).is_some()
    });
    if len > if registration { max.min(aw_catalog::birdnet_live::MAX_REGISTRATION) } else { max } { return resp(413); }
    if local.is_dir() { return resp(409); }
    let Some(parent) = local.parent() else { return resp(403) };
    // The app creates folders with MKCOL first; the token folder itself appears on demand.
    if parent == base { let _ = std::fs::create_dir_all(base); }
    if !parent.is_dir() { return resp(409); }
    let existed = local.exists();
    let name = local.file_name().unwrap().to_string_lossy().to_string();
    let tmp = Part(parent.join(format!(".{name}.{}.part", random_hex(8).unwrap_or_default())));
    let written = match write_body(req.body_mut(), len, &tmp.0).await { Ok(()) => std::fs::rename(&tmp.0, local), e => e };
    if let Err(e) = written {
        shared.stats.lock().unwrap().entry(project_root.to_path_buf()).or_default().last_error = Some(format!("{name}: {e}"));
        return resp(500);
    }
    let session = name.to_ascii_lowercase().ends_with(".zip");
    let now = now_iso();
    {
        let mut stats = shared.stats.lock().unwrap();
        let s = stats.entry(project_root.to_path_buf()).or_default();
        s.files += 1; s.bytes += len; s.last_upload = Some(now.clone());
        if session { s.sessions += 1; }
    }
    {
        let mut projects = shared.projects.lock().unwrap();
        if let Some(cfg) = projects.get_mut(project_root) {
            if let Some(t) = cfg.tokens.iter_mut().find(|t| t.id == token_id) { t.uploads += 1; t.last_upload = Some(now); }
            let _ = cfg.save(project_root);
        }
    }
    if session {
        if let Some(tx) = shared.on_session.lock().unwrap().as_ref() { let _ = tx.send(project_root.to_path_buf()); }
    }
    resp(if existed { 204 } else { 201 })
}

// ── Running server ───────────────────────────────────────────────────────

pub(crate) struct Running {
    /// Dropping it ends the server.
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
    shared: Arc<Shared>,
    url: String,
    host: String,
    port: u16,
}

/// The app's receiver: at most one server, for all registered projects.
#[derive(Default)]
pub struct DropState(pub(crate) Mutex<Option<Running>>);

impl Drop for Running {
    fn drop(&mut self) {
        self.stop = None;
        // afterwards the port is free
        if let Some(t) = self.thread.take() { let _ = t.join(); }
    }
}

/// Accept connections until `stop` ends, then drop all that are open.
async fn serve(listener: tokio::net::TcpListener, shared: Arc<Shared>, mut stop: tokio::sync::oneshot::Receiver<()>) {
    let slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let open: Arc<Mutex<HashMap<IpAddr, usize>>> = Default::default();
    loop {
        let accept = async {
            let Ok(slot) = slots.clone().acquire_owned().await else { std::future::pending().await };
            (slot, listener.accept().await)
        };
        let (slot, (stream, client)) = tokio::select! {
            _ = &mut stop => return,
            (slot, c) = accept => match c {
                Ok(c) => (slot, c),
                // e.g. too many open files: it passes
                Err(_) => { tokio::time::sleep(Duration::from_millis(100)).await; continue }
            },
        };
        let Some(place) = Place::take(&open, client) else { continue };
        let shared = shared.clone();
        tokio::spawn(async move {
            let (_slot, _place) = (slot, place);
            let ip = client.ip();
            let service = hyper::service::service_fn(move |req| handle(shared.clone(), ip, req));
            let _ = hyper::server::conn::http1::Builder::new().timer(hyper_util::rt::TokioTimer::new()).header_read_timeout(HEAD_TIMEOUT)
                .keep_alive(false).serve_connection(hyper_util::rt::TokioIo::new(stream), service).await;
        });
    }
}

/// One of the connections an address may have; free again when dropped.
struct Place(Arc<Mutex<HashMap<IpAddr, usize>>>, IpAddr);
impl Place {
    fn take(open: &Arc<Mutex<HashMap<IpAddr, usize>>>, client: SocketAddr) -> Option<Self> {
        let mut o = open.lock().unwrap();
        let n = o.entry(client.ip()).or_default();
        if *n >= MAX_PER_ADDRESS { return None; }
        *n += 1;
        Some(Self(open.clone(), client.ip()))
    }
}
impl Drop for Place {
    fn drop(&mut self) {
        let mut o = self.0.lock().unwrap();
        if let Some(n) = o.get_mut(&self.1) { *n -= 1; if *n == 0 { o.remove(&self.1); } }
    }
}

/// Start the one server of the app on `host:port` for `projects` (their invites are loaded).
fn start_server(projects: &[PathBuf], host: &str, port: u16, on_session: Option<mpsc::Sender<PathBuf>>) -> Result<Running, String> {
    let listener = std::net::TcpListener::bind((host, port)).map_err(|e| {
        format!("Could not open {host}:{port}: {e}. Another program may use the port; try another one.")
    })?;
    let port = listener.local_addr().map_or(port, |a| a.port());
    let mut map = HashMap::new();
    for root in projects {
        if !root.is_dir() { continue; }   // project moved or on a disk that is not attached
        let cfg = DropConfig::load(root)?;
        std::fs::create_dir_all(uploads_root(root)).map_err(|e| e.to_string())?;
        map.insert(root.clone(), cfg);
    }
    let shared = Arc::new(Shared {
        projects: Mutex::new(map),
        token_limit: Mutex::new(RateLimiter::default()),
        auth_fail: Mutex::new(RateLimiter::default()),
        stats: Mutex::new(HashMap::new()),
        uploading: AtomicUsize::new(0),
        on_session: Mutex::new(on_session),
    });
    let (stop, stopped) = tokio::sync::oneshot::channel();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).thread_name("drop-server").enable_all().build().map_err(|e| e.to_string())?;
    let listener = { let _in = rt.enter(); tokio::net::TcpListener::from_std(listener).map_err(|e| e.to_string())? };
    let sh = shared.clone();
    // A thread of its own ends the runtime: callers may be in one themselves.
    let thread = std::thread::Builder::new().name("drop-server".into()).spawn(move || {
        rt.block_on(serve(listener, sh, stopped));
        rt.shutdown_timeout(Duration::from_secs(5));
    }).map_err(|e| e.to_string())?;
    let url_host = if host.contains(':') { format!("[{host}]") } else { host.to_string() };
    Ok(Running { url: format!("http://{url_host}:{port}/{SLUG}/"), host: host.to_string(), port, stop: Some(stop), thread: Some(thread), shared })
}

impl Running {
    /// Receive for one more project (its invites become valid now).
    fn add_project(&self, root: &Path) -> Result<(), String> {
        let mut p = self.shared.projects.lock().unwrap();
        if !p.contains_key(root) {
            let cfg = DropConfig::load(root)?;
            std::fs::create_dir_all(uploads_root(root)).map_err(|e| e.to_string())?;
            p.insert(root.to_path_buf(), cfg);
            drop(p);
            self.recover(root);
        }
        Ok(())
    }
    /// Sessions that arrived but were not imported (Lite was closed right after the upload).
    fn recover(&self, root: &Path) {
        let waiting = aw_catalog::birdnet_live::scan_source(&uploads_root(root)).is_ok_and(|s| !s.bundles.is_empty());
        if !waiting { return; }
        if let Some(tx) = self.shared.on_session.lock().unwrap().as_ref() { let _ = tx.send(root.to_path_buf()); }
    }
    fn has_project(&self, root: &Path) -> bool { self.shared.projects.lock().unwrap().contains_key(root) }
    /// Time of the newest upload or invite over all projects (for "pause after N days without uploads"); kept
    /// in the projects, so it outlives a restart.
    fn last_activity(&self) -> Option<String> {
        self.shared.projects.lock().unwrap().values().flat_map(|c| &c.tokens)
            .flat_map(|t| [Some(t.created_at.clone()), t.last_upload.clone()]).flatten().max()
    }
}

/// Join link the BirdNET Live app understands (secret in the fragment, never sent to a web host).
pub fn join_link(name: &str, url: &str, user: &str, secret: &str, audio: bool, wifi: bool) -> String {
    let enc = |s: &str| s.bytes().map(|c| match c {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (c as char).to_string(),
        b' ' => "+".into(),
        _ => format!("%{c:02X}"),
    }).collect::<String>();
    format!("{JOIN_LINK_BASE}#v=1&kind=webdav&name={}&url={}&user={}&secret={}&audio={}&wifi={}",
        enc(name), enc(url), enc(user), enc(secret), audio as u8, wifi as u8)
}

fn qr_svg(text: &str) -> Result<String, String> {
    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M).map_err(|e| e.to_string())?;
    Ok(code.render::<qrcode::render::svg::Color>().min_dimensions(240, 240).quiet_zone(true).build())
}

/// IPv4 addresses of this computer, LAN (private) ones first; loopback last (for a test on this machine).
fn local_addresses() -> Vec<String> {
    let mut v: Vec<(u8, String)> = if_addrs::get_if_addrs().unwrap_or_default().into_iter().filter_map(|i| match i.ip() {
        std::net::IpAddr::V4(ip) => Some((if ip.is_loopback() { 2 } else if ip.is_private() { 0 } else { 1 }, ip.to_string())),
        _ => None,
    }).collect();
    v.sort();
    v.dedup_by(|a, b| a.1 == b.1);
    v.into_iter().map(|(_, s)| s).collect()
}

fn project_name(project_root: &Path) -> String {
    project_root.file_name().map_or_else(|| "SignaVis project".into(), |n| n.to_string_lossy().to_string())
}

// ── Auto-import ──────────────────────────────────────────────────────────

/// Import all finished uploads of the project (sessions already in the catalog are skipped).
/// Works without a window: the catalog is opened from Rust.
pub(crate) fn import_uploads(app: &tauri::AppHandle, project_root: &Path) -> Result<aw_catalog::birdnet_live::ImportReport, String> {
    let src = uploads_root(project_root);
    let cat = app.state::<crate::catalog::CatalogState>().get(&project_root.to_string_lossy())?;
    let managed = project_root.join("BirdNET Live").join("Phone uploads");
    let mut cat = cat.lock().map_err(|e| e.to_string())?;
    aw_catalog::birdnet_live::import_source(&mut cat, &src, &managed, aw_catalog::sources::PHONES_ROOT, &aw_catalog::machine_name(),
        aw_catalog::sources::Kind::Phones)
        .map_err(|e| e.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedEvent { pub project_root: String, pub report: Option<aw_catalog::birdnet_live::ImportReport>, pub error: Option<String>,
    /// The online folder it came from; None: phones.
    pub origin: Option<String> }

fn spawn_importer(app: tauri::AppHandle, rx: mpsc::Receiver<PathBuf>, shared: std::sync::Weak<Shared>) {
    std::thread::Builder::new().name("drop-import".into()).spawn(move || {
        while let Ok(first) = rx.recv() {
            // Wait until uploads pause (a phone sends several sessions in a row); collect the projects.
            let mut roots = vec![first];
            let since = Instant::now();
            while let Ok(r) = rx.recv_timeout(IMPORT_DEBOUNCE.min(IMPORT_MAX_WAIT.saturating_sub(since.elapsed()))) { if !roots.contains(&r) { roots.push(r); } }
            for root in roots {
                let res = import_uploads(&app, &root);
                if let Some(sh) = shared.upgrade() {
                    sh.stats.lock().unwrap().entry(root.clone()).or_default().imported(&res);
                }
                let (report, error) = match res { Ok(r) => (Some(r), None), Err(e) => (None, Some(e)) };
                let ev = ImportedEvent { project_root: root.to_string_lossy().into(), report, error, origin: None };
                crate::receiver::on_imported(&app, &ev);
                let _ = app.emit("birdnet-live-received", ev);
            }
        }
    }).ok();
}

/// Start a server; the port may take a moment to be free after another one on it stopped.
fn start_server_waiting(projects: &[PathBuf], host: &str, port: u16) -> Result<(Running, mpsc::Receiver<PathBuf>), String> {
    let mut tries = 0;
    loop {
        let (tx, rx) = mpsc::channel();
        match start_server(projects, host, port, Some(tx)) {
            Ok(r) => return Ok((r, rx)),
            Err(e) if tries >= 10 => return Err(e),
            Err(_) => { tries += 1; std::thread::sleep(Duration::from_millis(100)); }
        }
    }
}

/// The server on `host:port` in place of `old`; if that cannot be, `old` goes on (or is started again).
fn replace_server(old: &mut Option<Running>, projects: &[PathBuf], host: &str, port: u16) -> Result<mpsc::Receiver<PathBuf>, (String, Option<mpsc::Receiver<PathBuf>>)> {
    // Same port on another address: the old one has to let go of it first.
    let back = match old {
        Some(r) if r.port == port => Some((r.host.clone(), r.shared.projects.lock().unwrap().keys().cloned().collect::<Vec<_>>())),
        _ => None,
    };
    if back.is_some() { *old = None; }
    match start_server_waiting(projects, host, port) {
        Ok((r, rx)) => { *old = Some(r); Ok(rx) }
        Err(e) => {
            let again = back.and_then(|(h, p)| start_server_waiting(&p, &h, port).ok());
            Err((e, again.map(|(r, rx)| { *old = Some(r); rx })))
        }
    }
}

/// Start the app's receiver for `projects` (replaces a running one).
pub(crate) fn start(app: &tauri::AppHandle, projects: &[PathBuf], host: &str, port: u16) -> Result<(), String> {
    let state = app.state::<DropState>();
    let mut run = state.0.lock().map_err(|e| e.to_string())?;
    start_in(app, &mut run, projects, host, port)
}

/// Receive for `root` on `host:port`: join the receiver there, or start it for all `projects`. Returns where it
/// listens. In one go under the lock: the watchdog may stop a quiet receiver at any time.
fn join_or_start(app: &tauri::AppHandle, root: &Path, projects: &[PathBuf], host: &str, port: u16) -> Result<(String, u16), String> {
    let state = app.state::<DropState>();
    let mut run = state.0.lock().map_err(|e| e.to_string())?;
    match run.as_ref().filter(|r| r.host == host && r.port == port) {
        Some(r) => r.add_project(root)?,
        None => start_in(app, &mut run, projects, host, port)?,
    }
    run.as_ref().map(|r| (r.host.clone(), r.port)).ok_or_else(|| "the receiver did not start".into())
}

fn start_in(app: &tauri::AppHandle, run: &mut Option<Running>, projects: &[PathBuf], host: &str, port: u16) -> Result<(), String> {
    let (rx, res) = match replace_server(run, projects, host, port) {
        Ok(rx) => (Some(rx), Ok(())),
        Err((e, rx)) => (rx, Err(e)),
    };
    if let (Some(rx), Some(r)) = (rx, run.as_ref()) {
        spawn_importer(app.clone(), rx, Arc::downgrade(&r.shared));
        for p in r.shared.projects.lock().unwrap().keys().cloned().collect::<Vec<_>>() { r.recover(&p); }
    }
    res
}

/// Newest upload or invite of the running receiver (outer None: not running).
pub(crate) fn last_activity(app: &tauri::AppHandle) -> Option<Option<String>> {
    app.state::<DropState>().0.lock().ok()?.as_ref().map(Running::last_activity)
}

/// Stop if nothing is being uploaded and nothing arrived since `seen`; true = stopped.
pub(crate) fn stop_if_quiet(app: &tauri::AppHandle, seen: &Option<String>) -> bool {
    let state = app.state::<DropState>();
    let Ok(mut run) = state.0.lock() else { return false };
    let idle = run.as_ref().is_some_and(|r| r.shared.uploading.load(Ordering::SeqCst) == 0 && r.last_activity() == *seen);
    if idle { *run = None; }
    idle
}

pub(crate) fn stop(app: &tauri::AppHandle) {
    if let Ok(mut s) = app.state::<DropState>().0.lock() { *s = None; }
}

/// Address, port and number of projects of the running receiver.
pub(crate) fn running_info(app: &tauri::AppHandle) -> Option<(String, u16, usize)> {
    let s = app.state::<DropState>();
    let r = s.0.lock().ok()?;
    r.as_ref().map(|r| (r.host.clone(), r.port, r.shared.projects.lock().unwrap().len()))
}

// ── Commands ─────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteInfo { id: String, label: String, created_at: String, revoked: bool, uploads: u64, last_upload: Option<String> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropStatus {
    /// The receiver runs and takes uploads for this project.
    running: bool,
    /// Kept for older pages; the receiver serves all projects at once, so never "another project".
    running_project: Option<String>,
    url: Option<String>,
    host: Option<String>,
    port: u16,
    addresses: Vec<String>,
    invites: Vec<InviteInfo>,
    stats: Stats,
    uploads_dir: String,
    /// Projects the receiver serves (this one included).
    projects: usize,
    settings: crate::receiver::ReceiverSettings,
}

fn status(app: &tauri::AppHandle, project_root: &Path) -> Result<DropStatus, String> {
    let state = app.state::<DropState>();
    let run = state.0.lock().map_err(|e| e.to_string())?;
    let mine = run.as_ref().filter(|r| r.has_project(project_root));
    let cfg = match mine { Some(r) => r.shared.projects.lock().unwrap().get(project_root).cloned().unwrap(), None => DropConfig::load(project_root)? };
    let settings = crate::receiver::load(app);
    Ok(DropStatus {
        running: mine.is_some(),
        running_project: None,
        url: mine.map(|r| r.url.clone()),
        host: run.as_ref().map(|r| r.host.clone()).or(settings.host.clone()).or(cfg.host.clone()),
        port: run.as_ref().map_or(settings.port, |r| r.port),
        addresses: local_addresses(),
        invites: cfg.tokens.iter().map(|t| InviteInfo {
            id: t.id.clone(), label: t.label.clone(), created_at: t.created_at.clone(), revoked: t.revoked,
            uploads: t.uploads, last_upload: t.last_upload.clone(),
        }).collect(),
        stats: mine.and_then(|r| r.shared.stats.lock().unwrap().get(project_root).cloned()).unwrap_or_default(),
        uploads_dir: uploads_root(project_root).to_string_lossy().into_owned(),
        projects: run.as_ref().map_or(0, |r| r.shared.projects.lock().unwrap().len()),
        settings,
    })
}

#[tauri::command]
pub fn drop_server_status(app: tauri::AppHandle, project_root: String) -> Result<DropStatus, String> {
    status(&app, Path::new(&project_root))
}

/// Receive for this project. The receiver serves all projects that were started once; starting it
/// here adds the project (and starts the receiver, or moves it to a new address/port).
#[tauri::command]
pub fn drop_server_start(app: tauri::AppHandle, project_root: String, host: String, port: u16) -> Result<DropStatus, String> {
    let root = PathBuf::from(&project_root);
    if !root.is_dir() { return Err(format!("not a folder: {project_root}")); }
    let _ = host.parse::<std::net::IpAddr>().map_err(|_| format!("not an address: {host}"))?;
    let mut s = crate::receiver::load(&app);
    if !s.projects.iter().any(|p| Path::new(p) == root) { s.projects.push(project_root.clone()); }
    let projects: Vec<PathBuf> = s.projects.iter().map(PathBuf::from).collect();
    let (h, p) = join_or_start(&app, &root, &projects, &host, port)?;
    s.enabled = true;
    s.quiet = Default::default();
    s.host = Some(h);
    s.port = p;
    crate::receiver::save(&app, &s)?;
    crate::receiver::refresh_tray(&app);
    status(&app, &root)
}

/// Stop receiving (for all projects). Phones keep their sessions and send them later.
#[tauri::command]
pub fn drop_server_stop(app: tauri::AppHandle, project_root: String) -> Result<DropStatus, String> {
    stop(&app);
    let mut s = crate::receiver::load(&app);
    s.enabled = false;
    crate::receiver::save(&app, &s)?;
    crate::receiver::refresh_tray(&app);
    status(&app, Path::new(&project_root))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewInvite { id: String, label: String, link: String, qr_svg: String }

/// New contributor token. The secret is only in the returned link: shown once, never stored.
#[tauri::command]
pub fn drop_server_invite(
    app: tauri::AppHandle, project_root: String, label: String, audio: bool, wifi: bool,
) -> Result<NewInvite, String> {
    let root = PathBuf::from(&project_root);
    let state = app.state::<DropState>();
    let run = state.0.lock().map_err(|e| e.to_string())?;
    let r = run.as_ref().filter(|r| r.has_project(&root)).ok_or("Start receiving first: the link needs the address.")?;
    let secret = new_secret()?;
    let label = label.trim().to_string();
    let mut projects = r.shared.projects.lock().unwrap();
    // The id names the project on upload: unique over all projects of the receiver.
    let id = loop {
        let id = format!("t{}", random_hex(4)?);
        if !projects.values().any(|c| c.tokens.iter().any(|t| t.id == id)) { break id; }
    };
    let cfg = projects.get_mut(&root).unwrap();
    let hash = hash_secret(&cfg.salt, &secret);
    let name = if label.is_empty() { project_name(&root) } else { format!("{} – {label}", project_name(&root)) };
    let link = join_link(&name, &r.url, &id, &secret, audio, wifi);
    // Saved only once there is a code to show (a very long label does not fit in one).
    let qr_svg = qr_svg(&link)?;
    cfg.tokens.push(Token { id: id.clone(), label: label.clone(), hash, created_at: now_iso(),
        revoked: false, uploads: 0, last_upload: None });
    cfg.save(&root)?;
    Ok(NewInvite { qr_svg, id, label, link })
}

#[tauri::command]
pub fn drop_server_revoke(app: tauri::AppHandle, project_root: String, id: String) -> Result<DropStatus, String> {
    let root = PathBuf::from(&project_root);
    {
        let state = app.state::<DropState>();
        let run = state.0.lock().map_err(|e| e.to_string())?;
        let edit = |cfg: &mut DropConfig| { for t in cfg.tokens.iter_mut().filter(|t| t.id == id) { t.revoked = true; } };
        let mut done = false;
        if let Some(r) = run.as_ref() {
            if let Some(c) = r.shared.projects.lock().unwrap().get_mut(&root) { edit(c); c.save(&root)?; done = true; }
        }
        if !done { let mut c = DropConfig::load(&root)?; edit(&mut c); c.save(&root)?; }
    }
    status(&app, &root)
}

/// Import what has arrived so far (also when the server is off).
#[tauri::command]
pub async fn drop_server_import(app: tauri::AppHandle, project_root: String) -> Result<aw_catalog::birdnet_live::ImportReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&project_root);
        if !uploads_root(&root).is_dir() { return Ok(Default::default()); }
        import_uploads(&app, &root)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_project(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("svdrop-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn add_token(root: &Path, id: &str, secret: &str) {
        let mut c = DropConfig::load(root).unwrap();
        c.tokens.push(Token { id: id.into(), label: "Team A".into(), hash: hash_secret(&c.salt, secret), created_at: now_iso(),
            revoked: false, uploads: 0, last_upload: None });
        c.save(root).unwrap();
    }

    #[test]
    fn segments_and_routes() {
        assert!(segment_ok(".birdnet-live"));
        assert!(segment_ok("BirdNET_Live_2026-05-01_07-00-00_#4_Morning walk (2).zip"));
        assert!(!segment_ok(".."));
        assert!(!segment_ok("a/b"));
        assert!(!segment_ok("a\\b"));
        assert!(!segment_ok("-x"));
        assert_eq!(route("/birdnet-live/abcd1234/x%20y.zip"), Some((vec!["abcd1234".into(), "x y.zip".into()], false)));
        assert_eq!(route("/birdnet-live/"), Some((vec![], true)));
        assert_eq!(route("/other/x"), None);
    }

    #[test]
    fn join_link_carries_the_secret_in_the_fragment() {
        let l = join_link("Spring survey – Team A", "http://192.168.1.5:8787/birdnet-live/", "t1a2b3c4d", "s3-_x", true, false);
        assert!(l.starts_with("https://birdnet-team.github.io/birdnet-live-app/join#v=1&kind=webdav&name=Spring+survey+%E2%80%93+Team+A"));
        assert!(l.contains("&url=http%3A%2F%2F192.168.1.5%3A8787%2Fbirdnet-live%2F&user=t1a2b3c4d&secret=s3-_x&audio=1&wifi=0"));
        assert!(qr_svg(&l).unwrap().starts_with("<?xml"));
    }

    #[test]
    fn secrets_and_base64() {
        let s = new_secret().unwrap();
        assert_eq!(s.len(), 32);
        assert!(s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
        assert_eq!(base64_lite::decode("dDE6c2VjcmV0").unwrap(), b"t1:secret");
        assert_eq!(base64_lite::decode("YQ==").unwrap(), b"a");
        assert!(ct_eq(b"abc", b"abc") && !ct_eq(b"abc", b"abd") && !ct_eq(b"ab", b"abc"));
        assert_eq!(chrono_like_now().len(), 20);
    }

    /// The upload sequence of the app (and upstream conformance.py) against the real server.
    #[test]
    fn serves_the_write_only_subset() {
        let root = tmp_project("serve");
        add_token(&root, "t1", "secret");
        let (tx, rx) = mpsc::channel();
        let r = start_server(&[root.clone()], "127.0.0.1", 0, Some(tx)).unwrap();
        let base = r.url.clone();
        let c = reqwest::Client::new();
        let m = |s: &str| reqwest::Method::from_bytes(s.as_bytes()).unwrap();
        let st = |rb: reqwest::RequestBuilder| tauri::async_runtime::block_on(async { rb.send().await.unwrap().status().as_u16() });
        let auth = |rb: reqwest::RequestBuilder| rb.basic_auth("t1", Some("secret"));

        assert_eq!(st(c.request(m("OPTIONS"), &base)), 401);
        assert_eq!(st(c.request(m("OPTIONS"), &base).basic_auth("t1", Some("nope"))), 401);
        assert_eq!(st(auth(c.request(m("OPTIONS"), &base))), 200);
        assert_eq!(st(auth(c.request(m("MKCOL"), format!("{base}.birdnet-live/")))), 201);
        assert_eq!(st(auth(c.request(m("MKCOL"), format!("{base}.birdnet-live/")))), 405);
        assert_eq!(st(auth(c.request(m("MKCOL"), format!("{base}a/b/")))), 409);
        assert_eq!(st(auth(c.request(m("PROPFIND"), &base).header("Depth", "1"))), 403);
        assert_eq!(st(auth(c.request(m("GET"), &base))), 403);
        let reg = format!("{base}.birdnet-live/abcd1234.json");
        assert_eq!(st(auth(c.put(&reg).body("{\"deviceCode\":\"abcd1234\"}"))), 201);
        assert_eq!(st(auth(c.put(&reg).body("{\"deviceCode\":\"abcd1234\"}"))), 204);
        assert_eq!(st(auth(c.head(&reg))), 200);
        assert_eq!(st(auth(c.head(format!("{base}nothing.json")))), 404);
        assert_eq!(st(auth(c.delete(&reg))), 403);
        assert_eq!(st(auth(c.request(m("MOVE"), &reg))), 403);
        assert_eq!(st(auth(c.put(format!("{base}..%2Fescape.zip")).body("x"))), 403);
        assert!(rx.try_recv().is_err(), "a registration is not a session");
        assert_eq!(st(auth(c.request(m("MKCOL"), format!("{base}abcd1234/")))), 201);
        assert_eq!(st(auth(c.put(format!("{base}abcd1234/BirdNET_Live_x.zip")).body(vec![7u8; 100_000]))), 201);
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).ok().as_deref(), Some(root.as_path()), "a session upload triggers the import of its project");

        let stored = root.join(UPLOADS_DIR).join("t1/abcd1234/BirdNET_Live_x.zip");
        assert_eq!(std::fs::metadata(&stored).unwrap().len(), 100_000);
        assert!(root.join(UPLOADS_DIR).join("t1/.birdnet-live/abcd1234.json").is_file());
        assert!(!root.join("escape.zip").exists() && !root.join(UPLOADS_DIR).join("escape.zip").exists());
        let cfg = DropConfig::load(&root).unwrap();
        assert_eq!(cfg.tokens[0].uploads, 3);
        assert!(!std::fs::read_to_string(root.join(CONFIG_FILE)).unwrap().contains("secret\""), "only hashes stored");

        // Revoked tokens are refused at once.
        { let mut p = r.shared.projects.lock().unwrap(); p.get_mut(&root).unwrap().tokens[0].revoked = true; }
        assert_eq!(st(auth(c.request(m("OPTIONS"), &base))), 401);
        drop(r);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// One receiver, two projects: the invite decides where an upload goes.
    #[test]
    fn routes_uploads_by_invite() {
        let (a, b) = (tmp_project("route-a"), tmp_project("route-b"));
        add_token(&a, "ta", "sa");
        add_token(&b, "tb", "sb");
        let (tx, rx) = mpsc::channel();
        let r = start_server(&[a.clone()], "127.0.0.1", 0, Some(tx)).unwrap();
        let put = |user: &str, pw: &str, name: &str| tauri::async_runtime::block_on(async {
            reqwest::Client::new().put(format!("{}{name}", r.url)).basic_auth(user, Some(pw)).body(vec![1u8; 10])
                .send().await.unwrap().status().as_u16()
        });
        assert_eq!(put("tb", "sb", "x.zip"), 401, "project b is not served yet");
        r.add_project(&b).unwrap();
        assert_eq!(put("tb", "sb", "x.zip"), 201);
        assert_eq!(put("ta", "sa", "y.zip"), 201);
        assert_eq!(put("ta", "sb", "z.zip"), 401, "secret of another project's invite");
        assert!(b.join(UPLOADS_DIR).join("tb/x.zip").is_file() && a.join(UPLOADS_DIR).join("ta/y.zip").is_file());
        assert!(!a.join(UPLOADS_DIR).join("tb").exists());
        let got: Vec<PathBuf> = (0..2).map(|_| rx.recv_timeout(Duration::from_secs(2)).unwrap()).collect();
        assert_eq!(got, vec![b.clone(), a.clone()]);
        assert_eq!(r.last_activity(), DropConfig::load(&a).unwrap().tokens[0].last_upload, "the newest upload counts");
        assert!(r.last_activity() > Some("2026".into()));
        drop(r);
        std::fs::remove_dir_all(&a).unwrap();
        std::fs::remove_dir_all(&b).unwrap();
    }

    #[test]
    fn a_failed_move_keeps_the_receiver() {
        let root = tmp_project("move");
        add_token(&root, "t1", "s");
        let busy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut run = None;
        replace_server(&mut run, &[root.clone()], "127.0.0.1", 0).unwrap();
        let port = run.as_ref().unwrap().port;
        assert!(replace_server(&mut run, &[root.clone()], "127.0.0.1", busy.local_addr().unwrap().port()).is_err());
        let up = |p: u16| tauri::async_runtime::block_on(async { reqwest::Client::new()
            .head(format!("http://127.0.0.1:{p}/{SLUG}/")).basic_auth("t1", Some("s")).send().await.map(|r| r.status().as_u16()) });
        assert!(up(port).is_ok(), "still there");
        // no address of this computer (TEST-NET), same port: the old one had to stop and is started again
        assert!(replace_server(&mut run, &[root.clone()], "192.0.2.1", port).is_err_and(|(_, rx)| rx.is_some()));
        assert!(up(port).is_ok(), "back again");
        // stop and start on the same port at once
        run = None;
        replace_server(&mut run, &[root.clone()], "127.0.0.1", port).unwrap();
        assert!(up(port).is_ok());
        drop(run);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn limits_and_counters_are_per_project() {
        let (a, b) = (tmp_project("lim-a"), tmp_project("lim-b"));
        for (p, t) in [(&a, "ta"), (&b, "tb")] { add_token(p, t, "s"); }
        let mut c = DropConfig::load(&a).unwrap(); c.rate_per_minute = 2; c.save(&a).unwrap();
        let (tx, rx) = mpsc::channel();
        let r = start_server(&[a.clone(), b.clone()], "127.0.0.1", 0, Some(tx)).unwrap();
        let put = |u: &str| tauri::async_runtime::block_on(async { reqwest::Client::new().put(format!("{}BirdNET_Live_x.zip", r.url))
            .basic_auth(u, Some("s")).body(vec![1u8; 10]).send().await.unwrap().status().as_u16() });
        assert_eq!([put("ta"), put("ta"), put("ta")], [201, 204, 429]);
        assert_eq!([put("tb"), put("tb"), put("tb")], [201, 204, 204]);
        let st = r.shared.stats.lock().unwrap().clone();
        assert_eq!((st[&a].files, st[&b].files), (2, 3));
        while rx.try_recv().is_ok() {}
        r.recover(&a);   // as at the next start: what arrived is imported
        assert_eq!(rx.try_recv().ok(), Some(a.clone()));
        drop(r);
        for p in [&a, &b] { std::fs::remove_dir_all(p).unwrap(); }
    }

    #[test]
    fn size_limit() {
        let root = tmp_project("size");
        add_token(&root, "t1", "s");
        let mut c = DropConfig::load(&root).unwrap(); c.max_file_mb = 1; c.save(&root).unwrap();
        let r = start_server(&[root.clone()], "127.0.0.1", 0, None).unwrap();
        let code = tauri::async_runtime::block_on(async {
            reqwest::Client::new().put(format!("{}big.zip", r.url)).basic_auth("t1", Some("s"))
                .body(vec![0u8; 2 * 1024 * 1024]).send().await.expect("an answer, not a broken connection").status().as_u16()
        });
        assert_eq!(code, 413);
        assert!(!root.join(UPLOADS_DIR).join("t1/big.zip").exists());
        drop(r);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_registration_is_small() {
        let root = tmp_project("reg");
        add_token(&root, "t1", "s");
        let r = start_server(&[root.clone()], "127.0.0.1", 0, None).unwrap();
        let send = |method: &str, name: &str, len: usize| tauri::async_runtime::block_on(async {
            reqwest::Client::new().request(reqwest::Method::from_bytes(method.as_bytes()).unwrap(), format!("{}{name}", r.url)).basic_auth("t1", Some("s"))
                .body(vec![b' '; len]).send().await.unwrap().status().as_u16()
        });
        let max = aw_catalog::birdnet_live::MAX_REGISTRATION as usize;
        assert_eq!(send("MKCOL", ".birdnet-live/", 0), 201);
        assert_eq!(send("PUT", ".birdnet-live/abcd1234.json", max + 1), 413);
        assert_eq!(send("PUT", ".birdnet-live__abcd1234.json", max + 1), 413);
        assert_eq!(send("PUT", ".birdnet-live/abcd1234.json", max), 201);
        assert_eq!(send("PUT", "BirdNET_Live_x.zip", max + 1), 201, "sessions are larger");
        drop(r);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn sessions_that_failed_are_shown() {
        let report = |sessions, failed: &[&str]| Ok(aw_catalog::birdnet_live::ImportReport { sessions,
            failed: failed.iter().map(|f| (f.to_string(), "invalid Zip archive".to_string())).collect(), ..Default::default() });
        let mut s = Stats::default();
        s.imported(&report(2, &[]));
        assert_eq!(s.last_error, None);
        s.imported(&report(1, &["a.zip"]));
        assert!(s.last_import.as_ref().unwrap().starts_with("1 at "));
        assert_eq!(s.last_error.as_deref(), Some("1 file could not be imported: a.zip: invalid Zip archive"));
        s.imported(&Err("disk full".into()));
        assert_eq!(s.last_error.as_deref(), Some("disk full"));
    }

    /// What anyone in the network can send without an invite.
    #[test]
    fn strangers_cannot_stop_the_receiver() {
        use std::io::{Read, Write};
        let root = tmp_project("strangers");
        add_token(&root, "t1", "s");
        let r = start_server(&[root.clone()], "127.0.0.1", 0, None).unwrap();
        let connect = |length: &str| {
            let mut c = std::net::TcpStream::connect(("127.0.0.1", r.port)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            // one too many is closed at once
            let _ = write!(c, "PUT /birdnet-live/x.zip HTTP/1.1\r\nHost: x\r\nContent-Length: {length}\r\n\r\n");
            c
        };
        // a length no memory has room for
        let mut c = connect("900000000000000");
        c.write_all(&[0; 100]).unwrap();
        c.shutdown(std::net::Shutdown::Write).unwrap();
        let _ = c.read(&mut [0; 12]);
        drop(c);
        // many that announce a body and never send it
        let mut held: Vec<_> = (0..200).map(|_| connect("5000000")).collect();
        let put = |from: [u8; 4]| tauri::async_runtime::block_on(async { reqwest::Client::builder().local_address(IpAddr::from(from)).build().unwrap()
            .put(format!("{}BirdNET_Live_x.zip", r.url)).timeout(Duration::from_secs(5)).basic_auth("t1", Some("s")).body(vec![1u8; 10])
            .send().await.map(|x| x.status().as_u16()).ok() });
        assert_eq!(held.last_mut().unwrap().read(&mut [0; 12]).unwrap_or(0), 0, "one address has only so many connections");
        #[cfg(target_os = "linux")]   // elsewhere 127.0.0.2 is not ours
        assert_eq!(put([127, 0, 0, 2]), Some(201), "a phone still gets through");
        drop(held);
        let free = (0..50).find_map(|_| { std::thread::sleep(Duration::from_millis(100)); put([127, 0, 0, 1]) });
        assert!(free.is_some(), "and when they are gone, from there as well");
        drop(r);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stopping_in_the_middle_of_an_upload_leaves_nothing_behind() {
        use std::io::Write;
        let root = tmp_project("stop");
        add_token(&root, "t1", "s");
        let r = start_server(&[root.clone()], "127.0.0.1", 0, None).unwrap();
        let mut c = std::net::TcpStream::connect(("127.0.0.1", r.port)).unwrap();
        write!(c, "PUT /birdnet-live/x.zip HTTP/1.1\r\nHost: x\r\nAuthorization: Basic dDE6cw==\r\nContent-Length: 1000000\r\n\r\n").unwrap();
        c.write_all(&[7; 500_000]).unwrap();
        let dir = root.join(UPLOADS_DIR).join("t1");
        let files = || std::fs::read_dir(&dir).map_or(0, |d| d.count());
        for _ in 0..50 { if files() == 1 { break; } std::thread::sleep(Duration::from_millis(50)); }
        assert_eq!((files(), r.shared.uploading.load(Ordering::SeqCst)), (1, 1));
        let (port, shared, t) = (r.port, r.shared.clone(), Instant::now());
        drop(r);
        assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
        assert_eq!((files(), shared.uploading.load(Ordering::SeqCst)), (0, 0));
        drop(start_server(&[root.clone()], "127.0.0.1", port, None).expect("the port is free"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Keeps a server up for upstream conformance.py: DROP_TEST_SECONDS=60 cargo test --lib drop_server_hold -- --ignored --nocapture
    #[test]
    #[ignore]
    fn drop_server_hold() {
        let root = tmp_project("hold");
        add_token(&root, "t1", "secret");
        let r = start_server(&[root.clone()], "127.0.0.1", 8799, None).unwrap();
        println!("URL {} user t1 secret secret root {}", r.url, root.display());
        std::thread::sleep(Duration::from_secs(std::env::var("DROP_TEST_SECONDS").ok().and_then(|s| s.parse().ok()).unwrap_or(60)));
        drop(r);
    }

    /// Writes a QR code of a long join link to /tmp/svdrop-qr.svg (decode it with zbarimg).
    #[test]
    #[ignore]
    fn drop_qr_file() {
        let l = join_link("Spring survey – Team A", "http://192.168.178.20:8787/birdnet-live/", "t1a2b3c4d", &new_secret().unwrap(), true, true);
        std::fs::write("/tmp/svdrop-qr.svg", qr_svg(&l).unwrap()).unwrap();
        std::fs::write("/tmp/svdrop-qr.txt", l).unwrap();
    }
}
