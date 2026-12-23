//! What a call looks like, to group similar calls and to name calls by labelled examples.
//!
//! A call becomes a small picture: dB above the background, `ROWS` bands of one frequency scale for
//! all calls (so pitch counts) × `COLS` steps from its start to its end, zero mean and unit length,
//! plus its length. Squared distance of two calls = 2 (1 − r) + 0.25 (Δ ln length)².
//!
//! Measured on Powdermill (16 052 hand-made boxes, 48 species, 4 recordings; SignaVis-lab,
//! experiments/2026-12-23-call-groups): five nearest examples name 74 % of the calls of a recording
//! that gave no example right, and 85 % of those with a score from 0.5 on (74 % of the calls).
//! Groups at a cut of 0.65 are 91 % pure and hold 91 % of the calls. In 3-s windows without a
//! frequency range only 28 % are named right (57 % from 0.5 on): too much sounds at once.

use crate::{Spectra, db, hann, percentile};
use std::sync::atomic::{AtomicBool, Ordering};

pub const ROWS: usize = 32;
pub const COLS: usize = 12;
const W_LEN: f32 = 0.5;
/// Neighbours asked for a name.
const NEAREST: usize = 5;
/// So many calls are grouped among themselves; more are put to the groups found.
const MAX_LINKED: usize = 12_000;

/// Frequency scale and time resolution shared by all calls that are compared.
#[derive(Clone, Debug, PartialEq)]
pub struct Scale { edges: Vec<f64>, window_s: f64 }

impl Scale {
    /// From the boxes (low, high in Hz, length in s) of all calls.
    pub fn of(boxes: &[(f64, f64, f64)]) -> Self {
        let q = |f: fn(&(f64, f64, f64)) -> f64, p: f64| percentile(&mut boxes.iter().map(f).collect::<Vec<_>>(), p);
        let (lo, hi, len) = if boxes.is_empty() { (300.0, 12_000.0, 0.3) } else { (q(|b| b.0, 0.02).max(10.0) * 0.9, q(|b| b.1, 0.98) * 1.1, q(|b| b.2, 0.5)) };
        let hi = hi.max(lo * 1.5);
        let up = |f: f64| (1.0 + f / 700.0).log2();
        let (a, b) = (up(lo), up(hi));
        let edges = (0..=ROWS).map(|i| 700.0 * ((a + (b - a) * i as f64 / ROWS as f64).exp2() - 1.0)).collect();
        // 16 ms for birds; shorter for short calls (bats), longer where everything is deep
        Self { edges, window_s: (len / 8.0).clamp(0.001, if hi < 2000.0 { 0.064 } else { 0.016 }) }
    }
}

#[derive(Clone, Debug)]
pub struct Look { v: Vec<f32>, /** Where most of its energy is (Hz). */ pub freq: f64, pub seconds: f64 }

/// Mean over `m` equal steps of `n` cells; between cells where there are fewer than steps.
fn pool(x: &[f32], m: usize) -> impl Iterator<Item = f32> + '_ {
    let n = x.len() as f64;
    (0..m).map(move |i| {
        let (mut a, mut b) = (i as f64 * n / m as f64, (i + 1) as f64 * n / m as f64);
        if b - a < 1.0 { let c = (a + b) / 2.0; a = (c - 0.5).max(0.0); b = (c + 0.5).min(n); }
        let (mut s, mut w) = (0.0, 0.0);
        for (k, v) in x.iter().enumerate().take((b.ceil() as usize).min(x.len())).skip(a as usize) {
            let part = b.min(k as f64 + 1.0) - a.max(k as f64);
            s += *v as f64 * part; w += part;
        }
        if w > 0.0 { (s / w) as f32 } else { 0.0 }
    })
}

#[derive(Default)]
pub struct Looker { spectra: Option<Spectra> }

