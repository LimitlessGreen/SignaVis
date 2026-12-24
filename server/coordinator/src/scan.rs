//! Scan jobs: find the recordings of a root and read their headers. The coordinator does these itself,
//! one after the other.
//!
//! - New files become recordings; the root's import profile gives site, recorder and start time.
//! - A file whose content changed loses its results (they belong to the old audio) and is read again.
//! - A file that is gone is marked `missing`; its results stay, and it comes back when the file does.
//! - A folder that is suddenly empty or partly unreadable marks nothing as missing: that is a mount, not a clean-up.

use crate::{App, Result, data, error::full, queue};
use aw_catalog::{clock::Clock, geo, hash::quick_hash, header, profile_spec::ProfileSpec, resolve, scan::{ScannedFile, scan}};
use aw_catalog::{new_uid, now_ms};
use deadpool_postgres::{Client, Transaction};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const INSERT_BATCH: usize = 1000;
const HEADER_BATCH: usize = 64;
const HEADER_THREADS: usize = 8;
/// Files and folders named in a report.
const MAX_ERRORS: usize = 20;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub found: usize,
    pub new: usize,
    pub changed: usize,
    pub missing: usize,
    pub returned: usize,
    /// New files no path pattern of the profile fits (a few of them): no site, no start time.
    pub unmatched: usize,
    pub unmatched_examples: Vec<String>,
    pub headers_read: usize,
    pub header_errors: usize,
    /// Folders and files that could not be read (a few of them); the next scan tries again.
    pub errors: Vec<String>,
}

impl Report {
    fn unreadable(&mut self, path: &str, e: &str) { if self.errors.len() < MAX_ERRORS { self.errors.push(format!("{path}: {e}")); } }
}

/// Works through scan jobs until the process ends.
pub async fn runner(app: App) {
    // A scan the last process did not finish starts over; what it stored is known then.
    let requeue = async { app.pool.get().await?.execute("UPDATE job SET status = 'queued' WHERE kind = 'scan' AND status = 'running'", &[]).await?; crate::Result::Ok(()) };
    if let Err(e) = requeue.await { tracing::error!("scan jobs: {}", full(&*e)); }
    loop {
        match next(&app).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(e) => tracing::error!("scan jobs: {}", full(&*e)),
        }
        let _ = tokio::time::timeout(Duration::from_secs(30), app.scan_queued.notified()).await;
    }
}

