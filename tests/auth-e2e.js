// End-to-end test of the shared-service hardening (#58) on the digital twin behind the Caddy proxy:
// sign-in gate, session cookie, sign-out, saved analyses, lockout after repeated failures.
// Usage: MTAT_TEST_USER=... MTAT_TEST_PASSWORD=... NODE_EXTRA_CA_CERTS=<caddy root.crt> \
//        node tests/auth-e2e.js <scenario.json> [baseUrl] [full|after-restart]
// "after-restart" only checks that a saved analysis survived a container restart.
const fs = require('fs'); const assert = require('assert');
const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const base = process.argv[3] || 'https://localhost:8443';
const mode = process.argv[4] || 'full';
const user = process.env.MTAT_TEST_USER; const password = process.env.MTAT_TEST_PASSWORD;
assert(user && password, 'MTAT_TEST_USER and MTAT_TEST_PASSWORD are required');
const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

async function req(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = Object.assign({}, headers);
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, headers: r.headers, text, json };
}
async function login(u, p) {
  const r = await req('/api/login', { method: 'POST', body: { user: u, password: p } });
  const set = r.headers.get('set-cookie') || '';
  return { r, set, cookie: set.split(';')[0] };
}

(async () => {
  if (mode === 'after-restart') {
    const { r, cookie } = await login(user, password);
    assert.strictEqual(r.status, 200, 'sign-in after restart');
    const inbox = await req('/api/inbox', { cookie });
    const saved = list(inbox.json.items).filter((i) => i.customer === 'saved' && i.via === 'analysis');
    assert(saved.length >= 1, 'saved analysis lost across the restart');
    const pkg = await req(`/api/inbox/package?customer=saved&id=${saved[0].id}`, { cookie });
    assert.strictEqual(pkg.status, 200); assert.strictEqual(pkg.json.schema, 'mtat-package/1');
    console.log(`[auth] after restart: ${saved.length} saved analysis(es) still there -- OK`);
    return;
  }

  // 1. Gate: only ping and the sign-in page are open.
  assert.strictEqual((await req('/api/ping')).status, 200, 'ping stays open for the healthcheck');
  const root = await req('/');
  assert.strictEqual(root.status, 302); assert.strictEqual(root.headers.get('location'), '/login');
  const page = await req('/login');
  assert.strictEqual(page.status, 200); assert(/Sign in/.test(page.text));
  for (const [m, p] of [['GET', '/api/inbox'], ['POST', '/api/connect'], ['POST', '/api/heartbeat'], ['GET', '/api/get-debug-log'], ['POST', '/api/shutdown']]) {
    const r = await req(p, { method: m, body: m === 'POST' ? {} : undefined });
    assert.strictEqual(r.status, 401, `${m} ${p} without a session`);
  }
  assert.strictEqual((await req('/api/connect', { method: 'POST', body: {}, cookie: 'mtat_session=forged-token' })).status, 401, 'forged cookie');
  console.log('[auth] gate ok');

  // 2. Sign-in.
  assert.strictEqual((await login(user, 'wrong-password-123')).r.status, 401, 'wrong password');
  assert.strictEqual((await login('nobody', password)).r.status, 401, 'unknown user');
  const ok = await login(user, password);
  assert.strictEqual(ok.r.status, 200, 'valid sign-in');
  for (const attr of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/']) assert(ok.set.includes(attr), `cookie lacks ${attr}: ${ok.set}`);
  const cookie = ok.cookie;
  const ui = await req('/', { cookie });
  assert.strictEqual(ui.status, 200); assert(/"auth":true/.test(ui.text), 'UI knows sign-in is on');
  // Cross-site POST with a valid cookie is still refused by the Origin guard.
  assert.strictEqual((await req('/api/heartbeat', { method: 'POST', body: {}, cookie, headers: { Origin: 'https://evil.example' } })).status, 403, 'CSRF');
  console.log('[auth] sign-in ok (cookie HttpOnly, SameSite=Strict, Secure)');

  // 3. Analysis through the proxy, saved in the volume.
  const targets = scenario.vcenters.map((v) => ({ server: v.name, user: 'twin-ro', pass: 'not-a-secret' }));
  const conn = await req('/api/connect', { method: 'POST', body: { targets }, cookie });
  assert.strictEqual(conn.status, 200); assert(!conn.json.error, conn.json.error);
  const a = scenario.expect.analyze[0];
  const res = await req('/api/analyze', { method: 'POST', body: { cluster: a.cluster, range: a.range }, cookie });
  assert.strictEqual(res.status, 200); assert(!res.json.error, res.json.error);
  const inbox = await req('/api/inbox', { cookie });
  const saved = list(inbox.json.items).filter((i) => i.customer === 'saved' && i.via === 'analysis');
  assert(saved.length >= 1, 'analysis not saved');
  assert.strictEqual(saved[0].hosts, list(res.json.hosts).length);
  assert.strictEqual(saved[0].vms, list(res.json.vms).length);
  const pkg = await req(`/api/inbox/package?customer=saved&id=${saved[0].id}`, { cookie });
  const stored = pkg.json.clusters[0];
  assert.strictEqual(`${stored.server}|${stored.cluster}`, a.cluster);
  assert.strictEqual(Object.keys(stored.ranges)[0], a.range);
  assert.strictEqual(stored.ranges[a.range].dram, res.json.dram, 'saved figures equal the live ones');
  console.log(`[auth] analysis saved as ${saved[0].id}`);

  // 4. Sign-out ends the session.
  const out = await req('/api/logout', { method: 'POST', body: {}, cookie });
  assert.strictEqual(out.status, 200); assert(/Max-Age=0/.test(out.headers.get('set-cookie') || ''));
  assert.strictEqual((await req('/api/inbox', { cookie })).status, 401, 'session still valid after sign-out');
  console.log('[auth] sign-out ok');

  // 5. Lockout: five failures, then even the right password waits.
  for (let i = 0; i < 5; i++) assert.strictEqual((await login(user, 'wrong-password-' + i)).r.status, 401);
  assert.strictEqual((await login(user, password)).r.status, 429, 'no lockout after 5 failures');
  console.log('[auth] lockout ok');
  console.log('[auth] ALL OK');
})().catch((e) => { console.error(e); process.exit(1); });
