//! Pages "Analyse" and "Soundscape": calls of the view with their measurements, activity over time,
//! soundscape indices. The values themselves are computed by crate aw-analysis; here they are kept
//! and joined with what the catalog knows (site, time, species).

use crate::query::{Filter, Skip, FROM, where_clause};
use crate::suggest_review::view;
use crate::{Catalog, Result};
use rusqlite::{params, params_from_iter, ToSql};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Whose calls: own labels, or a run's detections from a score on (rejected ones left out).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Source {
    Labels,
    #[serde(rename_all = "camelCase")]
    Run { run_id: i64, min_score: f64 },
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    /// Key of its measurements: 'l:<uid>' / 'd:<id>'.
    pub item: String,
    pub recording_id: i64,
    pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>,
    pub class: String,
    pub score: Option<f64>,
    pub site: Option<String>,
    /// File name (relative path in its root).
    pub path: Option<String>,
    pub start_ms: Option<i64>, pub local_offset_min: Option<i64>,
    /// Measured and still for this box; `values` is None then when there was nothing to measure.
    pub measured: bool,
    pub values: Option<serde_json::Value>,
    /// Channel of an own label, from 0.
    pub channel: Option<i64>,
    /// Fields of an own label (sound type, sex, remarks, the user's own).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<serde_json::Map<String, serde_json::Value>>,
}

/// What a measurement belongs to; changes with the box.
pub fn box_key(t0: f64, t1: f64, f0: Option<f64>, f1: Option<f64>) -> String {
    let f = |x: Option<f64>| x.map_or(String::new(), |v| format!("{v:.3}"));
    format!("{t0:.6}|{t1:.6}|{}|{}", f(f0), f(f1))
}

fn source_sql(s: &Source) -> (&'static str, Vec<Box<dyn ToSql>>) {
    match s {
        // points in time (t1 = t0) and "not here" labels have no call to measure
        Source::Labels => ("SELECT 'l:' || uid AS item, recording_id, t0, t1, f0, f1, class, NULL AS score FROM label
                            WHERE polarity = 'present' AND t1 > t0 AND ?1 IS NULL AND ?2 IS NULL",
            vec![Box::new(rusqlite::types::Null), Box::new(rusqlite::types::Null)]),
        Source::Run { run_id, min_score } => ("SELECT 'd:' || id AS item, recording_id, t0, t1, f0, f1, class, score FROM detection
                            WHERE run_id = ?1 AND score >= ?2 AND review IS NOT 'rejected'",
            vec![Box::new(*run_id), Box::new(*min_score)]),
    }
}

/// Lower edge used for measuring: a call without a frequency range (BirdNET window) starts at `floor`,
/// or rumble below it would decide its peak frequency.
pub fn low_edge(f0: Option<f64>, f1: Option<f64>, floor: f64) -> Option<f64> {
    if f0.is_none() && f1.is_none() && floor > 0.0 { Some(floor) } else { f0 }
}

