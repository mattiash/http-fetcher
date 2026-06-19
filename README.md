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

## Logging

Logs are written to **stderr** at `WARN` level by default. Set `RUST_LOG=info` or `RUST_LOG=debug` to increase verbosity.

## License

MIT — see [LICENSE](LICENSE).
