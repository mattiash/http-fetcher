mod config;
mod fetch;
mod protocol;

use std::collections::HashMap;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, warn};

use config::Config;
use fetch::run_fetch;
use protocol::{encode, parse_input, InputMsg, OutputMsg};

#[tokio::main]
async fn main() {
    // Log to stderr only; stdout is reserved for the protocol.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::from_default_env()
                .add_directive(tracing::Level::WARN.into()),
        )
        .with_writer(std::io::stderr)
        .init();

    let cfg = Config::from_env();

    let client = build_client(&cfg);

    // Channel from fetch tasks → stdout writer.
    let (out_tx, out_rx) = mpsc::channel::<OutputMsg>(cfg.max_concurrent_requests * 2);

    // Spawn the stdout writer task.
    tokio::spawn(stdout_writer(out_rx));

    // Stdin reader.
    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();

    // Map from requestId → CancellationToken for in-flight requests.
    let mut in_flight: HashMap<String, CancellationToken> = HashMap::new();

    // Semaphore to cap concurrent fetch tasks.
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(cfg.max_concurrent_requests));

    loop {
        let line = match lines.next_line().await {
            Ok(Some(l)) => l,
            Ok(None) => break, // stdin closed
            Err(e) => {
                error!("stdin read error: {e}");
                break;
            }
        };

        let msg = match parse_input(&line) {
            Some(m) => m,
            None => {
                warn!("malformed input line: {:?}", line);
                continue;
            }
        };

        match msg {
            InputMsg::Cancel(id) => {
                if let Some(token) = in_flight.remove(&id) {
                    debug!(id = %id, "cancelling");
                    token.cancel();
                } else {
                    // Already completed or unknown; send cancelled anyway so caller isn't left waiting.
                    let _ = out_tx.send(OutputMsg::Cancelled { id }).await;
                }
            }
            InputMsg::Fetch { id, url } => {
                let token = CancellationToken::new();
                in_flight.insert(id.clone(), token.clone());

                let client = client.clone();
                let out_tx = out_tx.clone();
                let max_retries = cfg.max_retries;
                let sem = sem.clone();
                let in_flight_token = token.clone();

                tokio::spawn(async move {
                    // Acquire semaphore permit before starting the request.
                    let _permit = match sem.acquire().await {
                        Ok(p) => p,
                        Err(_) => return, // semaphore closed
                    };

                    // Check if we were cancelled while waiting for the permit.
                    if in_flight_token.is_cancelled() {
                        let _ = out_tx.send(OutputMsg::Cancelled { id }).await;
                        return;
                    }

                    run_fetch(id, url, client, max_retries, token, out_tx).await;
                });
            }
        }
    }
}

fn build_client(cfg: &Config) -> reqwest::Client {
    let mut builder = reqwest::Client::builder()
        .http2_prior_knowledge()
        .pool_max_idle_per_host(cfg.pool_idle_per_host)
        .timeout(cfg.request_timeout);

    if !cfg.verify_tls {
        builder = builder.danger_accept_invalid_certs(true);
    }

    builder.build().expect("failed to build HTTP client")
}

async fn stdout_writer(mut rx: mpsc::Receiver<OutputMsg>) {
    let stdout = tokio::io::stdout();
    let mut writer = BufWriter::new(stdout);
    let mut buf = Vec::with_capacity(4096);

    while let Some(msg) = rx.recv().await {
        buf.clear();
        encode(msg, &mut buf);
        if let Err(e) = writer.write_all(&buf).await {
            error!("stdout write error: {e}");
            return;
        }
        if let Err(e) = writer.flush().await {
            error!("stdout flush error: {e}");
            return;
        }
    }
}
