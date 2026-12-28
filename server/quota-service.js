// server/quota-service.js - Client AI Quota & Custom Key Management
// Enforces 15 scans/month default limit, per-shop Firestore subcollection tracking,
// calendar month auto-reset (YYYY-MM), atomic concurrency locking, and custom API keys.

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';
import { resolveGeminiApiKey } from './gemini-service.js';
import { getFirestoreAuthHeaders } from './sync-service.js';

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
export const DEFAULT_MONTHLY_LIMIT = 15;
const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT || process.env.K_SERVICE || process.env.K_REVISION);
const DATA_DIR = process.env.DATA_DIR || (isServerless ? '/tmp' : path.resolve(process.cwd(), 'data'));
const QUOTA_FILE = path.join(DATA_DIR, 'ai-quota.json');

const localClientMemoryStore = new Map();
const shopMutexMap = new Map();
const shopInFlightMap = new Map();
const lockStorage = new AsyncLocalStorage();

/**
 * Normalizes shop identifier to prevent regex or path injection failures.
 */
export function normalizeShopId(rawId) {
  if (typeof rawId === 'object' && rawId !== null) {
    rawId = rawId.shopId || rawId.clientId || rawId.storeCode || '';
  }
  const clean = String(rawId || '').trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return (clean && clean.length >= 3) ? clean.slice(0, 64) : 'SHOP-BILLNAW-01';
}

function loadQuotaStoreFromDisk() {
  try {
    if (fs.existsSync(QUOTA_FILE)) {
      const raw = fs.readFileSync(QUOTA_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') {
        Object.entries(data).forEach(([k, v]) => {
          if (v && typeof v === 'object') {
            localClientMemoryStore.set(k, v);
          }
        });
      }
    }
  } catch (err) {
    // Non-fatal disk fallback
  }
}

function saveQuotaStoreToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const data = Object.create(null);
    for (const [k, v] of localClientMemoryStore.entries()) {
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      // Exclude synthetic test prefixes from persistent disk store
      if (k.startsWith('TEST') || k.startsWith('ADV_') || k.startsWith('AUDITOR') || k.startsWith('BURST') || k.startsWith('EXHAUST') || k.startsWith('PROBE') || k.startsWith('SHOP_GUARD') || k.startsWith('SHOP_TENANT') || k.startsWith('SHOP_AUTH')) {
        continue;
      }
      data[k] = v;
    }
    fs.writeFileSync(QUOTA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    // Non-fatal disk warning
  }
}

// Initial hydration from disk
loadQuotaStoreFromDisk();

/**
 * In-process promise mutex to serialize concurrent quota checks and increments per shop.
 * Supports re-entrant acquisition within the same async call tree to prevent deadlocks.
 */
export async function withShopLock(shopId, fn) {
  const target = normalizeShopId(shopId);
  const heldLocks = lockStorage.getStore();
  if (heldLocks && heldLocks.has(target)) {
    return await fn();
  }

  const prevLock = shopMutexMap.get(target) || Promise.resolve();
  let release;
  const nextLock = new Promise(resolve => { release = resolve; });
  shopMutexMap.set(target, nextLock);

  await prevLock;
  const newHeldLocks = new Set(heldLocks || []);
  newHeldLocks.add(target);

  try {
    return await lockStorage.run(newHeldLocks, fn);
  } finally {
    release();
    if (shopMutexMap.get(target) === nextLock) {
      shopMutexMap.delete(target);
    }
  }
}

/**
 * Release an active in-flight scan reservation slot for a shop.
 * Used during error/fallback/rejection paths when an extraction fails or is aborted.
 */
export function releaseAiQuotaSlot(shopId) {
  const target = normalizeShopId(shopId);
  const inFlight = shopInFlightMap.get(target) || 0;
  if (inFlight <= 1) {
    shopInFlightMap.delete(target);
  } else {
    shopInFlightMap.set(target, inFlight - 1);
  }
  return true;
}

const QUOTA_READ_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes TTL for passive quota badge lookups
const MAX_QUOTA_CACHE_ENTRIES = 500;
const quotaReadCacheMeta = new Map();

function setBoundedMapEntry(map, key, val) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > MAX_QUOTA_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/**
 * Clear in-memory quota tracking state (for tests and cache clearing)
 */
export function resetQuotaMemoryStore() {
  localClientMemoryStore.clear();
  quotaReadCacheMeta.clear();
  shopMutexMap.clear();
  shopInFlightMap.clear();
  return true;
}

