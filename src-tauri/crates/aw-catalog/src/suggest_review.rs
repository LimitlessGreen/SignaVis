//! Space "Review" (Annotate v2, mockup B5): a run's detections over the whole view, species by species.
//!
//! State of a detection: accepted = an own label points at it (present); rejected / unsure =
//! `detection.review`; open = neither. Counts and pages are always "of the view" (library filter).

use crate::query::{where_clause, Filter, Skip, FROM};
use crate::{Catalog, Result};
use rusqlite::{params_from_iter, ToSql};

const ACCEPTED: &str = "EXISTS (SELECT 1 FROM label l WHERE l.detection_id = d.id AND l.polarity = 'present')";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewRun { pub id: i64, pub uid: String, pub kind: String, pub model: String, pub params_json: Option<String>,
    pub recordings: i64, pub detections: i64, pub open: i64 }

#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpeciesRow { pub class: String, pub detections: i64, pub recordings: i64, pub open: i64,
    pub accepted: i64, pub rejected: i64, pub unsure: i64, pub max_score: f64 }

#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tile { pub id: i64, pub recording_id: i64, pub t0: f64, pub t1: f64, pub f0: Option<f64>, pub f1: Option<f64>,
    pub score: f64, pub state: String, pub start_ms: Option<i64>, pub local_offset_min: Option<i64>,
    pub site: Option<String>, pub path: Option<String> }

#[derive(Debug, Clone, Copy, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Band { pub min: Option<f64>, pub max: Option<f64> }

/// "Recordings of the view" as SQL (with parameters) for `recording_id IN (…)`.
/// `first`: how many parameters the query has before the filter's (their numbers move past them).
pub(crate) fn view(cat: &Catalog, f: &Filter, first: usize) -> Result<(String, Vec<Box<dyn ToSql>>)> {
    let (w, p) = where_clause(cat, f, Skip::None)?;
    let mut parts = w.split('?');
    let mut out = parts.next().unwrap_or("").to_string();
    for part in parts {
        let digits = part.chars().take_while(|c| c.is_ascii_digit()).count();
        let n: usize = part[..digits].parse().expect("numbered filter placeholder");
        out += &format!("?{}{}", n + first, &part[digits..]);
    }
    Ok((format!("SELECT r.id {FROM} WHERE {out}"), p))
}

const STATE: &str = "CASE WHEN EXISTS (SELECT 1 FROM label l WHERE l.detection_id = d.id AND l.polarity = 'present') THEN 'accepted'
                     WHEN d.review IN ('rejected', 'unsure') THEN d.review ELSE 'open' END";