impl Looker {
    /// Look of the call at t0–t1 in `x` (the recording or a passage with some surroundings).
    /// `band`: its frequency range; without one the loudest part of the passage is taken from `floor` on.
    pub fn look(&mut self, x: &[f32], rate: u32, t0: f64, t1: f64, band: Option<(f64, f64)>, floor: f64, scale: &Scale) -> Option<Look> {
        let sr = rate as f64;
        let n = ((scale.window_s * sr).round() as usize).next_power_of_two().clamp(32, 16_384);
        if self.spectra.as_ref().is_none_or(|s| s.len() != n) { self.spectra = Some(Spectra::new(hann(n))); }
        let sp = self.spectra.as_mut()?;
        let (hz, bins) = (sr / n as f64, n / 2 + 1);
        let (f0, f1) = band.unwrap_or((floor, f64::MAX));
        let lo = ((f0 / hz) as usize).max(1);
        let hi = ((f1.min(sr / 2.0) / hz).ceil() as usize + 1).min(bins);
        if hi < lo + 2 || t1 <= t0 { return None; }
        // long calls: fewer frames, they are averaged over twelve steps anyway
        let hop = ((n / 4) as f64).max((t1 - t0) * sr / 1200.0) as usize;
        let last = (x.len() / hop) as i64;
        let a = ((t0 * sr / hop as f64) as i64).clamp(0, last);
        let b = ((t1 * sr / hop as f64) as i64 + 1).clamp(0, last).max(a + 2);
        let pad = ((1.5f64).max((t1 - t0) / 2.0) * sr / hop as f64) as i64;
        let (from, to) = ((a - pad).max(0), (b + pad).min(last));
        if b > to || to - from < 3 { return None; }
        let frames: Vec<Vec<f32>> = (from..to).map(|i| sp.frame(x, i * hop as i64)[lo..hi].iter().map(|c| db(c.norm_sqr() as f64 + 1e-12) as f32).collect()).collect();
        let width = hi - lo;
        let mut column = vec![0f32; frames.len()];
        let background: Vec<f32> = (0..width).map(|k| {
            for (c, f) in column.iter_mut().zip(&frames) { *c = f[k]; }
            let mid = column.len() / 2;
            *column.select_nth_unstable_by(mid, |p, q| p.total_cmp(q)).1
        }).collect();
        let above = |i: i64, k: usize| (frames[(i - from) as usize][k] - background[k]).clamp(0.0, 40.0);
        let (mut a, mut b) = (a, b);
        if band.is_none() {
            // a window (BirdNET) holds the call somewhere: from where 5 % to where 95 % of what stands out has passed
            let e: Vec<f64> = (a..b).map(|i| (0..width).map(|k| (above(i, k) - 10.0).max(0.0) as f64).sum()).collect();
            let total: f64 = e.iter().sum();
            if total > 0.0 {
                let at = |q: f64| { let mut s = 0.0; e.iter().position(|v| { s += v; s >= total * q }).unwrap_or(0) as i64 };
                (a, b) = (a + at(0.05), (a + at(0.95) + 1).max(a + at(0.05) + 2).min(b.max(a + 2)));
            }
        }
        let (mut energy, mut weighted) = (0.0, 0.0);
        let mut v = Vec::with_capacity(ROWS * COLS + 1);
        let mut line = vec![0f32; (b - a) as usize];
        for w in scale.edges.windows(2) {
            // bins of this band, at least one; bins outside the call's own range count as silence
            let (p, q) = (((w[0] / hz) as usize).max(1), ((w[0] / hz) as usize + 1).max((w[1] / hz) as usize) + 1);
            for (i, l) in line.iter_mut().enumerate() {
                *l = (p.max(lo)..q.min(hi)).map(|k| above(a + i as i64, k - lo)).sum::<f32>() / (q - p.min(q - 1)) as f32;
            }
            v.extend(pool(&line, COLS));
        }
        for i in a..b { for k in 0..width { let e = 10f64.powf(above(i, k) as f64 / 10.0) - 1.0; energy += e; weighted += e * (k + lo) as f64 * hz; } }
        let mean = v.iter().sum::<f32>() / v.len() as f32;
        for c in v.iter_mut() { *c -= mean; }
        let len = v.iter().map(|c| c * c).sum::<f32>().sqrt();
        if len < 1e-3 || energy <= 0.0 { return None; }
        for c in v.iter_mut() { *c /= len; }
        let seconds = (b - a) as f64 * hop as f64 / sr;
        v.push(W_LEN * if band.is_some() { t1 - t0 } else { seconds }.max(1e-3).ln() as f32);
        Some(Look { v, freq: weighted / energy, seconds: if band.is_some() { t1 - t0 } else { seconds } })
    }
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut s = [0f32; 16];
    let (x, y) = (a.chunks_exact(16), b.chunks_exact(16));
    let rest: f32 = x.remainder().iter().zip(y.remainder()).map(|(p, q)| p * q).sum();
    for (p, q) in x.zip(y) { for i in 0..16 { s[i] += p[i] * q[i]; } }
    s.iter().sum::<f32>() + rest
}

