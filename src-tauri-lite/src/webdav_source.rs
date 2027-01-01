// ═══════════════════════════════════════════════════════════════════════
// webdav_source.rs — read a BirdNET Live upload folder over WebDAV
//
// The phones upload write-only (File Drop); the project lead reads the same
// folder with their own read access (Nextcloud app password, or a public
// share link with read rights). Sync = PROPFIND listing (Depth 1, walked
// down to the device folders) → GET of new/changed files into a mirror
// <project>/.signavis/webdav/<name>/ → the folder importer
// (aw_catalog::birdnet_live) runs on the mirror. The mirror keeps the
// remote layout, so incremental re-scans and File Drop copies work as for a
// local folder. Passwords live in the OS keychain, never in the project.
// ═══════════════════════════════════════════════════════════════════════

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

const KEYRING_SERVICE: &str = "SignaVis Lite WebDAV";
pub const MIRROR_DIR: &str = ".signavis/webdav";
const MANIFEST: &str = ".sync.json";
/// Device folders sit one level below the root; registrations one level in `.birdnet-live`.
const MAX_DEPTH: usize = 2;

#[derive(Debug, Clone, PartialEq)]
pub struct DavEntry {
    /// Path relative to the source root, '/'-separated, decoded ("abcd1234/x.zip").
    pub rel: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub etag: Option<String>,
    pub modified: Option<String>,
}

/// What the user typed, turned into a WebDAV collection URL (+ user if the link implies one).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSource {
    pub url: String,
    pub user: Option<String>,
    /// Short name for the mirror/import folder.
    pub name: String,
    pub kind: &'static str,
    /// Nextcloud 28+ share endpoint (`public.php/dav/files/<token>/`), tried when `url` refuses.
    #[serde(skip)]
    pub fallback_url: Option<String>,
}

pub fn resolve_source(input: &str) -> Result<ResolvedSource, String> {
    let input = input.trim();
    if input.contains("/join#") || input.starts_with("birdnetlive://") {
        return Err("This is a BirdNET Live invite link for phones: it can only upload, not read. \
                    Use your own access to the folder (Nextcloud: WebDAV address + app password, \
                    or a share link with read rights).".into());
    }
    let (scheme, rest) = input.split_once("://").ok_or("Enter an http(s) address")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" { return Err("Enter an http(s) address".into()); }
    let rest = rest.split(['#', '?']).next().unwrap_or("");
    let (host, path) = rest.split_once('/').map_or((rest, ""), |(h, p)| (h, p));
    if host.is_empty() { return Err("The address has no host".into()); }
    // The address is stored with the project and shown; a password in it would be too.
    if host.contains('@') {
        return Err("The address must not contain a user name or password: enter them in the fields below it".into());
    }
    if let Err(e) = reqwest::Url::parse(&format!("{scheme}://{host}/")) { return Err(format!("Not a valid address: {e}")); }
    if scheme == "http" && !is_lan_host(host) {
        return Err("Plain http is only allowed for hosts in the local network; use https".into());
    }
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    // Nextcloud/ownCloud public share: …/s/<token> (also /index.php/s/<token>).
    // Below a DAV endpoint, `s` is a folder of that name.
    let dav = |s: &str| matches!(s, "remote.php" | "public.php" | "dav" | "webdav");
    if let Some(i) = segs.iter().position(|s| *s == "s").filter(|&i| !segs[..i].iter().any(|s| dav(s))) {
        if let Some(token) = segs.get(i + 1) {
            let prefix = segs[..i].iter().filter(|s| **s != "index.php").map(|s| format!("/{s}")).collect::<String>();
            return Ok(ResolvedSource {
                url: format!("{scheme}://{host}{prefix}/public.php/webdav/"),
                user: Some((*token).to_string()),
                name: format!("{} share", host_name(host)),
                kind: "share",
                fallback_url: Some(format!("{scheme}://{host}{prefix}/public.php/dav/files/{token}/")),
            });
        }
    }
    let mut url = format!("{scheme}://{host}/{}", segs.join("/"));
    if !url.ends_with('/') { url.push('/'); }
    let name = segs.last().and_then(|s| percent_decode(s)).unwrap_or_else(|| host_name(host));
    Ok(ResolvedSource { url, user: None, name, kind: "webdav", fallback_url: None })
}

fn host_name(host: &str) -> String { host.split(':').next().unwrap_or(host).to_string() }