// Helper to get current calendar year-month string (e.g., '2026-11')
export function getCurrentYearMonth(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

function _parseQuotaFirestoreDoc(doc) {
  if (!doc || !doc.fields) return null;
  const data = {};
  for (const [key, valueObj] of Object.entries(doc.fields)) {
    if ('stringValue' in valueObj) data[key] = valueObj.stringValue;
    else if ('integerValue' in valueObj) data[key] = parseInt(valueObj.integerValue, 10);
    else if ('doubleValue' in valueObj) data[key] = parseFloat(valueObj.doubleValue);
    else if ('booleanValue' in valueObj) data[key] = valueObj.booleanValue;
    else if ('nullValue' in valueObj) data[key] = null;
  }
  return data;
}

function _maskGeminiKey(cleanKey) {
  return cleanKey && cleanKey.length > 0
    ? `${cleanKey.substring(0, 7)}...${cleanKey.slice(-4)}`
    : 'Global Server Key (Default)';
}

function _isSyntheticQuotaTestId(targetId) {
  const isProdQuotaRuntime = Boolean((process.env.NETLIFY || process.env.K_SERVICE || process.env.K_REVISION || process.env.NODE_ENV === 'production') && process.env.NODE_ENV !== 'test');
  const idStr = String(targetId || '');
  return Boolean(
    !isProdQuotaRuntime && (
      idStr.includes('TEST') ||
      idStr.includes('ADV_') ||
      idStr.includes('AUDITOR') ||
      idStr.includes('BURST') ||
      idStr.includes('EXHAUST') ||
      idStr.includes('BYOK') ||
      idStr.includes('PROBE') ||
      idStr.includes('FAIL_RELEASE') ||
      idStr.includes('MULTI_SHOP') ||
      idStr.includes('SHOP_GUARD') ||
      idStr.includes('SHOP_TENANT') ||
      idStr.includes('SHOP_AUTH')
    )
  );
}

async function _writePrivateAiConfigAndScrubQuota(targetId, cleanKey, fsAuthHeaders) {
  const hasCustomKey = Boolean(cleanKey && cleanKey.length > 0);
  const keyMasked = _maskGeminiKey(cleanKey);
  const timestamp = new Date().toISOString();
  const privateAiUrl = `${FIRESTORE_BASE}/shops/${encodeURIComponent(targetId)}/private/ai_config?updateMask.fieldPaths=customGeminiKey&updateMask.fieldPaths=hasCustomKey&updateMask.fieldPaths=updatedAt`;
  const scrubQuotaUrl = `${FIRESTORE_BASE}/shops/${encodeURIComponent(targetId)}/quota/menu_scans?updateMask.fieldPaths=hasCustomKey&updateMask.fieldPaths=keyMasked&updateMask.fieldPaths=customGeminiKey&updateMask.fieldPaths=updatedAt`;

  await Promise.allSettled([
    fetch(privateAiUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuthHeaders },
      body: JSON.stringify({
        fields: {
          customGeminiKey: { stringValue: cleanKey },
          hasCustomKey: { booleanValue: hasCustomKey },
          updatedAt: { stringValue: timestamp }
        }
      }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined
    }).catch(() => null),
    fetch(scrubQuotaUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...fsAuthHeaders },
      body: JSON.stringify({
        fields: {
          hasCustomKey: { booleanValue: hasCustomKey },
          keyMasked: { stringValue: keyMasked },
          customGeminiKey: { nullValue: null },
          updatedAt: { stringValue: timestamp }
        }
      }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined
    }).catch(() => null)
  ]);
}

/**
 * Fetch client/shop quota document directly from Firestore REST API or memory store.
 * Checks /shops/{shopId}/quota/menu_scans, falling back to /clients/{clientId}.
 * Reads BYOK customGeminiKey from backend-private /shops/{shopId}/private/ai_config (with one-time legacy migration).
 * Caches positive hits & confirmed dual-404 misses in bounded memory with TTL to eliminate repeat reads.
 */
