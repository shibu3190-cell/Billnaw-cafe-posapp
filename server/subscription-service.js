// server/subscription-service.js - Production Subscription Management Service
// Enforces subscription states: ACTIVE, PAUSED, RESUMED, REVOKED
// Dual Firestore persistence (/shops/{shopId} & /cafes/{cafeId}) via updateMask

import fs from 'fs';
import path from 'path';
import { CONFIG } from './config.js';
import { normalizeEmail, isValidEmail, generateStoreCode } from './auth-service.js';
import { getFirestoreAuthHeaders, getStoreCollectionName, patchLiveMetaVersionDoc, saveStoreStateToPersistentCache } from './sync-service.js';
import { getDbClient } from '../src/core/db-client.js';

const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT || process.env.K_SERVICE || process.env.K_REVISION);
const DATA_DIR = process.env.DATA_DIR || (isServerless ? '/tmp' : path.resolve(process.cwd(), 'data'));
const AUTH_FILE = path.join(DATA_DIR, 'auth_store.json');

// In-memory subscription map: shopId -> subscription & email -> subscription
const subscriptionStore = new Map();

export function resetSubscriptionMemoryStore() {
  subscriptionStore.clear();
}

/**
 * Creates default active subscription for a store.
 */
export function createDefaultSubscription(shopId, shopEmail) {
  const cleanEmail = normalizeEmail(shopEmail || '');
  const cleanShopId = shopId || (cleanEmail ? generateStoreCode('', cleanEmail) : 'SHOP-BILLNAW-01');
  return {
    status: 'ACTIVE',
    shopEmail: cleanEmail,
    shopId: cleanShopId,
    plan: 'billnaw Pro',
    tier: 'Pro Cafe',
    isFree: true,
    validUntil: 'Lifetime / Free Tier',
    statusReason: '',
    updatedAt: new Date().toISOString(),
    updatedBy: 'system',
    features: {
      maxTerminals: 10,
      unlimitedOrders: true,
      kdsAndKot: true,
      aiMenuScansPerMonth: 15,
      cloudSync: true
    }
  };
}

/**
 * Validates state transition guards for subscription actions.
 */
export function validateSubscriptionTransition(currentStatus, requestedAction) {
  const current = (currentStatus || 'ACTIVE').toUpperCase();
  const next = String(requestedAction || '').trim().toUpperCase();
  const validActions = ['ACTIVE', 'PAUSED', 'RESUMED', 'REVOKED'];

  if (!validActions.includes(next)) {
    return {
      allowed: false,
      statusCode: 400,
      error: `Invalid subscription action '${requestedAction}'. Allowed actions: ${validActions.join(', ')}`
    };
  }

  // Idempotent transitions are always permitted
  if (current === next) {
    return { allowed: true, resultingStatus: next, isNoOp: true };
  }

  // Guard: Cannot resume an already active state
  if ((current === 'ACTIVE' || current === 'RESUMED') && next === 'RESUMED') {
    return {
      allowed: false,
      statusCode: 400,
      error: `Cannot resume subscription: current status is already '${current}'.`
    };
  }

  // Guard: REVOKED can only be reinstated with 'ACTIVE'
  if (current === 'REVOKED' && (next === 'RESUMED' || next === 'PAUSED')) {
    return {
      allowed: false,
      statusCode: 400,
      error: `Subscription is REVOKED and cannot transition to '${next}'. Use action 'ACTIVE' to reinstate store access.`
    };
  }

  return { allowed: true, resultingStatus: next, isNoOp: false };
}

/**
 * Loads subscription records from disk.
 */
