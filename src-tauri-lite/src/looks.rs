// ═══════════════════════════════════════════════════════════════════════
// looks.rs — tasks on calls by what they look like (aw-analysis::looks)
//
//   group   similar calls of the view together → run with one class per group,
//           to be named in Review (Kaleidoscope's cluster analysis)
//   name    calls of a run named by the own labels nearest to them → run with
//           their species; how well the labels do is checked on the way
// Both leave the calls they start from as they are.
// ═══════════════════════════════════════════════════════════════════════

use aw_analysis::looks::{self, Example, Look, Looker, Scale};
use aw_catalog::analysis::{self as store, Call, Source};
use aw_catalog::{audio, query::Filter, runs, Catalog};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use crate::analysis::{each, room};
use crate::jobs::Progress;

/// Calls that found no group / no name.
pub const UNGROUPED: &str = "Not grouped";
/// A recording longer than this is read around each call (s).
const WHOLE_S: f64 = 900.0;
/// Calls of one task; more would not fit into memory with their pictures (1.5 KB each).
const MAX_CALLS: usize = 500_000;

fn err(e: impl std::fmt::Display) -> String { e.to_string() }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupJob {
    /// What the calls come from, for the name of the run ("BirdNET", "my labels").
    pub name: String,
    pub source: Source,
    #[serde(default)]
    pub floor_hz: f64,
    /// How different the calls of a group may be (mean squared distance; 0.5 strict, 0.8 loose).
    pub cut: f64,
    pub min_size: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NameJob {
    pub name: String,
    pub source: Source,
    #[serde(default)]
    pub floor_hz: f64,
    /// Calls named with less certainty stay out.
    pub min_score: f64,
}

type ByRecording = BTreeMap<i64, Vec<Call>>;

fn calls_of(cat: &Arc<Mutex<Catalog>>, source: &Source, ids: Option<&[i64]>) -> Result<ByRecording, String> {
    let want: Option<HashSet<i64>> = ids.map(|i| i.iter().copied().collect());
    let (calls, _) = store::calls(&*cat.lock().map_err(err)?, &Filter::default(), source, 0, 0.0, usize::MAX >> 1).map_err(err)?;
    let mut out = ByRecording::new();
    for c in calls { if want.as_ref().is_none_or(|w| w.contains(&c.recording_id)) { out.entry(c.recording_id).or_default().push(c); } }
    Ok(out)
}

/// Calls of a run that have no own label yet: accepting a labelled one again would double its label.
fn open_calls(cat: &Arc<Mutex<Catalog>>, source: &Source, ids: &[i64]) -> Result<ByRecording, String> {
    let mut by = calls_of(cat, source, Some(ids))?;
    if matches!(source, Source::Labels) { return Ok(by); }
    let labels = calls_of(cat, &Source::Labels, Some(ids))?;
    for (id, calls) in by.iter_mut() { if let Some(l) = labels.get(id) { calls.retain(|c| !l.iter().any(|l| same_call(c, l))); } }
    by.retain(|_, c| !c.is_empty());
    Ok(by)
}

/// More than half of both together is shared in time, and the bands touch.
fn same_call(a: &Call, b: &Call) -> bool {
    let both = a.t1.min(b.t1) - a.t0.max(b.t0);
    let bands = match (band(a), band(b)) { (Some(x), Some(y)) => x.0 < y.1 && y.0 < x.1, _ => true };
    bands && both > 0.5 * (a.t1.max(b.t1) - a.t0.min(b.t0))
}

fn band(c: &Call) -> Option<(f64, f64)> { c.f1.filter(|f| *f > 0.0).map(|f1| (c.f0.unwrap_or(0.0), f1)) }

/// Looks of all these calls; those without one (silence, damaged file) are left out. None = cancelled.
fn looks_of(cat: &Arc<Mutex<Catalog>>, by: &ByRecording, scale: &Scale, floor: f64, p: &mut Progress) -> Result<Option<Vec<(Call, Look)>>, String> {
    let ids: Vec<i64> = by.keys().copied().collect();
    let mut out: HashMap<i64, Vec<(Call, Look)>> = HashMap::new();
    let finished = each(cat, &ids, p, |id, path, cancel| {
        let mut l = Looker::default();
        let info = audio::info(path).map_err(err)?;
        let whole = info.seconds.is_none_or(|d| d <= WHOLE_S);
        let _room = whole.then(|| room(&info, info.seconds.unwrap_or(f64::INFINITY)));
        let all = if whole { Some(audio::read_mono(path, 0.0, f64::INFINITY).map_err(err)?) } else { None };
        let mut out = Vec::new();
        for c in &by[&id] {
            if cancel.load(Ordering::SeqCst) { return Err("cancelled".into()); }
            let look = match &all {
                Some((x, sr)) => l.look(x, *sr, c.t0, c.t1, band(c), floor, scale),
                None => {
                    let pad = ((c.t1 - c.t0) / 2.0).max(1.5) + 0.2;
                    let from = (c.t0 - pad).max(0.0);
                    let (x, sr) = audio::read_mono(path, from, c.t1 + pad).map_err(err)?;
                    l.look(&x, sr, c.t0 - from, c.t1 - from, band(c), floor, scale)
                }
            };
            if let Some(look) = look { out.push((c.clone(), look)); }
        }
        Ok(out)
    }, |_, id, v| { out.insert(id, v); Ok(0) })?;
    // in the order of the recordings, whatever thread was first: the same calls give the same groups
    Ok(finished.then(|| ids.iter().filter_map(|i| out.remove(i)).flatten().collect()))
}

fn scale_of<'a>(calls: impl Iterator<Item = &'a Call>, floor: f64) -> Scale {
    Scale::of(&calls.map(|c| { let (a, b) = band(c).unwrap_or((floor.max(100.0), 12_000.0)); (a, b, c.t1 - c.t0) }).collect::<Vec<_>>())
}