/// Runs with detections in the view, newest first.
pub fn view_runs(cat: &Catalog, f: &Filter) -> Result<Vec<ViewRun>> {
    let (v, p) = view(cat, f, 0)?;
    let mut st = cat.conn.prepare(&format!(
        "SELECT u.id, u.uid, u.kind, u.model, u.params_json,
           (SELECT COUNT(*) FROM run_coverage c WHERE c.run_id = u.id AND c.recording_id IN ({v})),
           COUNT(d.id), COALESCE(SUM(CASE WHEN d.review IS NULL AND NOT {ACCEPTED} THEN 1 ELSE 0 END), 0)
         FROM run u JOIN detection d ON d.run_id = u.id AND d.recording_id IN ({v})
         GROUP BY u.id ORDER BY COALESCE(u.finished_at, u.created_at) DESC, u.id DESC"))?;
    // both copies of the view share the same numbered parameters
    let rows = st.query_map(params_from_iter(p.iter()), |r| Ok(ViewRun {
        id: r.get(0)?, uid: r.get(1)?, kind: r.get(2)?, model: r.get(3)?, params_json: r.get(4)?,
        recordings: r.get(5)?, detections: r.get(6)?, open: r.get(7)?,
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Species of a run in the view with their counts (most detections first).
pub fn species(cat: &Catalog, f: &Filter, run_id: i64, min_score: f64) -> Result<Vec<SpeciesRow>> {
    let (v, mut p) = view(cat, f, 2)?;
    p.insert(0, Box::new(min_score));
    p.insert(0, Box::new(run_id));
    let mut st = cat.conn.prepare(&format!(
        "SELECT class, COUNT(*), COUNT(DISTINCT recording_id),
           SUM(st = 'open'), SUM(st = 'accepted'), SUM(st = 'rejected'), SUM(st = 'unsure'), MAX(score)
         FROM (SELECT d.class, d.recording_id, d.score, {STATE} AS st FROM detection d
               WHERE d.run_id = ?1 AND d.score >= ?2 AND d.recording_id IN ({v}))
         GROUP BY class ORDER BY COUNT(*) DESC, class"))?;
    let rows = st.query_map(params_from_iter(p.iter()), |r| Ok(SpeciesRow {
        class: r.get(0)?, detections: r.get(1)?, recordings: r.get(2)?, open: r.get(3)?, accepted: r.get(4)?,
        rejected: r.get(5)?, unsure: r.get(6)?, max_score: r.get(7)?,
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Detections of one species in the view, highest score first (paged).
pub fn tiles(cat: &Catalog, f: &Filter, run_id: i64, class: &str, band: Band, offset: usize, limit: usize, machine: &str) -> Result<Vec<Tile>> {
    let (v, vp) = view(cat, f, 5)?;
    let mut p: Vec<Box<dyn ToSql>> = vec![Box::new(run_id), Box::new(class.to_string()),
        Box::new(band.min.unwrap_or(f64::NEG_INFINITY)), Box::new(band.max.unwrap_or(f64::INFINITY)), Box::new(machine.to_string())];
    p.extend(vp);
    let mut st = cat.conn.prepare(&format!(
        "SELECT d.id, d.recording_id, d.t0, d.t1, d.f0, d.f1, d.score, {STATE}, r.start_ms, r.local_offset_min,
           (SELECT name FROM site s WHERE s.id = r.site_id),
           (SELECT loc.path || '/' || a.rel_path FROM asset a JOIN root_location loc ON loc.root_id = a.root_id AND loc.machine = ?5
             WHERE a.id = r.asset_id)
         FROM detection d JOIN recording r ON r.id = d.recording_id
         WHERE d.run_id = ?1 AND d.class = ?2 AND d.score >= ?3 AND d.score < ?4 AND d.recording_id IN ({v})
         ORDER BY d.score DESC, d.id LIMIT {limit} OFFSET {offset}"))?;
    let rows = st.query_map(params_from_iter(p.iter()), |r| Ok(Tile {
        id: r.get(0)?, recording_id: r.get(1)?, t0: r.get(2)?, t1: r.get(3)?, f0: r.get(4)?, f1: r.get(5)?, score: r.get(6)?,
        state: r.get(7)?, start_ms: r.get(8)?, local_offset_min: r.get(9)?, site: r.get(10)?, path: r.get(11)?,
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Score histogram of one species (`bins` equal bins over 0..1): per bin [open, accepted, rejected, unsure].
pub fn histogram(cat: &Catalog, f: &Filter, run_id: i64, class: &str, bins: usize) -> Result<Vec<[i64; 4]>> {
    let bins = bins.clamp(1, 200);
    let (v, vp) = view(cat, f, 2)?;
    let mut p: Vec<Box<dyn ToSql>> = vec![Box::new(run_id), Box::new(class.to_string())];
    p.extend(vp);
    let mut st = cat.conn.prepare(&format!(
        "SELECT MIN({b} - 1, CAST(d.score * {b} AS INTEGER)), {STATE}, COUNT(*) FROM detection d
         WHERE d.run_id = ?1 AND d.class = ?2 AND d.recording_id IN ({v}) GROUP BY 1, 2", b = bins))?;
    let mut out = vec![[0i64; 4]; bins];
    let rows = st.query_map(params_from_iter(p.iter()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))?;
    for row in rows {
        let (bin, state, n) = row?;
        let k = match state.as_str() { "accepted" => 1, "rejected" => 2, "unsure" => 3, _ => 0 };
        out[bin.clamp(0, bins as i64 - 1) as usize][k] += n;
    }
    Ok(out)
}

/// A random sample of open detections in a band (stable for a seed, so "check 20 more" continues it).
pub fn sample(cat: &Catalog, f: &Filter, run_id: i64, class: &str, band: Band, n: usize, seed: i64, machine: &str) -> Result<Vec<Tile>> {
    let (v, vp) = view(cat, f, 6)?;
    let mut p: Vec<Box<dyn ToSql>> = vec![Box::new(run_id), Box::new(class.to_string()),
        Box::new(band.min.unwrap_or(f64::NEG_INFINITY)), Box::new(band.max.unwrap_or(f64::INFINITY)), Box::new(seed), Box::new(machine.to_string())];
    p.extend(vp);
    // order by a hash of (id, seed): random but repeatable without a stored permutation
    let mut st = cat.conn.prepare(&format!(
        "SELECT d.id, d.recording_id, d.t0, d.t1, d.f0, d.f1, d.score, {STATE}, r.start_ms, r.local_offset_min,
           (SELECT name FROM site s WHERE s.id = r.site_id),
           (SELECT loc.path || '/' || a.rel_path FROM asset a JOIN root_location loc ON loc.root_id = a.root_id AND loc.machine = ?6
             WHERE a.id = r.asset_id)
         FROM detection d JOIN recording r ON r.id = d.recording_id
         WHERE d.run_id = ?1 AND d.class = ?2 AND d.score >= ?3 AND d.score < ?4 AND d.recording_id IN ({v})
         ORDER BY ((d.id * 2654435761 + ?5 * 40503) % 1000003), d.id LIMIT {n}"))?;
    let rows = st.query_map(params_from_iter(p.iter()), |r| Ok(Tile {
        id: r.get(0)?, recording_id: r.get(1)?, t0: r.get(2)?, t1: r.get(3)?, f0: r.get(4)?, f1: r.get(5)?, score: r.get(6)?,
        state: r.get(7)?, start_ms: r.get(8)?, local_offset_min: r.get(9)?, site: r.get(10)?, path: r.get(11)?,
    }))?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Ids of the open detections of a species in a band (for "Accept 812").
pub fn open_ids(cat: &Catalog, f: &Filter, run_id: i64, class: &str, band: Band) -> Result<Vec<i64>> {
    let (v, vp) = view(cat, f, 4)?;
    let mut p: Vec<Box<dyn ToSql>> = vec![Box::new(run_id), Box::new(class.to_string()),
        Box::new(band.min.unwrap_or(f64::NEG_INFINITY)), Box::new(band.max.unwrap_or(f64::INFINITY))];
    p.extend(vp);
    let mut st = cat.conn.prepare(&format!(
        "SELECT d.id FROM detection d WHERE d.run_id = ?1 AND d.class = ?2 AND d.score >= ?3 AND d.score < ?4
           AND d.review IS NULL AND NOT {ACCEPTED} AND d.recording_id IN ({v}) ORDER BY d.score DESC, d.id"))?;
    let ids = st.query_map(params_from_iter(p.iter()), |r| r.get(0))?.collect::<std::result::Result<Vec<i64>, _>>()?;
    Ok(ids)
}

/// A detection with what a decision needs: class, run uid and the stored review
/// (also when a present label makes it "accepted").
pub struct DetRow { pub tile: Tile, pub class: String, pub run_id: i64, pub run_uid: String, pub review: Option<String> }

/// Detections by id (for building labels of accepted ones); unknown ids are left out.
pub fn by_ids(cat: &Catalog, ids: &[i64], machine: &str) -> Result<Vec<DetRow>> {
    let mut st = cat.conn.prepare(&format!(
        "SELECT d.id, d.recording_id, d.t0, d.t1, d.f0, d.f1, d.score, d.class, u.uid, r.start_ms, r.local_offset_min,
           (SELECT name FROM site s WHERE s.id = r.site_id),
           (SELECT loc.path || '/' || a.rel_path FROM asset a JOIN root_location loc ON loc.root_id = a.root_id AND loc.machine = ?2
             WHERE a.id = r.asset_id), d.review, {STATE}, d.run_id
         FROM detection d JOIN run u ON u.id = d.run_id JOIN recording r ON r.id = d.recording_id WHERE d.id = ?1"))?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let row = st.query_row(rusqlite::params![id, machine], |r| Ok(DetRow { tile: Tile {
            id: r.get(0)?, recording_id: r.get(1)?, t0: r.get(2)?, t1: r.get(3)?, f0: r.get(4)?, f1: r.get(5)?, score: r.get(6)?,
            state: r.get(14)?, start_ms: r.get(9)?, local_offset_min: r.get(10)?, site: r.get(11)?, path: r.get(12)?,
        }, class: r.get(7)?, run_id: r.get(15)?, run_uid: r.get(8)?, review: r.get(13)? }));
        match row {
            Ok(x) => out.push(x),
            Err(rusqlite::Error::QueryReturnedNoRows) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detections::{set_reviews, store_run, DetIn};
    use crate::labels::{put_labels, LabelRow, PutItem, RecRef};
    use crate::runs::RunSpec;

    fn setup() -> (Catalog, Vec<i64>, i64) {
        let mut cat = Catalog::open_in_memory().unwrap();
        let spec = RunSpec { kind: "inference".into(), model: "m".into(), model_version: None, params_json: "{}".into() };
        let d = |t0: f64, class: &str, score: f64| DetIn { t0, t1: t0 + 3.0, f0: None, f1: None, class: class.into(), score, review: None };
        let mut ids = Vec::new();
        for (i, rec) in ["XC1", "XC2", "XC3"].iter().enumerate() {
            let r = RecRef { source: "xc".into(), xc_id: Some((*rec).into()), ..Default::default() };
            let (_, got) = store_run(&mut cat, &spec, &r, &[d(0.0, "Strix aluco", 0.9 - i as f64 * 0.2), d(3.0, "Turdus merula", 0.4)], "m").unwrap().unwrap();
            ids.extend(got);
        }
        let run: i64 = cat.conn.query_row("SELECT id FROM run", [], |r| r.get(0)).unwrap();
        (cat, ids, run)
    }

    #[test]
    fn species_tiles_and_states() {
        let (mut cat, ids, run) = setup();
        let f = Filter::default();
        // ids: XC1 owl 0.9, XC1 blackbird, XC2 owl 0.7, XC2 bb, XC3 owl 0.5, XC3 bb
        set_reviews(&mut cat, &[(ids[2], Some("rejected".into())), (ids[1], Some("unsure".into()))]).unwrap();
        let l = LabelRow { uid: "a".into(), t0: 0.0, t1: 3.0, f0: None, f1: None, class: "Strix aluco".into(), polarity: "present".into(),
            source: "accepted".into(), layer: None, annotator: None, run_id: None, detection_id: Some(ids[0]), extra_json: "{}".into() };
        put_labels(&mut cat, "own", "Mine", &[PutItem { rec: RecRef { source: "xc".into(), xc_id: Some("XC1".into()), ..Default::default() }, labels: vec![l], remove: vec![] }], "m").unwrap();

        let sp = species(&cat, &f, run, 0.0).unwrap();
        assert_eq!(sp.iter().map(|s| (s.class.as_str(), s.detections, s.open, s.accepted, s.rejected, s.unsure)).collect::<Vec<_>>(),
            vec![("Strix aluco", 3, 1, 1, 1, 0), ("Turdus merula", 3, 2, 0, 0, 1)]);
        assert_eq!(species(&cat, &f, run, 0.6).unwrap().len(), 1, "min score hides the blackbird");

        let t = tiles(&cat, &f, run, "Strix aluco", Band::default(), 0, 10, "m").unwrap();
        assert_eq!(t.iter().map(|x| (x.score, x.state.as_str())).collect::<Vec<_>>(), vec![(0.9, "accepted"), (0.7, "rejected"), (0.5, "open")]);
        assert_eq!(tiles(&cat, &f, run, "Strix aluco", Band { min: Some(0.6), max: Some(0.8) }, 0, 10, "m").unwrap().len(), 1);
        assert_eq!(open_ids(&cat, &f, run, "Strix aluco", Band::default()).unwrap(), vec![ids[4]]);

        let h = histogram(&cat, &f, run, "Strix aluco", 10).unwrap();
        assert_eq!((h[9], h[7], h[5]), ([0, 1, 0, 0], [0, 0, 1, 0], [1, 0, 0, 0]));

        let runs = view_runs(&cat, &f).unwrap();
        assert_eq!((runs[0].recordings, runs[0].detections, runs[0].open), (3, 6, 3));
    }

    #[test]
    fn sample_is_repeatable_and_only_in_band() {
        let (cat, _, run) = setup();
        let f = Filter::default();
        let a = sample(&cat, &f, run, "Turdus merula", Band { min: Some(0.3), max: None }, 2, 7, "m").unwrap();
        let b = sample(&cat, &f, run, "Turdus merula", Band { min: Some(0.3), max: None }, 2, 7, "m").unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 2);
        assert!(sample(&cat, &f, run, "Turdus merula", Band { min: Some(0.5), max: None }, 5, 7, "m").unwrap().is_empty());
        assert_eq!(by_ids(&cat, &[a[0].id, 999], "m").unwrap().len(), 1);
    }

    #[test]
    fn a_filtered_view_works_in_every_query() {
        let (mut cat, ids, run) = setup();
        cat.conn.execute("INSERT INTO site(id, uid, name) VALUES (7, 's', 'Site 7')", []).unwrap();
        cat.conn.execute("UPDATE recording SET site_id = 7 WHERE xc_id = 'XC2'", []).unwrap();
        let f = Filter { site_ids: vec![7], ..Default::default() };
        let band = Band::default();
        assert_eq!((view_runs(&cat, &f).unwrap()[0].recordings, view_runs(&cat, &f).unwrap()[0].detections), (1, 2));
        assert_eq!(species(&cat, &f, run, 0.0).unwrap().len(), 2);
        assert_eq!(tiles(&cat, &f, run, "Strix aluco", band, 0, 10, "m").unwrap()[0].id, ids[2]);
        assert_eq!(sample(&cat, &f, run, "Strix aluco", band, 5, 1, "m").unwrap().len(), 1);
        assert_eq!(histogram(&cat, &f, run, "Strix aluco", 10).unwrap().iter().map(|b| b[0]).sum::<i64>(), 1);
        assert_eq!(open_ids(&cat, &f, run, "Strix aluco", band).unwrap(), vec![ids[2]]);
        set_reviews(&mut cat, &[(ids[2], Some("rejected".into()))]).unwrap();
        assert_eq!(by_ids(&cat, &[ids[2]], "m").unwrap()[0].review.as_deref(), Some("rejected"));
    }
}
