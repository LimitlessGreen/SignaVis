//! Own labels shared with the other people of a server project (opt-in per link; the server's side is
//! `server/coordinator/src/labels.rs`).
//!
//! `server_label` remembers for each label the number of its last change on the server and a stamp of what
//! it was here then. A label that has another stamp now was changed here and is sent; the server's news
//! come by number. If both changed the same label, the server's holds, and the user is told; an edit beats
//! a deletion on both sides.
//!
//! Ids of detections mean something else on every computer. A label that decides about a detection
//! names it by run, time and class; it is tied to the one here as soon as there is one ([`tie`]).

use crate::server::{Report, Step, read, stamp_of};
use crate::{Result, now_ms};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const PAGE: usize = 1000;
const CHUNK: usize = 500;
/// Sending can bring news (someone was faster) that lead to something to send again.
const ROUNDS: usize = 3;

/// A label without what only means something on one computer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    /// Id on the server.
    pub recording: i64,
    pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>,
    pub class: String, pub polarity: String, pub source: String, pub layer: Option<String>, pub annotator: Option<String>,
    /// The detection it accepted or rejected.
    pub det: Option<DetRef>,
    /// The editor's label, without its display name where the scientific name says the same: that is in everyone's own language.
    pub extra: Value,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DetRef { pub run: String, pub t0: f64, pub t1: f64, pub class: String }

/// A label as it is on the server; without `label` it was deleted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row { pub uid: String, pub rev: i64, pub created_at: i64, pub by: Option<String>, pub label: Option<Label> }

/// What a client did to a label it last knew as `base`; without `label` it was deleted.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change { pub uid: String, pub base: Option<i64>, pub created_at: i64, pub label: Option<Label> }

/// Taken as change `rev`, or refused because of `other`: a newer state of the label, or another one
/// about the same detection.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Answer { pub uid: String, pub rev: Option<i64>, pub other: Option<Row>, pub error: Option<String> }

const OWN: &str = "own";
const NO_DET: &str = "det:0";
/// What the editor measures in every label of a recording it opens. Each computer can do that itself, and
/// it says nothing about who changed a label.
const MEASURED: [&str; 2] = ["measure", "snr"];

fn neutral(mut extra: Value) -> Value {
    if extra.get("scientificName").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) { if let Some(o) = extra.as_object_mut() { o.remove("label"); } }
    if let Some(o) = extra.as_object_mut() { for k in MEASURED { o.remove(k); } }
    if let Some(id) = extra.pointer_mut("/adoptedFrom/id") { if id.as_str().is_some_and(|s| s.starts_with("det:")) { *id = NO_DET.into(); } }
    extra
}

/// Same for the same label, in whatever order the keys come back from the editor or the database.
fn stamp(l: &Label) -> String {
    fn write(v: &Value, out: &mut String) {
        match v {
            Value::Object(o) => {
                let mut keys: Vec<&String> = o.keys().collect();
                keys.sort_unstable();
                out.push('{');
                for k in keys { out.push_str(&Value::from(k.as_str()).to_string()); out.push(':'); write(&o[k], out); out.push(','); }
                out.push('}');
            }
            Value::Array(a) => { out.push('['); for v in a { write(v, out); out.push(','); } out.push(']'); }
            v => out.push_str(&v.to_string()),
        }
    }
    let mut extra = String::new();
    write(&l.extra, &mut extra);
    stamp_of(&(Label { extra: Value::Null, ..l.clone() }, extra))
}

/// The label object for this computer. `name`: what the species is called here.
/// Measurements it already has stay; what `neutral` left out comes from `name` and `det`.
fn local_extra(neutral: &Value, name: Option<&str>, det: Option<i64>) -> String {
    let mut x = neutral.clone();
    if x.get("label").is_none() {
        let name = name.or_else(|| x.get("scientificName").and_then(Value::as_str)).unwrap_or_default().to_string();
        x["label"] = name.into();
    }
    if let (Some(id), Some(d)) = (x.pointer_mut("/adoptedFrom/id"), det) { *id = format!("det:{d}").into(); }
    x.to_string()
}

struct Here { uid: String, created_at: i64, label: Label, stamp: String, rev: Option<i64>, sent: Option<String> }