fn enough(n: usize, what: &str) -> Result<(), String> {
    if n == 0 { return Err(format!("the view has no {what}")); }
    if n > MAX_CALLS { return Err(format!("{n} calls are too many at once (at most {MAX_CALLS}); filter the view or raise the least score")); }
    Ok(())
}

fn det(c: &Call, class: String, score: f64) -> runs::Det { runs::Det { t0: c.t0, t1: c.t1, f0: c.f0, f1: c.f1, class, score: (score * 1e4).round() / 1e4 } }

/// Write a new run at once; every recording of the task counts as seen. What the same task wrote
/// before SignaVis was closed in the middle of it goes (`at` tells the tasks apart).
fn keep(cat: &Arc<Mutex<Catalog>>, spec: &runs::RunSpec, at: i64, ids: &[i64], mut dets: HashMap<i64, Vec<runs::Det>>) -> Result<(), String> {
    let c = &mut *cat.lock().map_err(err)?;
    let before = c.conn.prepare("SELECT id FROM run WHERE kind = ?1 AND model = ?2 AND json_valid(params_json) AND json_extract(params_json, '$.at') = ?3").map_err(err)?
        .query_map((&spec.kind, &spec.model, at), |r| r.get(0)).map_err(err)?.collect::<Result<Vec<i64>, _>>().map_err(err)?;
    for id in before { runs::delete_run(c, id).map_err(err)?; }
    let run = runs::ensure_run(c, spec).map_err(err)?;
    for id in ids { runs::store_results(c, run, *id, &dets.remove(id).unwrap_or_default()).map_err(err)?; }
    Ok(())
}

fn parallel<T: Sync, R: Send>(x: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let part = x.len().div_ceil(std::thread::available_parallelism().map_or(4, |n| n.get()).saturating_sub(2).clamp(1, 8)).max(1);
    std::thread::scope(|s| {
        let f = &f;
        let h: Vec<_> = x.chunks(part).map(|c| s.spawn(move || c.iter().map(f).collect::<Vec<_>>())).collect();
        h.into_iter().flat_map(|h| h.join().expect("comparing calls")).collect()
    })
}

