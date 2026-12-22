// End-to-end test of the non-blocking analysis (#6) on the digital twin, with MTAT_ASYNC_ANALYZE=1
// and a slow twin (MTAT_TWIN_DELAY_MS). While analyses run, ping and heartbeat must still answer
// quickly; two analyses at once must both complete and give the same figures as one alone.
// Usage: node tests/async-e2e.js <scenario.json> [baseUrl] [delayMs]
const fs = require('fs'); const assert = require('assert');
const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const base = process.argv[3] || 'http://127.0.0.1:8601';
const delayMs = Number(process.argv[4] || 6000);
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const timed = async (fn) => { const t = Date.now(); const v = await fn(); return { v, ms: Date.now() - t }; };

(async () => {
  const targets = scenario.vcenters.map((v) => ({ server: v.name, user: 'twin-ro', pass: 'not-a-secret' }));
  const conn = await post('/api/connect', { targets });
  assert(!conn.error, conn.error);
  const a = scenario.expect.analyze[0];
  const job = () => timed(() => post('/api/analyze', { cluster: a.cluster, range: a.range }));

  // Two analyses at once, and the engine probed while they run.
  const both = Promise.all([job(), job()]);
  await new Promise((r) => setTimeout(r, Math.min(1500, delayMs / 3)));
  const probes = [];
  for (let i = 0; i < 3; i++) {
    probes.push((await timed(() => fetch(base + '/api/ping').then((r) => r.status))).ms);
    probes.push((await timed(() => fetch(base + '/api/heartbeat', { method: 'POST', body: '{}' }).then((r) => r.status))).ms);
  }
  const [r1, r2] = await both;
  console.log(`[async] probes during the analyses: ${probes.join(', ')} ms; analyses took ${r1.ms} and ${r2.ms} ms`);
  assert(Math.max(...probes) < Math.min(2000, delayMs / 2), 'the engine stopped answering during an analysis');
  for (const r of [r1, r2]) {
    assert(!r.v.error, `analyze error: ${r.v.error}`);
    assert(r.ms >= delayMs, 'the twin delay did not apply: the test proves nothing');
    assert.strictEqual(r.v.dram, a.dram);
    assert.strictEqual([].concat(r.v.vms).length, a.vmCount);
  }
  // Two workers: both ran side by side, not one after the other.
  assert(Math.max(r1.ms, r2.ms) < 2 * delayMs, `analyses ran one after the other (${r1.ms}, ${r2.ms} ms)`);
  assert.deepStrictEqual(r1.v.hosts, r2.v.hosts, 'parallel analyses disagree');

  console.log('[async] ALL OK');
})().catch((e) => { console.error(e); process.exit(1); });
