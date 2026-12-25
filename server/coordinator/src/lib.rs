//! SignaVis coordinator: one service that knows the projects, recordings, runs and jobs of a group,
//! and hands the computing to workers. Audio stays on the file server. See server/README.md.

pub mod api;
pub mod auth;
pub mod data;
pub mod db;
pub mod error;
pub mod folders;
pub mod labels;
pub mod people;
pub mod queue;
pub mod scan;

use std::{path::PathBuf, sync::Arc, time::Duration};

pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone)]
pub struct App {
    pub pool: deadpool_postgres::Pool,
    pub data_dir: Arc<PathBuf>,
    pub lease_seconds: u32,
    pub scan_queued: Arc<tokio::sync::Notify>,
    /// Pieces of audio decoded at a time, for clients that listen and look.
    pub decoding: Arc<tokio::sync::Semaphore>,
}

impl App {
    pub fn new(pool: deadpool_postgres::Pool, data_dir: PathBuf, lease_seconds: u32) -> Self {
        Self { pool, data_dir: Arc::new(data_dir), lease_seconds, scan_queued: Default::default(),
            decoding: Arc::new(tokio::sync::Semaphore::new(std::thread::available_parallelism().map_or(2, |n| n.get().div_ceil(2)))) }
    }

    /// Scans and the watch over leases; run until the process ends.
    pub fn start_background(&self) {
        tokio::spawn(scan::runner(self.clone()));
        let app = self.clone();
        tokio::spawn(async move {
            // While the coordinator was down nobody could renew a lease: give the workers one term to report first.
            tokio::time::sleep(Duration::from_secs(app.lease_seconds as u64)).await;
            loop {
                let r = async { queue::reclaim(&mut app.pool.get().await?).await };
                if let Err(e) = r.await { tracing::error!("leases: {}", error::full(&*e)); }
                tokio::time::sleep(Duration::from_secs((app.lease_seconds as u64 / 4).max(1))).await;
            }
        });
    }
}