async fn next(app: &App) -> Result<bool> {
    let mut c = app.pool.get().await?;
    let Some(row) = c.query_opt(
        "UPDATE job SET status = 'running', started_at = $1 WHERE id =
           (SELECT id FROM job WHERE kind = 'scan' AND status = 'queued' ORDER BY priority DESC, id LIMIT 1) AND status = 'queued' RETURNING id, root_id",
        &[&now_ms()]).await? else { return Ok(false) };
    let (job, root): (i64, i64) = (row.get(0), row.get(1));
    let mut rep = Report::default();
    let end = scan_root(app, &mut c, job, root, &mut rep).await;
    let (status, error) = match &end {
        Ok(true) => ("done", None),
        Ok(false) => ("cancelled", None),
        Err(e) => { let e = full(&**e); tracing::warn!(job, "scan failed: {e}"); ("failed", Some(e)) }
    };
    drop(c);
    let (report, now) = (serde_json::to_value(&rep)?, now_ms());
    // Until it is stored: a scan left as running would block its folder until the next start.
    loop {
        let stored = async {
            // Cancelled meanwhile: that stays.
            app.pool.get().await?.execute("UPDATE job SET status = $2, last_error = $3, report = $4, finished_at = $5 WHERE id = $1 AND status = 'running'",
                &[&job, &status, &error, &report, &now]).await?;
            Result::Ok(())
        };
        match stored.await {
            Ok(()) => return Ok(true),
            Err(e) => tracing::error!(job, "storing the end of a scan: {}", full(&*e)),
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// Store what is known so far; false when the job was cancelled.
async fn progress(c: &Client, job: i64, rep: &Report) -> Result<bool> {
    Ok(c.execute("UPDATE job SET report = $2 WHERE id = $1 AND status = 'running'", &[&job, &serde_json::to_value(rep)?]).await? > 0)
}

struct Known { asset: i64, recording: i64, size: i64, mtime: i64, hash: Option<String>, missing: bool, wall_ms: Option<i64> }

async fn scan_root(app: &App, c: &mut Client, job: i64, root: i64, rep: &mut Report) -> Result<bool> {
    let row = c.query_one("SELECT project_id, path, profile FROM root WHERE id = $1", &[&root]).await?;
    let (project, rel, profile): (i64, String, serde_json::Value) = (row.get(0), row.get(1), row.get(2));
    let spec: ProfileSpec = serde_json::from_value(profile)?;
    let base = data::resolve(&app.data_dir, &rel).await.map_err(|e| format!("folder “{rel}”: {e:?}"))?;

    let opts = spec.scan_options()?;
    let found = blocking({ let base = base.clone(); move || scan(&base, &opts) }).await?;
    rep.found = found.audio.len();
    rep.errors = found.errors.iter().take(MAX_ERRORS).cloned().collect();

    let mut known: HashMap<String, Known> = c.query(
        "SELECT a.rel_path, a.id, r.id, a.size, a.mtime, a.quick_hash, a.status = 'missing', r.wall_ms FROM asset a JOIN recording r ON r.asset_id = a.id WHERE a.root_id = $1", &[&root]).await?
        .iter().map(|r| (r.get(0), Known { asset: r.get(1), recording: r.get(2), size: r.get(3), mtime: r.get(4), hash: r.get(5), missing: r.get(6), wall_ms: r.get(7) })).collect();
    let present = known.values().filter(|k| !k.missing).count();
    if found.audio.is_empty() && present > 0 {
        return Err(format!("the folder is empty but {present} recordings are known from it: is it mounted?").into());
    }

    let import = Import::new(spec)?;
    let mut new: Vec<ScannedFile> = Vec::new();
    for f in found.audio {
        let Some(k) = known.remove(&f.rel_path) else { new.push(f); continue };
        if k.missing { rep.returned += 1; }
        if k.size == f.size as i64 && k.mtime == f.mtime_ms {
            if k.missing { c.execute("UPDATE asset SET status = 'ok' WHERE id = $1", &[&k.asset]).await?; }
            continue;
        }
        // Same content under a new date (copied back from a backup): the results still fit.
        let same = k.size == f.size as i64 && match k.hash {
            Some(old) => {
                let p = base.join(&f.rel_path);
                match blocking(move || quick_hash(&p)).await? {
                    Ok(h) => h == old,
                    // Says nothing about the content: leave it all as it is, the next scan looks again.
                    Err(e) => { rep.unreadable(&f.rel_path, &e.to_string()); continue; }
                }
            }
            None => false,
        };
        let tx = c.transaction().await?;
        if !same { queue::forget_results(&tx, &[k.recording], false).await?; }
        tx.execute("UPDATE asset SET size = $2, mtime = $3, status = 'ok', quick_hash = CASE WHEN $4 THEN quick_hash END WHERE id = $1",
            &[&k.asset, &(f.size as i64), &f.mtime_ms, &same]).await?;
        if !same {
            rep.changed += 1;
            // Everything the old header said goes; the time is again what the name and the profile say.
            let utc = k.wall_ms.and_then(chrono::DateTime::from_timestamp_millis).map(|w| import.clock.to_utc(w.naive_utc()));
            tx.execute("UPDATE recording SET duration_s = NULL, sample_rate = NULL, channels = NULL, header_error = NULL, header_offset_min = NULL, lat = NULL, lon = NULL, alt = NULL,
                          start_ms = $2, local_offset_min = $3, tz = $4 WHERE id = $1",
                &[&k.recording, &utc.map(|u| u.0), &utc.map(|u| u.1), &utc.map(|_| import.clock.label())]).await?;
            tx.execute("DELETE FROM meta WHERE recording_id = $1 AND origin = 'header'", &[&k.recording]).await?;
        }
        tx.commit().await?;
    }
    // What is still in `known` was not found.
    if found.errors.is_empty() {
        let gone: Vec<i64> = known.values().filter(|k| !k.missing).map(|k| k.asset).collect();
        rep.missing = c.execute("UPDATE asset SET status = 'missing' WHERE id = ANY($1)", &[&gone]).await? as usize;
    }
    for batch in new.chunks(INSERT_BATCH) {
        if !progress(c, job, rep).await? { return Ok(false); }
        let tx = c.transaction().await?;
        import.insert(&tx, project, root, batch, rep).await?;
        tx.commit().await?;
    }
    read_headers(c, job, root, base, rep).await
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T> { Ok(tokio::task::spawn_blocking(f).await?) }

/// The profile of a root, ready to use.
struct Import { profile: aw_catalog::ImportProfile, clock: Clock }

impl Import {
    fn new(spec: ProfileSpec) -> Result<Self> { let profile = spec.build()?; Ok(Self { clock: profile.clock(), profile }) }

    async fn insert(&self, tx: &Transaction<'_>, project: i64, root: i64, files: &[ScannedFile], rep: &mut Report) -> Result<()> {
        let resolved: Vec<_> = files.iter().map(|f| self.profile.patterns.matches(&f.rel_path).map(|(_, m)| resolve(&self.profile, &m))).collect();
        for (f, r) in files.iter().zip(&resolved) {
            if r.is_none() {
                rep.unmatched += 1;
                if rep.unmatched_examples.len() < 10 { rep.unmatched_examples.push(f.rel_path.clone()); }
            }
        }
        let sites = names(tx, "site", project, resolved.iter().flatten().filter_map(|r| r.site.as_deref())).await?;
        let devices = names(tx, "device", project, resolved.iter().flatten().filter_map(|r| r.device.as_deref())).await?;
        let uids = || files.iter().map(|_| new_uid()).collect::<Vec<_>>();
        let assets: HashMap<String, i64> = tx.query(
            "INSERT INTO asset(uid, root_id, rel_path, size, mtime) SELECT u, $1::bigint, p, s, m FROM unnest($2::text[], $3::text[], $4::bigint[], $5::bigint[]) x(u, p, s, m) RETURNING rel_path, id",
            &[&root, &uids(), &files.iter().map(|f| f.rel_path.as_str()).collect::<Vec<_>>(), &files.iter().map(|f| f.size as i64).collect::<Vec<_>>(),
              &files.iter().map(|f| f.mtime_ms).collect::<Vec<_>>()]).await?.iter().map(|r| (r.get(0), r.get(1))).collect();
        let asset_ids: Vec<i64> = files.iter().map(|f| assets[&f.rel_path]).collect();
        let utc: Vec<Option<(i64, i32)>> = resolved.iter().map(|r| r.as_ref()?.start.map(|t| { let u = self.clock.to_utc(t); (u.0, u.1) })).collect();
        let recs: HashMap<i64, i64> = tx.query(
            "INSERT INTO recording(uid, project_id, asset_id, start_ms, local_offset_min, wall_ms, tz, site_id, device_id)
             SELECT u, $1::bigint, a, st, o, w, CASE WHEN st IS NOT NULL THEN $2::text END, si, de
             FROM unnest($3::text[], $4::bigint[], $5::bigint[], $6::int[], $7::bigint[], $8::bigint[], $9::bigint[]) x(u, a, st, o, w, si, de) RETURNING asset_id, id",
            &[&project, &self.clock.label(), &uids(), &asset_ids, &utc.iter().map(|u| u.map(|u| u.0)).collect::<Vec<_>>(), &utc.iter().map(|u| u.map(|u| u.1)).collect::<Vec<_>>(),
              &resolved.iter().map(|r| r.as_ref()?.start.map(|t| t.and_utc().timestamp_millis())).collect::<Vec<_>>(),
              &resolved.iter().map(|r| sites.get(r.as_ref()?.site.as_deref()?).copied()).collect::<Vec<Option<i64>>>(),
              &resolved.iter().map(|r| devices.get(r.as_ref()?.device.as_deref()?).copied()).collect::<Vec<Option<i64>>>()]).await?
            .iter().map(|r| (r.get(0), r.get(1))).collect();
        let (mut ids, mut keys, mut values) = (Vec::new(), Vec::new(), Vec::new());
        for (a, r) in asset_ids.iter().zip(&resolved) {
            for (k, v) in r.iter().flat_map(|r| &r.meta) { ids.push(recs[a]); keys.push(k.as_str()); values.push(v.as_str()); }
        }
        tx.execute("INSERT INTO meta(recording_id, key, value, origin) SELECT i, k, v, 'pattern' FROM unnest($1::bigint[], $2::text[], $3::text[]) x(i, k, v) ON CONFLICT DO NOTHING",
            &[&ids, &keys, &values]).await?;
        rep.new += files.len();
        Ok(())
    }
}

/// Ids of the named sites or devices of a project, created when new.
async fn names<'a>(tx: &Transaction<'_>, table: &str, project: i64, names: impl Iterator<Item = &'a str>) -> Result<HashMap<String, i64>> {
    let mut v: Vec<&str> = names.collect();
    v.sort_unstable();
    v.dedup();
    let uids: Vec<String> = v.iter().map(|_| new_uid()).collect();
    tx.execute(&format!("INSERT INTO {table}(uid, project_id, name) SELECT u, $1::bigint, n FROM unnest($2::text[], $3::text[]) x(u, n) ON CONFLICT (project_id, name) DO NOTHING"),
        &[&project, &uids, &v]).await?;
    Ok(tx.query(&format!("SELECT name, id FROM {table} WHERE project_id = $1 AND name = ANY($2)"), &[&project, &v]).await?.iter().map(|r| (r.get(0), r.get(1))).collect())
}

struct Header { recording: i64, asset: i64, path: String, read: std::result::Result<(header::AudioInfo, String), Unread> }

enum Unread {
    /// The file is no audio we understand: noted, not tried again until it changes.
    Broken(String),
    /// It cannot be read right now.
    Unreachable(String),
}

/// Length, sample rate, recorder metadata and quick hash of recordings not read yet.
async fn read_headers(c: &mut Client, job: i64, root: i64, base: PathBuf, rep: &mut Report) -> Result<bool> {
    let mut last = 0i64;
    loop {
        if !progress(c, job, rep).await? { return Ok(false); }
        let todo: Vec<(i64, i64, String)> = c.query(
            "SELECT r.id, a.id, a.rel_path FROM recording r JOIN asset a ON a.id = r.asset_id
             WHERE a.root_id = $1 AND a.status = 'ok' AND r.sample_rate IS NULL AND r.header_error IS NULL AND r.id > $3 ORDER BY r.id LIMIT $2",
            &[&root, &((HEADER_BATCH * HEADER_THREADS) as i64), &last]).await?.iter().map(|r| (r.get(0), r.get(1), r.get(2))).collect();
        let Some(end) = todo.last() else { return Ok(true) };
        last = end.0;
        let mut parts = Vec::new();
        for part in todo.chunks(HEADER_BATCH) {
            let (part, base) = (part.to_vec(), base.clone());
            parts.push(tokio::task::spawn_blocking(move || part.into_iter().map(|(recording, asset, path)| Header { recording, asset, read: read(&base.join(&path)), path }).collect::<Vec<_>>()));
        }
        for part in parts {
            let part = part.await?;
            let tx = c.transaction().await?;
            for h in &part { store_header(&tx, h, rep).await?; }
            tx.commit().await?;
        }
    }
}

fn read(path: &Path) -> std::result::Result<(header::AudioInfo, String), Unread> {
    let info = header::read_info(path);
    // Reads both ends of the file: if that works, a header error is about the content.
    let hash = quick_hash(path).map_err(|e| Unread::Unreachable(e.to_string()))?;
    let info = info.map_err(|e| Unread::Broken(e.to_string()))?;
    if info.sample_rate.is_none_or(|r| r == 0) { return Err(Unread::Broken("no sample rate in the header".into())); }
    Ok((info, hash))
}

async fn store_header(tx: &Transaction<'_>, Header { recording: rec, asset, path, read }: &Header, rep: &mut Report) -> Result<()> {
    let (info, hash) = match read {
        Ok(x) => x,
        Err(Unread::Unreachable(e)) => { rep.unreadable(path, e); return Ok(()); }
        Err(Unread::Broken(e)) => {
            rep.header_errors += 1;
            tx.execute("UPDATE recording SET header_error = $2 WHERE id = $1", &[rec, e]).await?;
            return Ok(());
        }
    };
    rep.headers_read += 1;
    let offset = info.offset_min;
    // The recorder's own offset fixes UTC for this file; the wall time from the name stays.
    tx.execute(
        "UPDATE recording SET duration_s = $2, sample_rate = $3, channels = $4, header_offset_min = $5::int,
           start_ms = CASE WHEN $5::int IS NOT NULL AND wall_ms IS NOT NULL THEN wall_ms - $5::int * 60000::bigint ELSE start_ms END,
           local_offset_min = CASE WHEN $5::int IS NOT NULL AND wall_ms IS NOT NULL THEN $5::int ELSE local_offset_min END,
           tz = CASE WHEN $5::int IS NOT NULL AND wall_ms IS NOT NULL THEN $6::text ELSE tz END WHERE id = $1",
        &[rec, &info.duration_s, &info.sample_rate.map(|x| x as i32), &info.channels.map(|x| x as i32), &offset, &offset.map(|o| Clock::Fixed(o).label())]).await?;
    tx.execute("UPDATE asset SET quick_hash = $2 WHERE id = $1", &[asset, hash]).await?;
    tx.execute("DELETE FROM meta WHERE recording_id = $1 AND origin = 'header'", &[rec]).await?;
    for (k, v) in &info.meta {
        tx.execute("INSERT INTO meta(recording_id, key, value, origin) VALUES ($1, $2, $3, 'header') ON CONFLICT DO NOTHING", &[rec, &k.replace('\0', ""), &v.replace('\0', "")]).await?;
    }
    let get = |key: &str| info.meta.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    if let Some((lat, lon)) = get("guano:Loc Position").and_then(geo::parse_lat_lon) {
        let alt = get("guano:Loc Elevation").and_then(|e| e.trim().parse::<f64>().ok());
        tx.execute("UPDATE recording SET lat = $2, lon = $3, alt = $4 WHERE id = $1", &[rec, &lat, &lon, &alt]).await?;
    }
    Ok(())
}

