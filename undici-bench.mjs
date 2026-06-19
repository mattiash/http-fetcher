#!/usr/bin/env node
// HTTP/2 benchmark using undici — pure Node.js, no child process.
//
// Usage: node undici-bench.mjs
//
// Env vars (same as bench.mjs for easy comparison):
//   N            Number of requests (default: 10000)
//   TARGET_URL   URL to fetch (default: https://localhost:8443/)
//   TIMEOUT_MS   Per-request timeout in ms (default: 5000)

import { Client } from 'undici';

const N = parseInt(process.env.N ?? '10000');
const TARGET_URL = process.env.TARGET_URL ?? 'https://localhost:8443/';
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS ?? '5000');

const { origin, pathname } = new URL(TARGET_URL);

// Single HTTP/2 connection; all N requests multiplex over it.
const client = new Client(origin, {
    allowH2: true,
    connect: { rejectUnauthorized: false },
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
});

const cpuBefore = process.cpuUsage();
const wallStart = Date.now();

let ok = 0, errors = 0;

await Promise.all(
    Array.from({ length: N }, () =>
        client.request({ path: pathname, method: 'GET' })
            .then(async ({ statusCode, body }) => {
                await body.dump(); // consume so the stream slot is freed
                statusCode >= 200 && statusCode < 300 ? ok++ : errors++;
            })
            .catch(() => { errors++; })
    )
);

await client.close();

const elapsed = (Date.now() - wallStart) / 1000;
const cpu = process.cpuUsage(cpuBefore);
const cpuMs = (cpu.user + cpu.system) / 1000;

const pass = elapsed <= 5 && errors === 0;
console.log('\n--- undici results ---');
console.log(`requests:  ${N}`);
console.log(`ok:        ${ok}`);
console.log(`errors:    ${errors}`);
console.log(`elapsed:   ${elapsed.toFixed(2)}s`);
console.log(`rps:       ${(N / elapsed).toFixed(0)}`);
console.log(`cpu:       ${cpuMs.toFixed(0)}ms (node process, user+sys)`);
console.log(`result:    ${pass ? 'PASS' : 'FAIL'}`);
