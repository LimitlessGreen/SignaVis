//! Own labels of a project in the catalog (`label_set` / `label`).
//!
//! The editor hands over what changed about the labels of one recording and set; labels it does not
//! mention stay, for it may not have seen them yet (`put_labels`). The label object
//! itself travels in `extra_json` unchanged, so no app field is lost; the columns repeat what
//! filters and statistics need (time, band, class, presence, layer, origin).
//!
//! Recordings are matched by file path (through this machine's roots), XC number or URL.
//! A file outside every root gets a referenced root for its folder, so every label has a recording.

use crate::{new_uid, now_ms, Catalog, Result};
use rusqlite::{params, OptionalExtension, Transaction};
use std::path::Path;

/// Which recording a project entry is.
#[derive(Debug, Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecRef {
    /// 'file' | 'xc' | 'url' | 'sample'
    pub source: String,
    /// Absolute path of the audio file on this machine.
    pub abs_path: Option<String>,
    pub xc_id: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelRow {
    pub uid: String,
    pub t0: f64,
    pub t1: f64,
    pub f0: Option<f64>,
    pub f1: Option<f64>,
    pub class: String,
    /// 'present' | 'absent' | 'unsure'
    pub polarity: String,
    /// 'manual' | 'accepted' | 'agile'
    pub source: String,
    pub layer: Option<String>,
    pub annotator: Option<String>,
    pub run_id: Option<i64>,
    pub detection_id: Option<i64>,
    /// The app's label object as JSON.
    pub extra_json: String,
}

fn norm(p: &str) -> String { p.replace('\\', "/").trim_end_matches('/').to_string() }

/// Recording id of `r`, if the catalog knows it (nothing is created).
pub fn find_recording(cat: &Catalog, r: &RecRef, machine: &str) -> Result<Option<i64>> {
    find_in(&cat.conn, r, machine)
}

fn find_in(conn: &rusqlite::Connection, r: &RecRef, machine: &str) -> Result<Option<i64>> {
    if let Some(id) = find_path(conn, r, machine)? { return Ok(Some(id)); }
    // also with a path: an XC recording labelled before its audio was saved into the folder
    find_remote(conn, r)
}