/// Same rule as the BirdNET Live app: private IPv4, link-local, localhost, .local/.lan.
pub(crate) fn is_lan_host(host: &str) -> bool {
    let h = host_name(host).to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".local") || h.ends_with(".lan") { return true; }
    match h.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local(),
        Err(_) => false,
    }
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

fn percent_encode_segment(s: &str) -> String {
    s.bytes().map(|c| match c {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (c as char).to_string(),
        _ => format!("%{c:02X}"),
    }).collect()
}

/// Path part of a URL (or an href that is already a path).
fn url_path(u: &str) -> &str {
    match u.split_once("://") {
        Some((_, rest)) => rest.find('/').map_or("/", |i| &rest[i..]),
        None => u,
    }
}

/// Entries of a PROPFIND multistatus, relative to `root_url` (the collection itself is left out).
pub fn parse_multistatus(xml: &str, root_url: &str) -> Result<Vec<DavEntry>, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("bad WebDAV answer: {e}"))?;
    let root_path = percent_decode(url_path(root_url)).ok_or("bad url")?;
    let root_path = root_path.trim_end_matches('/');
    let mut out = Vec::new();
    for resp in doc.descendants().filter(|n| n.has_tag_name(("DAV:", "response"))) {
        let child = |name: &str| resp.descendants().find(|n| n.has_tag_name(("DAV:", name)));
        let Some(href) = child("href").and_then(|n| n.text()) else { continue };
        // A propstat with a non-200 status carries no usable values.
        let ok_props = resp.children().filter(|n| n.has_tag_name(("DAV:", "propstat"))).find(|ps| {
            ps.descendants().find(|n| n.has_tag_name(("DAV:", "status"))).and_then(|n| n.text()).is_none_or(|s| s.contains(" 200"))
        });
        let Some(path) = percent_decode(url_path(href.trim())) else { continue };
        let path = path.trim_end_matches('/');
        let Some(rel) = path.strip_prefix(root_path) else { continue };
        let rel = rel.trim_start_matches('/');
        if rel.is_empty() { continue; }
        let prop = |name: &str| ok_props.and_then(|ps| ps.descendants().find(|n| n.has_tag_name(("DAV:", name))));
        let is_dir = prop("resourcetype").is_some_and(|rt| rt.children().any(|c| c.has_tag_name(("DAV:", "collection"))))
            || href.trim().ends_with('/');
        out.push(DavEntry {
            rel: rel.to_string(),
            is_dir,
            size: prop("getcontentlength").and_then(|n| n.text()).and_then(|t| t.trim().parse().ok()),
            etag: prop("getetag").and_then(|n| n.text()).map(|t| t.trim().trim_matches('"').to_string()),
            modified: prop("getlastmodified").and_then(|n| n.text()).map(|t| t.trim().to_string()),
        });
    }
    Ok(out)
}

/// A session as the importer sees it.
fn is_session(rel: &str) -> bool { aw_catalog::birdnet_live::classify_zip(rel).is_some() }

/// Files of a BirdNET Live folder worth mirroring: session ZIPs and device registrations.
fn wanted(rel: &str) -> bool {
    is_session(rel) || is_registration(rel)
}

fn is_registration(rel: &str) -> bool { aw_catalog::birdnet_live::registration_code(rel).is_some() }

/// Most bytes of a file worth fetching: the importer reads no larger registration.
fn max_bytes(rel: &str) -> u64 { if is_registration(rel) { aw_catalog::birdnet_live::MAX_REGISTRATION } else { u64::MAX } }

/// Only descend into the registration folder and device folders.
fn descend(rel: &str, depth: usize) -> bool {
    depth < MAX_DEPTH && !rel.contains('/')
}

/// Relative path → local path inside `dir`, refusing anything that could leave it.
fn safe_join(dir: &Path, rel: &str) -> Option<PathBuf> {
    let p = Path::new(rel);
    if rel.contains('\\') || !p.components().all(|c| matches!(c, Component::Normal(_))) { return None; }
    Some(dir.join(p))
}

