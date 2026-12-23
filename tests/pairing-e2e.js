// End-to-end test of the portal pairing flow (#65) on the digital twin (docker-compose.transfer-twin.yml):
// portal (server UI) creates a one-time pairing code -> collector (twin client) analyzes and sends
// with it -> the portal sees the package arrive and opens it. Then the refusals (code reused,
// expired) and the RVTools upload from the portal (parsed in the browser code, raw file never sent).
// Usage: node tests/pairing-e2e.js <scenario.json> [client] [serverUi]
// "expire" mode only checks a code whose expiry the CI moved into the past:
//        node tests/pairing-e2e.js <scenario.json> [client] [serverUi] expire <code>
const fs = require('fs'); const assert = require('assert'); const path = require('path');
const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const client = process.argv[3] || 'http://127.0.0.1:8601';
const serverUi = process.argv[4] || 'http://127.0.0.1:8602';
const mode = process.argv[5] || 'full';
const VC_PASSWORD = 'twin-password-must-stay-local';

// The same code the UI runs: package builder and RVTools parser, straight from the script.
const src = fs.readFileSync(path.join(__dirname, '..', 'MTAT_v3_1.ps1'), 'utf8').replace(/\r\n/g, '\n');
eval(src.slice(src.indexOf('// --- TRANSFER PACKAGE CORE'), src.indexOf('// --- END TRANSFER PACKAGE CORE ---')));
eval(src.slice(src.indexOf('    function parseCsvText(text)'), src.indexOf('    function parseClusterContext(ctx)')));

const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
async function call(base, p, opts = {}) {
  const r = await fetch(base + p, opts);
  const text = await r.text();
  let body = null; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
const post = (base, p, body, headers = {}) =>
  call(base, p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: typeof body === 'string' ? body : JSON.stringify(body) });

async function collectAndBuild() {
  const targets = scenario.vcenters.map((v) => ({ server: v.name, user: 'twin-ro', pass: VC_PASSWORD }));
  const conn = await post(client, '/api/connect', { targets });
  assert.strictEqual(conn.status, 200); assert(!conn.body.error, conn.body.error);
  const a = scenario.expect.analyze[0];
  const res = await post(client, '/api/analyze', { cluster: a.cluster, range: a.range });
  assert(!res.body.error, res.body.error);
  return buildTransferPackage({ [a.cluster]: { lastRange: a.range, ranges: { [a.range]: res.body } } }, { label: 'pairing-e2e', anonymize: true, key: 'k' }).pkg;
}
const send = (pkg, url, code) => post(client, '/api/package/send', pkg, { 'X-MTAT-Upload-Url': url, Authorization: 'Bearer ' + code });
const pairingState = async (id) => list((await call(serverUi, '/api/pairing')).body.items).find((i) => i.id === id);

(async () => {
  if (mode === 'expire') {
    const code = process.argv[6]; const pkg = await collectAndBuild();
    const r = await send(pkg, 'http://mtat-server:8610', code);
    assert.strictEqual(r.status, 502); assert.strictEqual(r.body.serverStatus, 403, 'expired code accepted');
    assert(/expired/i.test(r.body.error), r.body.error);
    console.log('[pairing] expired code refused (403) -- OK');
    return;
  }

  // 1. The portal creates a code: shown once, never listed.
  assert.strictEqual((await post(serverUi, '/api/pairing', { customer: '../evil' })).status, 400, 'bad alias');
  const created = await post(serverUi, '/api/pairing', { customer: 'pair-customer' });
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const { id, code, uploadUrl, command, collectorUrl } = created.body;
  assert(/^mtatpair-[A-Za-z0-9_-]{30,}$/.test(code), code);
  assert(command.includes('MTAT_CLIENT=1') && command.includes(`MTAT_UPLOAD_URL=${uploadUrl}`), command);
  assert(collectorUrl.endsWith('#pair=' + code), collectorUrl);
  const listing = await call(serverUi, '/api/pairing');
  assert(!JSON.stringify(listing.body).includes(code), 'the code is listed');
  assert(!JSON.stringify(listing.body).includes('hash'), 'the code hash is listed');
  assert.strictEqual((await pairingState(id)).state, 'waiting');
  console.log(`[pairing] code ${id} created, command: ${command}`);

  // 2. Collector at the customer site: collect, send with the code (the compose network name of
  //    the server stands in for the public receiver URL the portal shows).
  const pkg = await collectAndBuild();
  const sent = await send(pkg, 'http://mtat-server:8610', code);
  assert.strictEqual(sent.status, 200, JSON.stringify(sent.body)); assert.strictEqual(sent.body.status, 'sent');
  assert.strictEqual(sent.body.customer, 'pair-customer');
  const st = await pairingState(id);
  assert.strictEqual(st.state, 'received'); assert.strictEqual(st.packageId, sent.body.id);
  const opened = await call(serverUi, `/api/inbox/package?customer=pair-customer&id=${st.packageId}`);
  assert.strictEqual(opened.status, 200); assert.strictEqual(opened.body.packageId, pkg.packageId);
  const inbox = list((await call(serverUi, '/api/inbox')).body.items).find((i) => i.id === st.packageId);
  assert.strictEqual(inbox.via, 'pairing');
  console.log(`[pairing] package ${st.packageId} received and opened from the portal`);

  // 3. The code works once.
  const again = await send(pkg, 'http://mtat-server:8610', code);
  assert.strictEqual(again.status, 502); assert.strictEqual(again.body.serverStatus, 403, 'code accepted twice');
  console.log('[pairing] reused code refused (403)');

  // 4. The vCenter password never reached the portal: not in the package, the inbox or anything listed.
  for (const body of [JSON.stringify(opened.body), JSON.stringify((await call(serverUi, '/api/inbox')).body), JSON.stringify((await call(serverUi, '/api/pairing')).body)]) {
    assert(!body.includes(VC_PASSWORD), 'the vCenter password reached the portal');
  }

  // 5. RVTools from the portal: parsed by the browser code, only the figures are stored.
  const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
  const parsed = parseRvtoolsImport(fx('rvtools-vhost.csv'), fx('rvtools-vmemory.csv'));
  const rv = buildTransferPackage(rvtoolsCacheEntry(parsed, 'cl-sample'), { label: 'RVTools upload: cl-sample', anonymize: false }).pkg;
  assert(!JSON.stringify(rv).includes('RAW-ONLY-MARKER'), 'raw RVTools columns entered the package');
  const imp = await post(serverUi, '/api/inbox/import?customer=pair-customer', rv);
  assert.strictEqual(imp.status, 201, JSON.stringify(imp.body));
  const back = await call(serverUi, `/api/inbox/package?customer=pair-customer&id=${imp.body.id}`);
  const cl = back.body.clusters[0];
  assert.strictEqual(`${cl.server}|${cl.cluster}`, 'RVTools|cl-sample');
  const r0 = cl.ranges[Object.keys(cl.ranges)[0]];
  assert.strictEqual(list(r0.hosts).length, 2); assert.strictEqual(list(r0.vms).length, 3);
  console.log('[pairing] RVTools export stored from the portal: 2 host(s), 3 VM(s), no raw columns');

  // 6. A second code for the CI's expiry check.
  const second = await post(serverUi, '/api/pairing', { customer: 'pair-customer' });
  fs.writeFileSync(process.env.PAIRING_EXPIRE_OUT || '/dev/null', `${second.body.id} ${second.body.code}\n`);
  console.log('[pairing] ALL OK');
})().catch((e) => { console.error(e); process.exit(1); });
