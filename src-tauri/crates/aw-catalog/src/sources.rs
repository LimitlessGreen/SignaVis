//! Import sources: where recordings come from (folder, online folder, phones) and which source
//! brought which recording. Plan: SignaVis-lab/plans/import-sources/plan.md (step 1).
//!
//! One source per root. Every import batch belongs to a source (`import_batch.source_id`); every
//! recording has one or more origins (`source_recording`), so a BirdNET Live session that arrives
//! twice (online folder and phone) is stored once and shows both origins.

use crate::{Catalog, Result, new_uid, now_ms};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind { Folder, Webdav, Phones, Server }

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self { Kind::Folder => "folder", Kind::Webdav => "webdav", Kind::Phones => "phones", Kind::Server => "server" }
    }
}

/// Source of `root_id`, created on first use. A later call may name the transport more precisely
/// (a folder that turns out to be an online mirror) and refresh name/format/config.
pub fn ensure(conn: &Connection, root_id: i64, kind: Kind, format: &str, name: &str, config: Option<&serde_json::Value>) -> Result<i64> {
    let cfg = config.map(|c| c.to_string());
    conn.execute(
        "INSERT INTO source(uid, root_id, kind, format, name, config_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(root_id) DO UPDATE SET kind = excluded.kind, format = excluded.format, name = excluded.name,
           config_json = COALESCE(excluded.config_json, source.config_json)",
        params![new_uid(), root_id, kind.as_str(), format, name, cfg, now_ms()])?;
    Ok(conn.query_row("SELECT id FROM source WHERE root_id = ?1", [root_id], |r| r.get(0))?)
}

/// Source of a root without changing it (folder by default, named after the root).
pub(crate) fn of_root(conn: &Connection, root_id: i64, format: &str) -> Result<i64> {
    if let Some(id) = conn.query_row("SELECT id FROM source WHERE root_id = ?1", [root_id], |r| r.get(0)).optional()? {
        return Ok(id);
    }
    let name: String = conn.query_row("SELECT name FROM root WHERE id = ?1", [root_id], |r| r.get(0))?;
    ensure(conn, root_id, Kind::Folder, format, &name, None)
}

/// Batch `import_id` came from `source_id`: mark it and record the origin of its recordings.
pub(crate) fn attach_batch(conn: &Connection, source_id: i64, import_id: i64) -> Result<()> {
    conn.execute("UPDATE import_batch SET source_id = ?1 WHERE id = ?2", params![source_id, import_id])?;
    conn.execute(
        "INSERT OR IGNORE INTO source_recording(source_id, recording_id, import_id, first_seen_ms)
         SELECT ?1, r.id, a.import_id, b.created_at FROM asset a JOIN recording r ON r.asset_id = a.id
         JOIN import_batch b ON b.id = a.import_id WHERE a.import_id = ?2",
        params![source_id, import_id])?;
    Ok(())
}

/// Recordings already in the catalog that `source_id` delivered too (e.g. the same session): a batch
/// of its own if any of them is new from this source.
pub(crate) fn attach_recordings(conn: &Connection, source_id: i64, run_key: &str, what: &str, recording_ids: &[i64]) -> Result<usize> {
    let mut new = Vec::new();
    {
        let mut has = conn.prepare_cached("SELECT 1 FROM source_recording WHERE source_id = ?1 AND recording_id = ?2")?;
        for id in recording_ids { if !has.exists(params![source_id, id])? { new.push(*id); } }
    }
    if new.is_empty() { return Ok(0); }
    let tx = conn.unchecked_transaction()?;
    let t = now_ms();
    tx.execute("INSERT INTO import_batch(uid, created_at, root_id, source, pattern, source_id, run_key)
                SELECT ?1, ?2, root_id, 'birdnet-live', ?3, id, ?4 FROM source WHERE id = ?5",
        params![new_uid(), t, what, run_key, source_id])?;
    let batch = tx.last_insert_rowid();
    for id in &new {
        tx.execute("INSERT INTO source_recording(source_id, recording_id, import_id, first_seen_ms) VALUES (?1, ?2, ?3, ?4)",
            params![source_id, id, batch, t])?;
    }
    tx.commit()?;
    Ok(new.len())
}