export async function getClientProfileData(clientId, { forceRefresh = false } = {}) {
  const targetId = normalizeShopId(clientId);
  if (!targetId || targetId === '__proto__' || targetId === 'constructor' || targetId === 'prototype') {
    return null;
  }
  const memoryCached = localClientMemoryStore.get(targetId) || {};
  const cacheMeta = quotaReadCacheMeta.get(targetId);

  if (!forceRefresh && cacheMeta && (Date.now() - cacheMeta.fetchedAt) < QUOTA_READ_CACHE_TTL_MS) {
    return Object.keys(memoryCached).length > 0 ? { ...memoryCached } : null;
  }

  // Try subcollection /shops/{shopId}/quota/menu_scans first
  const shopQuotaUrl = `${FIRESTORE_BASE}/shops/${encodeURIComponent(targetId)}/quota/menu_scans`;
  const legacyClientUrl = `${FIRESTORE_BASE}/clients/${encodeURIComponent(targetId)}`;
  const privateAiConfigUrl = `${FIRESTORE_BASE}/shops/${encodeURIComponent(targetId)}/private/ai_config`;

  let confirmedNotFoundCount = 0;
  const fsAuthHeaders = await getFirestoreAuthHeaders();
  for (const url of [shopQuotaUrl, legacyClientUrl]) {
    try {
      const res = await fetch(url, {
        headers: { ...fsAuthHeaders },
        signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined
      });
      if (res && res.status === 404) {
        confirmedNotFoundCount++;
      } else if (res && res.ok) {
        const doc = await res.json();
        const data = _parseQuotaFirestoreDoc(doc);
        if (data) {
          const legacyPlainKey = String(data.customGeminiKey || '').trim();
          let privateKey = '';
          if (data.hasCustomKey === true && !legacyPlainKey) {
            try {
              const aiRes = await fetch(privateAiConfigUrl, {
                headers: { ...fsAuthHeaders },
                signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined
              });
              if (aiRes && aiRes.ok) {
                const aiDoc = await aiRes.json();
                const aiData = _parseQuotaFirestoreDoc(aiDoc);
                if (aiData && typeof aiData.customGeminiKey === 'string') {
                  privateKey = aiData.customGeminiKey.trim();
                }
              }
            } catch (_) {}
          } else if (legacyPlainKey && !_isSyntheticQuotaTestId(targetId)) {
            // One-time transparent migration from legacy /quota/menu_scans or /clients/{id} into /private/ai_config
            _writePrivateAiConfigAndScrubQuota(targetId, legacyPlainKey, fsAuthHeaders).catch(() => null);
          }

          const merged = { ...memoryCached, ...data };
          if (privateKey) {
            merged.customGeminiKey = privateKey;
            merged.hasCustomKey = true;
            merged.keyMasked = _maskGeminiKey(privateKey);
          } else if (data.hasCustomKey === false && !legacyPlainKey) {
            merged.customGeminiKey = '';
            merged.hasCustomKey = false;
            merged.keyMasked = 'Global Server Key (Default)';
          } else if (legacyPlainKey) {
            merged.customGeminiKey = legacyPlainKey;
            merged.hasCustomKey = true;
            merged.keyMasked = _maskGeminiKey(legacyPlainKey);
          }
          setBoundedMapEntry(localClientMemoryStore, targetId, merged);
          setBoundedMapEntry(quotaReadCacheMeta, targetId, { fetchedAt: Date.now(), found: true });
          return merged;
        }
      }
    } catch (err) {
      // Offline / transient network error — do NOT negative-cache
    }
  }

  // Only cache a negative miss when BOTH fallback URLs definitively returned 404 (no network/5xx failure)
  if (confirmedNotFoundCount === 2) {
    setBoundedMapEntry(quotaReadCacheMeta, targetId, { fetchedAt: Date.now(), found: Object.keys(memoryCached).length > 0 });
  }
  return Object.keys(memoryCached).length > 0 ? memoryCached : null;
}

export const getShopQuotaData = getClientProfileData;

/**
 * Update shop/client quota data in memory and Firestore REST API.
 * Isolates customGeminiKey into backend-private /shops/{shopId}/private/ai_config and
 * NEVER writes plaintext customGeminiKey onto /shops/{shopId}/quota/menu_scans.
 */
