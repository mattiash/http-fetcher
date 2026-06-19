# Performance Comparison Report: http-fetcher vs undici

## Test setup

- **Machine**: Apple Silicon (arm64), macOS
- **Target**: local HTTP/2 server (`testserver/`) with a fixed 1,425-byte JSON response
- **Requests per run**: 10,000 (plus 200 warmup requests excluded from all measurements)
- **Warmup purpose**: establish the HTTP/2 connection and TLS session, settle JIT compilation, and exclude binary startup time — all one-time costs in production
- **CPU measurement**: delta between warmup-end and benchmark-end, so startup and connection setup are excluded
  - undici: `process.cpuUsage()` delta (captures all Node.js threads, including undici's C++ internals)
  - http-fetcher: `ps -o cputime` delta for the child process (all tokio worker threads) plus Node.js `process.cpuUsage()` delta for the IPC layer

---

## Results

### 1 s server latency (typical case)

| Metric | http-fetcher | undici |
|---|---|---|
| Elapsed | **1.24 s** | 1.34 s |
| RPS | **8,071** | 7,440 |
| CPU — Node.js process | 142 ms | 478 ms |
| CPU — http-fetcher process | 720 ms | — |
| **CPU — total** | **862 ms** | **478 ms** |
| Pass (≤ 5 s, 0 errors) | ✓ | ✓ |

### 3 s server latency (worst case)

| Metric | http-fetcher | undici |
|---|---|---|
| Elapsed | **3.25 s** | 3.32 s |
| RPS | **3,078** | 3,012 |
| CPU — Node.js process | 116 ms | 505 ms |
| CPU — http-fetcher process | 700 ms | — |
| **CPU — total** | **816 ms** | **505 ms** |
| Pass (≤ 5 s, 0 errors) | ✓ | ✓ |

---

## Analysis

### Throughput

Both approaches meet the 10,000 requests in 5 seconds requirement with comfortable margin at both latency levels. The small throughput advantage of http-fetcher (~8% faster elapsed time) is within measurement noise for a local loopback test; in production, network jitter would dominate.

**Verdict: throughput is equivalent.**

### CPU — the meaningful difference

undici keeps all HTTP work in the Node.js process: **478–505 ms** of CPU time appears in the event loop's thread group. http-fetcher offloads that work to a separate Rust process running on its own core(s), leaving Node.js with only **116–142 ms** for IPC parsing — a **3–4× reduction** in Node.js CPU pressure.

The http-fetcher process itself uses **700–720 ms** of CPU, so the *total system CPU* is actually higher with http-fetcher (862 ms vs 505 ms). The Rust binary is spending more absolute CPU than undici does, not less. This is somewhat expected: the IPC serialisation (writing lines to stdin, parsing length-prefixed frames from stdout) adds overhead that doesn't exist in the in-process model.

The key trade-off is therefore not total CPU efficiency but **where** that CPU runs:

| | http-fetcher | undici |
|---|---|---|
| Node.js event-loop CPU | 116–142 ms | 478–505 ms |
| Separate core CPU | 700–720 ms | 0 ms |
| Event loop freed for application logic | **yes** | no |

On a multi-core machine (which any server will be), http-fetcher's work runs on spare cores in parallel with application code. undici's work competes with application logic for the same event-loop time slice.

**When to choose http-fetcher:** the Node.js process is already CPU-bound doing other work (request handling, JSON processing, business logic). The 3–4× reduction in event-loop CPU keeps the application responsive.

**When to choose undici:** the Node.js process has spare CPU headroom, and operational simplicity matters more than isolating event-loop pressure. No child process, no binary to deploy, no IPC protocol.

---

## Why HTTP/1.1 would not meet the requirement

### The multiplexing problem

HTTP/2 allows thousands of requests to share a single TCP connection via independent streams. HTTP/1.1 does not: each connection carries exactly one request at a time (pipelining is specified but universally disabled due to head-of-line blocking). To run 6,000 concurrent requests with HTTP/1.1 you need **6,000 simultaneous TCP connections** to the same server.

### Connection math

At 3 s server latency and 2,000 req/s target throughput:

```
concurrent requests needed = throughput × latency = 2,000 × 3 = 6,000
```

| | HTTP/2 | HTTP/1.1 |
|---|---|---|
| TCP connections needed | ~50 | ~6,000 |
| TLS handshakes (per cold start) | ~50 | ~6,000 |
| Kernel TCP buffer memory (≈ 8 KB each) | ~400 KB | ~48 MB |
| Server goroutines / threads | ~50 | ~6,000 |
| Ephemeral client ports consumed | ~50 | ~6,000 |

### TLS handshake cost

Each new HTTP/1.1 connection requires a full TLS 1.3 handshake: 1–2 round trips before the first byte of the HTTP request is sent. At 6,000 connections per cold start this adds significant latency and CPU on both client and server, making the 5-second budget much harder to meet in practice even if the OS limits are fine.

### Port exhaustion risk

The client has roughly 60,000 available ephemeral ports per destination address/port pair. At 6,000 concurrent connections plus TIME_WAIT sockets lingering for up to 60 seconds after close, sustained load at this scale can exhaust the port space and cause connection failures. HTTP/2 avoids this entirely.

### Keep-alive reuse does not help at this concurrency level

Keep-alive connections can be reused across sequential requests, which reduces handshake overhead at low concurrency. But it does not help here: 6,000 concurrent requests still require 6,000 open connections at the same instant.

### Conclusion on HTTP/1.1

HTTP/1.1 *could* technically deliver the required throughput given a high enough connection limit and a cooperative OS, but it does so at 100× the connection overhead of HTTP/2, with significant risk of TLS cost spikes on cold starts, port exhaustion under sustained load, and much higher server-side resource consumption. HTTP/2 is the correct protocol choice for this workload.