fn median(mut v: Vec<f64>) -> f64 { aw_analysis::percentile(&mut v, 0.5) }
fn length_text(s: f64) -> String { if s < 0.1 { format!("{:.0} ms", s * 1000.0) } else if s < 10.0 { format!("{s:.1} s") } else { format!("{s:.0} s") } }

pub(crate) fn run_group(j: GroupJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    let by = open_calls(cat, &j.source, ids)?;
    enough(by.values().map(|v| v.len()).sum(), "calls without a label to group")?;
    p.skip(ids.len() - by.len());
    let scale = scale_of(by.values().flatten(), j.floor_hz);
    let Some(calls) = looks_of(cat, &by, &scale, j.floor_hz, p)? else { return Ok(false) };
    let (calls, only): (Vec<Call>, Vec<Look>) = calls.into_iter().unzip();
    p.note("comparing the calls…");
    let Some(g) = looks::group(&only, j.cut, j.min_size, &p.cancel) else { return Ok(false) };
    // "Group 03 · 4.1 kHz · 0.3 s": tells the groups apart before they have a name
    let digits = g.groups.to_string().len();
    let names: Vec<String> = (0..g.groups).map(|k| {
        let of = |f: fn(&Look) -> f64| median(only.iter().zip(&g.group).filter(|x| *x.1 == Some(k)).map(|x| f(x.0)).collect());
        format!("Group {:0digits$} · {:.1} kHz · {}", k + 1, of(|l| l.freq) / 1000.0, length_text(of(|l| l.seconds)))
    }).collect();
    let mut dets: HashMap<i64, Vec<runs::Det>> = HashMap::new();
    for (i, c) in calls.iter().enumerate() {
        dets.entry(c.recording_id).or_default().push(det(c, g.group[i].map_or(UNGROUPED.into(), |k| names[k].clone()), g.score[i]));
    }
    let spec = runs::RunSpec { kind: "detector".into(), model: format!("Groups: {}", j.name.trim()), model_version: Some("1".into()),
        params_json: serde_json::json!({ "groups": g.groups, "cut": j.cut, "minSize": j.min_size, "from": j.source, "at": p.created }).to_string() };
    if p.cancel.load(Ordering::SeqCst) { return Ok(false); }
    keep(cat, &spec, p.created, &by.keys().copied().collect::<Vec<_>>(), dets)?;
    p.found(g.groups);
    Ok(true)
}

