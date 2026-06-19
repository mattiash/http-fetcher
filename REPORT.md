# Performance Comparison Report: http-fetcher vs undici

## Test setup

- **Machine**: Apple Silicon (arm64), macOS
- **Target**: local HTTP/2 server (`testserver/`) with a fixed 1,425-byte JSON response
- **Warmup**: 200 requests excluded from all measurements — establishes the HTTP/2 connection, settles JIT compilation, and excludes binary startup time
- **CPU measurement**: delta between warmup-end and benchmark-end
  - undici: `process.cpuUsage()` delta (captures all Node.js threads including undici's C++ internals)
  - http-fetcher: `ps -o cputime` delta for the child process (all tokio worker threads) plus `process.cpuUsage()` delta for the IPC layer in Node.js
- **Concurrency**: both tools use the same cap (`CONCURRENCY=10000` by default). Without an explicit cap, undici submits all N request HEADERS frames simultaneously and the server responds with `NGHTTP2_ENHANCE_YOUR_CALM`; the cap mirrors http-fetcher's internal tokio semaphore and makes the comparison fair.

CPU percentages express average utilisation of a single core over elapsed wall time  
(`cpu_ms / elapsed_ms × 100`). A value above 100% means more than one core was in use on average.

---

## Scenario 1: 10,000 requests (pass/fail within 5 s)

The baseline requirement: complete 10,000 HTTP requests within 5 seconds at both latency levels.

### 1 s server latency

| Metric | http-fetcher | undici |
|---|---|---|
| Requests | 10,000 | 10,000 |
| Elapsed | **1.24 s** | 1.32 s |
| RPS | **8,058** | 7,576 |
| CPU — Node.js | 118 ms (9.5% of a core) | 434 ms (32.9% of a core) |
| CPU — http-fetcher process | 740 ms (59.6% of a core) | — |
| **CPU — total** | **858 ms (69.1% of a core)** | **434 ms (32.9% of a core)** |
| Result | ✓ PASS | ✓ PASS |

### 3 s server latency

| Metric | http-fetcher | undici |
|---|---|---|
| Requests | 10,000 | 10,000 |
| Elapsed | **3.25 s** | 3.31 s |
| RPS | **3,076** | 3,025 |
| CPU — Node.js | 128 ms (3.9% of a core) | 491 ms (14.9% of a core) |
| CPU — http-fetcher process | 730 ms (22.5% of a core) | — |
| **CPU — total** | **858 ms (26.4% of a core)** | **491 ms (14.9% of a core)** |
| Result | ✓ PASS | ✓ PASS |

---

## Scenario 2: Finish within 5 s (maximum throughput)

Push throughput to the limit: how many requests can be completed in under 5 seconds? The
concurrency cap of 10,000 means requests proceed in parallel batches; the N values below
are chosen so the last batch finishes well before the 5-second budget expires.

At 3 s latency a second round of 10,000 would end at ≈ 6.5 s — over budget. Raising
`CONCURRENCY` to 15,000 lets all 15,000 requests fly simultaneously and finish in a single
~3.3 s round, staying comfortably inside 5 s.

### 1 s server latency — N = 30,000, CONCURRENCY = 10,000

Three parallel rounds of 10,000 complete sequentially in ≈ 3.4 s total.

| Metric | http-fetcher | undici |
|---|---|---|
| Requests | 30,000 | 30,000 |
| Elapsed | **3.39 s** | 3.62 s |
| RPS | **8,857** | 8,290 |
| CPU — Node.js | 327 ms (9.7% of a core) | 1,645 ms (45.5% of a core) |
| CPU — http-fetcher process | 2,330 ms (68.8% of a core) | — |
| **CPU — total** | **2,657 ms (78.5% of a core)** | **1,645 ms (45.5% of a core)** |
| Result | ✓ PASS | ✓ PASS |

### 3 s server latency — N = 15,000, CONCURRENCY = 15,000

All 15,000 requests dispatched simultaneously; all complete in a single ~3.4 s round.

| Metric | http-fetcher | undici |
|---|---|---|
| Requests | 15,000 | 15,000 |
| Elapsed | **3.34 s** | 3.46 s |
| RPS | **4,490** | 4,330 |
| CPU — Node.js | 170 ms (5.1% of a core) | 747 ms (21.6% of a core) |
| CPU — http-fetcher process | 1,090 ms (32.6% of a core) | — |
| **CPU — total** | **1,260 ms (37.7% of a core)** | **747 ms (21.6% of a core)** |
| Result | ✓ PASS | ✓ PASS |

---

## Analysis

### Throughput

Both approaches comfortably meet the requirement across all four scenarios. The elapsed-time
advantage of http-fetcher is small (≈ 3–6%) and within measurement noise on a local loopback
test; in production, network jitter would dominate.

**Verdict: throughput is equivalent.**

### CPU — the meaningful difference

At 3× the request volume (Scenario 2, 1 s latency), the gap becomes clearest:

| | http-fetcher | undici |
|---|---|---|
| Node.js event-loop CPU | 327 ms (9.7% of a core) | 1,645 ms (45.5% of a core) |
| Separate Rust process CPU | 2,330 ms (68.8% of a core) | — |
| Total system CPU | 2,657 ms | 1,645 ms |

undici is more *efficient* in aggregate (less total CPU). http-fetcher uses more absolute CPU
because the IPC serialisation layer (writing lines to stdin, parsing length-prefixed frames
from stdout) adds overhead that doesn't exist in the in-process model.

The trade-off is **where** that CPU runs, not how much:

- **undici**: all HTTP work runs in the Node.js event loop — 45% of a core consumed by
  networking, leaving 55% for application logic competing for the same thread.
- **http-fetcher**: Node.js spends only 9.7% of a core on IPC parsing. The remaining 68.8%
  runs in the Rust process on a separate core, in parallel with application code.

On a multi-core machine (universal for any server), http-fetcher's work runs on spare cores
without touching the event loop. This is the correct choice when the Node.js process is
already CPU-bound handling other work.

**When to choose http-fetcher:** the Node.js process is CPU-bound with request handling,
JSON processing, or business logic. The 3–5× reduction in event-loop CPU pressure keeps
the application responsive even under peak HTTP load.

**When to choose undici:** the Node.js process has spare CPU headroom and operational
simplicity matters more. No child process, no binary to deploy, no IPC protocol overhead.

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
