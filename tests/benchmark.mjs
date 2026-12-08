import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { encodeBlock, decodeBlock, gzip, gunzip } from '../supabase/functions/monitor/codec.mjs';

const blocks = 120;
const perBlock = 1000;
const jsonEncoder = new TextEncoder();
const jsonDecoder = new TextDecoder();
const sizes = { json: 0, binary: 0, jsonGzip: 0, binaryGzip: 0 };
const ms = { binary: 0, jsonGzip: 0, binaryGzip: 0, jsonRecovery: 0, binaryRecovery: 0 };
const device = '00000000-0000-4000-8000-000000000001';
let random = 0x243f6a88;
let current = 1700000000000000n;
function next() {
  random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
  return random;
}

for (let block = 0; block < blocks; block++) {
  const variable = ['series-a', 'series-b', 'series-c'][block % 3];
  const rows = Array.from({ length: perBlock }, (_, index) => {
    current += 10_000n + BigInt(next() % 6000);
    const sample = next();
    const value = index % 37 === 0 ? null : index % 17 === 0 ? JSON.stringify('marker-' + sample % 400)
      : (sample % 4000) + '.' + String(next()).padStart(10, '0') + String(next()).padStart(10, '0');
    return { timestamp: current.toString(), value };
  });
  const raw = jsonEncoder.encode(JSON.stringify(rows));
  sizes.json += raw.length;

  let start = performance.now();
  const binary = encodeBlock(device, variable, rows);
  ms.binary += performance.now() - start;
  sizes.binary += binary.length;

  start = performance.now();
  const jsonGzip = await gzip(raw);
  ms.jsonGzip += performance.now() - start;
  sizes.jsonGzip += jsonGzip.length;

  start = performance.now();
  const binaryGzip = await gzip(binary);
  ms.binaryGzip += performance.now() - start;
  sizes.binaryGzip += binaryGzip.length;

  start = performance.now();
  const jsonRestored = JSON.parse(jsonDecoder.decode(await gunzip(jsonGzip)));
  ms.jsonRecovery += performance.now() - start;
  assert.deepEqual(jsonRestored, rows);

  start = performance.now();
  const restored = decodeBlock(await gunzip(binaryGzip));
  ms.binaryRecovery += performance.now() - start;
  assert.deepEqual(restored, { device, variable, rows });
}
console.log(JSON.stringify({
  records: blocks * perBlock, blocks, sizes, ms: Object.fromEntries(Object.entries(ms).map(([key, value]) => [key, Math.round(value)])),
  savedPercent: Number((100 * (1 - sizes.binaryGzip / sizes.json)).toFixed(2)),
  improvementOverJsonGzip: Number((100 * (1 - sizes.binaryGzip / sizes.jsonGzip)).toFixed(2)),
  peakRSSMiB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)), runtime: process.version,
}, null, 2));