/// How alike two calls are, from their squared distance: 1 = the same.
fn likeness(d2: f32) -> f64 { (1.0 - d2 as f64 / 2.0).clamp(0.0, 1.0) }

/// Calls merged so far: mean, mean square distance to it, how many.
struct Node { mean: Vec<f32>, norm: f32, var: f32, n: f32 }
/// Mean squared distance between the members of two nodes (average linkage, exact for squared distances).
fn apart(a: &Node, b: &Node) -> f32 { (a.norm + b.norm - 2.0 * dot(&a.mean, &b.mean)).max(0.0) + a.var + b.var }

#[derive(Clone, Debug, PartialEq)]
pub struct Grouped { /** Group of each call, largest group = 0; None: on its own. */ pub group: Vec<Option<usize>>, /** How near each call is to the middle of its group. */ pub score: Vec<f64>, pub groups: usize }

/// Groups of at least `min_size` calls whose members are `cut` apart on average at most. None = cancelled.
pub fn group(looks: &[Look], cut: f64, min_size: usize, cancel: &AtomicBool) -> Option<Grouped> {
    let n = looks.len();
    let linked: Vec<usize> = if n <= MAX_LINKED { (0..n).collect() } else { (0..MAX_LINKED).map(|i| i * n / MAX_LINKED).collect() };
    let mut nodes: Vec<Option<Node>> = linked.iter().map(|&i| { let v = looks[i].v.clone(); Some(Node { norm: dot(&v, &v), mean: v, var: 0.0, n: 1.0 }) }).collect();
    let mut parent: Vec<usize> = (0..linked.len()).collect();
    // nearest-neighbour chain; what is farther than the cut from everything else is finished
    let mut chain: Vec<usize> = Vec::new();
    let mut alive: Vec<usize> = (0..linked.len()).collect();
    let mut done: Vec<Node> = Vec::new();
    let mut at_done: Vec<usize> = Vec::new();
    let cut = cut as f32;
    while !alive.is_empty() {
        if cancel.load(Ordering::Relaxed) { return None; }
        if chain.is_empty() { chain.push(alive[0]); }
        let a = *chain.last()?;
        let before = chain.len().checked_sub(2).map(|i| chain[i]);
        let me = nodes[a].as_ref()?;
        let mut best = (f32::INFINITY, usize::MAX);
        for &j in &alive {
            if j == a { continue; }
            let d = apart(me, nodes[j].as_ref()?);
            if d < best.0 || (d == best.0 && Some(j) == before) { best = (d, j); }
        }
        if best.0 > cut {
            // average linkage only grows: nothing will ever come nearer to it
            alive.retain(|&j| j != a);
            at_done.push(a); done.push(nodes[a].take()?);
            chain.clear();
            continue;
        }
        if Some(best.1) != before { chain.push(best.1); continue; }
        chain.truncate(chain.len() - 2);
        let (p, q) = (nodes[a].take()?, nodes[best.1].take()?);
        let m = p.n + q.n;
        let gap = (p.norm + q.norm - 2.0 * dot(&p.mean, &q.mean)).max(0.0);
        let mean: Vec<f32> = p.mean.iter().zip(&q.mean).map(|(x, y)| (x * p.n + y * q.n) / m).collect();
        let var = (p.var * p.n + q.var * q.n) / m + gap * p.n * q.n / (m * m);
        nodes[a] = Some(Node { norm: dot(&mean, &mean), mean, var, n: m });
        parent[best.1] = a;
        alive.retain(|&j| j != best.1);
    }
    let mut order: Vec<usize> = (0..done.len()).filter(|&k| done[k].n as usize >= min_size.max(2).min(if n > MAX_LINKED { 2 } else { usize::MAX })).collect();
    order.sort_by(|&x, &y| done[y].n.total_cmp(&done[x].n));
    let root = |mut i: usize| { while parent[i] != i { i = parent[i]; } i };
    let mut of_root = vec![None; linked.len()];
    for (g, &k) in order.iter().enumerate() { of_root[at_done[k]] = Some(g); }
    let mut group: Vec<Option<usize>> = vec![None; n];
    for (i, &k) in linked.iter().enumerate() { group[k] = of_root[root(i)]; }
    if n > MAX_LINKED {
        let was_linked: std::collections::HashSet<usize> = linked.iter().copied().collect();
        for (i, l) in looks.iter().enumerate() {
            if was_linked.contains(&i) { continue; }
            if cancel.load(Ordering::Relaxed) { return None; }
            let me = Node { norm: dot(&l.v, &l.v), mean: l.v.clone(), var: 0.0, n: 1.0 };
            group[i] = order.iter().enumerate().map(|(g, &k)| (apart(&me, &done[k]), g)).filter(|x| x.0 <= cut).min_by(|x, y| x.0.total_cmp(&y.0)).map(|x| x.1);
        }
    }
    // sizes with everybody in: drop small groups, largest first
    let mut size = vec![0usize; order.len()];
    for g in group.iter().flatten() { size[*g] += 1; }
    let mut rank: Vec<usize> = (0..order.len()).filter(|&g| size[g] >= min_size.max(2)).collect();
    rank.sort_by_key(|&g| std::cmp::Reverse(size[g]));
    let mut new = vec![None; order.len()];
    for (r, &g) in rank.iter().enumerate() { new[g] = Some(r); }
    let score = (0..n).map(|i| group[i].map_or(0.0, |g| {
        let (c, v) = (&done[order[g]], &looks[i].v);
        likeness((c.norm + dot(v, v) - 2.0 * dot(&c.mean, v)).max(0.0))
    })).collect();
    Some(Grouped { group: group.into_iter().map(|g| g.and_then(|g| new[g])).collect(), score, groups: rank.len() })
}

