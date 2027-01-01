//! Labels shared by the people of a project (`aw_catalog::share` is the other side).
//!
//! Every change gets the next number of its project (`rev`). They are given out under a lock on the
//! project that is held until the change is committed, so whoever has seen number n has seen all before.
//! A change names the number it started from. Of two changes to the same label the first one holds, but
//! an edit always beats a deletion: nobody loses work because someone else tidied up.

use crate::{error::ApiError, queue::ApiResult};
use aw_catalog::{now_ms, share::{Answer, Change, Label, Row}};
use deadpool_postgres::{Client, Transaction};
use std::collections::HashMap;

pub const MAX_CHANGES: usize = 1000;
const MAX_EXTRA: usize = 64 << 10;

const ROW: &str = r#"SELECT jsonb_build_object('uid', l.uid, 'rev', l.rev, 'createdAt', l.created_at, 'by', l.updated_by, 'label', CASE WHEN NOT l.deleted THEN
    jsonb_build_object('recording', l.recording_id, 't0', l.t0, 't1', l.t1, 'f0', l.f0, 'f1', l.f1, 'class', l.class, 'polarity', l.polarity, 'source', l.source,
                       'layer', l.layer, 'annotator', l.annotator, 'det', l.det, 'extra', l.extra) END) FROM label l"#;

fn rows(v: Vec<tokio_postgres::Row>) -> ApiResult<Vec<Row>> { v.iter().map(|r| Ok(serde_json::from_value(r.get(0))?)).collect() }

/// Changes after `after`, oldest first.
pub async fn since(c: &Client, project: i64, after: i64, limit: i64) -> ApiResult<Vec<Row>> {
    rows(c.query(&format!("{ROW} WHERE l.project_id = $1 AND l.rev > $2 ORDER BY l.rev LIMIT $3"), &[&project, &after, &limit]).await?)
}

fn check(uid: &str, l: &Label) -> Result<(), &'static str> {
    let text = |s: &str, max: usize| s.len() <= max && !s.contains('\0');
    let short = |s: &Option<String>| s.as_deref().is_none_or(|s| text(s, 200));
    let finite = |v: Option<f64>| v.is_none_or(f64::is_finite);
    let extra = l.extra.to_string();
    if uid.is_empty() || !text(uid, 200) { return Err("uid: 1 to 200 characters"); }
    if !(l.t0.is_finite() && l.t1.is_finite() && l.t1 >= l.t0 && finite(l.f0) && finite(l.f1)) { return Err("not a range of time and frequency"); }
    if !text(&l.class, 1000) || !text(&l.source, 200) || !short(&l.layer) || !short(&l.annotator) { return Err("class: at most 1000 characters; source, layer, annotator: 200"); }
    if !matches!(l.polarity.as_str(), "present" | "absent" | "unsure") { return Err("polarity: present, absent or unsure"); }
    // JSONB cannot hold the character zero.
    if !l.extra.is_object() || extra.len() > MAX_EXTRA || extra.contains("\\u0000") || l.det.as_ref().is_some_and(|d| d.run.contains('\0') || d.class.contains('\0')) { return Err("extra: an object of at most 64 KB"); }
    Ok(())
}