/// No existing part of `base`/… down to `path` below `root` is a link (it could lead out of the mirror).
fn no_links(root: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else { return false };
    let mut p = root.to_path_buf();
    rel.components().all(|c| {
        p.push(c);
        std::fs::symlink_metadata(&p).map_or(true, |m| !m.file_type().is_symlink())
    })
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
struct ManifestEntry { size: Option<u64>, etag: Option<String>, modified: Option<String> }

fn changed(e: &DavEntry, known: Option<&ManifestEntry>, local: &Path) -> bool {
    let Some(k) = known else { return true };
    if !local.is_file() { return true; }
    if e.etag.is_some() && k.etag.is_some() { return e.etag != k.etag; }
    // The length alone proves nothing.
    if e.modified.is_none() || k.modified.is_none() { return true; }
    e.size != k.size || e.modified != k.modified
}

// ── HTTP ─────────────────────────────────────────────────────────────────

pub struct Remote {
    client: reqwest::Client, url: String, user: Option<String>, password: Option<String>,
    /// Second endpoint for the same folder (Nextcloud 28+ shares); used from then on if it answers.
    fallback: Option<String>,
}

impl Remote {
    pub fn new(url: String, user: Option<String>, password: Option<String>) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .user_agent(concat!("SignaVis-Lite/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(std::time::Duration::from_secs(15))
            // A server that stops answering; a slow download may go on as long as data comes.
            .read_timeout(std::time::Duration::from_secs(60))
            .build().map_err(|e| e.to_string())?;
        Ok(Self { client, url, user, password, fallback: None })
    }

    pub fn with_fallback(mut self, url: Option<String>) -> Self { self.fallback = url; self }

    fn req(&self, method: reqwest::Method, url: &str) -> reqwest::RequestBuilder {
        let r = self.client.request(method, url);
        match &self.user { Some(u) => r.basic_auth(u, self.password.as_deref()), None => r }
    }

    fn url_of(&self, rel: &str) -> String {
        format!("{}{}", self.url, rel.split('/').map(percent_encode_segment).collect::<Vec<_>>().join("/"))
    }

    async fn propfind(&self, rel: &str) -> Result<Vec<DavEntry>, String> {
        let mut url = self.url_of(rel);
        if !url.ends_with('/') { url.push('/'); }
        let body = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/></d:prop></d:propfind>"#;
        let res = self.req(reqwest::Method::from_bytes(b"PROPFIND").unwrap(), &url)
            .timeout(std::time::Duration::from_secs(180)).header("Depth", "1").header("Content-Type", "application/xml; charset=utf-8")
            .body(body).send().await.map_err(|e| format!("{url}: {e}"))?;
        let status = res.status();
        if status.as_u16() != 207 {
            return Err(match status.as_u16() {
                401 => "The server refused the login (401): check user name and password".into(),
                403 => "The folder cannot be listed (403). File Drop / upload-only access cannot read; \
                        use your own account or a share with read rights.".into(),
                404 => "Folder not found (404): check the address".into(),
                405 => "This address does not speak WebDAV (405)".into(),
                s => format!("Listing failed: HTTP {s}"),
            });
        }
        let xml = res.text().await.map_err(|e| e.to_string())?;
        parse_multistatus(&xml, &url).map(|v| v.into_iter()
            .map(|mut e| { if !rel.is_empty() { e.rel = format!("{rel}/{}", e.rel); } e })
            .collect())
    }

    /// The wanted files of the folder (registrations + device folders walked).
    pub async fn list(&mut self) -> Result<Vec<DavEntry>, String> {
        // Old share endpoint refused (newer Nextcloud): the token is in the path, no user; a share
        // password goes with the user name "anonymous".
        let mut root = self.propfind("").await;
        if let Err(e) = &root {
            let e = e.clone();
            let Some(alt) = self.fallback.take() else { return Err(e) };
            let old = (std::mem::replace(&mut self.url, alt), self.user.clone());
            if self.password.is_some() { self.user = Some("anonymous".into()); } else { self.user = None; }
            root = self.propfind("").await;
            if root.is_err() {
                (self.url, self.user) = old;
                return Err(e);
            }
        }
        let mut out = Vec::new();
        let mut stack: Vec<(String, usize)> = Vec::new();
        let mut next = Some((root?, 0usize));
        while let Some((entries, depth)) = next.take() {
            for e in entries {
                if e.is_dir { if descend(&e.rel, depth + 1) { stack.push((e.rel.clone(), depth + 1)); } }
                else if wanted(&e.rel) { out.push(e); }
            }
            if let Some((rel, depth)) = stack.pop() { next = Some((self.propfind(&rel).await?, depth)); }
        }
        out.sort_by(|a, b| a.rel.cmp(&b.rel));
        Ok(out)
    }

    /// Fetch `rel` into `dest`; more than `max` bytes are an error and leave nothing behind.
    async fn download(&self, rel: &str, dest: &Path, max: u64) -> Result<u64, String> {
        use tokio::io::AsyncWriteExt;
        let url = self.url_of(rel);
        let mut res = self.req(reqwest::Method::GET, &url).send().await.map_err(|e| format!("{rel}: {e}"))?;
        if !res.status().is_success() { return Err(format!("{rel}: HTTP {}", res.status().as_u16())); }
        if let Some(parent) = dest.parent() { tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?; }
        let tmp = dest.with_extension("part");
        let _ = tokio::fs::remove_file(&tmp).await;   // left from an interrupted fetch (or a link)
        let mut f = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
        let mut n = 0u64;
        while let Some(chunk) = res.chunk().await.map_err(|e| format!("{rel}: {e}"))? {
            n += chunk.len() as u64;
            if n > max {
                drop(f);
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(too_large(max));
            }
            f.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        f.flush().await.map_err(|e| e.to_string())?;
        drop(f);
        tokio::fs::rename(&tmp, dest).await.map_err(|e| e.to_string())?;
        Ok(n)
    }
}

fn too_large(max: u64) -> String { format!("larger than the {} KB a registration can have; not fetched", max >> 10) }

// ── Keychain ─────────────────────────────────────────────────────────────

fn keyring_entry(url: &str, user: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("{user}@{url}")).map_err(|e| e.to_string())
}

fn stored_password(url: &str, user: &str) -> Option<String> {
    keyring_entry(url, user).ok()?.get_password().ok()
}

// ── Commands ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInput {
    pub address: String,
    #[serde(default)] pub user: Option<String>,
    /// None = use the password stored in the keychain.
    #[serde(default)] pub password: Option<String>,
    #[serde(default)] pub remember: bool,
}

struct Prepared { src: ResolvedSource, remote: Remote, from_keychain: bool, remember: Option<(String, String)> }

impl Prepared {
    /// List the folder; a password to remember is stored once the server has accepted it.
    async fn list(&mut self) -> Result<Vec<DavEntry>, String> {
        let files = self.remote.list().await?;
        if let Some((user, password)) = self.remember.take() {
            keyring_entry(&self.src.url, &user)?.set_password(&password).map_err(|e| format!("Could not store the password: {e}"))?;
        }
        Ok(files)
    }
}

fn prepare(input: &SourceInput) -> Result<Prepared, String> {
    let mut src = resolve_source(&input.address)?;
    let typed_user = input.user.as_deref().map(str::trim).filter(|u| !u.is_empty());
    // A share link carries its own user (the token); a typed user only applies to plain WebDAV.
    if src.user.is_none() { src.user = typed_user.map(str::to_string); }
    // The keychain is only asked when no password was typed (a missing Secret Service can stall).
    let from_keychain = input.password.is_none() && src.user.is_some();
    let password = match (&input.password, &src.user) {
        (Some(p), _) => Some(p.clone()),
        (None, Some(u)) => stored_password(&src.url, u),
        (None, None) => None,
    };
    let remember = src.user.clone().zip(input.password.clone()).filter(|_| input.remember);
    let from_keychain = from_keychain && password.is_some();
    let remote = Remote::new(src.url.clone(), src.user.clone(), password)?.with_fallback(src.fallback_url.clone());
    Ok(Prepared { src, remote, from_keychain, remember })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub source: ResolvedSource,
    pub sessions: usize,
    pub registrations: usize,
    pub bytes: u64,
    pub has_stored_password: bool,
}

/// List the remote folder (nothing downloaded).
#[tauri::command]
pub async fn birdnet_live_webdav_probe(input: SourceInput) -> Result<ProbeResult, String> {
    let mut p = prepare(&input)?;
    let files = p.list().await?;
    let has_stored_password = p.from_keychain;
    Ok(ProbeResult {
        sessions: files.iter().filter(|f| is_session(&f.rel)).count(),
        registrations: files.iter().filter(|f| f.rel.ends_with(".json")).count(),
        bytes: files.iter().filter_map(|f| f.size).sum(),
        source: p.src,
        has_stored_password,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub source: ResolvedSource,
    /// Local mirror; hand it to `catalog_birdnet_live_import`.
    pub mirror: String,
    pub downloaded: usize,
    pub unchanged: usize,
    pub bytes: u64,
    pub failed: Vec<(String, String)>,
}

pub fn mirror_dir(project_root: &Path, src: &ResolvedSource) -> PathBuf {
    let host = host_name(url_path_host(&src.url));
    let mut h: u64 = 0xcbf29ce484222325; // FNV-1a over url+user: distinct folders for distinct sources
    for b in src.url.bytes().chain(src.user.as_deref().unwrap_or("").bytes()) { h = (h ^ b as u64).wrapping_mul(0x100000001b3); }
    let clean: String = src.name.chars().map(|c| if c.is_alphanumeric() || " -_.".contains(c) { c } else { '_' }).collect();
    let clean = clean.trim().trim_start_matches('.');
    let clean = if clean.is_empty() { host } else { clean.to_string() };
    project_root.join(MIRROR_DIR).join(format!("{clean} {:06x}", h & 0xff_ffff))
}

fn url_path_host(url: &str) -> &str {
    url.split_once("://").map_or(url, |(_, r)| r.split('/').next().unwrap_or(r))
}

/// Download new/changed session ZIPs and registrations into the project mirror.
#[tauri::command]
pub async fn birdnet_live_webdav_sync(project_root: String, input: SourceInput) -> Result<SyncResult, String> {
    sync(Path::new(&project_root), &input).await
}

/// One fetch at a time per mirror (the form and the background worker can meet).
fn mirror_lock(mirror: &Path) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    static LOCKS: std::sync::Mutex<Option<HashMap<PathBuf, std::sync::Arc<tokio::sync::Mutex<()>>>>> = std::sync::Mutex::new(None);
    LOCKS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).entry(mirror.to_path_buf()).or_default().clone()
}

/// What the mirror holds is written after this many files: an interrupted fetch repeats at most these.
const MANIFEST_EVERY: usize = 50;

fn save_manifest(path: &Path, m: &HashMap<String, ManifestEntry>) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(m).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Download new/changed files of the online folder into the project's mirror.
pub async fn sync(project_root: &Path, input: &SourceInput) -> Result<SyncResult, String> {
    let mut p = prepare(input)?;
    let mirror = mirror_dir(project_root, &p.src);
    let lock = mirror_lock(&mirror);
    let _one = lock.lock().await;
    let files = p.list().await?;
    if !no_links(project_root, &mirror) { return Err(format!("{} is a link; the mirror must be a folder of the project", mirror.display())); }
    tokio::fs::create_dir_all(&mirror).await.map_err(|e| e.to_string())?;
    let manifest_path = mirror.join(MANIFEST);
    let mut manifest: HashMap<String, ManifestEntry> = std::fs::read(&manifest_path).ok()
        .and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let mut out = SyncResult { source: p.src.clone(), mirror: mirror.to_string_lossy().into_owned(), downloaded: 0, unchanged: 0, bytes: 0, failed: vec![] };
    for f in &files {
        let Some(local) = safe_join(&mirror, &f.rel).filter(|l| no_links(&mirror, l)) else { out.failed.push((f.rel.clone(), "unsafe path".into())); continue };
        if !changed(f, manifest.get(&f.rel), &local) { out.unchanged += 1; continue; }
        let max = max_bytes(&f.rel);
        if f.size.is_some_and(|n| n > max) { out.failed.push((f.rel.clone(), too_large(max))); continue; }
        match p.remote.download(&f.rel, &local, max).await {
            Ok(n) => {
                out.downloaded += 1; out.bytes += n;
                manifest.insert(f.rel.clone(), ManifestEntry { size: f.size, etag: f.etag.clone(), modified: f.modified.clone() });
                if out.downloaded % MANIFEST_EVERY == 0 { let _ = save_manifest(&manifest_path, &manifest); }
            }
            Err(e) => out.failed.push((f.rel.clone(), e)),
        }
    }
    if out.downloaded > 0 {
        if let Err(e) = save_manifest(&manifest_path, &manifest) { out.failed.push((MANIFEST.into(), e)); }
    }
    Ok(out)
}

/// Remove a stored password.
#[tauri::command]
pub fn birdnet_live_webdav_forget(address: String, user: Option<String>) -> Result<(), String> {
    let src = resolve_source(&address)?;
    let Some(u) = src.user.or(user) else { return Ok(()) };
    match keyring_entry(&src.url, &u)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_nextcloud_share_links() {
        let s = resolve_source("https://cloud.example.org/index.php/s/AbC123xyz").unwrap();
        assert_eq!(s.url, "https://cloud.example.org/public.php/webdav/");
        assert_eq!(s.user.as_deref(), Some("AbC123xyz"));
        let s = resolve_source("https://cloud.example.org/nc/s/Tok?dir=/").unwrap();
        assert_eq!(s.url, "https://cloud.example.org/nc/public.php/webdav/");
        assert_eq!(s.kind, "share");
        // Nextcloud 28+: token in the path
        assert_eq!(s.fallback_url.as_deref(), Some("https://cloud.example.org/nc/public.php/dav/files/Tok/"));
        // a folder called "s" inside a WebDAV address is no share
        assert_eq!(resolve_source("https://h.example/remote.php/dav/files/lead/s/Field/").unwrap().kind, "webdav");
        assert_eq!(resolve_source("https://h.example/remote.php/dav/files/u/x").unwrap().fallback_url, None);
    }

    #[test]
    fn resolves_plain_webdav_and_names_it_after_the_folder() {
        let s = resolve_source("https://cloud.example.org/remote.php/dav/files/lead/Field%20Survey").unwrap();
        assert_eq!(s.url, "https://cloud.example.org/remote.php/dav/files/lead/Field%20Survey/");
        assert_eq!(s.name, "Field Survey");
        assert_eq!(s.user, None);
    }

    #[test]
    fn refuses_invite_links_and_public_http() {
        assert!(resolve_source("https://birdnet-team.github.io/birdnet-live-app/join#v=1&kind=webdav").unwrap_err().contains("invite"));
        assert!(resolve_source("http://cloud.example.org/dav/").is_err());
        assert!(resolve_source("http://192.168.1.20:8080/drop/").is_ok());
        assert!(resolve_source("http://nas.local/drop").is_ok());
        assert!(resolve_source("ftp://x/").is_err());
    }

    #[test]
    fn refuses_a_password_in_the_address() {
        for a in ["https://lead:secret@cloud.example.org/dav/", "https://lead@cloud.example.org/dav/", "http://u:p@192.168.1.20/drop/",
                  "https://u:p@cloud.example.org/s/Tok", "HTTPS://u:p@cloud.example.org?x=/", "https://u:p%40x@cloud.example.org/"] {
            let e = resolve_source(a).unwrap_err();
            assert!(e.contains("user name or password") && !e.contains("secret"), "{a}: {e}");
        }
        assert!(resolve_source("https://u:pa/ss@cloud.example.org/").is_err(), "no address either way");
        // Nextcloud user names are often mail addresses
        let s = resolve_source("https://cloud.example.org/remote.php/dav/files/lead@example.org/Field").unwrap();
        assert_eq!(s.url, "https://cloud.example.org/remote.php/dav/files/lead@example.org/Field/");
    }

    /// A server that lists an oversized registration, or one that is longer than it says.
    #[test]
    fn oversized_registrations_are_not_fetched() {
        use std::io::{Read, Write};
        let big = aw_catalog::birdnet_live::MAX_REGISTRATION as usize + 1;
        let listing = |href: &str, files: &[(&str, usize)]| format!(r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>{href}</d:href></d:response>{}</d:multistatus>"#,
            files.iter().map(|(n, len)| format!(r#"<d:response><d:href>{href}{n}</d:href><d:propstat><d:prop><d:getcontentlength>{len}</d:getcontentlength><d:getetag>"1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#)).collect::<String>());
        let root = listing("/dav/", &[(".birdnet-live__1a2b3c4d.json", big), (".birdnet-live__2a2b3c4d.json", 20), (".birdnet-live__3a2b3c4d.json", 20)]);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/dav/", l.local_addr().unwrap());
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log = asked.clone();
        std::thread::spawn(move || for c in l.incoming() {
            let mut c = c.unwrap();
            let (mut req, mut b) = (Vec::new(), [0u8; 4096]);
            while !req.windows(4).any(|w| w == b"\r\n\r\n") { match c.read(&mut b) { Ok(n) if n > 0 => req.extend(&b[..n]), _ => break } }
            let line = String::from_utf8_lossy(&req).lines().next().unwrap_or("").to_string();
            let (status, body) = if line.starts_with("PROPFIND") { ("207 Multi-Status", root.clone().into_bytes()) }
                else if line.contains("3a2b3c4d") { ("200 OK", b"{\"participant\":\"A\"}".to_vec()) }
                else { ("200 OK", vec![b' '; big]) };
            log.lock().unwrap().push(line);
            let _ = write!(c, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = c.write_all(&body);
        });
        let proj = std::env::temp_dir().join(format!("svwd-big-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&proj);
        std::fs::create_dir_all(&proj).unwrap();
        let input = SourceInput { address: url, user: None, password: None, remember: false };
        let r = tauri::async_runtime::block_on(sync(&proj, &input)).unwrap();
        assert_eq!((r.downloaded, r.failed.len()), (1, 2), "{r:?}");
        let mut left: Vec<String> = std::fs::read_dir(&r.mirror).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, [".birdnet-live__3a2b3c4d.json", ".sync.json"]);
        assert!(!asked.lock().unwrap().iter().any(|l| l.contains("1a2b3c4d")), "the listing already says it is too large");
        std::fs::remove_dir_all(&proj).unwrap();
    }

    const MULTI: &str = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
 <d:response><d:href>/remote.php/dav/files/lead/Field%20Survey/</d:href>
  <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/remote.php/dav/files/lead/Field%20Survey/abcd1234/</d:href>
  <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>https://cloud.example.org/remote.php/dav/files/lead/Field%20Survey/BirdNET_Live_2026-05-01_%231%20(2).zip</d:href>
  <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1234</d:getcontentlength><d:getetag>"e1"</d:getetag>
   <d:getlastmodified>Fri, 01 May 2026 06:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  <d:propstat><d:prop><oc:size/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>
</d:multistatus>"#;

    #[test]
    fn parses_multistatus_relative_to_the_folder() {
        let v = parse_multistatus(MULTI, "https://cloud.example.org/remote.php/dav/files/lead/Field%20Survey/").unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0], DavEntry { rel: "abcd1234".into(), is_dir: true, size: None, etag: None, modified: None });
        assert_eq!(v[1].rel, "BirdNET_Live_2026-05-01_#1 (2).zip");
        assert!(!v[1].is_dir);
        assert_eq!(v[1].size, Some(1234));
        assert_eq!(v[1].etag.as_deref(), Some("e1"));
    }

    #[test]
    fn picks_sessions_and_registrations_only() {
        assert!(wanted("abcd1234/BirdNET_Live_2026-05-01_#1.zip"));
        assert!(wanted("abcd1234__BirdNET_Live_2026-05-01_#1.zip"));
        assert!(wanted(".birdnet-live/abcd1234.json"));
        assert!(wanted(".birdnet-live__abcd1234.json"));
        assert!(!wanted("notes.txt"));
        assert!(!wanted("other.zip"));
        assert!(!wanted("old_birdnet_live_notes.zip"), "not a session for the importer");
        assert!(!wanted("abcd1234/settings.json"));
        assert!(descend("abcd1234", 1));
        assert!(!descend("abcd1234/deeper", 2));
    }

    #[test]
    fn mirror_paths_cannot_escape() {
        let d = Path::new("/p/m");
        assert!(safe_join(d, "../x.zip").is_none());
        assert!(safe_join(d, "/etc/x.zip").is_none());
        assert!(safe_join(d, "a\\..\\x.zip").is_none());
        assert_eq!(safe_join(d, "abcd1234/x.zip").unwrap(), Path::new("/p/m/abcd1234/x.zip"));
    }

    #[cfg(unix)]
    #[test]
    fn links_in_the_mirror_are_refused() {
        let tmp = std::env::temp_dir().join(format!("svwd-ln-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("m/real")).unwrap();
        std::fs::create_dir_all(tmp.join("out")).unwrap();
        std::os::unix::fs::symlink(tmp.join("out"), tmp.join("m/abcd1234")).unwrap();
        assert!(!no_links(&tmp.join("m"), &tmp.join("m/abcd1234/x.zip")));
        assert!(no_links(&tmp.join("m"), &tmp.join("m/real/x.zip")));
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn redownloads_only_changed_files() {
        let tmp = std::env::temp_dir().join(format!("svwd-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let local = tmp.join("a.zip");
        let e = DavEntry { rel: "a.zip".into(), is_dir: false, size: Some(5), etag: Some("x".into()), modified: None };
        let k = ManifestEntry { size: Some(5), etag: Some("x".into()), modified: None };
        assert!(changed(&e, Some(&k), &local), "missing locally");
        std::fs::write(&local, b"hello").unwrap();
        assert!(!changed(&e, Some(&k), &local));
        assert!(changed(&DavEntry { etag: Some("y".into()), ..e.clone() }, Some(&k), &local));
        assert!(changed(&e, None, &local));
        let bare = DavEntry { etag: None, ..e.clone() };
        assert!(changed(&bare, Some(&ManifestEntry { etag: None, ..k.clone() }), &local), "same length is no proof");
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn mirror_dir_is_named_and_distinct() {
        let a = resolve_source("https://h.org/dav/Field%20Survey").unwrap();
        let b = resolve_source("https://other.org/dav/Field%20Survey").unwrap();
        let ma = mirror_dir(Path::new("/p"), &a);
        assert!(ma.starts_with("/p/.signavis/webdav"));
        assert!(ma.file_name().unwrap().to_string_lossy().starts_with("Field Survey "));
        assert_ne!(ma, mirror_dir(Path::new("/p"), &b));
    }

    /// Against a live server: WEBDAV_TEST_URL=http://127.0.0.1:8765/dav/Field%20Survey/ WEBDAV_TEST_USER=lead
    /// WEBDAV_TEST_PASSWORD=… cargo test --lib webdav_live -- --ignored --nocapture
    #[test]
    #[ignore]
    fn webdav_live_sync_then_import() {
        let url = std::env::var("WEBDAV_TEST_URL").unwrap();
        let input = || SourceInput { address: url.clone(), user: std::env::var("WEBDAV_TEST_USER").ok(),
            password: std::env::var("WEBDAV_TEST_PASSWORD").ok(), remember: false };
        let proj = std::env::temp_dir().join(format!("svwd-live-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&proj);
        std::fs::create_dir_all(&proj).unwrap();
        let rt = tauri::async_runtime::block_on(birdnet_live_webdav_probe(input())).unwrap();
        println!("probe: {rt:?}");
        let wrong = SourceInput { password: Some("wrong".into()), ..input() };
        let e = tauri::async_runtime::block_on(birdnet_live_webdav_probe(wrong)).unwrap_err();
        println!("wrong password: {e}");
        assert!(e.contains("401"));
        let a = tauri::async_runtime::block_on(birdnet_live_webdav_sync(proj.to_string_lossy().into(), input())).unwrap();
        println!("sync 1: {a:?}");
        assert!(a.failed.is_empty() && a.downloaded == rt.sessions + rt.registrations);
        let b = tauri::async_runtime::block_on(birdnet_live_webdav_sync(proj.to_string_lossy().into(), input())).unwrap();
        println!("sync 2: downloaded {} unchanged {}", b.downloaded, b.unchanged);
        assert_eq!(b.downloaded, 0);
        let mirror = PathBuf::from(&a.mirror);
        let mut cat = aw_catalog::Catalog::open(&proj.join(".signavis/catalog.sqlite")).unwrap();
        let managed = aw_catalog::birdnet_live::default_managed_dir(&proj, &mirror);
        let rep = aw_catalog::birdnet_live::import_source(&mut cat, &mirror, &managed, "BirdNET Live: test", "test", aw_catalog::sources::Kind::Webdav).unwrap();
        println!("import: {rep:?}");
        assert!(rep.sessions > 0 && rep.failed.is_empty());
        std::fs::remove_dir_all(&proj).unwrap();
    }

    /// Real OS keychain: cargo test --lib webdav_keychain -- --ignored (needs a Secret Service / Keychain).
    #[test]
    #[ignore]
    fn webdav_keychain_remember_and_forget() {
        let url = std::env::var("WEBDAV_TEST_URL").unwrap();
        let user = std::env::var("WEBDAV_TEST_USER").ok();
        let pw = std::env::var("WEBDAV_TEST_PASSWORD").ok();
        let run = |i: SourceInput| tauri::async_runtime::block_on(birdnet_live_webdav_probe(i));
        let p = run(SourceInput { address: url.clone(), user: user.clone(), password: pw, remember: true }).unwrap();
        assert!(!p.has_stored_password, "typed, not from the keychain");
        let p = run(SourceInput { address: url.clone(), user: user.clone(), password: None, remember: false }).unwrap();
        assert!(p.has_stored_password && p.sessions > 0);
        birdnet_live_webdav_forget(url.clone(), user.clone()).unwrap();
        assert!(run(SourceInput { address: url, user, password: None, remember: false }).unwrap_err().contains("401"));
    }
}
