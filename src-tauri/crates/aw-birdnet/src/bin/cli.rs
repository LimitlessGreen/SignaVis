//! birdnet-cli <model_dir> <file.wav> [lat lon week|0] [min_conf] [threads]
//! Prints detections as JSON lines (start, end, sci, conf, geo) and the time per window on stderr.
use aw_birdnet::{BirdNet, Options, read_wav_mono};
use std::time::Instant;

fn main() -> Result<(), aw_birdnet::Error> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 3 { eprintln!("usage: birdnet-cli <model_dir> <file.wav> [lat lon week|0] [min_conf] [threads]"); std::process::exit(2); }
    let threads = a.get(7).and_then(|s| s.parse().ok()).unwrap_or(4);
    let t0 = Instant::now();
    let mut bn = BirdNet::load(&a[1], threads)?;
    eprintln!("load {:.2} s  {}", t0.elapsed().as_secs_f64(), bn.model_id);
    let (pcm, sr) = read_wav_mono(&a[2])?;
    let geo = if a.len() >= 6 {
        let w: u32 = a[5].parse()?;
        Some(bn.geo_scores(a[3].parse()?, a[4].parse()?, (w > 0).then_some(w))?)
    } else { None };
    let o = Options { min_confidence: a.get(6).and_then(|s| s.parse().ok()).unwrap_or(0.25), ..Default::default() };
    let t1 = Instant::now();
    let det = bn.analyze(&pcm, sr, geo.as_deref(), &o)?;
    let dt = t1.elapsed().as_secs_f64();
    let dur = pcm.len() as f64 / sr as f64;
    eprintln!("analyze {:.3} s for {:.1} s audio ({:.1} ms per 3 s window)", dt, dur, dt * 1000.0 / (dur / 3.0).ceil().max(1.0));
    for d in det {
        let l = &bn.labels()[d.class];
        println!("{}", serde_json::json!({"start": d.start, "end": d.end, "scientific": l.scientific, "confidence": d.confidence, "geoscore": d.geoscore}));
    }
    Ok(())
}
