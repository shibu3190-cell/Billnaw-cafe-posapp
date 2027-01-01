const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

function makeFirestoreVal(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(makeFirestoreVal) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = makeFirestoreVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function makeFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = makeFirestoreVal(v);
  }
  return fields;
}

function buildCoreSandbox({ storeCode = 'SHOP-AMBEROAK-9AE7', role = 'Cashier', fetchImpl = null, meshRef = null } = {}) {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
  const storageMap = new Map([
    ['billnaw_store_code', storeCode],
    ['billnaw_auth_token', 'tok_amber_1'],
    ['billnaw_auth_mode', 'authenticated'],
    ['billnaw_active_staff', JSON.stringify({ id: 2, name: role, role })],
    ['billnaw_store_staff', JSON.stringify([{ id: 1, name: 'Admin', role: 'Admin' }, { id: 2, name: role, role }])]
  ]);
  const localStorageMock = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };
  let capturedMesh = null;
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      if (name === 'billnaw_pos_mesh' || name.includes('pos_mesh') || !capturedMesh) {
        capturedMesh = this;
        if (meshRef) meshRef.channel = this;
      }
    }
    postMessage() {}
    close() {}
  }

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Set, Map, Error,
    TextEncoder, AbortController, Headers, URL, URLSearchParams,
    BroadcastChannel: MockBroadcastChannel,
    CustomEvent: class CustomEvent { constructor(n, d) { this.type = n; this.detail = d?.detail; } },
    localStorage: localStorageMock,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: { onLine: true, userAgent: 'Mozilla/5.0 Android 10' },
    document: {
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: () => {}, visibilityState: 'visible',
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} })
    },
    idb: {
      get: async () => null,
      set: async () => true
    },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }))
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.dispatchEvent = () => {};
  sandbox.window.currentStaff = { id: 2, name: role, role };
  sandbox.shopProfile = { storeCode, id: storeCode, ownerEmail: 'amberoak@test.com' };
  vm.createContext(sandbox);
  vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });
  return { sandbox, storageMap };
}

