//! Messages between the coordinator and its workers (JSON over HTTP, `/api/v1/worker/…`).
//!
//! A worker claims a task (some recordings of a job) and holds it under a lease. It delivers every
//! recording on its own; each delivery and each heartbeat renews the lease. The answer 409 means the
//! task is no longer the worker's (cancelled, or the lease ran out and someone else has it): drop it.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Something a worker can compute. A job is bound to the first model that works on it, so one run
/// never mixes results of different models.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capability {
    /// Job kind, e.g. "birdnet".
    pub kind: String,
    /// Model identity as in runs, e.g. "BirdNET+ 3.0 + geo 3.0.4".
    pub model: String,
    #[serde(default)]
    pub has_geo: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRequest {
    /// Name of this worker, unique among those running.
    pub worker: String,
    pub version: String,
    pub capabilities: Vec<Capability>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: i64,
    pub lease: Uuid,
    /// The lease ends this many seconds after the last sign of life.
    pub lease_seconds: u32,
    pub job_id: i64,
    pub kind: String,
    pub params: serde_json::Value,
    /// What is left to do, in this order.
    pub recordings: Vec<Recording>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recording {
    pub id: i64,
    /// Path below the data folder, for workers that see the same folder.
    pub path: String,
    pub size: i64,
    pub start_ms: Option<i64>,
    pub local_offset_min: Option<i32>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detection {
    pub t0: f64,
    pub t1: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub f0: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub f1: Option<f64>,
    pub class: String,
    pub score: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Detections(Vec<Detection>),
    /// This recording cannot be computed (broken file …). Not for trouble around it (no network,
    /// NAS gone, no model): give the task back with `Release` then.
    Error(String),
}

/// One recording is finished.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub lease: Uuid,
    pub recording_id: i64,
    pub outcome: Outcome,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Heartbeat { pub lease: Uuid }

/// Give a task back; what was delivered stays.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub lease: Uuid,
    /// Why, unless the worker is just shutting down.
    #[serde(default)]
    pub reason: Option<String>,
    /// Not before this many seconds from now.
    #[serde(default)]
    pub delay_seconds: u32,
}
