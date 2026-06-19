#!/usr/bin/env node
// HTTP/2 benchmark using undici — pure Node.js, no child process.
//
// Runs a warmup phase first to establish the HTTP/2 connection and settle
// any JIT overhead, then times only the real benchmark phase.
//
// Env vars:
//   N            Number of requests in the timed phase (default: 10000)
//   WARMUP_N     Number of warmup requests (default: 200)
//   CONCURRENCY  Max in-flight requests at once (default: 10000).
//                Without this cap, undici floods the server with stream
//                HEADERS frames and receives NGHTTP2_ENHANCE_YOUR_CALM errors.
//                Mirrors http-fetcher's MAX_CONCURRENT_REQUESTS semaphore.
//   TARGET_URL   (default: https://localhost:8443/)
//   TIMEOUT_MS   Per-request timeout in ms (default: 5000)

import { Client } from 'undici';

const N           = parseInt(process.env.N           ?? '10000');
const WARMUP_N    = parseInt(process.env.WARMUP_N    ?? '200');
const CONCURRENCY = parseInt(process.env.CONCURRENCY ?? '10000');
const TARGET_URL  =           process.env.TARGET_URL ?? 'https://localhost:8443/';
const TIMEOUT_MS  = parseInt(process.env.TIMEOUT_MS  ?? '5000');

const { origin, pathname } = new URL(TARGET_URL);

// Single HTTP/2 connection — requests multiplex over it.
const client = new Client(origin, {
    allowH2: true,
    connect: { rejectUnauthorized: false },
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
});

// Simple semaphore — mirrors http-fetcher's tokio Semaphore.
// Prevents flooding the server with more concurrent HEADERS frames than it
// can accept, which triggers NGHTTP2_ENHANCE_YOUR_CALM at high N.
function makeSemaphore(max) {
    let active = 0;
    const queue = [];
    return function acquire() {
        return new Promise(resolve => {
            function tryRun() {
                if (active < max) { active++; resolve(() => { active--; queue.shift()?.(); }); }
                else queue.push(tryRun);
            }
            tryRun();
        });
    };
}

async function runRequests(count) {
    const acquire = makeSemaphore(CONCURRENCY);
    let ok = 0, errors = 0;
    await Promise.all(
        Array.from({ length: count }, async () => {
            const release = await acquire();
            try {
                const { statusCode, body } = await client.request({ path: pathname, method: 'GET' });
                await body.dump();
                statusCode >= 200 && statusCode < 300 ? ok++ : errors++;
            } catch {
                errors++;
            } finally {
                release();
            }
        })
    );
    return { ok, errors };
}

// --- Warmup ---
console.log(`warming up (${WARMUP_N} requests, excluded from measurements)...`);
await runRequests(WARMUP_N);

// --- Baseline snapshots (post-warmup) ---
const cpuBefore = process.cpuUsage();
const wallStart = Date.now();

// --- Timed benchmark ---
console.log(`running benchmark (${N} requests, concurrency=${CONCURRENCY})...`);
const results = await runRequests(N);

await client.close();

// --- Measurements ---
const elapsed  = (Date.now() - wallStart) / 1000;
const cpuDelta = process.cpuUsage(cpuBefore);
const cpuMs    = (cpuDelta.user + cpuDelta.system) / 1000;
const pct      = ms => `${(ms / (elapsed * 1000) * 100).toFixed(1)}%`;

const pass = elapsed <= 5 && results.errors === 0;
console.log('\n--- undici results ---');
console.log(`requests:      ${N}`);
console.log(`ok:            ${results.ok}`);
console.log(`errors:        ${results.errors}`);
console.log(`elapsed:       ${elapsed.toFixed(2)}s`);
console.log(`rps:           ${(N / elapsed).toFixed(0)}`);
console.log(`cpu (node):    ${cpuMs.toFixed(0)}ms = ${pct(cpuMs)} of one core  ← all HTTP work in-process`);
console.log(`result:        ${pass ? 'PASS' : 'FAIL'}`);