/// A run of the source finished (`error` = why it failed).
pub fn mark_run(cat: &Catalog, source_id: i64, error: Option<&str>) -> Result<()> {
    cat.conn.execute("UPDATE source SET last_run_ms = ?2, last_error = ?3 WHERE id = ?1", params![source_id, now_ms(), error])?;
    Ok(())
}

/// Sources of catalogs written before sources existed: one per root that has import batches.
/// Kind is a guess from the root: phone uploads by their fixed root name, everything else a folder.
pub(crate) fn backfill(conn: &Connection) -> Result<()> {
    let roots: Vec<(i64, String, String)> = conn.prepare(
        "SELECT DISTINCT b.root_id, r.name, b.source FROM import_batch b JOIN root r ON r.id = b.root_id
         WHERE b.source_id IS NULL")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<std::result::Result<_, _>>()?;
    if roots.is_empty() { return Ok(()); }
    let tx = conn.unchecked_transaction()?;
    for (root_id, name, batch_source) in roots {
        let format = if batch_source == "birdnet-live" { "birdnet-live" } else { "profile" };
        let kind = if name == PHONES_ROOT { Kind::Phones } else { Kind::Folder };
        let sid = match tx.query_row("SELECT id FROM source WHERE root_id = ?1", [root_id], |r| r.get::<_, i64>(0)).optional()? {
            Some(id) => id,
            None => ensure(&tx, root_id, kind, format, &name, None)?,
        };
        let batches: Vec<i64> = tx.prepare("SELECT id FROM import_batch WHERE root_id = ?1 AND source_id IS NULL")?
            .query_map([root_id], |r| r.get(0))?.collect::<std::result::Result<_, _>>()?;
        for b in batches { attach_batch(&tx, sid, b)?; }
    }
    tx.commit()?;
    Ok(())
}

/// Root name of the sessions phones upload to Lite.
pub const PHONES_ROOT: &str = "BirdNET Live: phone uploads";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub id: i64,
    pub uid: String,
    pub kind: String,
    pub format: String,
    pub name: String,
    pub root_id: i64,
    pub config: Option<serde_json::Value>,
    pub recordings: i64,
    pub last_run_ms: Option<i64>,
    pub last_error: Option<String>,
    /// Newest import of this source that brought recordings, and how many.
    pub last_import_ms: Option<i64>,
    pub last_import_recordings: i64,
}

