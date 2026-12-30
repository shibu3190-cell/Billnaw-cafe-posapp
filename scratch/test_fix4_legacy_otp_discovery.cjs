#!/usr/bin/env node
'use strict';

const assert = require('assert');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error('        ', err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n         ') : err);
    failed++;
  }
}

async function main() {
  console.log('\n=== Fix #4: Legacy Existing-Shop OTP Discovery Tests ===\n');

  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-fix4-legacy-otp-secret-1234567890';
  process.env.FIREBASE_PROJECT_ID = 'abhi-pro-cafe-pos';
  process.env.FIRESTORE_DATABASE_ID = 'test-db';

  const authService = await import('../server/auth-service.js');
  const syncService = await import('../server/sync-service.js');
  const netlifyApi = await import('../netlify/functions/api.js');

  await runTest('F4-01: generateLegacyStoreCodes includes SHOP_<LOCALPART> & trailing-digit-stripped underscore candidates', () => {
    const codes = authService.generateLegacyStoreCodes('Billnaw', 'abhijitmodak55@gmail.com');
    assert.ok(codes.includes('SHOP_ABHIJITMODAK55'), `Expected SHOP_ABHIJITMODAK55 in ${JSON.stringify(codes)}`);
    assert.ok(codes.includes('SHOP_ABHIJITMODAK'), `Expected SHOP_ABHIJITMODAK in ${JSON.stringify(codes)}`);
    assert.ok(codes.some(c => c.startsWith('SHOP-BILLNAW-')), `Must keep existing 4-hex slug candidate: ${JSON.stringify(codes)}`);
  });

  await runTest('F4-02: findExistingStoreByOwnerEmailREST discovers custom prefix store (PRO-CAFESK-0441) via structuredQuery', async () => {
    assert.strictEqual(typeof syncService.findExistingStoreByOwnerEmailREST, 'function', 'findExistingStoreByOwnerEmailREST must be exported');

    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.endsWith(':runQuery')) {
        const parsed = JSON.parse(opts.body || '{}');
        const col = parsed?.structuredQuery?.from?.[0]?.collectionId;
        if (col === 'shops') {
          return {
            ok: true,
            status: 200,
            json: async () => ([
              {
                document: {
                  name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/PRO-CAFESK-0441',
                  fields: {
                    storeCode: { stringValue: 'PRO-CAFESK-0441' },
                    ownerEmail: { stringValue: 'cafesk@example.com' },
                    updatedAt: { stringValue: '2026-11-25T07:53:13.678Z' }
                  },
                  updateTime: '2026-11-25T07:54:45.895396Z'
                }
              }
            ])
          };
        }
        return { ok: true, status: 200, json: async () => ([]) };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };
    try {
      const res = await syncService.findExistingStoreByOwnerEmailREST('cafesk@example.com');
      assert.strictEqual(res.success, true, `Expected discovery success, got ${JSON.stringify(res)}`);
      assert.strictEqual(res.storeCode, 'PRO-CAFESK-0441');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('F4-03: findExistingStoreByOwnerEmailREST strictly rejects mismatched ownerEmail (prevents cross-tenant hijack)', async () => {
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      if (String(url).endsWith(':runQuery')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            {
              document: {
                name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/PRO-VICTIM-9999',
                fields: {
                  storeCode: { stringValue: 'PRO-VICTIM-9999' },
                  ownerEmail: { stringValue: 'victim@example.com' }
                }
              }
            }
          ])
        };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };
    try {
      const res = await syncService.findExistingStoreByOwnerEmailREST('attacker@example.com');
      assert.strictEqual(res.success, false, 'Must never return a store whose ownerEmail does not strictly equal caller email');
      assert.strictEqual(res.storeCode, null);
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('F4-04: Netlify POST /api/auth/verify-otp binds existing PRO-CAFESK-0441 shop when clients/_auth/users/{email} is missing', async () => {
    const targetEmail = 'legacy_pro_owner@example.com';
    const otpCode = '654321';
    const ticket = authService.generateOtpTicket(targetEmail, otpCode, 'login');

    const persistedAuthUsers = [];
    const origFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      // clients/_auth/users/{email} GET -> 404 (not migrated yet); PATCH -> capture persisted mapping
      if (u.includes('/clients/_auth/users/')) {
        if (method === 'PATCH') {
          persistedAuthUsers.push(JSON.parse(opts.body || '{}'));
          return { ok: true, status: 200, json: async () => ({}) };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      }
      // OTP store check -> 404 (falls back to signed otpTicket cleanly)
      if (u.includes('/clients/_auth/otps/')) {
        if (method === 'PATCH') return { ok: true, status: 200, json: async () => ({}) };
        return { ok: false, status: 404, text: async () => 'not found' };
      }
      // structuredQuery finds PRO-CAFESK-0441 in shops
      if (u.endsWith(':runQuery')) {
        const parsed = JSON.parse(opts.body || '{}');
        const col = parsed?.structuredQuery?.from?.[0]?.collectionId;
        if (col === 'shops') {
          return {
            ok: true,
            status: 200,
            json: async () => ([
              {
                document: {
                  name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/PRO-CAFESK-0441',
                  fields: {
                    storeCode: { stringValue: 'PRO-CAFESK-0441' },
                    ownerEmail: { stringValue: targetEmail },
                    updatedAt: { stringValue: '2026-11-25T07:53:13.678Z' }
                  }
                }
              }
            ])
          };
        }
        return { ok: true, status: 200, json: async () => ([]) };
      }
      // GET shops/PRO-CAFESK-0441 -> full shop doc owned by targetEmail
      if (u.endsWith('/shops/PRO-CAFESK-0441')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: {
              storeCode: { stringValue: 'PRO-CAFESK-0441' },
              ownerEmail: { stringValue: targetEmail },
              profile: { mapValue: { fields: { name: { stringValue: 'Cafe SK' }, ownerEmail: { stringValue: targetEmail } } } },
              staff: { arrayValue: { values: [] } },
              tables: { mapValue: { fields: {} } }
            }
          })
        };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    try {
      const resp = await netlifyApi.handler({
        httpMethod: 'POST',
        path: '/api/auth/verify-otp',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: targetEmail,
          otp: otpCode,
          otpTicket: ticket,
          shopName: 'Cafe SK'
        })
      });
      assert.strictEqual(resp.statusCode, 200, `Expected 200, got ${resp.statusCode}: ${resp.body}`);
      const data = JSON.parse(resp.body);
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.storeCode, 'PRO-CAFESK-0441', `Must resolve existing PRO-CAFESK-0441 instead of minting new code; got ${data.storeCode}`);
      assert.strictEqual(data.shop?.name, 'Cafe SK');
      assert.ok(persistedAuthUsers.length >= 1, 'Should persist clients/_auth/users/{email} mapping for future instant logins');
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('F4-05: findExistingStoreByOwnerEmailREST prefers real non-synthetic store and ignores _auth doc', async () => {
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).endsWith(':runQuery')) {
        const parsed = JSON.parse(opts.body || '{}');
        const col = parsed?.structuredQuery?.from?.[0]?.collectionId;
        if (col === 'shops') {
          return {
            ok: true,
            status: 200,
            json: async () => ([
              {
                document: {
                  name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/SHOP_TEST_TMP_123',
                  fields: {
                    storeCode: { stringValue: 'SHOP_TEST_TMP_123' },
                    ownerEmail: { stringValue: 'real@cafe.com' },
                    updatedAt: { stringValue: '2026-12-02T10:00:00.000Z' }
                  }
                }
              },
              {
                document: {
                  name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/SHOP_REALCAFE',
                  fields: {
                    storeCode: { stringValue: 'SHOP_REALCAFE' },
                    ownerEmail: { stringValue: 'real@cafe.com' },
                    updatedAt: { stringValue: '2026-12-01T10:00:00.000Z' }
                  }
                }
              }
            ])
          };
        }
        if (col === 'clients') {
          return {
            ok: true,
            status: 200,
            json: async () => ([
              {
                document: {
                  name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/clients/_auth',
                  fields: { ownerEmail: { stringValue: 'real@cafe.com' } }
                }
              }
            ])
          };
        }
        return { ok: true, status: 200, json: async () => ([]) };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };
    try {
      const res = await syncService.findExistingStoreByOwnerEmailREST('real@cafe.com');
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.storeCode, 'SHOP_REALCAFE', `Expected real store SHOP_REALCAFE, got ${res.storeCode}`);
    } finally {
      global.fetch = origFetch;
    }
  });

  await runTest('F4-06: Security hardening — rejects collection mismatch, ignores profile.email, prefers oldest createTime, surfaces lookupFailed, and keeps ownerEmail immutable', async () => {
    const origFetch = global.fetch;
    try {
      // 1) Collection mismatch (cafes/PRO-X maps to shops, not cafes) + profile.email-only + newer decoy vs older real store
      global.fetch = async (url, opts) => {
        if (String(url).endsWith(':runQuery')) {
          const parsed = JSON.parse(opts.body || '{}');
          const col = parsed?.structuredQuery?.from?.[0]?.collectionId;
          if (col === 'cafes') {
            return {
              ok: true,
              status: 200,
              json: async () => ([
                {
                  document: {
                    name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/cafes/PRO-WRONGCOL-1',
                    fields: { ownerEmail: { stringValue: 'sec@cafe.com' } },
                    createTime: '2025-01-01T00:00:00Z'
                  }
                }
              ])
            };
          }
          if (col === 'shops') {
            return {
              ok: true,
              status: 200,
              json: async () => ([
                {
                  document: {
                    name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/SHOP_NEWER_DECOY',
                    fields: { ownerEmail: { stringValue: 'sec@cafe.com' }, updatedAt: { stringValue: '2026-12-02T12:00:00Z' } },
                    createTime: '2026-12-02T11:00:00Z'
                  }
                },
                {
                  document: {
                    name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/SHOP_ORIGINAL_REAL',
                    fields: { ownerEmail: { stringValue: 'sec@cafe.com' }, updatedAt: { stringValue: '2026-11-01T00:00:00Z' } },
                    createTime: '2026-06-01T00:00:00Z'
                  }
                },
                {
                  document: {
                    name: 'projects/abhi-pro-cafe-pos/databases/test-db/documents/shops/SHOP_CONTACT_ONLY',
                    fields: { profile: { mapValue: { fields: { email: { stringValue: 'sec@cafe.com' } } } } },
                    createTime: '2024-01-01T00:00:00Z'
                  }
                }
              ])
            };
          }
          return { ok: true, status: 200, json: async () => ([]) };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      };
      const res = await syncService.findExistingStoreByOwnerEmailREST('sec@cafe.com');
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.storeCode, 'SHOP_ORIGINAL_REAL', `Must select oldest authoritative store, got ${res.storeCode}`);

      // 2) Query failure surfaces lookupFailed: true
      global.fetch = async () => ({ ok: false, status: 503, text: async () => 'unavailable' });
      const errRes = await syncService.findExistingStoreByOwnerEmailREST('down@cafe.com');
      assert.strictEqual(errRes.success, false);
      assert.strictEqual(errRes.lookupFailed, true, 'Must surface lookupFailed: true on Firestore error');

      // 3) syncStoreToFirestoreREST refuses to overwrite existing ownerEmail with attacker email
      let patchedOwnerEmail = null;
      global.fetch = async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET' && String(url).endsWith('/shops/SHOP_IMMUT_01')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              fields: {
                ownerEmail: { stringValue: 'original@owner.com' },
                profile: { mapValue: { fields: { name: { stringValue: 'Original Cafe' }, ownerEmail: { stringValue: 'original@owner.com' } } } }
              }
            })
          };
        }
        if (method === 'PATCH' && String(url).includes('/shops/SHOP_IMMUT_01?')) {
          const body = JSON.parse(opts.body || '{}');
          patchedOwnerEmail = body?.fields?.ownerEmail?.stringValue || null;
          return { ok: true, status: 200, json: async () => ({}) };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      };
      const syncRes = await syncService.syncStoreToFirestoreREST('SHOP_IMMUT_01', {
        ownerEmail: 'attacker@evil.com',
        profile: { name: 'Original Cafe', ownerEmail: 'attacker@evil.com' }
      });
      assert.strictEqual(syncRes.success, true);
      assert.strictEqual(patchedOwnerEmail, 'original@owner.com', `ownerEmail must stay immutable, got ${patchedOwnerEmail}`);
    } finally {
      global.fetch = origFetch;
    }
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