/// By the file on disk.
fn find_path(conn: &rusqlite::Connection, r: &RecRef, machine: &str) -> Result<Option<i64>> {
    if let Some(p) = r.abs_path.as_deref().filter(|p| !p.is_empty()) {
        let p = norm(p);
        let mut st = conn.prepare("SELECT root_id, path FROM root_location WHERE machine = ?1")?;
        let locs: Vec<(i64, String)> = st.query_map([machine], |x| Ok((x.get(0)?, x.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
        // longest root first: a root nested in another wins
        let mut locs: Vec<(i64, String)> = locs.into_iter().map(|(id, b)| (id, norm(&b))).collect();
        locs.sort_by_key(|(_, b)| std::cmp::Reverse(b.len()));
        for (root, base) in &locs {
            let Some(rel) = p.strip_prefix(base.as_str()).and_then(|x| x.strip_prefix('/')) else { continue };
            let id = conn.query_row(
                "SELECT r.id FROM recording r JOIN asset a ON a.id = r.asset_id WHERE a.root_id = ?1 AND a.rel_path = ?2",
                params![root, rel], |x| x.get::<_, i64>(0)).optional()?;
            if id.is_some() { return Ok(id); }
        }
    }
    Ok(None)
}

/// By XC number or URL, among recordings without a file.
fn find_remote(conn: &rusqlite::Connection, r: &RecRef) -> Result<Option<i64>> {
    let has_path = r.abs_path.as_deref().is_some_and(|p| !p.is_empty());
    if let Some(xc) = r.xc_id.as_deref().filter(|x| !x.is_empty()) {
        return Ok(conn.query_row("SELECT id FROM recording WHERE xc_id = ?1 AND asset_id IS NULL ORDER BY id LIMIT 1",
            [xc], |x| x.get(0)).optional()?);
    }
    if has_path { return Ok(None); }
    if let Some(u) = r.url.as_deref().filter(|x| !x.is_empty()) {
        return Ok(conn.query_row("SELECT id FROM recording WHERE url = ?1 AND asset_id IS NULL ORDER BY id LIMIT 1",
            [u], |x| x.get(0)).optional()?);
    }
    Ok(None)
}

/// Recording id of `r`, created when missing. None: nothing to identify it by, or the file is gone.
pub(crate) fn ensure_in(tx: &Transaction, r: &RecRef, machine: &str) -> Result<Option<i64>> {
    if let Some(id) = find_path(tx, r, machine)? { return Ok(Some(id)); }
    let remote = find_remote(tx, r)?;
    if let Some(p) = r.abs_path.as_deref().filter(|p| !p.is_empty()) {
        let path = Path::new(p);
        let Ok(meta) = std::fs::metadata(path) else { return Ok(remote) };
        let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else { return Ok(remote) };
        let dir = norm(&dir.to_string_lossy());
        let root_id = loose_root(tx, &dir, machine)?;
        let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64).unwrap_or(0);
        tx.execute("INSERT OR IGNORE INTO asset(uid, root_id, rel_path, size, mtime) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![new_uid(), root_id, name.to_string_lossy(), meta.len() as i64, mtime])?;
        let asset: i64 = tx.query_row("SELECT id FROM asset WHERE root_id = ?1 AND rel_path = ?2",
            params![root_id, name.to_string_lossy()], |x| x.get(0))?;
        if let Some(id) = remote {   // its audio is a file now: same recording, labels and runs stay on it
            tx.execute("UPDATE recording SET asset_id = ?2 WHERE id = ?1", params![id, asset])?;
            return Ok(Some(id));
        }
        tx.execute("INSERT INTO recording(uid, asset_id, source) VALUES (?1, ?2, 'file')", params![new_uid(), asset])?;
        return Ok(Some(tx.last_insert_rowid()));
    }
    if remote.is_some() { return Ok(remote); }
    let src = if r.source == "xc" { "xc" } else if r.source == "sample" { "sample" } else { "url" };
    if r.xc_id.as_deref().is_some_and(|x| !x.is_empty()) || r.url.as_deref().is_some_and(|x| !x.is_empty()) {
        tx.execute("INSERT INTO recording(uid, source, xc_id, url) VALUES (?1, ?2, ?3, ?4)",
            params![new_uid(), src, r.xc_id.as_deref().filter(|x| !x.is_empty()), r.url.as_deref().filter(|x| !x.is_empty())])?;
        return Ok(Some(tx.last_insert_rowid()));
    }
    Ok(None)
}

/// Referenced root for files labelled outside every catalog root (one per folder).
fn loose_root(tx: &Transaction, dir: &str, machine: &str) -> Result<i64> {
    let found: Option<i64> = tx.query_row(
        "SELECT root_id FROM root_location WHERE machine = ?1 AND path = ?2", params![machine, dir], |x| x.get(0)).optional()?;
    if let Some(id) = found { return Ok(id); }
    let base = format!("Files {}", dir.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(dir));
    let mut name = base.clone();
    let mut n = 2;
    while tx.query_row("SELECT 1 FROM root WHERE name = ?1", [&name], |_| Ok(())).optional()?.is_some() {
        name = format!("{base} ({n})");
        n += 1;
    }
    tx.execute("INSERT INTO root(uid, name, kind) VALUES (?1, ?2, 'referenced')", params![new_uid(), name])?;
    let id = tx.last_insert_rowid();
    tx.execute("INSERT INTO root_location(root_id, machine, path) VALUES (?1, ?2, ?3)", params![id, machine, dir])?;
    Ok(id)
}

fn ensure_set(tx: &Transaction, uid: &str, name: &str) -> Result<i64> {
    let now = now_ms();
    tx.execute("INSERT INTO label_set(uid, name, kind, created_at, updated_at) VALUES (?1, ?2, 'annotation', ?3, ?3)
                ON CONFLICT(uid) DO UPDATE SET name = excluded.name", params![uid, name, now])?;
    Ok(tx.query_row("SELECT id FROM label_set WHERE uid = ?1", [uid], |x| x.get(0))?)
}

/// What changed about one recording's labels of one set.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutItem {
    pub rec: RecRef,
    /// New and changed ones.
    pub labels: Vec<LabelRow>,
    /// Uids of those deleted.
    #[serde(default)]
    pub remove: Vec<String>,
}

/// Write the changes to the labels of set `set_uid` on each item's recording (one transaction for all).
/// Returns per item whether it was stored (false: recording could not be identified – the app
/// keeps those labels in the project file).
pub fn put_labels(cat: &mut Catalog, set_uid: &str, set_name: &str, items: &[PutItem], machine: &str) -> Result<Vec<bool>> {
    let tx = cat.conn.transaction()?;
    let set_id = ensure_set(&tx, set_uid, set_name)?;
    let now = now_ms();
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let Some(rec) = ensure_in(&tx, &it.rec, machine)? else { out.push(false); continue };
        // Only here: a label moved to another recording is written there, maybe before this one.
        for u in &it.remove { tx.execute("DELETE FROM label WHERE uid = ?1 AND label_set_id = ?2 AND recording_id = ?3", params![u, set_id, rec])?; }
        let mut ins = tx.prepare(
            "INSERT INTO label(uid, label_set_id, recording_id, t0, t1, f0, f1, class, polarity, source, run_id, detection_id,
                               annotator, extra_json, layer, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(uid) DO UPDATE SET label_set_id = excluded.label_set_id, recording_id = excluded.recording_id,
               t0 = excluded.t0, t1 = excluded.t1, f0 = excluded.f0, f1 = excluded.f1, class = excluded.class,
               polarity = excluded.polarity, source = excluded.source, run_id = excluded.run_id,
               detection_id = excluded.detection_id, annotator = excluded.annotator, extra_json = excluded.extra_json,
               layer = excluded.layer, updated_at = excluded.updated_at")?;
        for l in &it.labels {
            // an accepted detection names its run, also when the app only knows the detection
            let run_id = match (l.run_id, l.detection_id) {
                (None, Some(d)) => tx.query_row("SELECT run_id FROM detection WHERE id = ?1", [d], |x| x.get(0)).optional()?,
                (r, _) => r,
            };
            let detection_id = match l.detection_id {
                Some(d) if tx.query_row("SELECT 1 FROM detection WHERE id = ?1 AND recording_id = ?2", params![d, rec], |_| Ok(())).optional()?.is_some() => Some(d),
                _ => None,
            };
            let polarity = match l.polarity.as_str() { "absent" | "unsure" => l.polarity.as_str(), _ => "present" };
            ins.execute(params![l.uid, set_id, rec, l.t0, l.t1, l.f0, l.f1, l.class, polarity, l.source,
                run_id, detection_id, l.annotator, l.extra_json, l.layer, now, now])?;
        }
        out.push(true);
    }
    tx.execute("UPDATE label_set SET updated_at = ?1 WHERE id = ?2", params![now, set_id])?;
    tx.commit()?;
    Ok(out)
}

/// Add labels to recordings given by catalog id (Review space: accepted / absent labels), one transaction.
pub fn add_labels(cat: &mut Catalog, set_uid: &str, set_name: &str, items: &[(i64, LabelRow)]) -> Result<usize> {
    apply_review(cat, set_uid, set_name, &[], items, &[])?;
    Ok(items.len())
}

/// One Review decision (or its undo): labels to delete, labels to add, review states. All or nothing.
pub fn apply_review(cat: &mut Catalog, set_uid: &str, set_name: &str, remove: &[String], add: &[(i64, LabelRow)],
    reviews: &[(i64, Option<String>)]) -> Result<()> {
    let tx = cat.conn.transaction()?;
    remove_in(&tx, remove)?;
    if !add.is_empty() { add_in(&tx, set_uid, set_name, add)?; }
    crate::detections::set_reviews_in(&tx, reviews)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn add_in(tx: &Transaction, set_uid: &str, set_name: &str, items: &[(i64, LabelRow)]) -> Result<()> {
    let set_id = ensure_set(tx, set_uid, set_name)?;
    let now = now_ms();
    let mut ins = tx.prepare(
        "INSERT INTO label(uid, label_set_id, recording_id, t0, t1, f0, f1, class, polarity, source, run_id, detection_id,
                           annotator, extra_json, layer, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                 COALESCE(?11, (SELECT run_id FROM detection WHERE id = ?12)), (SELECT id FROM detection WHERE id = ?12),
                 ?13, ?14, ?15, ?16, ?16)")?;
    for (rec, l) in items {
        let polarity = match l.polarity.as_str() { "absent" | "unsure" => l.polarity.as_str(), _ => "present" };
        ins.execute(params![l.uid, set_id, rec, l.t0, l.t1, l.f0, l.f1, l.class, polarity, l.source,
            l.run_id, l.detection_id, l.annotator, l.extra_json, l.layer, now])?;
    }
    Ok(())
}

/// Labels (any set) that point at these detections, with their recording id.
pub fn for_detections(cat: &Catalog, ids: &[i64]) -> Result<Vec<(i64, LabelRow)>> {
    let mut st = cat.conn.prepare(
        "SELECT recording_id, uid, t0, t1, f0, f1, class, polarity, source, layer, annotator, run_id, detection_id, COALESCE(extra_json, '{}')
         FROM label WHERE detection_id = ?1")?;
    let mut out = Vec::new();
    for id in ids {
        let rows = st.query_map([id], |x| Ok((x.get(0)?, LabelRow {
            uid: x.get(1)?, t0: x.get(2)?, t1: x.get(3)?, f0: x.get(4)?, f1: x.get(5)?, class: x.get(6)?, polarity: x.get(7)?,
            source: x.get(8)?, layer: x.get(9)?, annotator: x.get(10)?, run_id: x.get(11)?, detection_id: x.get(12)?, extra_json: x.get(13)?,
        })))?;
        for r in rows { out.push(r?); }
    }
    Ok(out)
}

/// What tells labels apart when a table is imported once more.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelKey { pub recording_id: i64, pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>, pub class: String, pub polarity: String }

/// Every label of these recordings (any set), points in time and "not here" included.
pub fn keys(cat: &Catalog, recordings: &[i64]) -> Result<Vec<LabelKey>> {
    let mut st = cat.conn.prepare("SELECT recording_id, t0, t1, f0, f1, class, polarity FROM label WHERE recording_id = ?1 ORDER BY t0, id")?;
    let mut out = Vec::new();
    for id in recordings {
        for k in st.query_map([id], |x| Ok(LabelKey { recording_id: x.get(0)?, t0: x.get(1)?, t1: x.get(2)?, f0: x.get(3)?, f1: x.get(4)?, class: x.get(5)?, polarity: x.get(6)? }))? { out.push(k?); }
    }
    Ok(out)
}

/// Delete labels by uid.
pub fn remove_labels(cat: &mut Catalog, uids: &[String]) -> Result<usize> {
    let tx = cat.conn.transaction()?;
    let n = remove_in(&tx, uids)?;
    tx.commit()?;
    Ok(n)
}

fn remove_in(tx: &Transaction, uids: &[String]) -> Result<usize> {
    let mut n = 0;
    let mut st = tx.prepare("DELETE FROM label WHERE uid = ?1")?;
    for u in uids { n += st.execute([u])?; }
    Ok(n)
}

/// Labels of set `set_uid` for each recording reference (empty for unknown recordings), in creation order.
pub fn get_labels(cat: &Catalog, set_uid: &str, recs: &[RecRef], machine: &str) -> Result<Vec<Vec<LabelRow>>> {
    let set_id: Option<i64> = cat.conn.query_row("SELECT id FROM label_set WHERE uid = ?1", [set_uid], |x| x.get(0)).optional()?;
    let mut st = cat.conn.prepare(
        "SELECT uid, t0, t1, f0, f1, class, polarity, source, layer, annotator, run_id, detection_id, COALESCE(extra_json, '{}')
         FROM label WHERE label_set_id = ?1 AND recording_id = ?2 ORDER BY created_at, id")?;
    let mut out = Vec::with_capacity(recs.len());
    for r in recs {
        let (Some(set), Some(rec)) = (set_id, find_recording(cat, r, machine)?) else { out.push(Vec::new()); continue };
        let rows = st.query_map(params![set, rec], |x| Ok(LabelRow {
            uid: x.get(0)?, t0: x.get(1)?, t1: x.get(2)?, f0: x.get(3)?, f1: x.get(4)?, class: x.get(5)?,
            polarity: x.get(6)?, source: x.get(7)?, layer: x.get(8)?, annotator: x.get(9)?,
            run_id: x.get(10)?, detection_id: x.get(11)?, extra_json: x.get(12)?,
        }))?.collect::<std::result::Result<Vec<_>, _>>()?;
        out.push(rows);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(uid: &str, t0: f64, class: &str) -> LabelRow {
        LabelRow { uid: uid.into(), t0, t1: t0 + 1.0, f0: None, f1: Some(8000.0), class: class.into(), polarity: "present".into(),
            source: "manual".into(), layer: Some("default".into()), annotator: None, run_id: None, detection_id: None,
            extra_json: format!("{{\"id\":\"{uid}\"}}") }
    }

    fn tmp_file(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("aw-labels-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.wav");
        std::fs::write(&p, b"RIFF").unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn put_get_round_trip_and_replace() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let rec = RecRef { source: "file".into(), abs_path: Some(tmp_file("rt")), ..Default::default() };
        let item = |labels, remove: &[&str]| PutItem { rec: rec.clone(), labels, remove: remove.iter().map(|s| s.to_string()).collect() };
        assert_eq!(put_labels(&mut cat, "own", "Mine", &[item(vec![row("a", 0.0, "Strix aluco"), row("b", 2.0, "Turdus merula")], &[])], "m").unwrap(), vec![true]);
        let got = get_labels(&cat, "own", &[rec.clone()], "m").unwrap();
        assert_eq!(got[0].iter().map(|l| l.uid.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
        assert_eq!(got[0][0], row("a", 0.0, "Strix aluco"));
        // a change to one label leaves the other and keeps the creation time
        let created: i64 = cat.conn.query_row("SELECT created_at FROM label WHERE uid = 'a'", [], |x| x.get(0)).unwrap();
        put_labels(&mut cat, "own", "Mine", &[item(vec![row("a", 0.5, "Strix aluco")], &[])], "m").unwrap();
        let got = get_labels(&cat, "own", &[rec.clone()], "m").unwrap();
        assert_eq!(got[0].iter().map(|l| (l.uid.as_str(), l.t0)).collect::<Vec<_>>(), [("a", 0.5), ("b", 2.0)]);
        let again: i64 = cat.conn.query_row("SELECT created_at FROM label WHERE uid = 'a'", [], |x| x.get(0)).unwrap();
        assert_eq!(created, again);
        // the same call twice is a no-op (migration can run again)
        put_labels(&mut cat, "own", "Mine", &[item(vec![row("a", 0.5, "Strix aluco")], &["b"])], "m").unwrap();
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM label").unwrap(), 1);
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM recording").unwrap(), 1);
    }

    #[test]
    fn add_and_remove_by_recording_id() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let rec = RecRef { source: "xc".into(), xc_id: Some("XC9".into()), ..Default::default() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: rec.clone(), labels: vec![row("a", 0.0, "x")], remove: vec![] }], "m").unwrap();
        let id = find_recording(&cat, &rec, "m").unwrap().unwrap();
        add_labels(&mut cat, "own", "Mine", &[(id, row("b", 1.0, "y"))]).unwrap();
        assert_eq!(get_labels(&cat, "own", &[rec.clone()], "m").unwrap()[0].len(), 2);
        assert!(for_detections(&cat, &[1]).unwrap().is_empty());
        // points and "not here" are labels too: an imported table must find them again
        add_labels(&mut cat, "other", "Other", &[(id, LabelRow { t1: 4.0, polarity: "absent".into(), ..row("c", 4.0, "z") })]).unwrap();
        assert_eq!(keys(&cat, &[id, 99]).unwrap().iter().map(|k| (k.recording_id, k.t0, k.class.as_str(), k.polarity.as_str())).collect::<Vec<_>>(),
            [(id, 0.0, "x", "present"), (id, 1.0, "y", "present"), (id, 4.0, "z", "absent")]);
        assert!(keys(&cat, &[id]).unwrap().iter().all(|k| (k.f0, k.f1) == (None, Some(8000.0))));
        assert_eq!(remove_labels(&mut cat, &["b".into(), "zz".into()]).unwrap(), 1);
        assert_eq!(get_labels(&cat, "own", &[rec], "m").unwrap()[0].len(), 1);
    }

    #[test]
    fn other_sets_stay() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let rec = RecRef { source: "xc".into(), xc_id: Some("XC1".into()), ..Default::default() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: rec.clone(), labels: vec![row("a", 0.0, "x")], remove: vec![] }], "m").unwrap();
        put_labels(&mut cat, "other", "Other", &[PutItem { rec: rec.clone(), labels: vec![row("b", 0.0, "y")], remove: vec![] }], "m").unwrap();
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: rec.clone(), labels: vec![], remove: vec!["a".into(), "b".into()] }], "m").unwrap();
        assert!(get_labels(&cat, "own", &[rec.clone()], "m").unwrap()[0].is_empty());
        assert_eq!(get_labels(&cat, "other", &[rec], "m").unwrap()[0].len(), 1);
    }

    #[test]
    fn existing_catalog_recording_is_used_and_unknown_stays_out() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let file = tmp_file("cat");
        let dir = norm(&Path::new(&file).parent().unwrap().to_string_lossy());
        let root = cat.add_root("Drive", "referenced", "m", &dir).unwrap();
        cat.conn.execute("INSERT INTO asset(uid, root_id, rel_path, size, mtime) VALUES ('as', ?1, 'a.wav', 4, 0)", [root]).unwrap();
        cat.conn.execute("INSERT INTO recording(uid, asset_id, source) VALUES ('r', 1, 'file')", []).unwrap();
        let rec = RecRef { source: "file".into(), abs_path: Some(file), ..Default::default() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec, labels: vec![row("a", 0.0, "x")], remove: vec![] }], "m").unwrap();
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM recording").unwrap(), 1);
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM root").unwrap(), 1);
        // a missing file or an entry without anything to match is not stored
        let gone = RecRef { source: "file".into(), abs_path: Some("/nowhere/x.wav".into()), ..Default::default() };
        let blank = RecRef { source: "file".into(), ..Default::default() };
        let r = put_labels(&mut cat, "own", "Mine", &[PutItem { rec: gone, labels: vec![row("g", 0.0, "x")], remove: vec![] },
            PutItem { rec: blank, labels: vec![row("h", 0.0, "x")], remove: vec![] }], "m").unwrap();
        assert_eq!(r, vec![false, false]);
    }

    #[test]
    fn loose_files_get_one_root_per_folder() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let rec = RecRef { source: "file".into(), abs_path: Some(tmp_file("loose")), ..Default::default() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: rec.clone(), labels: vec![row("a", 0.0, "x")], remove: vec![] }], "m").unwrap();
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec, labels: vec![row("a", 0.0, "x"), row("b", 1.0, "x")], remove: vec![] }], "m").unwrap();
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM root").unwrap(), 1);
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM label").unwrap(), 2);
    }

    #[test]
    fn xc_recording_keeps_its_labels_when_the_audio_becomes_a_file() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let remote = RecRef { source: "xc".into(), xc_id: Some("XC5".into()), ..Default::default() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: remote.clone(), labels: vec![row("a", 0.0, "x")], remove: vec![] }], "m").unwrap();
        let local = RecRef { abs_path: Some(tmp_file("xc")), ..remote };
        assert_eq!(get_labels(&cat, "own", &[local.clone()], "m").unwrap()[0].len(), 1);
        // the next save ties the file to the same recording
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: local.clone(), labels: vec![row("a", 0.0, "x"), row("b", 1.0, "x")], remove: vec![] }], "m").unwrap();
        assert_eq!(get_labels(&cat, "own", &[local], "m").unwrap()[0].len(), 2);
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM recording WHERE asset_id IS NOT NULL").unwrap(), 1);
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM recording").unwrap(), 1);
    }

    #[test]
    fn a_review_decision_is_all_or_nothing() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let rec = RecRef { source: "xc".into(), xc_id: Some("XC1".into()), ..Default::default() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: rec.clone(), labels: vec![row("a", 0.0, "x")], remove: vec![] }], "m").unwrap();
        // the new label names a recording that does not exist: the old one must stay
        assert!(apply_review(&mut cat, "own", "Mine", &["a".into()], &[(999, row("b", 0.0, "x"))], &[]).is_err());
        assert_eq!(get_labels(&cat, "own", &[rec], "m").unwrap()[0][0].uid, "a");
    }
}