/// Own labels on recordings of the link, all or one.
fn here(conn: &Connection, link: i64, uid: Option<&str>) -> Result<Vec<Here>> {
    let mut st = conn.prepare_cached(&format!(
        "SELECT l.uid, l.created_at, x.remote_id, l.t0, l.t1, l.f0, l.f1, l.class, l.polarity, l.source, l.layer, l.annotator, COALESCE(l.extra_json, '{{}}'),
                u.uid, d.t0, d.t1, d.class, s.rev, s.sent, s.det
         FROM label l JOIN label_set e ON e.id = l.label_set_id AND e.uid = '{OWN}' JOIN server_recording x ON x.recording_id = l.recording_id AND x.link_id = ?1
         LEFT JOIN detection d ON d.id = l.detection_id LEFT JOIN run u ON u.id = d.run_id LEFT JOIN server_label s ON s.link_id = ?1 AND s.uid = l.uid
         WHERE {}", if uid.is_some() { "l.uid = ?2" } else { "?2 IS NULL" }))?;
    let mut rows = st.query(params![link, uid])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        // A link lost here (the run was computed again) is not a change to the label.
        let det = match r.get::<_, Option<String>>(13)? {
            Some(run) => Some(DetRef { run, t0: r.get(14)?, t1: r.get(15)?, class: r.get(16)? }),
            None => r.get::<_, Option<String>>(19)?.and_then(|j| serde_json::from_str(&j).ok()),
        };
        let mut extra = serde_json::from_str::<Value>(&r.get::<_, String>(12)?).ok().filter(Value::is_object).unwrap_or_else(|| json!({}));
        if det.is_some() { if let Some(id) = extra.pointer_mut("/adoptedFrom/id").filter(|i| i.is_null()) { *id = NO_DET.into(); } }   // emptied with the link
        let label = Label { recording: r.get(2)?, t0: r.get(3)?, t1: r.get(4)?, f0: r.get(5)?, f1: r.get(6)?, class: r.get(7)?, polarity: r.get(8)?, source: r.get(9)?,
            layer: r.get(10)?, annotator: r.get(11)?, det, extra: neutral(extra) };
        out.push(Here { uid: r.get(0)?, created_at: r.get(1)?, stamp: stamp(&label), label, rev: r.get(17)?, sent: r.get(18)? });
    }
    Ok(out)
}

fn note(conn: &Connection, link: i64, uid: &str, recording: Option<i64>, rev: i64, sent: &str, det: Option<&DetRef>, waiting: Option<&Row>) -> Result<()> {
    conn.prepare_cached("INSERT OR REPLACE INTO server_label(link_id, uid, recording_id, rev, sent, det, waiting) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")?
        .execute(params![link, uid, recording, rev, sent, det.map(serde_json::to_string).transpose()?, waiting.map(serde_json::to_string).transpose()?])?;
    Ok(())
}

fn local_recording(conn: &Connection, link: i64, remote: i64) -> Result<Option<i64>> {
    Ok(conn.prepare_cached("SELECT recording_id FROM server_recording WHERE link_id = ?1 AND remote_id = ?2")?.query_row([link, remote], |r| r.get(0)).optional()?)
}

/// CROSS JOIN: SQLite keeps this order and starts from the recording's few detections. Otherwise it starts
/// from the run and reads all of its detections of the class, for every single label.
const FIND_DETECTION: &str = "SELECT d.id, d.run_id FROM detection d CROSS JOIN run u ON u.id = d.run_id
    WHERE d.recording_id = ?1 AND u.uid = ?2 AND d.t0 = ?3 AND d.t1 = ?4 AND d.class = ?5 LIMIT 1";

fn find_detection(conn: &Connection, recording: i64, d: &DetRef) -> Result<Option<(i64, i64)>> {
    Ok(conn.prepare_cached(FIND_DETECTION)?
        .query_row(params![recording, d.run, d.t0, d.t1, d.class], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
}

/// Review state of a detection that a label (stored already) decides about: an absent label is a rejection, also if
/// another label says otherwise.
fn review(conn: &Connection, detection: i64, polarity: &str) -> Result<()> {
    conn.prepare_cached("UPDATE detection SET review = CASE WHEN ?2 OR EXISTS (SELECT 1 FROM label WHERE detection_id = ?1 AND polarity = 'absent') THEN 'rejected' END WHERE id = ?1")?
        .execute(params![detection, polarity == "absent"])?;
    Ok(())
}

/// The detection a label rejects.
fn rejects(conn: &Connection, uid: &str) -> Result<Option<i64>> {
    Ok(conn.prepare_cached("SELECT detection_id FROM label WHERE uid = ?1 AND polarity = 'absent' AND detection_id IS NOT NULL")?.query_row([uid], |r| r.get(0)).optional()?)
}

/// Open again, if no label rejects it any more.
fn reopen(conn: &Connection, detection: i64) -> Result<()> {
    conn.prepare_cached("UPDATE detection SET review = NULL WHERE id = ?1 AND review = 'rejected' AND NOT EXISTS (SELECT 1 FROM label WHERE detection_id = ?1 AND polarity = 'absent')")?.execute([detection])?;
    Ok(())
}

/// Delete a label here; what it had rejected is open again.
fn delete(conn: &Connection, uid: &str) -> Result<()> {
    let was = rejects(conn, uid)?;
    conn.execute("DELETE FROM label WHERE uid = ?1", [uid])?;
    if let Some(d) = was { reopen(conn, d)?; }
    Ok(())
}

/// Take a state of a label from the server.
fn take(tx: &Transaction, link: i64, row: &Row, rep: &mut Report) -> Result<()> {
    let known: Option<(i64, String, bool)> = tx.prepare_cached("SELECT rev, sent, waiting IS NOT NULL FROM server_label WHERE link_id = ?1 AND uid = ?2")?
        .query_row(params![link, row.uid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
    if known.as_ref().is_some_and(|(rev, _, waiting)| *rev > row.rev || *rev == row.rev && !waiting) { return Ok(()); }
    let mine = here(tx, link, Some(&row.uid))?.pop();
    let sent = known.map(|k| k.1).unwrap_or_default();
    let changed_here = mine.as_ref().is_some_and(|m| m.stamp != sent);
    let Some(l) = &row.label else {
        if let Some(m) = mine {
            // edited here after it was deleted there: stays, and is sent again
            if changed_here { let r = local_recording(tx, link, m.label.recording)?; return note(tx, link, &row.uid, r, row.rev, "", m.label.det.as_ref(), None); }
            delete(tx, &row.uid)?;
            rep.labels_received += 1;
        }
        return note(tx, link, &row.uid, None, row.rev, "", None, None);
    };
    let l = &Label { extra: neutral(l.extra.clone()), ..l.clone() };
    let Some(recording) = local_recording(tx, link, l.recording)? else { return note(tx, link, &row.uid, None, row.rev, &sent, None, Some(row)); };
    let stamp = stamp(l);
    if mine.as_ref().is_none_or(|m| m.stamp != stamp) {
        if changed_here { rep.overruled += 1; }
        let (old, same_class, same_box): (Value, bool, bool) = tx.query_row("SELECT extra_json, class = ?2, recording_id = ?3 AND t0 = ?4 AND t1 = ?5 AND f0 IS ?6 AND f1 IS ?7 FROM label WHERE uid = ?1",
            params![row.uid, l.class, recording, l.t0, l.t1, l.f0, l.f1], |r| Ok((r.get::<_, Option<String>>(0)?, r.get(1)?, r.get(2)?))).optional()?
            .map(|(x, c, b)| (x.and_then(|x| serde_json::from_str(&x).ok()).unwrap_or_default(), c, b)).unwrap_or_default();
        let name = old.get("label").and_then(Value::as_str).filter(|_| same_class);
        let mut extra = l.extra.clone();
        if let (true, Some(o)) = (same_box, extra.as_object_mut()) { for k in MEASURED { if let Some(v) = old.get(k) { o.insert(k.into(), v.clone()); } } }
        let det = match &l.det { Some(d) => find_detection(tx, recording, d)?, None => None };
        let rejected = rejects(tx, &row.uid)?;
        tx.execute("INSERT OR IGNORE INTO label_set(uid, name, kind, created_at, updated_at) VALUES (?1, 'Mine', 'annotation', ?2, ?2)", params![OWN, now_ms()])?;
        tx.prepare_cached(
            "INSERT INTO label(uid, label_set_id, recording_id, t0, t1, f0, f1, class, polarity, source, run_id, detection_id, annotator, extra_json, layer, created_at, updated_at)
             VALUES (?1, (SELECT id FROM label_set WHERE uid = ?2), ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(uid) DO UPDATE SET label_set_id = excluded.label_set_id, recording_id = excluded.recording_id, t0 = excluded.t0, t1 = excluded.t1, f0 = excluded.f0, f1 = excluded.f1,
               class = excluded.class, polarity = excluded.polarity, source = excluded.source, run_id = excluded.run_id, detection_id = excluded.detection_id, annotator = excluded.annotator,
               extra_json = excluded.extra_json, layer = excluded.layer, updated_at = excluded.updated_at")?
            .execute(params![row.uid, OWN, recording, l.t0, l.t1, l.f0, l.f1, l.class, l.polarity, l.source, det.map(|d| d.1), det.map(|d| d.0), l.annotator,
                local_extra(&extra, name, det.map(|d| d.0)), l.layer, row.created_at, now_ms()])?;
        // it may have been about another one before
        if let Some(d) = rejected { reopen(tx, d)?; }
        if let Some((d, _)) = det { review(tx, d, &l.polarity)?; }
        rep.labels_received += 1;
    }
    note(tx, link, &row.uid, Some(recording), row.rev, &stamp, l.det.as_ref(), None)
}

/// Tie labels to their detections, which may have come after them or been computed again.
fn tie(tx: &Transaction, link: i64, rep: &mut Report) -> Result<()> {
    let loose: Vec<(String, i64, String, String, String)> = tx.prepare(
        "SELECT s.uid, l.recording_id, s.det, l.polarity, COALESCE(l.extra_json, '{}') FROM server_label s JOIN label l ON l.uid = s.uid WHERE s.link_id = ?1 AND s.det IS NOT NULL AND l.detection_id IS NULL")?
        .query_map([link], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?.collect::<std::result::Result<_, _>>()?;
    for (uid, recording, det, polarity, extra) in loose {
        let Ok(det) = serde_json::from_str(&det) else { continue };
        let Some((id, run)) = find_detection(tx, recording, &det)? else { continue };
        let extra: Value = serde_json::from_str(&extra).unwrap_or_else(|_| json!({}));
        tx.execute("UPDATE label SET detection_id = ?2, run_id = ?3, extra_json = ?4 WHERE uid = ?1", params![uid, id, run, local_extra(&extra, None, Some(id))])?;
        review(tx, id, &polarity)?;
        rep.labels_tied += 1;
    }
    Ok(())
}

/// Changes here that the server does not have, with the stamp each one was sent with.
fn changes(conn: &Connection, link: i64) -> Result<Vec<(Change, String)>> {
    let mut out: Vec<(Change, String)> = here(conn, link, None)?.into_iter().filter(|h| h.sent.as_deref() != Some(&h.stamp))
        .map(|h| (Change { uid: h.uid, base: h.rev, created_at: h.created_at, label: Some(h.label) }, h.stamp)).collect();
    // Rows of recordings removed here are gone with them: only a label deleted by itself is deleted there.
    let mut st = conn.prepare(&format!(
        "SELECT s.uid, s.rev FROM server_label s WHERE s.link_id = ?1 AND s.sent != '' AND s.waiting IS NULL
         AND NOT EXISTS (SELECT 1 FROM label l JOIN label_set e ON e.id = l.label_set_id AND e.uid = '{OWN}' JOIN server_recording x ON x.recording_id = l.recording_id AND x.link_id = ?1 WHERE l.uid = s.uid)"))?;
    for r in st.query_map([link], |r| Ok((r.get(0)?, r.get(1)?)))? {
        let (uid, rev) = r?;
        out.push((Change { uid, base: Some(rev), created_at: 0, label: None }, String::new()));
    }
    Ok(out)
}

/// The server's answer to one change.
fn settle(tx: &Transaction, link: i64, (change, stamp): &(Change, String), a: &Answer, rep: &mut Report) -> Result<()> {
    if let Some(rev) = a.rev {
        let (recording, det) = match &change.label { Some(l) => (local_recording(tx, link, l.recording)?, l.det.as_ref()), None => (None, None) };
        rep.labels_sent += 1;
        return note(tx, link, &a.uid, recording, rev, stamp, det, None);
    }
    let Some(other) = &a.other else { return Ok(()) };
    if other.uid != a.uid {
        // Someone else has decided about the same detection first: one label is enough.
        let mine = here(tx, link, Some(&a.uid))?.pop();
        let Some(mine) = mine.filter(|m| m.stamp == *stamp) else { return Ok(()) };   // changed again meanwhile: the next time
        if other.label.as_ref().is_some_and(|o| (&o.class, &o.polarity) != (&mine.label.class, &mine.label.polarity)) { rep.overruled += 1; }
        delete(tx, &a.uid)?;
        tx.execute("DELETE FROM server_label WHERE link_id = ?1 AND uid = ?2", params![link, a.uid])?;
        rep.labels_received += 1;
        take(tx, link, other, rep)?;
        // also if it had come before
        if let Some(l) = &other.label { if let Some(d) = tx.query_row("SELECT detection_id FROM label WHERE uid = ?1", [&other.uid], |r| r.get::<_, Option<i64>>(0)).optional()?.flatten() { review(tx, d, &l.polarity)?; } }
        return Ok(());
    }
    take(tx, link, other, rep)
}

/// Number and times of the own labels: other if one was added, changed or deleted. Not the latest time:
/// a clock can have gone back.
fn mark(conn: &Connection) -> Result<String> {
    Ok(conn.query_row(&format!("SELECT COUNT(*) || ':' || COALESCE(SUM(l.updated_at & 4294967295), 0) FROM label l JOIN label_set e ON e.id = l.label_set_id AND e.uid = '{OWN}'"), [], |r| r.get(0))?)
}

/// Exchange changes with the server, if the link shares labels. The catalog is locked for one page at a time.
pub(crate) fn exchange(s: &crate::server::Sync, rep: &mut Report, progress: &mut dyn FnMut(Step)) -> Result<()> {
    let link = s.link;
    let (project, on, mut after): (i64, bool, i64) = s.with(|c| Ok(c.conn.query_row("SELECT project, share_labels, labels_rev FROM server_link WHERE id = ?1", [link], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?))?;
    if !on { return Ok(()); }
    // Those whose recording was not here yet.
    s.with(|c| {
        let tx = c.conn.transaction()?;
        let waiting: Vec<String> = tx.prepare("SELECT waiting FROM server_label WHERE link_id = ?1 AND waiting IS NOT NULL")?.query_map([link], |r| r.get(0))?.collect::<std::result::Result<_, _>>()?;
        for w in waiting { take(&tx, link, &serde_json::from_str(&w)?, rep)?; }
        tx.commit()?;
        Ok(())
    })?;
    loop {
        if s.stopped() { rep.cancelled = true; return Ok(()); }
        let rows: Vec<Row> = read(s.remote.get(&format!("/projects/{project}/labels?limit={PAGE}&after={after}"))?)?;
        let Some(last) = rows.last() else { break };
        after = last.rev;
        s.with(|c| {
            let tx = c.conn.transaction()?;
            for r in &rows { take(&tx, link, r, rep)?; }
            tx.execute("UPDATE server_link SET labels_rev = ?2 WHERE id = ?1", [link, after])?;
            tx.commit()?;
            Ok(())
        })?;
        if rows.len() < PAGE { break; }
    }
    let mut refused: Option<String> = None;
    for _ in 0..ROUNDS {
        let (now, todo) = s.with(|c| {
            let now = mark(&c.conn)?;
            let seen: Option<String> = c.conn.query_row("SELECT labels_seen FROM server_link WHERE id = ?1", [link], |r| r.get(0))?;
            Ok((now.clone(), if seen.as_ref() == Some(&now) { vec![] } else { changes(&c.conn, link)? }))
        })?;
        if todo.is_empty() { s.with(|c| { c.conn.execute("UPDATE server_link SET labels_seen = ?2 WHERE id = ?1", params![link, now])?; Ok(()) })?; break; }
        refused = None;
        let mut errors = 0;
        for (i, part) in todo.chunks(CHUNK).enumerate() {
            if s.stopped() { rep.cancelled = true; return Ok(()); }
            if todo.len() > CHUNK { progress(Step { what: "labels", done: i * CHUNK, total: todo.len() }); }
            let answers: Vec<Answer> = read(s.remote.post(&format!("/projects/{project}/labels"), &json!({ "changes": part.iter().map(|p| &p.0).collect::<Vec<_>>() }))?)?;
            if answers.len() != part.len() { return Err("The server's answer is not understood.".into()); }
            s.with(|c| {
                let tx = c.conn.transaction()?;
                // Deleted again while it was sent, a label leaves the marks as they were before: compare once more.
                tx.execute("UPDATE server_link SET labels_seen = NULL WHERE id = ?1", [link])?;
                for (p, a) in part.iter().zip(&answers) {
                    if let Some(e) = &a.error { errors += 1; refused.get_or_insert_with(|| format!("“{}”: {e}", p.0.label.as_ref().map_or("", |l| &l.class))); continue; }
                    settle(&tx, link, p, a, rep)?;
                }
                tx.commit()?;
                Ok(())
            })?;
        }
        if errors > 0 && errors == todo.len() { break; }
    }
    if let Some(e) = refused { rep.notes.push(format!("Not every label could be shared: {e}")); }
    if rep.overruled > 0 {
        rep.notes.push(format!("{} label{} here had been decided or changed by someone else first; that holds", rep.overruled, if rep.overruled == 1 { "" } else { "s" }));
    }
    s.with(|c| { let tx = c.conn.transaction()?; tie(&tx, link, rep)?; tx.commit()?; Ok(()) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_label_is_the_same_label_on_another_computer() {
        let mine: Value = serde_json::from_str(r#"{"id":"a","label":"Waldkauz","scientificName":"Strix aluco","start":0.30000000000000004,"adoptedFrom":{"id":"det:12","setId":"run:x"}}"#).unwrap();
        let sent = neutral(mine);
        assert!(sent.get("label").is_none());
        let theirs = local_extra(&sent, None, Some(99));
        assert!(theirs.contains(r#""label":"Strix aluco""#) && theirs.contains("det:99"), "{theirs}");
        let named: Value = serde_json::from_str(&local_extra(&sent, Some("Tawny Owl"), None)).unwrap();
        assert_eq!((named["label"].as_str(), named["adoptedFrom"]["id"].as_str()), (Some("Tawny Owl"), Some(NO_DET)));
        let label = |extra| Label { recording: 1, t0: 0.0, t1: 1.0, f0: None, f1: None, class: "Strix aluco".into(), polarity: "present".into(), source: "manual".into(), layer: None, annotator: None, det: None, extra };
        assert_eq!(stamp(&label(neutral(serde_json::from_str(&theirs).unwrap()))), stamp(&label(sent.clone())));
        assert_eq!(stamp(&label(serde_json::from_str(r#"{"a":1,"b":[{"c":1,"d":2}]}"#).unwrap())), stamp(&label(serde_json::from_str(r#"{"b":[{"d":2,"c":1}],"a":1}"#).unwrap())));
        // the editor measures every label of a recording it opens: that is not a change
        let measured = json!({"id": "a", "scientificName": "Strix aluco", "start": 0.30000000000000004, "adoptedFrom": {"id": "det:12", "setId": "run:x"}, "snr": -2.6, "measure": {"v": 2, "fftSize": 512}});
        assert_eq!(neutral(measured), sent);
        // a name nobody can look up is part of the label; ids of other sets are left alone
        let free = json!({"label": "unknown trill", "adoptedFrom": {"id": "bn_1"}});
        assert_eq!(neutral(free.clone()), free);
    }

    /// With many labels this is the search that counts: 18 ms each instead of 0.05 with a million detections.
    #[test]
    fn a_detection_is_looked_up_by_its_recording() {
        let cat = crate::Catalog::open_in_memory().unwrap();
        let plan: Vec<String> = cat.conn.prepare(&format!("EXPLAIN QUERY PLAN {FIND_DETECTION}")).unwrap()
            .query_map(params![1, "r", 0.0, 3.0, "x"], |r| r.get(3)).unwrap().map(|r| r.unwrap()).collect();
        assert!(plan[0].contains("detection_recording"), "{plan:?}");
    }

    /// Numbers must come back from JSON as they went in, or labels would be sent back and forth for ever.
    #[test]
    fn numbers_survive_json() {
        let mut x = 0.123456789f64;
        for _ in 0..20_000 {
            x = (x * 997.13).fract() * 100.0 + 1e-9;
            let text = serde_json::to_string(&x).unwrap();
            assert_eq!(serde_json::from_str::<f64>(&text).unwrap(), x, "{text}");
            assert_eq!(serde_json::from_str::<Value>(&text).unwrap().as_f64(), Some(x), "{text}");
        }
    }
}