/// A labelled call: which class, from which recording.
pub struct Example { pub class: usize, pub recording: i64, pub look: Look }

/// Name of a call by the examples nearest to it: (class, score 0–1). Examples of recording `without` do not count.
pub fn name(l: &Look, examples: &[Example], without: Option<i64>) -> Option<(usize, f64)> {
    let mut near: Vec<(f32, usize)> = Vec::with_capacity(NEAREST + 1);
    let own = dot(&l.v, &l.v);
    for e in examples {
        if Some(e.recording) == without { continue; }
        let d = (own + dot(&e.look.v, &e.look.v) - 2.0 * dot(&l.v, &e.look.v)).max(0.0);
        if near.len() == NEAREST && d >= near[NEAREST - 1].0 { continue; }
        let at = near.partition_point(|x| x.0 <= d);
        near.insert(at, (d, e.class));
        near.truncate(NEAREST);
    }
    let weight = |d: f32| 1.0 / (1e-3 + d as f64);
    let all: f64 = near.iter().map(|x| weight(x.0)).sum();
    let mut best: Option<(usize, f64, f32)> = None;
    for &(d, c) in &near {
        if best.is_some_and(|b| b.0 == c) { continue; }
        let w: f64 = near.iter().filter(|x| x.1 == c).map(|x| weight(x.0)).sum();
        if best.is_none_or(|b| w > b.1) { best = Some((c, w, d)); }
    }
    best.map(|(c, w, d)| (c, w / all * likeness(d)))
}

