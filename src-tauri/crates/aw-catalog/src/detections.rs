//! Detections of runs as the editor's suggestions (Lite 2.0, phase 4 step 4).
//!
//! The editor shows, per recording, the detections of the newest run that covered it
//! (BirdNET in the editor, "Run on view", imported tables, migrated project sets). Review states
//! (rejected / unsure) are stored on the detection; "accepted" is a label pointing at it.

use crate::labels::{ensure_in, find_recording, RecRef};
use crate::runs::{drop_detections, ensure_run, last_detection_id, mark_covered, RunSpec};
use crate::{now_ms, Catalog, Result};
use rusqlite::{params, OptionalExtension};

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetIn {
    pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>, pub class: String, pub score: f64,
    #[serde(default)]
    pub review: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetOut {
    pub id: i64, pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>, pub class: String, pub score: f64,
    pub review: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecRun {
    pub run_uid: String, pub kind: String, pub model: String, pub params_json: Option<String>, pub created_at: i64,
    pub dets: Vec<DetOut>,
}

fn review_ok(r: Option<&str>) -> Option<&str> { r.filter(|x| matches!(*x, "rejected" | "unsure")) }

/// Store one recording's results of a run (replacing earlier ones of the same run) and mark it covered.
/// Returns the run uid and the new detection ids in input order; None if the recording cannot be identified.
pub fn store_run(cat: &mut Catalog, spec: &RunSpec, rec: &RecRef, dets: &[DetIn], machine: &str) -> Result<Option<(String, Vec<i64>)>> {
    let run_id = ensure_run(cat, spec)?;
    let tx = cat.conn.transaction()?;
    let Some(rec_id) = ensure_in(&tx, rec, machine)? else { return Ok(None) };
    let last = last_detection_id(&tx)?;
    let mut ids = Vec::with_capacity(dets.len());
    {
        let mut ins = tx.prepare_cached(
            "INSERT INTO detection(run_id, recording_id, t0, t1, f0, f1, class, score, review) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)")?;
        for d in dets {
            ins.execute(params![run_id, rec_id, d.t0, d.t1, d.f0, d.f1, d.class, d.score, review_ok(d.review.as_deref())])?;
            ids.push(tx.last_insert_rowid());
        }
    }
    drop_detections(&tx, run_id, rec_id, last)?;
    mark_covered(&tx, run_id, rec_id)?;
    tx.execute("UPDATE run SET finished_at = ?1 WHERE id = ?2", params![now_ms(), run_id])?;
    tx.commit()?;
    let uid: String = cat.conn.query_row("SELECT uid FROM run WHERE id = ?1", [run_id], |x| x.get(0))?;
    Ok(Some((uid, ids)))
}

/// Per recording reference: the newest run that covered it, with its detections (None: no run / unknown recording).
/// Detectors and templates (kind 'detector') only when no species model covered it: they must not hide its suggestions.
pub fn recording_runs(cat: &Catalog, recs: &[RecRef], machine: &str) -> Result<Vec<Option<RecRun>>> {
    let mut run_st = cat.conn.prepare(
        "SELECT r.id, r.uid, r.kind, r.model, r.params_json, r.created_at FROM run r
         JOIN run_coverage c ON c.run_id = r.id WHERE c.recording_id = ?1
         ORDER BY r.kind = 'detector', COALESCE(c.done_at, r.finished_at, r.created_at) DESC, r.id DESC LIMIT 1")?;
    let mut det_st = cat.conn.prepare(
        "SELECT id, t0, t1, f0, f1, class, score, review FROM detection WHERE run_id = ?1 AND recording_id = ?2 ORDER BY t0, score DESC")?;
    let mut out = Vec::with_capacity(recs.len());
    for r in recs {
        let Some(rec) = find_recording(cat, r, machine)? else { out.push(None); continue };
        let run = run_st.query_row([rec], |x| Ok((x.get::<_, i64>(0)?, x.get::<_, String>(1)?, x.get::<_, String>(2)?,
            x.get::<_, String>(3)?, x.get::<_, Option<String>>(4)?, x.get::<_, i64>(5)?))).optional()?;
        let Some((run_id, run_uid, kind, model, params_json, created_at)) = run else { out.push(None); continue };
        let dets = det_st.query_map(params![run_id, rec], |x| Ok(DetOut {
            id: x.get(0)?, t0: x.get(1)?, t1: x.get(2)?, f0: x.get(3)?, f1: x.get(4)?, class: x.get(5)?, score: x.get(6)?, review: x.get(7)?,
        }))?.collect::<std::result::Result<Vec<_>, _>>()?;
        out.push(Some(RecRun { run_uid, kind, model, params_json, created_at, dets }));
    }
    Ok(out)
}

/// Set review states (None / "open" clears). Unknown ids are skipped.
pub fn set_reviews(cat: &mut Catalog, changes: &[(i64, Option<String>)]) -> Result<usize> {
    let tx = cat.conn.transaction()?;
    let n = set_reviews_in(&tx, changes)?;
    tx.commit()?;
    Ok(n)
}

pub(crate) fn set_reviews_in(tx: &rusqlite::Connection, changes: &[(i64, Option<String>)]) -> Result<usize> {
    let mut n = 0;
    let mut st = tx.prepare_cached("UPDATE detection SET review = ?2 WHERE id = ?1")?;
    for (id, r) in changes { n += st.execute(params![id, review_ok(r.as_deref())])?; }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::labels::{get_labels, put_labels, LabelRow, PutItem};

    fn spec(p: &str) -> RunSpec { RunSpec { kind: "inference".into(), model: "BirdNET web v3.0".into(), model_version: None, params_json: p.into() } }
    fn det(t0: f64, class: &str, score: f64) -> DetIn { DetIn { t0, t1: t0 + 3.0, f0: None, f1: None, class: class.into(), score, review: None } }
    fn xc(n: &str) -> RecRef { RecRef { source: "xc".into(), xc_id: Some(n.into()), ..Default::default() } }

    #[test]
    fn store_read_review_and_newest_run_wins() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let (uid, ids) = store_run(&mut cat, &spec("{\"c\":0.25}"), &xc("XC1"),
            &[det(0.0, "Strix aluco", 0.9), DetIn { review: Some("rejected".into()), ..det(3.0, "Turdus merula", 0.4) }], "m").unwrap().unwrap();
        assert_eq!(ids.len(), 2);
        let got = recording_runs(&cat, &[xc("XC1"), xc("XC2")], "m").unwrap();
        let r = got[0].as_ref().unwrap();
        assert_eq!(r.run_uid, uid);
        assert_eq!(r.dets.iter().map(|d| d.review.clone()).collect::<Vec<_>>(), vec![None, Some("rejected".into())]);
        assert!(got[1].is_none());

        assert_eq!(set_reviews(&mut cat, &[(ids[0], Some("unsure".into())), (ids[1], None), (999, Some("unsure".into()))]).unwrap(), 2);
        let r = recording_runs(&cat, &[xc("XC1")], "m").unwrap()[0].clone().unwrap();
        assert_eq!(r.dets.iter().map(|d| d.review.clone()).collect::<Vec<_>>(), vec![Some("unsure".into()), None]);

        // a later run on the same recording is what the editor shows
        std::thread::sleep(std::time::Duration::from_millis(3));
        let (uid2, _) = store_run(&mut cat, &spec("{\"c\":0.5}"), &xc("XC1"), &[det(0.0, "Strix aluco", 0.9)], "m").unwrap().unwrap();
        assert_ne!(uid, uid2);
        assert_eq!(recording_runs(&cat, &[xc("XC1")], "m").unwrap()[0].as_ref().unwrap().run_uid, uid2);

        // a detector run later does not take the place of a species model
        std::thread::sleep(std::time::Duration::from_millis(3));
        let boat = RunSpec { kind: "detector".into(), model: "Energy detector: Boat".into(), ..spec("{}") };
        store_run(&mut cat, &boat, &xc("XC1"), &[], "m").unwrap();
        assert_eq!(recording_runs(&cat, &[xc("XC1")], "m").unwrap()[0].as_ref().unwrap().run_uid, uid2);
        store_run(&mut cat, &boat, &xc("XC9"), &[det(1.0, "Boat", 0.9)], "m").unwrap();
        assert_eq!(recording_runs(&cat, &[xc("XC9")], "m").unwrap()[0].as_ref().unwrap().kind, "detector", "alone it shows");

        // the first run going on with another recording does not bring its old results back here
        std::thread::sleep(std::time::Duration::from_millis(3));
        store_run(&mut cat, &spec("{\"c\":0.25}"), &xc("XC2"), &[det(0.0, "Strix aluco", 0.9)], "m").unwrap();
        assert_eq!(recording_runs(&cat, &[xc("XC1")], "m").unwrap()[0].as_ref().unwrap().run_uid, uid2);
    }

    #[test]
    fn accepted_label_names_run_and_rerun_unlinks_it() {
        let mut cat = Catalog::open_in_memory().unwrap();
        let (_, ids) = store_run(&mut cat, &spec("{}"), &xc("XC1"), &[det(0.0, "Strix aluco", 0.9)], "m").unwrap().unwrap();
        let l = LabelRow { uid: "a".into(), t0: 0.0, t1: 3.0, f0: None, f1: None, class: "Strix aluco".into(), polarity: "present".into(),
            source: "accepted".into(), layer: None, annotator: None, run_id: None, detection_id: Some(ids[0]), extra_json: "{}".into() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: xc("XC1"), labels: vec![l.clone()], remove: vec![] }], "m").unwrap();
        let back = &get_labels(&cat, "own", &[xc("XC1")], "m").unwrap()[0][0];
        assert_eq!(back.detection_id, Some(ids[0]));
        assert!(back.run_id.is_some());
        // a detection id that does not exist is dropped instead of failing the save
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: xc("XC1"), labels: vec![LabelRow { detection_id: Some(77), ..l }], remove: vec![] }], "m").unwrap();
        assert_eq!(get_labels(&cat, "own", &[xc("XC1")], "m").unwrap()[0][0].detection_id, None);
        // re-running the same run replaces the detections
        store_run(&mut cat, &spec("{}"), &xc("XC1"), &[det(0.0, "Strix aluco", 0.8), det(3.0, "Bubo bubo", 0.7)], "m").unwrap();
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM detection").unwrap(), 2);
        assert_eq!(crate::count(&cat, "SELECT COUNT(*) FROM run").unwrap(), 1);
    }
}