export async function updateClientProfileData(clientId, fieldsToUpdate) {
  const targetId = normalizeShopId(clientId);
  if (!targetId || targetId === '__proto__' || targetId === 'constructor' || targetId === 'prototype') {
    return false;
  }
  const safeInput = (fieldsToUpdate && typeof fieldsToUpdate === 'object') ? fieldsToUpdate : {};
  const hasKeyUpdate = Object.prototype.hasOwnProperty.call(safeInput, 'customGeminiKey') ||
    Object.prototype.hasOwnProperty.call(safeInput, 'geminiApiKey');
  const rawKey = Object.prototype.hasOwnProperty.call(safeInput, 'customGeminiKey')
    ? safeInput.customGeminiKey
    : safeInput.geminiApiKey;
  const cleanKey = hasKeyUpdate ? String(rawKey || '').trim() : undefined;
  const hasCustomKey = hasKeyUpdate ? Boolean(cleanKey && cleanKey.length > 0) : undefined;
  const keyMasked = hasKeyUpdate ? _maskGeminiKey(cleanKey) : undefined;

  const memoryUpdate = { ...safeInput };
  delete memoryUpdate.geminiApiKey;
  if (hasKeyUpdate) {
    memoryUpdate.customGeminiKey = cleanKey;
    memoryUpdate.hasCustomKey = hasCustomKey;
    memoryUpdate.keyMasked = keyMasked;
  }

  const existingMemory = localClientMemoryStore.get(targetId) || {};
  setBoundedMapEntry(localClientMemoryStore, targetId, { ...existingMemory, ...memoryUpdate });
  setBoundedMapEntry(quotaReadCacheMeta, targetId, { fetchedAt: Date.now(), found: true });
  saveQuotaStoreToDisk();

  const quotaFieldsToPatch = {};
  for (const [k, v] of Object.entries(safeInput)) {
    if (k === 'customGeminiKey' || k === 'geminiApiKey' || k === '__proto__' || k === 'constructor' || k === 'prototype') {
      continue;
    }
    quotaFieldsToPatch[k] = v;
  }
  if (hasKeyUpdate) {
    quotaFieldsToPatch.hasCustomKey = hasCustomKey;
    quotaFieldsToPatch.keyMasked = keyMasked;
    if (!quotaFieldsToPatch.updatedAt) {
      quotaFieldsToPatch.updatedAt = new Date().toISOString();
    }
  }

  const fieldPaths = Object.keys(quotaFieldsToPatch);
  if (fieldPaths.length === 0 && !hasKeyUpdate) return true;

  const firestoreFields = {};
  for (const [k, v] of Object.entries(quotaFieldsToPatch)) {
    if (typeof v === 'string') firestoreFields[k] = { stringValue: v };
    else if (typeof v === 'number') firestoreFields[k] = Number.isInteger(v) ? { integerValue: v.toString() } : { doubleValue: v };
    else if (typeof v === 'boolean') firestoreFields[k] = { booleanValue: v };
    else if (v === null) firestoreFields[k] = { nullValue: null };
  }
  if (hasKeyUpdate) {
    // Scrub any legacy plaintext customGeminiKey field from /quota/menu_scans without writing the secret
    fieldPaths.push('customGeminiKey');
    firestoreFields.customGeminiKey = { nullValue: null };
  }

  // Skip synthetic test IDs from polluting live Cloud Firestore (disabled in production runtime)
  if (_isSyntheticQuotaTestId(targetId)) {
    return true;
  }

  const fsAuthHeaders = await getFirestoreAuthHeaders();
  const writeTasks = [];

  if (fieldPaths.length > 0) {
    const updateMask = fieldPaths.map(p => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join('&');
    const quotaUrl = `${FIRESTORE_BASE}/shops/${encodeURIComponent(targetId)}/quota/menu_scans?${updateMask}`;
    writeTasks.push(
      fetch(quotaUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...fsAuthHeaders },
        body: JSON.stringify({ fields: firestoreFields }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined
      }).catch(() => null)
    );
  }

  if (hasKeyUpdate) {
    const privateAiUrl = `${FIRESTORE_BASE}/shops/${encodeURIComponent(targetId)}/private/ai_config?updateMask.fieldPaths=customGeminiKey&updateMask.fieldPaths=hasCustomKey&updateMask.fieldPaths=updatedAt`;
    const ts = quotaFieldsToPatch.updatedAt || new Date().toISOString();
    writeTasks.push(
      fetch(privateAiUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...fsAuthHeaders },
        body: JSON.stringify({
          fields: {
            customGeminiKey: { stringValue: cleanKey },
            hasCustomKey: { booleanValue: hasCustomKey },
            updatedAt: { stringValue: ts }
          }
        }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined
      }).catch(() => null)
    );
  }

  try {
    await Promise.all(writeTasks);
  } catch (err) {
    // Memory store is already updated
  }

  return true;
}

export const updateShopQuotaData = updateClientProfileData;
export const saveClientQuotaData = updateClientProfileData;

export async function setCustomGeminiKey(shopId, apiKey = '') {
  const cleanKey = String(apiKey || '').trim();
  return await updateClientProfileData(shopId, {
    customGeminiKey: cleanKey,
    updatedAt: new Date().toISOString()
  });
}