/// Every example named by those of the other recordings: per class (calls, named right).
/// A class known from one recording only cannot be checked and counts as 0 of 0.
pub fn check(examples: &[Example], classes: usize) -> Vec<(usize, usize)> {
    let mut out = vec![(0, 0); classes];
    let elsewhere: std::collections::HashSet<usize> = (0..classes).filter(|&c| {
        let mut r = examples.iter().filter(|e| e.class == c).map(|e| e.recording);
        r.next().is_some_and(|first| r.any(|x| x != first))
    }).collect();
    // thousands of labels: a part of them tells enough
    let step = (examples.len() / 3000).max(1);
    for e in examples.iter().step_by(step).filter(|e| elsewhere.contains(&e.class)) {
        out[e.class].0 += 1;
        if name(&e.look, examples, Some(e.recording)).is_some_and(|x| x.0 == e.class) { out[e.class].1 += 1; }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    const SR: u32 = 32_000;

    /// Sweeps f0 → f1 (Hz) of 0.3 s at each start, over noise.
    fn scene(calls: &[(f64, f64, f64, f64)], seconds: usize) -> Vec<f32> {
        let mut seed = 5u32;
        (0..SR as usize * seconds).map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let t = i as f64 / SR as f64;
            let mut v = 0.01 * (seed as f64 / 4_294_967_296.0 - 0.5);
            for &(a, f0, f1, g) in calls { let u = t - a; if (0.0..0.3).contains(&u) { v += g * (2.0 * std::f64::consts::PI * (f0 * u + (f1 - f0) * u * u / 0.6)).sin(); } }
            v as f32
        }).collect()
    }
    fn looks(calls: &[(f64, f64, f64, f64)], boxed: bool) -> Vec<Look> {
        let x = scene(calls, calls.len() * 2 + 2);
        let boxes: Vec<_> = calls.iter().map(|c| (c.1.min(c.2) - 300.0, c.1.max(c.2) + 300.0)).collect();
        let s = Scale::of(&boxes.iter().map(|b| (b.0, b.1, 0.3)).collect::<Vec<_>>());
        let mut l = Looker::default();
        calls.iter().zip(&boxes).map(|(c, b)| if boxed { l.look(&x, SR, c.0, c.0 + 0.3, Some(*b), 0.0, &s) } else { l.look(&x, SR, c.0 - 0.5, c.0 + 1.0, None, 300.0, &s) }.unwrap()).collect()
    }
    /// Rising, falling and higher rising calls in turn, loud and quiet.
    fn three_kinds(n: usize) -> Vec<(f64, f64, f64, f64)> {
        (0..n).map(|i| { let g = [0.3, 0.05][i % 2]; let t = 1.0 + 2.0 * i as f64; let j = (i % 5) as f64 * 20.0;
            match i % 3 { 0 => (t, 2000.0 + j, 4000.0 + j, g), 1 => (t, 4000.0 + j, 2000.0 + j, g), _ => (t, 6000.0 + j, 8000.0 + j, g) } }).collect()
    }
    const GO: AtomicBool = AtomicBool::new(false);

    #[test]
    fn groups_by_shape_and_pitch_not_by_loudness() {
        for boxed in [true, false] {
            let l = looks(&three_kinds(24), boxed);
            let g = group(&l, 0.65, 3, &GO).unwrap();
            assert_eq!(g.groups, 3, "{:?}", g.group);
            for i in 0..24 { assert!(g.group[i].is_some() && g.group[i] == g.group[i % 3], "{:?}", g.group); }
            assert!(g.score.iter().all(|s| *s > 0.6), "{:?}", g.score);
        }
        let l = looks(&three_kinds(24), true);
        assert!((l[0].freq - 3000.0).abs() < 400.0 && (l[2].freq - 7000.0).abs() < 400.0, "{} {}", l[0].freq, l[2].freq);
        assert!(group(&l, 0.65, 3, &AtomicBool::new(true)).is_none(), "cancelled");
        assert_eq!(group(&[], 0.65, 3, &GO).unwrap().groups, 0);
    }

    #[test]
    fn small_groups_and_single_calls_stay_out() {
        let mut c = three_kinds(8);          // 3 + 3 + 2
        c.push((17.0, 1500.0, 1500.0, 0.3)); // alone
        let g = group(&looks(&c, true), 0.65, 3, &GO).unwrap();
        assert_eq!((g.groups, g.group[2], g.group[8]), (2, None, None));
    }

    #[test]
    fn examples_name_calls_and_are_checked_across_recordings() {
        let l = looks(&three_kinds(30), true);
        let ex: Vec<Example> = l[..18].iter().enumerate().map(|(i, l)| Example { class: i % 3, recording: (i / 6) as i64, look: l.clone() }).collect();
        for (i, l) in l.iter().enumerate().skip(18) {
            let (c, s) = name(l, &ex, None).unwrap();
            assert!(c == i % 3 && s > 0.6, "{i}: {c} {s}");
        }
        assert_eq!(check(&ex, 3), vec![(6, 6); 3]);
        // one recording only: nothing to check against
        let one: Vec<Example> = ex.into_iter().map(|e| Example { recording: 1, ..e }).collect();
        assert_eq!(check(&one, 3), vec![(0, 0); 3]);
        assert!(name(&l[0], &[], None).is_none());
    }

    #[test]
    fn nothing_there_has_no_look() {
        let s = Scale::of(&[(1000.0, 4000.0, 0.3)]);
        let mut l = Looker::default();
        assert!(l.look(&vec![0.0; 64_000], SR, 0.5, 0.8, Some((1000.0, 4000.0)), 0.0, &s).is_none(), "silence");
        let x = scene(&[(1.0, 2000.0, 3000.0, 0.3)], 3);
        assert!(l.look(&x, SR, 1.0, 1.3, Some((17_000.0, 20_000.0)), 0.0, &s).is_none(), "above Nyquist");
        assert!(l.look(&x, SR, 9.0, 9.3, Some((1000.0, 4000.0)), 0.0, &s).is_none(), "behind the end");
    }
}