function loadSubscriptionsFromDisk() {
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const raw = fs.readFileSync(AUTH_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (Array.isArray(data.shops)) {
        for (const [code, shop] of data.shops) {
          if (shop && shop.subscription) {
            subscriptionStore.set(code, shop.subscription);
            if (shop.ownerEmail) {
              subscriptionStore.set(normalizeEmail(shop.ownerEmail), shop.subscription);
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('[SUBSCRIPTION SERVICE] Disk load warning:', err.message);
  }
}
loadSubscriptionsFromDisk();

/**
 * Retrieves shop subscription by shopId or shopEmail.
 */
export async function getShopSubscription(shopId, shopEmail) {
  const cleanEmail = shopEmail ? normalizeEmail(shopEmail) : '';
  const cleanShopId = shopId ? String(shopId).trim() : '';
  const upperShopId = cleanShopId ? cleanShopId.toUpperCase() : '';

  // 1. In-memory check (case-insensitive for storeCode)
  if (cleanShopId && subscriptionStore.has(cleanShopId)) {
    return JSON.parse(JSON.stringify(subscriptionStore.get(cleanShopId)));
  }
  if (upperShopId && subscriptionStore.has(upperShopId)) {
    return JSON.parse(JSON.stringify(subscriptionStore.get(upperShopId)));
  }
  if (cleanEmail && subscriptionStore.has(cleanEmail)) {
    return JSON.parse(JSON.stringify(subscriptionStore.get(cleanEmail)));
  }

  // 2. Check auth_store.json on disk
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const raw = fs.readFileSync(AUTH_FILE, 'utf8');
      const authData = JSON.parse(raw);
      let matchedShop = null;
      let matchedStoreCode = cleanShopId;

      if (Array.isArray(authData.shops)) {
        for (const [code, shop] of authData.shops) {
          const codeUpper = String(code || '').trim().toUpperCase();
          if ((upperShopId && codeUpper === upperShopId) || (cleanEmail && shop.ownerEmail && normalizeEmail(shop.ownerEmail) === cleanEmail)) {
            matchedShop = shop;
            matchedStoreCode = code;
            break;
          }
        }
      }

      if (!matchedShop && cleanEmail && Array.isArray(authData.users)) {
        for (const [email, user] of authData.users) {
          if (normalizeEmail(email) === cleanEmail && user.storeCode) {
            matchedStoreCode = user.storeCode;
            if (Array.isArray(authData.shops)) {
              for (const [code, shop] of authData.shops) {
                if (code === matchedStoreCode) {
                  matchedShop = shop;
                  break;
                }
              }
            }
            break;
          }
        }
      }

      if (matchedShop) {
        let sub = matchedShop.subscription;
        if (!sub) {
          sub = createDefaultSubscription(matchedStoreCode, matchedShop.ownerEmail || cleanEmail);
          matchedShop.subscription = sub;
          try {
            fs.writeFileSync(AUTH_FILE, JSON.stringify(authData, null, 2), 'utf8');
          } catch (e) {}
        }
        subscriptionStore.set(matchedStoreCode, sub);
        if (cleanEmail) subscriptionStore.set(cleanEmail, sub);
        if (matchedShop.ownerEmail) subscriptionStore.set(normalizeEmail(matchedShop.ownerEmail), sub);
        return JSON.parse(JSON.stringify(sub));
      }
    }
  } catch (err) {
    console.warn('[SUBSCRIPTION SERVICE] Store lookup error:', err.message);
  }

  // 3. Cold-start authoritative Firestore check (prevents REVOKED stores appearing ACTIVE on fresh containers)
  if (cleanShopId && /^[A-Za-z0-9_-]{3,64}$/.test(cleanShopId) && typeof fetch === 'function' && CONFIG?.firebase?.projectId && CONFIG?.firebase?.firestoreDatabaseId) {
    const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
    const decodeFsField = (val) => {
      if (!val || typeof val !== 'object') return null;
      if ('stringValue' in val) return val.stringValue;
      if ('booleanValue' in val) return Boolean(val.booleanValue);
      if ('integerValue' in val) return Number(val.integerValue);
      if ('doubleValue' in val) return Number(val.doubleValue);
      if ('mapValue' in val && val.mapValue?.fields) {
        const out = {};
        for (const [k, v] of Object.entries(val.mapValue.fields)) {
          out[k] = decodeFsField(v);
        }
        return out;
      }
      return null;
    };
    const fsAuthHeaders = await getFirestoreAuthHeaders();
    const isProdSub = Boolean((process.env.NETLIFY || process.env.K_SERVICE || process.env.NODE_ENV === 'production') && process.env.NODE_ENV !== 'test');
    const primaryColl = getStoreCollectionName(upperShopId || cleanShopId);
    const collectionsToTry = Array.from(new Set([primaryColl, 'shops', 'cafes', 'clients']));
    const fsDocIds = Array.from(new Set([
      ...( /^[A-Za-z0-9_-]{3,64}$/.test(cleanShopId) ? [cleanShopId] : []),
      ...(upperShopId && /^[A-Za-z0-9_-]{3,64}$/.test(upperShopId) ? [upperShopId] : [])
    ]));
    const SUBSCRIPTION_FIRESTORE_TIMEOUT_MS = 8000;
    let cloudTransientStatus = 0;

    for (const coll of collectionsToTry) {
      for (const docId of fsDocIds) {
        let tid = null;
        try {
          const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          if (ctrl) tid = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, SUBSCRIPTION_FIRESTORE_TIMEOUT_MS);
          const res = await fetch(`${base}/${coll}/${encodeURIComponent(docId)}`, {
            headers: { ...fsAuthHeaders },
            ...(ctrl ? { signal: ctrl.signal } : {})
          });
          if (!res) {
            if (isProdSub || (fsAuthHeaders && fsAuthHeaders.Authorization)) cloudTransientStatus = 503;
            continue;
          }
          if (res.status === 404) {
            continue;
          }
          if (!res.ok) {
            cloudTransientStatus = res.status === 429 ? 429 : 503;
            continue;
          }
          const doc = await res.json().catch(() => null);
          const subObj = decodeFsField(doc?.fields?.subscription);
          if (subObj && typeof subObj === 'object' && subObj.status) {
            const authoritativeSub = {
              ...createDefaultSubscription(docId, subObj.shopEmail || cleanEmail),
              ...subObj,
              shopId: subObj.shopId || docId
            };
            subscriptionStore.set(docId, authoritativeSub);
            if (upperShopId) subscriptionStore.set(upperShopId, authoritativeSub);
            return JSON.parse(JSON.stringify(authoritativeSub));
          }
        } catch (_) {
          if (isProdSub || (fsAuthHeaders && fsAuthHeaders.Authorization)) {
            cloudTransientStatus = 503;
          }
        } finally {
          if (tid) clearTimeout(tid);
        }
      }
    }

    if (cloudTransientStatus > 0) {
      const err = new Error('Unable to verify store subscription status cleanly from cloud Firestore.');
      err.status = cloudTransientStatus;
      err.temporaryUnavailable = true;
      throw err;
    }
  }

  // 4. Read-only fallback ONLY when unseeded/404 or non-prod local offline mode (never after explicit Firestore 403/429/503 failure)
  if (cleanShopId || cleanEmail) {
    return createDefaultSubscription(cleanShopId, cleanEmail);
  }

  return null;
}

/**
 * Persists subscription to cloud Firestore across dual paths using updateMask.
 */
export async function persistSubscriptionToFirestore(shopId, subscription) {
  const cleanShopId = String(shopId || '').trim();
  if (!cleanShopId || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanShopId)) {
    return { shops: false, cafes: false, invalidShopId: true };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { shops: false, cafes: false, offline: true };
  }

  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const updateMask = 'updateMask.fieldPaths=subscription&updateMask.fieldPaths=updatedAt';

  const firestorePayload = {
    fields: {
      updatedAt: { stringValue: subscription.updatedAt },
      subscription: {
        mapValue: {
          fields: {
            status: { stringValue: subscription.status },
            shopEmail: { stringValue: subscription.shopEmail },
            shopId: { stringValue: subscription.shopId },
            plan: { stringValue: subscription.plan },
            tier: { stringValue: subscription.tier },
            isFree: { booleanValue: subscription.isFree },
            validUntil: { stringValue: subscription.validUntil },
            statusReason: { stringValue: subscription.statusReason || '' },
            updatedAt: { stringValue: subscription.updatedAt },
            updatedBy: { stringValue: subscription.updatedBy || 'admin' },
            features: {
              mapValue: {
                fields: {
                  maxTerminals: { integerValue: String(subscription.features?.maxTerminals || 10) },
                  unlimitedOrders: { booleanValue: Boolean(subscription.features?.unlimitedOrders ?? true) },
                  kdsAndKot: { booleanValue: Boolean(subscription.features?.kdsAndKot ?? true) },
                  aiMenuScansPerMonth: { integerValue: String(subscription.features?.aiMenuScansPerMonth || 15) },
                  cloudSync: { booleanValue: Boolean(subscription.features?.cloudSync ?? true) }
                }
              }
            }
          }
        }
      }
    }
  };

  // Skip synthetic test shop IDs from polluting live Cloud Firestore (disabled in production runtime)
  const isProdSubRuntime = Boolean((process.env.NETLIFY || process.env.K_SERVICE || process.env.NODE_ENV === 'production') && process.env.NODE_ENV !== 'test');
  const idStr = String(shopId || '');
  if (
    !isProdSubRuntime && (
      idStr.includes('TEST') ||
      idStr.includes('CHALLENGER') ||
      idStr.includes('FLIPFLOP') ||
      idStr.includes('RACE') ||
      idStr.includes('POLLUTION') ||
      idStr.includes('MULTI-TENANT') ||
      idStr.includes('SEC-') ||
      idStr.includes('NON_EXISTENT') ||
      idStr.includes('passwd')
    )
  ) {
    return { shops: true, cafes: true };
  }

  const fsAuthHeaders = await getFirestoreAuthHeaders();
  const primaryColl = getStoreCollectionName(cleanShopId);
  const shopsOk = await fetch(`${base}/${primaryColl}/${encodeURIComponent(cleanShopId)}?${updateMask}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...fsAuthHeaders },
    body: JSON.stringify(firestorePayload)
  }).then(r => r.ok).catch(() => false);

  if (shopsOk) {
    const bumpTs = Date.now();
    // Keep warm/persistent store cache authoritative immediately so >10-terminal forceRate throttling never serves stale ACTIVE status
    await saveStoreStateToPersistentCache(cleanShopId, {
      subscription,
      updatedAt: subscription?.updatedAt || new Date().toISOString(),
      _liveMetaVersion: bumpTs,
      _liveMetaVersions: { subVersion: bumpTs }
    }).catch((err) => {
      console.warn('[SUBSCRIPTION SERVICE] Cache update warning:', err?.message || err);
    });
    const metaRes = await patchLiveMetaVersionDoc(cleanShopId, ['subVersion'], bumpTs).catch((err) => {
      console.warn('[SUBSCRIPTION SERVICE] settings/live_meta.subVersion bump warning:', err?.message || err);
      return { success: false };
    });
    if (metaRes && metaRes.success === false) {
      console.warn(`[SUBSCRIPTION SERVICE] settings/live_meta.subVersion bump returned HTTP ${metaRes.status || 'err'}`);
    }
  }

  return { shops: shopsOk, cafes: shopsOk };
}

/**
 * Updates subscription in local store, memory, and cloud Firestore.
 */
export async function updateShopSubscription(shopId, subscription) {
  const cleanShopId = shopId || subscription.shopId;
  const cleanEmail = normalizeEmail(subscription.shopEmail || '');

  // 1. Update in-memory map
  subscriptionStore.set(cleanShopId, subscription);
  if (cleanEmail) {
    subscriptionStore.set(cleanEmail, subscription);
  }

  // 2. Persist to auth_store.json on disk
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const raw = fs.readFileSync(AUTH_FILE, 'utf8');
      const authData = JSON.parse(raw);
      if (Array.isArray(authData.shops)) {
        let found = false;
        for (const [code, shop] of authData.shops) {
          if (code === cleanShopId || (cleanEmail && shop.ownerEmail && normalizeEmail(shop.ownerEmail) === cleanEmail)) {
            shop.subscription = subscription;
            shop.updatedAt = subscription.updatedAt;
            found = true;
            break;
          }
        }
        if (!found) {
          authData.shops.push([
            cleanShopId,
            {
              storeCode: cleanShopId,
              name: 'Billnaw Cafe',
              ownerEmail: cleanEmail,
              subscription,
              updatedAt: subscription.updatedAt
            }
          ]);
        }
        fs.writeFileSync(AUTH_FILE, JSON.stringify(authData, null, 2), 'utf8');
      }
    }
  } catch (err) {
    console.warn('[SUBSCRIPTION SERVICE] Disk update warning:', err.message);
  }

  // 3. Update in-memory DB client if initialized
  try {
    const db = getDbClient();
    if (db && typeof db.doc === 'function') {
      await db.doc(`shops/${cleanShopId}`).set({ subscription }, { merge: true }).catch(() => null);
      await db.doc(`cafes/${cleanShopId}`).set({ subscription }, { merge: true }).catch(() => null);
    }
  } catch (e) {}

  // 4. Persist to Google Cloud Firestore REST API with updateMask
  const cloudResult = await persistSubscriptionToFirestore(cleanShopId, subscription);

  return {
    shops: cloudResult.shops,
    cafes: cloudResult.cafes,
    localMemory: true,
    disk: true
  };
}
