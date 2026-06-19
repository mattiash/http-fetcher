#!/usr/bin/env node
// Performance harness for http-fetcher.
//
// Runs a warmup phase first (to establish the HTTP/2 connection and exclude
// binary startup overhead), then times only the real benchmark phase.
// CPU is measured as the delta between warmup-end and bench-end for both
// the Node.js process and the http-fetcher child process.
//
// Env vars:
//   N            Number of requests in the timed phase (default: 10000)
//   WARMUP_N     Number of warmup requests (default: 200)
//   TARGET_URL   (default: https://localhost:8443/)
//   BINARY       (default: ./target/release/http-fetcher)
//   CONCURRENCY  MAX_CONCURRENT_REQUESTS (default: 10000)
//   TIMEOUT_MS   REQUEST_TIMEOUT_MS (default: 5000)

import { spawn, exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

const N          = parseInt(process.env.N          ?? '10000');
const WARMUP_N   = parseInt(process.env.WARMUP_N   ?? '200');
const TARGET_URL =           process.env.TARGET_URL ?? 'https://localhost:8443/';
const BINARY     =           process.env.BINARY     ?? './target/release/http-fetcher';
const CONCURRENCY =          process.env.CONCURRENCY ?? '10000';
const TIMEOUT_MS =           process.env.TIMEOUT_MS  ?? '5000';

const env = {
    ...process.env,
    VERIFY_TLS: 'false',
    MAX_CONCURRENT_REQUESTS: CONCURRENCY,
    REQUEST_TIMEOUT_MS: TIMEOUT_MS,
};

const child = spawn(BINARY, [], { env, stdio: ['pipe', 'pipe', 'inherit'] });
child.on('error', err => {
    console.error(`failed to start ${BINARY}: ${err.message}`);
    process.exit(1);
});

// --- Length-prefix protocol parser ---
let buf = Buffer.alloc(0);
let pendingBodyLen = null;
let currentBatch = null; // { remaining, ok, errors, retries, resolve }

child.stdout.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    drainBuffer();
});

child.stdout.on('end', () => {
    if (currentBatch) {
        console.error(`stdout closed with ${currentBatch.remaining} responses outstanding`);
        process.exit(1);
    }
});

function drainBuffer() {
    while (true) {
        if (pendingBodyLen !== null) {
            if (buf.length < pendingBodyLen) break;
            buf = buf.subarray(pendingBodyLen);
            pendingBodyLen = null;
        } else {
            const nl = buf.indexOf(0x0a);
            if (nl === -1) break;
            const line = buf.subarray(0, nl).toString();
            buf = buf.subarray(nl + 1);
            handleLine(line);
        }
    }
}

function handleLine(line) {
    if (!currentBatch) return;
    const parts = line.split(' ');
    const type = parts[1];
    let isFinal = true;

    if (type === 'ok') {
        currentBatch.ok++;
        pendingBodyLen = parseInt(parts[2]);
    } else if (type === 'error') {
        currentBatch.errors++;
        pendingBodyLen = parseInt(parts[3]);
    } else if (type === 'retrying') {
        currentBatch.retries++;
        pendingBodyLen = parseInt(parts[4]);
        isFinal = false;
    } else if (type === 'cancelled') {
        currentBatch.errors++;
    }

    if (isFinal && --currentBatch.remaining === 0) {
        const batch = currentBatch;
        currentBatch = null;
        batch.resolve({ ok: batch.ok, errors: batch.errors, retries: batch.retries });
    }
}

function sendAndWait(count, idStart) {
    return new Promise(resolve => {
        currentBatch = { remaining: count, ok: 0, errors: 0, retries: 0, resolve };
        for (let i = idStart; i < idStart + count; i++) {
            child.stdin.write(`req${i} ${TARGET_URL}\n`);
        }
    });
}

// --- CPU sampling via ps (macOS/Linux) ---
// ps -o cputime= gives accumulated user+sys CPU time for the process.
// Format: MM:SS.cs  or  HH:MM:SS  or  HH:MM:SS.cs
function parseCpuTime(s) {
    const parts = s.trim().split(':');
    if (parts.length === 2) return (parseInt(parts[0]) * 60 + parseFloat(parts[1])) * 1000;
    if (parts.length === 3) return (parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2])) * 1000;
    return 0;
}

async function sampleChildCpuMs(pid) {
    try {
        const { stdout } = await execAsync(`ps -o cputime= -p ${pid}`);
        return parseCpuTime(stdout.trim());
    } catch {
        return 0;
    }
}

// --- Warmup ---
console.log(`warming up (${WARMUP_N} requests, excluded from measurements)...`);
await sendAndWait(WARMUP_N, 1);

// --- Baseline snapshots (post-warmup) ---
const nodeCpuBefore    = process.cpuUsage();
const childCpuBefore   = await sampleChildCpuMs(child.pid);
const wallStart        = Date.now();

// --- Timed benchmark ---
console.log(`running benchmark (${N} requests)...`);
const results = await sendAndWait(N, WARMUP_N + 1);

// --- Measurements ---
const elapsed        = (Date.now() - wallStart) / 1000;
const childCpuAfter  = await sampleChildCpuMs(child.pid);
const nodeCpuDelta   = process.cpuUsage(nodeCpuBefore);

const childCpuMs     = childCpuAfter - childCpuBefore;
const nodeCpuMs      = (nodeCpuDelta.user + nodeCpuDelta.system) / 1000;
const totalCpuMs     = childCpuMs + nodeCpuMs;
const elapsedMs      = elapsed * 1000;

// % of one core = cpu_ms / elapsed_ms * 100
// >100% means more than one core was used on average
const pct = ms => `${(ms / elapsedMs * 100).toFixed(1)}%`;

child.stdin.end();

const pass = elapsed <= 5 && results.errors === 0;
console.log('\n--- http-fetcher results ---');
console.log(`requests:      ${N}`);
console.log(`ok:            ${results.ok}`);
console.log(`errors:        ${results.errors}`);
console.log(`retries:       ${results.retries}`);
console.log(`elapsed:       ${elapsed.toFixed(2)}s`);
console.log(`rps:           ${(N / elapsed).toFixed(0)}`);
console.log(`cpu (node):    ${nodeCpuMs.toFixed(0)}ms = ${pct(nodeCpuMs)} of one core  ← IPC parsing only`);
console.log(`cpu (fetcher): ${childCpuMs.toFixed(0)}ms = ${pct(childCpuMs)} of one core  ← all HTTP work`);
console.log(`cpu (total):   ${totalCpuMs.toFixed(0)}ms = ${pct(totalCpuMs)} of one core`);
console.log(`result:        ${pass ? 'PASS' : 'FAIL'}`);
