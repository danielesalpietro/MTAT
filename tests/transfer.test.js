// Unit tests for the Data Transfer package core embedded in MTAT_v3_1.ps1 (#61): SHA-256,
// pseudonymization (no real name may survive), stable pseudonyms with a key, server-side mapping.
// Run: node tests/transfer.test.js
const fs = require('fs'); const assert = require('assert'); const crypto = require('crypto');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'MTAT_v3_1.ps1'), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf('// --- TRANSFER PACKAGE CORE');
const end = src.indexOf('// --- END TRANSFER PACKAGE CORE ---');
assert(start > 0 && end > start, 'transfer core markers not found');
eval(src.slice(start, end));

// SHA-256 against Node's implementation, including multi-block and non-ASCII input.
for (const s of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'x'.repeat(1000), 'èsxi-ñ-01 ✓']) {
  assert.strictEqual(sha256Hex(s), crypto.createHash('sha256').update(s, 'utf8').digest('hex'), `sha256 of ${JSON.stringify(s.slice(0, 20))}`);
}

const cache = {
  'vc-acme-prod.corp.example|Cluster-A': {
    lastRange: 'Past 7 Days',
    ranges: {
      'Past 7 Days': {
        dram: 1024, consumed: 900, active: 200, cpu: 30,
        hosts: [
          { Cluster: 'Cluster-A', HostName: 'esx01.corp.example', Physical_RAM: 512, Tiering: 'Enabled' },
          { Cluster: 'Cluster-A', HostName: 'esx010.corp.example', Physical_RAM: 512, Tiering: 'ERROR' }
        ],
        vms: [
          { Host: 'esx01.corp.example', VMName: 'sql-payroll', Provisioned_GB: 64, Tiering_Notes: 'pinned on esx01.corp.example' },
          { Host: 'esx010.corp.example', VMName: 'A', Provisioned_GB: 8, Tiering_Notes: 'Active memory ok' }
        ],
        failedHosts: ['esx010.corp.example'], failedVms: ['Cluster-A/sql-payroll (unresolvable)', 'esx01.corp.example/A']
      }
    }
  },
  'RVTools|Branch': { lastRange: 'RVTools snapshot', ranges: { 'RVTools snapshot': { dram: 64, consumed: 50, active: 5, cpu: 10, hosts: [{ HostName: 'branch-esx', Physical_RAM: 64 }], vms: [] } } }
};
const realNames = ['vc-acme-prod.corp.example', 'Cluster-A', 'esx01.corp.example', 'esx010.corp.example', 'sql-payroll', 'branch-esx', 'Branch'];

const anon = buildTransferPackage(cache, { anonymize: true, label: 'Q1' });
const text = JSON.stringify(anon.pkg);
for (const n of realNames) assert(!text.includes(n), `real name leaked: ${n}`);
assert(!/"A"/.test(text) && !/\/A"/.test(text), 'one-letter VM name leaked');
assert(text.includes('Active memory ok'), 'whole-token replacement must not touch "Active"');
assert.strictEqual(anon.pkg.schema, 'mtat-package/1');
assert.strictEqual(anon.pkg.anonymized, true);
assert.strictEqual(anon.pkg.pseudonymStable, false);
assert.deepStrictEqual(anon.pkg.summary, { clusters: 2, ranges: 2, hosts: 3, vms: 2 });
assert.strictEqual(anon.pkg.clusters[1].server, 'RVTools', 'synthetic import server is kept');
assert.strictEqual(anon.pkg.clusters[1].sourceType, 'rvtools');
assert.strictEqual(anon.pkg.clusters[0].sourceType, 'vcenter');
assert(/^vc-[0-9a-f]{10}$/.test(anon.pkg.clusters[0].server));
const r0 = anon.pkg.clusters[0].ranges['Past 7 Days'];
assert(/^host-[0-9a-f]{10}$/.test(r0.hosts[0].HostName) && r0.vms[0].Host === r0.hosts[0].HostName, 'host pseudonym consistent across host and VM rows');
assert.strictEqual(r0.hosts[0].Cluster, anon.pkg.clusters[0].cluster, 'cluster pseudonym consistent');
assert.strictEqual(r0.vms[0].Tiering_Notes, 'pinned on ' + r0.hosts[0].HostName, 'names inside free text replaced');
assert.strictEqual(r0.failedVms[0], anon.pkg.clusters[0].cluster + '/' + r0.vms[0].VMName + ' (unresolvable)');
assert.strictEqual(r0.dram, 1024, 'figures unchanged');
assert.strictEqual(anon.nameMap.length, 8);
assert(!text.includes('nameMap') && !/key/i.test(Object.keys(anon.pkg).join(',')), 'name map / key never inside the package');

// Same key -> same pseudonyms on a later collection; no key -> unlinkable.
const k1 = buildTransferPackage(cache, { anonymize: true, key: 'customer-secret' });
const k2 = buildTransferPackage(cache, { anonymize: true, key: 'customer-secret' });
const k3 = buildTransferPackage(cache, { anonymize: true });
assert.strictEqual(k1.pkg.clusters[0].server, k2.pkg.clusters[0].server);
assert.strictEqual(k1.pkg.pseudonymStable, true);
assert.notStrictEqual(k1.pkg.clusters[0].server, k3.pkg.clusters[0].server);
assert.notStrictEqual(k1.pkg.packageId, k2.pkg.packageId);

// Without pseudonymization the data goes as is.
const plain = buildTransferPackage(cache, { anonymize: false });
assert.strictEqual(plain.pkg.clusters[0].server, 'vc-acme-prod.corp.example');
assert.strictEqual(plain.nameMap.length, 0);
assert.deepStrictEqual(plain.pkg.clusters[0].ranges, cache['vc-acme-prod.corp.example|Cluster-A'].ranges);

// Server side: package -> cache entries, namespaced by customer.
const entries = packageToCacheEntries(JSON.parse(text), 'customer-01');
const keys = Object.keys(entries);
assert.strictEqual(keys.length, 2);
assert(keys[0].startsWith('customer-01/vc-') && keys[0].includes('|cl-'));
assert.strictEqual(entries[keys[0]].lastRange, 'Past 7 Days');
assert.strictEqual(keys[1].split('|')[0], 'customer-01/RVTools');
assert.deepStrictEqual(packageToCacheEntries({ clusters: [] }, 'x'), {});

console.log('transfer tests: OK');
