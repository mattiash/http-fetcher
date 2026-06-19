# http-fetcher Design Document

## Context

A Node.js process needs to make HTTP requests at high throughput (10k requests in 5 seconds = ~2000 req/s sustained) but is bottlenecked by Node.js's own event loop and HTTP stack. The solution is a dedicated `http-fetcher` binary written in Rust that the Node.js process spawns as a child. Node.js sends URLs over stdin; http-fetcher responds with the fetched bodies over stdout. HTTP/2 multiplexing over persistent connections to the same host(s) is the primary throughput mechanism.

---

## Protocol Specification

### Input: Node.js → http-fetcher (line-based, one message per line)

```
<requestId> <url>\n          # submit a URL to fetch
<requestId> cancel\n         # cancel a pending or in-flight request
```

- `requestId`: alphanumeric, no spaces (e.g. `req_001`, `abc123`)
- Lines are UTF-8, terminated by `\n`

### Output: http-fetcher → Node.js (length-prefix framed for messages with a body)

```
# Successful response — body is the raw JSON from the server
<requestId> ok <bodyLength>\n<body>

# Retry notification — emitted before each retry attempt; body is the failed response body (may be empty)
<requestId> retrying <statusCode> <attemptNumber> <bodyLength>\n<body>

# Final error — non-retriable failure OR max retries exceeded
<requestId> error <errorCode> <bodyLength>\n<body>

# Cancelled — request was queued or in-flight and has been aborted
<requestId> cancelled\n
```

- `bodyLength`: exact byte count of `<body>`; body immediately follows the `\n` that ends the header line
- `statusCode`: 3-digit HTTP status code (e.g. `503`)
- `errorCode`: 3-digit HTTP status code for HTTP errors, or `TIMEOUT` / `CONN_ERROR` for network-level failures
- `attemptNumber`: 1-based count of retry attempts so far

### Retriable vs. non-retriable errors

| Condition | Retriable? |
|-----------|-----------|
| Request timeout | Yes |
| Connection error / DNS failure | Yes |
| HTTP 429, 502, 503, 504 | Yes |
| HTTP 4xx (except 429) | No |
| HTTP 5xx (except 502, 503, 504) | No |

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│ tokio multi-thread runtime                                  │
│                                                             │
│  stdin reader task ──(RequestMsg)──► dispatcher task        │
│                                          │                  │
│                              ┌───────────┴─────────────┐   │
│                              │ in-flight map:           │   │
│                              │  requestId → cancel token│   │
│                              └───────────┬─────────────┘   │
│                                          │                  │
│                              spawn fetch task per request   │
│                                          │                  │
│  fetch task (N concurrent) ──(ResponseMsg)──► stdout writer │
│    • shared reqwest::Client               task              │
│    • retry loop + backoff                                   │
│    • honours CancellationToken                              │
└─────────────────────────────────────────────────────────────┘
```

**Why a dedicated stdout writer task?** Multiple concurrent fetch tasks finish at unpredictable times and all write to stdout. Funnelling writes through a single task + channel guarantees that length-prefix frames are never interleaved.

---

## Implementation Details

### Crates

| Crate | Purpose |
|-------|---------|
| `tokio` (features: `full`) | Async runtime, multi-thread scheduler |
| `reqwest` (features: `http2`, `rustls-tls`) | HTTP client; wraps hyper + h2; manages connection pool and HTTP/2 multiplexing automatically |
| `tokio-util` | `CancellationToken` for cancelling in-flight requests |
| `tracing` + `tracing-subscriber` | Structured logging to **stderr** (stdout is reserved for the protocol) |

### Concurrency model

1. **stdin reader**: `tokio::io::BufReader<tokio::io::Stdin>` → reads lines → sends `RequestMsg` to dispatcher via `mpsc` channel.
2. **dispatcher**: owns a `HashMap<RequestId, CancellationToken>`; on receiving a URL: creates a token, inserts it, spawns a fetch task; on cancel: calls `token.cancel()`.
3. **fetch task** (one per request): runs the retry loop using the shared `reqwest::Client`; sends `ResponseMsg` variants to the stdout writer via `mpsc` channel; drops its cancel token entry when done.
4. **stdout writer**: drains `ResponseMsg` channel and writes framed output to `tokio::io::BufWriter<tokio::io::Stdout>`.

### HTTP/2 connection pool

`reqwest::Client` is created once and cloned (cheap, it's Arc-wrapped) into each fetch task. It internally pools HTTP/2 connections per host, multiplexing many concurrent streams over each TCP connection.

Relevant client builder settings:
```rust
reqwest::Client::builder()
    .http2_prior_knowledge()       // skip HTTP/1.1 upgrade for known-HTTP/2 hosts
    .pool_max_idle_per_host(50)    // max idle TCP connections kept alive
    .timeout(Duration::from_millis(REQUEST_TIMEOUT_MS))
    .build()
