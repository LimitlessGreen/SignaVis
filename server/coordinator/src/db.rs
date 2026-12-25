//! Connection pool and schema migrations.

use crate::Result;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use tokio_postgres::NoTls;

/// In order; never change one that has been released, add the next.
const MIGRATIONS: &[&str] = &[include_str!("../migrations/0001_init.sql"), include_str!("../migrations/0002_labels.sql"), include_str!("../migrations/0003_members.sql")];

/// Any number: keeps two coordinators from migrating at once.
const MIGRATION_LOCK: i64 = 0x0051_676e_6156_6973;

pub fn pool(url: &str) -> Result<Pool> {
    let manager = Manager::from_config(url.parse()?, NoTls, ManagerConfig { recycling_method: RecyclingMethod::Fast });
    Ok(Pool::builder(manager).max_size(16).build()?)
}

pub async fn migrate(pool: &Pool) -> Result<()> {
    let mut c = pool.get().await?;
    let tx = c.transaction().await?;
    tx.execute("SELECT pg_advisory_xact_lock($1)", &[&MIGRATION_LOCK]).await?;
    tx.batch_execute("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())").await?;
    let have: i32 = tx.query_one("SELECT COALESCE(MAX(version), 0) FROM schema_version", &[]).await?.get(0);
    if have as usize > MIGRATIONS.len() {
        return Err(format!("the database has schema {have}, this coordinator knows {}: install the newer version", MIGRATIONS.len()).into());
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(have as usize) {
        tx.batch_execute(sql).await?;
        tx.execute("INSERT INTO schema_version(version) VALUES ($1)", &[&(i as i32 + 1)]).await?;
        tracing::info!("database schema {}", i + 1);
    }
    tx.commit().await?;
    Ok(())
}
