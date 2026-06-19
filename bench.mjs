#!/usr/bin/env node
// Performance harness for http-fetcher.
//
// Usage:
//   node bench.mjs [options]
//
// Options (all via environment variables):
//   N            Number of requests to send (default: 10000)
//   TARGET_URL   URL to fetch (default: https://localhost:8443/)
//   BINARY       Path to http-fetcher binary (default: ./target/release/http-fetcher)
//   CONCURRENCY  MAX_CONCURRENT_REQUESTS passed to the binary (default: 10000)
//   TIMEOUT_MS   REQUEST_TIMEOUT_MS passed to the binary (default: 5000)

import { spawn } from 'child_process';

const N = parseInt(process.env.N ?? '10000');
const TARGET_URL = process.env.TARGET_URL ?? 'https://localhost:8443/';
const BINARY = process.env.BINARY ?? './target/release/http-fetcher';
const CONCURRENCY = process.env.CONCURRENCY ?? '10000';
const TIMEOUT_MS = process.env.TIMEOUT_MS ?? '5000';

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

let ok = 0, errors = 0, retries = 0, cancelled = 0;
let start, cpuBefore;
let finished = false;

// Parser for length-prefix framed stdout.
// Each message is a header line followed by exactly bodyLen raw bytes.
let buf = Buffer.alloc(0);
let pendingBodyLen = null; // non-null while consuming a body

function onMessage(type, parts) {
    if (type === 'ok') {
        ok++;
        pendingBodyLen = parseInt(parts[2]);
    } else if (type === 'error') {
        errors++;
        pendingBodyLen = parseInt(parts[3]);
    } else if (type === 'retrying') {
        retries++;
        pendingBodyLen = parseInt(parts[4]);
    } else if (type === 'cancelled') {
        cancelled++;
    }

    const done = ok + errors + cancelled;
    if (!finished && done === N) {
        finished = true;
        const elapsed = (Date.now() - start) / 1000;
        const cpu = process.cpuUsage(cpuBefore);
        const cpuMs = (cpu.user + cpu.system) / 1000;
        const pass = elapsed <= 5 && errors === 0;
        console.log('\n--- http-fetcher results ---');
        console.log(`requests:  ${N}`);
        console.log(`ok:        ${ok}`);
        console.log(`errors:    ${errors}`);
        console.log(`retries:   ${retries}`);
        console.log(`cancelled: ${cancelled}`);
        console.log(`elapsed:   ${elapsed.toFixed(2)}s`);
        console.log(`rps:       ${(N / elapsed).toFixed(0)}`);
        console.log(`cpu:       ${cpuMs.toFixed(0)}ms (node process only, user+sys)`);
        console.log(`result:    ${pass ? 'PASS' : 'FAIL'}`);
        child.stdin.end();
    }
}

child.stdout.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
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
            const parts = line.split(' ');
            onMessage(parts[1], parts);
        }
    }
});

child.stdout.on('end', () => {
    if (!finished) {
        console.error(`stdout closed before all responses received (got ${ok + errors + cancelled}/${N})`);
        process.exit(1);
    }
});

// Send all N requests then leave stdin open until the binary responds to all of them.
cpuBefore = process.cpuUsage();
start = Date.now();
for (let i = 1; i <= N; i++) {
    child.stdin.write(`req${i} ${TARGET_URL}\n`);
}
console.log(`sent ${N} requests to ${TARGET_URL}, waiting...`);