/**
 * Check and resolve client/shop AI key, enforcing the 15 scans/month quota.
 * Tracks in-flight reservations to prevent concurrent double-spending.
 * Supports both checkAiQuotaAndKey(clientId) and checkAiQuotaAndKey({ shopId, customApiKey, reserveSlot })
 */
export async function checkAiQuotaAndKey(targetOrOptions) {
  const shopId = normalizeShopId(targetOrOptions);

  const passedCustomKey = (typeof targetOrOptions === 'object' && targetOrOptions !== null)
    ? (targetOrOptions.customApiKey || targetOrOptions.apiKey || '')
    : '';

  const reserveSlot = (typeof targetOrOptions === 'object' && targetOrOptions !== null)
    ? (targetOrOptions.reserveSlot !== false && targetOrOptions.dryRun !== true)
    : true;

  return await withShopLock(shopId, async () => {
    const currentMonth = getCurrentYearMonth();
    const profile = await getClientProfileData(shopId, { forceRefresh: true });

    // 1. Resolve Monthly Limit (default 15 or custom specified for this shop)
    let monthlyLimit = DEFAULT_MONTHLY_LIMIT;
    if (profile) {
      if (typeof profile.aiMonthlyLimit === 'number' && profile.aiMonthlyLimit >= 0) {
        monthlyLimit = profile.aiMonthlyLimit;
      } else if (typeof profile.monthlyLimit === 'number' && profile.monthlyLimit >= 0) {
        monthlyLimit = profile.monthlyLimit;
      } else if (typeof profile.limit === 'number' && profile.limit >= 0) {
        monthlyLimit = profile.limit;
      }
    }

    // 2. Resolve Current Usage with Calendar Month Auto-Reset (YYYY-MM)
    const storedMonth = profile?.lastResetMonth || profile?.resetMonth || profile?.aiUsageMonth || currentMonth;
    let currentUsage = 0;
    if (profile && storedMonth === currentMonth) {
      if (typeof profile.currentUsage === 'number') currentUsage = profile.currentUsage;
      else if (typeof profile.used === 'number') currentUsage = profile.used;
      else if (typeof profile.aiUsageCount === 'number') currentUsage = profile.aiUsageCount;
    }

    // 3. Resolve In-Flight Reservation Load
    const inFlight = shopInFlightMap.get(shopId) || 0;

    // 4. Resolve API Key Precedence: passed custom key > profile key > server fallback
    const clientCustomKey = (passedCustomKey || profile?.customGeminiKey || '').trim();
    const effectiveApiKey = resolveGeminiApiKey(clientCustomKey);
    const isCustomKey = Boolean(clientCustomKey && clientCustomKey.length > 15);

    // 5. Verify Quota Limit against committed usage + active in-flight reservations
    // Custom BYOK keys use the client's own Gemini key and bypass the server's free 15-scan limit
    if (!isCustomKey && (currentUsage + inFlight) >= monthlyLimit) {
      const err = new Error(`Monthly AI scan quota of ${monthlyLimit} scans reached for this shop. Monthly AI menu upload limit (${monthlyLimit} scans/month) reached for client '${shopId}'. Usage resets next month.`);
      err.status = 429;
      err.quota = {
        shopId,
        limit: monthlyLimit,
        used: currentUsage,
        remaining: Math.max(0, monthlyLimit - (currentUsage + inFlight)),
        month: currentMonth,
        resetMonth: currentMonth,
        quotaExceeded: true,
        inFlight,
        isCustomLimit: Boolean(profile?.aiMonthlyLimit !== undefined || profile?.monthlyLimit !== undefined)
      };
      throw err;
    }

    // 6. Reserve in-flight slot if reserveSlot is enabled
    if (reserveSlot) {
      shopInFlightMap.set(shopId, inFlight + 1);
    }

    return {
      apiKey: effectiveApiKey,
      isCustomKey: Boolean(clientCustomKey),
      currentUsage,
      monthlyLimit,
      currentMonth,
      shopId,
      clientId: shopId,
      inFlight: reserveSlot ? (inFlight + 1) : inFlight,
      slotReserved: reserveSlot
    };
  });
}

/**
 * Record a successful AI extraction in Firestore and update quota telemetry.
 * Reads latest stored profile count inside mutex to prevent lost updates in concurrent bursts.
 * Automatically releases the active in-flight slot reservation.
 */
