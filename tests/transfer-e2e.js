// End-to-end test of the Data Transfer flow (#61) on the digital twin:
// twin MTAT in client mode -> analyze -> pseudonymized package -> sent via its engine ->
// MTAT server in receiver mode -> inbox. Plus the receiver's refusals (token, schema, browser, routes).
// Usage: TRANSFER_TOKEN=... [EXPIRED_TOKEN=...] node tests/transfer-e2e.js <scenario.json> [client] [serverUi] [receiver]
// (see docker-compose.transfer-twin.yml; the CI job "twin-e2e" creates the tokens).
const fs = require('fs'); const assert = require('assert'); const path = require('path');
const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const client = process.argv[3] || 'http://127.0.0.1:8601';
const serverUi = process.argv[4] || 'http://127.0.0.1:8602';
const receiver = process.argv[5] || 'http://127.0.0.1:8610';
const token = process.env.TRANSFER_TOKEN;
assert(token, 'TRANSFER_TOKEN is required');

// The same package builder the UI uses, straight from the script.
const src = fs.readFileSync(path.join(__dirname, '..', 'MTAT_v3_1.ps1'), 'utf8').replace(/\r\n/g, '\n');
eval(src.slice(src.indexOf('// --- TRANSFER PACKAGE CORE'), src.indexOf('// --- END TRANSFER PACKAGE CORE ---')));

const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
async function call(base, p, opts = {}) {
  const r = await fetch(base + p, opts);
  const text = await r.text();
  let body = null; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
const post = (base, p, body, headers = {}) =>
  call(base, p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: typeof body === 'string' ? body : JSON.stringify(body) });

