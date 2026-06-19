# http-fetcher

A high-throughput HTTP fetcher designed to be spawned as a child process by Node.js (or any other process). It accepts URLs over stdin, fetches them concurrently using HTTP/2 persistent connections, and returns responses over stdout.

Target: 10,000 requests in 5 seconds against a server with 1–3 second response latency.

See [DESIGN.md](DESIGN.md) for the full design document.

## Build

Requires Rust (install via [rustup](https://rustup.rs/)).

```sh
cargo build --release
# binary: target/release/http-fetcher
```

## Protocol

### Input (one line per message)

```
<requestId> <url>
<requestId> cancel
```

### Output (length-prefix framed)

```
<requestId> ok <bodyLength>\n<body>
<requestId> retrying <statusCode> <attemptNumber> <bodyLength>\n<body>
<requestId> error <errorCode> <bodyLength>\n<body>
<requestId> cancelled\n
```

- `bodyLength` is the exact byte count of `<body>`, which immediately follows the newline.
- `errorCode` is a 3-digit HTTP status code, `TIMEOUT`, or `CONN_ERROR`.

## Configuration

All settings are environment variables.

| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_CONCURRENT_REQUESTS` | `10000` | Max in-flight requests |
| `REQUEST_TIMEOUT_MS` | `5000` | Per-attempt timeout in milliseconds |
| `MAX_RETRIES` | `3` | Retry attempts before giving up |
| `POOL_IDLE_PER_HOST` | `50` | Max idle TCP connections per host |
| `VERIFY_TLS` | `true` | Set to `false` to skip TLS certificate verification |

## Performance testing

A mock HTTP/2 server and a benchmark harness live in this repo.

### Start the mock server

Requires Go. The server generates a self-signed certificate at startup so no configuration is needed.

```sh
cd testserver
go run main.go                  # no delay, port 8443
DELAY_MS=1000 go run main.go    # 1 s latency (typical case)
DELAY_MS=3000 go run main.go    # 3 s latency (worst case)
PORT=9443 go run main.go        # different port
```

### Run the benchmark

Requires Node.js 18+.

```sh
# in another terminal, with the mock server already running:
node bench.mjs

# tune via env vars:
N=10000 TIMEOUT_MS=4000 node bench.mjs
TARGET_URL=https://localhost:9443/ node bench.mjs
```

Output:
```
sent 10000 requests to https://localhost:8443/, waiting...

--- results ---
requests:  10000
ok:        10000
errors:    0
retries:   0
cancelled: 0
elapsed:   3.81s
rps:       2625
result:    PASS
```

`result` is `PASS` when elapsed ≤ 5 s and errors = 0.

## Logging

Logs are written to **stderr** at `WARN` level by default. Set `RUST_LOG=info` or `RUST_LOG=debug` to increase verbosity.

## License

MIT — see [LICENSE](LICENSE).