export async function recordSuccessfulAiUsage(targetOrOptions, checkResult) {
  const shopId = normalizeShopId(targetOrOptions || checkResult?.shopId);

  return await withShopLock(shopId, async () => {
    // 1. Release in-flight slot reservation
    releaseAiQuotaSlot(shopId);

    const currentMonth = checkResult?.currentMonth || getCurrentYearMonth();
    const profile = await getClientProfileData(shopId, { forceRefresh: true });

    // 2. Resolve Monthly Limit
    let limit = DEFAULT_MONTHLY_LIMIT;
    if (checkResult && typeof checkResult.monthlyLimit === 'number' && checkResult.monthlyLimit >= 0) {
      limit = checkResult.monthlyLimit;
    } else if (profile) {
      if (typeof profile.aiMonthlyLimit === 'number' && profile.aiMonthlyLimit >= 0) {
        limit = profile.aiMonthlyLimit;
      } else if (typeof profile.monthlyLimit === 'number' && profile.monthlyLimit >= 0) {
        limit = profile.monthlyLimit;
      } else if (typeof profile.limit === 'number' && profile.limit >= 0) {
        limit = profile.limit;
      }
    }

    // 3. Resolve Latest Stored Usage inside lock (monotonic increment)
    const storedMonth = profile?.lastResetMonth || profile?.resetMonth || profile?.aiUsageMonth || currentMonth;
    let latestCount = 0;
    if (profile && storedMonth === currentMonth) {
      if (typeof profile.currentUsage === 'number') latestCount = profile.currentUsage;
      else if (typeof profile.used === 'number') latestCount = profile.used;
      else if (typeof profile.aiUsageCount === 'number') latestCount = profile.aiUsageCount;
    }

    const newUsage = latestCount + 1;
    const timestamp = new Date().toISOString();

    await updateClientProfileData(shopId, {
      currentUsage: newUsage,
      used: newUsage,
      monthlyLimit: limit,
      limit: limit,
      lastResetMonth: currentMonth,
      resetMonth: currentMonth,
      aiUsageCount: newUsage,
      aiUsageMonth: currentMonth,
      lastScanTimestamp: timestamp,
      updatedAt: timestamp
    });

    return {
      shopId,
      clientId: shopId,
      limit,
      used: newUsage,
      remaining: Math.max(0, limit - newUsage),
      month: currentMonth,
      resetMonth: currentMonth,
      isCustomLimit: Boolean(profile?.aiMonthlyLimit !== undefined || profile?.monthlyLimit !== undefined || checkResult?.isCustomLimit)
    };
  });
}

/**
 * Read-only quota check for client dashboard/settings
 */
export async function getClientQuotaInfo(clientId) {
  const targetId = normalizeShopId(clientId);
  const currentMonth = getCurrentYearMonth();
  const profile = await getClientProfileData(targetId);

  let monthlyLimit = DEFAULT_MONTHLY_LIMIT;
  if (profile) {
    if (typeof profile.aiMonthlyLimit === 'number' && profile.aiMonthlyLimit >= 0) {
      monthlyLimit = profile.aiMonthlyLimit;
    } else if (typeof profile.monthlyLimit === 'number' && profile.monthlyLimit >= 0) {
      monthlyLimit = profile.monthlyLimit;
    } else if (typeof profile.limit === 'number' && profile.limit >= 0) {
      monthlyLimit = profile.limit;
    }
  }

  const storedMonth = profile?.lastResetMonth || profile?.resetMonth || profile?.aiUsageMonth || currentMonth;
  let currentUsage = 0;
  if (profile && storedMonth === currentMonth) {
    if (typeof profile.currentUsage === 'number') currentUsage = profile.currentUsage;
    else if (typeof profile.used === 'number') currentUsage = profile.used;
    else if (typeof profile.aiUsageCount === 'number') currentUsage = profile.aiUsageCount;
  }

  const customKey = (profile?.customGeminiKey || '').trim();
  const hasCustomKey = Boolean(customKey && customKey.length > 0);

  return {
    shopId: targetId,
    clientId: targetId,
    month: currentMonth,
    resetMonth: currentMonth,
    limit: monthlyLimit,
    used: currentUsage,
    remaining: Math.max(0, monthlyLimit - currentUsage),
    hasCustomKey,
    keyMasked: hasCustomKey ? `${customKey.substring(0, 7)}...${customKey.slice(-4)}` : 'Global Server Key (Default)',
    isCustomLimit: Boolean(profile?.aiMonthlyLimit !== undefined || profile?.monthlyLimit !== undefined)
  };
}

export const getShopQuotaInfo = getClientQuotaInfo;