pub fn list(cat: &Catalog) -> Result<Vec<SourceInfo>> {
    let mut st = cat.conn.prepare(
        "SELECT s.id, s.uid, s.kind, s.format, s.name, s.root_id, s.config_json, s.last_run_ms, s.last_error,
                (SELECT COUNT(*) FROM source_recording sr WHERE sr.source_id = s.id),
                (SELECT MAX(b.created_at) FROM source_recording sr JOIN import_batch b ON b.id = sr.import_id WHERE sr.source_id = s.id)
         FROM source s ORDER BY s.created_at, s.id")?;
    let mut out: Vec<SourceInfo> = st.query_map([], |r| Ok(SourceInfo {
        id: r.get(0)?, uid: r.get(1)?, kind: r.get(2)?, format: r.get(3)?, name: r.get(4)?, root_id: r.get(5)?,
        config: r.get::<_, Option<String>>(6)?.and_then(|s| serde_json::from_str(&s).ok()),
        last_run_ms: r.get(7)?, last_error: r.get(8)?, recordings: r.get(9)?, last_import_ms: r.get(10)?, last_import_recordings: 0,
    }))?.collect::<std::result::Result<_, _>>()?;
    // The newest batch and the others of the same import call (one per BirdNET Live session).
    let mut newest = cat.conn.prepare(
        "SELECT COUNT(*) FROM source_recording sr JOIN import_batch b ON b.id = sr.import_id,
                (SELECT n.id, n.run_key FROM source_recording y JOIN import_batch n ON n.id = y.import_id
                 WHERE y.source_id = ?1 ORDER BY n.created_at DESC, n.id DESC LIMIT 1) last
         WHERE sr.source_id = ?1 AND (b.id = last.id OR b.run_key = last.run_key)")?;
    for s in &mut out { s.last_import_recordings = newest.query_row([s.id], |r| r.get(0))?; }
    Ok(out)
}

/// Recordings with an origin in any of `source_ids` (for the Origin filter).
pub fn recordings_of(cat: &Catalog, source_ids: &[i64]) -> Result<Vec<i64>> {
    let mut st = cat.conn.prepare_cached("SELECT recording_id FROM source_recording WHERE source_id = ?1")?;
    let mut ids = Vec::new();
    for s in source_ids { ids.extend(st.query_map([s], |r| r.get::<_, i64>(0))?.collect::<std::result::Result<Vec<_>, _>>()?); }
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::ScannedFile;
    use crate::{import_scanned, profile_spec::ProfileSpec};

    fn profile() -> crate::ImportProfile {
        let spec: ProfileSpec = serde_json::from_value(serde_json::json!({
            "name": "p", "patterns": ["{site}/{start:%Y%m%d_%H%M%S}.wav"],
            "mappings": [{ "field": "site", "role": "site" }, { "field": "start", "role": "start", "format": "%Y%m%d_%H%M%S" }],
            "utcOffsetMin": 0 })).unwrap();
        spec.build().unwrap()
    }
    fn f(p: &str) -> ScannedFile { ScannedFile { rel_path: p.into(), size: 1, mtime_ms: 0 } }

    #[test]
    fn folder_import_records_its_source() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let root = cat.add_root("Moor", "referenced", "m", "/disk/moor").unwrap();
        import_scanned(&mut cat, root, &[f("A/20260501_050000.wav"), f("A/20260501_060000.wav")], &profile()).unwrap();
        import_scanned(&mut cat, root, &[f("A/20260502_050000.wav")], &profile()).unwrap();
        let s = list(&cat).unwrap();
        assert_eq!(s.len(), 1, "one source per root, however often it is imported");
        assert_eq!((s[0].kind.as_str(), s[0].format.as_str(), s[0].name.as_str(), s[0].recordings), ("folder", "profile", "Moor", 3));
        assert_eq!(recordings_of(&cat, &[s[0].id]).unwrap().len(), 3);
        let unattached = crate::count(&cat, "SELECT COUNT(*) FROM import_batch WHERE source_id IS NULL").unwrap();
        assert_eq!(unattached, 0);
    }

    #[test]
    fn old_catalog_is_backfilled() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let a = cat.add_root("Moor", "referenced", "m", "/disk/moor").unwrap();
        let b = cat.add_root(PHONES_ROOT, "managed", "m", "/p/BirdNET Live/Phone uploads").unwrap();
        import_scanned(&mut cat, a, &[f("A/20260501_050000.wav")], &profile()).unwrap();
        import_scanned(&mut cat, b, &[f("A/20260501_070000.wav")], &profile()).unwrap();
        // as written before sources existed
        cat.conn.execute_batch("DELETE FROM source_recording; UPDATE import_batch SET source_id = NULL; DELETE FROM source;
                                UPDATE import_batch SET source = 'birdnet-live' WHERE root_id = 2;").unwrap();
        backfill(&cat.conn).unwrap();
        backfill(&cat.conn).unwrap();   // idempotent
        let s = list(&cat).unwrap();
        let got: Vec<(&str, &str, &str, i64)> = s.iter().map(|s| (s.name.as_str(), s.kind.as_str(), s.format.as_str(), s.recordings)).collect();
        assert_eq!(got, vec![("Moor", "folder", "profile", 1), (PHONES_ROOT, "phones", "birdnet-live", 1)]);
    }

    #[test]
    fn ensure_refines_kind_keeps_config() {
        let cat = Catalog::open_in_memory().unwrap();
        let r = cat.add_root("x", "managed", "m", "/x").unwrap();
        let id = ensure(&cat.conn, r, Kind::Folder, "birdnet-live", "x", Some(&serde_json::json!({ "path": "/a" }))).unwrap();
        assert_eq!(ensure(&cat.conn, r, Kind::Webdav, "birdnet-live", "x", None).unwrap(), id);
        let s = &list(&cat).unwrap()[0];
        assert_eq!((s.kind.as_str(), s.config.as_ref().unwrap()["path"].as_str()), ("webdav", Some("/a")));
    }

    #[test]
    fn filter_by_origin_and_last_import() {
        use crate::query::{Filter, facets};
        let mut cat = Catalog::open_in_memory().unwrap();
        let a = cat.add_root("Moor", "referenced", "m", "/disk/moor").unwrap();
        let b = cat.add_root("Heide", "referenced", "m", "/disk/heide").unwrap();
        import_scanned(&mut cat, a, &[f("A/20260501_050000.wav"), f("A/20260501_060000.wav")], &profile()).unwrap();
        import_scanned(&mut cat, b, &[f("B/20260502_050000.wav")], &profile()).unwrap();
        // a rescan without new files is not the last import
        import_scanned(&mut cat, a, &[f("A/20260501_050000.wav")], &profile()).unwrap();
        let all = facets(&cat, &Filter::default()).unwrap();
        let got: Vec<(&str, i64)> = all.sources.iter().map(|s| (s.name.as_str(), s.count)).collect();
        assert_eq!(got, vec![("Moor", 2), ("Heide", 1)]);
        let moor = all.sources[0].id;
        let f1 = facets(&cat, &Filter { source_ids: vec![moor], ..Default::default() }).unwrap();
        assert_eq!(f1.total, 2);
        assert_eq!(f1.sources.len(), 2, "own selection does not hide the other origins");
        let last = all.last_import.unwrap();
        assert_eq!((last.recordings, last.source_id, last.ids.len()), (1, Some(all.sources[1].id), 1));
        assert_eq!(facets(&cat, &Filter { import_ids: last.ids.clone(), ..Default::default() }).unwrap().total, 1);
        // two imports are two, however close together; batches of one call are one
        import_scanned(&mut cat, a, &[f("A/20260503_050000.wav")], &profile()).unwrap();
        import_scanned(&mut cat, a, &[f("A/20260504_050000.wav")], &profile()).unwrap();
        let last = facets(&cat, &Filter::default()).unwrap().last_import.unwrap();
        assert_eq!((last.recordings, last.ids.len(), last.source_id), (1, 1, Some(moor)));
        cat.conn.execute("UPDATE import_batch SET run_key = 'k' WHERE id IN (SELECT id FROM import_batch ORDER BY id DESC LIMIT 2)", []).unwrap();
        let last = facets(&cat, &Filter::default()).unwrap().last_import.unwrap();
        assert_eq!((last.recordings, last.ids.len(), last.source_id), (2, 2, Some(moor)));
        assert_eq!(list(&cat).unwrap()[0].last_import_recordings, 2, "the two batches of one call");
        // in the same millisecond: still two imports
        cat.conn.execute("UPDATE import_batch SET run_key = NULL, created_at = (SELECT MAX(created_at) FROM import_batch)", []).unwrap();
        assert_eq!(list(&cat).unwrap()[0].last_import_recordings, 1);
        cat.conn.execute("UPDATE import_batch SET run_key = 'k' WHERE id IN (SELECT id FROM import_batch ORDER BY id DESC LIMIT 2)", []).unwrap();
        // an empty rescan does not move the source's last import
        let before = list(&cat).unwrap()[0].last_import_ms;
        std::thread::sleep(std::time::Duration::from_millis(5));
        import_scanned(&mut cat, a, &[f("A/20260504_050000.wav")], &profile()).unwrap();
        assert_eq!((list(&cat).unwrap()[0].last_import_ms, list(&cat).unwrap()[0].last_import_recordings), (before, 2));
    }
}