pub(crate) fn run_name(j: NameJob, cat: &Arc<Mutex<Catalog>>, ids: &[i64], p: &mut Progress) -> Result<bool, String> {
    let by = open_calls(cat, &j.source, ids)?;
    enough(by.values().map(|v| v.len()).sum(), "calls without a label to name")?;
    // the labels of the whole project are examples, not only those of the view
    let labels = calls_of(cat, &Source::Labels, None)?;
    if labels.is_empty() { return Err("there are no labels to learn from: label some calls of every species first".into()); }
    p.skip(ids.len() - by.len());
    p.more(labels.len());
    let scale = scale_of(by.values().chain(labels.values()).flatten(), j.floor_hz);
    let Some(learnt) = looks_of(cat, &labels, &scale, j.floor_hz, p)? else { return Ok(false) };
    let mut classes: Vec<String> = learnt.iter().map(|c| c.0.class.clone()).collect::<HashSet<_>>().into_iter().collect();
    classes.sort();
    let examples: Vec<Example> = learnt.into_iter().map(|(c, look)| Example { class: classes.binary_search(&c.class).unwrap_or(0), recording: c.recording_id, look }).collect();
    let Some(calls) = looks_of(cat, &by, &scale, j.floor_hz, p)? else { return Ok(false) };
    p.note("comparing the calls…");
    let (mut dets, mut named): (HashMap<i64, Vec<runs::Det>>, usize) = (HashMap::new(), 0);
    let found = parallel(&calls, |c| if p.cancel.load(Ordering::SeqCst) { None } else { looks::name(&c.1, &examples, None) });
    if p.cancel.load(Ordering::SeqCst) { return Ok(false); }
    for ((c, _), name) in calls.iter().zip(found) {
        let Some((k, s)) = name.filter(|x| x.1 >= j.min_score) else { continue };
        dets.entry(c.recording_id).or_default().push(det(c, classes[k].clone(), s));
        named += 1;
    }
    let checked: Vec<serde_json::Value> = looks::check(&examples, classes.len()).into_iter().zip(&classes).filter(|x| x.0.0 > 0)
        .map(|((n, right), c)| serde_json::json!([c, n, right])).collect();
    let spec = runs::RunSpec { kind: "classifier".into(), model: format!("By my labels: {}", j.name.trim()), model_version: Some("1".into()),
        params_json: serde_json::json!({ "minScore": j.min_score, "from": j.source, "examples": examples.len(), "calls": calls.len(), "check": checked, "at": p.created }).to_string() };
    if p.cancel.load(Ordering::SeqCst) { return Ok(false); }
    keep(cat, &spec, p.created, &by.keys().copied().collect::<Vec<_>>(), dets)?;
    p.found(named);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analysis::tests::Tmp;
    use aw_catalog::machine_name;

    /// Three recordings; in each a rising call, a falling one and a rising one again, every 2 s.
    fn project(dir: &std::path::Path) -> (Arc<Mutex<Catalog>>, Vec<i64>, i64) {
        std::fs::create_dir_all(dir).unwrap();
        let mut cat = Catalog::open_in_memory().unwrap();
        let root = cat.add_root("r", "referenced", &machine_name(), &dir.to_string_lossy()).unwrap();
        let run = runs::ensure_run(&cat, &runs::RunSpec { kind: "detector".into(), model: "Energy detector: x".into(), model_version: None, params_json: "{}".into() }).unwrap();
        let mut ids = Vec::new();
        for r in 0..3u32 {
            let name = format!("R{r}.wav");
            let mut seed = 7 + r;
            let x: Vec<f32> = (0..24_000 * 14).map(|k| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let t = k as f64 / 24_000.0;
                let (n, u) = ((t / 2.0) as usize, t % 2.0 - 1.0);
                let f = if n % 2 == 0 { 2000.0 * u + 4000.0 * u * u } else { 4400.0 * u - 4000.0 * u * u };
                (if (0.0..0.3).contains(&u) { 0.2 * (2.0 * std::f64::consts::PI * f).sin() } else { 0.0 } + 0.01 * (seed as f64 / 4_294_967_296.0 - 0.5)) as f32
            }).collect();
            audio::write_wav(&dir.join(&name), &[x], 24_000, audio::SampleFormat::Pcm16, None).unwrap();
            cat.conn.execute("INSERT INTO asset(uid, root_id, rel_path, size, mtime) VALUES (?1, ?2, ?1, 1, 0)", (&name, root)).unwrap();
            let asset = cat.conn.last_insert_rowid();
            cat.conn.execute("INSERT INTO recording(uid, asset_id, source, start_ms, duration_s) VALUES (?1, ?2, 'file', 0, 14)", (&name, asset)).unwrap();
            let id = cat.conn.last_insert_rowid();
            let dets: Vec<runs::Det> = (0..7).map(|n| runs::Det { t0: n as f64 * 2.0 + 1.0, t1: n as f64 * 2.0 + 1.3, f0: Some(1500.0), f1: Some(5000.0), class: "Signal".into(), score: 0.9 }).collect();
            runs::store_results(&mut cat, run, id, &dets).unwrap();
            ids.push(id);
        }
        (Arc::new(Mutex::new(cat)), ids, run)
    }
    fn result(cat: &Arc<Mutex<Catalog>>, model: &str) -> (Vec<Call>, serde_json::Value) {
        let c = cat.lock().unwrap();
        let run = runs::list_runs(&c).unwrap().into_iter().find(|r| r.model == model).expect("run");
        let json: String = c.conn.query_row("SELECT params_json FROM run WHERE id = ?1", [run.id], |r| r.get(0)).unwrap();
        (store::calls(&c, &Filter::default(), &Source::Run { run_id: run.id, min_score: 0.0 }, 0, 0.0, 100).unwrap().0, serde_json::from_str(&json).unwrap())
    }

    #[test]
    fn calls_are_grouped_named_and_moved() {
        let dir = Tmp::new("looks");
        let (cat, ids, run_id) = project(&dir.0);
        let job = runs::create_job(&cat.lock().unwrap(), "group", "{}", "{}").unwrap();
        let source = Source::Run { run_id, min_score: 0.5 };
        let mut p = Progress::silent(job, ids.len());
        let g = GroupJob { name: "Energy".into(), source: source.clone(), floor_hz: 250.0, cut: 0.65, min_size: 3 };
        assert!(run_group(g.clone(), &cat, &ids, &mut p).unwrap());
        assert_eq!((p.event().detections, p.event().done), (2, 3));
        // SignaVis was closed before the task was noted as done: once more, but one result
        assert!(run_group(g.clone(), &cat, &ids, &mut Progress::silent(job, ids.len())).unwrap());
        assert_eq!(runs::list_runs(&cat.lock().unwrap()).unwrap().iter().filter(|r| r.model == "Groups: Energy").count(), 1);
        let (calls, _) = result(&cat, "Groups: Energy");
        assert_eq!(calls.len(), 21);
        let of = |up: bool| calls.iter().filter(|c| (((c.t0 / 2.0) as usize) % 2 == 0) == up).map(|c| c.class.clone()).collect::<HashSet<_>>();
        assert_eq!(of(true).len(), 1);
        assert_eq!(of(false).len(), 1);
        assert!(of(true).iter().next().unwrap().starts_with("Group 1 · "), "the larger one: {:?}", of(true));

        // names go to the group and can be taken back
        let up = of(true).into_iter().next().unwrap();
        let run = { let c = cat.lock().unwrap(); runs::list_runs(&c).unwrap().into_iter().find(|r| r.model == "Groups: Energy").unwrap().id };
        let moved = runs::move_class(&mut cat.lock().unwrap(), run, runs::Which::Class(up.clone()), "Riser").unwrap();
        assert_eq!(moved.len(), 12);
        assert_eq!(result(&cat, "Groups: Energy").0.iter().filter(|c| c.class == "Riser").count(), 12);
        for (from, ids) in moved.iter().fold(HashMap::<String, Vec<i64>>::new(), |mut m, (id, from)| { m.entry(from.clone()).or_default().push(*id); m }) {
            runs::move_class(&mut cat.lock().unwrap(), run, runs::Which::Ids(ids), &from).unwrap();
        }
        assert_eq!(result(&cat, "Groups: Energy").0.iter().filter(|c| c.class == up).count(), 12);

        // only the first two recordings are labelled; the third learns from them
        assert!(run_name(NameJob { name: "Energy".into(), source: source.clone(), floor_hz: 0.0, min_score: 0.4 }, &cat, &ids, &mut Progress::silent(job, 3)).is_err(), "no labels yet");
        cat.lock().unwrap().conn.execute("INSERT INTO label_set(id, uid, name, created_at, updated_at) VALUES (1, 'own', 'Mine', 0, 0)", ()).unwrap();
        for &rec in &ids[..2] {
            for n in 0..7 {
                cat.lock().unwrap().conn.execute("INSERT INTO label(label_set_id, uid, recording_id, t0, t1, f0, f1, class, polarity, created_at, updated_at) VALUES (1, ?1, ?2, ?3, ?4, 1500, 5000, ?5, 'present', 0, 0)",
                    (format!("{rec}-{n}"), rec, n as f64 * 2.0 + 1.0, n as f64 * 2.0 + 1.3, if n % 2 == 0 { "Up" } else { "Down" })).unwrap();
            }
        }
        let mut p = Progress::silent(job, 1);
        assert!(run_name(NameJob { name: "Energy".into(), source, floor_hz: 0.0, min_score: 0.4 }, &cat, &ids[2..], &mut p).unwrap());
        let (calls, params) = result(&cat, "By my labels: Energy");
        assert_eq!(calls.iter().map(|c| c.class.as_str()).collect::<Vec<_>>(), ["Up", "Down", "Up", "Down", "Up", "Down", "Up"]);
        assert_eq!(params["check"], serde_json::json!([["Down", 6, 6], ["Up", 8, 8]]));
        assert_eq!(p.event().done, 3, "one recording and the two with labels");
        // what has a label is not suggested again
        let source = Source::Run { run_id, min_score: 0.0 };
        run_group(GroupJob { name: "Rest".into(), source: source.clone(), ..g }, &cat, &ids, &mut Progress::silent(job, 3)).unwrap();
        assert!(result(&cat, "Groups: Rest").0.iter().all(|c| c.recording_id == ids[2]));
        assert!(run_name(NameJob { name: "None".into(), source, floor_hz: 0.0, min_score: 0.4 }, &cat, &ids[..2], &mut Progress::silent(job, 2)).is_err(), "everything is labelled");
    }

    /// Powdermill, as experiments/2026-12-23-call-groups in the lab: the numbers named in aw-analysis::looks.
    /// POWDERMILL=<dir> cargo test --release powdermill -- --ignored --nocapture
    #[test]
    #[ignore]
    fn powdermill() {
        let Some(root) = std::env::var_os("POWDERMILL").map(std::path::PathBuf::from) else { return };
        let mut segs = Vec::new();
        for r in 1..=4i64 {
            let mut f: Vec<_> = std::fs::read_dir(root.join(format!("wav_Files/Recording_{r}"))).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "wav")).collect();
            f.sort();
            segs.extend(f.into_iter().map(|p| (r, p)));
        }
        // PM_WINDOWS: calls without their frequency range, in 3-s windows like BirdNET's
        let windows = std::env::var_os("PM_WINDOWS").is_some();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let boxes = |r: i64, wav: &std::path::Path| -> Vec<(f64, f64, f64, f64, String)> {
            let t = std::fs::read_to_string(root.join(format!("annotation_Files/Recording_{r}/{}.Table.1.selections.txt", wav.file_stem().unwrap().to_string_lossy()))).unwrap();
            let head: Vec<&str> = t.lines().next().unwrap().split('\t').collect();
            let at = |n: &str| head.iter().position(|h| *h == n).unwrap();
            let k = [at("Begin Time (s)"), at("End Time (s)"), at("Low Freq (Hz)"), at("High Freq (Hz)"), at("Species")];
            t.lines().skip(1).map(|l| { let c: Vec<&str> = l.split('\t').collect(); let n = |i: usize| c[k[i]].parse::<f64>().unwrap(); (n(0), n(1), n(2), n(3), c[k[4]].trim().to_string()) }).filter(|b| b.1 - b.0 >= 0.01 && b.3 - b.2 >= 50.0).collect()
        };
        let scale = Scale::of(&segs.iter().flat_map(|(r, p)| boxes(*r, p)).map(|b| (b.2, b.3, b.1 - b.0)).collect::<Vec<_>>());
        println!("{scale:?}");
        let t = std::time::Instant::now();
        let mut all: Vec<(usize, i64, String, Look)> = std::thread::scope(|s| {
            let hs: Vec<_> = (0..6).map(|_| s.spawn(|| {
                let mut out = Vec::new();
                let mut l = Looker::default();
                loop {
                    let i = next.fetch_add(1, Ordering::SeqCst);
                    let Some((r, p)) = segs.get(i) else { return out };
                    let (x, sr) = audio::read_mono(p, 0.0, f64::INFINITY).unwrap();
                    for b in boxes(*r, p) {
                        let mid = (b.0 + b.1) / 2.0;
                        let look = if windows { l.look(&x, sr, (mid - 1.5).max(0.0), mid + 1.5, None, 250.0, &scale) } else { l.look(&x, sr, b.0, b.1, Some((b.2, b.3)), 0.0, &scale) };
                        if let Some(k) = look { out.push((i, *r, b.4, k)); }
                    }
                }
            })).collect();
            hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
        });
        all.sort_by_key(|a| a.0);
        println!("{} calls in {:.1} s", all.len(), t.elapsed().as_secs_f64());
        let mut classes: Vec<String> = all.iter().map(|a| a.2.clone()).collect(); classes.sort(); classes.dedup();
        let ex: Vec<Example> = all.iter().map(|a| Example { class: classes.binary_search(&a.2).unwrap(), recording: a.1, look: a.3.clone() }).collect();
        let t = std::time::Instant::now();
        let named: Vec<(usize, bool, f64)> = parallel(&ex, |e| ex.iter().any(|o| o.class == e.class && o.recording != e.recording)
            .then(|| { let (c, s) = looks::name(&e.look, &ex, Some(e.recording)).unwrap(); (e.recording as usize, c == e.class, s) })).into_iter().flatten().collect();
        let acc = |r: usize| { let v: Vec<_> = named.iter().filter(|n| n.0 == r).collect(); v.iter().filter(|n| n.1).count() as f64 / v.len() as f64 };
        println!("naming per recording {:.3} {:.3} {:.3} {:.3}, mean {:.3} ({:.1} s)", acc(1), acc(2), acc(3), acc(4), (1..5).map(acc).sum::<f64>() / 4.0, t.elapsed().as_secs_f64());
        for m in [0.3, 0.4, 0.5, 0.6, 0.7] { let v: Vec<_> = named.iter().filter(|n| n.2 >= m).collect(); println!("  score >= {m}: {:.2} named, {:.2} right", v.len() as f64 / named.len() as f64, v.iter().filter(|n| n.1).count() as f64 / v.len() as f64); }
        let ls: Vec<Look> = all.iter().map(|a| a.3.clone()).collect();
        let part: Vec<usize> = (0..3000).map(|i| i * ls.len() / 3000).collect();
        for (what, ix) in [("3000", part), ("all", if windows { vec![] } else { (0..ls.len()).collect() })] {
            if ix.is_empty() { continue; }
            for cut in [0.5, 0.65, 0.8, 1.0] {
                let t = std::time::Instant::now();
                let g = looks::group(&ix.iter().map(|&i| ls[i].clone()).collect::<Vec<_>>(), cut, 3, &Default::default()).unwrap();
                let mut c: HashMap<(usize, &str), usize> = HashMap::new();
                let mut inside = 0;
                for (k, g) in g.group.iter().enumerate() { if let Some(g) = g { *c.entry((*g, all[ix[k]].2.as_str())).or_default() += 1; inside += 1; } }
                let mut best = vec![0; g.groups];
                for ((g, _), n) in c { best[g] = best[g].max(n); }
                let right: usize = best.iter().sum();
                println!("  {what} cut {cut}: {} groups, {:.2} in groups, purity {:.2}, effort {:.2} ({:.1} s)", g.groups, inside as f64 / ix.len() as f64, right as f64 / inside as f64,
                    (g.groups + ix.len() - right) as f64 / ix.len() as f64, t.elapsed().as_secs_f64());
            }
        }
    }
}