async function runTests() {
  console.log('=== SHOP-AMBEROAK-9AE7 Checkout Resurrection & Post-KOT Auto-Clear TDD Suite ===\n');

  const syncUrl = pathToFileURL(path.join(ROOT, 'server', 'sync-service.js')).href;
  const syncSvc = await import(syncUrl);
  const tBase = 1796950000000;

  // ---------------------------------------------------------------------------
  // TEST 1: Server mergeTableEntry blocks post-checkout resurrection for same tableSessionId even with +90s clock skew
  // ---------------------------------------------------------------------------
  console.log('[TEST 1] Server mergeTableEntry blocks same-session post-checkout resurrection regardless of +90s clock skew...');
  {
    const settledTable = {
      id: '4', status: 'empty', occupied: false, items: [],
      clearedAt: tBase, updatedAt: tBase,
      lastOrderId: 'ORD_1001', clearedSessionId: 'TS_SESSION_A'
    };
    const staleWaiterSkewed = {
      id: '4', status: 'kot', occupied: true,
      tableSessionId: 'TS_SESSION_A', orderId: 'TS_SESSION_A',
      items: [{ id: 101, name: 'Old Coffee', qty: 2, price: 80 }],
      savedTime: tBase - 300000, updatedAt: tBase + 90000 // Waiter clock +90s ahead!
    };
    const merged = syncSvc.mergeTableEntry(settledTable, staleWaiterSkewed);
    assert.strictEqual(merged.status, 'empty', 'Settled table must remain empty when same session arrives with +90s skew');
    assert.deepStrictEqual(merged.items, [], 'Settled items must NOT resurrect');
    console.log('  PASS: Same-session skewed snapshot (+90s) blocked from resurrecting settled table.');
  }

  // ---------------------------------------------------------------------------
  // TEST 2: Server mergeTableEntry allows brand-new KOT session even if prior checkout clock was +30s ahead
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 2] Server mergeTableEntry accepts brand-new KOT session even when prior clearedAt was skewed +30s ahead...');
  {
    const priorFutureClear = {
      id: '7', status: 'empty', occupied: false, items: [],
      clearedAt: tBase + 30000, updatedAt: tBase + 30000,
      lastOrderId: 'ORD_999', clearedSessionId: 'TS_PRIOR_DINER'
    };
    const brandNewKot = {
      id: '7', status: 'kot', occupied: true,
      tableSessionId: 'TS_NEW_DINER', orderId: 'TS_NEW_DINER',
      items: [{ id: 202, name: 'Fresh Pasta', qty: 1, price: 240, qtyKotPrinted: 1 }],
      savedTime: tBase + 15000, updatedAt: tBase + 15000, clearedAt: null
    };
    const merged = syncSvc.mergeTableEntry(priorFutureClear, brandNewKot);
    assert.strictEqual(merged.status, 'kot', 'Brand-new KOT session must NOT be auto-cleared by prior forward-skewed clearedAt');
    assert.strictEqual(merged.items.length, 1, 'Fresh Pasta item must be preserved');
    assert.ok(merged.updatedAt > priorFutureClear.clearedAt, `Accepted new session updatedAt (${merged.updatedAt}) must advance past prior clearedAt (${priorFutureClear.clearedAt})`);
    console.log('  PASS: Brand-new KOT accepted despite +30s prior checkout skew and updatedAt nudged monotonically.');
  }

  // ---------------------------------------------------------------------------
  // TEST 3: Server mergeTableEntry blocks delayed prior-diner clear from wiping brand-new KOT, while honoring same-session clear even >60s skew
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 3] Server mergeTableEntry blocks delayed prior-diner clear over new KOT & honors same-session clear even >60s skew...');
  {
    const activeNewKot = {
      id: '7', status: 'kot', occupied: true,
      tableSessionId: 'TS_NEW_DINER', orderId: 'TS_NEW_DINER',
      items: [{ id: 202, name: 'Fresh Pasta', qty: 1, price: 240, qtyKotPrinted: 1 }],
      savedTime: tBase + 20000, updatedAt: tBase + 20000, clearedAt: null
    };
    const delayedPriorClear = {
      id: '7', status: 'cleared', occupied: false, items: [],
      clearedAt: tBase, updatedAt: tBase,
      lastOrderId: 'ORD_999', clearedSessionId: 'TS_PRIOR_DINER'
    };
    const mergedNewProtected = syncSvc.mergeTableEntry(activeNewKot, delayedPriorClear);
    assert.strictEqual(mergedNewProtected.status, 'kot', 'Delayed prior-diner checkout clear within 60s must NOT wipe a different active KOT session');
    assert.strictEqual(mergedNewProtected.items.length, 1);

    // Same-session clear MUST succeed even if Waiter clock was +120s ahead of Cashier
    const skewedActiveSame = {
      id: '8', status: 'kot', occupied: true,
      tableSessionId: 'TS_DINER_8', orderId: 'TS_DINER_8',
      items: [{ id: 303, name: 'Biryani', qty: 1, price: 220 }],
      savedTime: tBase + 120000, updatedAt: tBase + 120000, clearedAt: null
    };
    const cashierClearSame = {
      id: '8', status: 'cleared', occupied: false, items: [],
      clearedAt: tBase, updatedAt: tBase,
      lastOrderId: 'ORD_888', clearedSessionId: 'TS_DINER_8'
    };
    const mergedSameCleared = syncSvc.mergeTableEntry(skewedActiveSame, cashierClearSame);
    assert.strictEqual(mergedSameCleared.status, 'empty', 'Same-session checkout clear must succeed even under >60s clock skew');
    assert.deepStrictEqual(mergedSameCleared.items, []);
    assert.ok(mergedSameCleared.clearedAt > 0, 'Normalized cleared table must always carry clearedAt');
    console.log('  PASS: Different-session delayed clear blocked; same-session >60s skewed clear honored.');
  }

  // ---------------------------------------------------------------------------
  // TEST 4: Yesterday's 14h-old distinct session STILL blocked from resurrecting today's cleared table + parseTs(0) & clearedAt backfill
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 4] Yesterday 14h-old distinct session blocked + updatedAt=0 / missing clearedAt safety...');
  {
    const clearedToday = {
      id: '3', status: 'empty', occupied: false, items: [],
      clearedAt: tBase, updatedAt: tBase,
      lastOrderId: 'ORD_TODAY', clearedSessionId: 'TS_TODAY'
    };
    const ancientYesterday = {
      id: '3', status: 'occupied', occupied: true,
      tableSessionId: 'TS_YESTERDAY_NIGHT', orderId: 'TS_YESTERDAY_NIGHT',
      items: [{ id: 1, name: 'Yesterday Tea', qty: 1, price: 30 }],
      savedTime: tBase - (14 * 60 * 60 * 1000), updatedAt: tBase - (14 * 60 * 60 * 1000)
    };
    const mergedAncient = syncSvc.mergeTableEntry(clearedToday, ancientYesterday);
    assert.strictEqual(mergedAncient.status, 'empty', '14h-old stale session from yesterday must NOT resurrect today-cleared table');
    assert.deepStrictEqual(mergedAncient.items, []);

    // Incoming clear with updatedAt: 0 but valid clearedAt must still use clearedAt (not stop on 0 via ??)
    const activeWithZero = {
      id: '9', status: 'occupied', occupied: true,
      items: [{ id: 1, name: 'Soup', qty: 1, price: 90 }],
      updatedAt: 0, savedTime: tBase - 10000
    };
    const clearNoClearedAt = {
      id: '9', status: 'cleared', occupied: false, items: [],
      updatedAt: tBase
    };
    const normalizedClear = syncSvc.mergeTableEntry(activeWithZero, clearNoClearedAt);
    assert.strictEqual(normalizedClear.status, 'empty');
    assert.strictEqual(normalizedClear.clearedAt, tBase, '_buildNormalizedClearedTable must backfill clearedAt from updatedAt when omitted');
    console.log('  PASS: Yesterday stale session blocked and clearedAt/0-timestamp normalization verified.');
  }

  // ---------------------------------------------------------------------------
  // TEST 5: Multi-container Blobs cache poisoning — { kots } write (needsRootRead=false) must NOT overwrite fresher Blobs tables
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 5] Multi-container Blobs cache: concurrent { kots } write must NOT poison fresher checkout/KOT tables in Blobs...');
  {
    const storeCode = 'SHOP-BLOBS-POISON-' + Date.now();
    const blobBacking = new Map();
    const origFetch = global.fetch;

    // Seed Blobs with pre-checkout Table 5 (occupied)
    const preCheckoutState = {
      storeCode,
      updatedAt: new Date(tBase - 5000).toISOString(),
      _hasFullSnapshot: true,
      _cachedAt: Date.now() - 2000,
      tables: {
        '5': {
          id: '5', status: 'kot', occupied: true,
          tableSessionId: 'TS_5_OLD',
          items: [{ id: 50, name: 'Old Paneer', qty: 1, price: 200 }],
          updatedAt: tBase - 5000
        }
      },
      kots: []
    };
    blobBacking.set(storeCode, JSON.parse(JSON.stringify(preCheckoutState)));

    syncSvc.setStoreCacheAdapter({
      get: async (k) => (blobBacking.has(k) ? JSON.parse(JSON.stringify(blobBacking.get(k))) : null),
      set: async (k, v) => { blobBacking.set(k, JSON.parse(JSON.stringify(v))); return true; }
    });

    let rootPatchGate;
    const rootPatchBlocked = new Promise(r => { rootPatchGate = r; });

    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'PATCH') {
        // Hold Container B's { kots } PATCH while Container A completes checkout in Blobs!
        await rootPatchBlocked;
        return { ok: true, status: 200, json: async () => ({ updateTime: new Date().toISOString() }) };
      }
      return { ok: true, status: 200, json: async () => ({ fields: {} }) };
    };

    try {
      // Container B starts a { kots } sync (needsRootRead === false): reads preCheckoutState from Blobs
      const kotSyncPromise = syncSvc.syncStoreToFirestoreREST(storeCode, {
        storeCode,
        kots: [{ kot_id: 'KOT-50', table_id: '5', status: 'SERVED', updated_at: new Date(tBase).toISOString() }]
      });
      await new Promise(r => setTimeout(r, 30));

      // Meanwhile, Container A finishes checkout and updates Blobs with Table 5 CLEARED!
      blobBacking.set(storeCode, {
        ...preCheckoutState,
        updatedAt: new Date(tBase + 1000).toISOString(),
        _cachedAt: Date.now(),
        tables: {
          '5': {
            id: '5', status: 'empty', occupied: false, items: [],
            clearedAt: tBase + 1000, updatedAt: tBase + 1000,
            lastOrderId: 'ORD_500', clearedSessionId: 'TS_5_OLD'
          }
        }
      });

      // Now Container B finishes its slow { kots } PATCH and saves persistent cache
      rootPatchGate();
      await kotSyncPromise;

      const finalBlob = blobBacking.get(storeCode);
      assert.strictEqual(finalBlob.tables['5'].status, 'empty', `Concurrent { kots } sync MUST NOT poison Blobs with pre-checkout Table 5, got status=${finalBlob.tables['5'].status}`);
      assert.deepStrictEqual(finalBlob.tables['5'].items, [], 'Blobs Table 5 items must remain cleared');
      console.log('  PASS: Concurrent { kots } sync preserved Container A checkout clear in Netlify Blobs.');
    } finally {
      global.fetch = origFetch;
      syncSvc.setStoreCacheAdapter(null);
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 6: Cold-container failed root GET reads /tables/{tId} subdoc and runs mergeTableEntry (no raw overwrite / no raw status='cleared')
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 6] Cold-container failed root GET falls back to /tables/{tId} mergeTableEntry and normalizes status=cleared...');
  {
    const storeCode = 'SHOP-COLD-SUBDOC-' + Date.now();
    const origFetch = global.fetch;
    const patchedBodies = [];

    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'GET') {
        if (u.includes(`/tables/6`)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: makeFirestoreFields({
                id: '6', status: 'empty', occupied: false, items: [],
                clearedAt: tBase, updatedAt: tBase,
                lastOrderId: 'ORD_600', clearedSessionId: 'TS_6_SETTLED'
              })
            })
          };
        }
        // Root GET fails transiently on cold container!
        return { ok: false, status: 503, text: async () => 'Transient root read failure' };
      }
      if (method === 'PATCH') {
        patchedBodies.push({ url: u, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ updateTime: new Date().toISOString() }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      const res = await syncSvc.syncStoreToFirestoreREST(storeCode, {
        storeCode,
        tables: {
          '6': {
            id: '6', status: 'kot', occupied: true,
            tableSessionId: 'TS_6_SETTLED', orderId: 'TS_6_SETTLED',
            items: [{ id: 1, name: 'Ghost Dish', qty: 1, price: 150 }],
            updatedAt: tBase + 5000
          }
        }
      });
      assert.strictEqual(res.success, true);
      const rootPatch = patchedBodies.find(p => p.url.includes(`/shops/${storeCode}?`));
      const subPatch = patchedBodies.find(p => p.url.includes(`/shops/${storeCode}/tables/6`));
      const patchedT6 = subPatch?.body?.fields || rootPatch?.body?.fields?.tables?.mapValue?.fields?.['6']?.mapValue?.fields;
      assert.strictEqual(patchedT6?.status?.stringValue, 'empty', 'Cold-container fallback must read /tables/6 and block settled-session resurrection');
      assert.strictEqual((patchedT6?.items?.arrayValue?.values || []).length, 0, 'Ghost Dish must NOT overwrite Firestore on cold root read failure');
      console.log('  PASS: Cold-container failed root GET merged against /tables/6 subdoc and blocked Ghost Dish resurrection.');
    } finally {
      global.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 7: Client HEAD 8880308 checkout clear overwrite bug (REPRO 1B) + ISO & equal-ms _subtractCommittedFromQueue
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 7] Client persistCheckoutPacket never gets overwritten by pendingBackendSyncByStore or wiped on same-ms/ISO _subtractCommittedFromQueue...');
  {
    const posts = [];
    const resolvers = [];
    const { sandbox } = buildCoreSandbox({
      fetchImpl: (url, opts) => {
        if (String(url).includes('/api/sync/store-data') && opts?.method === 'POST') {
          posts.push(JSON.parse(opts.body));
          return new Promise(res => resolvers.push(() => res({ ok: true, status: 200, json: async () => ({ success: true }) })));
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
      }
    });

    // 7a: Unrelated sync in-flight + pre-checkout occupied Table 5 in pendingBackendSyncByStore + persistCheckoutPacket clear
    const p0 = sandbox.window.dispatchBackendStoreSync({ tables: { '1': { id: '1', status: 'saved', updatedAt: tBase } } }, true);
    await new Promise(r => setTimeout(r, 15));
    const pPre = sandbox.window.dispatchBackendStoreSync({
      tables: {
        '5': {
          id: '5', status: 'kot', occupied: true,
          tableSessionId: 'TS_5', orderId: 'TS_5',
          items: [{ id: 1, name: 'Old Burger', qty: 1, price: 150 }],
          updatedAt: tBase + 100
        }
      }
    }, true);
    const pChk = sandbox.window.persistCheckoutPacket({
      tableId: '5',
      tableData: {
        id: '5', status: 'cleared', occupied: false, items: [],
        clearedAt: tBase + 100, updatedAt: tBase + 100, // Even same-ms!
        lastOrderId: 'ORD_55', clearedSessionId: 'TS_5'
      },
      newOrder: { id: 'ORD_55', billNo: 55, amount: 150, status: 'PAID' }
    });
    await new Promise(r => setTimeout(r, 15));
    resolvers.shift()(); // Finish p0
    await new Promise(r => setTimeout(r, 35));
    assert.strictEqual(posts.length, 2, 'Expected coalesced follow-up POST');
    const sentT5 = posts[1]?.tables?.['5'];
    assert.ok(sentT5 && (sentT5.status === 'cleared' || sentT5.status === 'empty') && (sentT5.items || []).length === 0,
      `Checkout follow-up POST MUST carry cleared Table 5, not pre-checkout Old Burger! Got: ${JSON.stringify(sentT5)}`);
    resolvers.shift()();
    await Promise.all([p0, pPre, pChk]);

    // 7b: Same-ms / ISO-string in-flight pre-checkout POST #1 must NOT subtract/wipe Table 6 checkout clear from queue!
    posts.length = 0;
    const isoTs = new Date(tBase + 2000).toISOString();
    const pPreIso = sandbox.window.dispatchBackendStoreSync({
      tables: {
        '6': {
          id: '6', status: 'billed', occupied: true,
          tableSessionId: 'TS_6',
          items: [{ id: 2, name: 'Old Fries', qty: 1, price: 90 }],
          updatedAt: isoTs
        }
      }
    }, true);
    await new Promise(r => setTimeout(r, 15));
    const pChkIso = sandbox.window.persistCheckoutPacket({
      tableId: '6',
      tableData: {
        id: '6', status: 'cleared', occupied: false, items: [],
        clearedAt: tBase + 2000, updatedAt: tBase + 2000, // Equal ms to isoTs!
        lastOrderId: 'ORD_66', clearedSessionId: 'TS_6'
      },
      newOrder: { id: 'ORD_66', billNo: 66, amount: 90, status: 'PAID' }
    });
    await new Promise(r => setTimeout(r, 15));
    resolvers.shift()(); // Resolve pPreIso -> must NOT drop Table 6 clear from offline queue!
    await new Promise(r => setTimeout(r, 35));
    assert.strictEqual(posts.length, 2);
    const sentT6 = posts[1]?.tables?.['6'];
    assert.ok(sentT6 && (sentT6.status === 'cleared' || sentT6.status === 'empty') && (sentT6.items || []).length === 0,
      `Equal-ms/ISO _subtractCommittedFromQueue must preserve Table 6 clear! Got: ${JSON.stringify(sentT6)}`);
    resolvers.shift()();
    await Promise.all([pPreIso, pChkIso]);
    console.log('  PASS: Checkout clear preserved across coalescing & same-ms/ISO queue subtraction.');
  }

  // ---------------------------------------------------------------------------
  // TEST 8: Client handleRemoteFirestoreUpdate & posMeshChannel protect new KOT against stale prior clear & block stale resurrection
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 8] Client handleRemoteFirestoreUpdate & posMeshChannel session-aware LWW protection...');
  {
    const meshRef = { channel: null };
    const { sandbox } = buildCoreSandbox({ meshRef });

    // Local Table 3 has brand-new KOT session TS_NEW (20s after prior checkout TS_OLD)
    sandbox.tablesInfo = {
      '3': {
        id: '3', status: 'kot', occupied: true,
        tableSessionId: 'TS_NEW', orderId: 'TS_NEW',
        items: [{ id: 10, name: 'New Pizza', qty: 1, price: 300, qtyKotPrinted: 1 }],
        savedTime: tBase + 20000, updatedAt: tBase + 20000, clearedAt: null
      },
      '4': {
        id: '4', status: 'empty', occupied: false, items: [],
        clearedAt: tBase + 50000, updatedAt: tBase + 50000,
        lastOrderId: 'ORD_44', clearedSessionId: 'TS_4_DONE'
      }
    };
    sandbox.window.tablesInfo = sandbox.tablesInfo;

    // 8a: handleRemoteFirestoreUpdate delivers delayed prior clear (status: 'cleared', clearedSessionId: 'TS_OLD', within 60s!)
    //     and stale pre-checkout resurrection for Table 4 (same TS_4_DONE with +5s skew)
    sandbox.window.handleRemoteFirestoreUpdate({
      tables: {
        '3': {
          id: '3', status: 'cleared', occupied: false, items: [],
          clearedAt: tBase, updatedAt: tBase,
          lastOrderId: 'ORD_OLD', clearedSessionId: 'TS_OLD'
        },
        '4': {
          id: '4', status: 'kot', occupied: true,
          tableSessionId: 'TS_4_DONE', orderId: 'TS_4_DONE',
          items: [{ id: 99, name: 'Resurrected Shake', qty: 1, price: 120 }],
          updatedAt: tBase + 55000
        }
      }
    });
    assert.strictEqual(sandbox.tablesInfo['3'].status, 'kot', 'Delayed prior-session status=cleared must NOT auto-clear brand-new KOT Table 3');
    assert.strictEqual(sandbox.tablesInfo['3'].items.length, 1, 'New Pizza on Table 3 must remain intact');
    assert.strictEqual(sandbox.tablesInfo['4'].status, 'empty', 'Same-session skewed snapshot must NOT resurrect settled Table 4');
    assert.strictEqual(sandbox.tablesInfo['4'].items.length, 0);

    // 8b: posMeshChannel stale background tab broadcasts old Table 4 order & stale Table 3 clear -> BOTH must be rejected!
    assert.ok(meshRef.channel && typeof meshRef.channel.onmessage === 'function', 'posMeshChannel must attach onmessage');
    meshRef.channel.onmessage({
      data: {
        type: 'TABLES_UPDATED',
        storeCode: 'SHOP-AMBEROAK-9AE7',
        tables: {
          '3': { id: '3', status: 'cleared', occupied: false, items: [], clearedAt: tBase, updatedAt: tBase, clearedSessionId: 'TS_OLD' },
          '4': { id: '4', status: 'kot', occupied: true, tableSessionId: 'TS_4_DONE', items: [{ id: 99, name: 'TabB Ghost', qty: 1, price: 120 }], updatedAt: tBase + 60000 }
        }
      }
    });
    assert.strictEqual(sandbox.tablesInfo['3'].items.length, 1, 'posMeshChannel stale clear must NOT wipe active KOT Table 3');
    assert.strictEqual(sandbox.tablesInfo['4'].items.length, 0, 'posMeshChannel stale tab must NOT resurrect settled Table 4');
    console.log('  PASS: handleRemoteFirestoreUpdate and posMeshChannel enforce session-aware LWW.');
  }

  // ---------------------------------------------------------------------------
  // TEST 9: checkAndRolloverStaleTables preserves active midnight-crossing KOT tables & addToCart stamps fresh tableSessionId
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 9] Midnight-crossing KOT survives checkAndRolloverStaleTables; abandoned 15h table rolls over; addToCart sets tableSessionId...');
  {
    const posSrc = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');
    // Verify addToCart creates tableSessionId/orderId and clears stale lastOrderId
    const addToCartSlice = posSrc.slice(posSrc.indexOf('function addToCart('), posSrc.indexOf('window.addToCart = addToCart;'));
    assert.ok(addToCartSlice.includes('tableSessionId'), 'addToCart must stamp tableSessionId on newly opened tables');
    assert.ok(addToCartSlice.includes('lastOrderId = null'), 'addToCart must clear stale lastOrderId when opening a fresh order');

    // Verify confirmCheckout cancels debounce timer instead of flushing pre-checkout occupied items right before clear
    const confirmSlice = posSrc.slice(posSrc.indexOf('async function confirmCheckout('), posSrc.indexOf('async function confirmCheckout(') + 2500);
    assert.ok(!confirmSlice.includes('flushDebouncedTablePersist()'), 'confirmCheckout must NOT flush pre-checkout occupied table immediately before clearing it');

    // Verify getNextUnifiedKotNumber NEVER dispatches persistProfile/persistShopProfile (Hotfix A: zero root writes on KOTs for all roles)
    const kotNoSlice = posSrc.slice(posSrc.indexOf('function getNextUnifiedKotNumber('), posSrc.indexOf('window.getNextUnifiedKotNumber = getNextUnifiedKotNumber;'));
    assert.ok(!kotNoSlice.includes('persistProfile(') && !kotNoSlice.includes('persistShopProfile('), 'getNextUnifiedKotNumber must NOT call persistProfile/persistShopProfile so KOTs never poison offline queue or trigger root profile fan-out');

    // Execute checkAndRolloverStaleTables behavior directly in VM
    const rolloverFnSrc = posSrc.slice(posSrc.indexOf('let _lastStaleTableCheckTime = 0;'), posSrc.indexOf('window.checkAndRolloverStaleTables = checkAndRolloverStaleTables;') + 65);
    const nowMidnightPlus5m = new Date('2026-12-11T00:05:00').getTime();
    const yesterday2355 = new Date('2026-12-10T23:55:00').getTime();
    const yesterday15hAgo = nowMidnightPlus5m - (15 * 60 * 60 * 1000);

    class FixedDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(nowMidnightPlus5m);
        else super(...args);
      }
      static now() { return nowMidnightPlus5m; }
    }
    const posVm = {
      Date: FixedDate,
      Object, Array, Number, String, Boolean, Math,
      tablesInfo: {
        '1': {
          id: '1', status: 'kot', occupied: true,
          items: [{ id: 1, name: 'Late Dinner', qty: 1, price: 200, qtyKotPrinted: 1 }],
          savedTime: yesterday2355, updatedAt: nowMidnightPlus5m - 60000 // Active KOT 1 min ago!
        },
        '2': {
          id: '2', status: 'occupied', occupied: true,
          items: [{ id: 2, name: 'Abandoned Morning Order', qty: 1, price: 100 }],
          savedTime: yesterday15hAgo, updatedAt: yesterday15hAgo // 15h old!
        }
      },
      persistTables: () => {},
      syncTableUI: () => {},
      updateCartUI: () => {},
      syncMenuUIQuantities: () => {},
      showToast: () => {},
      window: {}
    };
    vm.createContext(posVm);
    vm.runInContext(rolloverFnSrc, posVm);
    posVm.window.checkAndRolloverStaleTables({ force: true });

    assert.strictEqual(posVm.tablesInfo['1'].items.length, 1, 'Active midnight-crossing KOT table (updated 1m ago) must NOT be wiped by stale-table rollover');
    assert.strictEqual(posVm.tablesInfo['1'].status, 'kot');
    assert.strictEqual(posVm.tablesInfo['2'].items.length, 0, 'Truly abandoned 15h-old table MUST still roll over to empty');
    assert.strictEqual(posVm.tablesInfo['2'].status, 'empty');
    console.log('  PASS: Midnight-crossing active KOT preserved; 15h abandoned table rolled over; addToCart & confirmCheckout verified.');
  }

  // ---------------------------------------------------------------------------
  // TEST 10: quotaFallback=true disables hasHealthyRealtimeListeners short-circuit so client polls server cache
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 10] Client quotaFallback flag prevents stale Firestore listener short-circuit...');
  {
    const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    assert.ok(coreSrc.includes('_cloudQuotaFallbackActive'), 'js/core.js must track _cloudQuotaFallbackActive when backend returns quotaFallback: true');
    const bgSlice = coreSrc.slice(coreSrc.indexOf('async function runBackgroundHealthCheck('), coreSrc.indexOf('async function runBackgroundHealthCheck(') + 3200);
    assert.ok(bgSlice.includes('_cloudQuotaFallbackActive'), 'runBackgroundHealthCheck must bypass hasHealthyRealtimeListeners short-circuit when _cloudQuotaFallbackActive is true');
    console.log('  PASS: quotaFallback bypasses realtime listener short-circuit cleanly.');
  }

  // ---------------------------------------------------------------------------
  // TEST 11: Review remediations — same-session tableSeq under +2m skew, prototype pollution block, fail-closed mesh & Manager KOT guard
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 11] Review remediations: same-session tableSeq under +2m skew, __proto__ guard, fail-closed mesh & Manager KOT guard...');
  {
    // 11a: Waiter adds Fries (tableSeq=2) after server nudged updatedAt past +2m forward-skewed clearedAt
    const priorClearPlus2m = {
      id: '7', status: 'empty', occupied: false, items: [],
      clearedAt: tBase + 120000, updatedAt: tBase + 120000,
      lastOrderId: 'ORD_1', clearedSessionId: 'TS_1'
    };
    const waiterInit = {
      id: '7', status: 'kot', occupied: true,
      tableSessionId: 'TS_2', orderId: 'TS_2', tableSeq: 1,
      items: [{ id: 1, name: 'Burger', qty: 1, price: 150 }],
      savedTime: tBase + 1000, updatedAt: tBase + 1000
    };
    const step1 = syncSvc.mergeTableEntry(priorClearPlus2m, waiterInit);
    assert.strictEqual(step1.status, 'kot');
    assert.strictEqual(step1.updatedAt, tBase + 120001);

    const waiterAddFries = {
      id: '7', status: 'kot', occupied: true,
      tableSessionId: 'TS_2', orderId: 'TS_2', tableSeq: 2,
      items: [{ id: 1, name: 'Burger', qty: 2, price: 150 }, { id: 2, name: 'Fries', qty: 1, price: 90 }],
      savedTime: tBase + 1000, updatedAt: tBase + 6000
    };
    const step2 = syncSvc.mergeTableEntry(step1, waiterAddFries);
    assert.strictEqual(step2.items.length, 2, 'Same-session tableSeq=2 edit must NOT be dropped under +2m nudged floor');
    assert.strictEqual(step2.items[0].qty, 2, 'Burger qty update must be preserved');
    assert.ok(step2.updatedAt > step1.updatedAt, 'Merged updatedAt must stay strictly monotonic');

    // 11b: Prototype pollution guard on updateTableStatus & fail-closed posMeshChannel when storeCode omitted
    const meshRef = { channel: null };
    const { sandbox } = buildCoreSandbox({ role: 'Admin', meshRef });
    const protoResult = sandbox.window.updateTableStatus('__proto__', 'empty');
    assert.strictEqual(protoResult, false, 'updateTableStatus must reject __proto__');
    assert.strictEqual(({}).status, undefined, 'Object.prototype must never be polluted');

    sandbox.tablesInfo = { '5': { id: '5', status: 'kot', occupied: true, items: [{ id: 1, name: 'Chai', qty: 1, price: 20 }], updatedAt: tBase } };
    sandbox.window.tablesInfo = sandbox.tablesInfo;
    meshRef.channel.onmessage({
      data: { type: 'TABLES_UPDATED', tables: { '5': { id: '5', status: 'empty', items: [], updatedAt: tBase + 5000 } } }
    });
    assert.strictEqual(sandbox.tablesInfo['5'].items.length, 1, 'Authenticated posMeshChannel must reject messages missing storeCode');

    // 11c: _mergePendingTableEntry honors checkout clear when clearedSessionId is omitted (must not conflate lastOrderId)
    const mergedClearNoSess = vm.runInContext(`_mergePendingTableEntry(
      { id: '5', status: 'kot', occupied: true, tableSessionId: 'TS_5', items: [{ id: 1, name: 'Tea', qty: 1 }], updatedAt: ${tBase} },
      { id: '5', status: 'cleared', occupied: false, items: [], lastOrderId: 'ORD_999', clearedAt: ${tBase}, updatedAt: ${tBase} }
    )`, sandbox);
    assert.strictEqual(mergedClearNoSess.status, 'cleared', '_mergePendingTableEntry must not drop sessionless checkout clear due to lastOrderId mismatch');

    // 11d: getNextUnifiedKotNumber must NEVER enqueue persistProfile/persistShopProfile (for Manager, Cashier, or Admin)
    const posSrc = fs.readFileSync(path.join(ROOT, 'js', 'pos.js'), 'utf8');
    const kotNoSlice = posSrc.slice(posSrc.indexOf('function getNextUnifiedKotNumber('), posSrc.indexOf('window.getNextUnifiedKotNumber = getNextUnifiedKotNumber;'));
    assert.ok(!kotNoSlice.includes("=== 'manager'"), 'getNextUnifiedKotNumber must NOT allow Manager to enqueue restricted profile writes');
    assert.ok(!kotNoSlice.includes('persistProfile(') && !kotNoSlice.includes('persistShopProfile('), 'getNextUnifiedKotNumber must NOT dispatch profile sync on KOT generation');

    // 11e: Intra-container concurrent saveStoreStateToPersistentCache serialization prevents TOCTOU race
    const raceStore = 'SHOP-LOCK-RACE-' + Date.now();
    const raceBlobs = new Map();
    raceBlobs.set(raceStore, {
      storeCode: raceStore,
      updatedAt: new Date(tBase).toISOString(),
      tables: { '5': { id: '5', status: 'kot', occupied: true, tableSessionId: 'TS_5', items: [{ id: 1, name: 'Coffee', qty: 1 }], updatedAt: tBase } }
    });
    syncSvc.setStoreCacheAdapter({
      get: async (k) => { await new Promise(r => setTimeout(r, 15)); return raceBlobs.has(k) ? JSON.parse(JSON.stringify(raceBlobs.get(k))) : null; },
      set: async (k, v) => { await new Promise(r => setTimeout(r, 10)); raceBlobs.set(k, JSON.parse(JSON.stringify(v))); return true; }
    });
    try {
      await Promise.all([
        syncSvc.saveStoreStateToPersistentCache(raceStore, {
          updatedAt: new Date(tBase + 1000).toISOString(),
          tables: { '5': { id: '5', status: 'empty', occupied: false, items: [], clearedAt: tBase + 1000, updatedAt: tBase + 1000, clearedSessionId: 'TS_5' } }
        }),
        syncSvc.saveStoreStateToPersistentCache(raceStore, {
          updatedAt: new Date(tBase + 500).toISOString(),
          kots: [{ kot_id: 'KOT-1', status: 'SERVED' }],
          tables: undefined
        })
      ]);
      const finalRace = raceBlobs.get(raceStore);
      assert.strictEqual(finalRace.tables['5'].status, 'empty', 'Serialized cache writes must preserve checkout clear against concurrent { kots } write');
    } finally {
      syncSvc.setStoreCacheAdapter(null);
    }
    console.log('  PASS: All code & security review remediations verified.');
  }

  // ---------------------------------------------------------------------------
  // TEST 12: Re-inspection fixes — no double stockDeltas, monotonic persistTables, newer Cashier beats higher Waiter tableSeq
  // ---------------------------------------------------------------------------
  console.log('\n[TEST 12] Re-inspection fixes: no double stockDeltas on buffered pending bucket, monotonic persistTables, newer Cashier status wins...');
  {
    // 12a: Newer Cashier ready_for_billing (tableSeq=0, updatedAt=T+20000) beats Waiter (tableSeq=6, updatedAt=T+10000)
    const waiterHighSeq = {
      id: '7', status: 'kot', occupied: true,
      tableSessionId: 'TS_7', orderId: 'TS_7', tableSeq: 6,
      items: [{ id: 1, name: 'Burger', qty: 1, price: 150 }],
      updatedAt: tBase + 10000
    };
    const cashierReady = {
      id: '7', status: 'ready_for_billing', occupied: true,
      tableSessionId: 'TS_7', orderId: 'TS_7', tableSeq: 1,
      readyForBillingTime: tBase + 20000, readyForBillingBy: 'Cashier',
      items: [{ id: 1, name: 'Burger', qty: 1, price: 150 }],
      updatedAt: tBase + 20000
    };
    const mergedReady = syncSvc.mergeTableEntry(waiterHighSeq, cashierReady);
    assert.strictEqual(mergedReady.status, 'ready_for_billing', 'Newer Cashier ready_for_billing must NOT be dropped by higher Waiter tableSeq');
    assert.strictEqual(mergedReady.tableSeq, 6, 'Merged tableSeq preserves max sequence');

    // 12b: persistCheckoutPacket with non-empty pendingBackendSyncByStore must NOT double-deduct stockDeltas
    const sentPosts = [];
    const gates = [];
    const { sandbox } = buildCoreSandbox({
      fetchImpl: (url, opts) => {
        if (String(url).includes('/api/sync/store-data') && opts?.method === 'POST') {
          sentPosts.push(JSON.parse(opts.body));
          return new Promise(res => gates.push(() => res({ ok: true, status: 200, json: async () => ({ success: true }) })));
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
      }
    });
    const pFirst = sandbox.window.dispatchBackendStoreSync({ tables: { '1': { id: '1', status: 'saved', updatedAt: tBase } } }, true);
    await new Promise(r => setTimeout(r, 15));
    // Buffer a pre-checkout Table 5 update in pendingBackendSyncByStore
    const pBuf = sandbox.window.dispatchBackendStoreSync({
      tables: { '5': { id: '5', status: 'kot', occupied: true, tableSessionId: 'TS_5', items: [{ id: 9, name: 'Cake', qty: 2, price: 100 }], updatedAt: tBase + 100 } }
    }, true);
    const pCheck = sandbox.window.persistCheckoutPacket({
      tableId: '5',
      tableData: { id: '5', status: 'cleared', occupied: false, items: [], clearedAt: tBase + 101, updatedAt: tBase + 101, lastOrderId: 'ORD_99', clearedSessionId: 'TS_5' },
      newOrder: { id: 'ORD_99', billNo: 99, amount: 200, status: 'PAID' },
      stockDeltas: { '9': { delta: -2, fallbackQty: 8 } }
    });
    await new Promise(r => setTimeout(r, 15));
    gates.shift()(); // Finish pFirst -> triggers coalesced follow-up POST
    await new Promise(r => setTimeout(r, 35));
    assert.strictEqual(sentPosts.length, 2);
    assert.strictEqual(sentPosts[1].stockDeltas['9'].delta, -2, `stockDeltas must NOT double-deduct (-4)! Got: ${JSON.stringify(sentPosts[1].stockDeltas)}`);
    gates.shift()();
    await Promise.all([pFirst, pBuf, pCheck]);

    // 12c: persistTables preserves monotonic updatedAt & clearedAt above Date.now()
    const futureFloor = Date.now() + 30000;
    sandbox.tablesInfo = {
      '3': { id: '3', status: 'kot', occupied: true, items: [{ id: 1, name: 'Tea', qty: 1 }], updatedAt: futureFloor }
    };
    sandbox.window.tablesInfo = sandbox.tablesInfo;
    sandbox.window.persistTables({ skipSync: true });
    assert.ok(sandbox.tablesInfo['3'].updatedAt >= futureFloor, 'persistTables must preserve monotonic updatedAt floor above Date.now()');
    sandbox.tablesInfo['3'] = { id: '3', status: 'empty', occupied: false, items: [], clearedAt: futureFloor + 1, updatedAt: futureFloor + 1 };
    sandbox.window.persistTables({ skipSync: true });
    assert.ok(sandbox.tablesInfo['3'].clearedAt >= futureFloor + 1, 'persistTables must preserve monotonic clearedAt floor above Date.now()');
    console.log('  PASS: No double stockDeltas, monotonic persistTables, and newer Cashier status preserved.');
  }

  console.log('\nALL 12 SHOP-AMBEROAK-9AE7 LWW / CHECKOUT / KOT TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
