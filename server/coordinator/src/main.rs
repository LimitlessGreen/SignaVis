use clap::{Parser, Subcommand};
use signavis_coordinator::{App, Result, api, auth, db};
use std::{net::SocketAddr, path::PathBuf};

#[derive(Parser)]
#[command(version, about = "SignaVis coordinator: projects, recordings, runs and the job queue")]
struct Args {
    /// postgres://user:password@host/database
    #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
    database_url: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the service.
    Serve {
        #[arg(long, env = "SIGNAVIS_LISTEN", default_value = "127.0.0.1:8790")]
        listen: SocketAddr,
        /// Folder with the recordings (read only is enough).
        #[arg(long, env = "SIGNAVIS_DATA_DIR")]
        data_dir: PathBuf,
        /// A worker that gives no sign of life for this long loses its task.
        #[arg(long, env = "SIGNAVIS_LEASE_SECONDS", default_value_t = 120, value_parser = clap::value_parser!(u32).range(5..=3600))]
        lease_seconds: u32,
    },
    /// Access tokens.
    #[command(subcommand)]
    Token(Token),
}

#[derive(Subcommand)]
enum Token {
    /// Create a token and print it (only now); an existing one of that name is replaced.
    Create {
        name: String,
        #[arg(long, value_enum)]
        role: auth::Role,
        /// Name of a project a user becomes a member of; can be given several times.
        #[arg(long = "project")]
        projects: Vec<String>,
    },
    List,
    Revoke { name: String },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,tokio_postgres=warn".into())).with_writer(std::io::stderr).init();
    let args = Args::parse();
    let pool = db::pool(&args.database_url)?;
    db::migrate(&pool).await?;
    match args.command {
        Command::Serve { listen, data_dir, lease_seconds } => {
            let app = App::new(pool, data_dir, lease_seconds);
            app.start_background();
            let listener = tokio::net::TcpListener::bind(listen).await?;
            tracing::info!("listening on {}", listener.local_addr()?);
            axum::serve(listener, api::router(app)).with_graceful_shutdown(stop()).await?;
        }
        Command::Token(Token::Create { name, role, projects }) => {
            if role != auth::Role::User && !projects.is_empty() { return Err("--project is for the role user: administrators and workers reach every project".into()); }
            for p in &projects { if !auth::project_exists(&pool, p).await? { return Err(format!("no project “{p}”: create it first").into()); } }
            println!("{}", auth::create_token(&pool, &name, role).await?);
            for p in projects { auth::join(&pool, &name, &p).await?; }
        }
        Command::Token(Token::List) => for (name, role) in auth::list_tokens(&pool).await? { println!("{name}\t{role}"); },
        Command::Token(Token::Revoke { name }) => if !auth::revoke_token(&pool, &name).await? { return Err(format!("no token “{name}”").into()); },
    }
    Ok(())
}

/// Ctrl-C or, from Docker and systemd, SIGTERM.
async fn stop() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
