/**
 * Regression suite for fix/firestore-listener-auth-guard:
 * - attachFirestoreListener() must NOT attach tenant listeners while window.auth.currentUser is null
 *   (and must NOT poison lastSubscribedStoreCode, so onAuthStateChanged attaches cleanly once signed in)
 * - Direct calls to subscribeDevicesCloudListener / subscribeSessionsCloudListener / subscribeStaffCloudListener
 *   must also skip safely when window.auth.currentUser is null
 * - roleStateUnchanged must re-attach if firestoreSessionsUnsubscribe or firestoreStaffUnsubscribe was cleared
 * - forceRefreshFirebaseAuthForStaffChange() and signOutFirebaseForTerminalLock() detach listeners BEFORE signOut()
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const coreSrc = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
const fbInitSrc = fs.readFileSync(path.join(ROOT, 'js', 'firebase-init.js'), 'utf8');

function makeCoreSandbox() {
  const subscribed = [];
  const statuses = [];
  const ls = new Map([
    ['billnaw_store_code', 'SHOP_GUARD_01'],
    ['billnaw_auth_token', 'tok_guard_1'],
    ['billnaw_auth_mode', 'authenticated'],
    ['billnaw_device_status', 'AUTHORIZED'],
    ['billnaw_is_master', 'true']
  ]);

  const sandbox = {
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Error, Map, Set, URL, Headers, TextEncoder, AbortController,
    setTimeout, clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => ls.set(k, String(v)),
      removeItem: (k) => ls.delete(k)
    },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: { onLine: true },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} },
    idb: { get: async () => null, set: async () => {} },
    CustomEvent: function CustomEvent(n, o) { this.type = n; this.detail = o?.detail; },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }),
    dispatchEvent: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'https://billnawpos.pages.dev', pathname: '/', search: '' },
    canAccessStoreData: () => true,
    getActiveStoreIdentifier: () => 'SHOP_GUARD_01',
    shopProfile: { storeCode: 'SHOP_GUARD_01' },
    currentStaff: { id: 's_1', name: 'Ravi', role: 'Floor Server' },
    isTerminalLocked: false,
    firestoreDB: { _mock: true },
    firestoreDoc: (_db, ...segs) => ({ path: segs.join('/') }),
    firestoreCollection: (_db, ...segs) => ({ path: segs.join('/') }),
    firestoreOnSnapshot: (ref, _onNext, onErr) => {
      subscribed.push({ path: ref.path, onErr });
      return () => {};
    },
    auth: { currentUser: null }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(coreSrc, sandbox, { filename: 'js/core.js' });
  sandbox.setCloudSyncStatus = (state, label) => statuses.push({ state, label });
  sandbox.window.setCloudSyncStatus = sandbox.setCloudSyncStatus;
  sandbox.canAccessStoreData = () => true;
  sandbox.window.canAccessStoreData = sandbox.canAccessStoreData;
  sandbox.window.currentStaff = { id: 's_1', name: 'Ravi', role: 'Floor Server' };
  sandbox.window.isTerminalLocked = false;
  sandbox.window.auth = { currentUser: null };
  return { sandbox, subscribed, statuses };
}

let passed = 0;
let failed = 0;
function runTest(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n    ${err.stack || err.message}`);
  }
}

console.log('\n=== TEST SUITE: fix/firestore-listener-auth-guard ===');

runTest('T1: attachFirestoreListener skips all subscriptions when auth.currentUser is null, then attaches once signed in', () => {
  const { sandbox, subscribed, statuses } = makeCoreSandbox();
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  assert.strictEqual(subscribed.length, 0, `Expected 0 listeners while auth.currentUser is null, got ${subscribed.length}: ${subscribed.map(s => s.path).join(', ')}`);
  assert.ok(statuses.some(s => s.state === 'syncing'), 'Should show syncing/authenticating status while waiting for auth');

  // Now Firebase Auth hydrates (onAuthStateChanged calls attachFirestoreListener)
  sandbox.window.auth.currentUser = { uid: 'usr_1' };
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  assert.ok(subscribed.some(s => s.path.endsWith('/devices')), 'devices listener must attach once authenticated');
  assert.ok(subscribed.some(s => s.path.endsWith('/sessions')), 'sessions listener must attach once authenticated');
  assert.ok(subscribed.some(s => s.path.endsWith('/staff')), 'staff listener must attach once authenticated');
});

runTest('T2: direct subscribe*CloudListener calls skip when auth.currentUser is null', () => {
  const { sandbox, subscribed } = makeCoreSandbox();
  assert.strictEqual(sandbox.subscribeDevicesCloudListener('SHOP_GUARD_01'), null);
  assert.strictEqual(sandbox.subscribeSessionsCloudListener('SHOP_GUARD_01'), null);
  assert.strictEqual(sandbox.subscribeStaffCloudListener('SHOP_GUARD_01'), null);
  assert.strictEqual(subscribed.length, 0, 'Direct subcollection listeners must not attach when unauthenticated');
});

runTest('T3: roleStateUnchanged is idempotent when alive and re-attaches when sessions or staff drops', () => {
  const { sandbox, subscribed } = makeCoreSandbox();
  sandbox.window.auth.currentUser = { uid: 'usr_1' };
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  const countAfterFirst = subscribed.length;

  // Idempotent repeat call while all handles are alive
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  assert.strictEqual(subscribed.length, countAfterFirst, 'Repeat call with live handles must not re-subscribe');

  // Drop sessions listener -> must re-attach sessions
  const sessionsSub = subscribed.find(s => s.path.endsWith('/sessions'));
  assert.ok(sessionsSub && typeof sessionsSub.onErr === 'function');
  const sessionsCountBefore = subscribed.filter(s => s.path.endsWith('/sessions')).length;
  sessionsSub.onErr({ message: 'Missing or insufficient permissions.' });
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  assert.strictEqual(subscribed.filter(s => s.path.endsWith('/sessions')).length, sessionsCountBefore + 1, 'Must re-attach dropped sessions listener');

  // Drop staff listener -> must re-attach staff
  const staffSubs = subscribed.filter(s => s.path.endsWith('/staff'));
  const latestStaffSub = staffSubs[staffSubs.length - 1];
  latestStaffSub.onErr({ message: 'Missing or insufficient permissions.' });
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  assert.strictEqual(subscribed.filter(s => s.path.endsWith('/staff')).length, staffSubs.length + 1, 'Must re-attach dropped staff listener');
});

runTest('T4: attachFirestoreListener remains compatible when window.auth is undefined/null and guards PENDING devices', () => {
  const { sandbox, subscribed } = makeCoreSandbox();
  delete sandbox.window.auth;
  sandbox.attachFirestoreListener('SHOP_GUARD_01');
  assert.ok(subscribed.some(s => s.path.endsWith('/devices')), 'Must remain backward-compatible when window.auth is absent');

  const { sandbox: pSb, subscribed: pSubs } = makeCoreSandbox();
  pSb.canAccessStoreData = () => false;
  pSb.window.canAccessStoreData = pSb.canAccessStoreData;
  pSb.attachFirestoreListener('SHOP_GUARD_01');
  assert.strictEqual(pSubs.length, 0, 'PENDING device must wait for auth before attaching /devices');
  pSb.window.auth.currentUser = { uid: 'usr_pending' };
  pSb.attachFirestoreListener('SHOP_GUARD_01');
  assert.strictEqual(pSubs.filter(s => s.path.endsWith('/devices')).length, 1, 'PENDING device attaches /devices after auth hydrates');
  assert.strictEqual(pSubs.filter(s => s.path.endsWith('/staff')).length, 0, 'PENDING device must not attach /staff');
});

runTest('T5: firebase-init.js detaches listeners before signOut in both staff switch and terminal lock', () => {
  const staffSwitchFn = fbInitSrc.slice(
    fbInitSrc.indexOf('async function forceRefreshFirebaseAuthForStaffChange()'),
    fbInitSrc.indexOf('window.forceRefreshFirebaseAuthForStaffChange')
  );
  const detachIdxSwitch = staffSwitchFn.indexOf('window.detachFirestoreListener()');
  const awaitIdxSwitch = staffSwitchFn.indexOf('await Promise.resolve(window._staffTokenInFlightPromise)');
  const signOutIdxSwitch = staffSwitchFn.indexOf('signOut(auth)');
  assert.ok(detachIdxSwitch !== -1 && detachIdxSwitch < awaitIdxSwitch && detachIdxSwitch < signOutIdxSwitch, 'forceRefreshFirebaseAuthForStaffChange must call window.detachFirestoreListener() inside try/catch BEFORE await & signOut(auth)');
  assert.ok(staffSwitchFn.includes('try { window.detachFirestoreListener(); } catch'), 'detachFirestoreListener in staff switch must be wrapped in try/catch');

  const lockFn = fbInitSrc.slice(
    fbInitSrc.indexOf('async function signOutFirebaseForTerminalLock()'),
    fbInitSrc.indexOf('window.signOutFirebaseForTerminalLock')
  );
  const detachIdxLock = lockFn.indexOf('window.detachFirestoreListener()');
  const signOutIdxLock = lockFn.indexOf('signOut(auth)');
  assert.ok(detachIdxLock !== -1 && detachIdxLock < signOutIdxLock, 'signOutFirebaseForTerminalLock must call window.detachFirestoreListener() BEFORE signOut(auth)');
  assert.ok(lockFn.includes('try { window.detachFirestoreListener(); } catch'), 'detachFirestoreListener in terminal lock must be wrapped in try/catch');
});

console.log(`\n=== SUMMARY: ${passed} Passed, ${failed} Failed (Total: ${passed + failed}) ===`);
process.exit(failed > 0 ? 1 : 0);
