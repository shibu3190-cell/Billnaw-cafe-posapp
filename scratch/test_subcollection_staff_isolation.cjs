// scratch/test_subcollection_staff_isolation.cjs
// Regression test suite for Subcollection Staff Isolation, Quota-Resistant Quarantine,
// and Client/Server Multi-Tenant Profile Protection.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function runTests() {
  console.log('====================================================================');
  console.log('🧪 RUNNING SUBCOLLECTION STAFF ISOLATION & MULTI-TENANT TEST SUITE');
  console.log('====================================================================\n');

  // Load server module
  const {
    getStoreFromFirestoreREST,
    syncStoreToFirestoreREST,
    getStoreStateFromPersistentCache,
    saveStoreStateToPersistentCache,
    sanitizeStaffForTenant,
    isAbhijitTenant,
    BAPI_QUARANTINE_STAFF_IDS
  } = await import('../server/sync-service.js');

  const BAPI_NAMES = ['Bapi Halder', 'Gourab Majumder', 'Sourav', 'Sayan', 'Manik', 'Samrat', 'Gopal', 'Amit'];

  // -------------------------------------------------------------------------
  // TEST 1: isAbhijitTenant helper accuracy
  // -------------------------------------------------------------------------
  console.log('📍 TEST 1: isAbhijitTenant helper checks');
  assert.strictEqual(isAbhijitTenant('SHOP_ABHIJITMODAK', null, null), true, 'Must detect SHOP_ABHIJITMODAK');
  assert.strictEqual(isAbhijitTenant('OTHER_SHOP', 'abhijitmodak098@gmail.com', null), true, 'Must detect ownerEmail');
  assert.strictEqual(isAbhijitTenant('OTHER_SHOP', null, { ownerEmail: 'abhijitmodak098@gmail.com' }), true, 'Must detect profile.ownerEmail');
  assert.strictEqual(isAbhijitTenant('SHOP_BAPI92HALDER', 'bapihalder@gmail.com', null), false, 'Must NOT match Bapi shop');
  console.log('  ✅ PASS: Tenant identification is 100% accurate.');

  // -------------------------------------------------------------------------
  // TEST 2: sanitizeStaffForTenant removes leaked IDs and adds deletedStaffIds (Immutability & Purge)
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 2: sanitizeStaffForTenant function unit test');
  const dirtyData = Object.freeze({
    ownerEmail: 'abhijitmodak098@gmail.com',
    staff: Object.freeze([
      { id: 1, name: 'Admin', role: 'Admin' },
      { id: '1793949208017', name: 'Dk', role: 'Staff' },
      { id: '1793965135000', name: 'Bapi Halder', role: 'Staff' }, // Leaked!
      { id: '1793965355981', name: 'Gourab Majumder', role: 'Staff' } // Leaked!
    ]),
    deletedStaffIds: Object.freeze(['999999'])
  });

  const sanitized = sanitizeStaffForTenant('SHOP_ABHIJITMODAK', dirtyData);
  assert.strictEqual(sanitized.staff.length, 2, 'Must retain only 2 genuine staff');
  assert.deepStrictEqual(sanitized.staff.map(s => s.name), ['Admin', 'Dk']);
  assert.ok(sanitized.deletedStaffIds.includes('1793965135000'), 'Must include leaked Bapi ID in deletedStaffIds');
  assert.ok(sanitized.deletedStaffIds.includes('1793965355981'), 'Must include leaked Gourab ID in deletedStaffIds');
  assert.ok(sanitized.deletedStaffIds.includes('999999'), 'Must retain existing deletedStaffIds');
  assert.notStrictEqual(sanitized, dirtyData, 'Must return a new cloned object, preserving immutability');
  console.log('  ✅ PASS: sanitizeStaffForTenant strictly purges leaked profiles and preserves immutability on frozen state.');

  // -------------------------------------------------------------------------
  // TEST 3: Persistent Cache read/write quarantine protection
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 3: Persistent Cache read/write quarantine');
  await saveStoreStateToPersistentCache('SHOP_TEST_CACHE_QUARANTINE', dirtyData);
  const cached = await getStoreStateFromPersistentCache('SHOP_TEST_CACHE_QUARANTINE');
  assert.strictEqual(cached.staff.length, 2, 'Cache read must be sanitized');
  assert.ok(!cached.staff.some(s => BAPI_QUARANTINE_STAFF_IDS.includes(String(s.id))), 'No Bapi staff in cache');
  console.log('  ✅ PASS: Persistent cache read/write is guarded against leaked staff.');

  // -------------------------------------------------------------------------
  // TEST 4 & 5: getStoreFromFirestoreREST tenant quarantine for SHOP_ABHIJITMODAK & SHOP_BAPI92HALDER
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 4: getStoreFromFirestoreREST for SHOP_ABHIJITMODAK (Read-Only)');
  const origFetchIso = global.fetch;
  let abhiResult = await getStoreFromFirestoreREST('SHOP_ABHIJITMODAK');
  const useLocalMock = !abhiResult.success && abhiResult.status === 403 && !process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (useLocalMock) {
    console.log('  🔒 Live Firestore correctly blocked unauthenticated REST read (HTTP 403); verifying tenant quarantine with mocked Firestore payloads...');
    const { jsonToFirestoreFields } = await import('../server/sync-service.js');
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const m = String(opts.method || 'GET').toUpperCase();
      if (m === 'POST' && u.includes(':runQuery')) return { ok: true, status: 200, json: async () => ([]) };
      if (u.includes('/tables') || u.includes('/kots') || u.includes('/invoices')) {
        return { ok: true, status: 200, json: async () => ({ documents: [] }) };
      }
      if (u.includes('/shops/SHOP_ABHIJITMODAK')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            fields: jsonToFirestoreFields({
              storeCode: 'SHOP_ABHIJITMODAK',
              ownerEmail: 'abhijitmodak55@gmail.com',
              staff: [
                { id: '1', name: 'Admin', role: 'Admin' },
                { id: '1793965135000', name: 'Bapi Halder', role: 'Staff' }
              ]
            })
          })
        };
      }
      if (u.includes('/shops/SHOP_BAPI92HALDER')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            fields: jsonToFirestoreFields({
              storeCode: 'SHOP_BAPI92HALDER',
              ownerEmail: 'bapi@example.com',
              staff: [
                { id: '1793965135000', name: 'Bapi Halder', role: 'Admin' },
                { id: '1793965355981', name: 'Gourab Majumder', role: 'Staff' }
              ]
            })
          })
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    abhiResult = await getStoreFromFirestoreREST('SHOP_ABHIJITMODAK', { forceRefresh: true });
  }
  try {
    assert.ok(abhiResult.success, 'Fetch SHOP_ABHIJITMODAK must succeed');
    assert.ok(Array.isArray(abhiResult.staff) && abhiResult.staff.length >= 1, `SHOP_ABHIJITMODAK must have >= 1 genuine staff, got ${abhiResult.staff?.length}`);

    const fetchedNames = abhiResult.staff.map(s => s.name);
    assert.ok(fetchedNames.includes('Admin'), 'Must contain Admin');
    for (const bName of BAPI_NAMES) {
      assert.ok(!fetchedNames.includes(bName), `Must NEVER contain leaked Bapi staff ${bName}`);
    }
    for (const bId of BAPI_QUARANTINE_STAFF_IDS) {
      assert.ok(abhiResult.deletedStaffIds.includes(bId), `deletedStaffIds must record quarantined ID ${bId}`);
    }
    console.log(`  ✅ PASS: SHOP_ABHIJITMODAK state returns ${abhiResult.staff.length} genuine profiles with 0 leaked staff and deletedStaffIds populated.`);

    console.log('\n📍 TEST 5: getStoreFromFirestoreREST for SHOP_BAPI92HALDER');
    const bapiResult = await getStoreFromFirestoreREST('SHOP_BAPI92HALDER', useLocalMock ? { forceRefresh: true } : {});
    assert.ok(bapiResult.success, 'Fetch SHOP_BAPI92HALDER must succeed');
    const bapiStaffNames = bapiResult.staff.map(s => s.name);
    assert.ok(bapiStaffNames.includes('Bapi Halder'), 'Bapi Halder must remain in own shop');
    assert.ok(bapiStaffNames.includes('Gourab Majumder'), 'Gourab Majumder must remain in own shop');
    console.log('  ✅ PASS: SHOP_BAPI92HALDER roster is completely untouched.');
  } finally {
    global.fetch = origFetchIso;
  }

  // -------------------------------------------------------------------------
  // TEST 6: Static code validation of client-side defenses
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 6: Client-Side Defense Static Invariants');
  const coreJs = fs.readFileSync(path.join(__dirname, '../js/core.js'), 'utf8');
  const cloudSyncJs = fs.readFileSync(path.join(__dirname, '../js/cloud-sync.js'), 'utf8');
  const shopAuthJs = fs.readFileSync(path.join(__dirname, '../js/shop-auth.js'), 'utf8');

  // Check 6a: subscribeStaffCloudListener enforces Authoritative Roster Invariant
  assert.ok(
    coreJs.includes('BAPI_LEAKED_IDS') && coreJs.includes('validSubDocs'),
    'subscribeStaffCloudListener must filter subcollection documents through BAPI_LEAKED_IDS'
  );
  assert.ok(
    coreJs.includes('staffList.some(s => String(s?.id || s?.staffId) === sId)'),
    'subscribeStaffCloudListener must check subcollection docs against existing authoritative roster'
  );
  assert.ok(
    !coreJs.includes('staffList = staffDocs;\n            window.staffList = staffList;'),
    'Unfiltered blind overwrite of staffList from subcollection docs MUST NOT exist'
  );

  // Check 6b: initDatabase purges stale cached staff
  assert.ok(
    coreJs.includes('BAPI_QUARANTINE_IDS') && coreJs.includes('cleanStored'),
    'initDatabase must sanitize cafe_staff against BAPI_QUARANTINE_IDS'
  );

  // Check 6c: _renderStaffProfileCards filters and deduplicates
  assert.ok(
    cloudSyncJs.includes('BAPI_QUARANTINE_IDS') && cloudSyncJs.includes('seenIds'),
    '_renderStaffProfileCards must quarantine Bapi IDs and deduplicate profiles'
  );

  // Check 6d: shop-auth.js registers quarantine IDs on login
  assert.ok(
    shopAuthJs.includes('BAPI_QUARANTINE_IDS.forEach(id => recordDeletedStaffId(id))'),
    'shop-auth.js must register BAPI_QUARANTINE_IDS into deletedStaffIds upon login'
  );

  console.log('  ✅ PASS: All 4 client defensive layers verified in source code.');

  // -------------------------------------------------------------------------
  // TEST 7: POST /api/sync/store-data quarantine merge (Mocked Firestore REST — ZERO live customer mutations)
  // -------------------------------------------------------------------------
  console.log('\n📍 TEST 7: Netlify POST /api/sync/store-data quarantine merge (Mocked Firestore REST)');
  const { handler } = await import('../netlify/functions/api.js');
  const { createSignedAuthToken } = await import('../server/auth-service.js');
  const abhiOwnerToken = createSignedAuthToken({ storeCode: 'SHOP_ABHIJITMODAK', email: 'abhijitmodak098@gmail.com', role: 'Owner' });
  const originalFetch = global.fetch;
  let interceptedWrites = 0;
  global.fetch = async (url, init = {}) => {
    const urlStr = String(url || '');
    if (urlStr.includes('firestore.googleapis.com')) {
      if ((init.method || 'GET').toUpperCase() !== 'GET') interceptedWrites++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ fields: {} }),
        json: async () => ({ fields: {} })
      };
    }
    return originalFetch(url, init);
  };
  try {
    const syncEvent = {
      httpMethod: 'POST',
      path: '/api/sync/store-data',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${abhiOwnerToken}`
      },
      body: JSON.stringify({
        storeCode: 'SHOP_ABHIJITMODAK',
        tables: { 'T1': { status: 'occupied', updatedAt: new Date().toISOString() } }
      })
    };
    const syncRes = await handler(syncEvent);
    assert.strictEqual(syncRes.statusCode, 200, 'POST /api/sync/store-data must return 200 OK');
    const parsedSync = JSON.parse(syncRes.body);
    assert.strictEqual(parsedSync.success, true, 'Sync must succeed');
    assert.ok(Array.isArray(parsedSync.deletedStaffIds), 'Must return deletedStaffIds');
    for (const qId of BAPI_QUARANTINE_STAFF_IDS) {
      assert.ok(parsedSync.deletedStaffIds.includes(qId), `deletedStaffIds must include ${qId}`);
    }
    console.log(`  ✅ PASS: POST /api/sync/store-data succeeds (200 OK, ${interceptedWrites} mocked Firestore writes, 0 live mutations).`);
  } finally {
    global.fetch = originalFetch;
  }

  console.log('\n====================================================================');
  console.log('🎉 ALL 7 SUBCOLLECTION STAFF ISOLATION TESTS PASSED 100%!');
  console.log('====================================================================');
}

runTests().catch(err => {
  console.error('\n❌ Test Suite Failed:', err);
  process.exit(1);
});
