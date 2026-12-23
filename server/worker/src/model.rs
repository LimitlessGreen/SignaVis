//! BirdNET model files: a folder with `model_config.json`, fetched from the SignaVis pages when files are missing.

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

pub fn fetch_missing(dir: &Path) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    std::fs::create_dir_all(dir)?;
    let http = reqwest::blocking::Client::builder().timeout(None).build()?;
    for f in FILES {
        let target = dir.join(f);
        if target.is_file() { continue; }
        tracing::info!("fetching {f}");
        let url = format!("{BASE}{}", f.replace('+', "%2B"));
        let mut r = http.get(&url).send()?.error_for_status()?;
        let want = r.content_length();
        // kept only when complete: a cut connection must not leave a short model
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        let n = r.copy_to(&mut tmp)?;
        if want.is_some_and(|w| w != n) { return Err(format!("{f}: {n} of {} bytes", want.unwrap_or(0)).into()); }
        tmp.persist(&target)?;
    }
    Ok(())
}
