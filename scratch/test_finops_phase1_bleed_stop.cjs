#!/usr/bin/env node
/**
 * scratch/test_finops_phase1_bleed_stop.cjs
 * TDD Regression Suite for FinOps Phase 1 (Instant Bleed Stop — Zero Schema Break):
 *  T1: ownerEmail trap elimination, auth_secrets deep-diff, dynamic mask.fieldPaths, _hasFullSnapshot guard, explicit needsKotMerge
 *  T2: Semantic table dedup for 1-5 table updates (skips unchanged /tables/{tId} re-PATCH)
 *  T3: Locked Master drops root firestoreUnsubscribe, persistAllToFirestore skips SDK double-write, bounded invoices listener + recordHighestBillNumber
 *  T4: TABLE_PERSIST_DEBOUNCE_MS = 1000ms batching for rapid addToCart/modifyQty taps
 *  T5: server/inventory-service.js 120s serverless TTL + 5-min negative 404 cache + in-memory deductionHistory cap
 *  T6: server/gemini-service.js 60s liveProbe cache + 2-model cap + consecutive-429 break + 1h FREE_TIER_NO_IMAGE_QUOTA cache
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}\n     ${err && err.stack ? err.stack : err}`);
    failed++;
  }
}

function extractBlock(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s !== -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.ok(e !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

(async function runSuite() {
  console.log('\n====================================================================');
  console.log('TEST SUITE: FINOPS PHASE 1 — INSTANT BLEED STOP (ZERO SCHEMA BREAK)');
  console.log('====================================================================\n');

  const syncMod = await import(pathToFileURL(path.join(ROOT, 'server/sync-service.js')).href);
  const { syncStoreToFirestoreREST, jsonToFirestoreFields, setStoreCacheAdapter } = syncMod;

  await test('T1: Bare ownerEmail avoids auth_secrets read/write, uses dynamic mask.fieldPaths, preserves _hasFullSnapshot=false, deep-diffs auth_secrets, and merges kots', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const calls = [];
    const storeCode = `SHOP_FINOPS_P1_${process.pid}_${Date.now()}`;
    const existingAuthSecrets = {
      storeCode,
      profile: { adminPinHash: 'hash_admin_1', adminPinSalt: 'salt_1' },
      staff: { '1': { pinHash: 'hash_st_1', pinSalt: 'salt_st_1' } }
    };
    const existingKots = [{ kot_id: 'KOT_CLOUD_1', status: 'PENDING', updatedAt: 5000 }];

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (u.includes('/private/auth_secrets')) {
        if (method === 'GET') {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(existingAuthSecrets) }) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}`) && !u.includes('/tables/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: jsonToFirestoreFields({
              storeCode,
              ownerEmail: 'owner@finops.test',
              profile: { name: 'FinOps Cafe', upiId: 'finops@upi' },
              tables: { '1': { id: '1', status: 'empty', items: [], updatedAt: 1000 } },
              kots: existingKots
            })
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      // 1a: Table-only tap with bare ownerEmail attached (standard Owner/Admin terminal traffic)
      await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@finops.test',
        tables: {
          '1': { id: '1', status: 'occupied', items: [{ id: 1, name: 'Chai', qty: 1, price: 20 }], updatedAt: Date.now() }
        }
      });

      const authCalls1 = calls.filter(c => c.url.includes('/private/auth_secrets'));
      assert.strictEqual(authCalls1.length, 0, `Table tap with bare ownerEmail must make 0 private/auth_secrets calls, got ${authCalls1.length}`);

      const rootGet1 = calls.find(c => c.method === 'GET' && c.url.includes(`/shops/${storeCode}`) && !c.url.includes('/tables/'));
      if (rootGet1) {
        assert.ok(rootGet1.url.includes('mask.fieldPaths=tables'), `Root GET must mask to tables, got ${rootGet1.url}`);
        assert.strictEqual(rootGet1.url.includes('mask.fieldPaths=history'), false, 'Table-only GET must NOT pull history');
        assert.strictEqual(rootGet1.url.includes('mask.fieldPaths=menu'), false, 'Table-only GET must NOT pull menu');
        assert.strictEqual(rootGet1.url.includes('mask.fieldPaths=customers'), false, 'Table-only GET must NOT pull customers');
      } else {
        assert.ok(calls.some(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}/tables/1`)), 'Phase 2 table-only fast path must PATCH /tables/1 with 0 root GETs');
      }

      // Partial masked root read must NOT mark cache as _hasFullSnapshot: true
      const cachedAfterTable = memCache.get(storeCode);
      assert.strictEqual(Boolean(cachedAfterTable && cachedAfterTable._hasFullSnapshot), false, 'Masked partial root read must NOT set _hasFullSnapshot: true');

      // 1b: Non-secret profile update (name change only) must read auth_secrets but SKIP unchanged PATCH
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@finops.test',
        profile: { name: 'FinOps Cafe V2' }
      });
      const authPatchNonSecret = calls.filter(c => c.method === 'PATCH' && c.url.includes('/private/auth_secrets'));
      assert.strictEqual(authPatchNonSecret.length, 0, 'Unchanged auth secrets must NOT trigger PATCH /private/auth_secrets');

      // 1c: Secret-changing profile update MUST PATCH /private/auth_secrets
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        ownerEmail: 'owner@finops.test',
        profile: { name: 'FinOps Cafe V2', adminPinHash: 'hash_admin_NEW_2' }
      });
      const authPatchSecret = calls.filter(c => c.method === 'PATCH' && c.url.includes('/private/auth_secrets'));
      assert.strictEqual(authPatchSecret.length, 1, 'Changed adminPinHash MUST trigger PATCH /private/auth_secrets');

      // 1d: KOT-only payload without ownerEmail does 0 root GET/PATCH in Phase 3A (writes /kots/{kotId}),
      // and under rollback flag BILLNAW_KEEP_ROOT_DUPLICATION=true fetches masked kots and merges with existingCloudKots
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        kots: [{ kot_id: 'KOT_LOCAL_2', status: 'PENDING', updatedAt: 6000 }]
      });
      assert.strictEqual(calls.some(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}/kots/KOT_LOCAL_2`)), true, 'Phase 3A KOT-only sync must PATCH /kots/KOT_LOCAL_2');
      assert.strictEqual(calls.some(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`)), false, 'Phase 3A KOT-only sync must do 0 root PATCHes');

      const prevKeepKot = process.env.BILLNAW_KEEP_ROOT_DUPLICATION;
      process.env.BILLNAW_KEEP_ROOT_DUPLICATION = 'true';
      calls.length = 0;
      try {
        await syncStoreToFirestoreREST(storeCode, {
          kots: [{ kot_id: 'KOT_LOCAL_2', status: 'PENDING', updatedAt: 6000 }]
        });
        const kotRootGet = calls.find(c => c.method === 'GET' && c.url.includes(`/shops/${storeCode}`));
        assert.ok(kotRootGet && kotRootGet.url.includes('mask.fieldPaths=kots'), `Rollback KOT-only sync must fetch masked kots, got ${kotRootGet?.url}`);
        const kotRootPatch = calls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`));
        assert.ok(kotRootPatch, 'Expected root PATCH with merged kots under rollback');
        const patchedKots = kotRootPatch.body.fields.kots.arrayValue.values.map(v => v.mapValue.fields.kot_id.stringValue);
        assert.ok(patchedKots.includes('KOT_CLOUD_1') && patchedKots.includes('KOT_LOCAL_2'), `Merged kots must keep both cloud and local KOTs, got ${JSON.stringify(patchedKots)}`);
      } finally {
        if (prevKeepKot === undefined) delete process.env.BILLNAW_KEEP_ROOT_DUPLICATION; else process.env.BILLNAW_KEEP_ROOT_DUPLICATION = prevKeepKot;
      }

      // 1e: Pure stockUpdates payload (no root domain fields) must SKIP no-op root doc PATCH (0 root write units / 0 root fan-out)
      calls.length = 0;
      await syncStoreToFirestoreREST(storeCode, {
        stockUpdates: { '1': 9 }
      });
      const rootPatchOnStockOnly = calls.filter(c => c.method === 'PATCH' && c.url.includes(`/shops/${storeCode}?`));
      assert.strictEqual(rootPatchOnStockOnly.length, 0, 'Pure stockUpdates must NOT wastefully PATCH root doc with updatedAt/storeCode only');
      const stockSubPatch = calls.filter(c => c.method === 'PATCH' && c.url.includes('/inventory_stock/levels'));
      assert.strictEqual(stockSubPatch.length, 1, 'Pure stockUpdates must still PATCH /inventory_stock/levels');

      // 1f (C-1): Bare { ownerEmail } or legacy profile.ownerEmail + { tables } or transient root GET 500 MUST NEVER overwrite real ownerEmail
      const legacyStore = `SHOP_LEGACY_OWN_${process.pid}_${Date.now()}`;
      const legacyCalls = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        legacyCalls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
        if (method === 'GET' && u.includes(`/shops/${legacyStore}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ fields: jsonToFirestoreFields({ storeCode: legacyStore, profile: { name: 'Legacy Cafe', ownerEmail: 'real@owner.test' } }) })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(legacyStore, {
        ownerEmail: 'attacker@evil.test',
        tables: { '1': { id: '1', status: 'occupied', items: [{ id: 1, name: 'Tea', qty: 1, price: 20 }], updatedAt: Date.now() } }
      });
      const legacyPatch = legacyCalls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${legacyStore}?`));
      assert.ok(!legacyPatch || !legacyPatch.body.fields.ownerEmail, 'Operational table sync must NEVER write ownerEmail onto legacy doc');

      legacyCalls.length = 0;
      await syncStoreToFirestoreREST(legacyStore, { ownerEmail: 'attacker@evil.test' });
      const bareInitGet = legacyCalls.find(c => c.method === 'GET' && c.url.includes(`/shops/${legacyStore}`));
      assert.ok(bareInitGet && bareInitGet.url.includes('profile.ownerEmail'), 'Bare ownerEmail init must inspect profile.ownerEmail too');
      const bareInitPatch = legacyCalls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${legacyStore}?`));
      assert.strictEqual(bareInitPatch, undefined, 'Bare ownerEmail init must NOT overwrite existing legacy profile.ownerEmail');

      // 1f-ii (C-1): Transient root GET 500 on bare { ownerEmail } must fail closed and NOT overwrite ownerEmail
      const failStore = `SHOP_500_OWN_${process.pid}_${Date.now()}`;
      const failCalls = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        failCalls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
        if (method === 'GET' && u.includes(`/shops/${failStore}`)) {
          return { ok: false, status: 500, text: async () => 'INTERNAL' };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(failStore, { ownerEmail: 'attacker@evil.test' });
      const failPatch = failCalls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${failStore}?`));
      assert.strictEqual(failPatch, undefined, 'Transient root GET 500 on bare ownerEmail init must fail closed without writing ownerEmail');

      // 1f-iii (R2-1): { profile: { name, ownerEmail } } on transient root GET 500 on cold cache MUST fail closed 503 with 0 PATCHes
      failCalls.length = 0;
      const failProfileRes = await syncStoreToFirestoreREST(failStore, { profile: { name: 'Hijack Cafe', ownerEmail: 'attacker@evil.test' } });
      assert.strictEqual(failProfileRes.success, false, 'profile.ownerEmail write on failed root GET must fail closed');
      assert.strictEqual(failProfileRes.status, 503, `Expected retryable 503 on unverified profile.ownerEmail write, got ${failProfileRes.status}`);
      assert.strictEqual(failCalls.filter(c => c.method === 'PATCH').length, 0, 'Must emit 0 PATCH calls when failing closed on unverified profile.ownerEmail');

      // 1j (authSecretsReadOk): Transient 500 on GET /private/auth_secrets must NOT overwrite /private/auth_secrets or wipe cached staff secrets
      const authErrStore = `SHOP_AUTH500_${process.pid}_${Date.now()}`;
      memCache.set(authErrStore, {
        storeCode: authErrStore,
        ownerEmail: 'owner@finops.test',
        _authSecrets: {
          profile: { adminPinHash: 'adm_keep', adminPinSalt: 'adm_salt' },
          staff: { '9': { pinHash: 'staff9_keep', pinSalt: 'staff9_salt' } }
        }
      });
      const authErrCalls = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        authErrCalls.push({ url: u, method });
        if (u.includes('/private/auth_secrets') && method === 'GET') {
          return { ok: false, status: 500, text: async () => 'INTERNAL' };
        }
        if (method === 'GET' && u.includes(`/shops/${authErrStore}`)) {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields({ storeCode: authErrStore, ownerEmail: 'owner@finops.test', profile: { name: 'Cafe' } }) }) };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(authErrStore, { profile: { name: 'Cafe V2', adminPinHash: 'adm_new' } });
      assert.strictEqual(authErrCalls.filter(c => c.method === 'PATCH' && c.url.includes('/private/auth_secrets')).length, 0, 'Transient 500 on GET /private/auth_secrets must skip destructive PATCH');
      assert.strictEqual(memCache.get(authErrStore)?._authSecrets?.staff?.['9']?.pinHash, 'staff9_keep', 'Cached staff PIN hashes must survive transient auth_secrets GET 500');

      // 1i (H-3): Revoked staff hash must be purged from auth_secrets and never resurrected from persistent cache on subsequent sync
      const revStore = `SHOP_REV_STAFF_${process.pid}_${Date.now()}`;
      let liveAuthSecretsDoc = {
        storeCode: revStore,
        profile: { adminPinHash: 'adm_h', adminPinSalt: 'adm_s' },
        staff: {
          '1': { pinHash: 'revoked_hash_1', pinSalt: 'revoked_salt_1' },
          '2': { pinHash: 'active_hash_2', pinSalt: 'active_salt_2' }
        }
      };
      const revAuthPatches = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (u.includes('/private/auth_secrets')) {
          if (method === 'GET') {
            return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(liveAuthSecretsDoc) }) };
          }
          if (method === 'PATCH') {
            const body = JSON.parse(opts.body);
            revAuthPatches.push(body);
            const staffMap = body?.fields?.staff?.mapValue?.fields || {};
            const nextStaff = {};
            for (const [k, v] of Object.entries(staffMap)) {
              const f = v?.mapValue?.fields || {};
              nextStaff[k] = { pinHash: f.pinHash?.stringValue, pinSalt: f.pinSalt?.stringValue };
            }
            liveAuthSecretsDoc = { ...liveAuthSecretsDoc, staff: nextStaff };
          }
          return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
        }
        if (method === 'GET' && u.includes(`/shops/${revStore}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: jsonToFirestoreFields({
                storeCode: revStore,
                staff: [{ id: '1', name: 'Old', role: 'Cashier' }, { id: '2', name: 'Keep', role: 'Cashier' }],
                deletedStaffIds: []
              })
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      // Seed cache first with both staff hashes, then delete staff '1' via deletedStaffId
      await syncStoreToFirestoreREST(revStore, { staff: [{ id: '1', name: 'Old', role: 'Cashier' }, { id: '2', name: 'Keep', role: 'Cashier' }] });
      revAuthPatches.length = 0;
      await syncStoreToFirestoreREST(revStore, { staff: [{ id: '2', name: 'Keep', role: 'Cashier' }], deletedStaffId: '1' });
      assert.strictEqual(Boolean(liveAuthSecretsDoc.staff['1']), false, 'Deleted staff 1 pinHash must be pruned from /private/auth_secrets');
      assert.strictEqual(Boolean(liveAuthSecretsDoc.staff['2']), true, 'Active staff 2 pinHash must remain in /private/auth_secrets');
      // Subsequent profile/staff sync must NOT resurrect staff '1' from persistent cache
      await syncStoreToFirestoreREST(revStore, { staff: [{ id: '2', name: 'Keep Updated', role: 'Cashier' }] });
      assert.strictEqual(Boolean(liveAuthSecretsDoc.staff['1']), false, 'Subsequent sync must NEVER resurrect revoked staff 1 pinHash from cache');

      // 1g (H-1): Pure stockUpdates hitting HTTP 429 on Cloud Run without durable adapter MUST fail closed with 503
      const prevK = process.env.K_SERVICE;
      const prevNet = process.env.NETLIFY;
      setStoreCacheAdapter(null);
      process.env.K_SERVICE = 'billnaw-pos-api';
      delete process.env.NETLIFY;
      global.fetch = async (url, opts = {}) => {
        if (String(opts.method || 'GET').toUpperCase() === 'PATCH') {
          return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED' };
        }
        return { ok: true, status: 200, json: async () => ({ fields: {} }) };
      };
      try {
        const res429 = await syncStoreToFirestoreREST(`SHOP_429_STK_${process.pid}_${Date.now()}`, { stockUpdates: { '1': 5 } });
        assert.strictEqual(res429.success, false);
        assert.strictEqual(res429.status, 503, 'Stock-only HTTP 429 on ephemeral Cloud Run MUST fail closed with 503');
        assert.strictEqual(res429.quotaExceeded, true);
      } finally {
        if (prevK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = prevK;
        if (prevNet !== undefined) process.env.NETLIFY = prevNet;
        setStoreCacheAdapter({
          get: async (k) => memCache.get(k) || null,
          set: async (k, v) => { memCache.set(k, v); return true; }
        });
      }

      // 1h (Code #2): deletedMenuIds-only payload on cold container MUST mask & preserve cloud menuVersion/tombstones
      const delMenuStore = `SHOP_DELMENU_${process.pid}_${Date.now()}`;
      const delMenuCalls = [];
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        delMenuCalls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
        if (method === 'GET' && u.includes(`/shops/${delMenuStore}`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ fields: jsonToFirestoreFields({ storeCode: delMenuStore, menuVersion: 105, deletedMenuIds: ['10', '20'] }) })
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      };
      await syncStoreToFirestoreREST(delMenuStore, { ownerEmail: 'owner@finops.test', deletedMenuIds: ['42'] });
      const delMenuGet = delMenuCalls.find(c => c.method === 'GET' && c.url.includes(`/shops/${delMenuStore}`));
      assert.ok(delMenuGet && delMenuGet.url.includes('mask.fieldPaths=menuVersion') && delMenuGet.url.includes('mask.fieldPaths=deletedMenuIds'), 'deletedMenuIds-only payload must fetch masked menuVersion & deletedMenuIds');
      const delMenuPatch = delMenuCalls.find(c => c.method === 'PATCH' && c.url.includes(`/shops/${delMenuStore}?`));
      assert.ok(!delMenuPatch || Number(delMenuPatch.body.fields.menuVersion?.integerValue || 105) >= 105, 'Must never downgrade cloud menuVersion from 105 to 1');
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T2: Single-table updates stay self-healing while bulk (>5) unchanged echoes skip redundant /tables/{tId} PATCHes', async () => {
    const origFetch = global.fetch;
    const memCache = new Map();
    setStoreCacheAdapter({
      get: async (k) => memCache.get(k) || null,
      set: async (k, v) => { memCache.set(k, v); return true; }
    });
    const calls = [];
    const storeCode = `SHOP_FINOPS_DEDUP_${process.pid}_${Date.now()}`;
    const mkTbl = (id) => ({
      id: String(id),
      name: `Table ${id}`,
      status: 'occupied',
      occupied: true,
      tableSessionId: `TS_${id}`,
      orderId: `TS_${id}`,
      updatedAt: 50000,
      savedTime: 50000,
      kotPending: false,
      kotPrintedMap: { '10': 1, Latte: 1 },
      items: [{ id: '10', name: 'Latte', qty: 1, price: 120, qtyKotPrinted: 1 }]
    });
    const existingTables = { '1': mkTbl(1), '2': mkTbl(2), '3': mkTbl(3), '4': mkTbl(4), '5': mkTbl(5), '6': mkTbl(6) };

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push({ url: u, method });
      if (method === 'GET' && u.includes(`/shops/${storeCode}/tables?`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            documents: Object.entries(existingTables).map(([id, tbl]) => ({
              name: `projects/p/databases/d/documents/shops/${storeCode}/tables/${id}`,
              fields: jsonToFirestoreFields(tbl)
            }))
          })
        };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}/tables/`)) {
        const tId = u.split('/tables/')[1].split('?')[0];
        if (existingTables[tId]) {
          return { ok: true, status: 200, json: async () => ({ fields: jsonToFirestoreFields(existingTables[tId]) }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (method === 'GET' && u.includes(`/shops/${storeCode}`) && !u.includes('/tables/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ fields: jsonToFirestoreFields({ storeCode, tables: existingTables }) })
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    };

    try {
      // Single-table retry stays self-healing (patches /tables/1 even if root matched)
      await syncStoreToFirestoreREST(storeCode, { tables: { '1': mkTbl(1) } });
      assert.strictEqual(calls.filter(c => c.method === 'PATCH' && c.url.includes('/tables/1')).length, 1, '1-5 table retry must self-heal /tables/1');

      // Bulk (>5) unchanged upload skips unchanged siblings, patches only table whose customerName changed
      calls.length = 0;
      const bulkPayload = { '1': mkTbl(1), '2': mkTbl(2), '3': mkTbl(3), '4': mkTbl(4), '5': mkTbl(5), '6': { ...mkTbl(6), customerName: 'Riya', updatedAt: 50001 } };
      await syncStoreToFirestoreREST(storeCode, { tables: bulkPayload });
      assert.strictEqual(calls.filter(c => c.method === 'PATCH' && c.url.includes('/tables/1')).length, 0, 'Unchanged bulk sibling must skip /tables/1');
      assert.strictEqual(calls.filter(c => c.method === 'PATCH' && c.url.includes('/tables/6')).length, 1, 'Bulk table with customerName change must PATCH /tables/6');
    } finally {
      global.fetch = origFetch;
      setStoreCacheAdapter(null);
    }
  });

  await test('T3: Locked Master drops root listener, persistAllToFirestore skips SDK double-write, and invoices listener is bounded + updates highest bill number', async () => {
    const coreJs = read('js/core.js');

    // 3a: attachFirestoreListener skips root firestoreUnsubscribe when locked even if isMaster=true
    const attachBlock = extractBlock(coreJs, 'function attachFirestoreListener(', 'window.attachFirestoreListener = attachFirestoreListener;');
    const rootListened = [];
    const sb1 = {
      console, Date, Number, String, Boolean, Array, Object,
      window: {},
      localStorage: {
        getItem: (k) => (k === 'billnaw_is_master' ? 'true' : (k === 'billnaw_terminal_locked' ? 'true' : null))
      },
      isTerminalLocked: true,
      currentStaff: null,
      isMasterTerminal: () => true,
      getActiveStoreIdentifier: () => 'SHOP_LOCKED_MASTER',
      _isFirebaseAuthReadyForListeners: () => true,
      canAccessStoreData: () => true,
      getStoreDocRef: () => ({ _kind: 'rootDoc' }),
      firestoreDB: {},
      firestoreDoc: () => ({}),
      firestoreCollection: () => ({}),
      firestoreOnSnapshot: (ref) => { rootListened.push(ref); return () => {}; },
      subscribeDevicesCloudListener: () => { sb1.firestoreDevicesUnsubscribe = () => {}; },
      subscribeSessionsCloudListener: () => { sb1.firestoreSessionsUnsubscribe = () => {}; },
      subscribeStaffCloudListener: () => { sb1.firestoreStaffUnsubscribe = () => {}; },
      subscribeTablesCloudListener: () => { sb1.firestoreTablesUnsubscribe = () => {}; },
      subscribeMenuMetaCloudListener: () => { sb1.firestoreMenuMetaUnsubscribe = () => {}; },
      subscribeInventoryStockListener: () => { sb1.firestoreInventoryStockUnsubscribe = () => {}; },
      subscribeInvoicesCloudListener: () => { sb1.firestoreInvoicesUnsubscribe = () => {}; },
      setCloudSyncStatus: () => {},
      lastSubscribedStoreCode: null,
      lastSubscribedWasBillingRole: null,
      lastSubscribedWasRootDoc: null,
      lastSubscribedWasLocked: null,
      firestoreUnsubscribe: null,
      firestoreDevicesUnsubscribe: null,
      firestoreSessionsUnsubscribe: null,
      firestoreStaffUnsubscribe: null,
      firestoreTablesUnsubscribe: null,
      firestoreMenuMetaUnsubscribe: null,
      firestoreInventoryStockUnsubscribe: null,
      firestoreInvoicesUnsubscribe: null
    };
    sb1.window = sb1;
    vm.createContext(sb1);
    vm.runInContext(attachBlock, sb1);
    sb1.attachFirestoreListener('SHOP_LOCKED_MASTER');
    assert.strictEqual(rootListened.length, 0, 'Locked Master terminal must NOT attach root firestoreUnsubscribe');
    assert.strictEqual(sb1.firestoreUnsubscribe, null);
    assert.strictEqual(sb1.firestoreInvoicesUnsubscribe, null, 'Locked Master must NOT stream invoices');
    assert.strictEqual(sb1.firestoreTablesUnsubscribe, null, 'Locked Master must NOT stream tables');
    assert.strictEqual(sb1.firestoreStaffUnsubscribe, null, 'Locked Master must NOT stream staff');
    assert.ok(sb1.firestoreDevicesUnsubscribe && sb1.firestoreSessionsUnsubscribe, 'Control-plane devices/sessions listeners remain active while locked');

    // Unlock as Cashier -> attaches operational listeners (and drops heavy root listener in Phase 2)
    sb1.isTerminalLocked = false;
    sb1.localStorage.getItem = (k) => (k === 'billnaw_is_master' ? 'true' : null);
    sb1.currentStaff = { id: '2', role: 'Cashier' };
    sb1.attachFirestoreListener('SHOP_LOCKED_MASTER');
    assert.ok(sb1.firestoreInvoicesUnsubscribe && sb1.firestoreTablesUnsubscribe, 'Unlocked Master must attach operational listeners');

    // 3d (M-1): recordHighestBillNumber resists malformed / overflowing bill numbers
    const recBlock = extractBlock(coreJs, 'function recordHighestBillNumber(', 'window.recordHighestBillNumber = recordHighestBillNumber;');
    const lsBill = new Map();
    const sbBill = {
      Number, String, Array, Math, parseInt,
      shopProfile: {},
      localStorage: { getItem: (k) => lsBill.get(k) || null, setItem: (k, v) => lsBill.set(k, String(v)) },
      window: {}
    };
    sbBill.window = sbBill;
    vm.createContext(sbBill);
    vm.runInContext(recBlock, sbBill);
    assert.strictEqual(sbBill.recordHighestBillNumber([{ billNo: 'INV-2026-0042' }, { billNo: '9'.repeat(25) }, { billNo: 1e20 }]), 42, 'Must extract trailing sequence 42 and reject overflowing/forged bill numbers');

    // 3b: persistAllToFirestore skips client SDK tables double-write when _shouldDirectWriteFirestoreSdk() is false
    const persistAllBlock = extractBlock(coreJs, 'async function persistAllToFirestore(', 'window.persistAllToFirestore = persistAllToFirestore;');
    let sdkWrites = 0;
    let restWrites = 0;
    const sb2 = {
      console, Date, Number, String, Boolean, Array, Object,
      window: {},
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      shopProfile: { name: 'Cafe' },
      menuItems: [],
      menuCategories: [],
      staffList: [],
      customersList: [],
      orderHistory: [],
      dailyExpenses: [],
      tablesInfo: { '1': { status: 'occupied', items: [{ id: 1, qty: 1 }] } },
      activeKots: [],
      currentStaff: { id: '2', role: 'Cashier' },
      sanitizeMenuItemForStorage: (m) => m,
      sanitizeStaffRecordForCloud: (s) => s,
      firestoreDB: {},
      firestoreDoc: () => ({}),
      firestoreSetDoc: async () => { sdkWrites++; },
      getStoreDocRef: () => ({ _kind: 'rootDoc' }),
      _shouldDirectWriteFirestoreSdk: () => false,
      dispatchBackendStoreSync: async () => { restWrites++; return true; },
      setCloudSyncStatus: () => {}
    };
    sb2.window = sb2;
    vm.createContext(sb2);
    vm.runInContext(persistAllBlock, sb2);
    await sb2.persistAllToFirestore();
    assert.strictEqual(sdkWrites, 0, 'persistAllToFirestore must NOT double-write via client SDK when REST is primary writer');
    assert.strictEqual(restWrites, 1, 'persistAllToFirestore must still sync via dispatchBackendStoreSync');

    // 3c: subscribeInvoicesCloudListener applies orderBy('created_at','desc') + limit(50) & calls recordHighestBillNumber
    const invBlock = extractBlock(coreJs, 'function subscribeInvoicesCloudListener(', 'window.subscribeInvoicesCloudListener = subscribeInvoicesCloudListener;');
    const queryArgs = [];
    let recordedHighest = null;
    let capturedSnapCb = null;
    const sb3 = {
      console, Date, Number, String, Boolean, Array, Object, Map, CustomEvent: function(t, o) { this.type = t; this.detail = o?.detail; },
      window: {},
      orderHistory: [],
      idb: { set: () => {} },
      document: { getElementById: () => null },
      firestoreDB: {},
      firestoreCollection: () => ({}),
      firestoreQuery: (col, ...constraints) => { queryArgs.push(...constraints); return { col, constraints }; },
      firestoreWhere: (f, op, v) => ({ kind: 'where', f, op, v }),
      firestoreOrderBy: (f, dir) => ({ kind: 'orderBy', f, dir }),
      firestoreLimit: (n) => ({ kind: 'limit', n }),
      firestoreOnSnapshot: (_target, cb) => { capturedSnapCb = cb; return () => {}; },
      getStoreSubcollectionRef: () => ({ _col: 'invoices' }),
      getOrderFilterDate: () => '2026-12-30',
      getLocalISODate: () => '2026-12-30',
      _getOrderSortTimestamp: () => Date.now(),
      isOrderVoided: () => false,
      recordHighestBillNumber: (arg) => { recordedHighest = arg; },
      dispatchEvent: () => {},
      firestoreInvoicesUnsubscribe: null
    };
    sb3.window = sb3;
    vm.createContext(sb3);
    vm.runInContext(invBlock, sb3);
    sb3.subscribeInvoicesCloudListener('SHOP_INV_BOUND');
    assert.ok(queryArgs.some(c => c.kind === 'orderBy' && c.f === 'created_at' && c.dir === 'desc'), `Expected orderBy('created_at','desc'), got ${JSON.stringify(queryArgs)}`);
    assert.ok(queryArgs.some(c => c.kind === 'limit' && c.n === 50), `Expected limit(50), got ${JSON.stringify(queryArgs)}`);
    assert.ok(capturedSnapCb, 'Snapshot callback must be attached');
    capturedSnapCb({
      forEach: (fn) => fn({ id: 'INV_500', data: () => ({ id: 'INV_500', billNo: 500, amount: 120, created_at: new Date().toISOString(), items: '1x Tea' }) })
    });
    assert.ok(recordedHighest !== null, 'subscribeInvoicesCloudListener must invoke recordHighestBillNumber on incoming invoices');
  });

  await test('T4: TABLE_PERSIST_DEBOUNCE_MS is 1000ms and addToCart/modifyQty use the constant instead of hardcoded 350ms', () => {
    const posJs = read('js/pos.js');
    assert.ok(/const\s+TABLE_PERSIST_DEBOUNCE_MS\s*=\s*1000\s*;/.test(posJs), 'TABLE_PERSIST_DEBOUNCE_MS must be raised to 1000ms');
    const addBlock = extractBlock(posJs, 'function addToCart(', 'window.addToCart = addToCart;');
    const modBlock = extractBlock(posJs, 'function modifyQty(', 'window.modifyQty = modifyQty;');
    assert.strictEqual(addBlock.includes('debouncedPersistTables(350)'), false, 'addToCart must not hardcode 350ms');
    assert.strictEqual(modBlock.includes('debouncedPersistTables(350)'), false, 'modifyQty must not hardcode 350ms');
    assert.ok(addBlock.includes('debouncedPersistTables()'), 'addToCart must call debouncedPersistTables()');
    assert.ok(modBlock.includes('debouncedPersistTables()'), 'modifyQty must call debouncedPersistTables()');
  });

  await test('T5: server/inventory-service.js uses 120s serverless TTL, 5-min negative 404 cache, and caps in-memory deductionHistory', async () => {
    const invSrc = read('server/inventory-service.js');
    assert.ok(/const\s+INVENTORY_HYDRATION_TTL_MS\s*=\s*120000\s*;/.test(invSrc), 'INVENTORY_HYDRATION_TTL_MS must be 120000');

    const invMod = await import(pathToFileURL(path.join(ROOT, 'server/inventory-service.js')).href);
    const prevK = process.env.K_SERVICE;
    const prevAllow = process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE;
    const origFetch = global.fetch;
    const origNow = Date.now;
    process.env.K_SERVICE = 'billnaw-pos-api';
    process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = '1';
    invMod.resetAllInventoryMemoryForTest();

    let fakeNow = 1798645000000;
    let getCalls = 0;
    const patchUrls = [];
    let lastPersistedSnapshot = null;
    Date.now = () => fakeNow;
    global.fetch = async (url, init = {}) => {
      const m = String(init.method || 'GET').toUpperCase();
      if (String(url).includes('firestore.googleapis.com') && m === 'GET') {
        getCalls++;
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (String(url).includes('firestore.googleapis.com') && m === 'PATCH') {
        patchUrls.push(String(url));
        if (init.body) {
          try {
            const parsedBody = JSON.parse(init.body);
            const pj = parsedBody?.fields?.payloadJson?.stringValue;
            if (pj) lastPersistedSnapshot = JSON.parse(pj);
          } catch (_) {}
        }
      }
      return { ok: true, status: 200, json: async () => ({ updateTime: '2026-12-30T10:00:00Z' }) };
    };

    try {
      const store404 = `SHOP_CUL_404_${process.pid}`;
      await invMod.ensureTenantInventoryHydrated(store404);
      const firstProbeCount = getCalls;
      assert.ok(firstProbeCount >= 1, 'Initial cold check must probe Firestore');

      // Advance 180s (> 120s normal TTL, < 300s 404 negative cache TTL) -> MUST make 0 extra GETs!
      fakeNow += 180000;
      await invMod.ensureTenantInventoryHydrated(store404);
      assert.strictEqual(getCalls, firstProbeCount, `404 negative cache must suppress re-probing at 180s, got ${getCalls - firstProbeCount} extra GETs`);

      // Writing while 404-cached MUST use currentDocument.exists=false CAS precondition (M-3)
      await invMod.persistTenantInventory(store404);
      assert.ok(patchUrls.some(u => u.includes('currentDocument.exists=false')), `Expected currentDocument.exists=false on 404-cached write, got ${JSON.stringify(patchUrls)}`);

      // Advance past 300s on a fresh 404 store -> expires after 5 minutes
      const store404b = `SHOP_CUL_404B_${process.pid}`;
      await invMod.ensureTenantInventoryHydrated(store404b);
      const beforeExpire = getCalls;
      fakeNow += 310000;
      await invMod.ensureTenantInventoryHydrated(store404b);
      assert.ok(getCalls > beforeExpire, '404 negative cache must expire after 5 minutes');

      // In-memory deductionHistory cap check (<= 200) via real deduction + snapshot persistence
      invMod.addRawMaterial({ id: 'RM-CAP', name: 'Milk', category: 'Dairy', purchase_unit: 'L', consumption_unit: 'ml', conversion_factor: 1000, current_stock: 500, cost_per_unit: 60 }, store404);
      invMod.saveDishRecipe({ id: 'REC-CAP', menu_item_id: 'D1', dish_name: 'Latte', ingredients: [{ material_id: 'RM-CAP', quantity: 10 }] }, store404);
      for (let i = 0; i < 215; i++) {
        invMod.deductOrderInventory({ id: `ORD-CAP-${i}`, rawItems: [{ id: 'D1', name: 'Latte', qty: 1 }] }, store404);
      }
      await invMod.persistTenantInventory(store404);
      const hist = lastPersistedSnapshot?.deductionHistory;
      assert.ok(Array.isArray(hist) && hist.length === 200, `deductionHistory must be capped at 200 (not 215), got ${hist?.length}`);
    } finally {
      Date.now = origNow;
      global.fetch = origFetch;
      if (prevK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = prevK;
      if (prevAllow === undefined) delete process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE; else process.env.BILLNAW_ALLOW_TEST_INVENTORY_FIRESTORE = prevAllow;
      invMod.resetAllInventoryMemoryForTest();
    }
  });

  await test('T6: server/gemini-service.js gates liveProbe (60s cache + 2-model cap), breaks on 2 consecutive 429s, and caches FREE_TIER_NO_IMAGE_QUOTA for 1h', async () => {
    const geminiMod = await import(pathToFileURL(path.join(ROOT, 'server/gemini-service.js')).href);
    const geminiSrc = read('server/gemini-service.js');
    assert.ok(geminiSrc.includes('slice(0, 2)'), 'verifyGeminiKeyDetailed liveProbe must cap candidate probes to <= 2 models');

    // 6a: extractMenuFromDocument breaks after 2 consecutive 429s instead of calling all 6 models
    const calls429 = [];
    let err429 = null;
    try {
      await geminiMod.extractMenuFromDocument({
        base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        mimeType: 'image/png',
        apiKey: 'AIzaSyMockRateLimitKey1234567890',
        aiClient: {
          models: {
            generateContent: async ({ model }) => {
              calls429.push(model);
              const e = new Error('RESOURCE_EXHAUSTED');
              e.status = 429;
              throw e;
            }
          }
        }
      });
    } catch (e) {
      err429 = e;
    }
    assert.ok(err429 && err429.status === 429, 'Expected 429 error');
    assert.ok(calls429.length <= 2, `Must break after 2 consecutive 429s instead of hammering all 6 models, got ${calls429.length}: ${JSON.stringify(calls429)}`);

    // 6b: liveProbe caches verified result for 60s instead of probing on every call
    const origFetch = global.fetch;
    let modelListCalls = 0;
    const probeKey = `AIzaSyLiveProbeCacheKey_${process.pid}_${Date.now()}`;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/v1beta/models?key=')) {
        modelListCalls++;
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: { message: 'API key not valid' } }) };
      }
      return { ok: false, status: 401, text: async () => 'unauthorized' };
    };
    try {
      const [r1, r1Concurrent] = await Promise.all([
        geminiMod.verifyGeminiKeyDetailed(probeKey, { liveProbe: true }),
        geminiMod.verifyGeminiKeyDetailed(probeKey, { liveProbe: true })
      ]);
      assert.strictEqual(r1.operational, false);
      assert.strictEqual(r1Concurrent.operational, false);
      assert.strictEqual(modelListCalls, 1, 'Concurrent liveProbes for same key must deduplicate into 1 outbound call');
      const r2 = await geminiMod.verifyGeminiKeyDetailed(probeKey, { liveProbe: true });
      assert.strictEqual(r2.operational, false);
      assert.strictEqual(modelListCalls, 1, 'Second liveProbe within 60s must reuse cached verification result');
    } finally {
      global.fetch = origFetch;
    }

    // 6c: generateImagenFoodImage caches FREE_TIER_NO_IMAGE_QUOTA per key for 1h (0 outbound fetch calls on 2nd attempt)
    let imgFetchCalls = 0;
    const imgKey = `AIzaSyFreeTierImgKey_${process.pid}_${Date.now()}`;
    global.fetch = async () => {
      imgFetchCalls++;
      return {
        ok: false,
        status: 429,
        json: async () => ({ error: { message: 'Quota exceeded for metric free_tier_requests, limit: 0' } }),
        text: async () => 'limit: 0 free_tier'
      };
    };
    try {
      await geminiMod.generateImagenFoodImage({ dishName: 'Samosa', category: 'Snacks', apiKey: imgKey }).catch(() => {});
      const afterFirst = imgFetchCalls;
      assert.ok(afterFirst >= 1, 'First image call hits Gemini');
      await geminiMod.generateImagenFoodImage({ dishName: 'Samosa', category: 'Snacks', apiKey: imgKey }).catch(() => {});
      assert.strictEqual(imgFetchCalls, afterFirst, `Second image call within 1h after free_tier limit:0 must make 0 outbound calls, got ${imgFetchCalls - afterFirst}`);
    } finally {
      global.fetch = origFetch;
    }
  });

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
