//! BirdNET model files: a folder with `model_config.json`, fetched from the SignaVis pages when files are missing.

use crate::client::{Failure, STALLED, download};
use std::path::Path;

const BASE: &str = "https://limitlessgreen.github.io/SignaVis/models/birdnet-v3.0/";
const FILES: [&str; 6] = [
    "model_config.json",
    "BirdNET+_V3.0_Global_10K_FP16_BNL.onnx",
    "BirdNET+_V3.0_Global_10K_FP16_BNL_Labels.csv",
    "BirdNET+_V3.0_Global_10K_FP16_BNL_ScoreBlacklist.json",
    "BirdNET+_Geomodel_V3.0.4_Global_10K_FP16_BNL.onnx",
    "BirdNET+_Geomodel_V3.0.4_Global_10K_FP16_BNL_Labels.txt",
];

/// False when `go_on` said no before all were there.
pub fn fetch_missing(dir: &Path, go_on: impl Fn() -> bool) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    std::fs::create_dir_all(dir)?;
    let http = reqwest::blocking::Client::new();
    for f in FILES {
        let target = dir.join(f);
        if target.is_file() { continue; }
        tracing::info!("fetching {f}");
        let url = format!("{BASE}{}", f.replace('+', "%2B"));
        // kept only when complete: a cut connection must not leave a short model
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        let (n, want) = match download(http.get(&url), tmp.as_file_mut(), STALLED, &go_on) {
            Ok(x) => x,
            Err(Failure::Stopped) => return Ok(false),
            Err(e) => return Err(format!("{f}: {e}").into()),
        };
        if want.is_some_and(|w| w != n) { return Err(format!("{f}: {n} of {} bytes", want.unwrap_or(0)).into()); }
        tmp.persist(&target)?;
    }
    Ok(true)
}