/// Calls of the view in time order, at most `limit`, and how many there are in all.
/// Measurements count as there when they are of version `v` and made with this `floor`.
pub fn calls(cat: &Catalog, f: &Filter, source: &Source, v: i64, floor: f64, limit: usize) -> Result<(Vec<Call>, i64)> {
    let (sql, mut p) = source_sql(source);
    let (view, vp) = view(cat, f, 2)?;
    p.extend(vp);
    let total = cat.conn.query_row(&format!("SELECT COUNT(*) FROM ({sql}) c WHERE c.recording_id IN ({view})"), params_from_iter(p.iter()), |r| r.get(0))?;
    let mut st = cat.conn.prepare(&format!(
        "SELECT c.item, c.recording_id, c.t0, c.t1, c.f0, c.f1, c.class, c.score, (SELECT name FROM site s WHERE s.id = r.site_id),
                (SELECT rel_path FROM asset a WHERE a.id = r.asset_id), r.start_ms, r.local_offset_min, m.box, m.v, m.values_json,
                CASE WHEN json_valid(l.extra_json) THEN CASE WHEN json_type(l.extra_json, '$.tags') = 'object' THEN json_extract(l.extra_json, '$.tags') END END,
                CASE WHEN json_valid(l.extra_json) THEN CASE WHEN json_type(l.extra_json, '$.channel') = 'integer' THEN json_extract(l.extra_json, '$.channel') END END
         FROM ({sql}) c JOIN recording r ON r.id = c.recording_id LEFT JOIN call_measure m ON m.item = c.item
              LEFT JOIN label l ON c.item LIKE 'l:%' AND l.uid = substr(c.item, 3)
         WHERE c.recording_id IN ({view}) ORDER BY r.start_ms, c.recording_id, c.t0 LIMIT {limit}"))?;
    let rows = st.query_map(params_from_iter(p.iter()), |r| {
        let (t0, t1, f0, f1) = (r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?);
        let key: Option<String> = r.get(12)?;
        let measured = key.as_deref() == Some(&box_key(t0, t1, low_edge(f0, f1, floor), f1)) && r.get::<_, Option<i64>>(13)? == Some(v);
        let json: Option<String> = if measured { r.get(14)? } else { None };
        let tags: Option<serde_json::Map<String, serde_json::Value>> = r.get::<_, Option<String>>(15)?.and_then(|j| serde_json::from_str(&j).ok());
        Ok(Call { item: r.get(0)?, recording_id: r.get(1)?, t0, t1, f0, f1, class: r.get(6)?, score: r.get(7)?, site: r.get(8)?, path: r.get(9)?,
            start_ms: r.get(10)?, local_offset_min: r.get(11)?, measured, values: json.and_then(|j| serde_json::from_str(&j).ok()),
            channel: r.get(16)?, tags: tags.filter(|t| !t.is_empty()) })
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok((rows, total))
}

/// Keep measurements of calls: (item, box key, values or None).
pub fn put_measures(cat: &mut Catalog, v: i64, rows: &[(String, String, Option<String>)]) -> Result<()> {
    let tx = cat.conn.transaction()?;
    {
        let mut st = tx.prepare_cached("INSERT OR REPLACE INTO call_measure(item, box, v, values_json) VALUES (?1, ?2, ?3, ?4)")?;
        for (item, key, json) in rows { st.execute(params![item, key, v, json])?; }
    }
    tx.commit()?;
    Ok(())
}

/// Forget measurements of what no longer exists (deleted labels, detections of a run computed again).
/// Goes through the whole table: once per task, not per recording.
pub fn drop_stale_measures(cat: &mut Catalog) -> Result<()> {
    let tx = cat.conn.transaction()?;
    {
        tx.execute("DELETE FROM call_measure WHERE item LIKE 'd:%' AND CAST(substr(item, 3) AS INTEGER) NOT IN (SELECT id FROM detection)", [])?;
        tx.execute("DELETE FROM call_measure WHERE item LIKE 'l:%' AND substr(item, 3) NOT IN (SELECT uid FROM label)", [])?;
    }
    tx.commit()?;
    Ok(())
}

// ── Activity: how much was heard when ─────────────────────────────────

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityCell { pub class: String, pub site: Option<String>, pub day: String, pub hour: i64, pub calls: i64 }

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EffortCell { pub site: Option<String>, pub day: String, pub hour: i64, pub seconds: f64 }

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    /// Classes with their calls, most first; `cells` hold the first `top` of them.
    pub classes: Vec<(String, i64)>,
    pub cells: Vec<ActivityCell>,
    /// Recorded time per site, local day and hour (recordings with a start and a length).
    pub effort: Vec<EffortCell>,
    /// Calls in recordings without a start time (not in the cells).
    pub no_time: i64,
}

/// Calls per class, site, local day and hour, with the recorded time they come from.
pub fn activity(cat: &Catalog, f: &Filter, source: &Source, top: usize) -> Result<Activity> {
    let (sql, mut p) = source_sql(source);
    let (v, vp) = view(cat, f, 2)?;
    p.extend(vp);
    let mut st = cat.conn.prepare(&format!("SELECT class, COUNT(*) FROM ({sql}) c WHERE recording_id IN ({v}) GROUP BY 1 ORDER BY 2 DESC, 1"))?;
    let classes = st.query_map(params_from_iter(p.iter()), |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<Vec<(String, i64)>, _>>()?;
    let no_time = cat.conn.query_row(&format!(
        "SELECT COUNT(*) FROM ({sql}) c JOIN recording r ON r.id = c.recording_id WHERE r.start_ms IS NULL AND c.recording_id IN ({v})"),
        params_from_iter(p.iter()), |r| r.get(0))?;
    // local clock of the call itself: a long recording runs through many hours
    const SEC: &str = "CAST((r.start_ms + COALESCE(r.local_offset_min, 0) * 60000) / 1000.0 + c.t0 AS INTEGER)";
    let mut st = cat.conn.prepare(&format!(
        "SELECT c.class, (SELECT name FROM site s WHERE s.id = r.site_id), date({SEC}, 'unixepoch'), CAST(strftime('%H', {SEC}, 'unixepoch') AS INTEGER), COUNT(*)
         FROM ({sql}) c JOIN recording r ON r.id = c.recording_id WHERE r.start_ms IS NOT NULL AND c.recording_id IN ({v})
         GROUP BY 1, 2, 3, 4 ORDER BY 1, 3, 4"))?;
    let keep: std::collections::HashSet<&str> = classes.iter().take(top).map(|c| c.0.as_str()).collect();
    let cells = st.query_map(params_from_iter(p.iter()), |r| Ok(ActivityCell { class: r.get(0)?, site: r.get(1)?, day: r.get(2)?, hour: r.get(3)?, calls: r.get(4)? }))?
        .filter(|c| c.as_ref().map_or(true, |c| keep.contains(c.class.as_str()))).collect::<std::result::Result<Vec<_>, _>>()?;

    let (w, wp) = where_clause(cat, f, Skip::None)?;
    let mut st = cat.conn.prepare(&format!(
        "SELECT (SELECT name FROM site s WHERE s.id = r.site_id), r.start_ms + COALESCE(r.local_offset_min, 0) * 60000, r.duration_s
         {FROM} WHERE {w} AND r.start_ms IS NOT NULL AND r.duration_s > 0"))?;
    let mut hours: BTreeMap<(Option<String>, i64), f64> = BTreeMap::new();
    for row in st.query_map(params_from_iter(wp.iter()), |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?, r.get::<_, f64>(2)?)))? {
        let (site, start, secs) = row?;
        let (mut t, end) = (start as f64 / 1000.0, start as f64 / 1000.0 + secs.min(40.0 * 86_400.0));
        while t < end {
            let h = (t / 3600.0).floor();
            let to = ((h + 1.0) * 3600.0).min(end);
            *hours.entry((site.clone(), h as i64)).or_default() += to - t;
            t = to;
        }
    }
    let effort = hours.into_iter().map(|((site, h), seconds)| EffortCell {
        site, day: chrono::DateTime::from_timestamp(h * 3600, 0).map_or(String::new(), |d| d.format("%Y-%m-%d").to_string()), hour: h.rem_euclid(24), seconds,
    }).collect();
    Ok(Activity { classes, cells, effort, no_time })
}

// ── Soundscape ────────────────────────────────────────────────────────

/// Of `ids`, the recordings without indices for this piece length and version (order kept).
pub fn soundscape_missing(cat: &Catalog, segment_s: f64, v: i64, ids: &[i64]) -> Result<Vec<i64>> {
    let mut st = cat.conn.prepare_cached("SELECT 1 FROM soundscape WHERE recording_id = ?1 AND segment_s = ?2 AND v = ?3")?;
    let mut out = Vec::new();
    for &id in ids { if !st.exists(params![id, segment_s, v])? { out.push(id); } }
    Ok(out)
}

pub fn put_soundscape(cat: &Catalog, recording_id: i64, segment_s: f64, v: i64, sample_rate: u32, segments_json: &str) -> Result<()> {
    cat.conn.execute("INSERT OR REPLACE INTO soundscape(recording_id, segment_s, v, sample_rate, segments_json) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![recording_id, segment_s, v, sample_rate, segments_json])?;
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundscapeRow {
    pub recording_id: i64, pub site: Option<String>, pub path: Option<String>,
    pub start_ms: Option<i64>, pub local_offset_min: Option<i64>, pub sample_rate: i64,
    pub segments: serde_json::Value,
}

/// Most JSON handed to the page at once (about 250 000 pieces).
const SOUNDSCAPE_MAX: i64 = 256 << 20;

/// Indices of the view in time order, and how many recordings the view has.
pub fn soundscape(cat: &Catalog, f: &Filter, segment_s: f64, v: i64) -> Result<(Vec<SoundscapeRow>, i64)> {
    let (view, vp) = view(cat, f, 2)?;
    let mut p: Vec<Box<dyn ToSql>> = vec![Box::new(segment_s), Box::new(v)];
    p.extend(vp);
    let (w, wp) = where_clause(cat, f, Skip::None)?;
    let total = cat.conn.query_row(&format!("SELECT COUNT(*) {FROM} WHERE {w}"), params_from_iter(wp.iter()), |r| r.get(0))?;
    // one page holds it all: refuse what would fill the memory
    let bytes: i64 = cat.conn.query_row(&format!("SELECT COALESCE(SUM(LENGTH(segments_json)), 0) FROM soundscape WHERE segment_s = ?1 AND v = ?2 AND recording_id IN ({view})"),
        params_from_iter(p.iter()), |r| r.get(0))?;
    if bytes > SOUNDSCAPE_MAX { return Err(format!("too much for one picture ({} MB): choose longer pieces or filter the view", bytes >> 20).into()); }
    let mut st = cat.conn.prepare(&format!(
        "SELECT r.id, (SELECT name FROM site s WHERE s.id = r.site_id), (SELECT rel_path FROM asset a WHERE a.id = r.asset_id), r.start_ms, r.local_offset_min,
                x.sample_rate, x.segments_json
         FROM soundscape x JOIN recording r ON r.id = x.recording_id
         WHERE x.segment_s = ?1 AND x.v = ?2 AND r.id IN ({view}) ORDER BY r.start_ms, r.id"))?;
    let rows = st.query_map(params_from_iter(p.iter()), |r| Ok(SoundscapeRow {
        recording_id: r.get(0)?, site: r.get(1)?, path: r.get(2)?, start_ms: r.get(3)?, local_offset_min: r.get(4)?, sample_rate: r.get(5)?,
        segments: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok((rows, total))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::{Det, RunSpec, ensure_run, store_results};

    fn label(cat: &Catalog, uid: &str, rec: i64, t0: f64, t1: f64, class: &str, polarity: &str) {
        cat.conn.execute("INSERT OR IGNORE INTO label_set(id, uid, name, created_at, updated_at) VALUES (1, 's', 'Own', 0, 0)", []).unwrap();
        cat.conn.execute("INSERT INTO label(uid, label_set_id, recording_id, t0, t1, f0, f1, class, polarity, created_at, updated_at)
                          VALUES (?1, 1, ?2, ?3, ?4, 1000, 2000, ?5, ?6, 0, 0)", params![uid, rec, t0, t1, class, polarity]).unwrap();
    }

    #[test]
    fn measurements_belong_to_a_box_and_a_version() {
        let mut cat = crate::entities::tests::fixture();
        label(&cat, "a", 1, 1.0, 2.0, "Tawny Owl", "present");
        label(&cat, "b", 1, 5.0, 6.0, "Tawny Owl", "absent");
        label(&cat, "c", 2, 5.0, 5.0, "Tawny Owl", "present");
        let all = Filter::default();
        let (c, n) = calls(&cat, &all, &Source::Labels, 1, 0.0, 100).unwrap();
        assert_eq!((c.len(), n), (1, 1), "neither 'not here' nor points in time");
        assert!(!c[0].measured && c[0].site.as_deref() == Some("Site 1"));
        let key = box_key(c[0].t0, c[0].t1, c[0].f0, c[0].f1);
        put_measures(&mut cat, 1, &[("l:a".into(), key, Some(r#"{"peakFreq":1500}"#.into()))]).unwrap();
        let get = |cat: &Catalog, v| calls(cat, &all, &Source::Labels, v, 0.0, 100).unwrap().0.remove(0);
        assert_eq!(get(&cat, 1).values.unwrap()["peakFreq"], 1500);
        assert!(!get(&cat, 2).measured, "other definitions");
        cat.conn.execute("UPDATE label SET t1 = 2.5 WHERE uid = 'a'", []).unwrap();
        assert!(!get(&cat, 1).measured, "the box moved");
        // without a range the floor belongs to the box, with one it does not matter
        cat.conn.execute("UPDATE label SET f0 = NULL, f1 = NULL WHERE uid = 'a'", []).unwrap();
        let key = box_key(1.0, 2.5, low_edge(None, None, 250.0), None);
        put_measures(&mut cat, 1, &[("l:a".into(), key, None)]).unwrap();
        let there = |floor| calls(&cat, &all, &Source::Labels, 1, floor, 100).unwrap().0[0].measured;
        assert_eq!([there(250.0), there(0.0), there(500.0)], [true, false, false]);
        assert_eq!(low_edge(Some(80.0), Some(900.0), 250.0), Some(80.0));
        cat.conn.execute("DELETE FROM label WHERE uid = 'a'", []).unwrap();
        drop_stale_measures(&mut cat).unwrap();
        assert_eq!(cat.conn.query_row("SELECT COUNT(*) FROM call_measure", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn labels_bring_their_fields() {
        let cat = Catalog::open_in_memory().unwrap();
        cat.conn.execute("INSERT INTO recording(id, uid, source) VALUES (1, 'r', 'url')", []).unwrap();
        for (u, x) in [("a", Some(r#"{"tags":{"Behaviour":"duet"}}"#)), ("b", Some("{}")), ("c", Some("not json")), ("d", None), ("e", Some(r#"{"tags":1,"channel":"left"}"#)), ("f", Some(r#"{"tags":"x","channel":1}"#))] {
            label(&cat, u, 1, 0.0, 1.0, "Owl", "present");
            cat.conn.execute("UPDATE label SET extra_json = ?2 WHERE uid = ?1", params![u, x]).unwrap();
        }
        let got = calls(&cat, &Filter::default(), &Source::Labels, 1, 0.0, 10).unwrap().0;
        assert_eq!(got.len(), 6);
        assert_eq!(got.iter().filter_map(|c| c.channel).collect::<Vec<_>>(), [1]);
        assert!(got.iter().all(|c| c.tags.as_ref().map(|t| t["Behaviour"] == "duet") == (c.item == "l:a").then_some(true)));
    }

    #[test]
    fn values_of_a_deleted_detection_do_not_wait_for_the_next_one() {
        let mut cat = crate::entities::tests::fixture();
        let run = ensure_run(&cat, &RunSpec { kind: "detector".into(), model: "m".into(), model_version: None, params_json: "{}".into() }).unwrap();
        let det = Det { t0: 1.0, t1: 2.0, f0: None, f1: None, class: "A".into(), score: 1.0 };
        store_results(&mut cat, run, 1, std::slice::from_ref(&det)).unwrap();
        let src = Source::Run { run_id: run, min_score: 0.0 };
        let first = calls(&cat, &Filter::default(), &src, 1, 0.0, 9).unwrap().0.remove(0);
        put_measures(&mut cat, 1, &[(first.item.clone(), box_key(1.0, 2.0, None, None), Some("{}".into()))]).unwrap();
        cat.conn.execute("DELETE FROM detection", []).unwrap();
        store_results(&mut cat, run, 2, &[det]).unwrap();
        let next = calls(&cat, &Filter::default(), &src, 1, 0.0, 9).unwrap().0.remove(0);
        assert_eq!(next.item, first.item, "the id comes again");
        assert!(!next.measured);
    }

    #[test]
    fn detections_from_a_score_on_without_rejected_ones() {
        let mut cat = crate::entities::tests::fixture();
        let run = ensure_run(&cat, &RunSpec { kind: "inference".into(), model: "m".into(), model_version: None, params_json: "{}".into() }).unwrap();
        let det = |t0: f64, class: &str, score| Det { t0, t1: t0 + 3.0, f0: None, f1: None, class: class.into(), score };
        store_results(&mut cat, run, 1, &[det(0.0, "A", 0.9), det(3.0, "A", 0.2), det(3500.0, "B", 0.8)]).unwrap();
        cat.conn.execute("UPDATE detection SET review = 'rejected' WHERE class = 'B'", []).unwrap();
        let src = Source::Run { run_id: run, min_score: 0.5 };
        assert_eq!(calls(&cat, &Filter::default(), &src, 1, 0.0, 100).unwrap().1, 1);
        let one_site = Filter { no_site: true, ..Default::default() };
        assert_eq!(calls(&cat, &one_site, &src, 1, 0.0, 100).unwrap().1, 0);
        let json = serde_json::to_string(&src).unwrap();
        assert_eq!(serde_json::from_str::<Source>(&json).unwrap(), src);
        assert_eq!(json, format!(r#"{{"kind":"run","runId":{run},"minScore":0.5}}"#));
    }

    #[test]
    fn activity_uses_the_clock_of_the_call_and_splits_the_effort() {
        let cat = crate::entities::tests::fixture();
        // recording 1: Site 1, 13 March 20:00 local; make it run over midnight
        cat.conn.execute("UPDATE recording SET duration_s = 5 * 3600 WHERE id = 1", []).unwrap();
        label(&cat, "a", 1, 60.0, 61.0, "Owl", "present");
        label(&cat, "b", 1, 4.5 * 3600.0, 4.5 * 3600.0 + 1.0, "Owl", "present");
        label(&cat, "c", 1, 70.0, 71.0, "Crane", "present");
        let a = activity(&cat, &Filter::default(), &Source::Labels, 1).unwrap();
        assert_eq!(a.classes, vec![("Owl".into(), 2), ("Crane".into(), 1)]);
        let got: Vec<_> = a.cells.iter().map(|c| (c.class.as_str(), c.day.as_str(), c.hour, c.calls)).collect();
        assert_eq!(got, vec![("Owl", "2023-03-13", 20, 1), ("Owl", "2023-03-14", 0, 1)], "only the top class has cells");
        let effort = |day: &str, hour| a.effort.iter().filter(|e| e.day == day && e.hour == hour && e.site.as_deref() == Some("Site 1")).map(|e| e.seconds).sum::<f64>();
        assert_eq!(effort("2023-03-13", 20), 3600.0);
        assert_eq!(effort("2023-03-13", 21), 7200.0, "its second hour and the next recording");
        assert_eq!(effort("2023-03-14", 0), 3600.0);
        cat.conn.execute("UPDATE recording SET start_ms = NULL WHERE id = 1", []).unwrap();
        assert_eq!(activity(&cat, &Filter::default(), &Source::Labels, 5).unwrap().no_time, 3);
    }

    #[test]
    fn soundscape_rows_per_piece_length() {
        let cat = crate::entities::tests::fixture();
        put_soundscape(&cat, 2, 60.0, 1, 48_000, r#"[{"t0":0,"aci":1700}]"#).unwrap();
        assert_eq!(soundscape_missing(&cat, 60.0, 1, &[1, 2, 3]).unwrap(), vec![1, 3]);
        assert_eq!(soundscape_missing(&cat, 600.0, 1, &[2]).unwrap(), vec![2]);
        let (rows, total) = soundscape(&cat, &Filter::default(), 60.0, 1).unwrap();
        assert_eq!((rows.len(), total), (1, 18));
        assert_eq!(rows[0].segments[0]["aci"], 1700);
    }
}