/// Take changes; one answer each, in order. What is refused does not keep the others from being stored.
pub async fn change(c: &mut Client, project: i64, who: &str, changes: &[Change]) -> ApiResult<Vec<Answer>> {
    if changes.len() > MAX_CHANGES { return Err(ApiError::BadRequest(format!("at most {MAX_CHANGES} changes at a time"))); }
    let tx = c.transaction().await?;
    let mut rev: i64 = tx.query_opt("SELECT label_rev FROM project WHERE id = $1 FOR NO KEY UPDATE", &[&project]).await?.ok_or(ApiError::NotFound("project"))?.get(0);
    let start = rev;
    let uids: Vec<&str> = changes.iter().map(|x| x.uid.as_str()).filter(|u| !u.contains('\0')).collect();
    let mut have: HashMap<String, Row> = rows(tx.query(&format!("{ROW} WHERE l.project_id = $1 AND l.uid = ANY($2)"), &[&project, &uids]).await?)?.into_iter().map(|r| (r.uid.clone(), r)).collect();
    let ids: Vec<i64> = changes.iter().filter_map(|x| x.label.as_ref()).map(|l| l.recording).collect();
    let known: std::collections::HashSet<i64> = tx.query("SELECT id FROM recording WHERE project_id = $1 AND id = ANY($2)", &[&project, &ids]).await?.iter().map(|r| r.get(0)).collect();
    let mut out = Vec::with_capacity(changes.len());
    for x in changes {
        let answer = |rev, other, error: Option<&str>| Answer { uid: x.uid.clone(), rev, other, error: error.map(String::from) };
        let row = have.get(&x.uid);
        let live = row.and_then(|r| r.label.as_ref());
        let a = match (&x.label, row) {
            (None, None) => answer(Some(0), None, None),
            (None, Some(r)) if live.is_none() => answer(Some(r.rev), None, None),
            (Some(l), Some(r)) if live == Some(l) => answer(Some(r.rev), None, None),   // the answer to the first try was lost
            (_, Some(r)) if live.is_some() && x.base != Some(r.rev) => answer(None, Some(r.clone()), None),
            (None, Some(_)) => {
                rev += 1;
                tx.execute("UPDATE label SET deleted = true, rev = $3, updated_at = $4, updated_by = $5 WHERE project_id = $1 AND uid = $2", &[&project, &x.uid, &rev, &now_ms(), &who]).await?;
                have.insert(x.uid.clone(), Row { uid: x.uid.clone(), rev, created_at: x.created_at, by: Some(who.into()), label: None });
                answer(Some(rev), None, None)
            }
            (Some(l), _) => {
                if let Err(e) = check(&x.uid, l) { out.push(answer(None, None, Some(e))); continue; }
                if !known.contains(&l.recording) { out.push(answer(None, None, Some("the recording is not in this project"))); continue; }
                let twin = if live.is_none() { twin(&tx, project, &x.uid, l).await? } else { None };
                if twin.is_some() { out.push(answer(None, twin, None)); continue; }
                rev += 1;
                tx.execute(
                    "INSERT INTO label(project_id, uid, recording_id, t0, t1, f0, f1, class, polarity, source, layer, annotator, det, extra, created_at, updated_at, updated_by, rev)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
                     ON CONFLICT (project_id, uid) DO UPDATE SET recording_id = excluded.recording_id, t0 = excluded.t0, t1 = excluded.t1, f0 = excluded.f0, f1 = excluded.f1, class = excluded.class,
                       polarity = excluded.polarity, source = excluded.source, layer = excluded.layer, annotator = excluded.annotator, det = excluded.det, extra = excluded.extra,
                       updated_at = excluded.updated_at, updated_by = excluded.updated_by, deleted = false, rev = excluded.rev",
                    &[&project, &x.uid, &l.recording, &l.t0, &l.t1, &l.f0, &l.f1, &l.class, &l.polarity, &l.source, &l.layer, &l.annotator,
                      &l.det.as_ref().map(serde_json::to_value).transpose()?, &l.extra, &x.created_at, &now_ms(), &who, &rev]).await?;
                have.insert(x.uid.clone(), Row { uid: x.uid.clone(), rev, created_at: x.created_at, by: Some(who.into()), label: Some(l.clone()) });
                answer(Some(rev), None, None)
            }
        };
        out.push(a);
    }
    if rev > start { tx.execute("UPDATE project SET label_rev = $2 WHERE id = $1", &[&project, &rev]).await?; }
    tx.commit().await?;
    Ok(out)
}

/// The label someone else made by deciding about the same detection. Labels of the same detection with
/// another extent are not meant (a find can be labelled as several calls), nor are other layers (a second opinion).
async fn twin(tx: &Transaction<'_>, project: i64, uid: &str, l: &Label) -> ApiResult<Option<Row>> {
    let Some(det) = &l.det else { return Ok(None) };
    let v = tx.query(&format!("{ROW} WHERE l.project_id = $1 AND l.uid <> $2 AND l.recording_id = $3 AND l.det = $4 AND NOT l.deleted
        AND l.t0 = $5 AND l.t1 = $6 AND l.f0 IS NOT DISTINCT FROM $7 AND l.f1 IS NOT DISTINCT FROM $8 AND l.layer IS NOT DISTINCT FROM $9 ORDER BY l.rev LIMIT 1"),
        &[&project, &uid, &l.recording, &serde_json::to_value(det)?, &l.t0, &l.t1, &l.f0, &l.f1, &l.layer]).await?;
    Ok(rows(v)?.pop())
}
