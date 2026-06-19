use std::time::Duration;

use rand::Rng;
use bytes::Bytes;
use reqwest::Client;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::protocol::OutputMsg;

const RETRIABLE_STATUSES: &[u16] = &[429, 502, 503, 504];
const BASE_BACKOFF_MS: u64 = 100;

pub async fn run_fetch(
    id: String,
    url: String,
    client: Client,
    max_retries: u32,
    cancel: CancellationToken,
    tx: mpsc::Sender<OutputMsg>,
) {
    let mut attempt = 0u32;

    loop {
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = tx.send(OutputMsg::Cancelled { id }).await;
                return;
            }
            r = client.get(&url).send() => r,
        };

        match result {
            Ok(resp) => {
                let status = resp.status();

                // Read the body, checking for cancellation concurrently.
                let body_result = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => {
                        let _ = tx.send(OutputMsg::Cancelled { id }).await;
                        return;
                    }
                    b = resp.bytes() => b,
                };

                let body = match body_result {
                    Ok(b) => b,
                    Err(e) => {
                        let code = if e.is_timeout() { "TIMEOUT" } else { "CONN_ERROR" };
                        handle_retriable_or_error(
                            &id, &url, &client, max_retries, &cancel, &tx,
                            &mut attempt, code.to_string(), Bytes::new(),
                        )
                        .await;
                        return;
                    }
                };

                if status.is_success() {
                    debug!(id = %id, status = %status, "ok");
                    let _ = tx.send(OutputMsg::Ok { id, body }).await;
                    return;
                }

                let code = status.as_u16();
                if RETRIABLE_STATUSES.contains(&code) && attempt < max_retries {
                    attempt += 1;
                    warn!(id = %id, status = %code, attempt, "retriable error, will retry");
                    let _ = tx.send(OutputMsg::Retrying {
                        id: id.clone(),
                        status: code,
                        attempt,
                        body: body.clone(),
                    }).await;
                    sleep_backoff(attempt).await;
                } else {
                    debug!(id = %id, status = %code, "final error");
                    let _ = tx.send(OutputMsg::Error {
                        id,
                        code: code.to_string(),
                        body,
                    }).await;
                    return;
                }
            }
            Err(e) => {
                let code = if e.is_timeout() {
                    "TIMEOUT".to_string()
                } else {
                    "CONN_ERROR".to_string()
                };
                if attempt < max_retries {
                    attempt += 1;
                    warn!(id = %id, error = %e, attempt, "network error, will retry");
                    let _ = tx.send(OutputMsg::Retrying {
                        id: id.clone(),
                        status: 0,
                        attempt,
                        body: Bytes::new(),
                    }).await;
                    // Check cancellation during backoff.
                    tokio::select! {
                        biased;
                        _ = cancel.cancelled() => {
                            let _ = tx.send(OutputMsg::Cancelled { id }).await;
                            return;
                        }
                        _ = sleep_backoff(attempt) => {}
                    }
                } else {
                    warn!(id = %id, error = %e, "final network error");
                    let _ = tx.send(OutputMsg::Error {
                        id,
                        code,
                        body: Bytes::new(),
                    }).await;
                    return;
                }
            }
        }
    }
}

/// Helper for the body-read error path that mirrors the retry/error logic.
async fn handle_retriable_or_error(
    id: &str,
    _url: &str,
    _client: &Client,
    max_retries: u32,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<OutputMsg>,
    attempt: &mut u32,
    code: String,
    body: Bytes,
) {
    if *attempt < max_retries {
        *attempt += 1;
        let _ = tx.send(OutputMsg::Retrying {
            id: id.to_string(),
            status: 0,
            attempt: *attempt,
            body: body.clone(),
        }).await;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = tx.send(OutputMsg::Cancelled { id: id.to_string() }).await;
            }
            _ = sleep_backoff(*attempt) => {}
        }
    } else {
        let _ = tx.send(OutputMsg::Error {
            id: id.to_string(),
            code,
            body,
        }).await;
    }
}

async fn sleep_backoff(attempt: u32) {
    let base = BASE_BACKOFF_MS * (1u64 << attempt.min(10));
    let jitter = rand::thread_rng().gen_range(0..=base / 5);
    tokio::time::sleep(Duration::from_millis(base + jitter)).await;
}