(async () => {
  // 1. Collect on the client (twin vCenter).
  const targets = scenario.vcenters.map((v) => ({ server: v.name, user: 'twin-ro', pass: 'not-a-secret' }));
  const conn = await post(client, '/api/connect', { targets });
  assert.strictEqual(conn.status, 200); assert(!conn.body.error, conn.body.error);
  const a = scenario.expect.analyze[0];
  const res = await post(client, '/api/analyze', { cluster: a.cluster, range: a.range });
  assert.strictEqual(res.status, 200); assert(!res.body.error, res.body.error);
  const hostNames = list(res.body.hosts).map((h) => h.HostName);
  const vmNames = list(res.body.vms).map((v) => v.VMName);
  console.log(`[transfer] collected ${a.cluster} / ${a.range}: ${hostNames.length} host(s), ${vmNames.length} VM(s)`);

  const cache = { [a.cluster]: { lastRange: a.range, ranges: { [a.range]: res.body } } };
  const { pkg } = buildTransferPackage(cache, { anonymize: true, label: 'twin e2e' });
  const pkgText = JSON.stringify(pkg);
  for (const n of [a.cluster.split('|')[0], a.cluster.split('|')[1], ...hostNames, ...vmNames]) {
    assert(!pkgText.includes(`"${n}"`), `real name in package: ${n}`);
  }

  // 2. Send through the client's own engine.
  const sendHeaders = { 'X-MTAT-Upload-Url': 'http://mtat-server:8610', Authorization: 'Bearer ' + token };
  const sent = await post(client, '/api/package/send', pkgText, sendHeaders);
  assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
  assert.strictEqual(sent.body.status, 'sent');
  assert.strictEqual(sent.body.customer, 'twin-customer');
  console.log(`[transfer] sent: stored as ${sent.body.id}`);

  const wrong = await post(client, '/api/package/send', pkgText, { 'X-MTAT-Upload-Url': 'http://mtat-server:8610', Authorization: 'Bearer wrong-token' });
  assert.strictEqual(wrong.status, 502); assert.strictEqual(wrong.body.serverStatus, 401, JSON.stringify(wrong.body));
  const noTok = await post(client, '/api/package/send', pkgText, { 'X-MTAT-Upload-Url': 'http://mtat-server:8610' });
  assert.strictEqual(noTok.status, 400);
  const badUrl = await post(client, '/api/package/send', pkgText, { 'X-MTAT-Upload-Url': 'ftp://x', Authorization: 'Bearer ' + token });
  assert.strictEqual(badUrl.status, 400);
  console.log('[transfer] client refusals ok (wrong token, no token, bad URL)');

  // 3. The server's inbox has it, under the token's customer, with pseudonyms only.
  const inbox = await call(serverUi, '/api/inbox');
  assert.strictEqual(inbox.status, 200);
  const item = list(inbox.body.items).find((i) => i.id === sent.body.id);
  assert(item, 'sent package not in the inbox');
  assert.strictEqual(item.customer, 'twin-customer');
  assert.strictEqual(item.hosts, hostNames.length); assert.strictEqual(item.vms, vmNames.length);
  assert.strictEqual(item.anonymized, true); assert.strictEqual(item.via, 'upload');
  const got = await call(serverUi, `/api/inbox/package?customer=twin-customer&id=${sent.body.id}`);
  assert.strictEqual(got.status, 200); assert.strictEqual(got.body.packageId, pkg.packageId);
  const entries = packageToCacheEntries(got.body, 'twin-customer');
  assert.strictEqual(Object.keys(entries).length, 1);
  assert.strictEqual((await call(serverUi, '/api/inbox/package?customer=..&id=x')).status, 404);
  console.log('[transfer] server inbox ok');

  // 4. Receiver refusals, straight on the receiver port.
  const up = (body, headers) => post(receiver, '/api/upload', body, headers);
  assert.strictEqual((await up(pkgText, {})).status, 401, 'no token');
  assert.strictEqual((await up(pkgText, { Authorization: 'Bearer nope' })).status, 401, 'unknown token');
  if (process.env.EXPIRED_TOKEN) assert.strictEqual((await up(pkgText, { Authorization: 'Bearer ' + process.env.EXPIRED_TOKEN })).status, 403, 'expired token');
  assert.strictEqual((await up('{not json', { Authorization: 'Bearer ' + token })).status, 400, 'bad JSON');
  assert.strictEqual((await up(JSON.stringify(Object.assign({}, pkg, { schema: 'other/9' })), { Authorization: 'Bearer ' + token })).status, 400, 'bad schema');
  assert.strictEqual((await up(JSON.stringify(Object.assign({}, pkg, { clusters: [] })), { Authorization: 'Bearer ' + token })).status, 400, 'no clusters');
  assert.strictEqual((await up(pkgText, { Authorization: 'Bearer ' + token, Origin: 'https://evil.example' })).status, 403, 'browser origin');
  assert.strictEqual((await call(receiver, '/')).status, 404, 'UI not on receiver port');
  assert.strictEqual((await call(receiver, '/api/inbox')).status, 404, 'inbox not on receiver port');
  assert.strictEqual((await post(receiver, '/api/connect', { targets: [] })).status, 404, 'connect not on receiver port');
  console.log('[transfer] receiver refusals ok');

  // 5. Offline package file stored from the server UI; mode-specific routes stay off elsewhere.
  const off = await post(serverUi, '/api/inbox/import?customer=offline-01', pkgText);
  assert.strictEqual(off.status, 201, JSON.stringify(off.body)); assert.strictEqual(off.body.customer, 'offline-01');
  assert.strictEqual((await post(serverUi, '/api/inbox/import?customer=../x', pkgText)).status, 400, 'bad alias');
  assert.strictEqual((await call(client, '/api/inbox')).status, 404, 'no inbox on a client-only engine');
  assert.strictEqual((await post(serverUi, '/api/package/send', pkgText, sendHeaders)).status, 404, 'no send on a receiver-only engine');
  console.log('[transfer] offline import and mode routing ok');
  console.log('[transfer] ALL OK');
})().catch((e) => { console.error(e); process.exit(1); });