```

### Retry loop (per fetch task)

```
attempt = 0
loop:
    select! {
        result = http_get(url) => handle result,
        _ = cancel_token.cancelled() => { send cancelled; return }
    }
    if success → send ok; return
    if retriable and attempt < MAX_RETRIES:
        send retrying(status, attempt+1, body)
        sleep(backoff(attempt))   // exponential + jitter, e.g. 100ms * 2^attempt ± 20%
        attempt++
    else:
        send error(errorCode, body); return
```

### Configuration (env vars)

| Var | Default | Description |
|-----|---------|-------------|
| `MAX_CONCURRENT_REQUESTS` | `10000` | Cap on simultaneously in-flight fetch tasks; must be ≥ (target_rps × max_latency_s) |
| `REQUEST_TIMEOUT_MS` | `5000` | Per-attempt timeout; must exceed worst-case server latency (3s observed) |
| `MAX_RETRIES` | `3` | Max retry attempts per request |
| `POOL_IDLE_PER_HOST` | `50` | Max idle TCP connections per host; with ~500 streams/conn and 6k concurrent requests, ~12 connections needed — 50 gives headroom |
| `VERIFY_TLS` | `true` | Set to `false` to skip TLS certificate validation |

---

## File Layout

```
http-fetcher/
├── Cargo.toml
└── src/
    ├── main.rs          # runtime setup, stdin reader, dispatcher loop
    ├── fetch.rs         # fetch task: retry loop, cancellation
    ├── protocol.rs      # parse input lines; format output frames
    └── config.rs        # env-var configuration
```

---

## Performance Analysis

Server latency is 1–3 seconds per response. To achieve 10k requests in 5 seconds:
- All 10k must be issued quickly (ideally within the first ~1–2 seconds) and overlap in flight
- At 3s latency: need ~6000 concurrent requests in-flight simultaneously
- At 1s latency: need ~2000 concurrent requests in-flight simultaneously
- `MAX_CONCURRENT_REQUESTS = 10000` covers both cases with headroom

Connection math at peak (6000 concurrent, ~500 streams/conn):
- Minimum connections needed: 6000 / 500 = 12 connections
- `POOL_IDLE_PER_HOST = 50` ensures the pool never blocks connection creation

Other factors:
- `http2_prior_knowledge()` skips TLS ALPN negotiation, saving one RTT per new connection
- tokio multi-thread runtime distributes fetch tasks across all CPU cores
- Stdin/stdout I/O is buffered; stdout writer flushes after each frame to minimise Node.js read latency

---

## Verification

1. **Unit tests** (`cargo test`): test protocol parsing (valid, malformed, cancel), retry logic (mock server returning 503 then 200), cancellation.
2. **Integration test**: spin up a local HTTP/2 server (e.g. a simple `hyper` server), pipe 10k requests in from a shell script, measure time and check all responses arrive.
3. **Smoke test from Node.js**: `child_process.spawn('http-fetcher')`, write a few request lines to `stdin`, parse framed responses from `stdout`.
