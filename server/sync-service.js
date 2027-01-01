// server/sync-service.js - Backend Shop Mapping, Cloud Sync, Backup, and Diagnostics
// Manages shop data integrity, verification, cloud configuration, and state mapping.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { CONFIG } from './config.js';

const isNetlifyEnv = Boolean(process.env.NETLIFY);
const isCloudRunEnv = Boolean(process.env.K_SERVICE || process.env.K_REVISION);
const isServerlessEnv = Boolean(isNetlifyEnv || isCloudRunEnv || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT);
const STORE_CACHE_FILE = path.join(process.env.DATA_DIR || (isServerlessEnv ? '/tmp' : path.resolve(process.cwd(), 'data')), 'stores_state_cache.json');
const serverStoreMemoryCache = new Map();
const MAX_SERVER_STORE_CACHE_ENTRIES = 100;
const _storeCacheWriteLocks = new Map();
const _storeReadInFlight = new Map();
export const MAX_ROOT_HISTORY_COUNT = 50;
export const MAX_ROOT_CUSTOMERS_COUNT = 250;
export const MAX_ROOT_CUSTOMER_HISTORY = 10;
export const MAX_ROOT_EXPENSES_COUNT = 100;
export const MAX_ROOT_KHATA_COUNT = 200;
export const STORE_CACHE_TTL_MS = 60000; // 60s warm read TTL (freshness guaranteed by exact _liveMetaVersion & write-through cache)
const FIRESTORE_REST_TIMEOUT_MS = 8000;

const FORBIDDEN_INVOICE_IDS = new Set(['.', '..', '__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
export function sanitizeSafeInvoiceId(rawId) {
  const raw = String(rawId ?? '').trim();
  if (!raw || raw === '.' || raw.includes('..') || raw.includes('\\') || raw.includes('%')) return '';
  const cleaned = raw.replace(/[\/\s#?]/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned || cleaned.length > 80) return '';
  if (FORBIDDEN_INVOICE_IDS.has(cleaned) || /^__.*__$/.test(cleaned)) return '';
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(cleaned)) return '';
  return cleaned;
}

const ALLOWED_LIVE_META_KEYS = new Set([
  'profileVersion',
  'subVersion',
  'customersVersion',
  'khataVersion',
  'expensesVersion',
  'voidVersion'
]);

function _setBoundedStoreMemoryCache(key, val) {
  if (serverStoreMemoryCache.has(key)) serverStoreMemoryCache.delete(key);
  serverStoreMemoryCache.set(key, val);
  if (serverStoreMemoryCache.size > MAX_SERVER_STORE_CACHE_ENTRIES) {
    const oldestKey = serverStoreMemoryCache.keys().next().value;
    if (oldestKey !== undefined && oldestKey !== key) {
      serverStoreMemoryCache.delete(oldestKey);
    }
  }
}

let _cachedSaAccessToken = null;
let _cachedSaExpiresAt = 0;
let _inFlightSaTokenPromise = null;

function _loadFirebaseServiceAccount() {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed && parsed.client_email && parsed.private_key) {
        return {
          client_email: String(parsed.client_email).trim(),
          private_key: String(parsed.private_key).replace(/\\n/g, '\n')
        };
      }
    }
  } catch (_) {}
  const clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = String(process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (clientEmail && privateKey) {
    return { client_email: clientEmail, private_key: privateKey };
  }
  return null;
}

function _isFirestoreApiUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.protocol === 'https:' && parsed.hostname === 'firestore.googleapis.com';
  } catch (_) {
    return false;
  }
}

const VALID_UPI_VPA_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z0-9.-]{2,64}$/;
function _normalizeQrModeOrNull(val) {
  if (val === undefined || val === null || val === '') return null;
  const clean = String(val).trim().toLowerCase();
  if (clean === 'normal') return 'normal';
  if (clean === 'dynamic') return 'dynamic';
  return null;
}
function _sanitizeServerNoteText(val, maxLen = 200) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLen);
}
function _sanitizeUpiVpa(val, fallback = '') {
  const clean = String(val || '').replace(/[\x00-\x1F\x7F]+/g, '').trim();
  if (!clean) return '';
  return VALID_UPI_VPA_RE.test(clean) ? clean : fallback;
}

/**
 * Returns { Authorization: 'Bearer <google-oauth2-token>' } for Firestore REST calls
 * when Firebase Service Account credentials are configured, or {} otherwise.
 */
export async function getFirestoreAuthHeaders() {
  const sa = _loadFirebaseServiceAccount();
  if (!sa) return {};
  const now = Date.now();
  if (_cachedSaAccessToken && _cachedSaExpiresAt > now + 60000) {
    return { Authorization: `Bearer ${_cachedSaAccessToken}` };
  }
  if (_inFlightSaTokenPromise) {
    return _inFlightSaTokenPromise;
  }
  _inFlightSaTokenPromise = (async () => {
    try {
      const iat = Math.floor(now / 1000);
      const exp = iat + 3600;
      const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const claimB64 = Buffer.from(JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        iat,
        exp
      })).toString('base64url');
      const unsigned = `${headerB64}.${claimB64}`;
      const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
      const assertion = `${unsigned}.${signature}`;

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, 5000) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      try {
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`,
          ...(controller ? { signal: controller.signal } : {})
        });
        if (tokenRes && tokenRes.ok) {
          const data = await tokenRes.json();
          if (data && data.access_token) {
            _cachedSaAccessToken = data.access_token;
            _cachedSaExpiresAt = now + Math.max(300, Number(data.expires_in || 3600) - 300) * 1000;
            return { Authorization: `Bearer ${_cachedSaAccessToken}` };
          }
        } else if (tokenRes) {
          console.warn(`[FIRESTORE AUTH] Service account token exchange returned HTTP ${tokenRes.status}`);
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err) {
      console.warn('[FIRESTORE AUTH] Service account token exchange failed:', err?.message || err);
    } finally {
      _inFlightSaTokenPromise = null;
    }
    return {};
  })();
  return _inFlightSaTokenPromise;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FIRESTORE_REST_TIMEOUT_MS) {
  let mergedOptions = options || {};
  if (_isFirestoreApiUrl(url)) {
    const authHeaders = await getFirestoreAuthHeaders();
    if (authHeaders && authHeaders.Authorization) {
      mergedOptions = {
        ...mergedOptions,
        headers: { ...authHeaders, ...(mergedOptions.headers || {}) }
      };
    }
  }
  if (mergedOptions && mergedOptions.signal) {
    return fetch(url, mergedOptions);
  }
  if (typeof AbortController === 'undefined') {
    return fetch(url, mergedOptions);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch (_) {}
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return fetch(url, { ...mergedOptions, signal: controller.signal }).finally(() => clearTimeout(timer));
}

let _customStoreCacheAdapter = null;
export function setStoreCacheAdapter(adapter) {
  _customStoreCacheAdapter = (adapter && typeof adapter.get === 'function' && typeof adapter.set === 'function') ? adapter : null;
}

export const BAPI_QUARANTINE_STAFF_IDS = Object.freeze([
  '1793965135000',
  '1793965355981',
  '1794229462515',
  '1794307359978',
  '1794308489640',
  '1794308708078',
  '1794308990021',
  '1794309081290',
  '1794310972228'
]);
const BAPI_QUARANTINE_STAFF_SET = new Set(BAPI_QUARANTINE_STAFF_IDS);

export function isAbhijitTenant(storeCode, ownerEmail, profile) {
  const code = String(storeCode || '').trim();
  const email = String(ownerEmail || profile?.ownerEmail || profile?.email || '').toLowerCase().trim();
  return code === 'SHOP_ABHIJITMODAK' || email.includes('abhijitmodak');
}

export function sanitizeStaffForTenant(storeCode, data) {
  if (!data || typeof data !== 'object') return data;
  if (!isAbhijitTenant(storeCode, data.ownerEmail, data.profile)) return data;

  const cleanStaff = Array.isArray(data.staff)
    ? data.staff.filter(s => {
        const sid = String(s?.id || s?.staffId || '').trim();
        return sid && !BAPI_QUARANTINE_STAFF_SET.has(sid);
      })
    : data.staff;

  const existingDeleted = Array.isArray(data.deletedStaffIds) ? data.deletedStaffIds.map(String) : [];
  const mergedDeleted = new Set([...existingDeleted, ...BAPI_QUARANTINE_STAFF_IDS]);

  return {
    ...data,
    staff: cleanStaff,
    deletedStaffIds: Array.from(mergedDeleted)
  };
}

async function getNetlifyBlobStore() {
  if (!process.env.NETLIFY) return null;
  try {
    const blobs = await import('@netlify/blobs');
    if (blobs && typeof blobs.getStore === 'function') {
      return blobs.getStore({ name: 'billnaw-pos-stores', consistency: 'strong' });
    }
  } catch (e) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[NetlifyBlobs] Store initialization warning:', e.message);
    }
  }
  return null;
}

/**
 * Pluggable Store Cache Adapter (Memory + Disk + Netlify Blobs today; 1-file swap to Cloudflare KV later).
 */
export function getStoreCacheAdapter() {
  if (_customStoreCacheAdapter) return _customStoreCacheAdapter;
  const netlifyActive = Boolean(process.env.NETLIFY);
  const cloudRunActive = Boolean(process.env.K_SERVICE || process.env.K_REVISION);
  return {
    name: netlifyActive ? 'netlify-blobs-strong' : (cloudRunActive ? 'cloudrun-memory-tmp' : 'local-memory-disk'),
    async get(code) {
      if (!process.env.NETLIFY) return null;
      const blobStore = await getNetlifyBlobStore();
      if (!blobStore) return null;
      return await blobStore.get(code, { type: 'json' });
    },
    async set(code, state) {
      if (!process.env.NETLIFY) return false;
      const blobStore = await getNetlifyBlobStore();
      if (!blobStore) return false;
      await blobStore.setJSON(code, state);
      return true;
    }
  };
}

export async function getStoreStateFromPersistentCache(code) {
  if (!code || typeof code !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(code.trim())) {
    return null;
  }
  const cleanCode = code.trim();
  let cached = serverStoreMemoryCache.get(cleanCode);
  if (cached !== undefined) {
    // True LRU promotion on read hit
    serverStoreMemoryCache.delete(cleanCode);
    serverStoreMemoryCache.set(cleanCode, cached);
  }
  try {
    const adapter = getStoreCacheAdapter();
    if (adapter && typeof adapter.get === 'function') {
      const extData = await adapter.get(cleanCode);
      if (extData && typeof extData === 'object') {
        const bTime = Date.parse(extData.updatedAt || 0) || 0;
        const mTime = Date.parse(cached?.updatedAt || 0) || 0;
        if (!cached || bTime > mTime) {
          cached = extData;
          _setBoundedStoreMemoryCache(cleanCode, extData);
        }
      }
    }
  } catch (e) {
    console.warn('[SYNC CACHE] External cache read error:', e.message);
  }
  return sanitizeStaffForTenant(cleanCode, cached);
}

export async function saveStoreStateToPersistentCache(code, state) {
  if (!code || typeof code !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(code.trim())) {
    return;
  }
  const cleanCode = code.trim();
  // Serialize read-modify-write per storeCode so concurrent intra-container requests
  // (e.g. checkout clear + { kots } sync) cannot race across await adapter.get/set!
  const prevLock = _storeCacheWriteLocks.get(cleanCode) || Promise.resolve();
  let releaseLock;
  const nextLock = new Promise(r => { releaseLock = r; });
  const chained = prevLock.then(() => nextLock);
  _storeCacheWriteLocks.set(cleanCode, chained);
  await prevLock;
  try {
    let existing = serverStoreMemoryCache.get(cleanCode) || {};
    const adapter = getStoreCacheAdapter();
    // Multi-container race guard: read latest external cache (Netlify Blobs) before writing
    // so a concurrent non-table write (e.g. { kots }) on Container B NEVER clobbers Container A's checkout/KOT!
    try {
      if (adapter && typeof adapter.get === 'function') {
        const extExisting = await adapter.get(cleanCode);
        if (extExisting && typeof extExisting === 'object') {
          const extTime = Date.parse(extExisting.updatedAt || 0) || 0;
          const memTime = Date.parse(existing.updatedAt || 0) || 0;
          if (!existing.updatedAt || extTime >= memTime) {
            const combined = { ...existing, ...extExisting };
            if (existing.tables && typeof existing.tables === 'object' && extExisting.tables && typeof extExisting.tables === 'object') {
              const mergedBaseTables = {};
              for (const [tId, memTbl] of Object.entries(existing.tables)) {
                if (isSafeTableId(tId) && memTbl !== undefined && memTbl !== null) mergedBaseTables[tId] = memTbl;
              }
              for (const [tId, extTbl] of Object.entries(extExisting.tables)) {
                if (isSafeTableId(tId) && extTbl !== undefined && extTbl !== null) {
                  mergedBaseTables[tId] = mergeTableEntry(mergedBaseTables[tId], extTbl, { tableId: tId });
                }
              }
              combined.tables = mergedBaseTables;
            }
            existing = combined;
          } else if (extExisting.tables && typeof extExisting.tables === 'object') {
            const mergedBaseTables = {};
            if (existing.tables && typeof existing.tables === 'object') {
              for (const [tId, memTbl] of Object.entries(existing.tables)) {
                if (isSafeTableId(tId) && memTbl !== undefined && memTbl !== null) mergedBaseTables[tId] = memTbl;
              }
            }
            for (const [tId, extTbl] of Object.entries(extExisting.tables)) {
              if (isSafeTableId(tId) && extTbl !== undefined && extTbl !== null) {
                mergedBaseTables[tId] = mergeTableEntry(mergedBaseTables[tId], extTbl, { tableId: tId });
              }
            }
            existing = { ...existing, tables: mergedBaseTables };
          }
        }
      }
    } catch (e) {
      console.warn('[SYNC CACHE] External pre-write read warning:', e.message);
    }

    // Preserve existing fields (especially staff, profile, logo, upiId, menu, tables) when partial data is written
    const mergedState = { ...existing };
    const isReplaceTables = Boolean(state && state._replaceTables === true);
    if (state && typeof state === 'object') {
      for (const [k, v] of Object.entries(state)) {
        if (k === '_replaceTables' || !isSafeObjectKey(k)) continue;
        if (v !== undefined) {
          if (k === 'profile' && v && typeof v === 'object' && existing.profile && typeof existing.profile === 'object') {
            const resolvedLogo = v.clearLogo === true ? '' : (v.logo || existing.profile.logo);
            const resolvedUpi = v.clearUpiId === true ? '' : (v.upiId ? _sanitizeUpiVpa(v.upiId, existing.profile.upiId || '') : existing.profile.upiId);
            const resolvedQrMode = _normalizeQrModeOrNull(v.qrMode) ?? _normalizeQrModeOrNull(existing.profile.qrMode);
            mergedState.profile = {
              ...existing.profile,
              ...v,
              logo: resolvedLogo,
              upiId: resolvedUpi,
              clearLogo: v.clearLogo === true ? true : (v.logo ? false : existing.profile.clearLogo),
              clearUpiId: v.clearUpiId === true ? true : (v.upiId ? false : existing.profile.clearUpiId),
              showQr: v.showQr !== undefined ? v.showQr : existing.profile.showQr,
              ...(resolvedQrMode ? { qrMode: resolvedQrMode } : {}),
              name: v.name || existing.profile.name
            };
          } else if (k === 'tables' && v && typeof v === 'object' && !Array.isArray(v)) {
            if (isReplaceTables) {
              const safeReplaced = {};
              for (const [tId, tVal] of Object.entries(v)) {
                if (isSafeTableId(tId) && tVal !== undefined && tVal !== null) safeReplaced[tId] = tVal;
              }
              mergedState.tables = safeReplaced;
            } else {
              const baseTables = {};
              if (existing.tables && typeof existing.tables === 'object' && !Array.isArray(existing.tables)) {
                for (const [tId, exVal] of Object.entries(existing.tables)) {
                  if (isSafeTableId(tId) && exVal !== undefined && exVal !== null) baseTables[tId] = exVal;
                }
              }
              for (const [tId, tVal] of Object.entries(v)) {
                if (isSafeTableId(tId) && tVal !== undefined && tVal !== null) {
                  baseTables[tId] = mergeTableEntry(baseTables[tId], tVal, { tableId: tId });
                }
              }
              mergedState.tables = baseTables;
            }
          } else if (k === 'updatedAt') {
            const prevTs = Date.parse(existing.updatedAt || 0) || 0;
            const nextTs = Date.parse(v || 0) || 0;
            mergedState.updatedAt = (prevTs > nextTs) ? existing.updatedAt : v;
          } else if (k === '_liveMetaVersion') {
            const prevMv = Number(existing._liveMetaVersion || 0) || 0;
            const nextMv = Number(v || 0) || 0;
            mergedState._liveMetaVersion = Math.max(prevMv, nextMv);
          } else if (k === '_liveMetaVersions' && v && typeof v === 'object' && !Array.isArray(v)) {
            const mergedVersions = { ...(existing._liveMetaVersions && typeof existing._liveMetaVersions === 'object' ? existing._liveMetaVersions : {}) };
            for (const [mvKey, mvVal] of Object.entries(v)) {
              if (!ALLOWED_LIVE_META_KEYS.has(mvKey)) continue;
              const numVal = Number(mvVal || 0) || 0;
              if (numVal > Number(mergedVersions[mvKey] || 0)) {
                mergedVersions[mvKey] = numVal;
              }
            }
            mergedState._liveMetaVersions = mergedVersions;
          } else {
            mergedState[k] = v;
          }
        }
      }
    }
    // Guarantee top-level logo & upiId aliases if present in profile for resilient cross-device reads
    if (mergedState.profile) {
      if (mergedState.profile.clearLogo === true) mergedState.logo = '';
      else if (mergedState.profile.logo) mergedState.logo = mergedState.profile.logo;
      if (mergedState.profile.clearUpiId === true) mergedState.upiId = '';
      else if (mergedState.profile.upiId) mergedState.upiId = mergedState.profile.upiId;
      if (mergedState.profile.showQr !== undefined) mergedState.showQr = mergedState.profile.showQr;
      if (mergedState.profile.qrMode !== undefined) mergedState.qrMode = mergedState.profile.qrMode;
    }
    if (state && state.staff === undefined && existing.staff !== undefined) {
      mergedState.staff = existing.staff;
    }
    if (existing._authSecrets || state?._authSecrets) {
      const exSec = (existing._authSecrets && typeof existing._authSecrets === 'object') ? existing._authSecrets : {};
      const stSec = (state?._authSecrets && typeof state._authSecrets === 'object') ? state._authSecrets : {};
      const isAuthoritativeSecrets = Boolean(state && state._authSecretsAuthoritative === true);
      const mergedStaffSec = isAuthoritativeSecrets
        ? { ...(stSec.staff || {}) }
        : { ...(exSec.staff || {}), ...(stSec.staff || {}) };
      const delIds = Array.isArray(mergedState.deletedStaffIds) ? mergedState.deletedStaffIds : [];
      for (const did of delIds) {
        const cleanDid = String(did || '').trim();
        if (cleanDid) delete mergedStaffSec[cleanDid];
      }
      mergedState._authSecrets = {
        profile: { ...(exSec.profile || {}), ...(stSec.profile || {}) },
        staff: mergedStaffSec
      };
      delete mergedState._authSecretsAuthoritative;
    }
    const cleanState = sanitizeStaffForTenant(cleanCode, {
      ...mergedState,
      _hasFullSnapshot: Boolean(mergedState._hasFullSnapshot || existing._hasFullSnapshot),
      _cachedAt: Date.now()
    });
    _setBoundedStoreMemoryCache(cleanCode, cleanState);
    // FinOps Phase 3B: On ephemeral Cloud Run, skip synchronous /tmp writeFileSync on normal writes
    // (RAM is already warm, and /tmp dies with the container anyway); preserve disk writes during
    // active _quotaFallbackActive or the single recovery transition clearing hadQuotaFallback.
    const runningOnCloudRun = Boolean(process.env.K_SERVICE || process.env.K_REVISION);
    const hadQuotaFallback = Boolean(existing?._quotaFallbackActive);
    const shouldWriteDisk = !runningOnCloudRun || Boolean(cleanState._quotaFallbackActive) || hadQuotaFallback;
    // Never skip persistence during active Firestore 429 quota fallback (durability critical!)
    if (isSyntheticTestStoreCode(cleanCode) && !cleanState._quotaFallbackActive) {
      return { ok: true, diskSaved: shouldWriteDisk, externalSaved: false };
    }
    const diskSaved = shouldWriteDisk ? saveServerStoreCacheToDisk() : false;
    let externalSaved = false;
    try {
      if (adapter && typeof adapter.set === 'function') {
        const setRes = await adapter.set(cleanCode, cleanState);
        externalSaved = Boolean(setRes);
      }
    } catch (e) {
      externalSaved = false;
      console.warn('[SYNC CACHE] External cache write error:', e.message);
    }
    return { ok: Boolean(diskSaved || externalSaved || !shouldWriteDisk), diskSaved, externalSaved };
  } finally {
    releaseLock();
    if (_storeCacheWriteLocks.get(cleanCode) === chained) {
      _storeCacheWriteLocks.delete(cleanCode);
    }
  }
}

export const setStoreStateToPersistentCache = saveStoreStateToPersistentCache;

try {
  if (fs.existsSync(STORE_CACHE_FILE)) {
    const raw = JSON.parse(fs.readFileSync(STORE_CACHE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (k && isSafeObjectKey(k) && v && typeof v === 'object') _setBoundedStoreMemoryCache(k, v);
      }
    }
  }
} catch (e) {}

function isSyntheticTestStoreCode(code) {
  return /^(SHOP_TEST_|SHOP_SCALING_|SHOP_STAGE1_|SHOP_RESET_TEST_|SHOP_DIAG_|SHOP_P1_|SHOP_P2_|SHOP_WA_RBAC_|SHOP_AUDIT_|SHOP_MULTIDEVICE_BENCHMARK_|SHOP_LWW_|SHOP_DEBUG_|SHOP_RESTORE_|SHOP_QUOTA_|SHOP_SENIOR_AUDIT_|SHOP_STAFF_DEL$|SHOP_PIN_01$|SHOP_CLEAR_TEST$|TEST_TOMB$)/i.test(String(code || '').trim());
}

let _storeCacheDiskSeq = 0;

function saveServerStoreCacheToDisk() {
  const dir = path.dirname(STORE_CACHE_FILE);
  const tmpPath = `${STORE_CACHE_FILE}.tmp.${process.pid}.${Date.now()}.${++_storeCacheDiskSeq}`;
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const serialized = Object.create(null);
    for (const [k, v] of serverStoreMemoryCache.entries()) {
      if (isSafeObjectKey(k) && (!isSyntheticTestStoreCode(k) || v?._quotaFallbackActive)) {
        serialized[k] = v;
      }
    }
    fs.writeFileSync(tmpPath, JSON.stringify(serialized), 'utf8');
    fs.renameSync(tmpPath, STORE_CACHE_FILE);
    return true;
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    return false;
  }
}

export function getShopStatus() {
  return {
    status: 'online',
    serverTime: new Date().toISOString(),
    geminiConfigured: Boolean(CONFIG.gemini.apiKey),
    sheetsConfigured: Boolean(CONFIG.sheets.defaultWebhookUrl),
    firebase: {
      projectId: CONFIG.firebase.projectId,
      firestoreDatabaseId: CONFIG.firebase.firestoreDatabaseId,
      realtimeSyncSupported: true,
      authDomain: CONFIG.firebase.authDomain,
      storageBucket: CONFIG.firebase.storageBucket
    }
  };
}

export function getPublicClientConfig() {
  // Returns safe public parameters to client without exposing backend secrets or server tokens
  return {
    projectId: CONFIG.firebase.projectId,
    firestoreDatabaseId: CONFIG.firebase.firestoreDatabaseId,
    authDomain: CONFIG.firebase.authDomain,
    storageBucket: CONFIG.firebase.storageBucket,
    messagingSenderId: CONFIG.firebase.messagingSenderId,
    appId: CONFIG.firebase.appId,
    apiKey: CONFIG.firebase.apiKey,
    geminiServerAvailable: Boolean(CONFIG.gemini.apiKey),
    sheetsServerAvailable: Boolean(CONFIG.sheets.defaultWebhookUrl)
  };
}

export function createShopExportBundle({ clientId, profile, staff, menu, customers, history, expenses, tables }) {
  return {
    version: '2.0.0',
    exportedAt: new Date().toISOString(),
    clientId: clientId || 'SHOP-BILLNAW-01',
    profile: profile || {},
    staff: staff || [],
    customers: customers || [],
    menu: menu || [],
    tables: tables || {},
    history: history || [],
    expenses: expenses || []
  };
}

export function validateShopImportBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('Invalid backup file. Payload must be a JSON object.');
  }

  return {
    valid: true,
    shopName: bundle.profile?.name || 'Unnamed Store',
    clientId: bundle.clientId || 'SHOP-BILLNAW-01',
    staffCount: Array.isArray(bundle.staff) ? bundle.staff.length : 0,
    customerCount: Array.isArray(bundle.customers) ? bundle.customers.length : 0,
    menuItemCount: Array.isArray(bundle.menu) ? bundle.menu.length : 0,
    historyCount: Array.isArray(bundle.history) ? bundle.history.length : 0,
    expenseCount: Array.isArray(bundle.expenses) ? bundle.expenses.length : 0
  };
}

export function getStoreCollectionName(code = '') {
  const clean = (typeof code === 'string')
    ? code.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
    : '';
  if (clean.startsWith('shop-') || clean.startsWith('shop_')) return 'shops';
  if (clean.startsWith('cafe-') || clean.startsWith('cafe_')) return 'cafes';
  if (clean.startsWith('client-') || clean.startsWith('client_') || clean === 'bongbhoj-terminal') return 'clients';
  return 'shops';
}

const FORBIDDEN_STOCK_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const VALID_STOCK_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_STOCK_MOD_IDS = 200;
const MAX_STOCK_PATCH_URL_LEN = 12000;

function _parseNonNegativeFiniteQty(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  return (Number.isFinite(num) && num >= 0) ? num : null;
}

function _parsePositiveTs(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  return (Number.isFinite(num) && num > 0) ? num : null;
}

function _resolveItemStockQty(item) {
  if (!item || typeof item !== 'object') return null;
  const primary = _parseNonNegativeFiniteQty(item.stockQty);
  if (primary !== null) return primary;
  return _parseNonNegativeFiniteQty(item.stock);
}

function _normalizeStockModSet(rawIds) {
  if (!Array.isArray(rawIds)) return null;
  const set = new Set();
  for (let i = 0; i < rawIds.length && set.size < MAX_STOCK_MOD_IDS; i++) {
    const raw = rawIds[i];
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const id = String(raw).trim();
    if (!id || FORBIDDEN_STOCK_KEYS.has(id) || !VALID_STOCK_KEY_RE.test(id)) continue;
    set.add(id);
  }
  return set;
}

function _hasOwn(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function _copyStockFieldsFrom(target, source) {
  target.trackStock = source.trackStock;
  const sq = _parseNonNegativeFiniteQty(source.stockQty);
  const st = _parseNonNegativeFiniteQty(source.stock);
  if (sq !== null) target.stockQty = sq;
  else if (st !== null) target.stockQty = st;
  else if (source.stockQty !== undefined) target.stockQty = 0;
  if (st !== null) target.stock = st;
  else if (sq !== null) target.stock = sq;
  else if (source.stock !== undefined) target.stock = 0;
  if (source.wasUnlimitedBeforeOutOfStock !== undefined) target.wasUnlimitedBeforeOutOfStock = source.wasUnlimitedBeforeOutOfStock;
  else delete target.wasUnlimitedBeforeOutOfStock;
  if (source.prevStockQty !== undefined) target.prevStockQty = source.prevStockQty;
  else delete target.prevStockQty;
}

export function mergeMenuItems(existingMenu = [], incomingMenu = [], deletedMenuIds = [], deletedMenuNames = []) {
  const existingArr = Array.isArray(existingMenu) ? existingMenu : [];
  const incomingArr = Array.isArray(incomingMenu) ? incomingMenu : [];
  const delIds = new Set((Array.isArray(deletedMenuIds) ? deletedMenuIds : []).map(id => String(id).trim()).filter(Boolean));
  const delNames = new Set((Array.isArray(deletedMenuNames) ? deletedMenuNames : []).map(n => String(n).trim().toLowerCase()).filter(Boolean));
  const maxAllowedTs = Date.now() + 60000;

  const mergedById = new Map();
  const _keyOf = (m, idx) => {
    if (!m || typeof m !== 'object') return null;
    if (m.id !== undefined && m.id !== null && String(m.id).trim() !== '') return `id:${String(m.id).trim()}`;
    if (m.name && String(m.name).trim() !== '') return `name:${String(m.name).trim().toLowerCase()}`;
    return `idx:${idx}`;
  };

  existingArr.forEach((em, idx) => {
    if (!em || typeof em !== 'object') return;
    const k = _keyOf(em, idx);
    if (!k) return;
    const idStr = em.id !== undefined && em.id !== null ? String(em.id).trim() : '';
    const nameLower = String(em.name || '').trim().toLowerCase();
    if ((idStr && delIds.has(idStr)) || (nameLower && delNames.has(nameLower))) {
      return;
    }
    const copy = { ...em };
    delete copy._stockUnchanged;
    mergedById.set(k, copy);
  });

  incomingArr.forEach((im, idx) => {
    if (!im || typeof im !== 'object') return;
    const k = _keyOf(im, idx);
    if (!k) return;
    const idStr = im.id !== undefined && im.id !== null ? String(im.id).trim() : '';
    const nameLower = String(im.name || '').trim().toLowerCase();
    if ((idStr && delIds.has(idStr)) || (nameLower && delNames.has(nameLower))) {
      return;
    }
    const existing = mergedById.get(k);
    const inRawTs = parseComparableTimestamp(im.updatedAt) || 0;
    const inTs = inRawTs > maxAllowedTs ? maxAllowedTs : inRawTs;
    const imClean = { ...im };
    if (inRawTs > maxAllowedTs) imClean.updatedAt = maxAllowedTs;
    delete imClean._stockUnchanged;

    if (!existing) {
      mergedById.set(k, imClean);
      return;
    }
    const exTs = parseComparableTimestamp(existing.updatedAt) || 0;
    const exStockTs = parseComparableTimestamp(existing.stockUpdatedAt) || 0;
    const inStockRawTs = parseComparableTimestamp(im.stockUpdatedAt) || 0;
    const inStockTs = inStockRawTs > maxAllowedTs ? maxAllowedTs : inStockRawTs;
    if (inStockRawTs > maxAllowedTs) imClean.stockUpdatedAt = maxAllowedTs;
    if (exTs > inTs && exTs > 0 && inTs > 0) {
      if (inStockTs > 0 && inStockTs > exStockTs) {
        const patchedStockItem = { ...existing, stockUpdatedAt: inStockTs };
        _copyStockFieldsFrom(patchedStockItem, imClean);
        mergedById.set(k, patchedStockItem);
      }
      return;
    }
    const nextItem = { ...existing, ...imClean };
    if (exStockTs > 0 && exStockTs > inStockTs) {
      // Strictly newer existing stock state always wins over stale incoming stock (including stale _stockUnchanged modal renames)
      nextItem.stockUpdatedAt = exStockTs;
      _copyStockFieldsFrom(nextItem, existing);
    } else if (im._stockUnchanged === true && im.trackStock === existing.trackStock) {
      if (existing.stockQty !== undefined) nextItem.stockQty = existing.stockQty;
      if (existing.stock !== undefined) nextItem.stock = existing.stock;
      if (existing.stockUpdatedAt !== undefined) nextItem.stockUpdatedAt = existing.stockUpdatedAt;
      nextItem.trackStock = existing.trackStock;
    }
    mergedById.set(k, nextItem);
  });

  return Array.from(mergedById.values());
}

export function firestoreValueToJson(val) {
  if (!val || typeof val !== 'object') return val;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) {
    const num = Number(val.integerValue);
    return Number.isSafeInteger(num) ? num : val.integerValue;
  }
  if ('doubleValue' in val) return val.doubleValue;
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(firestoreValueToJson);
  }
  if ('mapValue' in val) {
    const res = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      if (!isSafeObjectKey(k)) continue;
      res[k] = firestoreValueToJson(v);
    }
    return res;
  }
  return val;
}

export function jsonToFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isNaN(val) || !Number.isFinite(val)) return { nullValue: null };
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map(v => jsonToFirestoreValue(v)).filter(v => v !== undefined)
      }
    };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined && isSafeObjectKey(k)) {
        fields[k] = jsonToFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function jsonToFirestoreFields(obj) {
  const fields = {};
  if (!obj || typeof obj !== 'object') return fields;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && isSafeObjectKey(k)) {
      fields[k] = jsonToFirestoreValue(v);
    }
  }
  return fields;
}

const MAX_FUTURE_TABLE_TS_SKEW_MS = 24 * 60 * 60 * 1000;

function parseComparableTimestamp(val) {
  let num = null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    num = val;
  } else if (typeof val === 'string' && val.trim() !== '') {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) {
      num = asNum;
    } else {
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed) && parsed > 0) num = parsed;
    }
  }
  if (num === null) return null;
  const maxAllowed = Date.now() + MAX_FUTURE_TABLE_TS_SKEW_MS;
  return num > maxAllowed ? maxAllowed : num;
}

function _extractMaxTableTimestamp(tData) {
  if (!tData || typeof tData !== 'object') return null;
  const candidates = [
    parseComparableTimestamp(tData.updatedAt),
    parseComparableTimestamp(tData.updated_at),
    parseComparableTimestamp(tData.clearedAt),
    parseComparableTimestamp(tData.savedTime)
  ].filter(v => v !== null);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

function _normalizeSessionId(val) {
  if (typeof val !== 'string' && typeof val !== 'number') return null;
  const s = String(val).trim();
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(s) ? s : null;
}

function isExplicitTableReset(tData) {
  if (!tData || typeof tData !== 'object' || Array.isArray(tData)) return false;
  if (tData.items !== undefined && (!Array.isArray(tData.items) || tData.items.length > 0)) return false;
  if (tData.occupied === false) return true;
  const status = String(tData.status || '').trim().toLowerCase();
  return ['empty', 'available', 'vacant', 'cleared', 'billed'].includes(status);
}

export function isSafeTableId(key) {
  return (
    typeof key === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(key) &&
    !/^__.*__$/.test(key) &&
    key !== '__proto__' &&
    key !== 'constructor' &&
    key !== 'prototype' &&
    key !== 'toString' &&
    key !== 'valueOf' &&
    key !== 'hasOwnProperty'
  );
}

function isSafeObjectKey(key) {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key !== '__proto__' &&
    key !== 'constructor' &&
    key !== 'prototype'
  );
}

const TABLE_CLOCK_SKEW_MS = 60000;
const NEW_SESSION_FORWARD_SKEW_MS = 10 * 60 * 1000;

function _buildNormalizedClearedTable(existingTable, incomingTable) {
  const safeExisting = (existingTable && typeof existingTable === 'object' && !Array.isArray(existingTable))
    ? existingTable
    : {};
  const incomingStatusLower = String(incomingTable.status || '').trim().toLowerCase();
  const hasExplicitClearSignal = Boolean(
    incomingTable.lastOrderId ||
    incomingTable.clearedSessionId ||
    incomingTable.clearedAt != null ||
    incomingStatusLower === 'cleared' ||
    incomingStatusLower === 'billed' ||
    (Array.isArray(safeExisting.items) && safeExisting.items.length > 0)
  );
  const parsedIncCleared = parseComparableTimestamp(incomingTable.clearedAt);
  const parsedIncUpdated = parseComparableTimestamp(incomingTable.updatedAt ?? incomingTable.updated_at);
  const parsedExCleared = parseComparableTimestamp(safeExisting.clearedAt);
  const resolvedClearedAt = parsedIncCleared ?? parsedIncUpdated ?? parsedExCleared ?? (hasExplicitClearSignal ? Date.now() : null);
  const resolvedUpdatedAt = Math.max(
    resolvedClearedAt ?? 0,
    parsedIncUpdated ?? 0,
    parseComparableTimestamp(safeExisting.updatedAt) ?? 0
  ) || null;
  const resolvedClearedSessionId =
    _normalizeSessionId(incomingTable.clearedSessionId) ??
    _normalizeSessionId(safeExisting.tableSessionId) ??
    _normalizeSessionId(safeExisting.orderId) ??
    _normalizeSessionId(safeExisting.clearedSessionId) ??
    null;

  return {
    ...incomingTable,
    id: incomingTable.id ?? safeExisting.id,
    name: incomingTable.name ?? safeExisting.name,
    status: 'empty',
    occupied: false,
    items: [],
    kotPrintedMap: {},
    savedTime: null,
    tableSessionId: null,
    orderId: null,
    clearedSessionId: resolvedClearedSessionId,
    clearedAt: resolvedClearedAt,
    updatedAt: resolvedUpdatedAt ?? incomingTable.updatedAt ?? null,
    addonAddedAt: null,
    addonAddedBy: '',
    lastAddonItemName: '',
    readyForBillingTime: null,
    readyForBillingBy: null,
    lastOrderId: incomingTable.lastOrderId ?? safeExisting.lastOrderId ?? null
  };
}

function _pinTableId(tbl, tableId) {
  if (!tbl || typeof tbl !== 'object' || Array.isArray(tbl)) return tbl;
  const safeId = (tableId !== undefined && tableId !== null) ? String(tableId).trim() : '';
  if (!safeId || !isSafeTableId(safeId)) return tbl;
  return (Object.prototype.hasOwnProperty.call(tbl, 'id') && tbl.id === safeId) ? tbl : { ...tbl, id: safeId };
}

export function mergeTableEntry(existingTable, incomingTable, options = {}) {
  const merged = _mergeTableEntryCore(existingTable, incomingTable, options);
  return _pinTableId(merged, options?.tableId);
}

function _mergeTableEntryCore(existingTable, incomingTable, options = {}) {
  if (!incomingTable || typeof incomingTable !== 'object' || Array.isArray(incomingTable)) {
    return existingTable ?? incomingTable;
  }

  if (!existingTable || typeof existingTable !== 'object' || Array.isArray(existingTable)) {
    const incomingStatusLower = String(incomingTable.status || '').trim().toLowerCase();
    if (isExplicitTableReset(incomingTable) && (incomingStatusLower === 'cleared' || incomingStatusLower === 'billed')) {
      return _buildNormalizedClearedTable(null, incomingTable);
    }
    return { ...incomingTable };
  }

  const incomingTs = _extractMaxTableTimestamp(incomingTable);
  const existingTs = _extractMaxTableTimestamp(existingTable);
  const existingClearedTs = parseComparableTimestamp(existingTable.clearedAt);
  const existingItems = Array.isArray(existingTable.items) ? existingTable.items : [];

  if (isExplicitTableReset(incomingTable)) {
    // Authoritative server-side RBAC guard: when caller lacks `settle_bills` (e.g. Floor Server),
    // inspect ONLY the authoritative server-side `existingTable` (NEVER client-supplied flags) and
    // block wiping any table that already has printed KOTs or settlement/billing status.
    if (options && options.canSettleBills === false) {
      const existingStatusLower = String(existingTable.status || '').trim().toLowerCase();
      const existingHasPrintedMap = Boolean(
        existingTable.kotPrintedMap &&
        typeof existingTable.kotPrintedMap === 'object' &&
        Object.keys(existingTable.kotPrintedMap).some(k => Number(existingTable.kotPrintedMap[k] || 0) > 0)
      );
      const existingHasPrintedItem = existingItems.some(it => Number(it?.qtyKotPrinted || 0) > 0);
      const isProtectedActiveTable = (
        existingStatusLower === 'kot' ||
        existingStatusLower === 'ready_for_billing' ||
        existingStatusLower === 'served' ||
        existingStatusLower === 'billed' ||
        existingHasPrintedMap ||
        existingHasPrintedItem ||
        Boolean(existingTable.lastOrderId)
      );
      if (isProtectedActiveTable) {
        return { ...existingTable };
      }
    }
    const incomingStatusLower = String(incomingTable.status || '').trim().toLowerCase();
    const existingSess = _normalizeSessionId(existingTable.tableSessionId) ?? _normalizeSessionId(existingTable.orderId);
    const incomingClearedSess = _normalizeSessionId(incomingTable.clearedSessionId);
    const hasCheckoutClearSignal = Boolean(
      incomingTable.lastOrderId ||
      incomingClearedSess ||
      incomingStatusLower === 'cleared' ||
      incomingStatusLower === 'billed'
    );
    const isUntimestampedBootSlot = (
      incomingTs === null &&
      incomingTable.occupied !== false &&
      incomingStatusLower !== 'billed' &&
      incomingStatusLower !== 'cleared'
    );
    if (existingItems.length > 0) {
      // Session-aware clear check: never allow a delayed prior-diner clear to wipe a different active KOT session,
      // and ALWAYS honor a matching-session checkout clear even under >60s device clock skew!
      if (existingSess && incomingClearedSess) {
        if (existingSess !== incomingClearedSess) {
          return { ...existingTable };
        }
        return _buildNormalizedClearedTable(existingTable, incomingTable);
      }
      if (isUntimestampedBootSlot || (incomingTs === null && !incomingClearedSess)) {
        return { ...existingTable };
      }
      if (existingTs !== null && incomingTs !== null && existingTs > incomingTs) {
        const withinCheckoutSkew = hasCheckoutClearSignal && (existingTs - incomingTs) <= TABLE_CLOCK_SKEW_MS;
        if (!withinCheckoutSkew) {
          return { ...existingTable };
        }
      }
    }
    if (existingItems.length === 0) {
      if (isUntimestampedBootSlot) {
        return { ...existingTable };
      }
      if (existingClearedTs !== null && (incomingTs === null || incomingTs < existingClearedTs)) {
        return { ...existingTable };
      }
      if (existingTs !== null && (incomingTs === null || (!hasCheckoutClearSignal && incomingTs <= existingTs))) {
        return { ...existingTable };
      }
    }
    return _buildNormalizedClearedTable(existingTable, incomingTable);
  }

  // Guard: If existing table was explicitly cleared/settled, enforce session-aware resurrection defense
  // while permitting brand-new distinct KOT sessions even if the prior checkout device clock was slightly ahead.
  let monotonicFloorUpdatedAt = null;
  if (isExplicitTableReset(existingTable)) {
    const incomingSess = _normalizeSessionId(incomingTable.tableSessionId) ?? _normalizeSessionId(incomingTable.orderId);
    const existingClearedSess = _normalizeSessionId(existingTable.clearedSessionId);
    const existingLastOrderId = _normalizeSessionId(existingTable.lastOrderId);

    // 1. Same settled session is UNCONDITIONALLY blocked regardless of clock skew (+90s, +5m, etc.)
    if (
      incomingSess &&
      ((existingClearedSess && incomingSess === existingClearedSess) ||
        (existingLastOrderId && incomingSess === existingLastOrderId))
    ) {
      return { ...existingTable };
    }

    if (existingClearedTs !== null) {
      const isDistinctNewSession = Boolean(
        incomingSess &&
        (existingClearedSess || existingLastOrderId) &&
        incomingSess !== existingClearedSess &&
        incomingSess !== existingLastOrderId
      );
      if (isDistinctNewSession) {
        if (incomingTs === null) {
          return { ...existingTable };
        }
        if (incomingTs <= existingClearedTs) {
          if ((existingClearedTs - incomingTs) <= NEW_SESSION_FORWARD_SKEW_MS) {
            // Prior checkout clock was slightly ahead of the new KOT device: accept new diner session
            // and nudge updatedAt monotonically past existingClearedTs so all listeners converge!
            monotonicFloorUpdatedAt = existingClearedTs + 1;
          } else {
            // Ancient stale distinct session (e.g., 14h-old yesterday order): reject!
            return { ...existingTable };
          }
        }
      } else {
        // Legacy sessionless clients: preserve strict clearedAt LWW fence
        const isStalePreClear = (incomingTs === null || incomingTs <= existingClearedTs);
        if (isStalePreClear) {
          return { ...existingTable };
        }
      }
    }
  }

  if (Array.isArray(incomingTable.items) && incomingTable.items.length > 0) {
    // Last-Edit-Wins (LWW) with same-session monotonic tableSeq priority & concurrent-item preservation within 60s skew window
    const existingActiveSess = _normalizeSessionId(existingTable.tableSessionId) ?? _normalizeSessionId(existingTable.orderId);
    const incomingActiveSess = _normalizeSessionId(incomingTable.tableSessionId) ?? _normalizeSessionId(incomingTable.orderId);
    const isSameActiveSession = Boolean(existingActiveSess && incomingActiveSess && existingActiveSess === incomingActiveSess);
    const existingSeq = Number(existingTable.tableSeq || 0) || 0;
    const incomingSeq = Number(incomingTable.tableSeq || 0) || 0;
    const incomingWinsBySeq = Boolean(isSameActiveSession && incomingSeq > existingSeq);
    const useExistingAsBase = Boolean(
      existingItems.length > 0 &&
      !incomingWinsBySeq &&
      existingTs !== null &&
      incomingTs !== null &&
      existingTs > incomingTs
    );
    const baseTable = useExistingAsBase ? existingTable : incomingTable;
    const otherTable = useExistingAsBase ? incomingTable : existingTable;
    const baseItems = useExistingAsBase ? existingItems : incomingTable.items;
    const otherItems = useExistingAsBase ? incomingTable.items : existingItems;

    const existingMap = (existingTable.kotPrintedMap && typeof existingTable.kotPrintedMap === 'object' && !Array.isArray(existingTable.kotPrintedMap))
      ? existingTable.kotPrintedMap
      : {};
    const incomingMap = (incomingTable.kotPrintedMap && typeof incomingTable.kotPrintedMap === 'object' && !Array.isArray(incomingTable.kotPrintedMap))
      ? incomingTable.kotPrintedMap
      : {};

    const combinedLookupMap = Object.create(null);
    for (const [k, val] of Object.entries(existingMap)) {
      if (!isSafeObjectKey(k)) continue;
      const nPrev = Number(val || 0);
      if (Number.isFinite(nPrev) && nPrev > 0) combinedLookupMap[k] = nPrev;
    }
    for (const [k, val] of Object.entries(incomingMap)) {
      if (!isSafeObjectKey(k)) continue;
      const nPrev = Number(combinedLookupMap[k] || 0);
      const nInc = Number(val || 0);
      combinedLookupMap[k] = Math.max(Number.isFinite(nPrev) ? nPrev : 0, Number.isFinite(nInc) ? nInc : 0);
    }
    const prunedMapNullProto = Object.create(null);

    const combinedItemsSource = [...baseItems];
    const callerLacksSettle = Boolean(options && options.canSettleBills === false);
    const timeDiffMs = (existingTs !== null && incomingTs !== null) ? Math.abs(existingTs - incomingTs) : 0;
    const isConcurrentSkewWindow = (existingTs === null || incomingTs === null || timeDiffMs <= TABLE_CLOCK_SKEW_MS);
    if (isConcurrentSkewWindow && existingItems.length > 0 && Array.isArray(otherItems) && otherItems.length > 0) {
      const removedIds = new Set(
        (Array.isArray(baseTable.removedItemIds) ? baseTable.removedItemIds : [])
          .slice(-50)
          .map(r => String(r).trim())
          .filter(r => r && isSafeObjectKey(r))
      );
      for (const oi of otherItems) {
        if (!oi || typeof oi !== 'object') continue;
        const oiIdStr = (oi.id !== undefined && oi.id !== null) ? String(oi.id) : '';
        if (oiIdStr && removedIds.has(oiIdStr)) continue;
        const rawOtherQty = Number(oi.qty ?? oi.quantity ?? 1);
        if (!Number.isFinite(rawOtherQty) || rawOtherQty <= 0) continue;
        const rawOtherPrice = oi.price !== undefined ? Number(oi.price) : 0;
        if (oi.price !== undefined && (!Number.isFinite(rawOtherPrice) || rawOtherPrice < 0)) continue;
        const alreadyPresent = combinedItemsSource.some((bi) => {
          if (!bi || typeof bi !== 'object') return false;
          if (oiIdStr && bi.id !== undefined && bi.id !== null && String(bi.id) === oiIdStr) return true;
          return Boolean(bi.name && oi.name && bi.name === oi.name);
        });
        if (!alreadyPresent) {
          combinedItemsSource.push({ ...oi });
        }
      }
    }

    // Authoritative RBAC protection: a caller lacking `settle_bills` (e.g. Floor Server) must NEVER
    // remove already-KOT-printed items from an active table via replacement items, removedItemIds, or skew.
    if (callerLacksSettle && existingItems.length > 0) {
      for (const ei of existingItems) {
        if (!ei || typeof ei !== 'object') continue;
        const eiIdStr = (ei.id !== undefined && ei.id !== null) ? String(ei.id) : '';
        const eiPrinted = Math.max(
          Number(ei.qtyKotPrinted || 0) || 0,
          (eiIdStr && isSafeObjectKey(eiIdStr)) ? (Number(existingMap[eiIdStr] || 0) || 0) : 0,
          (ei.name && isSafeObjectKey(ei.name)) ? (Number(existingMap[ei.name] || 0) || 0) : 0
        );
        if (eiPrinted <= 0) continue;
        const presentInCombined = combinedItemsSource.some((bi) => {
          if (!bi || typeof bi !== 'object') return false;
          if (eiIdStr && bi.id !== undefined && bi.id !== null && String(bi.id) === eiIdStr) return true;
          return Boolean(ei.name && bi.name === ei.name);
        });
        if (!presentInCombined) {
          combinedItemsSource.push({ ...ei, qty: Math.max(Number(ei.qty ?? ei.quantity ?? eiPrinted) || eiPrinted, eiPrinted), qtyKotPrinted: eiPrinted });
        }
      }
    }

    const mergedItems = combinedItemsSource.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const itemIdStr = (item.id !== undefined && item.id !== null) ? String(item.id) : '';
      const prevItem = otherItems.find((pi) => {
        if (!pi || typeof pi !== 'object') return false;
        if (itemIdStr && pi.id !== undefined && pi.id !== null && String(pi.id) === itemIdStr) return true;
        return Boolean(pi.name && item.name && pi.name === item.name);
      });

      const rawQty = Number(item.qty ?? item.quantity ?? 1);
      const qty = (Number.isFinite(rawQty) && rawQty >= 0) ? rawQty : 1;
      const rawPrice = item.price !== undefined ? Number(item.price) : undefined;
      const safePrice = (rawPrice !== undefined) ? (Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : 0) : undefined;
      const prevPrinted = Number(prevItem?.qtyKotPrinted || 0);
      const incPrinted = Number(item.qtyKotPrinted || 0);
      const mapById = (itemIdStr && isSafeObjectKey(itemIdStr)) ? Number(combinedLookupMap[itemIdStr] ?? 0) : 0;
      const mapByName = (item.name && isSafeObjectKey(item.name)) ? Number(combinedLookupMap[item.name] ?? 0) : 0;
      const maxPrinted = Math.max(
        Number.isFinite(prevPrinted) ? prevPrinted : 0,
        Number.isFinite(incPrinted) ? incPrinted : 0,
        Number.isFinite(mapById) ? mapById : 0,
        Number.isFinite(mapByName) ? mapByName : 0
      );
      const existingPrintedFloor = callerLacksSettle
        ? Math.max(
            Number.isFinite(prevPrinted) ? prevPrinted : 0,
            (itemIdStr && isSafeObjectKey(itemIdStr)) ? (Number(existingMap[itemIdStr] ?? 0) || 0) : 0,
            (item.name && isSafeObjectKey(item.name)) ? (Number(existingMap[item.name] ?? 0) || 0) : 0
          )
        : 0;
      const effectiveQty = existingPrintedFloor > 0 ? Math.max(qty, existingPrintedFloor) : qty;
      const cleanItemNotes = item.notes !== undefined ? _sanitizeServerNoteText(item.notes, 120) : undefined;
      const itemBase = cleanItemNotes !== undefined ? { ...item, notes: cleanItemNotes } : { ...item };

      if (maxPrinted > 0) {
        const clamped = Math.min(effectiveQty, maxPrinted);
        if (itemIdStr && isSafeObjectKey(itemIdStr)) prunedMapNullProto[itemIdStr] = Math.max(prunedMapNullProto[itemIdStr] || 0, clamped);
        if (item.name && isSafeObjectKey(item.name)) prunedMapNullProto[item.name] = Math.max(prunedMapNullProto[item.name] || 0, clamped);
        return safePrice !== undefined ? { ...itemBase, qty: effectiveQty, price: safePrice, qtyKotPrinted: clamped } : { ...itemBase, qty: effectiveQty, qtyKotPrinted: clamped };
      }
      return safePrice !== undefined ? { ...itemBase, qty: effectiveQty, price: safePrice } : { ...itemBase, qty: effectiveQty };
    });

    const prunedMap = Object.assign({}, prunedMapNullProto);
    const anyKotPrinted = mergedItems.some(it => it && typeof it === 'object' && Number(it.qtyKotPrinted || 0) > 0);
    const hasUnprintedQty = mergedItems.some(it => {
      if (!it || typeof it !== 'object') return false;
      const q = Number(it.qty ?? it.quantity ?? 1);
      const p = Number(it.qtyKotPrinted || 0);
      return Number.isFinite(q) && Number.isFinite(p) && q > p;
    });
    const existingStatus = String(existingTable.status || '').trim().toLowerCase();
    const incomingStatus = String(incomingTable.status || '').trim().toLowerCase();
    const STATUS_RANK = { empty: 0, occupied: 1, saved: 2, kot: 3, ready_for_billing: 4, served: 5, billed: 6 };
    let finalStatus = baseTable.status ?? otherTable.status;
    let finalStatusLower = String(finalStatus || '').trim().toLowerCase();
    if (anyKotPrinted) {
      const protectedStatuses = ['billed', 'served', 'ready_for_billing', 'kot'];
      const highestProtected = protectedStatuses.find(st => existingStatus === st || incomingStatus === st);
      const isPreKotDraftStatus = (!finalStatusLower || finalStatusLower === 'occupied' || finalStatusLower === 'saved');
      const isValidAddonFromReady = (
        existingStatus === 'ready_for_billing' &&
        finalStatusLower === 'kot' &&
        hasUnprintedQty
      );
      if (highestProtected && isPreKotDraftStatus) {
        finalStatus = highestProtected;
        finalStatusLower = highestProtected;
      } else if (
        callerLacksSettle &&
        highestProtected &&
        !isValidAddonFromReady &&
        (STATUS_RANK[finalStatusLower] ?? 0) < (STATUS_RANK[highestProtected] ?? 0)
      ) {
        finalStatus = highestProtected;
        finalStatusLower = highestProtected;
      }
    } else {
      // Preserve saved/KOT-pending state when a concurrent device adds items with status='occupied' before KOT print
      const eitherSavedOrPending = (
        existingStatus === 'saved' ||
        incomingStatus === 'saved' ||
        existingTable.kotPending === true ||
        incomingTable.kotPending === true
      );
      if (eitherSavedOrPending && (!finalStatusLower || finalStatusLower === 'occupied')) {
        finalStatus = 'saved';
        finalStatusLower = 'saved';
      }
      if (callerLacksSettle && (existingStatus === 'ready_for_billing' || existingStatus === 'served' || existingStatus === 'billed')) {
        if ((STATUS_RANK[finalStatusLower] ?? 0) < (STATUS_RANK[existingStatus] ?? 0)) {
          finalStatus = existingTable.status;
          finalStatusLower = existingStatus;
        }
      }
    }

    const normalizedActiveSess = _normalizeSessionId(baseTable.tableSessionId) ?? _normalizeSessionId(otherTable.tableSessionId) ?? null;
    const normalizedOrderId = _normalizeSessionId(baseTable.orderId) ?? _normalizeSessionId(otherTable.orderId) ?? normalizedActiveSess;
    const rawMergedNote = baseTable.notes !== undefined ? baseTable.notes : otherTable.notes;
    const sanitizedNotes = rawMergedNote !== undefined ? _sanitizeServerNoteText(rawMergedNote, 200) : undefined;
    const mergedResult = {
      ...otherTable,
      ...baseTable,
      status: finalStatus,
      occupied: true,
      items: mergedItems,
      kotPrintedMap: prunedMap,
      kotPending: anyKotPrinted ? false : Boolean(finalStatusLower === 'saved' || baseTable.kotPending === true || otherTable.kotPending === true),
      ...(sanitizedNotes !== undefined ? { notes: sanitizedNotes } : {}),
      clearedAt: null,
      clearedSessionId: null
    };
    if (normalizedActiveSess !== null || baseTable.tableSessionId !== undefined) {
      mergedResult.tableSessionId = normalizedActiveSess;
    }
    if (normalizedOrderId !== null || baseTable.orderId !== undefined) {
      mergedResult.orderId = normalizedOrderId;
    }
    if (isSameActiveSession && (existingSeq > 0 || incomingSeq > 0)) {
      mergedResult.tableSeq = Math.max(existingSeq, incomingSeq);
    }
    if (incomingWinsBySeq && existingTs !== null) {
      const currentMergedTs = parseComparableTimestamp(mergedResult.updatedAt) ?? 0;
      mergedResult.updatedAt = Math.max(currentMergedTs, existingTs + 1);
    }
    if (monotonicFloorUpdatedAt !== null) {
      const currentMergedTs = parseComparableTimestamp(mergedResult.updatedAt) ?? 0;
      mergedResult.updatedAt = Math.max(currentMergedTs, monotonicFloorUpdatedAt);
    }
    if (String(finalStatus || '').trim().toLowerCase() !== 'ready_for_billing') {
      mergedResult.readyForBillingTime = null;
      mergedResult.readyForBillingBy = null;
    }
    if (!hasUnprintedQty) {
      mergedResult.addonAddedAt = null;
      mergedResult.addonAddedBy = '';
      mergedResult.lastAddonItemName = '';
    }
    return mergedResult;
  }

  if (existingItems.length > 0 && existingTs !== null && (incomingTs === null || incomingTs < existingTs)) {
    return { ...existingTable };
  }

  return {
    ...existingTable,
    ...incomingTable
  };
}

const PROFILE_SECRET_KEYS = ['customGeminiKey', 'geminiApiKey', 'adminPinHash', 'adminPinSalt', 'adminSaltedPinHash', 'adminPin'];
const AUTH_PROFILE_SECRET_KEYS = ['adminPinHash', 'adminPinSalt', 'adminSaltedPinHash', 'adminPin'];
const STAFF_SECRET_KEYS = ['pin', 'pinHash', 'pin_hash', 'pinSalt', 'pin_salt', 'hash', 'salt', 'initialOtp', 'otp', 'otpHash', 'otpSalt', 'otpFailedAttempts'];

function _stripProfileCredentials(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return profile;
  const hasCustomGeminiKey = Boolean(
    profile.hasCustomGeminiKey === true ||
    String(profile.customGeminiKey || '').trim() ||
    String(profile.geminiApiKey || '').trim()
  );
  const hasCustomAdminPin = Boolean(
    profile.hasCustomAdminPin === true ||
    String(profile.adminPinHash || '').trim() ||
    String(profile.adminSaltedPinHash || '').trim() ||
    String(profile.adminPin || '').trim()
  );
  const clean = { ...profile };
  for (const k of PROFILE_SECRET_KEYS) {
    delete clean[k];
  }
  clean.hasCustomGeminiKey = hasCustomGeminiKey;
  clean.hasCustomAdminPin = hasCustomAdminPin;
  return clean;
}

function _stripStaffMemberCredentials(staffMember) {
  if (!staffMember || typeof staffMember !== 'object' || Array.isArray(staffMember)) return staffMember;
  const hasPin = Boolean(
    staffMember.hasPin === true ||
    String(staffMember.pin_hash || '').trim() ||
    String(staffMember.pinHash || '').trim() ||
    String(staffMember.hash || '').trim() ||
    (staffMember.pin !== undefined && staffMember.pin !== null && String(staffMember.pin).trim() !== '')
  );
  const mustChangePin = Boolean(staffMember.mustChangePin === true);
  const hasOnboardingSecret = Boolean(
    (staffMember.initialOtp !== undefined && staffMember.initialOtp !== null && String(staffMember.initialOtp).trim() !== '') ||
    (staffMember.otp !== undefined && staffMember.otp !== null && String(staffMember.otp).trim() !== '') ||
    String(staffMember.otpHash || '').trim()
  );
  const otpConsumed = staffMember.otpConsumed !== undefined
    ? Boolean(staffMember.otpConsumed)
    : (!mustChangePin && !hasOnboardingSecret);
  const clean = { ...staffMember };
  for (const k of STAFF_SECRET_KEYS) {
    delete clean[k];
  }
  clean.hasPin = hasPin;
  clean.mustChangePin = mustChangePin;
  clean.otpConsumed = otpConsumed;
  return clean;
}

/**
 * Strips all PIN hashes, salts, OTPs, and BYOK Gemini keys from store/shop HTTP payloads
 * across all roles while preserving safe boolean metadata (`hasPin`, `mustChangePin`,
 * `otpConsumed`, `hasCustomAdminPin`, `hasCustomGeminiKey`).
 */
export function stripCredentialsFromStorePayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const clean = { ...data };
  delete clean._authSecrets;
  for (const k of PROFILE_SECRET_KEYS) {
    delete clean[k];
  }
  if (clean.profile && typeof clean.profile === 'object') {
    clean.profile = _stripProfileCredentials(clean.profile);
  }
  if (Array.isArray(clean.staff)) {
    clean.staff = clean.staff.map(_stripStaffMemberCredentials);
  }
  if (clean.shop && typeof clean.shop === 'object') {
    clean.shop = stripCredentialsFromStorePayload(clean.shop);
  }
  return clean;
}

function _extractProfileAuthSecrets(profile) {
  const sec = {};
  if (!profile || typeof profile !== 'object') return sec;
  for (const k of AUTH_PROFILE_SECRET_KEYS) {
    const val = profile[k];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      sec[k] = val;
    }
  }
  return sec;
}

function _extractStaffMemberAuthSecrets(staffMember) {
  const sec = {};
  if (!staffMember || typeof staffMember !== 'object') return sec;
  for (const k of STAFF_SECRET_KEYS) {
    const val = staffMember[k];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      sec[k] = val;
    }
  }
  return sec;
}

function _mergeSecretsIntoAuthState(profile, staffList, authSecrets, legacyStaffMap = null) {
  const secProfile = _extractProfileAuthSecrets(authSecrets?.profile);
  const secStaffMap = (authSecrets && authSecrets.staff && typeof authSecrets.staff === 'object') ? authSecrets.staff : {};

  let mergedProfile = profile && typeof profile === 'object' ? { ...profile } : null;
  if (Object.keys(secProfile).length > 0) {
    mergedProfile = { ...(mergedProfile || {}), ...secProfile };
  }

  const baseStaff = Array.isArray(staffList) ? staffList : [];
  const mergedStaff = baseStaff.map(s => {
    if (!s || typeof s !== 'object') return s;
    const sid = String(s.id ?? s.staffId ?? '').trim();
    const privateRecRaw = sid && secStaffMap[sid] && typeof secStaffMap[sid] === 'object' ? secStaffMap[sid] : null;
    const privateRec = privateRecRaw ? _extractStaffMemberAuthSecrets(privateRecRaw) : null;
    const legacyRec = sid && legacyStaffMap && legacyStaffMap.get(sid) ? legacyStaffMap.get(sid) : null;
    if ((!privateRec || Object.keys(privateRec).length === 0) && !legacyRec) return { ...s };
    return {
      ...s,
      ...(legacyRec ? _extractStaffMemberAuthSecrets(legacyRec) : {}),
      ...(privateRec || {})
    };
  });

  // Also include staff records that might exist only in legacyStaffMap if baseStaff was empty
  if (mergedStaff.length === 0 && legacyStaffMap && legacyStaffMap.size > 0) {
    for (const [sid, legacyRec] of legacyStaffMap.entries()) {
      const privateRec = secStaffMap[sid] && typeof secStaffMap[sid] === 'object' ? secStaffMap[sid] : null;
      mergedStaff.push({
        ...legacyRec,
        ...(privateRec || {})
      });
    }
  }

  return { profile: mergedProfile, staff: mergedStaff };
}

/**
 * High-Reliability Native Server Sync directly into Cloud Firestore REST API.
 * Replicates root shop document and operational subcollections (staff, tables).
 */
export async function syncStoreToFirestoreREST(storeCode, payload = {}, options = {}) {
  const canEditStock = options?.canEditStock !== false;
  const canDeleteStockLevels = options?.canDeleteStockLevels !== undefined
    ? Boolean(options.canDeleteStockLevels)
    : canEditStock;
  const normalizedStockModSet = _normalizeStockModSet(payload.stockModifiedIds);
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, error: 'Tenant isolation error: valid storeCode required.' };
  }
  const code = cleanCode;
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, error: 'Firebase configuration missing on server' };
  }

  const collection = getStoreCollectionName(code);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const rootUrl = `${base}/${collection}/${encodeURIComponent(code)}`;
  const timestamp = new Date().toISOString();

  // 1. Prepare Root Document Fields
  const fieldsToPatch = {};
  const resolvedOwnerEmail = (payload.ownerEmail || payload.profile?.ownerEmail || payload.profile?.email || '').trim().toLowerCase();

  // Deduplicate deletedStaffId + deletedStaffIds
  const deletedStaffIdSet = new Set();
  const explicitDeletedStaffIdSet = new Set();
  if (payload.deletedStaffId !== undefined && payload.deletedStaffId !== null && String(payload.deletedStaffId).trim() !== '') {
    const cleanDel = String(payload.deletedStaffId).trim();
    deletedStaffIdSet.add(cleanDel);
    explicitDeletedStaffIdSet.add(cleanDel);
  }
  if (Array.isArray(payload.deletedStaffIds)) {
    for (const rawId of payload.deletedStaffIds) {
      if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
        const cleanDel = String(rawId).trim();
        deletedStaffIdSet.add(cleanDel);
        explicitDeletedStaffIdSet.add(cleanDel);
      }
    }
  }
  if (isAbhijitTenant(code, resolvedOwnerEmail, payload.profile)) {
    BAPI_QUARANTINE_STAFF_IDS.forEach(id => deletedStaffIdSet.add(id));
  }
  const deletedIdStr = (payload.deletedStaffId !== undefined && payload.deletedStaffId !== null && String(payload.deletedStaffId).trim() !== '')
    ? String(payload.deletedStaffId).trim()
    : null;

  const hasTablesPayload = Boolean(
    payload.tables &&
    typeof payload.tables === 'object' &&
    !Array.isArray(payload.tables) &&
    Object.keys(payload.tables).length > 0
  );
  const needsStaffMerge = Array.isArray(payload.staff) && payload.staff.length > 0 && !payload.replaceStaff;
  const needsDeletedStaffMerge = deletedStaffIdSet.size > 0 && !Array.isArray(payload.deletedStaffIds);
  const hasProfileOrMediaPayload = Boolean(payload.profile && typeof payload.profile === 'object') ||
                                   Boolean(payload.logo || payload.upiId || payload.showQr !== undefined);
  const needsProfileMerge = hasProfileOrMediaPayload;
  const needsKotMerge = Array.isArray(payload.kots);

  // Single optional masked GET rootUrl fetch + persistent cache + optional stock doc read in PARALLEL
  const hasStockDeltas = Boolean(
    payload.stockDeltas &&
    typeof payload.stockDeltas === 'object' &&
    !Array.isArray(payload.stockDeltas) &&
    Object.keys(payload.stockDeltas).length > 0
  );
  const hasStockUpdatesPayload = Boolean(
    payload.stockUpdates &&
    typeof payload.stockUpdates === 'object' &&
    !Array.isArray(payload.stockUpdates) &&
    Object.keys(payload.stockUpdates).length > 0
  );
  const hasTrackedMenuInPayload = Array.isArray(payload.menu) && payload.menu.some(m => m && m.trackStock === true);
  const hasExplicitStockModIds = Boolean(canEditStock && Array.isArray(payload.menu) && normalizedStockModSet && normalizedStockModSet.size > 0);
  const needsMenuVersionCheck = Array.isArray(payload.menu) || Array.isArray(payload.categories) || payload.menuVersion !== undefined || Array.isArray(payload.deletedMenuIds) || Array.isArray(payload.deletedMenuNames);
  const needsKhataMerge = Array.isArray(payload.khata);
  const needsHistoryMerge = Array.isArray(payload.history);
  const hasDailyReportPayload = Boolean(payload.dailyReport && typeof payload.dailyReport === 'object');
  const isPureOwnerEmailInit = Boolean(
    resolvedOwnerEmail &&
    !hasProfileOrMediaPayload &&
    !hasTablesPayload &&
    !needsKotMerge &&
    !needsMenuVersionCheck &&
    !needsHistoryMerge &&
    !needsKhataMerge &&
    !Array.isArray(payload.customers) &&
    !Array.isArray(payload.expenses) &&
    !payload.subscription &&
    !hasDailyReportPayload &&
    !hasStockDeltas &&
    !hasStockUpdatesPayload &&
    !Array.isArray(payload.staff) &&
    deletedStaffIdSet.size === 0
  );

  // FinOps Phase 2: Strict Table-Only Fast Path (0 root doc GETs, 0 root doc PATCHes, 0 root realtime fan-out!)
  // For pure 1-5 table updates (no other domain mutations, not replaceTables), read & merge ONLY the touched
  // /tables/{tId} subdocs (~0.6 KiB = 1 unit instead of ~121 KiB = 30-121 units!). Instant rollback via BILLNAW_DISABLE_TABLE_FAST_PATH=true.
  const isPureTableOnlyPayload = Boolean(
    process.env.BILLNAW_DISABLE_TABLE_FAST_PATH !== 'true' &&
    hasTablesPayload &&
    !payload.replaceTables &&
    !hasProfileOrMediaPayload &&
    !Array.isArray(payload.staff) &&
    !needsDeletedStaffMerge &&
    deletedStaffIdSet.size === 0 &&
    !needsMenuVersionCheck &&
    !needsHistoryMerge &&
    !needsKhataMerge &&
    !needsKotMerge &&
    !Array.isArray(payload.customers) &&
    !Array.isArray(payload.expenses) &&
    !payload.subscription &&
    !hasDailyReportPayload &&
    !hasStockDeltas &&
    !hasStockUpdatesPayload &&
    !hasExplicitStockModIds &&
    !isPureOwnerEmailInit
  );
  if (isPureTableOnlyPayload) {
    const rawTableEntries = Object.entries(payload.tables);
    const hasPrimitiveTableEntry = rawTableEntries.some(
      ([, tData]) => tData !== undefined && tData !== null && (typeof tData !== 'object' || Array.isArray(tData))
    );
    const fastTableEntries = hasPrimitiveTableEntry
      ? []
      : rawTableEntries.filter(
          ([tId, tData]) => isSafeTableId(tId) && tData && typeof tData === 'object' && !Array.isArray(tData)
        );
    if (!hasPrimitiveTableEntry && fastTableEntries.length >= 1 && fastTableEntries.length <= 5) {
      const cachedFast = await getStoreStateFromPersistentCache(code);
      if (!cachedFast?._quotaFallbackActive) {
        const subdocGetResults = await Promise.all(
          fastTableEntries.map(async ([tId]) => {
            const subUrl = `${rootUrl}/tables/${encodeURIComponent(tId)}`;
            try {
              const r = await fetchWithTimeout(subUrl, { method: 'GET' }, 4500);
              if (!r) return { tId, ok: false, status: 503, data: null };
              if (r.status === 404) return { tId, ok: true, status: 404, data: null };
              if (!r.ok) return { tId, ok: false, status: r.status || 502, data: null };
              const docJson = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
              const parsed = (docJson && docJson.fields && typeof docJson.fields === 'object')
                ? firestoreValueToJson({ mapValue: { fields: docJson.fields } })
                : null;
              return { tId, ok: true, status: 200, data: parsed };
            } catch (_) {
              return { tId, ok: false, status: 503, data: null };
            }
          })
        );

        const failedGet = subdocGetResults.find(r => !r.ok);
        const canSettleFast = options.canSettleBills !== false;
        const maxAllowedFutureMs = Date.now() + 86400000;
        const fastMergedTables = {};
        const fastSubdocMap = new Map(subdocGetResults.map(r => [r.tId, r.data]));

        for (const [tId, tData] of fastTableEntries) {
          const existingTbl = fastSubdocMap.get(tId) || (cachedFast?.tables && cachedFast.tables[tId]) || null;
          fastMergedTables[tId] = mergeTableEntry(existingTbl, tData, { canSettleBills: canSettleFast, tableId: tId });
        }

        let fastPatchStatus = 200;
        let fastPatchError = '';
        let partialSucceededTables = null;
        if (failedGet && failedGet.status === 429) {
          fastPatchStatus = 429;
          fastPatchError = 'Firestore quota exceeded on table subdoc read';
        } else if (failedGet) {
          // Fail closed on ANY transient non-404 /tables/{tId} GET failure so stale/missing cache can never clobber live state or bypass canSettleBills
          return {
            success: false,
            status: 503,
            retryable: true,
            storeCode: code,
            error: 'Table state temporarily unavailable. Please retry.'
          };
        } else {
          const patchResults = await Promise.all(
            fastTableEntries.map(async ([tId]) => {
              const mergedTData = fastMergedTables[tId];
              const tableDocUrl = `${rootUrl}/tables/${encodeURIComponent(tId)}`;
              const rawTableTs = mergedTData.updatedAt ?? mergedTData.clearedAt ?? mergedTData.savedTime;
              let rawNumericMs = null;
              if (typeof rawTableTs === 'number' && Number.isFinite(rawTableTs) && rawTableTs > 0) {
                rawNumericMs = rawTableTs;
              } else if (typeof rawTableTs === 'string' && rawTableTs.trim()) {
                const parsedStr = Date.parse(rawTableTs);
                if (Number.isFinite(parsedStr) && parsedStr > 0) rawNumericMs = parsedStr;
              }
              const safeUpdatedAt = (rawNumericMs !== null && rawNumericMs <= maxAllowedFutureMs)
                ? rawTableTs
                : (rawNumericMs !== null ? timestamp : undefined);
              const itemPayload = { ...mergedTData, id: String(tId), _syncedAt: timestamp };
              if (safeUpdatedAt !== undefined) itemPayload.updatedAt = safeUpdatedAt;
              else delete itemPayload.updatedAt;
              try {
                const pr = await fetchWithTimeout(tableDocUrl, {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ fields: jsonToFirestoreFields(itemPayload) })
                });
                if (!pr || !pr.ok) {
                  const errTxt = (pr && typeof pr.text === 'function') ? await pr.text().catch(() => '') : '';
                  return { tId, ok: false, status: pr?.status || 502, error: errTxt || `Table ${tId} patch failed` };
                }
                return { tId, ok: true, status: 200 };
              } catch (e) {
                return { tId, ok: false, status: 502, error: e?.message || `Table ${tId} patch error` };
              }
            })
          );
          const firstFail = patchResults.find(r => !r.ok);
          if (firstFail) {
            fastPatchStatus = firstFail.status;
            fastPatchError = firstFail.error;
            const okIds = patchResults.filter(r => r.ok).map(r => r.tId);
            if (okIds.length > 0) {
              partialSucceededTables = {};
              for (const okId of okIds) partialSucceededTables[okId] = fastMergedTables[okId];
            }
          }
        }

        if (fastPatchStatus !== 200) {
          if (fastPatchStatus === 429) {
            const adapter = getStoreCacheAdapter();
            const isCloudRunFast = Boolean(process.env.K_SERVICE || process.env.K_REVISION);
            const hasDurableFast = Boolean(adapter && (process.env.NETLIFY || _customStoreCacheAdapter));
            if (isCloudRunFast && !hasDurableFast && process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK !== 'true') {
              return {
                success: false,
                status: 503,
                quotaExceeded: true,
                retryable: true,
                storeCode: code,
                error: 'Firestore quota exceeded on ephemeral server. Please retry.'
              };
            }
            const cacheSaveRes = await saveStoreStateToPersistentCache(code, {
              tables: fastMergedTables,
              updatedAt: timestamp,
              _quotaFallbackActive: true
            });
            const durableOk = hasDurableFast
              ? Boolean(cacheSaveRes?.externalSaved || (process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK === 'true' && cacheSaveRes?.diskSaved))
              : Boolean(cacheSaveRes?.diskSaved);
            if (!durableOk) {
              return {
                success: false,
                status: 503,
                quotaExceeded: true,
                retryable: true,
                storeCode: code,
                error: 'Firestore quota exceeded and durable fallback persistence failed. Please retry.'
              };
            }
            return {
              success: true,
              status: 200,
              quotaFallback: true,
              fastPath: 'tables_subcollection',
              storeCode: code,
              syncedFields: ['tables'],
              tableCount: fastTableEntries.length
            };
          }
          if (partialSucceededTables) {
            await saveStoreStateToPersistentCache(code, {
              tables: partialSucceededTables,
              updatedAt: timestamp
            }).catch(() => null);
          }
          return {
            success: false,
            status: fastPatchStatus,
            error: fastPatchError,
            storeCode: code
          };
        }

        await saveStoreStateToPersistentCache(code, {
          tables: fastMergedTables,
          updatedAt: timestamp,
          _quotaFallbackActive: false
        }).catch(() => null);

        return {
          success: true,
          status: 200,
          fastPath: 'tables_subcollection',
          storeCode: code,
          syncedFields: ['tables'],
          tableCount: fastTableEntries.length
        };
      }
    }
  }
  const retireRootDuplication = process.env.BILLNAW_KEEP_ROOT_DUPLICATION !== 'true';
  const includeTablesOnRoot = hasTablesPayload && !retireRootDuplication;
  const includeHistoryOnRoot = needsHistoryMerge && !retireRootDuplication;
  const includeKotsOnRoot = needsKotMerge && !retireRootDuplication;
  const wantsOwnerEmailPatch = Boolean(resolvedOwnerEmail && (hasProfileOrMediaPayload || isPureOwnerEmailInit));
  const needsRootRead = needsStaffMerge || Array.isArray(payload.staff) || includeTablesOnRoot || needsDeletedStaffMerge || needsProfileMerge || wantsOwnerEmailPatch || needsMenuVersionCheck || needsKhataMerge || includeHistoryOnRoot || hasStockDeltas || includeKotsOnRoot;
  let existingRootFields = null;
  let rootReadSucceeded = false;

  // FinOps Phase 1 + 3A: Mask root GET strictly to the fields needed by this payload, and retire
  // root tables/history/kots reads completely when retireRootDuplication is active (0 root ops on checkouts & KOTs!).
  const rootMaskSet = new Set();
  if (needsStaffMerge || Array.isArray(payload.staff) || deletedStaffIdSet.size > 0) {
    rootMaskSet.add('staff');
    rootMaskSet.add('deletedStaffIds');
  }
  if (hasProfileOrMediaPayload) {
    rootMaskSet.add('profile');
    rootMaskSet.add('ownerEmail');
  } else if (isPureOwnerEmailInit) {
    rootMaskSet.add('ownerEmail');
    rootMaskSet.add('profile.ownerEmail');
  }
  if (needsMenuVersionCheck) {
    rootMaskSet.add('menu');
    rootMaskSet.add('categories');
    rootMaskSet.add('menuVersion');
    rootMaskSet.add('deletedMenuIds');
    rootMaskSet.add('deletedMenuNames');
  } else if (hasStockDeltas) {
    rootMaskSet.add('menu');
  }
  if (needsKhataMerge) rootMaskSet.add('khata');
  if (includeHistoryOnRoot) rootMaskSet.add('history');
  if (includeTablesOnRoot) rootMaskSet.add('tables');
  if (includeKotsOnRoot) rootMaskSet.add('kots');
  const rootMaskPaths = Array.from(rootMaskSet);
  const isFullRootRead = rootMaskPaths.length === 0;
  const maskedRootGetUrl = rootMaskPaths.length > 0
    ? `${rootUrl}?${rootMaskPaths.map(f => `mask.fieldPaths=${encodeURIComponent(f)}`).join('&')}`
    : rootUrl;

  const rootReadPromise = needsRootRead
    ? (async () => {
        try {
          const rootCheck = await fetchWithTimeout(maskedRootGetUrl);
          if (rootCheck && rootCheck.ok && typeof rootCheck.json === 'function') {
            const rootData = await rootCheck.json();
            return {
              fields: (rootData && rootData.fields && typeof rootData.fields === 'object') ? rootData.fields : null,
              ok: true
            };
          } else if (rootCheck && rootCheck.status === 404) {
            return { fields: null, ok: true };
          }
        } catch (e) {}
        return { fields: null, ok: false };
      })()
    : Promise.resolve({ fields: null, ok: false });

  const stockReadPromise = (hasStockDeltas || hasTrackedMenuInPayload || hasExplicitStockModIds)
    ? fetchWithTimeout(`${rootUrl}/inventory_stock/levels`)
        .then(r => (r && r.ok && typeof r.json === 'function') ? r.json() : null)
        .catch(() => null)
    : Promise.resolve(null);

  const needsAuthSecretsRead = Boolean(hasProfileOrMediaPayload || Array.isArray(payload.staff) || deletedStaffIdSet.size > 0);
  const authSecretsUrl = `${rootUrl}/private/auth_secrets`;
  const authSecretsReadPromise = needsAuthSecretsRead
    ? fetchWithTimeout(authSecretsUrl)
        .then(async (r) => {
          if (!r) return { doc: null, ok: false };
          if (r.status === 404) return { doc: null, ok: true };
          if (r.ok && typeof r.json === 'function') {
            return { doc: await r.json().catch(() => null), ok: true };
          }
          return { doc: null, ok: false };
        })
        .catch(() => ({ doc: null, ok: false }))
    : Promise.resolve({ doc: null, ok: false });

  // FinOps Phase 3A: Pre-write subcollection baseline reads (parallel with root/cache/stock/auth)
  // so LWW, canSettleBills, and VOID/edit RBAC stay 100% authoritative without reading the ~121 KiB root doc!
  const _safeKotIdPre = (rawId) => {
    const cleaned = String(rawId || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
    if (!cleaned || cleaned === '__proto__' || cleaned === 'constructor' || cleaned === 'prototype') return '';
    return cleaned;
  };
  const tablesPreReadPromise = (retireRootDuplication && hasTablesPayload)
    ? (async () => {
        const preTableKeys = Object.keys(payload.tables).filter(
          k => isSafeTableId(k) && payload.tables[k] !== undefined && payload.tables[k] !== null && !Array.isArray(payload.tables[k])
        );
        if (preTableKeys.length === 0) return { ok: true, status: 200, has429: false, map: {} };
        if (!payload.replaceTables && preTableKeys.length <= 5) {
          const results = await Promise.all(
            preTableKeys.map(async (tId) => {
              const subUrl = `${rootUrl}/tables/${encodeURIComponent(tId)}`;
              try {
                const r = await fetchWithTimeout(subUrl, { method: 'GET' }, 4500);
                if (!r) return { tId, ok: false, status: 503, data: null };
                if (r.status === 404) return { tId, ok: true, status: 404, data: null };
                if (!r.ok) return { tId, ok: false, status: r.status || 503, data: null };
                const docJson = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
                const parsed = (docJson && docJson.fields && typeof docJson.fields === 'object')
                  ? firestoreValueToJson({ mapValue: { fields: docJson.fields } })
                  : null;
                return { tId, ok: true, status: 200, data: parsed };
              } catch (_) {
                return { tId, ok: false, status: 503, data: null };
              }
            })
          );
          const firstFail = results.find(r => !r.ok);
          const map = {};
          for (const r of results) {
            if (r.ok && r.data && typeof r.data === 'object') map[r.tId] = r.data;
          }
          return {
            ok: !firstFail,
            status: firstFail ? firstFail.status : 200,
            has429: results.some(r => !r.ok && r.status === 429),
            map
          };
        }
        try {
          const r = await fetchWithTimeout(`${rootUrl}/tables?pageSize=100`, { method: 'GET' }, 5000);
          if (!r) return { ok: false, status: 503, has429: false, map: {} };
          if (r.status === 404) return { ok: true, status: 404, has429: false, map: {} };
          if (!r.ok) return { ok: false, status: r.status || 503, has429: r.status === 429, map: {} };
          const data = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
          const map = {};
          if (Array.isArray(data?.documents)) {
            for (const doc of data.documents) {
              const docId = doc?.name ? doc.name.split('/').pop() : '';
              if (!docId || !isSafeTableId(docId) || !doc.fields) continue;
              const parsed = firestoreValueToJson({ mapValue: { fields: doc.fields } });
              if (parsed && typeof parsed === 'object') map[docId] = parsed;
            }
          }
          return { ok: true, status: 200, has429: false, map };
        } catch (_) {
          return { ok: false, status: 503, has429: false, map: {} };
        }
      })()
    : Promise.resolve({ ok: true, skipped: true, status: 200, has429: false, map: null });

  const invoicesPreReadPromise = (retireRootDuplication && Array.isArray(payload.history) && payload.history.length > 0)
    ? (async () => {
        const distinctInvEntries = [];
        const seenInvIds = new Set();
        for (const item of payload.history) {
          if (!item || typeof item !== 'object') continue;
          const rawKey = String(item.id || item.billNo || item.bill_no || item.invoiceNo || '').trim();
          if (!rawKey) continue;
          const invId = sanitizeSafeInvoiceId(rawKey);
          if (!invId) {
            return { ok: false, status: 400, invalidId: true, has429: false, list: [], verifiedIds: new Set() };
          }
          if (seenInvIds.has(invId)) continue;
          seenInvIds.add(invId);
          distinctInvEntries.push({ rawKey, invId, item });
        }
        if (distinctInvEntries.length === 0) return { ok: true, status: 200, has429: false, list: [], verifiedIds: new Set() };
        if (distinctInvEntries.length <= 5) {
          const results = await Promise.all(
            distinctInvEntries.map(async ({ invId }) => {
              const subUrl = `${rootUrl}/invoices/${encodeURIComponent(invId)}`;
              try {
                const r = await fetchWithTimeout(subUrl, { method: 'GET' }, 4500);
                if (!r) return { invId, ok: false, status: 503, data: null };
                if (r.status === 404) return { invId, ok: true, status: 404, data: null };
                if (!r.ok) return { invId, ok: false, status: r.status || 503, data: null };
                const docJson = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
                const parsed = (docJson && docJson.fields && typeof docJson.fields === 'object')
                  ? { id: invId, ...firestoreValueToJson({ mapValue: { fields: docJson.fields } }) }
                  : null;
                return { invId, ok: true, status: 200, data: parsed };
              } catch (_) {
                return { invId, ok: false, status: 503, data: null };
              }
            })
          );
          const firstFail = results.find(r => !r.ok);
          const list = results.filter(r => r.ok && r.data).map(r => r.data);
          const verifiedIds = new Set(results.filter(r => r.ok).map(r => r.invId));
          return {
            ok: !firstFail,
            status: firstFail ? firstFail.status : 200,
            has429: results.some(r => !r.ok && r.status === 429),
            list,
            verifiedIds
          };
        }
        // Bulk history upload (> 5): fetch top-50 via :runQuery (fallback GET /invoices?pageSize=50)
        // plus chunked targeted GETs for ALL incoming VOID/edited invoices outside top-50 (capped at 50 per batch).
        try {
          let list = [];
          let rqSucceeded = false;
          const rqRes = await fetchWithTimeout(`${rootUrl}:runQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              structuredQuery: {
                from: [{ collectionId: 'invoices' }],
                orderBy: [{ field: { fieldPath: 'created_at' }, direction: 'DESCENDING' }],
                limit: MAX_ROOT_HISTORY_COUNT
              }
            })
          }, 5000).catch(() => null);
          if (rqRes && rqRes.status === 429) {
            return { ok: false, status: 429, has429: true, list: [], verifiedIds: new Set() };
          }
          if (rqRes && rqRes.ok && typeof rqRes.json === 'function') {
            const rows = await rqRes.json().catch(() => null);
            if (Array.isArray(rows)) {
              list = rows
                .filter(r => r && r.document && r.document.fields)
                .map(r => {
                  const docId = r.document.name ? r.document.name.split('/').pop() : '';
                  return { id: docId, ...firestoreValueToJson({ mapValue: { fields: r.document.fields } }) };
                });
              rqSucceeded = true;
            }
          }
          if (!rqSucceeded || list.length === 0) {
            const listRes = await fetchWithTimeout(`${rootUrl}/invoices?pageSize=${MAX_ROOT_HISTORY_COUNT}`, { method: 'GET' }, 5000);
            if (!listRes) return { ok: false, status: 503, has429: false, list: [], verifiedIds: new Set() };
            if (listRes.status === 429) return { ok: false, status: 429, has429: true, list: [], verifiedIds: new Set() };
            if (listRes.status !== 404 && !listRes.ok) {
              return { ok: false, status: listRes.status || 503, has429: false, list: [], verifiedIds: new Set() };
            }
            if (listRes.ok && typeof listRes.json === 'function') {
              const data = await listRes.json().catch(() => null);
              if (Array.isArray(data?.documents)) {
                list = data.documents
                  .filter(d => d && d.fields)
                  .map(d => {
                    const docId = d.name ? d.name.split('/').pop() : '';
                    return { id: docId, ...firestoreValueToJson({ mapValue: { fields: d.fields } }) };
                  });
              }
            }
          }
          const verifiedIds = new Set();
          for (const x of list) {
            const sid = sanitizeSafeInvoiceId(x?.id || '');
            const bsid = sanitizeSafeInvoiceId(x?.billNo || x?.bill_no || '');
            if (sid) verifiedIds.add(sid);
            if (bsid) verifiedIds.add(bsid);
          }
          const sensitiveMissing = distinctInvEntries.filter(({ invId, item }) => {
            if (verifiedIds.has(invId)) return false;
            const st = String(item?.status || '').trim().toUpperCase();
            return st === 'VOID' || st === 'CANCELLED' || item?.isVoided === true || item?.voided === true || Boolean(item?.void_audit) || Number(item?.editVersion || 0) > 0;
          });
          if (sensitiveMissing.length > 50) {
            return { ok: false, status: 400, invalidId: true, error: 'Too many uncached VOID/edited invoices in a single batch (max 50).', has429: false, list, verifiedIds };
          }
          for (let ci = 0; ci < sensitiveMissing.length; ci += 10) {
            const chunk = sensitiveMissing.slice(ci, ci + 10);
            const extraRes = await Promise.all(
              chunk.map(async ({ invId }) => {
                try {
                  const r = await fetchWithTimeout(`${rootUrl}/invoices/${encodeURIComponent(invId)}`, { method: 'GET' }, 4000);
                  if (!r) return { invId, ok: false, status: 503, data: null };
                  if (r.status === 404) return { invId, ok: true, status: 404, data: null };
                  if (!r.ok) return { invId, ok: false, status: r.status || 503, data: null };
                  const docJson = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
                  return {
                    invId,
                    ok: true,
                    status: 200,
                    data: (docJson && docJson.fields) ? { id: invId, ...firestoreValueToJson({ mapValue: { fields: docJson.fields } }) } : null
                  };
                } catch (_) {
                  return { invId, ok: false, status: 503, data: null };
                }
              })
            );
            const extraFail = extraRes.find(r => !r.ok);
            if (extraFail) {
              return { ok: false, status: extraFail.status, has429: extraRes.some(r => !r.ok && r.status === 429), list, verifiedIds };
            }
            for (const r of extraRes) {
              verifiedIds.add(r.invId);
              if (r.data) list.push(r.data);
            }
          }
          return { ok: true, status: 200, has429: false, list, verifiedIds };
        } catch (_) {
          return { ok: false, status: 503, has429: false, list: [], verifiedIds: new Set() };
        }
      })()
    : Promise.resolve({ ok: true, skipped: true, status: 200, has429: false, list: [], verifiedIds: new Set() });

  const kotsPreReadPromise = (retireRootDuplication && Array.isArray(payload.kots) && payload.kots.length > 0)
    ? (async () => {
        const safeKotIds = Array.from(new Set(
          payload.kots
            .map(k => _safeKotIdPre(k?.kot_id || k?.id || k?.kotId || ''))
            .filter(Boolean)
        ));
        if (safeKotIds.length === 0) return { ok: true, status: 200, has429: false, list: [] };
        if (safeKotIds.length <= 5) {
          const results = await Promise.all(
            safeKotIds.map(async (safeId) => {
              try {
                const r = await fetchWithTimeout(`${rootUrl}/kots/${encodeURIComponent(safeId)}`, { method: 'GET' }, 4000);
                if (!r) return { ok: false, status: 503, data: null };
                if (r.status === 404) return { ok: true, status: 404, data: null };
                if (!r.ok) return { ok: false, status: r.status || 503, data: null };
                const docJson = typeof r.json === 'function' ? await r.json().catch(() => null) : null;
                const parsed = (docJson && docJson.fields)
                  ? { id: safeId, kot_id: safeId, ...firestoreValueToJson({ mapValue: { fields: docJson.fields } }) }
                  : null;
                return { ok: true, status: 200, data: parsed };
              } catch (_) {
                return { ok: false, status: 503, data: null };
              }
            })
          );
          const firstFail = results.find(r => !r.ok);
          return {
            ok: !firstFail,
            status: firstFail ? firstFail.status : 200,
            has429: results.some(r => !r.ok && r.status === 429),
            list: results.filter(r => r.ok && r.data).map(r => r.data)
          };
        }
        // Bulk KOT upload (> 5): on warm container use RAM cache (0 Firestore reads); on cold container fetch top-50 /kots
        const memWarmKots = serverStoreMemoryCache.get(code)?.kots;
        if (Array.isArray(memWarmKots) && memWarmKots.length > 0) {
          return { ok: true, skipped: true, status: 200, has429: false, list: [] };
        }
        try {
          const rqRes = await fetchWithTimeout(`${rootUrl}:runQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              structuredQuery: {
                from: [{ collectionId: 'kots' }],
                orderBy: [{ field: { fieldPath: 'updatedAt' }, direction: 'DESCENDING' }],
                limit: 50
              }
            })
          }, 4500).catch(() => null);
          if (rqRes && rqRes.status === 429) {
            return { ok: false, status: 429, has429: true, list: [] };
          }
          if (rqRes && rqRes.ok && typeof rqRes.json === 'function') {
            const rows = await rqRes.json().catch(() => null);
            if (Array.isArray(rows)) {
              const docs = rows
                .filter(r => r && r.document && r.document.fields)
                .map(r => {
                  const kId = r.document.name ? r.document.name.split('/').pop() : '';
                  const parsed = firestoreValueToJson({ mapValue: { fields: r.document.fields } });
                  return { id: kId, kot_id: parsed?.kot_id || kId, ...parsed };
                });
              if (docs.length > 0) return { ok: true, status: 200, has429: false, list: docs };
            }
          }
          const r = await fetchWithTimeout(`${rootUrl}/kots?pageSize=50`, { method: 'GET' }, 4500);
          if (r && r.status === 404) return { ok: true, status: 404, has429: false, list: [] };
          if (r && r.ok && typeof r.json === 'function') {
            const data = await r.json().catch(() => null);
            const list = Array.isArray(data?.documents)
              ? data.documents
                  .filter(d => d && d.fields)
                  .map(d => {
                    const kId = d.name ? d.name.split('/').pop() : '';
                    const parsed = firestoreValueToJson({ mapValue: { fields: d.fields } });
                    return { id: kId, kot_id: parsed?.kot_id || kId, ...parsed };
                  })
              : [];
            return { ok: true, status: 200, has429: false, list };
          }
          return { ok: false, status: r?.status || 503, has429: r?.status === 429, list: [] };
        } catch (_) {
          return { ok: false, status: 503, has429: false, list: [] };
        }
      })()
    : Promise.resolve({ ok: true, skipped: true, status: 200, has429: false, list: [] });

  const [rootReadRes, cachedStore, existingStockDoc, existingAuthSecretsRes, tablesPreRes, invoicesPreRes, kotsPreRes] = await Promise.all([
    rootReadPromise,
    getStoreStateFromPersistentCache(code),
    stockReadPromise,
    authSecretsReadPromise,
    tablesPreReadPromise,
    invoicesPreReadPromise,
    kotsPreReadPromise
  ]);
  const existingAuthSecretsDoc = existingAuthSecretsRes?.doc || null;
  const authSecretsReadOk = Boolean(existingAuthSecretsRes?.ok);
  existingRootFields = rootReadRes.fields;
  rootReadSucceeded = rootReadRes.ok;

  // Reject invalid invoiceId traversal payloads immediately (400) before any merge or write!
  if (invoicesPreRes?.invalidId) {
    return {
      success: false,
      status: 400,
      storeCode: code,
      error: invoicesPreRes.error || 'Invalid invoice ID in history payload.'
    };
  }

  // Fail closed on transient non-429 pre-write /tables or /invoices GET failures when retireRootDuplication is active
  // so stale/cold containers can NEVER blindly overwrite live table state or bypass settled-bill VOID/edit RBAC!
  let preRead429Error = false;
  if (retireRootDuplication && !cachedStore?._quotaFallbackActive) {
    if (!tablesPreRes.ok) {
      if (tablesPreRes.has429) {
        preRead429Error = true;
      } else {
        return {
          success: false,
          status: 503,
          retryable: true,
          storeCode: code,
          error: 'Table state temporarily unavailable. Please retry.'
        };
      }
    }
    if (!invoicesPreRes.ok) {
      if (invoicesPreRes.has429) {
        preRead429Error = true;
      } else {
        return {
          success: false,
          status: 503,
          retryable: true,
          storeCode: code,
          error: 'Invoice baseline temporarily unavailable. Please retry.'
        };
      }
    }
    if (!kotsPreRes.ok && kotsPreRes.has429) {
      preRead429Error = true;
    }
  }

  // Owner email immutability guard (mirrors firestore.rules preservesOwnerEmailOnUpdate):
  // Once a store has an ownerEmail (root OR legacy profile.ownerEmail), never let a sync payload overwrite it
  // to a different email, and fail closed when rootRead failed without a verified cached ownerEmail.
  const existingRootProfileObj = existingRootFields?.profile ? firestoreValueToJson(existingRootFields.profile) : null;
  const existingOwnerEmail = String(
    (existingRootFields?.ownerEmail ? firestoreValueToJson(existingRootFields.ownerEmail) : '') ||
    (existingRootProfileObj?.ownerEmail || '') ||
    (cachedStore?.ownerEmail || '') ||
    (cachedStore?.profile?.ownerEmail || '')
  ).trim().toLowerCase();
  const hasProfileOwnerEmailField = Boolean(
    payload.profile &&
    typeof payload.profile === 'object' &&
    Object.prototype.hasOwnProperty.call(payload.profile, 'ownerEmail')
  );
  if (hasProfileOwnerEmailField && !existingOwnerEmail && !rootReadSucceeded) {
    return {
      success: false,
      status: 503,
      retryable: true,
      storeCode: code,
      error: 'Unable to verify store ownership before updating profile. Please retry.'
    };
  }
  const safeOwnerEmail = existingOwnerEmail || (rootReadSucceeded ? resolvedOwnerEmail : '');
  const shouldPatchOwnerEmail = Boolean(
    wantsOwnerEmailPatch &&
    safeOwnerEmail &&
    (hasProfileOrMediaPayload || (!existingOwnerEmail && rootReadSucceeded))
  );
  if (shouldPatchOwnerEmail) {
    fieldsToPatch.ownerEmail = safeOwnerEmail;
  }

  // Safe Profile & Identity Handling: Defensively merge with existing Firestore and cached profile
  // Invariant: upiId, showQr, logo, name, phone, address are NEVER lost or overwritten by partial updates
  if (payload.profile && typeof payload.profile === 'object') {
    const existingProfile = (existingRootFields?.profile ? firestoreValueToJson(existingRootFields.profile) : null) ||
                            (cachedStore?.profile && typeof cachedStore.profile === 'object' ? cachedStore.profile : null) ||
                            {};
    const mergedProfile = { ...existingProfile, ...payload.profile };
    // Defensively preserve logo and upiId if omitted or blank in incoming partial profile,
    // unless caller explicitly sends clearLogo: true or clearUpiId: true.
    if (payload.profile.clearLogo === true) {
      mergedProfile.logo = '';
      mergedProfile.clearLogo = true;
    } else if (payload.profile.logo) {
      mergedProfile.clearLogo = false;
    } else if (existingProfile.logo) {
      mergedProfile.logo = existingProfile.logo;
    }
    if (payload.profile.clearUpiId === true) {
      mergedProfile.upiId = '';
      mergedProfile.clearUpiId = true;
    } else if (payload.profile.upiId) {
      mergedProfile.upiId = _sanitizeUpiVpa(payload.profile.upiId, existingProfile.upiId || '');
      mergedProfile.clearUpiId = false;
    } else if (existingProfile.upiId) {
      mergedProfile.upiId = existingProfile.upiId;
    }
    if (payload.profile.showQr === undefined && existingProfile.showQr !== undefined) {
      mergedProfile.showQr = existingProfile.showQr;
    }
    const normalizedIncomingQrMode = _normalizeQrModeOrNull(payload.profile.qrMode);
    const normalizedExistingQrMode = _normalizeQrModeOrNull(existingProfile.qrMode);
    if (normalizedIncomingQrMode) {
      mergedProfile.qrMode = normalizedIncomingQrMode;
    } else if (normalizedExistingQrMode) {
      mergedProfile.qrMode = normalizedExistingQrMode;
    } else {
      delete mergedProfile.qrMode;
    }
    if (!payload.profile.name && existingProfile.name) {
      mergedProfile.name = existingProfile.name;
    }
    if (safeOwnerEmail) {
      mergedProfile.ownerEmail = safeOwnerEmail;
    }
    fieldsToPatch.profile = mergedProfile;
    if (mergedProfile.name) {
      fieldsToPatch.name = mergedProfile.name;
    }
  } else if (payload.logo || payload.upiId || payload.showQr !== undefined) {
    const existingProfile = (existingRootFields?.profile ? firestoreValueToJson(existingRootFields.profile) : null) ||
                            (cachedStore?.profile && typeof cachedStore.profile === 'object' ? cachedStore.profile : null) ||
                            {};
    const mergedProfile = { ...existingProfile };
    if (payload.logo) mergedProfile.logo = payload.logo;
    if (payload.upiId) mergedProfile.upiId = payload.upiId;
    if (payload.showQr !== undefined) mergedProfile.showQr = Boolean(payload.showQr);
    fieldsToPatch.profile = mergedProfile;
  }
  let finalStaffArray = payload.staff;
  const existingStaffRaw = existingRootFields?.staff?.arrayValue?.values || [];
  const existingStaff = (cachedStore?._quotaFallbackActive && Array.isArray(cachedStore.staff))
    ? cachedStore.staff
    : existingStaffRaw.map(v => firestoreValueToJson(v)).filter(Boolean);

  if (Array.isArray(payload.staff)) {
    if (needsStaffMerge && existingStaff.length > 0) {
      const staffMap = new Map();
      existingStaff.forEach(s => {
        const sid = String(s?.id || s?.staffId || '').trim();
        if (sid && !deletedStaffIdSet.has(sid)) staffMap.set(sid, s);
      });
      payload.staff.forEach(s => {
        const sid = String(s?.id || s?.staffId || '').trim();
        if (sid && !deletedStaffIdSet.has(sid)) staffMap.set(sid, s);
      });
      finalStaffArray = Array.from(staffMap.values());
    } else if (deletedStaffIdSet.size > 0) {
      finalStaffArray = payload.staff.filter(s => {
        const sid = String(s?.id || s?.staffId || '').trim();
        return !sid || !deletedStaffIdSet.has(sid);
      });
    }
    fieldsToPatch.staff = finalStaffArray;
  }

  // Isolate PIN/OTP secrets into backend-only private/auth_secrets and strip credentials
  // from root /shops/{code} and /staff/{id} Firestore payloads before writing.
  const existingCloudAuthSecretsRaw = existingAuthSecretsDoc?.fields
    ? firestoreValueToJson({ mapValue: { fields: existingAuthSecretsDoc.fields } })
    : null;
  const existingCloudAuthSecretsProfile = _extractProfileAuthSecrets(existingCloudAuthSecretsRaw?.profile);
  const existingCloudAuthSecretsStaff = {};
  if (existingCloudAuthSecretsRaw?.staff && typeof existingCloudAuthSecretsRaw.staff === 'object') {
    for (const [k, v] of Object.entries(existingCloudAuthSecretsRaw.staff)) {
      if (!isSafeObjectKey(k)) continue;
      const extracted = _extractStaffMemberAuthSecrets(v);
      if (Object.keys(extracted).length > 0) existingCloudAuthSecretsStaff[k] = extracted;
    }
  }
  const existingCloudAuthSecrets = (Object.keys(existingCloudAuthSecretsProfile).length > 0 || Object.keys(existingCloudAuthSecretsStaff).length > 0)
    ? { profile: existingCloudAuthSecretsProfile, staff: existingCloudAuthSecretsStaff }
    : null;
  const cachedAuthSecrets = (cachedStore?._authSecrets && typeof cachedStore._authSecrets === 'object') ? cachedStore._authSecrets : {};
  const existingRootProfile = existingRootFields?.profile ? firestoreValueToJson(existingRootFields.profile) : null;
  const legacyRootProfileSecrets = _extractProfileAuthSecrets(existingRootProfile);
  const legacyRootStaffSecrets = {};
  existingStaff.forEach(es => {
    const esId = String(es?.id || es?.staffId || '').trim();
    if (!esId) return;
    const sec = _extractStaffMemberAuthSecrets(es);
    if (Object.keys(sec).length > 0) legacyRootStaffSecrets[esId] = sec;
  });

  const mergedProfileSecrets = {
    ...legacyRootProfileSecrets,
    ...(cachedAuthSecrets.profile || {}),
    ...existingCloudAuthSecretsProfile,
    ...(fieldsToPatch.profile ? _extractProfileAuthSecrets(fieldsToPatch.profile) : {})
  };
  const mergedStaffSecrets = {
    ...legacyRootStaffSecrets,
    ...(cachedAuthSecrets.staff || {}),
    ...existingCloudAuthSecretsStaff
  };
  if (Array.isArray(finalStaffArray)) {
    for (const s of finalStaffArray) {
      if (!s || typeof s !== 'object') continue;
      const sId = String(s.id ?? s.staffId ?? '').trim();
      if (!sId || deletedStaffIdSet.has(sId)) continue;
      const prevRec = (mergedStaffSecrets[sId] && typeof mergedStaffSecrets[sId] === 'object') ? { ...mergedStaffSecrets[sId] } : {};
      const incomingSec = _extractStaffMemberAuthSecrets(s);
      const nextRec = { ...prevRec, ...incomingSec };
      if (s.otpConsumed === true || s.otpHash === null) {
        delete nextRec.initialOtp;
        delete nextRec.otp;
        delete nextRec.otpHash;
        delete nextRec.otpFailedAttempts;
      }
      if (Object.keys(nextRec).length > 0) {
        mergedStaffSecrets[sId] = nextRec;
      }
    }
  }
  for (const delId of deletedStaffIdSet) {
    delete mergedStaffSecrets[delId];
  }
  const existingRootDeletedStaff = existingRootFields?.deletedStaffIds ? firestoreValueToJson(existingRootFields.deletedStaffIds) : [];
  if (Array.isArray(existingRootDeletedStaff)) {
    for (const delId of existingRootDeletedStaff) {
      const cleanDel = String(delId || '').trim();
      if (cleanDel) delete mergedStaffSecrets[cleanDel];
    }
  }
  if (Array.isArray(cachedStore?.deletedStaffIds)) {
    for (const delId of cachedStore.deletedStaffIds) {
      const cleanDel = String(delId || '').trim();
      if (cleanDel) delete mergedStaffSecrets[cleanDel];
    }
  }
  if (payload.replaceStaff === true && Array.isArray(finalStaffArray)) {
    const activeFinalStaffIds = new Set(
      finalStaffArray
        .map(s => String(s?.id ?? s?.staffId ?? '').trim())
        .filter(Boolean)
    );
    for (const secKey of Object.keys(mergedStaffSecrets)) {
      if (!activeFinalStaffIds.has(secKey)) delete mergedStaffSecrets[secKey];
    }
  }
  const hasAuthSecretsData = Object.keys(mergedProfileSecrets).length > 0 || Object.keys(mergedStaffSecrets).length > 0;
  const resolvedAuthSecrets = hasAuthSecretsData
    ? { profile: mergedProfileSecrets, staff: mergedStaffSecrets }
    : null;

  if (fieldsToPatch.profile && typeof fieldsToPatch.profile === 'object') {
    const hasSecretAdminPin = Boolean(
      String(mergedProfileSecrets.adminPinHash || '').trim() ||
      String(mergedProfileSecrets.adminSaltedPinHash || '').trim() ||
      String(mergedProfileSecrets.adminPin || '').trim()
    );
    const strippedProfile = _stripProfileCredentials(fieldsToPatch.profile);
    if (hasSecretAdminPin) strippedProfile.hasCustomAdminPin = true;
    fieldsToPatch.profile = strippedProfile;
  }
  if (Array.isArray(fieldsToPatch.staff)) {
    fieldsToPatch.staff = fieldsToPatch.staff.map(s => {
      const stripped = _stripStaffMemberCredentials(s);
      if (stripped && typeof stripped === 'object') {
        const sId = String(stripped.id ?? stripped.staffId ?? '').trim();
        const secRec = sId ? mergedStaffSecrets[sId] : null;
        if (secRec && (secRec.pin_hash || secRec.pinHash || secRec.hash || (secRec.pin !== undefined && secRec.pin !== null && String(secRec.pin).trim() !== ''))) {
          stripped.hasPin = true;
        }
      }
      return stripped;
    });
    finalStaffArray = fieldsToPatch.staff;
  }

  if (Array.isArray(payload.deletedStaffIds)) {
    fieldsToPatch.deletedStaffIds = Array.from(deletedStaffIdSet);
  } else if (deletedStaffIdSet.size > 0) {
    const existingDeletedStaff = (cachedStore?._quotaFallbackActive && Array.isArray(cachedStore.deletedStaffIds))
      ? cachedStore.deletedStaffIds
      : (existingRootFields?.deletedStaffIds ? firestoreValueToJson(existingRootFields.deletedStaffIds) : []);
    const combinedDeleted = new Set([
      ...(Array.isArray(existingDeletedStaff) ? existingDeletedStaff.map(id => String(id).trim()).filter(Boolean) : []),
      ...deletedStaffIdSet
    ]);
    fieldsToPatch.deletedStaffIds = Array.from(combinedDeleted);
  }

  const existingCloudMenuVer = Math.max(
    Number(cachedStore?.menuVersion || 0) || 0,
    Number(existingRootFields?.menuVersion ? firestoreValueToJson(existingRootFields.menuVersion) : 0) || 0
  );

  let incomingMenuVer = null;
  if (typeof payload.menuVersion === 'number' || typeof payload.menuVersion === 'string') {
    const v = Number(payload.menuVersion);
    if (Number.isSafeInteger(v) && v >= 0 && String(payload.menuVersion).trim() !== '') {
      incomingMenuVer = v;
    }
  }

  let resolvedMenuVersion = null;
  let staleMenuRejected = false;
  let isUnchangedMenuEcho = false;
  const existingCloudMenuCount = (() => {
    const rawCloudMenu = existingRootFields?.menu ? firestoreValueToJson(existingRootFields.menu) : cachedStore?.menu;
    return Array.isArray(rawCloudMenu) ? rawCloudMenu.length : null;
  })();
  const isMenuCatalogWrite = Array.isArray(payload.menu) ||
                             Array.isArray(payload.categories) ||
                             Array.isArray(payload.deletedMenuIds) ||
                             Array.isArray(payload.deletedMenuNames);
  const isStaleIncomingMenu = (existingCloudMenuVer > 0 && incomingMenuVer !== null && incomingMenuVer < existingCloudMenuVer);
  const isUnversionedOverwritingVersioned = (existingCloudMenuVer > 0 && incomingMenuVer === null && isMenuCatalogWrite);

  if (isStaleIncomingMenu || isUnversionedOverwritingVersioned) {
    // REJECT STALE MENU REGRESSION: An offline device or outdated client attempted to overwrite
    // a newer cloud menu catalog (e.g. v99 or v0 attempting to overwrite v105).
    // Preserve existing cloud version and do NOT patch fieldsToPatch.menu or fieldsToPatch.categories.
    staleMenuRejected = true;
    resolvedMenuVersion = null; // Do NOT return cloud version as if client's write was applied
  } else if (isMenuCatalogWrite) {
    // Strictly monotonic server menuVersion: NEVER downgrade existing cloud version (e.g. 1.795e12 -> 6)
    // and prevent same-version (v+1 vs v+1) concurrent admin collisions across devices.
    const fallbackVer = existingCloudMenuVer > 0
      ? (existingCloudMenuVer + 1)
      : ((incomingMenuVer !== null && incomingMenuVer > 0) ? incomingMenuVer : 1);
    if (incomingMenuVer !== null && incomingMenuVer > existingCloudMenuVer) {
      resolvedMenuVersion = incomingMenuVer;
    } else {
      resolvedMenuVersion = fallbackVer;
    }
    fieldsToPatch.menuVersion = resolvedMenuVersion;

    const existingCloudMenu = (existingRootFields?.menu ? firestoreValueToJson(existingRootFields.menu) : null) ||
                              (Array.isArray(cachedStore?.menu) ? cachedStore.menu : null);
    const existingCloudCategories = (existingRootFields?.categories ? firestoreValueToJson(existingRootFields.categories) : null) ||
                                    (Array.isArray(cachedStore?.categories) ? cachedStore.categories : null);
    const existingDeletedIds = (existingRootFields?.deletedMenuIds ? firestoreValueToJson(existingRootFields.deletedMenuIds) : null) ||
                               (Array.isArray(cachedStore?.deletedMenuIds) ? cachedStore.deletedMenuIds : []);
    const existingDeletedNames = (existingRootFields?.deletedMenuNames ? firestoreValueToJson(existingRootFields.deletedMenuNames) : null) ||
                                 (Array.isArray(cachedStore?.deletedMenuNames) ? cachedStore.deletedMenuNames : []);
    const combinedDelIdsRaw = Array.from(new Set([
      ...(Array.isArray(existingDeletedIds) ? existingDeletedIds : []),
      ...(Array.isArray(payload.deletedMenuIds) ? payload.deletedMenuIds : [])
    ].map(id => String(id).trim()).filter(Boolean)));
    const combinedDelNamesRaw = Array.from(new Set([
      ...(Array.isArray(existingDeletedNames) ? existingDeletedNames : []),
      ...(Array.isArray(payload.deletedMenuNames) ? payload.deletedMenuNames : [])
    ].map(n => String(n).trim().toLowerCase()).filter(Boolean)));

    const activeMenuIds = new Set(
      (Array.isArray(payload.menu) ? payload.menu : [])
        .filter(m => m && !m.isDeleted && m.isAvailable !== false && m.id !== undefined)
        .filter(m => !(incomingMenuVer === existingCloudMenuVer && !Array.isArray(existingCloudMenu)))
        .map(m => String(m.id).trim())
    );
    const isSameVerConcurrent = (
      incomingMenuVer !== null &&
      incomingMenuVer === existingCloudMenuVer &&
      Array.isArray(existingCloudMenu) &&
      existingCloudMenu.length > 0 &&
      payload.replaceMenu !== true
    );
    // On same-version concurrent edits, keep existing cloud tombstones intact so stale concurrent copies cannot resurrect deleted items
    const mergeDeletedIds = isSameVerConcurrent ? combinedDelIdsRaw : (Array.isArray(payload.deletedMenuIds) ? payload.deletedMenuIds : []);
    const mergeDeletedNames = isSameVerConcurrent ? combinedDelNamesRaw : (Array.isArray(payload.deletedMenuNames) ? payload.deletedMenuNames : []);

    const unchangedMenuIdSet = new Set();
    if (Array.isArray(payload.menu)) {
      for (const rawInItem of payload.menu) {
        if (rawInItem && rawInItem._stockUnchanged === true && rawInItem.id !== undefined && rawInItem.id !== null) {
          unchangedMenuIdSet.add(String(rawInItem.id).trim());
        }
      }
      if (isSameVerConcurrent) {
        fieldsToPatch.menu = mergeMenuItems(existingCloudMenu, payload.menu, mergeDeletedIds, mergeDeletedNames);
      } else {
        fieldsToPatch.menu = payload.menu;
      }
      if (Array.isArray(fieldsToPatch.menu)) {
        const docLevelsForMenu = existingStockDoc?.fields?.levels ? firestoreValueToJson(existingStockDoc.fields.levels) : null;
        const docTsForMenu = existingStockDoc?.fields?.itemTimestamps ? firestoreValueToJson(existingStockDoc.fields.itemTimestamps) : null;
        const docUpdatedForMenuStr = existingStockDoc?.fields?.updatedAt ? firestoreValueToJson(existingStockDoc.fields.updatedAt) : '';
        const docFallbackTsForMenu = docUpdatedForMenuStr ? (Date.parse(docUpdatedForMenuStr) || 0) : 0;
        const existingById = new Map();
        (Array.isArray(existingCloudMenu) ? existingCloudMenu : []).forEach(em => {
          if (em && em.id !== undefined && em.id !== null) existingById.set(String(em.id).trim(), em);
        });
        const maxFutureTs = Date.now() + 60000;
        fieldsToPatch.menu = fieldsToPatch.menu.map(rawM => {
          if (!rawM || typeof rawM !== 'object') return rawM;
          const mCopy = { ...rawM };
          const wasUnchangedFlag = mCopy._stockUnchanged === true;
          delete mCopy._stockUnchanged;
          if (typeof mCopy.updatedAt === 'number' && mCopy.updatedAt > maxFutureTs) mCopy.updatedAt = maxFutureTs;
          const curStockTsRaw = _parsePositiveTs(mCopy.stockUpdatedAt);
          if (curStockTsRaw !== null && curStockTsRaw > maxFutureTs) mCopy.stockUpdatedAt = maxFutureTs;
          if (mCopy.trackStock === true && mCopy.id !== undefined) {
            const idKey = String(mCopy.id).trim();
            const explicitlyModified = normalizedStockModSet ? normalizedStockModSet.has(idKey) : !wasUnchangedFlag;
            if (!explicitlyModified && !FORBIDDEN_STOCK_KEYS.has(idKey)) {
              const docQty = _hasOwn(docLevelsForMenu, idKey) ? _parseNonNegativeFiniteQty(docLevelsForMenu[idKey]) : null;
              const rawDocTs = _hasOwn(docTsForMenu, idKey) ? _parsePositiveTs(docTsForMenu[idKey]) : null;
              const docTs = rawDocTs !== null ? rawDocTs : (docFallbackTsForMenu > 0 ? docFallbackTsForMenu : 0);
              const cacheEntry = _hasOwn(cachedStore?._stockLevels, idKey) ? cachedStore._stockLevels[idKey] : null;
              const cacheQty = cacheEntry ? _parseNonNegativeFiniteQty(cacheEntry.qty) : null;
              const cacheTs = cacheEntry ? (_parsePositiveTs(cacheEntry.updatedAt) || 0) : 0;
              const exItem = existingById.get(idKey);
              const exQty = _resolveItemStockQty(exItem);
              const exStockTs = exItem ? (_parsePositiveTs(exItem.stockUpdatedAt) || 0) : 0;
              const candidates = [];
              if (docQty !== null) candidates.push({ qty: docQty, ts: docTs, rank: 3 });
              if (cacheQty !== null) candidates.push({ qty: cacheQty, ts: cacheTs, rank: 2 });
              if (exQty !== null) candidates.push({ qty: exQty, ts: exStockTs, rank: 1 });
              candidates.sort((a, b) => (b.ts - a.ts) || (b.rank - a.rank));
              if (candidates.length > 0) {
                mCopy.stockQty = candidates[0].qty;
                mCopy.stock = candidates[0].qty;
                if (candidates[0].ts > 0) mCopy.stockUpdatedAt = candidates[0].ts;
              }
            }
          }
          return mCopy;
        });
      }
    }
    if (Array.isArray(payload.deletedMenuIds) || (isSameVerConcurrent && combinedDelIdsRaw.length > 0)) {
      const mergedMenuForTombstone = Array.isArray(fieldsToPatch.menu) ? fieldsToPatch.menu : (Array.isArray(payload.menu) ? payload.menu : []);
      const finalActiveIds = new Set(
        mergedMenuForTombstone
          .filter(m => m && !m.isDeleted && m.isAvailable !== false && m.id !== undefined)
          .map(m => String(m.id).trim())
      );
      const sourceDelIds = isSameVerConcurrent ? combinedDelIdsRaw : payload.deletedMenuIds;
      fieldsToPatch.deletedMenuIds = sourceDelIds.filter(id => !finalActiveIds.has(String(id).trim()));
    }
    if (Array.isArray(payload.deletedMenuNames) || (isSameVerConcurrent && combinedDelNamesRaw.length > 0)) {
      const mergedMenuForTombstone = Array.isArray(fieldsToPatch.menu) ? fieldsToPatch.menu : (Array.isArray(payload.menu) ? payload.menu : []);
      const finalActiveNames = new Set(
        mergedMenuForTombstone
          .filter(m => m && !m.isDeleted && m.isAvailable !== false && m.name)
          .map(m => String(m.name).trim().toLowerCase())
      );
      const sourceDelNames = isSameVerConcurrent ? combinedDelNamesRaw : payload.deletedMenuNames;
      fieldsToPatch.deletedMenuNames = sourceDelNames.filter(n => !finalActiveNames.has(String(n).trim().toLowerCase()));
    }
    if (Array.isArray(payload.categories)) fieldsToPatch.categories = payload.categories;
    // Cost Guard: On same-version reload echoes where merged menu/categories/tombstones are strictly identical
    // to existing cloud state, keep existingCloudMenuVer instead of triggering a spurious +1 version bump.
    if (isSameVerConcurrent && existingCloudMenuVer > 0) {
      const _catalogFp = (menuArr, catsArr, delIdsArr, delNamesArr) => JSON.stringify({
        menu: Array.isArray(menuArr) ? menuArr.map(m => {
          if (!m || typeof m !== 'object') return m;
          const { _stockUnchanged, stockUpdatedAt, ...rest } = m;
          return rest;
        }) : null,
        categories: Array.isArray(catsArr) ? catsArr : null,
        deletedMenuIds: Array.isArray(delIdsArr) ? [...delIdsArr].map(id => String(id).trim()).filter(Boolean).sort() : [],
        deletedMenuNames: Array.isArray(delNamesArr) ? [...delNamesArr].map(n => String(n).trim().toLowerCase()).filter(Boolean).sort() : []
      });
      const prevFp = _catalogFp(existingCloudMenu, existingCloudCategories, existingDeletedIds, existingDeletedNames);
      const nextFp = _catalogFp(
        Array.isArray(fieldsToPatch.menu) ? fieldsToPatch.menu : existingCloudMenu,
        Array.isArray(fieldsToPatch.categories) ? fieldsToPatch.categories : existingCloudCategories,
        Array.isArray(fieldsToPatch.deletedMenuIds) ? fieldsToPatch.deletedMenuIds : existingDeletedIds,
        Array.isArray(fieldsToPatch.deletedMenuNames) ? fieldsToPatch.deletedMenuNames : existingDeletedNames
      );
      if (prevFp === nextFp) {
        resolvedMenuVersion = existingCloudMenuVer;
        fieldsToPatch.menuVersion = existingCloudMenuVer;
        isUnchangedMenuEcho = true;
      }
    }
  } else if (incomingMenuVer !== null) {
    resolvedMenuVersion = Math.max(existingCloudMenuVer, incomingMenuVer);
    fieldsToPatch.menuVersion = resolvedMenuVersion;
    if (existingCloudMenuVer > 0 && resolvedMenuVersion === existingCloudMenuVer) {
      isUnchangedMenuEcho = true;
    }
  }

  // Keep profile.menuVersion aligned with authoritative root/cloud menuVersion so profile metadata never drifts behind
  const authoritativeMenuVerForProfile = Math.max(
    Number(resolvedMenuVersion || 0) || 0,
    Number(existingCloudMenuVer || 0) || 0
  );
  if (fieldsToPatch.profile && typeof fieldsToPatch.profile === 'object' && authoritativeMenuVerForProfile > 0) {
    const currentProfileVer = Number(fieldsToPatch.profile.menuVersion || 0) || 0;
    if (currentProfileVer < authoritativeMenuVerForProfile) {
      fieldsToPatch.profile = { ...fieldsToPatch.profile, menuVersion: authoritativeMenuVerForProfile };
    }
  }

  let mergedTables = null;
  let existingTablesBeforeMerge = null;
  let usePerTableDotMask = false;
  let perTableMaskKeys = [];
  if (hasTablesPayload) {
    const incomingTableKeys = Object.keys(payload.tables).filter(
      k => isSafeTableId(k) && payload.tables[k] !== undefined && payload.tables[k] !== null && !Array.isArray(payload.tables[k])
    );
    const allKeysDotSafe = incomingTableKeys.length > 0 && incomingTableKeys.every(k => /^[A-Za-z0-9_]+$/.test(k));

    if (retireRootDuplication && incomingTableKeys.length > 0) {
      // FinOps Phase 3A: Merge strictly against authoritative /tables subcollection baseline (or quotaFallback cache).
      // Do NOT duplicate tables onto the root /shops/{storeCode} document!
      const existingTablesRaw = (cachedStore?._quotaFallbackActive && cachedStore.tables)
        ? cachedStore.tables
        : ((tablesPreRes && tablesPreRes.map && typeof tablesPreRes.map === 'object') ? tablesPreRes.map : (cachedStore?.tables || {}));
      existingTablesBeforeMerge = (existingTablesRaw && typeof existingTablesRaw === 'object' && !Array.isArray(existingTablesRaw))
        ? existingTablesRaw
        : {};
      mergedTables = {};
      const canSettleBillsOpt = options.canSettleBills !== false;
      for (const tId of incomingTableKeys) {
        const tData = payload.tables[tId];
        const existingTbl = Object.prototype.hasOwnProperty.call(existingTablesBeforeMerge, tId)
          ? _pinTableId(existingTablesBeforeMerge[tId], tId)
          : null;
        mergedTables[tId] = (tData && typeof tData === 'object')
          ? mergeTableEntry(existingTbl, tData, { canSettleBills: canSettleBillsOpt, tableId: tId })
          : tData;
      }
      if (!payload.replaceTables && !cachedStore?._quotaFallbackActive && incomingTableKeys.length <= 5) {
        usePerTableDotMask = true;
        perTableMaskKeys = incomingTableKeys;
      }
    } else {
      const hasAuthoritativeExistingTables = rootReadSucceeded || Boolean(cachedStore?.tables && typeof cachedStore.tables === 'object' && Object.keys(cachedStore.tables).length > 0);
      if (!payload.replaceTables && !hasAuthoritativeExistingTables && allKeysDotSafe) {
        // Cold-container safety: GET rootUrl failed & no warm cache exists.
        // Fetch targeted /tables/{tId} subdocs (when <= 5 keys) so LWW & session guards still run,
        // and ALWAYS normalize via mergeTableEntry before patching per-table dot-paths.
        const subdocExistingMap = {};
        if (incomingTableKeys.length <= 5) {
          const subdocResults = await Promise.allSettled(
            incomingTableKeys.map(async (tId) => {
              const subUrl = `${base}/${collection}/${encodeURIComponent(code)}/tables/${encodeURIComponent(tId)}`;
              const subRes = await fetchWithTimeout(subUrl, { method: 'GET' }, 4000);
              if (subRes && subRes.ok) {
                const subJson = await subRes.json();
                if (subJson && subJson.fields && typeof subJson.fields === 'object') {
                  return { tId, data: firestoreValueToJson({ mapValue: { fields: subJson.fields } }) };
                }
              } else if (subRes && subRes.status !== 404) {
                console.warn(`[SYNC REST] Cold-container /tables/${tId} fallback GET returned HTTP ${subRes.status}`);
              }
              return { tId, data: null };
            })
          );
          for (const r of subdocResults) {
            if (r.status === 'fulfilled' && r.value && r.value.data) {
              subdocExistingMap[r.value.tId] = r.value.data;
            } else if (r.status === 'rejected') {
              console.warn('[SYNC REST] Cold-container /tables subdoc fallback GET error:', r.reason?.message || r.reason);
            }
          }
        }
        mergedTables = {};
        const canSettleBillsOpt = options.canSettleBills !== false;
        for (const tId of incomingTableKeys) {
          const tData = payload.tables[tId];
          mergedTables[tId] = (tData && typeof tData === 'object')
            ? mergeTableEntry(subdocExistingMap[tId] || null, tData, { canSettleBills: canSettleBillsOpt, tableId: tId })
            : tData;
        }
        usePerTableDotMask = true;
        perTableMaskKeys = incomingTableKeys;
        fieldsToPatch.tables = mergedTables;
      } else if (incomingTableKeys.length > 0) {
        const existingTablesRaw = (cachedStore?._quotaFallbackActive && cachedStore.tables)
          ? cachedStore.tables
          : (existingRootFields?.tables ? firestoreValueToJson(existingRootFields.tables) : (cachedStore?.tables || {}));
        existingTablesBeforeMerge = (existingTablesRaw && typeof existingTablesRaw === 'object' && !Array.isArray(existingTablesRaw))
          ? existingTablesRaw
          : {};
        mergedTables = {};
        if (existingTablesRaw && typeof existingTablesRaw === 'object' && !Array.isArray(existingTablesRaw)) {
          for (const [eKey, eVal] of Object.entries(existingTablesRaw)) {
            if (isSafeTableId(eKey)) mergedTables[eKey] = _pinTableId(eVal, eKey);
          }
        }
        const canSettleBillsOpt = options.canSettleBills !== false;
        for (const tId of incomingTableKeys) {
          const tData = payload.tables[tId];
          mergedTables[tId] = mergeTableEntry(mergedTables[tId], tData, { canSettleBills: canSettleBillsOpt, tableId: tId });
        }
        // P1 Concurrency: For targeted 1-5 table updates on warm containers (when not flushing quota fallback),
        // patch ONLY the touched table dot-paths so concurrent waiters on different tables never overwrite each other!
        if (!payload.replaceTables && !cachedStore?._quotaFallbackActive && allKeysDotSafe && incomingTableKeys.length <= 5) {
          const deltaTablesForPatch = {};
          for (const tId of incomingTableKeys) {
            deltaTablesForPatch[tId] = mergedTables[tId];
          }
          usePerTableDotMask = true;
          perTableMaskKeys = incomingTableKeys;
          fieldsToPatch.tables = deltaTablesForPatch;
        } else {
          fieldsToPatch.tables = mergedTables;
        }
      }
    }
  } else if (!retireRootDuplication && payload.tables && typeof payload.tables === 'object' && !Array.isArray(payload.tables) && payload.replaceTables) {
    fieldsToPatch.tables = {};
  }

  const _parseServerOrderTs = (o) => {
    const raw = o?.updatedAt ?? o?.editedAt ?? o?.settled_at ?? o?.created_at ?? o?.createdAt ?? o?.date;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '') {
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) return num;
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  };
  const _finiteEditVer = (o) => {
    const n = Number(o?.editVersion);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const _isServerOrderVoid = (o) => {
    if (!o) return false;
    const st = String(o.status || '').trim().toUpperCase();
    return st === 'VOID' || st === 'CANCELLED' || o.isVoided === true || o.voided === true || Boolean(o.void_audit);
  };
  const _extractSafeWhatsappMetadata = (existing, incoming, { allowOverwrite = false } = {}) => {
    if (!incoming || typeof incoming !== 'object') return null;
    if (_isServerOrderVoid(existing)) return null;
    const patch = {};
    let changed = false;
    const maxAllowedTs = Date.now() + 86400000;
    const incSharedAt = Number(incoming.whatsappSharedAt);
    const exSharedAt = Number(existing?.whatsappSharedAt || 0);
    const hasNewerShare = Number.isFinite(incSharedAt) && incSharedAt > exSharedAt && incSharedAt <= maxAllowedTs;

    if (typeof incoming.customerPhone === 'string' && incoming.customerPhone.trim()) {
      const digits = incoming.customerPhone.replace(/\D/g, '');
      const existingDigits = String(existing?.customerPhone || '').replace(/\D/g, '');
      const canSetPhone = !existingDigits || (allowOverwrite && hasNewerShare);
      if (digits.length >= 10 && digits.length <= 15 && digits !== existingDigits && canSetPhone) {
        patch.customerPhone = digits;
        changed = true;
      }
    }
    if (hasNewerShare) {
      patch.whatsappSharedAt = incSharedAt;
      changed = true;
    }
    const incCount = Number(incoming.whatsappShareCount);
    const exCount = Number(existing?.whatsappShareCount || 0);
    if (Number.isFinite(incCount) && incCount > exCount && incCount <= 10000) {
      patch.whatsappShareCount = Math.floor(incCount);
      changed = true;
    }
    return changed ? patch : null;
  };
  // Baseline merge combines existing Firestore root history + server persistent cache without RBAC downgrade
  const _mergeBaselineOrderEntry = (existing, incoming) => {
    if (!existing) return incoming;
    if (!incoming) return existing;
    const incomingVoid = _isServerOrderVoid(incoming);
    const existingVoid = _isServerOrderVoid(existing);
    if (incomingVoid && !existingVoid) return incoming;
    if (existingVoid && !incomingVoid) return existing;
    const incVer = _finiteEditVer(incoming);
    const exVer = _finiteEditVer(existing);
    let winner;
    let loser;
    if (incVer !== exVer) {
      winner = incVer > exVer ? incoming : existing;
      loser = incVer > exVer ? existing : incoming;
    } else {
      const takeIncoming = _parseServerOrderTs(incoming) > _parseServerOrderTs(existing);
      winner = takeIncoming ? incoming : existing;
      loser = takeIncoming ? existing : incoming;
    }
    // Only backfill missing phone or newer share timestamps from loser — never overwrite newer winner phone
    const waPatch = _extractSafeWhatsappMetadata(winner, loser, { allowOverwrite: false });
    return waPatch ? { ...winner, ...waPatch } : winner;
  };
  let unauthorizedOrderMutationAttempted = false;
  const canVoidOnly = payload.allowVoidOnly === true;
  const verifiedEditorRole = typeof payload.verifiedEditorRole === 'string' && payload.verifiedEditorRole.trim()
    ? payload.verifiedEditorRole.trim().slice(0, 32)
    : '';
  const _isValidEditedOrderFinancials = (ord) => {
    if (!ord || typeof ord !== 'object') return false;
    if (ord.rawItems !== undefined) {
      if (!Array.isArray(ord.rawItems) || ord.rawItems.length === 0) return false;
      for (const it of ord.rawItems) {
        if (!it || typeof it !== 'object') return false;
        const q = Number(it.qty ?? it.quantity);
        const p = Number(it.price ?? it.rate ?? it.unitPrice ?? 0);
        if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(p) || p < 0) return false;
      }
    }
    if (ord.amount !== undefined) {
      if (ord.amount === null || ord.amount === '' || typeof ord.amount === 'boolean') return false;
      const amt = Number(ord.amount);
      if (!Number.isFinite(amt) || amt < 0) return false;
    }
    return true;
  };
  const _sanitizeEditHistoryEntry = (entry, { forceServerRole = false } = {}) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const ver = Number(entry.editVersion);
    if (!Number.isFinite(ver) || ver < 1) return null;
    const rawTs = entry.editedAt;
    const parsedTs = (rawTs !== null && rawTs !== '' && typeof rawTs !== 'boolean' && Number.isFinite(Number(rawTs)) && Number(rawTs) > 0)
      ? Number(rawTs)
      : Date.now();
    return {
      editVersion: Math.floor(ver),
      editedAt: parsedTs,
      editedBy: String(entry.editedBy || 'Admin').slice(0, 60),
      editedByRole: (forceServerRole && verifiedEditorRole) ? verifiedEditorRole : String(entry.editedByRole || 'Admin').slice(0, 32),
      previousAmount: Number.isFinite(Number(entry.previousAmount)) ? Math.max(0, Math.round(Number(entry.previousAmount) * 100) / 100) : 0,
      newAmount: Number.isFinite(Number(entry.newAmount)) ? Math.max(0, Math.round(Number(entry.newAmount) * 100) / 100) : 0,
      reason: String(entry.reason || '').trim().slice(0, 140),
      summary: String(entry.summary || '').trim().slice(0, 260)
    };
  };
  const _mergeOrderEditHistory = (baseOrder, editedOrder) => {
    const mergedMap = new Map();
    const maxAllowedVer = Math.max(_finiteEditVer(baseOrder), _finiteEditVer(editedOrder));
    const priorList = Array.isArray(baseOrder?.editHistory) ? baseOrder.editHistory : [];
    const nextList = Array.isArray(editedOrder?.editHistory) ? editedOrder.editHistory : [];
    // Prior audit entries are immutable once persisted
    priorList.forEach(e => {
      const clean = _sanitizeEditHistoryEntry(e, { forceServerRole: false });
      if (clean) mergedMap.set(clean.editVersion, clean);
    });
    nextList.forEach(e => {
      const clean = _sanitizeEditHistoryEntry(e, { forceServerRole: true });
      if (!clean) return;
      if (maxAllowedVer > 0 && clean.editVersion > maxAllowedVer) return;
      if (!mergedMap.has(clean.editVersion)) {
        mergedMap.set(clean.editVersion, clean);
      }
    });
    const combined = Array.from(mergedMap.values())
      .sort((a, b) => a.editVersion - b.editVersion)
      .slice(-20);
    return combined.length > 0 ? { ...editedOrder, editHistory: combined } : editedOrder;
  };
  // Client merge enforces VOID & settled-bill edit authorization cleanly
  const _mergeClientOrderEntry = (existing, incoming) => {
    if (!incoming) return existing || null;
    const incomingVoid = _isServerOrderVoid(incoming);
    const incVer = _finiteEditVer(incoming);
    if (!existing) {
      if ((incomingVoid && payload.allowVoidAndEdit === false && !canVoidOnly) || (incVer > 0 && payload.allowVoidAndEdit === false)) {
        unauthorizedOrderMutationAttempted = true;
        return null;
      }
      if (incVer > 0 && !_isValidEditedOrderFinancials(incoming)) {
        return null;
      }
      if (incVer > 0) {
        const safeIncoming = verifiedEditorRole ? { ...incoming, editedByRole: verifiedEditorRole } : incoming;
        return _mergeOrderEditHistory(null, safeIncoming);
      }
      return incoming;
    }
    const existingVoid = _isServerOrderVoid(existing);
    if (existingVoid && !incomingVoid) return existing;
    if (existingVoid && payload.allowVoidAndEdit === false) return existing;
    if (incomingVoid && !existingVoid) {
      if (payload.allowVoidAndEdit === false) {
        if (canVoidOnly) {
          // Least-privilege spot-override VOID: apply ONLY VOID status & audit metadata; keep financial fields immutable!
          return {
            ...existing,
            status: 'VOID',
            ...(incoming.voided_by !== undefined ? { voided_by: incoming.voided_by } : {}),
            ...(incoming.voided_at !== undefined ? { voided_at: incoming.voided_at } : {}),
            ...(incoming.void_reason !== undefined ? { void_reason: incoming.void_reason } : {}),
            ...(incoming.void_audit !== undefined ? { void_audit: incoming.void_audit } : {}),
            updatedAt: Math.max(_parseServerOrderTs(existing), _parseServerOrderTs(incoming))
          };
        }
        unauthorizedOrderMutationAttempted = true;
        return existing;
      }
      return incoming;
    }
    const exVer = _finiteEditVer(existing);
    if (incVer !== exVer) {
      if (incVer > exVer) {
        if (payload.allowVoidAndEdit === false) {
          unauthorizedOrderMutationAttempted = true;
          return existing;
        }
        if (!_isValidEditedOrderFinancials(incoming)) {
          return existing;
        }
        const safeIncoming = verifiedEditorRole ? { ...incoming, editedByRole: verifiedEditorRole } : incoming;
        return _mergeOrderEditHistory(existing, safeIncoming);
      }
      return existing;
    }
    if (payload.allowVoidAndEdit === false) {
      // Cashiers cannot alter financial/status fields on settled bills,
      // and may only backfill missing customerPhone & newer WhatsApp share telemetry.
      const safeWaPatch = _extractSafeWhatsappMetadata(existing, incoming, { allowOverwrite: false });
      return safeWaPatch ? { ...existing, ...safeWaPatch } : existing;
    }
    const takeIncoming = _parseServerOrderTs(incoming) > _parseServerOrderTs(existing);
    if (takeIncoming && incVer > 0 && !_isValidEditedOrderFinancials(incoming)) {
      return existing;
    }
    const normalizedIncoming = (takeIncoming && incVer > 0 && verifiedEditorRole)
      ? { ...incoming, editedByRole: verifiedEditorRole }
      : incoming;
    const winner = takeIncoming ? normalizedIncoming : existing;
    const loser = takeIncoming ? existing : normalizedIncoming;
    const waPatch = _extractSafeWhatsappMetadata(winner, loser, { allowOverwrite: false });
    const mergedOrder = waPatch ? { ...winner, ...waPatch } : winner;
    return (incVer > 0 || exVer > 0) ? _mergeOrderEditHistory(loser, mergedOrder) : mergedOrder;
  };

  let sortedHistory = null;
  const subdocExistingHist = (retireRootDuplication && Array.isArray(invoicesPreRes?.list)) ? invoicesPreRes.list : [];
  if (Array.isArray(payload.history)) {
    const rootExistingHist = (!retireRootDuplication && existingRootFields?.history) ? firestoreValueToJson(existingRootFields.history) : [];
    const cachedExistingHist = Array.isArray(cachedStore?.history) ? cachedStore.history : [];
    const rootHistMap = new Map();
    const billNoToKeyMap = new Map();
    [...(Array.isArray(rootExistingHist) ? rootExistingHist : []), ...subdocExistingHist, ...cachedExistingHist].forEach(item => {
      if (!item) return;
      const key = String(item.id || item.billNo || item.bill_no || item.invoiceNo || '').trim();
      if (key) {
        const mergedBase = _mergeBaselineOrderEntry(rootHistMap.get(key), item);
        rootHistMap.set(key, mergedBase);
        const bKey = String(mergedBase?.billNo || mergedBase?.bill_no || mergedBase?.invoiceNo || '').trim();
        if (bKey) billNoToKeyMap.set(bKey, key);
      }
    });
    payload.history.forEach(item => {
      if (!item || typeof item !== 'object') return;
      const explicitId = String(item.id || '').trim();
      const bKey = String(item.billNo || item.bill_no || item.invoiceNo || '').trim();
      const rawKey = explicitId || bKey;
      let resolvedKey = rawKey;
      if (rawKey && rootHistMap.has(rawKey)) {
        resolvedKey = rawKey;
      } else if (bKey && billNoToKeyMap.has(bKey)) {
        const mappedKey = billNoToKeyMap.get(bKey);
        const existingEntry = rootHistMap.get(mappedKey);
        const existingId = String(existingEntry?.id || '').trim();
        // Only coalesce via billNo when either record lacks a distinct id OR ids match.
        // Two distinct counters generating the same offline billNo have distinct ids and MUST BOTH be preserved.
        const isSameOrder = !explicitId || !existingId || explicitId === existingId;
        resolvedKey = isSameOrder ? mappedKey : rawKey;
      }
      if (resolvedKey) {
        const merged = _mergeClientOrderEntry(rootHistMap.get(resolvedKey), item);
        if (merged) {
          const normalizedMerged = (merged && typeof merged === 'object' && (merged.status === undefined || merged.status === null || String(merged.status).trim() === ''))
            ? { ...merged, status: _isServerOrderVoid(merged) ? 'VOID' : 'PAID' }
            : merged;
          rootHistMap.set(resolvedKey, normalizedMerged);
          if (bKey && !billNoToKeyMap.has(bKey)) billNoToKeyMap.set(bKey, resolvedKey);
        }
      } else if (payload.allowVoidAndEdit !== false) {
        const normalizedFallback = (item && typeof item === 'object' && (item.status === undefined || item.status === null || String(item.status).trim() === ''))
          ? { ...item, status: _isServerOrderVoid(item) ? 'VOID' : 'PAID' }
          : item;
        rootHistMap.set(String(Math.random()), normalizedFallback);
      }
    });
    if (unauthorizedOrderMutationAttempted && payload.allowVoidAndEdit === false) {
      return { success: false, status: 403, error: 'Manager or Admin role required to edit or void settled invoices.' };
    }
    sortedHistory = Array.from(rootHistMap.values()).sort((a, b) => {
      const tA = new Date(a?.created_at || a?.createdAt || a?.settled_at || a?.date || a?.id || 0).getTime();
      const tB = new Date(b?.created_at || b?.createdAt || b?.settled_at || b?.date || b?.id || 0).getTime();
      return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
    });
    if (!retireRootDuplication && (rootReadSucceeded || cachedExistingHist.length > 0 || payload.allowVoidAndEdit !== false)) {
      fieldsToPatch.history = sortedHistory.slice(0, MAX_ROOT_HISTORY_COUNT);
    }
  }
  if (Array.isArray(payload.expenses)) {
    fieldsToPatch.expenses = payload.expenses.slice(0, MAX_ROOT_EXPENSES_COUNT);
  }
  if (Array.isArray(payload.customers)) {
    const sortedCustomers = [...payload.customers].sort((a, b) => {
      const tA = Number(a?.updatedAt || a?.lastVisit || 0) || 0;
      const tB = Number(b?.updatedAt || b?.lastVisit || 0) || 0;
      return tB - tA;
    });
    fieldsToPatch.customers = sortedCustomers.slice(0, MAX_ROOT_CUSTOMERS_COUNT).map(c => {
      if (!c || typeof c !== 'object') return c;
      if (Array.isArray(c.history) && c.history.length > MAX_ROOT_CUSTOMER_HISTORY) {
        return { ...c, history: c.history.slice(0, MAX_ROOT_CUSTOMER_HISTORY) };
      }
      return c;
    });
  }
  if (Array.isArray(payload.khata)) {
    const existingCloudKhata = existingRootFields?.khata ? firestoreValueToJson(existingRootFields.khata) : [];
    const existingCachedKhata = Array.isArray(cachedStore?.khata) ? cachedStore.khata : [];
    const khataMap = new Map();
    const getKhataRecency = (entry) => {
      if (!entry || typeof entry !== 'object') return 0;
      const ts = Number(entry.updatedAt || entry.deletedAt || 0);
      if (Number.isFinite(ts) && ts > 0) return ts;
      const rawDate = entry.updatedAt || entry.deletedAt || entry.createdDate;
      const parsed = rawDate ? Date.parse(rawDate) : 0;
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const mergeKhataEntry = (prev, next) => {
      if (!prev) return next;
      if (!next) return prev;
      const tPrev = getKhataRecency(prev);
      const tNext = getKhataRecency(next);
      if (tNext > tPrev) return next;
      if (tPrev > tNext) return prev;
      if (next.isDeleted && !prev.isDeleted) return next;
      if (prev.isDeleted && !next.isDeleted) return prev;
      const pPrev = Array.isArray(prev.paymentsHistory) ? prev.paymentsHistory.length : 0;
      const pNext = Array.isArray(next.paymentsHistory) ? next.paymentsHistory.length : 0;
      if (pNext > pPrev) return next;
      if (pPrev > pNext) return prev;
      return Number(next.balanceDue || 0) <= Number(prev.balanceDue || 0) ? next : prev;
    };
    [...(Array.isArray(existingCloudKhata) ? existingCloudKhata : []), ...existingCachedKhata, ...payload.khata].forEach((entry) => {
      if (!entry || !entry.id) return;
      const key = String(entry.id);
      khataMap.set(key, mergeKhataEntry(khataMap.get(key), entry));
    });
    fieldsToPatch.khata = Array.from(khataMap.values())
      .sort((a, b) => {
        const aUnpaid = !a?.isDeleted && Number(a?.balanceDue || 0) > 0 ? 1 : 0;
        const bUnpaid = !b?.isDeleted && Number(b?.balanceDue || 0) > 0 ? 1 : 0;
        if (bUnpaid !== aUnpaid) return bUnpaid - aUnpaid;
        return getKhataRecency(b) - getKhataRecency(a);
      })
      .slice(0, MAX_ROOT_KHATA_COUNT);
  }
  let mergedKotsList = null;
  const subdocExistingKots = (retireRootDuplication && Array.isArray(kotsPreRes?.list)) ? kotsPreRes.list : [];
  if (Array.isArray(payload.kots)) {
    const existingCloudKots = (!retireRootDuplication && existingRootFields?.kots)
      ? firestoreValueToJson(existingRootFields.kots)
      : subdocExistingKots;
    const existingCachedKots = Array.isArray(cachedStore?.kots) ? cachedStore.kots : [];
    const kotMap = new Map();
    const getKotKey = (k) => String(k?.kot_id || k?.id || k?.kotId || '').trim();
    const getKotTs = (k) => {
      if (!k || typeof k !== 'object') return 0;
      const raw = k.updated_at || k.updatedAt || k.created_at || k.createdAt || 0;
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      const parsed = raw ? Date.parse(raw) : 0;
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const isTerminalKot = (k) => {
      const s = String(k?.status || '').toUpperCase();
      return s === 'SERVED' || s === 'CANCELLED';
    };
    const mergeKotEntry = (prev, next) => {
      if (!prev) return next;
      if (!next) return prev;
      const prevTerm = isTerminalKot(prev);
      const nextTerm = isTerminalKot(next);
      if (nextTerm && !prevTerm) return next;
      if (prevTerm && !nextTerm) return prev;
      return getKotTs(next) >= getKotTs(prev) ? next : prev;
    };
    [...(Array.isArray(existingCloudKots) ? existingCloudKots : []), ...existingCachedKots, ...payload.kots].forEach((entry) => {
      const key = getKotKey(entry);
      if (!key) return;
      kotMap.set(key, mergeKotEntry(kotMap.get(key), entry));
    });
    mergedKotsList = Array.from(kotMap.values())
      .sort((a, b) => getKotTs(b) - getKotTs(a))
      .slice(0, 50);
    if (!retireRootDuplication) {
      fieldsToPatch.kots = mergedKotsList;
    }
  }
  const existingKotsBaseline = retireRootDuplication
    ? [...subdocExistingKots, ...(Array.isArray(cachedStore?.kots) ? cachedStore.kots : [])]
    : (existingRootFields?.kots
        ? firestoreValueToJson(existingRootFields.kots)
        : (Array.isArray(cachedStore?.kots) ? cachedStore.kots : []));
  if (payload.subscription) fieldsToPatch.subscription = payload.subscription;
  fieldsToPatch.updatedAt = timestamp;
  fieldsToPatch.storeCode = code;

  // If store had pending unsynced fields from a previous Firestore 429 quota fallback, include them so recovery flushes 100% of cached state
  const currentFieldsKeys = Array.from(new Set([
    ...Object.keys(fieldsToPatch),
    ...(retireRootDuplication && hasTablesPayload ? ['tables'] : []),
    ...(retireRootDuplication && Array.isArray(payload.history) ? ['history'] : []),
    ...(retireRootDuplication && Array.isArray(payload.kots) ? ['kots'] : [])
  ]));
  if (cachedStore?._quotaFallbackActive) {
    const dirtyKeys = retireRootDuplication
      ? ['ownerEmail', 'profile', 'name', 'staff', 'deletedStaffIds', 'menu', 'deletedMenuIds', 'deletedMenuNames', 'menuVersion', 'categories', 'expenses', 'customers', 'khata', 'subscription']
      : ['ownerEmail', 'profile', 'name', 'staff', 'deletedStaffIds', 'menu', 'deletedMenuIds', 'deletedMenuNames', 'menuVersion', 'categories', 'tables', 'history', 'expenses', 'customers', 'khata', 'kots', 'subscription'];
    for (const dk of dirtyKeys) {
      if (fieldsToPatch[dk] === undefined && cachedStore[dk] !== undefined) {
        fieldsToPatch[dk] = (dk === 'history' && Array.isArray(cachedStore[dk]))
          ? cachedStore[dk].slice(0, MAX_ROOT_HISTORY_COUNT)
          : cachedStore[dk];
      }
    }
  }

  // Build field paths for updateMask (using per-table dot paths when cold-container GET failed so other tables are never wiped)
  const _formatFirestoreFieldSegment = (seg) => (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg) ? seg : `\`${seg}\``
  );
  const updateMaskFieldList = [];
  for (const fieldKey of Object.keys(fieldsToPatch)) {
    if (fieldKey === 'tables' && usePerTableDotMask && perTableMaskKeys.length > 0) {
      for (const tKey of perTableMaskKeys) {
        updateMaskFieldList.push(`tables.${_formatFirestoreFieldSegment(tKey)}`);
      }
    } else {
      updateMaskFieldList.push(fieldKey);
    }
  }
  const updateMaskParams = updateMaskFieldList
    .map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
    .join('&');
  const patchUrl = `${rootUrl}?${updateMaskParams}`;

  const hasRootFieldsToPatch = Object.keys(fieldsToPatch).some(k => k !== 'updatedAt' && k !== 'storeCode');
  let rootPatchError = preRead429Error ? 'Firestore quota exceeded on subcollection baseline read' : null;
  let rootPatchStatus = preRead429Error ? 429 : null;
  if (!rootPatchError && hasRootFieldsToPatch) {
    try {
      const rootRes = await fetchWithTimeout(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: jsonToFirestoreFields(fieldsToPatch) })
      });

      if (!rootRes || !rootRes.ok) {
        const errText = (rootRes && typeof rootRes.text === 'function') ? await rootRes.text().catch(() => '') : '';
        rootPatchStatus = rootRes?.status || 502;
        rootPatchError = errText || `Root doc patch failed (${rootPatchStatus})`;
        console.warn(`[SYNC REST] Root doc patch failed (${rootPatchStatus}):`, errText);
      }
    } catch (err) {
      rootPatchStatus = 502;
      rootPatchError = err?.message || 'Root doc fetch error';
      console.warn('[SYNC REST] Root doc fetch error:', rootPatchError);
    }
  }

  // Merge history for persistent cache so server retains full historical ledger without 1MB single-document limit
  const allowPersistIncomingHistory = rootReadSucceeded || (retireRootDuplication && invoicesPreRes?.ok) || (Array.isArray(cachedStore?.history) && cachedStore.history.length > 0) || payload.allowVoidAndEdit !== false;
  let fullMergedHistory = allowPersistIncomingHistory
    ? (sortedHistory || fieldsToPatch.history || cachedStore?.history || [])
    : (cachedStore?.history || []);

  const _overlayStockLevelsOnMenu = (menuArr, levelsObj, fallbackUpdatedAtMs = 0) => {
    if (!Array.isArray(menuArr) || !levelsObj) return menuArr;
    return menuArr.map(m => {
      if (!m || m.trackStock !== true || m.id === undefined) return m;
      const k = String(m.id);
      if (!FORBIDDEN_STOCK_KEYS.has(k) && _hasOwn(levelsObj, k)) {
        const entry = levelsObj[k];
        const qtyVal = (entry && typeof entry === 'object') ? _parseNonNegativeFiniteQty(entry.qty) : _parseNonNegativeFiniteQty(entry);
        const rawEntryTs = (entry && typeof entry === 'object') ? _parsePositiveTs(entry.updatedAt) : null;
        const entryTs = rawEntryTs !== null ? rawEntryTs : (fallbackUpdatedAtMs > 0 ? fallbackUpdatedAtMs : 0);
        const itemStockTs = _parsePositiveTs(m.stockUpdatedAt) || 0;
        const isTsFresh = itemStockTs === 0 ? true : (entryTs > 0 && entryTs >= itemStockTs);
        if (qtyVal !== null && isTsFresh) {
          return { ...m, stockQty: qtyVal, stock: qtyVal, ...(entryTs ? { stockUpdatedAt: entryTs } : {}) };
        }
      }
      return m;
    });
  };

  // Pre-sanitize stockUpdates, relative stockDeltas (atomic subtract from server live stock),
  // and only explicitly stock-modified menu items BEFORE HTTP 429 fallback & state persistence.
  const nowStockMs = Date.now();
  const cleanStockLevels = Object.create(null);
  const cleanItemTimestamps = Object.create(null);
  const explicitStockOverrideIds = new Set();
  const stockMaskIdSet = new Set();
  const stockMaskPaths = [];
  let acceptedStockKeys = 0;
  const _recordCleanStock = (rawId, rawQty, { isExplicitOverride = false } = {}) => {
    const safeId = String(rawId || '').trim();
    if (!safeId || FORBIDDEN_STOCK_KEYS.has(safeId) || !VALID_STOCK_KEY_RE.test(safeId)) return false;
    if (!stockMaskIdSet.has(safeId) && acceptedStockKeys >= 100) return false;
    const numQty = _parseNonNegativeFiniteQty(rawQty);
    if (numQty !== null) {
      if (!stockMaskIdSet.has(safeId)) {
        const seg = _formatFirestoreFieldSegment(safeId);
        stockMaskIdSet.add(safeId);
        stockMaskPaths.push(`levels.${seg}`, `itemTimestamps.${seg}`);
        acceptedStockKeys++;
      }
      if (isExplicitOverride) explicitStockOverrideIds.add(safeId);
      cleanStockLevels[safeId] = numQty;
      cleanItemTimestamps[safeId] = nowStockMs;
      return true;
    }
    return false;
  };

  const carriedStockLevels = Object.create(null);
  if (cachedStore && cachedStore._stockLevels && typeof cachedStore._stockLevels === 'object') {
    for (const [ck, cv] of Object.entries(cachedStore._stockLevels)) {
      if (!FORBIDDEN_STOCK_KEYS.has(ck) && VALID_STOCK_KEY_RE.test(ck)) carriedStockLevels[ck] = cv;
    }
  }
  const deletedStockMaskIdSet = new Set();
  const deletedStockMaskPaths = [];
  let deletedCachedStockLevel = false;

  if (canEditStock && Array.isArray(payload.menu) && Array.isArray(fieldsToPatch.menu)) {
    const existingDocStockLevels = existingStockDoc?.fields?.levels ? firestoreValueToJson(existingStockDoc.fields.levels) : null;
    const existingDocItemTs = existingStockDoc?.fields?.itemTimestamps ? firestoreValueToJson(existingStockDoc.fields.itemTimestamps) : null;
    const existingDocUpdatedStr = existingStockDoc?.fields?.updatedAt ? firestoreValueToJson(existingStockDoc.fields.updatedAt) : (existingStockDoc?.updateTime || '');
    const existingDocFallbackTs = existingDocUpdatedStr ? (Date.parse(existingDocUpdatedStr) || 0) : 0;
    const existingRootMenuList = existingRootFields?.menu ? firestoreValueToJson(existingRootFields.menu) : (Array.isArray(cachedStore?.menu) ? cachedStore.menu : []);
    const existingTrackedIdSet = new Set(
      (Array.isArray(existingRootMenuList) ? existingRootMenuList : [])
        .filter(em => em && em.trackStock === true && em.id !== undefined)
        .map(em => String(em.id).trim())
    );
    const hasStockUpdatePayload = payload.stockUpdates && typeof payload.stockUpdates === 'object' && !Array.isArray(payload.stockUpdates);
    const hasStockDeltaPayload = payload.stockDeltas && typeof payload.stockDeltas === 'object' && !Array.isArray(payload.stockDeltas);
    for (const m of fieldsToPatch.menu) {
      if (!m || m.id === undefined) continue;
      const idStr = String(m.id).trim();
      if (!idStr || FORBIDDEN_STOCK_KEYS.has(idStr) || !VALID_STOCK_KEY_RE.test(idStr)) continue;
      const hasCloudDocLevel = _hasOwn(existingDocStockLevels, idStr);
      const hasCloudDocTs = _hasOwn(existingDocItemTs, idStr);
      if (m.trackStock === true) {
        const qty = _resolveItemStockQty(m);
        const cloudDocQty = hasCloudDocLevel ? _parseNonNegativeFiniteQty(existingDocStockLevels[idStr]) : null;
        const rawCloudTs = hasCloudDocTs ? _parsePositiveTs(existingDocItemTs[idStr]) : null;
        const cloudDocTs = rawCloudTs !== null ? rawCloudTs : existingDocFallbackTs;
        if (hasCloudDocLevel && cloudDocQty !== null && !_hasOwn(carriedStockLevels, idStr)) {
          carriedStockLevels[idStr] = { qty: cloudDocQty, updatedAt: cloudDocTs };
        }
        const cachedStockTs = _hasOwn(carriedStockLevels, idStr) ? (_parsePositiveTs(carriedStockLevels[idStr]?.updatedAt) || 0) : 0;
        const itemTs = _parsePositiveTs(m.stockUpdatedAt ?? m.updatedAt) || 0;
        const matchesCloudLevel = Boolean(hasCloudDocLevel && cloudDocQty !== null && qty !== null && cloudDocQty === qty);
        const shouldRecordFromMenu = normalizedStockModSet
          ? normalizedStockModSet.has(idStr)
          : (!matchesCloudLevel && (!_hasOwn(carriedStockLevels, idStr) || (itemTs > 0 && itemTs >= cachedStockTs)));
        if (shouldRecordFromMenu && qty !== null) {
          _recordCleanStock(m.id, qty, { isExplicitOverride: true });
        }
      } else if (canDeleteStockLevels) {
        const isExplicitlyUpdatedHere = Boolean(
          (hasStockUpdatePayload && _hasOwn(payload.stockUpdates, idStr)) ||
          (hasStockDeltaPayload && _hasOwn(payload.stockDeltas, idStr))
        );
        const explicitDeleteIntent = normalizedStockModSet
          ? normalizedStockModSet.has(idStr)
          : (m.trackStock === false && existingTrackedIdSet.has(idStr) && !unchangedMenuIdSet.has(idStr));
        const allowedToClear = explicitDeleteIntent && !isExplicitlyUpdatedHere;
        const hadCachedLevel = _hasOwn(carriedStockLevels, idStr);
        const hadCloudOrTracked = hasCloudDocLevel || hasCloudDocTs || existingTrackedIdSet.has(idStr);
        if (allowedToClear && (hadCloudOrTracked || hadCachedLevel)) {
          if (hadCachedLevel) {
            delete carriedStockLevels[idStr];
            deletedCachedStockLevel = true;
          }
          if ((hasCloudDocLevel || hasCloudDocTs) && !deletedStockMaskIdSet.has(idStr) && deletedStockMaskIdSet.size < 100) {
            const seg = _formatFirestoreFieldSegment(idStr);
            deletedStockMaskIdSet.add(idStr);
            deletedStockMaskPaths.push(`levels.${seg}`, `itemTimestamps.${seg}`);
          }
        }
      }
    }
  }
  if (canEditStock && payload.stockUpdates && typeof payload.stockUpdates === 'object' && !Array.isArray(payload.stockUpdates)) {
    for (const [itemId, qty] of Object.entries(payload.stockUpdates)) {
      _recordCleanStock(itemId, qty, { isExplicitOverride: true });
    }
  }
  const canRestoreStock = options.canRestoreStock !== undefined
    ? Boolean(options.canRestoreStock)
    : (payload.allowVoidAndEdit === true || (canEditStock && payload.allowVoidAndEdit !== false));
  const VALID_ORDER_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
  const committedCacheOrderIds = Array.isArray(cachedStore?._appliedStockOrderIds)
    ? cachedStore._appliedStockOrderIds.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 150)
    : [];
  let appliedStockOrderIds = [];
  const _mergeAppliedOrderIds = (docForIds, { includeLocalCache = true } = {}) => {
    const fromDoc = docForIds?.fields?.appliedOrderIds ? firestoreValueToJson(docForIds.fields.appliedOrderIds) : [];
    const combined = new Set();
    if (Array.isArray(fromDoc)) {
      fromDoc.forEach(x => {
        if (typeof x === 'string' && x.length > 0 && x.length <= 150) combined.add(x);
      });
    }
    if (includeLocalCache) {
      committedCacheOrderIds.forEach(x => combined.add(x));
    }
    return combined;
  };
  const _applyStockDeltasAgainstDoc = (stockDocForBase, { ignoreAlreadyRecorded = false, includeLocalCache = true } = {}) => {
    if (!hasStockDeltas) return;
    // Pure local calculation per attempt — NEVER mutate cachedStore._appliedStockOrderIds before PATCH succeeds!
    const existingAppliedSet = _mergeAppliedOrderIds(stockDocForBase, { includeLocalCache });
    const existingDocLevels = stockDocForBase?.fields?.levels ? firestoreValueToJson(stockDocForBase.fields.levels) : null;
    const existingRootMenuForStock = existingRootFields?.menu ? firestoreValueToJson(existingRootFields.menu) : (Array.isArray(cachedStore?.menu) ? cachedStore.menu : []);
    const newlyAppliedIds = new Set();
    for (const [itemId, rawDelta] of Object.entries(payload.stockDeltas)) {
      const safeId = String(itemId || '').trim();
      if (!safeId || FORBIDDEN_STOCK_KEYS.has(safeId)) continue;
      if (!ignoreAlreadyRecorded && canEditStock && explicitStockOverrideIds.has(safeId)) continue;
      const rawOrderId = (rawDelta && typeof rawDelta === 'object' && rawDelta.orderId) ? String(rawDelta.orderId).trim() : '';
      const deltaOrderId = (rawOrderId && VALID_ORDER_ID_RE.test(rawOrderId)) ? rawOrderId : '';
      const idempotencyTag = deltaOrderId ? `${deltaOrderId}:${safeId}` : '';
      if (idempotencyTag && existingAppliedSet.has(idempotencyTag)) {
        // Idempotent retry guard: this order's stock delta was already committed
        continue;
      }
      const deltaNum = (rawDelta && typeof rawDelta === 'object') ? Number(rawDelta.delta) : Number(rawDelta);
      if (!Number.isFinite(deltaNum) || deltaNum === 0 || Math.abs(deltaNum) > 10000) continue;
      // Only supervisors (Owner/Admin/Manager) may submit positive stock restorations; Cashiers may only submit bounded negative deductions from sales
      if (!canRestoreStock && (deltaNum > 0 || deltaNum < -500)) continue;
      const hasExplicitFallback = Boolean(rawDelta && typeof rawDelta === 'object' && rawDelta.fallbackQty !== undefined && rawDelta.fallbackQty !== null && rawDelta.fallbackQty !== '');
      const rawFallback = hasExplicitFallback ? Number(rawDelta.fallbackQty) : NaN;
      const fallbackLimit = canRestoreStock ? 1000000 : 10000;
      const validFallbackQty = (Number.isFinite(rawFallback) && rawFallback >= 0 && rawFallback <= fallbackLimit) ? rawFallback : null;
      const docBase = (existingDocLevels && Object.prototype.hasOwnProperty.call(existingDocLevels, safeId)) ? Number(existingDocLevels[safeId]) : null;
      const cacheBase = (carriedStockLevels[safeId] && Number.isFinite(Number(carriedStockLevels[safeId].qty))) ? Number(carriedStockLevels[safeId].qty) : null;
      const menuItemMatch = Array.isArray(existingRootMenuForStock) ? existingRootMenuForStock.find(m => m && String(m.id) === safeId) : null;
      const menuBase = menuItemMatch ? Number(menuItemMatch.stockQty ?? menuItemMatch.stock) : null;
      const knownBase = (docBase !== null && Number.isFinite(docBase))
        ? docBase
        : ((cacheBase !== null && Number.isFinite(cacheBase))
            ? cacheBase
            : ((menuBase !== null && Number.isFinite(menuBase)) ? menuBase : null));
      // When no cloud/cache/root base exists yet, `fallbackQty` from client is ALREADY post-delta (`oldStock + deltaNum`).
      // Never apply `deltaNum` a second time onto `fallbackQty`.
      const nextQty = (knownBase !== null)
        ? Math.max(0, Math.round((knownBase + deltaNum) * 1000) / 1000)
        : (validFallbackQty !== null ? Math.round(validFallbackQty * 1000) / 1000 : Math.max(0, Math.round(deltaNum * 1000) / 1000));
      const recorded = _recordCleanStock(safeId, nextQty);
      if (recorded && idempotencyTag) newlyAppliedIds.add(idempotencyTag);
    }
    if (newlyAppliedIds.size > 0) {
      newlyAppliedIds.forEach(t => existingAppliedSet.add(t));
      appliedStockOrderIds = Array.from(existingAppliedSet).slice(-60);
    } else {
      appliedStockOrderIds = [];
    }
  };
  _applyStockDeltasAgainstDoc(existingStockDoc);
  for (const [k, qty] of Object.entries(cleanStockLevels)) {
    carriedStockLevels[k] = { qty, updatedAt: nowStockMs };
  }
  const hasAnyStockLevels = Object.keys(carriedStockLevels).length > 0;

  // Build reusable CAS stock patch runner so stock-only payloads (!hasRootFieldsToPatch) can execute it
  // synchronously and fail closed (HTTP 503 on Cloud Run 429 / durable quota fallback) instead of silently succeeding.
  const hasPendingStockSubdocWrite = (acceptedStockKeys > 0 || deletedStockMaskPaths.length > 0);
  const _runStockDocPatchWithCas = async () => {
    if (!hasPendingStockSubdocWrite) return { ok: true, status: 200 };
    const initialCleanLevels = { ...cleanStockLevels };
    const initialCleanTs = { ...cleanItemTimestamps };
    const initialDeletedIds = new Set(deletedStockMaskIdSet);
    const _buildStockPatchChunks = (writeLevels, writeTs, deleteIds, orderIds) => {
      const baseUrl = `${base}/${collection}/${encodeURIComponent(code)}/inventory_stock/levels`;
      const ops = [];
      for (const [id, qty] of Object.entries(writeLevels)) ops.push({ kind: 'set', id, qty, ts: writeTs[id] });
      for (const id of deleteIds) {
        if (!_hasOwn(writeLevels, id)) ops.push({ kind: 'del', id });
      }
      const chunks = [];
      let cur = { levels: Object.create(null), itemTimestamps: Object.create(null), maskPaths: [], count: 0 };
      const flushChunk = () => {
        if (cur.count > 0) {
          chunks.push(cur);
          cur = { levels: Object.create(null), itemTimestamps: Object.create(null), maskPaths: [], count: 0 };
        }
      };
      for (const op of ops) {
        const seg = _formatFirestoreFieldSegment(op.id);
        const addPaths = [`levels.${seg}`, `itemTimestamps.${seg}`];
        const projectedMaskLen = Array.from(new Set([...cur.maskPaths, ...addPaths, ...(orderIds.length > 0 ? ['appliedOrderIds'] : []), 'storeCode', 'updatedAt']))
          .map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&').length;
        if (cur.count > 0 && (baseUrl.length + projectedMaskLen + 128) > MAX_STOCK_PATCH_URL_LEN) {
          flushChunk();
        }
        cur.maskPaths.push(...addPaths);
        if (op.kind === 'set') {
          cur.levels[op.id] = op.qty;
          cur.itemTimestamps[op.id] = op.ts;
        }
        cur.count++;
      }
      flushChunk();
      return { baseUrl, chunks };
    };
    let currentDocForCas = existingStockDoc;
    let activeDeletedIds = new Set(initialDeletedIds);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { baseUrl, chunks } = _buildStockPatchChunks(cleanStockLevels, cleanItemTimestamps, activeDeletedIds, appliedStockOrderIds);
      if (chunks.length === 0) return { ok: true, status: 200 };
      let retryNeeded = false;
      let lastStatus = 0;
      let lastErrText = '';
      for (let ci = 0; ci < chunks.length; ci++) {
        const ch = chunks[ci];
        const isLastChunk = ci === chunks.length - 1;
        const maskList = [...ch.maskPaths, ...(isLastChunk && appliedStockOrderIds.length > 0 ? ['appliedOrderIds'] : []), 'storeCode', 'updatedAt'];
        const maskParts = Array.from(new Set(maskList)).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`);
        if (currentDocForCas && typeof currentDocForCas.updateTime === 'string' && currentDocForCas.updateTime.trim()) {
          maskParts.push(`currentDocument.updateTime=${encodeURIComponent(currentDocForCas.updateTime.trim())}`);
        }
        const stockDocUrl = `${baseUrl}?${maskParts.join('&')}`;
        const stockPatchPayload = {
          levels: { ...ch.levels },
          itemTimestamps: { ...ch.itemTimestamps },
          storeCode: code,
          updatedAt: timestamp
        };
        if (isLastChunk && appliedStockOrderIds.length > 0) {
          stockPatchPayload.appliedOrderIds = appliedStockOrderIds;
        }
        const patchRes = await fetchWithTimeout(stockDocUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: jsonToFirestoreFields(stockPatchPayload)
          })
        });
        if (!patchRes || patchRes.ok) {
          if (patchRes && typeof patchRes.json === 'function') {
            try {
              const updatedDoc = await patchRes.json();
              if (updatedDoc && typeof updatedDoc.updateTime === 'string' && updatedDoc.updateTime.trim()) {
                currentDocForCas = updatedDoc;
              }
            } catch (_) {}
          }
          continue;
        }
        lastStatus = Number(patchRes.status || 502);
        lastErrText = (typeof patchRes.text === 'function') ? await patchRes.text().catch(() => '') : '';
        if ((lastStatus === 409 || lastStatus === 412) && attempt < 2) {
          retryNeeded = true;
          break;
        }
        console.warn(`[SYNC REST] inventory_stock patch notice (${lastStatus})`);
        return { ok: false, status: lastStatus, error: lastErrText || `inventory_stock patch failed (${lastStatus})` };
      }
      if (!retryNeeded) {
        if (appliedStockOrderIds.length > 0 && cachedStore) {
          cachedStore._appliedStockOrderIds = appliedStockOrderIds;
        }
        return { ok: true, status: 200 };
      }
      try {
        const freshRes = await fetchWithTimeout(`${rootUrl}/inventory_stock/levels`);
        if (freshRes && freshRes.ok && typeof freshRes.json === 'function') {
          currentDocForCas = await freshRes.json();
          for (const kDel of Object.keys(cleanStockLevels)) delete cleanStockLevels[kDel];
          for (const kTs of Object.keys(cleanItemTimestamps)) delete cleanItemTimestamps[kTs];
          stockMaskIdSet.clear();
          stockMaskPaths.length = 0;
          acceptedStockKeys = 0;
          for (const [kExp, vExp] of Object.entries(initialCleanLevels)) {
            if (explicitStockOverrideIds.has(kExp)) {
              cleanStockLevels[kExp] = vExp;
              cleanItemTimestamps[kExp] = initialCleanTs[kExp];
              const seg = _formatFirestoreFieldSegment(kExp);
              stockMaskIdSet.add(kExp);
              stockMaskPaths.push(`levels.${seg}`, `itemTimestamps.${seg}`);
              acceptedStockKeys++;
            }
          }
          const freshLevels = currentDocForCas?.fields?.levels ? firestoreValueToJson(currentDocForCas.fields.levels) : null;
          const freshTs = currentDocForCas?.fields?.itemTimestamps ? firestoreValueToJson(currentDocForCas.fields.itemTimestamps) : null;
          activeDeletedIds = new Set();
          for (const dId of initialDeletedIds) {
            if (!explicitStockOverrideIds.has(dId) && (_hasOwn(freshLevels, dId) || _hasOwn(freshTs, dId))) {
              activeDeletedIds.add(dId);
            }
          }
          _applyStockDeltasAgainstDoc(currentDocForCas, { ignoreAlreadyRecorded: false, includeLocalCache: false });
          continue;
        }
      } catch (_) {}
      console.warn(`[SYNC REST] inventory_stock patch notice (${lastStatus})`);
      return { ok: false, status: lastStatus || 502, error: lastErrText || `inventory_stock patch failed (${lastStatus || 502})` };
    }
    return { ok: false, status: 409, error: 'inventory_stock CAS retries exhausted' };
  };

  const _handle429QuotaFallback = async () => {
    const isCloudRunRuntime = Boolean(process.env.K_SERVICE || process.env.K_REVISION);
    const isEphemeralServerless = Boolean(
      isCloudRunRuntime ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.LAMBDA_TASK_ROOT
    );
    const hasDurableAdapter = Boolean(
      _customStoreCacheAdapter ||
      process.env.NETLIFY ||
      process.env.NETLIFY_BLOBS_CONTEXT
    );
    const hasDurableFallback = Boolean(
      hasDurableAdapter ||
      process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK === 'true'
    );

    if (isEphemeralServerless && !hasDurableFallback) {
      return {
        success: false,
        status: 503,
        quotaExceeded: true,
        retryable: true,
        storeCode: code,
        error: 'Firestore quota exceeded on ephemeral Cloud Run instance; write not durably persisted. Please retry.'
      };
    }

    // Firestore free-tier daily write quota exhausted: persist authoritative LWW state in durable cache
    const shouldPersist429Tables = Boolean(hasTablesPayload || (payload.tables && payload.replaceTables));
    const mergedTablesState429 = {};
    const tableSource429 = fieldsToPatch.tables || mergedTables;
    if (shouldPersist429Tables && tableSource429 && typeof tableSource429 === 'object') {
      const canSettle429 = options.canSettleBills !== false;
      const cachedTablesObj = (cachedStore?.tables && typeof cachedStore.tables === 'object' && !Array.isArray(cachedStore.tables)) ? cachedStore.tables : {};
      for (const [tId, tData] of Object.entries(tableSource429)) {
        if (isSafeTableId(tId) && tData !== undefined && tData !== null) {
          const prevCachedTbl = Object.prototype.hasOwnProperty.call(cachedTablesObj, tId) ? cachedTablesObj[tId] : undefined;
          mergedTablesState429[tId] = mergeTableEntry(prevCachedTbl, tData, { canSettleBills: canSettle429, tableId: tId });
        }
      }
    }
    const effectiveStaff429 = (fieldsToPatch.staff !== undefined)
      ? fieldsToPatch.staff
      : cachedStore?.staff;
    const fallbackMenuBase = (fieldsToPatch.menu !== undefined) ? fieldsToPatch.menu : cachedStore?.menu;
    const nextPendingTableIds = Array.from(new Set([
      ...(Array.isArray(cachedStore?._pendingQuotaTableIds) ? cachedStore._pendingQuotaTableIds : []),
      ...(shouldPersist429Tables ? Object.keys(mergedTablesState429).filter(isSafeTableId) : [])
    ]));
    const nextPendingInvoiceIds = Array.from(new Set([
      ...(Array.isArray(cachedStore?._pendingQuotaInvoiceIds) ? cachedStore._pendingQuotaInvoiceIds : []),
      ...(Array.isArray(payload.history)
        ? payload.history.map(h => sanitizeSafeInvoiceId(h?.id || h?.billNo || h?.bill_no || h?.invoiceNo || '')).filter(Boolean)
        : [])
    ]));
    const nextPendingKotIds = Array.from(new Set([
      ...(Array.isArray(cachedStore?._pendingQuotaKotIds) ? cachedStore._pendingQuotaKotIds : []),
      ...(Array.isArray(payload.kots)
        ? payload.kots.map(k => _safeKotIdPre(k?.kot_id || k?.id || k?.kotId || '')).filter(Boolean)
        : [])
    ]));
    const updatedState429 = {
      ...(cachedStore || {}),
      ...fieldsToPatch,
      ...(fallbackMenuBase !== undefined
        ? { menu: hasAnyStockLevels ? _overlayStockLevelsOnMenu(fallbackMenuBase, carriedStockLevels, nowStockMs) : fallbackMenuBase }
        : {}),
      ...(hasAnyStockLevels || deletedStockMaskIdSet.size > 0 || deletedCachedStockLevel ? { _stockLevels: carriedStockLevels } : {}),
      ...(resolvedAuthSecrets ? { _authSecrets: resolvedAuthSecrets } : {}),
      ...(needsAuthSecretsRead && authSecretsReadOk ? { _authSecretsAuthoritative: true } : {}),
      staff: effectiveStaff429,
      history: fullMergedHistory,
      ...(Array.isArray(mergedKotsList) ? { kots: mergedKotsList } : {}),
      ...(shouldPersist429Tables ? { tables: mergedTablesState429 } : { tables: undefined }),
      ...(payload.replaceTables ? { _replaceTables: true } : {}),
      _pendingQuotaTableIds: nextPendingTableIds,
      _pendingQuotaInvoiceIds: nextPendingInvoiceIds,
      _pendingQuotaKotIds: nextPendingKotIds,
      _quotaFallbackActive: true
    };
    const cacheSaveRes = await saveStoreStateToPersistentCache(code, updatedState429);
    const durableWriteSucceeded = hasDurableAdapter
      ? Boolean(cacheSaveRes?.externalSaved || (process.env.BILLNAW_ALLOW_EPHEMERAL_QUOTA_FALLBACK === 'true' && cacheSaveRes?.diskSaved))
      : Boolean(cacheSaveRes?.diskSaved);

    if (!durableWriteSucceeded) {
      return {
        success: false,
        status: 503,
        quotaExceeded: true,
        retryable: true,
        storeCode: code,
        error: 'Firestore quota exceeded and durable fallback persistence failed. Please retry.'
      };
    }

    return {
      success: true,
      status: 200,
      quotaFallback: true,
      storeCode: code,
      syncedFields: currentFieldsKeys,
      staffCount: Array.isArray(finalStaffArray) ? finalStaffArray.length : 0,
      deletedStaffId: deletedIdStr || undefined,
      deletedStaffIds: deletedStaffIdSet.size > 0 ? Array.from(deletedStaffIdSet) : undefined,
      tableCount: hasTablesPayload ? Object.keys(payload.tables).length : undefined,
      historyCount: Array.isArray(fieldsToPatch.history) ? fieldsToPatch.history.length : (Array.isArray(payload.history) ? fullMergedHistory.length : undefined),
      archivedInvoicesCount: Array.isArray(payload.history) ? payload.history.length : undefined
    };
  };

  if (rootPatchError) {
    if (rootPatchStatus === 429) {
      return await _handle429QuotaFallback();
    }
    return {
      success: false,
      status: rootPatchStatus,
      error: rootPatchError,
      storeCode: code
    };
  }

  // FinOps Phase 3A Critical Subdoc Write Await Contract (ZERO fake 200!):
  // When retireRootDuplication is active, /tables, /invoices, /kots, and /inventory_stock/levels are the
  // SOLE authoritative Cloud Firestore writes — they MUST be awaited and verified BEFORE updating warm cache
  // or bumping settings/live_meta. Any HTTP 429 enters fail-closed Cloud Run 503 / durable fallback; any
  // non-429 persists only succeeded subdocs and returns the failure status without bumping live_meta.
  const criticalSubdocTasks = [];
  const postRootTasks = [];

  // Track explicit pending dirty subdoc IDs from any prior 429 quota fallback so recovery flushes 100% of
  // cached tables/invoices/kots even when the recovery request only touches an unrelated domain (e.g. menu/profile)!
  const isQuotaRecovery = Boolean(retireRootDuplication && cachedStore?._quotaFallbackActive);
  const pendingQuotaTableIdSet = new Set(
    isQuotaRecovery
      ? (Array.isArray(cachedStore?._pendingQuotaTableIds) && cachedStore._pendingQuotaTableIds.length > 0
          ? cachedStore._pendingQuotaTableIds
          : Object.keys(cachedStore?.tables || {}))
      : []
  );
  const pendingQuotaInvoiceIdSet = new Set(
    isQuotaRecovery
      ? (Array.isArray(cachedStore?._pendingQuotaInvoiceIds) && cachedStore._pendingQuotaInvoiceIds.length > 0
          ? cachedStore._pendingQuotaInvoiceIds
          : (Array.isArray(cachedStore?.history)
              ? cachedStore.history.slice(0, MAX_ROOT_HISTORY_COUNT).map(h => sanitizeSafeInvoiceId(h?.id || h?.billNo || h?.bill_no || h?.invoiceNo || '')).filter(Boolean)
              : []))
      : []
  );
  const pendingQuotaKotIdSet = new Set(
    isQuotaRecovery
      ? (Array.isArray(cachedStore?._pendingQuotaKotIds) && cachedStore._pendingQuotaKotIds.length > 0
          ? cachedStore._pendingQuotaKotIds
          : (Array.isArray(cachedStore?.kots)
              ? cachedStore.kots.slice(0, 50).map(k => _safeKotIdPre(k?.kot_id || k?.id || k?.kotId || '')).filter(Boolean)
              : []))
      : []
  );

  // 3. Prepare Tables Subcollection Writes (/{collection}/{storeCode}/tables/{tableId})
  let effectiveTablesToWrite = hasTablesPayload ? { ...payload.tables } : null;
  if (isQuotaRecovery && cachedStore?.tables && typeof cachedStore.tables === 'object') {
    for (const dirtyTId of pendingQuotaTableIdSet) {
      if (isSafeTableId(dirtyTId) && cachedStore.tables[dirtyTId] !== undefined && (!effectiveTablesToWrite || !Object.prototype.hasOwnProperty.call(effectiveTablesToWrite, dirtyTId))) {
        if (!effectiveTablesToWrite) effectiveTablesToWrite = {};
        effectiveTablesToWrite[dirtyTId] = cachedStore.tables[dirtyTId];
      }
    }
  }
  if (retireRootDuplication && payload.replaceTables && tablesPreRes?.map && typeof tablesPreRes.map === 'object') {
    const incomingReplaceKeys = new Set(
      (payload.tables && typeof payload.tables === 'object' && !Array.isArray(payload.tables))
        ? Object.keys(payload.tables).filter(isSafeTableId)
        : []
    );
    for (const oldTId of Object.keys(tablesPreRes.map)) {
      if (isSafeTableId(oldTId) && !incomingReplaceKeys.has(oldTId)) {
        const delTableUrl = `${base}/${collection}/${encodeURIComponent(code)}/tables/${encodeURIComponent(oldTId)}`;
        criticalSubdocTasks.push((async () => {
          try {
            const dr = await fetchWithTimeout(delTableUrl, { method: 'DELETE' });
            if (dr && (dr.ok || dr.status === 404)) return { kind: 'table_delete', id: oldTId, ok: true, status: 200 };
            return { kind: 'table_delete', id: oldTId, ok: false, status: dr?.status || 502, error: `Delete table ${oldTId} failed` };
          } catch (err) {
            return { kind: 'table_delete', id: oldTId, ok: false, status: 502, error: err?.message || `Delete table ${oldTId} error` };
          }
        })());
      }
    }
  }
  if (effectiveTablesToWrite) {
    const _tableSemanticKey = (tbl) => {
      if (!tbl || typeof tbl !== 'object' || Array.isArray(tbl)) return String(tbl ?? '');
      const items = Array.isArray(tbl.items) ? tbl.items.map(it => ({
        id: it?.id ?? null,
        name: it?.name ?? '',
        qty: Number(it?.qty ?? it?.quantity ?? 0),
        price: Number(it?.price ?? 0),
        gstRate: Number(it?.gstRate ?? 0),
        qtyKotPrinted: Number(it?.qtyKotPrinted ?? 0),
        notes: it?.notes || ''
      })) : [];
      return JSON.stringify({
        name: tbl.name || '',
        status: tbl.status || '',
        occupied: Boolean(tbl.occupied),
        tableSeq: tbl.tableSeq ?? null,
        tableSessionId: tbl.tableSessionId ?? null,
        orderId: tbl.orderId ?? null,
        clearedSessionId: tbl.clearedSessionId ?? null,
        lastOrderId: tbl.lastOrderId ?? null,
        kotPending: Boolean(tbl.kotPending),
        kotPrintedMap: (tbl.kotPrintedMap && typeof tbl.kotPrintedMap === 'object' && !Array.isArray(tbl.kotPrintedMap))
          ? Object.keys(tbl.kotPrintedMap).sort().map(k => [k, Number(tbl.kotPrintedMap[k] || 0)])
          : null,
        removedItemIds: Array.isArray(tbl.removedItemIds) ? tbl.removedItemIds : null,
        items,
        updatedAt: tbl.updatedAt ?? null,
        clearedAt: tbl.clearedAt ?? null,
        savedTime: tbl.savedTime ?? null,
        readyForBillingTime: tbl.readyForBillingTime ?? null,
        readyForBillingBy: tbl.readyForBillingBy ?? null,
        addonAddedAt: tbl.addonAddedAt ?? null,
        addonAddedBy: tbl.addonAddedBy || '',
        lastAddonItemName: tbl.lastAddonItemName || '',
        customer: tbl.customer || null,
        customerName: tbl.customerName || '',
        customerPhone: tbl.customerPhone || '',
        notes: tbl.notes || '',
        discount: tbl.discount || null
      });
    };
    const incomingTableEntries = Object.entries(effectiveTablesToWrite).filter(
      ([tId, tData]) => isSafeTableId(tId) && tData !== undefined && tData !== null && !Array.isArray(tData)
    );
    const isBulkTableUpload = incomingTableEntries.length > 5 && existingTablesBeforeMerge !== null;
    const maxAllowedFutureMs = Date.now() + 86400000;
    for (const [tId, tData] of incomingTableEntries) {
      const mergedTData = (mergedTables && Object.prototype.hasOwnProperty.call(mergedTables, tId)) ? mergedTables[tId] : tData;
      if (isBulkTableUpload && !pendingQuotaTableIdSet.has(tId) && Object.prototype.hasOwnProperty.call(existingTablesBeforeMerge, tId)) {
        try {
          const existingTbl = existingTablesBeforeMerge[tId];
          const existingHasStaleId = Boolean(
            existingTbl &&
            typeof existingTbl === 'object' &&
            existingTbl.id !== undefined &&
            existingTbl.id !== null &&
            String(existingTbl.id).trim() !== '' &&
            String(existingTbl.id).trim() !== String(tId)
          );
          if (!existingHasStaleId && _tableSemanticKey(existingTbl) === _tableSemanticKey(mergedTData)) {
            continue;
          }
        } catch (_) {}
      }
      const tableDocUrl = `${base}/${collection}/${encodeURIComponent(code)}/tables/${encodeURIComponent(tId)}`;
      let itemPayload;
      if (typeof mergedTData === 'object' && !Array.isArray(mergedTData)) {
        const rawTableTs = mergedTData.updatedAt ?? mergedTData.clearedAt ?? mergedTData.savedTime;
        const parsedTableTs = parseComparableTimestamp(rawTableTs);
        const safeUpdatedAt = (parsedTableTs !== null && parsedTableTs <= maxAllowedFutureMs)
          ? rawTableTs
          : (parsedTableTs !== null ? timestamp : undefined);
        itemPayload = { ...mergedTData, id: String(tId), _syncedAt: timestamp };
        if (safeUpdatedAt !== undefined) {
          itemPayload.updatedAt = safeUpdatedAt;
        } else {
          delete itemPayload.updatedAt;
        }
      } else {
        itemPayload = { id: String(tId), status: mergedTData, _syncedAt: timestamp };
      }
      const patchTableSubdoc = async () => {
        const reqOpts = {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: jsonToFirestoreFields(itemPayload) })
        };
        try {
          const res = await fetchWithTimeout(tableDocUrl, reqOpts);
          if (res && res.ok) return { kind: 'table', id: tId, ok: true, status: 200, data: mergedTData };
          const st = res?.status || 502;
          if (st === 400 || st === 403 || st === 429) {
            const errTxt = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
            return { kind: 'table', id: tId, ok: false, status: st, error: errTxt || `Table ${tId} patch failed (${st})` };
          }
          const retryRes = await fetchWithTimeout(tableDocUrl, reqOpts);
          if (retryRes && retryRes.ok) return { kind: 'table', id: tId, ok: true, status: 200, data: mergedTData };
          const retrySt = retryRes?.status || st;
          const retryErr = (retryRes && typeof retryRes.text === 'function') ? await retryRes.text().catch(() => '') : '';
          console.warn(`[SYNC REST] Table subdoc retry failed (${tId}): HTTP ${retrySt}`);
          return { kind: 'table', id: tId, ok: false, status: retrySt, error: retryErr || `Table ${tId} patch failed (${retrySt})` };
        } catch (err) {
          try {
            const retryRes = await fetchWithTimeout(tableDocUrl, reqOpts);
            if (retryRes && retryRes.ok) return { kind: 'table', id: tId, ok: true, status: 200, data: mergedTData };
            const retrySt = retryRes?.status || 502;
            const retryErr = (retryRes && typeof retryRes.text === 'function') ? await retryRes.text().catch(() => '') : '';
            console.warn(`[SYNC REST] Table subdoc retry failed (${tId}): HTTP ${retrySt}`);
            return { kind: 'table', id: tId, ok: false, status: retrySt, error: retryErr || err?.message || `Table ${tId} patch error` };
          } catch (retryErr) {
            console.warn(`[SYNC REST] Table subdoc patch notice (${tId}):`, retryErr?.message || err?.message || retryErr);
            return { kind: 'table', id: tId, ok: false, status: 502, error: retryErr?.message || err?.message || `Table ${tId} patch error` };
          }
        }
      };
      if (retireRootDuplication) {
        criticalSubdocTasks.push(patchTableSubdoc());
      } else {
        postRootTasks.push(patchTableSubdoc());
      }
    }
  }

  // 5. Prepare Invoices Subcollection Writes (/{collection}/{storeCode}/invoices/{invoiceId})
  let hasNewVoidOrEditTransition = false;
  let effectiveHistoryInput = (Array.isArray(payload.history) && payload.history.length > 0) ? payload.history : null;
  if (isQuotaRecovery && pendingQuotaInvoiceIdSet.size > 0 && Array.isArray(cachedStore?.history)) {
    const recoveredDirtyInvoices = cachedStore.history.filter(h => {
      const sid = sanitizeSafeInvoiceId(h?.id || h?.billNo || h?.bill_no || h?.invoiceNo || '');
      return sid && pendingQuotaInvoiceIdSet.has(sid);
    });
    if (recoveredDirtyInvoices.length > 0) {
      effectiveHistoryInput = effectiveHistoryInput ? [...effectiveHistoryInput, ...recoveredDirtyInvoices] : recoveredDirtyInvoices;
    }
  }
  if (effectiveHistoryInput && effectiveHistoryInput.length > 0) {
    const cachedHistoryMap = new Map();
    const rootExistingForDiff = (!retireRootDuplication && existingRootFields?.history) ? firestoreValueToJson(existingRootFields.history) : [];
    const baselineHistoryList = [
      ...(Array.isArray(rootExistingForDiff) ? rootExistingForDiff : []),
      ...subdocExistingHist,
      ...(isQuotaRecovery ? [] : (Array.isArray(cachedStore?.history) ? cachedStore.history : []))
    ];
    baselineHistoryList.forEach(item => {
      const key = String(item?.id || item?.billNo || item?.bill_no || item?.invoiceNo || '').trim();
      if (key) {
        cachedHistoryMap.set(key, _mergeBaselineOrderEntry(cachedHistoryMap.get(key), item));
      }
    });
    const verifiedBaselineInvIds = (retireRootDuplication && invoicesPreRes?.verifiedIds instanceof Set) ? invoicesPreRes.verifiedIds : null;
    const isBulkHistoryInput = Array.isArray(payload.history) && payload.history.length > 5;
    const isColdUnknownBaseline = !rootReadSucceeded && !(retireRootDuplication && invoicesPreRes?.ok) && cachedHistoryMap.size === 0 && !isQuotaRecovery;
    const coldRecentCutoffMs = Date.now() - (10 * 60 * 1000);

    const candidateOrders = (() => {
      const byKey = new Map();
      for (const ord of (sortedHistory || effectiveHistoryInput)) {
        if (!ord) continue;
        const k = String(ord.id || ord.billNo || ord.bill_no || ord.invoiceNo || '').trim();
        if (k && !byKey.has(k)) byKey.set(k, ord);
      }
      if (isQuotaRecovery && Array.isArray(effectiveHistoryInput)) {
        for (const ord of effectiveHistoryInput) {
          if (!ord) continue;
          const k = String(ord.id || ord.billNo || ord.bill_no || ord.invoiceNo || '').trim();
          if (k && !byKey.has(k)) byKey.set(k, ord);
        }
      }
      return Array.from(byKey.values());
    })();

    const ordersToArchive = candidateOrders
      .filter(order => {
        if (!order) return false;
        const key = String(order.id || order.billNo || order.bill_no || order.invoiceNo || '').trim();
        if (!key) return false;
        const safeId = sanitizeSafeInvoiceId(key);
        if (!safeId) return false;
        if (isQuotaRecovery && pendingQuotaInvoiceIdSet.has(safeId)) return true;
        const cached = cachedHistoryMap.get(key);
        const incomingVoid = _isServerOrderVoid(order);
        const incomingEditVer = _finiteEditVer(order);
        if (!cached) {
          if (incomingVoid || incomingEditVer > 0) hasNewVoidOrEditTransition = true;
          if (isColdUnknownBaseline) {
            const oTs = _parseServerOrderTs(order);
            return oTs === 0 || oTs >= coldRecentCutoffMs;
          }
          return true;
        }
        const cachedVoid = _isServerOrderVoid(cached);
        const cachedEditVer = _finiteEditVer(cached);
        if (incomingVoid && !cachedVoid) {
          hasNewVoidOrEditTransition = true;
          return true;
        }
        if (incomingEditVer > cachedEditVer) {
          hasNewVoidOrEditTransition = true;
        }
        if (cachedVoid && !incomingVoid) return false;
        const incVer = _finiteEditVer(order);
        const cacVer = _finiteEditVer(cached);
        if (incVer !== cacVer) return incVer > cacVer;
        if (_parseServerOrderTs(order) > _parseServerOrderTs(cached)) return true;
        return Boolean(_extractSafeWhatsappMetadata(cached, order, { allowOverwrite: false }));
      })
      .slice(0, isColdUnknownBaseline ? 5 : 50);

    for (const order of ordersToArchive) {
      if (!order) continue;
      const rawId = String(order.id || order.billNo || order.bill_no || order.invoiceNo || '').trim();
      const invId = sanitizeSafeInvoiceId(rawId);
      if (!invId) continue;
      const invoiceDocUrl = `${base}/${collection}/${encodeURIComponent(code)}/invoices/${encodeURIComponent(invId)}`;
      let safeCreatedAt = order.created_at || order.createdAt || order.settled_at;
      if (!safeCreatedAt && order.date) {
        const parsed = Date.parse(order.date);
        if (Number.isFinite(parsed)) safeCreatedAt = new Date(parsed).toISOString();
      }
      if (!safeCreatedAt) safeCreatedAt = timestamp;

      const isVoidArchive = _isServerOrderVoid(order);
      const cachedOrder = cachedHistoryMap.get(String(rawId));
      const hasCachedOrder = Boolean(cachedOrder);
      const isWaOnlyCashierPatch = Boolean(
        !isVoidArchive && hasCachedOrder && payload.allowVoidAndEdit === false && _extractSafeWhatsappMetadata(cachedOrder, order, { allowOverwrite: false })
      );
      const voidMaskParams = ['status', 'void_audit', 'void_reason', 'voided_by', 'voided_at', 'updatedAt', 'updated_at']
        .map(f => `updateMask.fieldPaths=${f}`)
        .join('&');
      const waMaskParams = ['customerPhone', 'whatsappSharedAt', 'whatsappShareCount']
        .map(f => `updateMask.fieldPaths=${f}`)
        .join('&');
      let targetInvoiceUrl = (isVoidArchive && (hasCachedOrder || canVoidOnly))
        ? `${invoiceDocUrl}?${voidMaskParams}`
        : (isWaOnlyCashierPatch ? `${invoiceDocUrl}?${waMaskParams}` : invoiceDocUrl);
      const isUnverifiedBulkCreate = Boolean(
        retireRootDuplication &&
        isBulkHistoryInput &&
        !isQuotaRecovery &&
        !isVoidArchive &&
        !hasCachedOrder &&
        _finiteEditVer(order) === 0 &&
        (!verifiedBaselineInvIds || !verifiedBaselineInvIds.has(invId))
      );
      const isCreateOnlyPrecond = Boolean((!isVoidArchive && !hasCachedOrder && payload.allowVoidAndEdit === false) || isUnverifiedBulkCreate);
      if (isCreateOnlyPrecond) {
        targetInvoiceUrl = `${invoiceDocUrl}?currentDocument.exists=false`;
      }
      const voidAuditPayload = order.void_audit || {
        void_reason: order.void_reason || 'Cancelled by Manager/Admin',
        voided_by_staff_id: String(order.voided_by || 'admin'),
        voided_at: order.voided_at || timestamp
      };
      const orderData = (isVoidArchive && (hasCachedOrder || canVoidOnly))
        ? {
            status: 'VOID',
            void_audit: voidAuditPayload,
            void_reason: order.void_reason || 'Cancelled by Manager/Admin',
            voided_by: order.voided_by || 'Admin',
            voided_at: order.voided_at || timestamp,
            updatedAt: timestamp,
            updated_at: timestamp
          }
        : isVoidArchive
          ? {
              ...order,
              id: order.id || invId,
              billNo: order.billNo || order.bill_no || invId,
              created_at: safeCreatedAt,
              status: 'VOID',
              void_audit: voidAuditPayload,
              void_reason: order.void_reason || 'Cancelled by Manager/Admin',
              voided_by: order.voided_by || 'Admin',
              voided_at: order.voided_at || timestamp,
              updatedAt: timestamp,
              updated_at: timestamp
            }
          : {
              ...order,
              id: order.id || invId,
              billNo: order.billNo || order.bill_no || invId,
              created_at: safeCreatedAt,
              updatedAt: timestamp,
              updated_at: timestamp,
              status: order.status || 'PAID'
            };
      const patchInvoiceSubdoc = async () => {
        try {
          const res = await fetchWithTimeout(targetInvoiceUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields: jsonToFirestoreFields(orderData) })
          });
          if (res && res.ok) return { kind: 'invoice', id: rawId, safeId: invId, ok: true, status: 200, data: order };
          const st = res?.status || 502;
          if (isCreateOnlyPrecond && (st === 409 || st === 412)) {
            return { kind: 'invoice', id: rawId, safeId: invId, ok: true, status: 200, conflictRejected: true };
          }
          const errTxt = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
          return { kind: 'invoice', id: rawId, safeId: invId, ok: false, status: st, error: errTxt || `Invoice ${invId} patch failed (${st})` };
        } catch (err) {
          return { kind: 'invoice', id: rawId, safeId: invId, ok: false, status: 502, error: err?.message || `Invoice ${invId} patch error` };
        }
      };
      if (retireRootDuplication) {
        criticalSubdocTasks.push(patchInvoiceSubdoc());
      } else {
        postRootTasks.push(patchInvoiceSubdoc());
      }
    }
  }

  // 7. Prepare Lightweight Menu Stock Levels Subcollection Write (/{collection}/{storeCode}/inventory_stock/levels)
  if (hasPendingStockSubdocWrite) {
    const patchStockSubdoc = async () => {
      try {
        const res = await _runStockDocPatchWithCas();
        return { kind: 'stock', id: 'levels', ok: Boolean(res?.ok), status: res?.status || (res?.ok ? 200 : 502), error: res?.error || '' };
      } catch (err) {
        return { kind: 'stock', id: 'levels', ok: false, status: 502, error: err?.message || 'inventory_stock fetch error' };
      }
    };
    if (retireRootDuplication || !hasRootFieldsToPatch) {
      criticalSubdocTasks.push(patchStockSubdoc());
    } else {
      postRootTasks.push(patchStockSubdoc());
    }
  }

  // 8. FinOps Phase 2 + 3A: Write Changed KOTs to /{collection}/{storeCode}/kots/{kotId}
  // Cold-container safety guard: when baseline is unknown (cold container + /kots GET failed), only write
  // KOTs updated within the last 10 minutes (prevents a 50-KOT write bomb on cold container startup!).
  let effectiveKotsToWrite = Array.isArray(mergedKotsList) && mergedKotsList.length > 0
    ? [...mergedKotsList]
    : (Array.isArray(fieldsToPatch.kots) && fieldsToPatch.kots.length > 0 ? [...fieldsToPatch.kots] : null);
  if (isQuotaRecovery && pendingQuotaKotIdSet.size > 0 && Array.isArray(cachedStore?.kots)) {
    const existingIdsInWrite = new Set((effectiveKotsToWrite || []).map(k => _safeKotIdPre(k?.kot_id || k?.id || k?.kotId || '')).filter(Boolean));
    const dirtyKots = cachedStore.kots.filter(k => {
      const sid = _safeKotIdPre(k?.kot_id || k?.id || k?.kotId || '');
      return sid && pendingQuotaKotIdSet.has(sid) && !existingIdsInWrite.has(sid);
    });
    if (dirtyKots.length > 0) {
      effectiveKotsToWrite = effectiveKotsToWrite ? [...effectiveKotsToWrite, ...dirtyKots] : dirtyKots;
    }
  }
  const _getKotSortTs = (k) => {
    const raw = k?.updated_at ?? k?.updatedAt ?? k?.created_at ?? k?.createdAt ?? 0;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    const p = raw ? Date.parse(raw) : 0;
    return Number.isFinite(p) && p > 0 ? p : 0;
  };
  if (effectiveKotsToWrite && effectiveKotsToWrite.length > 0) {
    const _kotDocKey = (k) => String(k?.kot_id || k?.id || k?.kotId || '').trim();
    const _safeKotDocId = (rawId) => {
      const cleaned = String(rawId || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
      if (!cleaned || cleaned === '__proto__' || cleaned === 'constructor' || cleaned === 'prototype') return '';
      return cleaned;
    };
    const _kotNumericTs = _getKotSortTs;
    const _kotSemanticKey = (k) => {
      if (!k || typeof k !== 'object') return '';
      const items = Array.isArray(k.items) ? k.items.map(it => ({
        id: it?.id ?? null,
        name: it?.name ?? '',
        qty: Number(it?.qty ?? it?.quantity ?? 0),
        notes: it?.notes || ''
      })) : [];
      return JSON.stringify({
        id: _safeKotDocId(_kotDocKey(k)),
        status: String(k.status || '').toUpperCase(),
        table: k.table ?? k.tableName ?? k.tableId ?? k.table_id ?? '',
        tableSessionId: k.tableSessionId ?? null,
        updatedAt: _kotNumericTs(k),
        printedAt: k.printedAt ?? null,
        servedAt: k.servedAt ?? null,
        cancelledAt: k.cancelledAt ?? null,
        notes: k.notes || k.comment || '',
        isAddon: Boolean(k.isAddon),
        orderType: k.orderType || '',
        items
      });
    };
    const existingKotSemMap = new Map();
    if (!isQuotaRecovery && Array.isArray(existingKotsBaseline)) {
      for (const ek of existingKotsBaseline) {
        const sId = _safeKotDocId(_kotDocKey(ek));
        if (sId) existingKotSemMap.set(sId, _kotSemanticKey(ek));
      }
    }
    const isColdUnknownKotBaseline = Boolean(
      retireRootDuplication &&
      !isQuotaRecovery &&
      !kotsPreRes?.ok &&
      existingKotSemMap.size === 0 &&
      effectiveKotsToWrite.length > 5
    );
    const coldKotCutoffMs = Date.now() - (10 * 60 * 1000);
    const maxKotFutureMs = Date.now() + 60000;
    const emittedKotSafeIds = new Set();
    let coldKotCount = 0;
    for (const kot of effectiveKotsToWrite) {
      const rawId = _kotDocKey(kot);
      const safeId = _safeKotDocId(rawId);
      if (!safeId || emittedKotSafeIds.has(safeId)) continue;
      emittedKotSafeIds.add(safeId);
      if (!pendingQuotaKotIdSet.has(safeId) && existingKotSemMap.has(safeId) && existingKotSemMap.get(safeId) === _kotSemanticKey(kot)) {
        continue;
      }
      if (isColdUnknownKotBaseline) {
        const kTs = _kotNumericTs(kot);
        if (kTs > 0 && kTs < coldKotCutoffMs) continue;
        if (coldKotCount >= 5) break;
        coldKotCount++;
      }
      const rawTs = _kotNumericTs(kot) || Date.now();
      const safeUpdatedMs = Math.min(rawTs, maxKotFutureMs);
      const kotDocUrl = `${base}/${collection}/${encodeURIComponent(code)}/kots/${encodeURIComponent(safeId)}`;
      const kotSubPayload = {
        ...kot,
        kot_id: safeId,
        id: safeId,
        storeCode: code,
        updatedAt: safeUpdatedMs,
        _syncedAt: timestamp
      };
      const patchKotSubdoc = async () => {
        try {
          const res = await fetchWithTimeout(kotDocUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields: jsonToFirestoreFields(kotSubPayload) })
          });
          if (res && res.ok) return { kind: 'kot', id: safeId, ok: true, status: 200, data: kotSubPayload };
          const st = res?.status || 502;
          const errTxt = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
          console.warn(`[SYNC REST] kots/${safeId} patch notice (${st})`);
          return { kind: 'kot', id: safeId, ok: false, status: st, error: errTxt || `KOT ${safeId} patch failed (${st})` };
        } catch (err) {
          console.warn(`[SYNC REST] kots/${safeId} patch notice:`, err?.message || err);
          return { kind: 'kot', id: safeId, ok: false, status: 502, error: err?.message || `KOT ${safeId} patch error` };
        }
      };
      if (retireRootDuplication) {
        criticalSubdocTasks.push(patchKotSubdoc());
      } else {
        postRootTasks.push(patchKotSubdoc());
      }
    }
  }

  // Await ALL critical subdoc writes BEFORE finalizing warm cache or bumping settings/live_meta!
  const conflictRejectedInvoiceIds = new Set();
  if (criticalSubdocTasks.length > 0) {
    const critResults = await Promise.all(criticalSubdocTasks);
    const crit429 = critResults.find(r => !r.ok && r.status === 429);
    if (crit429) {
      return await _handle429QuotaFallback();
    }
    for (const r of critResults) {
      if (r.kind === 'invoice' && r.conflictRejected) {
        if (r.id) conflictRejectedInvoiceIds.add(String(r.id));
        if (r.safeId) conflictRejectedInvoiceIds.add(String(r.safeId));
      }
    }
    const critFail = critResults.find(r => !r.ok);
    if (critFail) {
      // Persist ONLY subdocs that genuinely succeeded (never cache failed writes, never bump live_meta!)
      const partialState = { updatedAt: timestamp };
      let hasPartial = false;
      const okTables = critResults.filter(r => r.ok && r.kind === 'table' && r.data !== undefined);
      if (okTables.length > 0) {
        partialState.tables = {};
        for (const t of okTables) partialState.tables[t.id] = t.data;
        hasPartial = true;
      }
      const okKots = critResults.filter(r => r.ok && r.kind === 'kot' && r.data !== undefined);
      if (okKots.length > 0) {
        const baseKots = Array.isArray(cachedStore?.kots) ? [...cachedStore.kots] : [];
        const byId = new Map(baseKots.map(k => [String(k?.kot_id || k?.id || ''), k]));
        for (const k of okKots) byId.set(k.id, k.data);
        partialState.kots = Array.from(byId.values())
          .sort((a, b) => _getKotSortTs(b) - _getKotSortTs(a))
          .slice(0, 50);
        hasPartial = true;
      }
      const okInvoices = critResults.filter(r => r.ok && !r.conflictRejected && r.kind === 'invoice' && r.data !== undefined);
      if (okInvoices.length > 0) {
        const invMap = new Map();
        (Array.isArray(cachedStore?.history) ? cachedStore.history : []).forEach(h => {
          const hk = String(h?.id || h?.billNo || h?.bill_no || h?.invoiceNo || '').trim();
          if (hk) invMap.set(hk, h);
        });
        for (const inv of okInvoices) {
          invMap.set(String(inv.id), inv.data);
        }
        partialState.history = Array.from(invMap.values()).sort((a, b) => {
          const tA = new Date(a?.created_at || a?.createdAt || a?.settled_at || a?.date || a?.id || 0).getTime();
          const tB = new Date(b?.created_at || b?.createdAt || b?.settled_at || b?.date || b?.id || 0).getTime();
          return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
        });
        hasPartial = true;
      }
      if (hasPartial) {
        await saveStoreStateToPersistentCache(code, partialState).catch(() => null);
      }
      return {
        success: false,
        status: critFail.status || 502,
        error: critFail.error || 'Subcollection write failed',
        storeCode: code
      };
    }
  }
  if (conflictRejectedInvoiceIds.size > 0 && Array.isArray(fullMergedHistory)) {
    // Strip any 409/412-rejected client create attempts so they NEVER poison warm/persistent cache!
    const priorCachedByKey = new Map();
    (Array.isArray(cachedStore?.history) ? cachedStore.history : []).forEach(item => {
      const k = String(item?.id || item?.billNo || item?.bill_no || item?.invoiceNo || '').trim();
      if (k) priorCachedByKey.set(k, item);
    });
    fullMergedHistory = fullMergedHistory
      .map(item => {
        const rawK = String(item?.id || item?.billNo || item?.bill_no || item?.invoiceNo || '').trim();
        const safeK = sanitizeSafeInvoiceId(rawK);
        if (conflictRejectedInvoiceIds.has(rawK) || (safeK && conflictRejectedInvoiceIds.has(safeK))) {
          return priorCachedByKey.get(rawK) || null;
        }
        return item;
      })
      .filter(Boolean);
  }

  // Hydrate missing root fields from existingRootFields when rootReadSucceeded so partial cold writes
  // never poison the persistent cache with an incomplete skeleton lacking profile/staff/menu/tables!
  const hydratedRootSnapshot = {};
  if (rootReadSucceeded && existingRootFields && typeof existingRootFields === 'object') {
    const rootKeys = ['ownerEmail', 'profile', 'name', 'staff', 'deletedStaffIds', 'menu', 'deletedMenuIds', 'deletedMenuNames', 'menuVersion', 'categories', 'tables', 'history', 'expenses', 'customers', 'khata', 'kots', 'subscription'];
    for (const rk of rootKeys) {
      if (existingRootFields[rk] !== undefined) {
        hydratedRootSnapshot[rk] = firestoreValueToJson(existingRootFields[rk]);
      }
    }
  }

  // Root & critical subdoc writes succeeded on Firestore: seed mergedTablesState safely with isSafeTableId.
  const mergedTablesState = {};
  const effectiveMergedTablesSource = fieldsToPatch.tables || mergedTables;
  if (payload.replaceTables) {
    if (effectiveMergedTablesSource && typeof effectiveMergedTablesSource === 'object') {
      for (const [tId, tData] of Object.entries(effectiveMergedTablesSource)) {
        if (isSafeTableId(tId) && tData !== undefined && tData !== null) {
          mergedTablesState[tId] = tData;
        }
      }
    }
  } else if (usePerTableDotMask && hasTablesPayload && effectiveMergedTablesSource && typeof effectiveMergedTablesSource === 'object') {
    for (const [tId, tData] of Object.entries(effectiveMergedTablesSource)) {
      if (isSafeTableId(tId) && tData !== undefined && tData !== null) {
        mergedTablesState[tId] = tData;
      }
    }
  } else {
    if (hydratedRootSnapshot.tables && typeof hydratedRootSnapshot.tables === 'object') {
      for (const [tId, tData] of Object.entries(hydratedRootSnapshot.tables)) {
        if (isSafeTableId(tId) && tData !== undefined && tData !== null) mergedTablesState[tId] = _pinTableId(tData, tId);
      }
    }
    const canSettleCache = options.canSettleBills !== false;
    if (cachedStore?.tables && typeof cachedStore.tables === 'object') {
      for (const [tId, tData] of Object.entries(cachedStore.tables)) {
        if (isSafeTableId(tId) && tData !== undefined && tData !== null) {
          mergedTablesState[tId] = mergeTableEntry(mergedTablesState[tId], tData, { canSettleBills: canSettleCache, tableId: tId });
        }
      }
    }
    if (effectiveMergedTablesSource && typeof effectiveMergedTablesSource === 'object') {
      for (const [tId, tData] of Object.entries(effectiveMergedTablesSource)) {
        if (isSafeTableId(tId) && tData !== undefined && tData !== null) {
          mergedTablesState[tId] = mergeTableEntry(mergedTablesState[tId], tData, { canSettleBills: canSettleCache, tableId: tId });
        }
      }
    }
  }
  const effectiveStaff = (fieldsToPatch.staff !== undefined)
    ? fieldsToPatch.staff
    : (cachedStore?.staff !== undefined
        ? cachedStore.staff
        : (hydratedRootSnapshot.staff !== undefined ? hydratedRootSnapshot.staff : undefined));

  const fullCachedBase = (cachedStore && cachedStore._hasFullSnapshot === true) ? cachedStore : {};
  const partialCachedFallback = (cachedStore && !cachedStore._hasFullSnapshot) ? cachedStore : {};
  const mergedMenuForState = (fieldsToPatch.menu !== undefined)
    ? fieldsToPatch.menu
    : (hydratedRootSnapshot.menu !== undefined ? hydratedRootSnapshot.menu : (fullCachedBase.menu || partialCachedFallback.menu));
  const shouldPersistTablesInCache = Boolean(
    hasTablesPayload ||
    rootReadSucceeded ||
    (payload.tables && payload.replaceTables)
  );

  // 9. FinOps Phase 2 + Hotfix A: Compute exact liveMetaBumpMs BEFORE caching & patching settings/live_meta
  // so warm cache immediately satisfies peer ?metaVersion=<liveMetaBumpMs> pulls with 0 Firestore reads!
  const liveMetaKeysToBump = [];
  if (fieldsToPatch.profile && typeof fieldsToPatch.profile === 'object') liveMetaKeysToBump.push('profileVersion');
  if (fieldsToPatch.subscription && typeof fieldsToPatch.subscription === 'object') liveMetaKeysToBump.push('subVersion');
  if (Array.isArray(payload.customers) && payload.customers.length > 0) liveMetaKeysToBump.push('customersVersion');
  if (Array.isArray(payload.khata) && payload.khata.length > 0) liveMetaKeysToBump.push('khataVersion');
  if (Array.isArray(payload.expenses) && payload.expenses.length > 0) liveMetaKeysToBump.push('expensesVersion');
  if (hasNewVoidOrEditTransition) {
    liveMetaKeysToBump.push('voidVersion');
  }
  const liveMetaBumpMs = liveMetaKeysToBump.length > 0 ? Date.now() : 0;
  const liveMetaVersionsObj = {};
  if (liveMetaBumpMs > 0) {
    for (const k of liveMetaKeysToBump) liveMetaVersionsObj[k] = liveMetaBumpMs;
  }

  const updatedState = {
    ...partialCachedFallback,
    ...fullCachedBase,
    ...hydratedRootSnapshot,
    ...fieldsToPatch,
    ...(hydratedRootSnapshot.profile && !fieldsToPatch.profile ? { profile: _stripProfileCredentials(hydratedRootSnapshot.profile) } : {}),
    ...(mergedMenuForState !== undefined
      ? { menu: hasAnyStockLevels ? _overlayStockLevelsOnMenu(mergedMenuForState, carriedStockLevels, nowStockMs) : mergedMenuForState }
      : {}),
    ...(hasAnyStockLevels || deletedStockMaskIdSet.size > 0 || deletedCachedStockLevel ? { _stockLevels: carriedStockLevels } : {}),
    ...(resolvedAuthSecrets ? { _authSecrets: resolvedAuthSecrets } : {}),
    ...(needsAuthSecretsRead && authSecretsReadOk ? { _authSecretsAuthoritative: true } : {}),
    staff: Array.isArray(effectiveStaff) ? effectiveStaff.map(_stripStaffMemberCredentials) : effectiveStaff,
    history: fullMergedHistory.length > 0 ? fullMergedHistory : (hydratedRootSnapshot.history || []),
    ...(Array.isArray(mergedKotsList) ? { kots: mergedKotsList } : {}),
    ...(shouldPersistTablesInCache ? { tables: mergedTablesState } : { tables: undefined }),
    ...(payload.replaceTables ? { _replaceTables: true } : {}),
    ...(liveMetaBumpMs > 0 ? { _liveMetaVersion: liveMetaBumpMs, _liveMetaVersions: liveMetaVersionsObj } : {}),
    _pendingQuotaTableIds: [],
    _pendingQuotaInvoiceIds: [],
    _pendingQuotaKotIds: [],
    _hasFullSnapshot: Boolean((rootReadSucceeded && isFullRootRead) || cachedStore?._hasFullSnapshot),
    _quotaFallbackActive: false
  };

  postRootTasks.push(
    saveStoreStateToPersistentCache(code, updatedState)
  );

  const _stableSecretsJson = (val) => {
    if (!val || typeof val !== 'object') return JSON.stringify(val ?? null);
    if (Array.isArray(val)) return `[${val.map(_stableSecretsJson).join(',')}]`;
    const keys = Object.keys(val).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${_stableSecretsJson(val[k])}`).join(',')}}`;
  };
  const authSecretsChanged = !existingCloudAuthSecrets
    ? Boolean(resolvedAuthSecrets)
    : (
        _stableSecretsJson(existingCloudAuthSecretsProfile) !== _stableSecretsJson(mergedProfileSecrets) ||
        _stableSecretsJson(existingCloudAuthSecretsStaff) !== _stableSecretsJson(mergedStaffSecrets)
      );

  if (needsAuthSecretsRead && authSecretsReadOk && authSecretsChanged && (resolvedAuthSecrets || existingCloudAuthSecrets)) {
    const authSecretsPayload = {
      storeCode: code,
      updatedAt: timestamp,
      profile: mergedProfileSecrets,
      staff: mergedStaffSecrets
    };
    postRootTasks.push(
      fetchWithTimeout(authSecretsUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: jsonToFirestoreFields(authSecretsPayload) })
      }).catch((err) => {
        console.warn('[SYNC REST] private/auth_secrets patch notice:', err?.message || err);
      })
    );
  }

  // 2. Sync Staff Subcollection (/{collection}/{storeCode}/staff/{staffId})
  // Cost Guard: Only execute Firestore DELETE + staffSessions revoke PATCH for explicitly requested deletions
  // or quarantined IDs actually detected in existingStaff/payload.staff (eliminates 18 redundant ops/sync on clean stores!)
  if (deletedStaffIdSet.size > 0) {
    const existingStaffIds = new Set(
      [
        ...existingStaff,
        ...(Array.isArray(payload.staff) ? payload.staff : [])
      ].map(s => String(s?.id || s?.staffId || '').trim()).filter(Boolean)
    );
    const activeDeletionSet = new Set();
    for (const id of explicitDeletedStaffIdSet) activeDeletionSet.add(id);
    for (const id of deletedStaffIdSet) {
      if (existingStaffIds.has(id)) activeDeletionSet.add(id);
    }

    let idsToDelete = [];
    if (activeDeletionSet.size <= 10) {
      idsToDelete = Array.from(activeDeletionSet);
    } else {
      const bounded = new Set();
      if (deletedIdStr) bounded.add(deletedIdStr);
      for (const id of activeDeletionSet) {
        if (existingStaffIds.has(id)) bounded.add(id);
      }
      const recentSlice = Array.from(activeDeletionSet).slice(-10);
      for (const id of recentSlice) bounded.add(id);
      idsToDelete = Array.from(bounded);
    }

    for (const delId of idsToDelete) {
      postRootTasks.push((async () => {
        const delUrl = `${base}/${collection}/${encodeURIComponent(code)}/staff/${encodeURIComponent(delId)}`;
        const revokeSessionUrl = `${base}/${collection}/${encodeURIComponent(code)}/staffSessions/${encodeURIComponent(delId)}`;
        await Promise.allSettled([
          fetchWithTimeout(delUrl, { method: 'DELETE' }),
          fetchWithTimeout(revokeSessionUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              fields: jsonToFirestoreFields({
                staffId: delId,
                status: 'REVOKED',
                isLocked: true,
                revokedAt: timestamp,
                revokedReason: 'Staff profile removed by Admin'
              })
            })
          })
        ]);
      })());
    }
  }

  const staffToSubdoc = Array.isArray(finalStaffArray) ? finalStaffArray : (Array.isArray(payload.staff) ? payload.staff : []);
  const _staffSemanticKey = (st) => {
    if (!st || typeof st !== 'object') return '';
    return JSON.stringify({
      id: String(st.id ?? st.staffId ?? '').trim(),
      name: String(st.name ?? '').trim(),
      role: String(st.role ?? '').trim(),
      hasPin: Boolean(st.hasPin || st.pin || st.pinHash || st.pin_hash || st.hash),
      pinVersion: st.pinVersion ?? null,
      status: st.status ?? null,
      active: st.active ?? null,
      isActive: st.isActive ?? null,
      isLocked: Boolean(st.isLocked),
      mustChangePin: Boolean(st.mustChangePin === true),
      otpConsumed: st.otpConsumed !== undefined ? Boolean(st.otpConsumed) : !st.mustChangePin,
      stationProfile: st.stationProfile ?? null,
      allowedTabs: st.allowedTabs ?? null,
      phone: st.phone ?? null,
      email: st.email ?? null,
      permissions: st.permissions ?? null
    });
  };
  const existingStaffBaseline = (existingStaff.length > 0)
    ? existingStaff
    : (Array.isArray(cachedStore?.staff) ? cachedStore.staff : []);
  const existingStaffKeyMap = new Map();
  if ((rootReadSucceeded || existingStaffBaseline.length > 0) && payload.replaceStaff !== true) {
    for (const es of existingStaffBaseline) {
      const esId = String(es?.id || es?.staffId || '').trim();
      if (esId) existingStaffKeyMap.set(esId, _staffSemanticKey(es));
    }
  }
  for (const s of staffToSubdoc) {
    if (s && (s.id || s.staffId)) {
      const sId = String(s.id || s.staffId).trim();
      if (!sId || deletedStaffIdSet.has(sId)) continue;
      const sanitizedSubdoc = _stripStaffMemberCredentials(s);
      if (existingStaffKeyMap.size > 0 && existingStaffKeyMap.has(sId) && existingStaffKeyMap.get(sId) === _staffSemanticKey(sanitizedSubdoc)) {
        continue;
      }
      const subdocUrl = `${base}/${collection}/${encodeURIComponent(code)}/staff/${encodeURIComponent(sId)}`;
      postRootTasks.push(
        fetchWithTimeout(subdocUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: jsonToFirestoreFields({ ...sanitizedSubdoc, storeCode: code, updatedAt: timestamp }) })
        }).catch(() => null)
      );
    }
  }

  // 4. Sync Menu Metadata Subcollection (/{collection}/{storeCode}/menu_meta/version)
  // Cost Guard: Skip redundant PATCH when reload echoes an unchanged menuVersion & itemCount.
  if (fieldsToPatch.menuVersion !== undefined || Array.isArray(fieldsToPatch.menu) || Array.isArray(fieldsToPatch.categories)) {
    const finalVer = resolvedMenuVersion !== null ? resolvedMenuVersion : Date.now();
    const nextItemCount = Array.isArray(fieldsToPatch.menu) ? fieldsToPatch.menu.length : null;
    const itemCountUnchanged = (nextItemCount === null || existingCloudMenuCount === null || nextItemCount === existingCloudMenuCount);
    const shouldSkipMenuMetaPatch = Boolean(
      (rootReadSucceeded || existingCloudMenuVer > 0) &&
      existingCloudMenuVer > 0 &&
      finalVer === existingCloudMenuVer &&
      isUnchangedMenuEcho &&
      itemCountUnchanged
    );
    if (!shouldSkipMenuMetaPatch) {
      const metaDocUrl = `${base}/${collection}/${encodeURIComponent(code)}/menu_meta/version`;
      const metaFields = {
        version: finalVer,
        menuVersion: finalVer,
        updatedAt: timestamp,
        updatedBy: payload.profile?.name || payload.updatedBy || 'Admin'
      };
      if (Array.isArray(fieldsToPatch.menu)) {
        metaFields.itemCount = fieldsToPatch.menu.length;
      }
      postRootTasks.push(
        fetchWithTimeout(metaDocUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: jsonToFirestoreFields(metaFields) })
        }).catch((err) => {
          console.warn('[SYNC REST] menu_meta patch notice:', err?.message || err);
        })
      );
    }
  }

  // 6. Sync Daily Report Subcollection (/{collection}/{storeCode}/reports/{reportDate})
  if (payload.dailyReport && typeof payload.dailyReport === 'object') {
    const repDate = String(payload.dailyReport.date || '').trim() || timestamp.slice(0, 10);
    const safeRepId = repDate.replace(/[\/\s#?]/g, '_');
    const reportDocUrl = `${base}/${collection}/${encodeURIComponent(code)}/reports/${encodeURIComponent(safeRepId)}`;
    const reportData = {
      ...payload.dailyReport,
      date: repDate,
      storeCode: code,
      updatedAt: timestamp
    };
    postRootTasks.push(
      fetchWithTimeout(reportDocUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: jsonToFirestoreFields(reportData) })
      }).catch((err) => {
        console.warn('[SYNC REST] daily report patch notice:', err?.message || err);
      })
    );
  }

  if (liveMetaKeysToBump.length > 0) {
    postRootTasks.push(
      patchLiveMetaVersionDoc(code, liveMetaKeysToBump, liveMetaBumpMs).catch((err) => {
        console.warn('[SYNC REST] settings/live_meta bump notice:', err?.message || err);
      })
    );
  }

  await Promise.allSettled(postRootTasks);

  return {
    success: true,
    storeCode: code,
    syncedFields: currentFieldsKeys,
    liveMetaVersions: liveMetaBumpMs > 0 ? liveMetaVersionsObj : undefined,
    menuVersion: fieldsToPatch.menuVersion !== undefined ? fieldsToPatch.menuVersion : undefined,
    stockLevels: acceptedStockKeys > 0 ? { ...cleanStockLevels } : undefined,
    stockItemTimestamps: acceptedStockKeys > 0 ? { ...cleanItemTimestamps } : undefined,
    stockUpdatedAt: acceptedStockKeys > 0 ? nowStockMs : undefined,
    staleMenuRejected: staleMenuRejected || undefined,
    cloudMenuVersion: staleMenuRejected ? existingCloudMenuVer : undefined,
    staffCount: staffToSubdoc.length,
    deletedStaffId: deletedIdStr || undefined,
    deletedStaffIds: deletedStaffIdSet.size > 0 ? Array.from(deletedStaffIdSet) : undefined,
    tableCount: hasTablesPayload ? Object.keys(payload.tables).length : undefined,
    historyCount: Array.isArray(fieldsToPatch.history) ? fieldsToPatch.history.length : (Array.isArray(payload.history) ? fullMergedHistory.length : undefined),
    archivedInvoicesCount: Array.isArray(payload.history) ? payload.history.length : undefined
  };
}

export async function deleteStaffFromFirestoreREST(storeCode, staffId, remainingStaff = null) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, error: 'Tenant isolation error: valid storeCode required.' };
  }
  const code = cleanCode;
  const sId = String(staffId || '').trim();
  if (!sId) return { success: false, error: 'staffId is required' };
  let staffList = remainingStaff;
  if (!Array.isArray(staffList)) {
    const existing = await getStoreFromFirestoreREST(code, { forceRefresh: true });
    if (existing && Array.isArray(existing.staff)) {
      staffList = existing.staff.filter(s => String(s?.id || s?.staffId || '') !== sId);
    } else {
      staffList = [];
    }
  }
  return await syncStoreToFirestoreREST(code, {
    staff: staffList,
    replaceStaff: true,
    deletedStaffId: sId
  });
}

/**
 * Lightweight masked Firestore REST read for authoritative staff PIN & Active/Revoked verification.
 * Downloads ONLY staff/profile/deletedStaffIds/ownerEmail/storeCode (skipping menu, tables, history,
 * customers, and inventory_stock) so /api/auth/staff-token completes fast on mobile & serverless cold starts.
 */
/**
 * Discovers an existing shop document (including custom prefixes like PRO-CAFESK-0441 or SHOP_ABHIJITMODAK)
 * strictly owned by a verified caller email via Firestore REST :runQuery.
 * Fails closed: ONLY returns a storeCode whose document ownerEmail/profile.ownerEmail/profile.email
 * strictly equals the verified email.
 */
export async function findExistingStoreByOwnerEmailREST(email) {
  const cleanEmail = (typeof email === 'string') ? email.trim().toLowerCase() : '';
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { success: false, storeCode: null, lookupFailed: false };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, storeCode: null, lookupFailed: false };
  }

  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const runQueryUrl = `${base}:runQuery`;
  const RESERVED_DOC_IDS = new Set(['_auth', 'admin_pos', 'demo_pos', 'demo', 'default', 'platform', '__proto__', 'constructor', 'prototype']);
  let hadQueryError = false;

  const _queryCollectionByField = async (collectionId, fieldPath) => {
    try {
      const res = await fetchWithTimeout(runQueryUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId }],
            where: {
              fieldFilter: {
                field: { fieldPath },
                op: 'EQUAL',
                value: { stringValue: cleanEmail }
              }
            },
            select: {
              fields: [
                { fieldPath: 'storeCode' },
                { fieldPath: 'ownerEmail' },
                { fieldPath: 'profile' },
                { fieldPath: 'updatedAt' }
              ]
            },
            limit: 20
          }
        })
      });
      if (!res || !res.ok) {
        hadQueryError = true;
        return [];
      }
      const rows = await res.json();
      if (!Array.isArray(rows)) return [];
      const matches = [];
      for (const row of rows) {
        const doc = row?.document;
        if (!doc || !doc.name || !doc.fields) continue;
        const docId = String(doc.name.split('/').pop() || '').trim();
        if (!docId || !isSafeObjectKey(docId) || RESERVED_DOC_IDS.has(docId.toLowerCase()) || !/^[A-Za-z0-9_-]{3,64}$/.test(docId)) continue;
        // Enforce collection routing parity so discovered storeCode always maps back to this exact collection
        if (getStoreCollectionName(docId) !== collectionId) continue;
        const f = doc.fields;
        const profileObj = f.profile ? firestoreValueToJson(f.profile) : null;
        const topOwner = String(f.ownerEmail ? firestoreValueToJson(f.ownerEmail) : '').trim().toLowerCase();
        const profOwner = String(profileObj?.ownerEmail || '').trim().toLowerCase();
        // Strict ownership invariant: rely ONLY on authoritative ownerEmail / profile.ownerEmail (never mutable contact profile.email)
        const docOwner = topOwner || profOwner;
        if (!docOwner || docOwner !== cleanEmail) continue;
        const createdMs = Date.parse(doc.createTime || '') || Number.MAX_SAFE_INTEGER;
        const updatedStr = (f.updatedAt ? firestoreValueToJson(f.updatedAt) : null) || doc.updateTime || '';
        const updatedMs = Date.parse(updatedStr) || 0;
        matches.push({
          storeCode: docId,
          collection: collectionId,
          isSynthetic: isSyntheticTestStoreCode(docId),
          createdMs,
          updatedMs
        });
      }
      return matches;
    } catch (_) {
      hadQueryError = true;
      return [];
    }
  };

  // Query authoritative ownerEmail across root store collections concurrently (single-field index only)
  const primaryBatches = await Promise.all([
    _queryCollectionByField('shops', 'ownerEmail'),
    _queryCollectionByField('cafes', 'ownerEmail'),
    _queryCollectionByField('clients', 'ownerEmail')
  ]);
  let candidates = primaryBatches.flat();

  // Fallback for legacy docs that only stored authoritative email in profile.ownerEmail (never public contact profile.email)
  if (candidates.length === 0) {
    const profileBatches = await Promise.all([
      _queryCollectionByField('shops', 'profile.ownerEmail'),
      _queryCollectionByField('cafes', 'profile.ownerEmail'),
      _queryCollectionByField('clients', 'profile.ownerEmail')
    ]);
    candidates = profileBatches.flat();
  }

  if (candidates.length === 0) {
    return { success: false, storeCode: null, lookupFailed: hadQueryError };
  }

  // Prefer real non-synthetic customer stores first, then OLDEST original store (prevents newer decoy store poisoning)
  candidates.sort((a, b) => {
    if (a.isSynthetic !== b.isSynthetic) return a.isSynthetic ? 1 : -1;
    if (a.createdMs !== b.createdMs) return a.createdMs - b.createdMs;
    return b.updatedMs - a.updatedMs;
  });

  return {
    success: true,
    storeCode: candidates[0].storeCode,
    collection: candidates[0].collection,
    lookupFailed: false
  };
}

export async function getStoreAuthStateFromFirestoreREST(storeCode) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, error: 'Tenant isolation error: valid storeCode required.' };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, error: 'Firebase configuration missing on server' };
  }
  const collection = getStoreCollectionName(cleanCode);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const maskParams = ['staff', 'profile', 'deletedStaffIds', 'ownerEmail', 'storeCode', 'updatedAt']
    .map(f => `mask.fieldPaths=${encodeURIComponent(f)}`)
    .join('&');
  const url = `${base}/${collection}/${encodeURIComponent(cleanCode)}?${maskParams}`;
  const authSecretsUrl = `${base}/${collection}/${encodeURIComponent(cleanCode)}/private/auth_secrets`;

  const _applyDeletedTombstones = (staffArr, deletedArr) => {
    const list = Array.isArray(staffArr) ? staffArr : [];
    const delSet = new Set((Array.isArray(deletedArr) ? deletedArr : []).map(id => String(id ?? '').trim()).filter(Boolean));
    if (delSet.size === 0) return list;
    return list.filter(s => {
      const sid = String(s?.id ?? s?.staffId ?? '').trim();
      return !sid || !delSet.has(sid);
    });
  };

  try {
    const [res, authSecretsRes, cached] = await Promise.all([
      fetchWithTimeout(url).catch(() => null),
      fetchWithTimeout(authSecretsUrl).catch(() => null),
      getStoreStateFromPersistentCache(cleanCode).catch(() => null)
    ]);

    let cloudAuthSecrets = null;
    if (authSecretsRes && authSecretsRes.ok && typeof authSecretsRes.json === 'function') {
      try {
        const secDoc = await authSecretsRes.json();
        if (secDoc && secDoc.fields) {
          cloudAuthSecrets = firestoreValueToJson({ mapValue: { fields: secDoc.fields } });
        }
      } catch (_) {}
    }

    if (!res || !res.ok) {
      const status = res?.status || 502;
      if (status !== 404 && cached && cached._quotaFallbackActive === true) {
        const delIds = Array.isArray(cached.deletedStaffIds) ? cached.deletedStaffIds : [];
        const mergedCached = _mergeSecretsIntoAuthState(
          cached.profile || null,
          _applyDeletedTombstones(cached.staff, delIds),
          cached._authSecrets || cloudAuthSecrets
        );
        return sanitizeStaffForTenant(cleanCode, {
          success: true,
          storeCode: cleanCode,
          ownerEmail: cached.ownerEmail || cached.profile?.ownerEmail || null,
          profile: mergedCached.profile,
          staff: mergedCached.staff,
          deletedStaffIds: delIds,
          updatedAt: cached.updatedAt || null,
          _fromCache: false,
          _quotaFallbackActive: true,
          _maskedAuthState: true
        });
      }
      const errText = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
      return { success: false, status, error: errText || 'Firestore auth-state fetch failed' };
    }

    const rawDoc = await res.json();
    const fields = rawDoc?.fields || {};
    const fsProfile = fields.profile ? firestoreValueToJson(fields.profile) : null;
    const fsOwnerEmail = (fields.ownerEmail ? firestoreValueToJson(fields.ownerEmail) : null) || fsProfile?.ownerEmail || fsProfile?.email || null;
    const fsStaff = fields.staff ? firestoreValueToJson(fields.staff) : [];
    const fsDeletedStaffIds = fields.deletedStaffIds ? firestoreValueToJson(fields.deletedStaffIds) : [];
    const fsUpdatedAt = fields.updatedAt ? firestoreValueToJson(fields.updatedAt) : null;

    const cTime = Date.parse(cached?.updatedAt || 0) || 0;
    const fTime = Date.parse(fsUpdatedAt || 0) || 0;
    const useCacheOverlay = Boolean(
      cached && (
        cached._quotaFallbackActive === true ||
        (cTime > fTime && (Array.isArray(cached.staff) || (cached.profile && typeof cached.profile === 'object')))
      )
    );

    const resolvedProfileBase = useCacheOverlay && cached.profile ? cached.profile : fsProfile;
    const resolvedStaffBase = useCacheOverlay && Array.isArray(cached.staff) ? cached.staff : (Array.isArray(fsStaff) ? fsStaff : []);
    const resolvedDeletedIds = Array.from(new Set([
      ...(Array.isArray(fsDeletedStaffIds) ? fsDeletedStaffIds : []),
      ...(useCacheOverlay && Array.isArray(cached.deletedStaffIds) ? cached.deletedStaffIds : [])
    ].map(id => String(id ?? '').trim()).filter(Boolean)));

    // Legacy read-fallback: if private/auth_secrets was absent and root staff lacks hashes, inspect /staff subcollection
    let legacyStaffMap = null;
    const hasSecretStaffEntries = Boolean(cloudAuthSecrets?.staff && Object.keys(cloudAuthSecrets.staff).length > 0);
    const hasRootStaffHashes = Array.isArray(resolvedStaffBase) && resolvedStaffBase.some(s => (
      s && (s.pin_hash || s.pinHash || s.hash || s.otpHash || s.initialOtp || (s.pin !== undefined && s.pin !== null && String(s.pin).trim() !== ''))
    ));
    if (!hasSecretStaffEntries && !hasRootStaffHashes && resolvedStaffBase.some(s => s && s.hasPin === true)) {
      try {
        const staffSubRes = await fetchWithTimeout(`${base}/${collection}/${encodeURIComponent(cleanCode)}/staff?pageSize=100`).catch(() => null);
        if (staffSubRes && staffSubRes.ok && typeof staffSubRes.json === 'function') {
          const staffSubJson = await staffSubRes.json();
          if (Array.isArray(staffSubJson?.documents)) {
            legacyStaffMap = new Map();
            for (const sDoc of staffSubJson.documents) {
              const docId = sDoc?.name ? String(sDoc.name.split('/').pop() || '').trim() : '';
              const sObj = sDoc?.fields ? firestoreValueToJson({ mapValue: { fields: sDoc.fields } }) : null;
              const sId = String(sObj?.id ?? sObj?.staffId ?? docId).trim();
              if (sId && sObj) legacyStaffMap.set(sId, sObj);
            }
          }
        }
      } catch (_) {}
    }

    const effectiveAuthSecrets = useCacheOverlay && cached?._authSecrets
      ? {
          profile: { ...(cloudAuthSecrets?.profile || {}), ...(cached._authSecrets.profile || {}) },
          staff: { ...(cloudAuthSecrets?.staff || {}), ...(cached._authSecrets.staff || {}) }
        }
      : (cloudAuthSecrets || cached?._authSecrets || null);

    const mergedAuth = _mergeSecretsIntoAuthState(
      resolvedProfileBase,
      _applyDeletedTombstones(resolvedStaffBase, resolvedDeletedIds),
      effectiveAuthSecrets,
      legacyStaffMap
    );

    // Fail closed on empty/uninitialized skeleton docs (no profile and no staff) so default '1234' is never enabled
    const hasProfileData = Boolean(mergedAuth.profile && typeof mergedAuth.profile === 'object' && Object.keys(mergedAuth.profile).length > 0);
    if (!hasProfileData && mergedAuth.staff.length === 0) {
      return { success: false, status: 404, error: 'Store auth state is uninitialized.' };
    }

    return sanitizeStaffForTenant(cleanCode, {
      success: true,
      storeCode: cleanCode,
      ownerEmail: (useCacheOverlay ? (cached.ownerEmail || mergedAuth.profile?.ownerEmail) : null) || fsOwnerEmail,
      profile: mergedAuth.profile,
      staff: mergedAuth.staff,
      deletedStaffIds: resolvedDeletedIds,
      updatedAt: useCacheOverlay ? (cached.updatedAt || fsUpdatedAt) : fsUpdatedAt,
      _fromCache: false,
      _maskedAuthState: true
    });
  } catch (err) {
    return { success: false, error: err?.message || 'Firestore auth-state fetch failed' };
  }
}

export async function getStoreFromFirestoreREST(storeCode, options = {}) {
  const {
    fullHistory = false,
    since = null,
    forceRefresh = false,
    metaVersion = 0,
    canBypassCache = null
  } = (typeof options === 'object' && options !== null) ? options : {};
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, error: 'Tenant isolation error: valid storeCode required.' };
  }
  const code = cleanCode;
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, error: 'Firebase configuration missing on server' };
  }

  const sinceMs = parseComparableTimestamp(since);
  const rawMetaVerNum = Number(metaVersion || 0);
  const requiredMetaTs = (Number.isFinite(rawMetaVerNum) && rawMetaVerNum > 0) ? Math.floor(rawMetaVerNum) : 0;
  const buildCachedStoreResponse = (cachedObj) => stripCredentialsFromStorePayload(sanitizeStaffForTenant(code, {
    success: true,
    storeCode: code,
    ownerEmail: cachedObj.ownerEmail || cachedObj.profile?.ownerEmail || null,
    profile: cachedObj.profile || null,
    logo: cachedObj.profile?.logo || cachedObj.logo || null,
    upiId: cachedObj.profile?.upiId || cachedObj.upiId || null,
    showQr: cachedObj.profile?.showQr !== undefined ? cachedObj.profile.showQr : (cachedObj.showQr !== undefined ? cachedObj.showQr : null),
    qrMode: _normalizeQrModeOrNull(cachedObj.profile?.qrMode ?? cachedObj.qrMode),
    staff: Array.isArray(cachedObj.staff) ? cachedObj.staff : [],
    deletedStaffIds: cachedObj.deletedStaffIds || [],
    menu: cachedObj.menu || [],
    deletedMenuIds: cachedObj.deletedMenuIds || [],
    deletedMenuNames: cachedObj.deletedMenuNames || [],
    menuVersion: cachedObj.menuVersion || 0,
    categories: cachedObj.categories || [],
    tables: cachedObj.tables || {},
    history: fullHistory ? (cachedObj.history || []) : (cachedObj.history || []).slice(0, MAX_ROOT_HISTORY_COUNT),
    expenses: cachedObj.expenses || [],
    customers: cachedObj.customers || [],
    khata: cachedObj.khata || [],
    kots: cachedObj.kots || [],
    subscription: cachedObj.subscription || null,
    updatedAt: cachedObj.updatedAt || new Date().toISOString(),
    _fromCache: true,
    _hasFullSnapshot: Boolean(cachedObj._hasFullSnapshot)
  }));

  const maybeNotModified = (payloadObj) => {
    if (sinceMs !== null && payloadObj && payloadObj.updatedAt) {
      const currentMs = parseComparableTimestamp(payloadObj.updatedAt);
      if (currentMs !== null && currentMs <= sinceMs) {
        return {
          success: true,
          storeCode: code,
          notModified: true,
          updatedAt: payloadObj.updatedAt
        };
      }
    }
    return payloadObj;
  };

  // Phase 1 + Hotfix A Cache-First Check: serve complete snapshots (_hasFullSnapshot === true) within
  // STORE_CACHE_TTL_MS with 0 Firestore reads whenever _liveMetaVersion satisfies requiredMetaTs.
  const cached = await getStoreStateFromPersistentCache(code);
  const cachedWithinTtl = Boolean(
    cached &&
    cached._hasFullSnapshot === true &&
    !cached._quotaFallbackActive &&
    typeof cached._cachedAt === 'number' &&
    (Date.now() - cached._cachedAt) < STORE_CACHE_TTL_MS
  );
  const cachedMetaVer = Number(cached?._liveMetaVersion || 0);
  const needsMetaRefresh = Boolean(requiredMetaTs > 0 && cachedMetaVer < requiredMetaTs);
  if (!forceRefresh && cachedWithinTtl && !needsMetaRefresh) {
    return maybeNotModified(buildCachedStoreResponse(cached));
  }

  const retireRootDuplication = process.env.BILLNAW_KEEP_ROOT_DUPLICATION !== 'true';
  const hydFlags = retireRootDuplication
    ? `${options.skipInvoiceHydration === true ? 'K' : 'H'}`
    : `${options.skipInvoiceHydration === true ? 'K' : 'H'}:${options.hydrateInvoices === true ? 'I' : '0'}:${options.hydrateKots === true ? 'T' : '0'}:${options.hydrateSubcollections === true ? 'S' : '0'}`;
  const flightKey = `${code}|${fullHistory ? 'F' : 'S'}|${hydFlags}|${retireRootDuplication ? 'P3' : 'P2'}`;

  // Single-flight read coalescing: concurrent cold or metaVersion-triggered pulls share ONE Firestore read;
  // followers requiring a strictly newer metaVersion than the in-flight read's startedAt await the active
  // flight and run one follow-up refresh if warm cache is still behind.
  if (!forceRefresh && _storeReadInFlight.has(flightKey)) {
    const activeFlight = _storeReadInFlight.get(flightKey);
    const sharedRes = await activeFlight.promise;
    const canReuseShared = requiredMetaTs === 0 || activeFlight.startedAt >= requiredMetaTs || (activeFlight.requiredMetaTs >= requiredMetaTs);
    if (canReuseShared) {
      return maybeNotModified(sharedRes);
    }
    const postFlightMem = serverStoreMemoryCache.get(code);
    if (postFlightMem && Number(postFlightMem._liveMetaVersion || 0) >= requiredMetaTs) {
      return maybeNotModified(buildCachedStoreResponse(postFlightMem));
    }
  }

  // Rate-limit only actual cache-bypassing metaVersion misses (warm RAM hits & single-flight followers cost 0 tokens)
  if (!forceRefresh && cachedWithinTtl && needsMetaRefresh && typeof canBypassCache === 'function' && !canBypassCache()) {
    return maybeNotModified(buildCachedStoreResponse(cached));
  }

  const collection = getStoreCollectionName(code);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const rootUrl = `${base}/${collection}/${encodeURIComponent(code)}`;

  const executeRead = async () => {
    const readStartedAt = Date.now();
    try {
      const res = await fetchWithTimeout(rootUrl);
      if (!res.ok) {
        if (cached && (cached._quotaFallbackActive || cached._hasFullSnapshot === true)) {
          return buildCachedStoreResponse(cached);
        }
        return { success: false, status: res.status, error: await res.text() };
      }
      const rawDoc = await res.json();
      const fields = rawDoc.fields || {};
      const profileObj = fields.profile ? firestoreValueToJson(fields.profile) : null;
      const ownerEmail = (fields.ownerEmail ? firestoreValueToJson(fields.ownerEmail) : null) || profileObj?.ownerEmail || profileObj?.email || null;
      const parsedHistory = fields.history ? firestoreValueToJson(fields.history) : [];
      let parsedMenu = fields.menu ? firestoreValueToJson(fields.menu) : [];
      // Cost Guard: Only read /inventory_stock/levels when the shop actually has trackStock items
      // (0 extra Firestore reads for shops that don't use stock tracking).
      const hasTrackedStockItems = Array.isArray(parsedMenu) && parsedMenu.some(m => m && m.trackStock === true);
      if (hasTrackedStockItems) {
        try {
          const stockRes = await fetchWithTimeout(`${rootUrl}/inventory_stock/levels`).catch(() => null);
          if (stockRes && stockRes.ok) {
            const stockDoc = await stockRes.json();
            const stockLevels = stockDoc?.fields?.levels ? firestoreValueToJson(stockDoc.fields.levels) : null;
            const stockItemTimestamps = stockDoc?.fields?.itemTimestamps ? firestoreValueToJson(stockDoc.fields.itemTimestamps) : null;
            const stockDocUpdatedAtStr = stockDoc?.fields?.updatedAt ? firestoreValueToJson(stockDoc.fields.updatedAt) : '';
            const stockDocUpdatedAtMs = stockDocUpdatedAtStr ? (Date.parse(stockDocUpdatedAtStr) || 0) : 0;
            if (stockLevels && typeof stockLevels === 'object' && !Array.isArray(stockLevels)) {
              parsedMenu = parsedMenu.map(m => {
                if (!m || m.trackStock !== true || m.id === undefined) return m;
                const k = String(m.id);
                if (!FORBIDDEN_STOCK_KEYS.has(k) && _hasOwn(stockLevels, k)) {
                  const numQty = _parseNonNegativeFiniteQty(stockLevels[k]);
                  const rawPerItemTs = _hasOwn(stockItemTimestamps, k) ? _parsePositiveTs(stockItemTimestamps[k]) : null;
                  const perItemTs = rawPerItemTs !== null ? rawPerItemTs : stockDocUpdatedAtMs;
                  const itemStockUpdatedAtMs = _parsePositiveTs(m.stockUpdatedAt) || 0;
                  const isTsFresh = itemStockUpdatedAtMs === 0 ? true : (perItemTs > 0 && perItemTs >= itemStockUpdatedAtMs);
                  if (numQty !== null && isTsFresh) {
                    return { ...m, stockQty: numQty, stock: numQty, ...(perItemTs ? { stockUpdatedAt: perItemTs } : {}) };
                  }
                }
                return m;
              });
            }
          }
        } catch (_) {}
      }
      const baseResult = {
        success: true,
        storeCode: code,
        ownerEmail,
        profile: profileObj,
        logo: profileObj?.logo || null,
        upiId: profileObj?.upiId || null,
        showQr: profileObj?.showQr !== undefined ? profileObj.showQr : (profileObj ? true : null),
        qrMode: _normalizeQrModeOrNull(profileObj?.qrMode),
        staff: fields.staff ? firestoreValueToJson(fields.staff) : [],
        deletedStaffIds: fields.deletedStaffIds ? firestoreValueToJson(fields.deletedStaffIds) : [],
        menu: parsedMenu,
        deletedMenuIds: fields.deletedMenuIds ? firestoreValueToJson(fields.deletedMenuIds) : [],
        deletedMenuNames: fields.deletedMenuNames ? firestoreValueToJson(fields.deletedMenuNames) : [],
        menuVersion: fields.menuVersion ? firestoreValueToJson(fields.menuVersion) : 0,
        categories: fields.categories ? firestoreValueToJson(fields.categories) : [],
        tables: fields.tables ? firestoreValueToJson(fields.tables) : {},
        history: fullHistory ? parsedHistory : (Array.isArray(parsedHistory) ? parsedHistory.slice(0, MAX_ROOT_HISTORY_COUNT) : []),
        expenses: fields.expenses ? firestoreValueToJson(fields.expenses) : [],
        customers: fields.customers ? firestoreValueToJson(fields.customers) : [],
        khata: fields.khata ? firestoreValueToJson(fields.khata) : [],
        kots: fields.kots ? firestoreValueToJson(fields.kots) : [],
        subscription: fields.subscription ? firestoreValueToJson(fields.subscription) : null,
        updatedAt: fields.updatedAt ? firestoreValueToJson(fields.updatedAt) : rawDoc.updateTime
      };

      // FinOps Phase 2 + 3A: Hydrate authoritative /tables, /kots, and /invoices subcollections.
      // When retireRootDuplication is active, force /kots & /invoices hydration even if stale Phase-2 root arrays still exist!
      const needKotsHydration = retireRootDuplication || (!Array.isArray(baseResult.kots) || baseResult.kots.length === 0) || options.hydrateKots === true || options.hydrateSubcollections === true;
      const needInvoicesHydration = options.skipInvoiceHydration !== true && (
        retireRootDuplication ||
        (!Array.isArray(baseResult.history) || baseResult.history.length === 0) ||
        options.hydrateInvoices === true ||
        options.hydrateSubcollections === true
      );
      const fetchKotsSubcollection = async () => {
        try {
          const rqRes = await fetchWithTimeout(`${rootUrl}:runQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              structuredQuery: {
                from: [{ collectionId: 'kots' }],
                orderBy: [{ field: { fieldPath: 'updatedAt' }, direction: 'DESCENDING' }],
                limit: 50
              }
            })
          }).catch(() => null);
          if (rqRes && rqRes.ok && typeof rqRes.json === 'function') {
            const rows = await rqRes.json().catch(() => null);
            if (Array.isArray(rows)) {
              const docs = rows.filter(r => r && r.document && r.document.fields).map(r => r.document);
              if (docs.length > 0) return { ok: true, documents: docs };
            }
          }
        } catch (_) {}
        try {
          const r = await fetchWithTimeout(`${rootUrl}/kots?pageSize=50`);
          if (r && r.status === 404) return { ok: true, documents: [] };
          if (r && r.ok && typeof r.json === 'function') {
            const data = await r.json().catch(() => null);
            return { ok: true, documents: Array.isArray(data?.documents) ? data.documents : [] };
          }
          return { ok: false, documents: [] };
        } catch (_) {
          return { ok: false, documents: [] };
        }
      };

      const [tablesSubRes, kotsSubRes, invoicesSubRes] = await Promise.all([
        fetchWithTimeout(`${rootUrl}/tables?pageSize=100`)
          .then(async (r) => {
            if (r && r.status === 404) return { ok: true, data: { documents: [] } };
            if (r && r.ok && typeof r.json === 'function') return { ok: true, data: await r.json().catch(() => null) };
            return { ok: false, data: null };
          })
          .catch(() => ({ ok: false, data: null })),
        needKotsHydration ? fetchKotsSubcollection() : Promise.resolve({ ok: true, documents: [] }),
        needInvoicesHydration
          ? getInvoicesFromFirestoreREST(code, { pageSize: MAX_ROOT_HISTORY_COUNT }).catch(() => ({ success: false }))
          : Promise.resolve({ success: true, invoices: [] })
      ]);

      const subcollectionHydrationOk = Boolean(
        tablesSubRes?.ok &&
        (!needKotsHydration || kotsSubRes?.ok) &&
        (!needInvoicesHydration || invoicesSubRes?.success)
      );

      const resolvedTables = { ...(baseResult.tables || {}) };
      let latestSubdocUpdatedMs = Date.parse(baseResult.updatedAt || 0) || 0;
      if (tablesSubRes?.ok && tablesSubRes.data && Array.isArray(tablesSubRes.data.documents)) {
        for (const doc of tablesSubRes.data.documents) {
          const docId = doc?.name ? doc.name.split('/').pop() : '';
          if (!docId || !isSafeTableId(docId) || !doc.fields) continue;
          const subTbl = firestoreValueToJson({ mapValue: { fields: doc.fields } });
          if (subTbl && typeof subTbl === 'object') {
            resolvedTables[docId] = mergeTableEntry(resolvedTables[docId], subTbl, { tableId: docId });
            const subSyncMs = parseComparableTimestamp(subTbl._syncedAt || subTbl.updatedAt || doc.updateTime) || 0;
            if (subSyncMs > latestSubdocUpdatedMs) latestSubdocUpdatedMs = subSyncMs;
          }
        }
      }
      if (kotsSubRes?.ok && Array.isArray(kotsSubRes.documents) && kotsSubRes.documents.length > 0) {
        const subKots = kotsSubRes.documents
          .filter(d => d && d.fields)
          .map(d => {
            const kId = d.name ? d.name.split('/').pop() : '';
            const parsed = firestoreValueToJson({ mapValue: { fields: d.fields } });
            const kSyncMs = parseComparableTimestamp(parsed?._syncedAt || parsed?.updatedAt || parsed?.updated_at || d.updateTime) || 0;
            if (kSyncMs > latestSubdocUpdatedMs) latestSubdocUpdatedMs = kSyncMs;
            return { id: kId, kot_id: parsed?.kot_id || kId, ...parsed };
          });
        const kotMap = new Map();
        const getKTs = (k) => {
          const raw = k?.updated_at ?? k?.updatedAt ?? k?.created_at ?? k?.createdAt ?? 0;
          if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
          const p = raw ? Date.parse(raw) : 0;
          return Number.isFinite(p) ? p : 0;
        };
        const isTerminalKotStatus = (k) => {
          const st = String(k?.status || '').trim().toUpperCase();
          return st === 'SERVED' || st === 'CANCELLED';
        };
        (Array.isArray(baseResult.kots) ? baseResult.kots : []).forEach(k => {
          const key = String(k?.kot_id || k?.id || '').trim();
          if (key) kotMap.set(key, k);
        });
        // Authoritative /kots subdocs always override stale root KOTs on terminal status (SERVED/CANCELLED) or newer/equal timestamp
        subKots.forEach(k => {
          const key = String(k?.kot_id || k?.id || '').trim();
          if (!key) return;
          const prev = kotMap.get(key);
          if (!prev) {
            kotMap.set(key, k);
          } else if (isTerminalKotStatus(k) && !isTerminalKotStatus(prev)) {
            kotMap.set(key, { ...prev, ...k });
          } else if (!isTerminalKotStatus(prev) && getKTs(k) >= getKTs(prev)) {
            kotMap.set(key, { ...prev, ...k });
          } else if (isTerminalKotStatus(k) && isTerminalKotStatus(prev) && getKTs(k) >= getKTs(prev)) {
            kotMap.set(key, { ...prev, ...k });
          }
        });
        baseResult.kots = Array.from(kotMap.values()).sort((a, b) => getKTs(b) - getKTs(a)).slice(0, 50);
      }
      if (invoicesSubRes && invoicesSubRes.success && Array.isArray(invoicesSubRes.invoices) && invoicesSubRes.invoices.length > 0) {
        const invMap = new Map();
        const isInvVoid = (o) => {
          const st = String(o?.status || '').trim().toUpperCase();
          return st === 'VOID' || st === 'CANCELLED' || o?.isVoided === true || o?.voided === true || Boolean(o?.void_audit);
        };
        const getInvComparableTs = (o) => parseComparableTimestamp(o?.updatedAt || o?.updated_at || o?.voided_at || o?.editedAt || o?.settled_at || o?.created_at || o?.createdAt || o?.date) || 0;
        const mergeWaMeta = (baseInv, peerInv) => {
          if (!baseInv || !peerInv || isInvVoid(baseInv)) return baseInv;
          const out = { ...baseInv };
          let changed = false;
          if (!out.customerPhone && typeof peerInv.customerPhone === 'string' && peerInv.customerPhone.trim()) {
            out.customerPhone = peerInv.customerPhone;
            changed = true;
          }
          if (Number(peerInv.whatsappSharedAt || 0) > Number(out.whatsappSharedAt || 0)) {
            out.whatsappSharedAt = Number(peerInv.whatsappSharedAt);
            changed = true;
          }
          if (Number(peerInv.whatsappShareCount || 0) > Number(out.whatsappShareCount || 0)) {
            out.whatsappShareCount = Number(peerInv.whatsappShareCount);
            changed = true;
          }
          return changed ? out : baseInv;
        };
        (Array.isArray(baseResult.history) ? baseResult.history : []).forEach(h => {
          const k = String(h?.id || h?.billNo || h?.bill_no || h?.invoiceNo || '').trim();
          if (k) invMap.set(k, h);
        });
        // Authoritative /invoices subcollection overlays VOID, higher editVersion, newer updatedAt, and WA metadata over stale root history
        invoicesSubRes.invoices.forEach(inv => {
          const invTs = getInvComparableTs(inv);
          if (invTs > latestSubdocUpdatedMs) latestSubdocUpdatedMs = invTs;
          const k = String(inv?.id || inv?.billNo || inv?.bill_no || inv?.invoiceNo || '').trim();
          if (!k) return;
          const prev = invMap.get(k);
          if (!prev) {
            invMap.set(k, inv);
          } else if (isInvVoid(inv) && !isInvVoid(prev)) {
            invMap.set(k, { ...prev, ...inv });
          } else if (!isInvVoid(prev)) {
            const invEditVer = Number(inv?.editVersion || 0);
            const prevEditVer = Number(prev?.editVersion || 0);
            if (invEditVer > prevEditVer || (invEditVer === prevEditVer && invTs > getInvComparableTs(prev))) {
              invMap.set(k, mergeWaMeta({ ...prev, ...inv }, prev));
            } else {
              invMap.set(k, mergeWaMeta(prev, inv));
            }
          }
        });
        baseResult.history = Array.from(invMap.values())
          .sort((a, b) => {
            const tA = parseComparableTimestamp(a?.created_at || a?.createdAt || a?.settled_at || a?.date || a?.id) || 0;
            const tB = parseComparableTimestamp(b?.created_at || b?.createdAt || b?.settled_at || b?.date || b?.id) || 0;
            return tB - tA;
          })
          .slice(0, fullHistory ? 500 : MAX_ROOT_HISTORY_COUNT);
      }
      if (latestSubdocUpdatedMs > (Date.parse(baseResult.updatedAt || 0) || 0)) {
        baseResult.updatedAt = new Date(latestSubdocUpdatedMs).toISOString();
      }
      const cTime = Date.parse(cached?.updatedAt || 0) || 0;
      const fTime = Date.parse(baseResult.updatedAt || 0) || 0;
      if ((cached?._quotaFallbackActive || cTime > fTime) && cached?.tables && typeof cached.tables === 'object') {
        for (const [tId, tData] of Object.entries(cached.tables)) {
          if (isSafeTableId(tId)) resolvedTables[tId] = mergeTableEntry(resolvedTables[tId], tData, { tableId: tId });
        }
      }
      const resolvedHistory = fullHistory
        ? ((Array.isArray(cached?.history) && cached.history.length > 0) ? cached.history : baseResult.history)
        : baseResult.history;
      let finalResponse;
      if (cached && (cached._quotaFallbackActive || cTime > fTime)) {
        finalResponse = sanitizeStaffForTenant(code, {
          ...baseResult,
          _quotaFallbackActive: Boolean(cached._quotaFallbackActive),
          ownerEmail: (cTime > fTime ? cached.ownerEmail : undefined) ?? baseResult.ownerEmail,
          profile: (cached.profile && cTime > fTime)
            ? {
                ...(baseResult.profile || {}),
                ...cached.profile,
                logo: cached.profile.logo || baseResult.profile?.logo,
                upiId: cached.profile.upiId || baseResult.profile?.upiId,
                showQr: cached.profile.showQr !== undefined ? cached.profile.showQr : baseResult.profile?.showQr,
                ...((_normalizeQrModeOrNull(cached.profile.qrMode) ?? _normalizeQrModeOrNull(baseResult.profile?.qrMode))
                  ? { qrMode: _normalizeQrModeOrNull(cached.profile.qrMode) ?? _normalizeQrModeOrNull(baseResult.profile?.qrMode) }
                  : {})
              }
            : baseResult.profile,
          logo: (cached.profile?.logo || cached.logo) || baseResult.logo,
          upiId: (cached.profile?.upiId || cached.upiId) || baseResult.upiId,
          showQr: (cached.profile?.showQr !== undefined ? cached.profile.showQr : cached.showQr) !== undefined
            ? (cached.profile?.showQr !== undefined ? cached.profile.showQr : cached.showQr)
            : baseResult.showQr,
          qrMode: cTime > fTime
            ? (_normalizeQrModeOrNull(cached.profile?.qrMode ?? cached.qrMode) ?? baseResult.qrMode)
            : baseResult.qrMode,
          staff: (Array.isArray(cached.staff) && cTime > fTime) ? cached.staff : baseResult.staff,
          deletedStaffIds: (Array.isArray(cached.deletedStaffIds) && cTime > fTime) ? cached.deletedStaffIds : baseResult.deletedStaffIds,
          menu: (Array.isArray(cached.menu) && cTime > fTime) ? cached.menu : baseResult.menu,
          deletedMenuIds: (Array.isArray(cached.deletedMenuIds) && cTime > fTime) ? cached.deletedMenuIds : baseResult.deletedMenuIds,
          deletedMenuNames: (Array.isArray(cached.deletedMenuNames) && cTime > fTime) ? cached.deletedMenuNames : baseResult.deletedMenuNames,
          menuVersion: Math.max(Number(cached.menuVersion || 0), Number(baseResult.menuVersion || 0)),
          categories: (Array.isArray(cached.categories) && cTime > fTime) ? cached.categories : baseResult.categories,
          tables: resolvedTables,
          history: resolvedHistory,
          expenses: (Array.isArray(cached.expenses) && cTime > fTime) ? cached.expenses : baseResult.expenses,
          customers: (Array.isArray(cached.customers) && cTime > fTime) ? cached.customers : baseResult.customers,
          khata: (Array.isArray(cached.khata) && cTime > fTime) ? cached.khata : baseResult.khata,
          kots: (Array.isArray(cached.kots) && cTime > fTime) ? cached.kots : baseResult.kots,
          subscription: (cached.subscription && cTime > fTime) ? cached.subscription : baseResult.subscription,
          updatedAt: (cTime > fTime ? cached.updatedAt : undefined) || baseResult.updatedAt
        });
      } else {
        finalResponse = sanitizeStaffForTenant(code, {
          ...baseResult,
          history: resolvedHistory,
          tables: resolvedTables
        });
      }

      // Warm in-memory TTL cache as a complete snapshot (_hasFullSnapshot: true),
      // merging authoritative finalResponse.history OVER cached.history so new/voided bills are NEVER reverted!
      const legacyProfSec = _extractProfileAuthSecrets(baseResult.profile);
      const legacyStaffSec = {};
      if (Array.isArray(baseResult.staff)) {
        for (const s of baseResult.staff) {
          const sid = String(s?.id ?? s?.staffId ?? '').trim();
          if (!sid) continue;
          const sec = _extractStaffMemberAuthSecrets(s);
          if (Object.keys(sec).length > 0) legacyStaffSec[sid] = sec;
        }
      }
      const preservedAuthSecrets = (cached?._authSecrets || Object.keys(legacyProfSec).length > 0 || Object.keys(legacyStaffSec).length > 0)
        ? {
            profile: { ...legacyProfSec, ...(cached?._authSecrets?.profile || {}) },
            staff: { ...legacyStaffSec, ...(cached?._authSecrets?.staff || {}) }
          }
        : undefined;

      finalResponse = stripCredentialsFromStorePayload(finalResponse);

      if (!cached?._quotaFallbackActive) {
        let mergedCachedHistory = Array.isArray(finalResponse.history) ? finalResponse.history : [];
        if (Array.isArray(cached?.history) && cached.history.length > 0) {
          const histByKey = new Map();
          cached.history.forEach(item => {
            const k = String(item?.id || item?.billNo || item?.bill_no || item?.invoiceNo || '').trim();
            if (k) histByKey.set(k, item);
          });
          // Authoritative latest 50 from Firestore always override stale cached entries (preserving VOIDs & edits)
          mergedCachedHistory.forEach(item => {
            const k = String(item?.id || item?.billNo || item?.bill_no || item?.invoiceNo || '').trim();
            if (k) histByKey.set(k, item);
          });
          mergedCachedHistory = Array.from(histByKey.values()).sort((a, b) => {
            const tA = parseComparableTimestamp(a?.created_at || a?.createdAt || a?.settled_at || a?.date || a?.id) || 0;
            const tB = parseComparableTimestamp(b?.created_at || b?.createdAt || b?.settled_at || b?.date || b?.id) || 0;
            return tB - tA;
          });
        }
        if (subcollectionHydrationOk) {
          // Concurrent write-through race guard: re-read live RAM entry right before committing so an
          // in-flight GET never clobbers a fresher write/void that committed while this read was awaiting Firestore.
          // Also NEVER persist client-supplied requiredMetaTs > readStartedAt into _liveMetaVersion (blocks future-skew poisoning!).
          const liveMem = serverStoreMemoryCache.get(code);
          const baselineMetaVer = Math.max(Number(cached?._liveMetaVersion || 0), readStartedAt);
          const liveMemMetaVer = Number(liveMem?._liveMetaVersion || 0);
          const liveMemUpdatedMs = Date.parse(liveMem?.updatedAt || 0) || 0;
          const finalUpdatedMs = Date.parse(finalResponse.updatedAt || 0) || 0;
          const concurrentWriteIsNewer = Boolean(
            liveMem && (
              liveMem._quotaFallbackActive === true ||
              liveMemMetaVer > baselineMetaVer ||
              (liveMemUpdatedMs > finalUpdatedMs && liveMemUpdatedMs > (Date.parse(cached?.updatedAt || 0) || 0))
            )
          );
          if (!concurrentWriteIsNewer) {
            _setBoundedStoreMemoryCache(code, {
              ...(cached || {}),
              ...finalResponse,
              ...(preservedAuthSecrets ? { _authSecrets: preservedAuthSecrets } : {}),
              history: mergedCachedHistory,
              _liveMetaVersion: Math.max(liveMemMetaVer, Number(cached?._liveMetaVersion || 0), readStartedAt),
              _hasFullSnapshot: true,
              _quotaFallbackActive: false,
              _cachedAt: Date.now()
            });
          }
        }
      }

      return finalResponse;
    } catch (err) {
      if (cached && (cached._quotaFallbackActive || cached._hasFullSnapshot === true)) {
        return buildCachedStoreResponse(cached);
      }
      return { success: false, error: err.message };
    }
  };

  if (forceRefresh) {
    return maybeNotModified(await executeRead());
  }
  const flightEntry = { promise: null, startedAt: Date.now(), requiredMetaTs };
  flightEntry.promise = executeRead();
  _storeReadInFlight.set(flightKey, flightEntry);
  try {
    const res = await flightEntry.promise;
    return maybeNotModified(res);
  } finally {
    if (_storeReadInFlight.get(flightKey) === flightEntry) {
      _storeReadInFlight.delete(flightKey);
    }
  }
}

export async function getInvoicesFromFirestoreREST(storeCode, { pageSize = 50, pageToken = null } = {}) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, error: 'Tenant isolation error: valid storeCode required.' };
  }
  const code = cleanCode;
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, error: 'Firebase configuration missing on server' };
  }
  const collection = getStoreCollectionName(code);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const limit = Math.min(Math.max(1, Math.trunc(Number(pageSize)) || 50), 100);
  const sortNewestFirst = (list) => list.sort((a, b) => {
    const tA = parseComparableTimestamp(a?.created_at || a?.createdAt || a?.settled_at || a?.date || a?.id) || 0;
    const tB = parseComparableTimestamp(b?.created_at || b?.createdAt || b?.settled_at || b?.date || b?.id) || 0;
    return tB - tA;
  });

  // FinOps Phase 2: Use Firestore REST :runQuery ordered by created_at DESCENDING with cursor pagination ('rq:<created_at>').
  // Falls back to collection GET when page 1 returns 0 rows (legacy stores lacking created_at) or non-rq pageToken is passed.
  const isRqCursor = typeof pageToken === 'string' && pageToken.startsWith('rq:');
  if (!pageToken || isRqCursor) {
    try {
      const runQueryUrl = `${base}/${collection}/${encodeURIComponent(code)}:runQuery`;
      const structuredQuery = {
        from: [{ collectionId: 'invoices' }],
        orderBy: [{ field: { fieldPath: 'created_at' }, direction: 'DESCENDING' }],
        limit
      };
      if (isRqCursor) {
        const cursorVal = pageToken.slice(3);
        if (cursorVal) {
          structuredQuery.startAt = { values: [{ stringValue: cursorVal }], before: false };
        }
      }
      const rqRes = await fetchWithTimeout(runQueryUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ structuredQuery })
      });
      if (rqRes && rqRes.ok && typeof rqRes.json === 'function') {
        const rows = await rqRes.json().catch(() => null);
        if (Array.isArray(rows)) {
          const invoices = rows
            .filter(r => r && r.document && r.document.fields)
            .map(r => {
              const id = r.document.name ? r.document.name.split('/').pop() : '';
              const docData = firestoreValueToJson({ mapValue: { fields: r.document.fields } });
              return { id, ...docData };
            });
          if (invoices.length > 0 || isRqCursor) {
            const lastCreatedAt = invoices.length === limit && typeof invoices[invoices.length - 1]?.created_at === 'string'
              ? invoices[invoices.length - 1].created_at
              : null;
            return {
              success: true,
              storeCode: code,
              invoices,
              nextPageToken: lastCreatedAt ? `rq:${lastCreatedAt}` : null,
              source: 'firestore'
            };
          }
        }
      }
    } catch (_) {
      if (isRqCursor) {
        return { success: false, status: 502, error: 'Failed to fetch next page of invoices.' };
      }
      // Fall back transparently to collection GET below on page 1
    }
    if (isRqCursor) {
      return { success: false, status: 502, error: 'Failed to fetch next page of invoices.' };
    }
  }

  let url = `${base}/${collection}/${encodeURIComponent(code)}/invoices?pageSize=${limit}`;
  if (pageToken && !isRqCursor) url += `&pageToken=${encodeURIComponent(pageToken)}`;

  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      const cached = await getStoreStateFromPersistentCache(code);
      if (cached && Array.isArray(cached.history)) {
        return {
          success: true,
          storeCode: code,
          invoices: cached.history.slice(0, limit),
          totalCached: cached.history.length,
          source: 'cache'
        };
      }
      return { success: false, status: res.status, error: await res.text() };
    }
    const data = await res.json();
    const invoices = sortNewestFirst((data.documents || []).map(doc => {
      const id = doc.name ? doc.name.split('/').pop() : '';
      const docData = doc.fields ? firestoreValueToJson({ mapValue: { fields: doc.fields } }) : {};
      return { id, ...docData };
    }));
    return {
      success: true,
      storeCode: code,
      invoices,
      nextPageToken: data.nextPageToken || null,
      source: 'firestore'
    };
  } catch (err) {
    const cached = await getStoreStateFromPersistentCache(code);
    if (cached && Array.isArray(cached.history)) {
      return {
        success: true,
        storeCode: code,
        invoices: cached.history.slice(0, limit),
        totalCached: cached.history.length,
        source: 'cache'
      };
    }
    return { success: false, error: err.message };
  }
}

export async function getReportsFromFirestoreREST(storeCode, { date = null, pageSize = 30, pageToken = null } = {}) {
  const code = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!code || !/^[A-Za-z0-9_-]{3,64}$/.test(code)) {
    return { success: false, error: 'Tenant isolation error: valid storeCode required.' };
  }
  if (!CONFIG.firebase.projectId || !CONFIG.firebase.firestoreDatabaseId) {
    return { success: false, error: 'Firebase configuration missing on server' };
  }
  const collection = getStoreCollectionName(code);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  
  if (date) {
    const safeDate = String(date).trim().replace(/[\/\s#?]/g, '_');
    const url = `${base}/${collection}/${encodeURIComponent(code)}/reports/${encodeURIComponent(safeDate)}`;
    try {
      const res = await fetchWithTimeout(url);
      if (!res.ok) {
        return { success: false, status: res.status, error: await res.text() };
      }
      const doc = await res.json();
      const report = doc.fields ? firestoreValueToJson({ mapValue: { fields: doc.fields } }) : {};
      return { success: true, storeCode: code, date: safeDate, report, source: 'firestore' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  const limit = Math.min(Math.max(1, Number(pageSize) || 30), 100);
  let url = `${base}/${collection}/${encodeURIComponent(code)}/reports?pageSize=${limit}`;
  if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;

  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      return { success: false, status: res.status, error: await res.text() };
    }
    const data = await res.json();
    const reports = (data.documents || []).map(doc => {
      const id = doc.name ? doc.name.split('/').pop() : '';
      const docData = doc.fields ? firestoreValueToJson({ mapValue: { fields: doc.fields } }) : {};
      return { id, ...docData };
    });
    return {
      success: true,
      storeCode: code,
      reports,
      nextPageToken: data.nextPageToken || null,
      source: 'firestore'
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function _getStoreTodayDateStr(nowMs = Date.now()) {
  const offsetMin = Number(process.env.STORE_TZ_OFFSET_MIN ?? 330);
  const effectiveOffset = Number.isFinite(offsetMin) ? offsetMin : 330;
  return new Date(nowMs + (effectiveOffset * 60000)).toISOString().split('T')[0];
}

function _isRecordOnStoreDay(rec, targetDay, offsetMin) {
  if (!rec || typeof rec !== 'object') return false;
  if (typeof rec.filterDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.filterDate)) {
    return rec.filterDate === targetDay;
  }
  const ts = rec.settled_at || rec.created_at || rec.createdAt;
  if (ts) {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      return new Date(ms + (offsetMin * 60000)).toISOString().split('T')[0] === targetDay;
    }
  }
  return false;
}

function sanitizeReportForCashier(report = {}, targetDate = '') {
  const safe = (report && typeof report === 'object') ? { ...report } : {};
  delete safe.expenses;
  delete safe.totalExpenses;
  delete safe.netProfit;
  delete safe.profitMargin;
  delete safe.cogs;
  delete safe.expenseList;
  delete safe.expenseBreakdown;
  delete safe.netCashInDrawer;
  delete safe.cashInDrawer;
  delete safe.expectedCash;
  delete safe.totalPurchaseCost;
  delete safe.expenseRatio;
  return {
    ...safe,
    date: safe.date || targetDate
  };
}

export function sanitizeStoreDataForRole(result, { hasFullReports = false, hasSettleBills = false } = {}) {
  if (!result || typeof result !== 'object') return result;
  if (!result.success) return result;
  // Always strip credentials (PIN hashes, salts, OTPs, customGeminiKey) for ALL roles including Owner/Admin/Manager
  const safe = stripCredentialsFromStorePayload(result);
  if (hasFullReports) return safe;
  delete safe.expenses;
  delete safe.dailyReport;
  if (!hasSettleBills) {
    safe.history = [];
    safe.customers = [];
    safe.khata = [];
  } else if (Array.isArray(safe.history)) {
    const todayStore = _getStoreTodayDateStr();
    const offsetMin = Number.isFinite(Number(process.env.STORE_TZ_OFFSET_MIN ?? 330))
      ? Number(process.env.STORE_TZ_OFFSET_MIN ?? 330)
      : 330;
    safe.history = safe.history.filter(o => _isRecordOnStoreDay(o, todayStore, offsetMin));
  }
  return safe;
}

export function filterInvoicesForRole(result, { hasFullReports = false } = {}) {
  if (!result || !result.success || hasFullReports) return result;
  const todayStore = _getStoreTodayDateStr();
  const offsetMin = Number.isFinite(Number(process.env.STORE_TZ_OFFSET_MIN ?? 330))
    ? Number(process.env.STORE_TZ_OFFSET_MIN ?? 330)
    : 330;
  const filtered = (Array.isArray(result.invoices) ? result.invoices : []).filter(inv => _isRecordOnStoreDay(inv, todayStore, offsetMin));
  return {
    ...result,
    invoices: filtered,
    nextPageToken: null,
    todaySummaryOnly: true
  };
}

export async function resolveReportsForRole({
  storeCode,
  date = null,
  summaryScope = null,
  pageSize = 30,
  pageToken = null,
  hasFullReports = false
} = {}) {
  if (hasFullReports) {
    return await getReportsFromFirestoreREST(storeCode, { date, pageSize, pageToken });
  }

  const todayStore = _getStoreTodayDateStr();
  const cleanDate = (typeof date === 'string') ? date.trim() : '';
  const cleanScope = (typeof summaryScope === 'string') ? summaryScope.trim().toLowerCase() : '';

  if (!cleanDate && cleanScope !== 'today') {
    return {
      success: false,
      status: 403,
      error: 'Cashier access is restricted to Today Shift Summary only.'
    };
  }
  const targetDate = cleanDate || todayStore;
  if (targetDate !== todayStore) {
    return {
      success: false,
      status: 403,
      error: 'Cashier access is restricted to today reports only.'
    };
  }

  const res = await getReportsFromFirestoreREST(storeCode, { date: targetDate });
  if (res && res.success) {
    return {
      ...res,
      todaySummaryOnly: true,
      report: sanitizeReportForCashier(res.report, targetDate)
    };
  }
  if (res && res.status === 404) {
    return {
      success: true,
      storeCode,
      date: targetDate,
      todaySummaryOnly: true,
      report: sanitizeReportForCashier({ totalSales: 0, totalOrders: 0 }, targetDate),
      source: 'live-shift'
    };
  }
  return res;
}

function _sanitizeFirestoreSubdocFields(rawObj, extraForbidden = []) {
  const out = {};
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return out;
  const forbidden = new Set(['__proto__', 'constructor', 'prototype', ...extraForbidden]);
  for (const [k, v] of Object.entries(rawObj)) {
    if (!k || forbidden.has(k) || !isSafeObjectKey(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Admin SDK / Firestore REST helper: upserts /{collection}/{storeCode}/devices/{deviceId}
 * with merge updateMask semantics.
 */
export async function upsertTenantDeviceDoc(storeCode, devicePayload = {}) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, status: 400, error: 'Tenant isolation error: valid storeCode required.' };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, status: 503, error: 'Firebase configuration missing on server' };
  }
  const rawDeviceId = devicePayload?.deviceId || devicePayload?.id || '';
  const deviceId = String(rawDeviceId).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 128);
  if (!deviceId) {
    return { success: false, status: 400, error: 'Valid deviceId is required.' };
  }

  const nowIso = new Date().toISOString();
  const docFields = {
    ..._sanitizeFirestoreSubdocFields(devicePayload, ['id']),
    deviceId,
    storeCode: cleanCode,
    lastSeenAt: devicePayload?.lastSeenAt || nowIso,
    updatedAt: nowIso
  };
  const collection = getStoreCollectionName(cleanCode);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const maskParams = Object.keys(docFields).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  const docUrl = `${base}/${collection}/${encodeURIComponent(cleanCode)}/devices/${encodeURIComponent(deviceId)}?${maskParams}`;

  try {
    const res = await fetchWithTimeout(docUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: jsonToFirestoreFields(docFields) })
    });
    if (!res || !res.ok) {
      const errText = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
      return { success: false, status: res?.status || 502, error: errText || 'Failed to upsert tenant device document.' };
    }
    return { success: true, storeCode: cleanCode, deviceId, data: docFields };
  } catch (err) {
    return { success: false, status: 502, error: err?.message || 'Failed to upsert tenant device document.' };
  }
}

/**
 * Admin SDK / Firestore REST helper: upserts /{collection}/{storeCode}/sessions/{sessionId}
 * with merge updateMask semantics.
 */
export async function upsertTenantSessionDoc(storeCode, sessionPayload = {}, options = {}) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, status: 400, error: 'Tenant isolation error: valid storeCode required.' };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, status: 503, error: 'Firebase configuration missing on server' };
  }
  const rawSessionId = sessionPayload?.sessionId || sessionPayload?.id || '';
  const sessionId = String(rawSessionId).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 128);
  if (!sessionId) {
    return { success: false, status: 400, error: 'Valid sessionId is required.' };
  }

  const collection = getStoreCollectionName(cleanCode);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const sessionDocBaseUrl = `${base}/${collection}/${encodeURIComponent(cleanCode)}/sessions/${encodeURIComponent(sessionId)}`;

  // Authoritative ownership check for non-admin session termination (blocks spoofed body.staffId targeting another staff's sessionId)
  if (options && options.action === 'end' && !options.canManageStaff && options.callerStaffId) {
    try {
      const existingRes = await fetchWithTimeout(sessionDocBaseUrl, { method: 'GET' });
      if (existingRes && existingRes.status === 200) {
        const existingDoc = await existingRes.json().catch(() => null);
        if (!existingDoc || typeof existingDoc !== 'object') {
          return { success: false, status: 503, error: 'Unable to verify session ownership right now.' };
        }
        const rawOwner = existingDoc?.fields?.staffId?.stringValue
          ?? existingDoc?.fields?.staffId?.integerValue
          ?? existingDoc?.fields?.staffId?.doubleValue
          ?? '';
        const isMasterDoc = existingDoc?.fields?.isMaster?.booleanValue === true;
        if (isMasterDoc || !rawOwner || String(rawOwner) !== String(options.callerStaffId)) {
          return { success: false, status: 403, reason: 'PERMISSION_DENIED', error: 'Cannot end another staff member session.' };
        }
      } else if (!existingRes || existingRes.status !== 404) {
        return { success: false, status: 503, error: 'Unable to verify session ownership right now.' };
      }
    } catch (err) {
      return { success: false, status: 503, error: err?.message || 'Unable to verify session ownership right now.' };
    }
  }

  const nowIso = new Date().toISOString();
  const docFields = {
    ..._sanitizeFirestoreSubdocFields(sessionPayload, ['id']),
    sessionId,
    storeCode: cleanCode,
    // Always stamp server-authoritative lastActiveAt so clients cannot backdate below query cutoffs or forge far-future timestamps to evict limit(30) locks
    lastActiveAt: nowIso,
    updatedAt: nowIso
  };
  const maskParams = Object.keys(docFields).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  const docUrl = `${sessionDocBaseUrl}?${maskParams}`;

  try {
    const res = await fetchWithTimeout(docUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: jsonToFirestoreFields(docFields) })
    });
    if (!res || !res.ok) {
      const errText = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
      return { success: false, status: res?.status || 502, error: errText || 'Failed to upsert tenant session document.' };
    }
    return { success: true, storeCode: cleanCode, sessionId, data: docFields };
  } catch (err) {
    return { success: false, status: 502, error: err?.message || 'Failed to upsert tenant session document.' };
  }
}

/**
 * Admin SDK / Firestore REST helper: upserts /{collection}/{storeCode}/staffSessions/{staffId}
 * with merge updateMask semantics.
 */
export async function upsertStaffSessionPresenceDoc(storeCode, presencePayload = {}) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, status: 400, error: 'Tenant isolation error: valid storeCode required.' };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, status: 503, error: 'Firebase configuration missing on server' };
  }
  const rawStaffId = presencePayload?.staffId ?? presencePayload?.id ?? '';
  const staffId = String(rawStaffId).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
  if (!staffId) {
    return { success: false, status: 400, error: 'Valid staffId is required.' };
  }

  const nowIso = new Date().toISOString();
  const docFields = {
    ..._sanitizeFirestoreSubdocFields(presencePayload, ['id']),
    staffId,
    storeCode: cleanCode,
    lastHeartbeat: presencePayload?.lastHeartbeat || nowIso,
    updatedAt: nowIso
  };
  const collection = getStoreCollectionName(cleanCode);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const maskParams = Object.keys(docFields).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  const docUrl = `${base}/${collection}/${encodeURIComponent(cleanCode)}/staffSessions/${encodeURIComponent(staffId)}?${maskParams}`;

  try {
    const res = await fetchWithTimeout(docUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: jsonToFirestoreFields(docFields) })
    });
    if (!res || !res.ok) {
      const errText = (res && typeof res.text === 'function') ? await res.text().catch(() => '') : '';
      return { success: false, status: res?.status || 502, error: errText || 'Failed to upsert staff session presence document.' };
    }
    return { success: true, storeCode: cleanCode, staffId, data: docFields };
  } catch (err) {
    return { success: false, status: 502, error: err?.message || 'Failed to upsert staff session presence document.' };
  }
}

/**
 * Admin SDK / Firestore REST helper: voids an invoice in /{collection}/{storeCode}/invoices/{invoiceId}
 * enforcing 30-day edit window, immutable financial fields, and full approvedBy audit metadata.
 */
export async function voidInvoiceWithAuditInFirestore(storeCode, voidPayload = {}) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, status: 400, error: 'Tenant isolation error: valid storeCode required.' };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, status: 503, error: 'Firebase configuration missing on server' };
  }
  const rawInvoiceId = String(voidPayload?.invoiceId || voidPayload?.id || voidPayload?.billNo || '').trim();
  if (!rawInvoiceId) {
    return { success: false, status: 400, error: 'Valid invoiceId is required.' };
  }
  const voidReason = String(
    voidPayload?.voidReason ||
    voidPayload?.void_reason ||
    voidPayload?.void_audit?.void_reason ||
    ''
  ).trim();
  if (voidReason.length < 3) {
    return { success: false, status: 400, error: 'Void reason must be at least 3 characters.' };
  }

  const invId = sanitizeSafeInvoiceId(rawInvoiceId);
  if (!invId) {
    return { success: false, status: 400, error: 'Invalid invoiceId format.' };
  }
  const collection = getStoreCollectionName(cleanCode);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const invoiceDocUrl = `${base}/${collection}/${encodeURIComponent(cleanCode)}/invoices/${encodeURIComponent(invId)}`;

  try {
    const getRes = await fetchWithTimeout(invoiceDocUrl);
    if (!getRes) {
      return { success: false, status: 502, error: 'Failed to read invoice document from Firestore.' };
    }
    if (getRes.status === 404) {
      return { success: false, status: 404, error: 'Invoice not found.' };
    }
    if (!getRes.ok) {
      const errText = typeof getRes.text === 'function' ? await getRes.text().catch(() => '') : '';
      return { success: false, status: getRes.status || 502, error: errText || 'Failed to read invoice from Firestore.' };
    }
    const rawDoc = await getRes.json();
    const existingInv = rawDoc?.fields ? firestoreValueToJson({ mapValue: { fields: rawDoc.fields } }) : {};

    if (String(existingInv.status || '').toUpperCase() === 'VOID' || existingInv.isVoided === true || existingInv.voided === true) {
      return { success: false, status: 409, error: 'Invoice is already voided.' };
    }

    const rawCreated = existingInv.createdAt ?? existingInv.created_at ?? existingInv.settled_at ?? existingInv.timestamp ?? existingInv.date ?? rawDoc.createTime;
    const createdMs = parseComparableTimestamp(rawCreated);
    const thirtyDaysMs = 30 * 86400 * 1000;
    if (!createdMs || (Date.now() - createdMs) > thirtyDaysMs) {
      return { success: false, status: 403, error: 'Invoice void rejected: outside the 30-day edit window.' };
    }

    const nowIso = new Date().toISOString();
    const safeReason = voidReason.slice(0, 200);
    const cleanVoidedAt = String(voidPayload?.voidedAt || voidPayload?.voided_at || nowIso);
    const cleanVoidedById = String(
      voidPayload?.voidedByStaffId ||
      voidPayload?.void_audit?.voided_by_staff_id ||
      voidPayload?.voidedBy ||
      voidPayload?.voided_by ||
      'admin'
    ).slice(0, 64);
    const cleanVoidedByName = String(
      voidPayload?.voidedBy ||
      voidPayload?.voided_by ||
      cleanVoidedById
    ).slice(0, 80);
    const cleanApprovedById = String(
      voidPayload?.approvedById ||
      voidPayload?.void_audit?.approvedById ||
      cleanVoidedById
    ).slice(0, 64);
    const cleanApprovedByName = String(
      voidPayload?.approvedByName ||
      voidPayload?.void_audit?.approvedByName ||
      cleanVoidedByName
    ).slice(0, 80);
    const cleanApprovedByRole = String(
      voidPayload?.approvedByRole ||
      voidPayload?.void_audit?.approvedByRole ||
      'Admin'
    ).slice(0, 32);

    const voidAudit = {
      void_reason: safeReason,
      voided_by_staff_id: cleanVoidedById,
      voided_by_name: cleanVoidedByName,
      voided_at: cleanVoidedAt,
      approvedById: cleanApprovedById,
      approvedByName: cleanApprovedByName,
      approvedByRole: cleanApprovedByRole
    };

    const maskParams = ['status', 'void_audit', 'void_reason', 'voided_by', 'voided_at', 'updatedAt', 'updated_at']
      .map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
      .join('&');
    const casParam = (rawDoc?.updateTime && typeof rawDoc.updateTime === 'string')
      ? `&currentDocument.updateTime=${encodeURIComponent(rawDoc.updateTime)}`
      : '';
    const patchUrl = `${invoiceDocUrl}?${maskParams}${casParam}`;

    const patchBody = {
      status: 'VOID',
      void_audit: voidAudit,
      void_reason: safeReason,
      voided_by: cleanVoidedByName,
      voided_at: cleanVoidedAt,
      updatedAt: nowIso,
      updated_at: nowIso
    };
    const patchRes = await fetchWithTimeout(patchUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: jsonToFirestoreFields(patchBody) })
    });
    if (!patchRes || !patchRes.ok) {
      const st = patchRes?.status || 502;
      const errText = (patchRes && typeof patchRes.text === 'function') ? await patchRes.text().catch(() => '') : '';
      return { success: false, status: st === 412 ? 409 : st, error: errText || 'Failed to void invoice in Firestore.' };
    }

    const bumpTs = Date.now();
    // Best-effort update in server warm cache so immediate reads see VOID status.
    // Outside-top-50 guard: ONLY advance cached._liveMetaVersion when the voided invoice was actually present
    // in cached.history; otherwise peers requesting metaVersion=bumpTs trigger 1 coalesced Firestore read!
    const cached = await getStoreStateFromPersistentCache(cleanCode).catch(() => null);
    if (cached && Array.isArray(cached.history)) {
      let matchedInvInCache = false;
      const updatedHistory = cached.history.map(item => {
        const key = String(item?.id || item?.billNo || item?.bill_no || item?.invoiceNo || '').trim();
        if (key === invId || key === rawInvoiceId) {
          matchedInvInCache = true;
          return { ...item, ...patchBody };
        }
        return item;
      });
      if (matchedInvInCache) {
        await saveStoreStateToPersistentCache(cleanCode, {
          history: updatedHistory,
          updatedAt: nowIso,
          _liveMetaVersion: bumpTs,
          _liveMetaVersions: { voidVersion: bumpTs }
        }).catch(() => null);
      }
    }

    // Best-effort bump of tiny settings/live_meta.voidVersion so decoupled peers refresh voided bill state
    await patchLiveMetaVersionDoc(cleanCode, ['voidVersion'], bumpTs).catch(() => null);

    return {
      success: true,
      status: 200,
      storeCode: cleanCode,
      invoiceId: invId,
      liveMetaVersions: { voidVersion: bumpTs },
      ...patchBody
    };
  } catch (err) {
    return { success: false, status: 502, error: err?.message || 'Failed to void invoice in Firestore.' };
  }
}

/**
 * FinOps Phase 2 + Hotfix A: Bumps version timestamps in /{collection}/{storeCode}/settings/live_meta (~200 bytes, ZERO PII)
 * using targeted updateMask.fieldPaths so decoupled clients refresh only when slow-changing domains mutate.
 */
export async function patchLiveMetaVersionDoc(storeCode, keysToBump = [], explicitTs = null) {
  const cleanCode = (typeof storeCode === 'string') ? storeCode.trim() : '';
  if (!cleanCode || !/^[A-Za-z0-9_-]{3,64}$/.test(cleanCode)) {
    return { success: false, status: 400, error: 'Valid storeCode required.' };
  }
  if (!CONFIG?.firebase?.projectId || !CONFIG?.firebase?.firestoreDatabaseId) {
    return { success: false, status: 503, error: 'Firebase configuration missing on server' };
  }
  const safeKeys = Array.from(new Set(
    (Array.isArray(keysToBump) ? keysToBump : [keysToBump])
      .map(k => String(k || '').trim())
      .filter(k => ALLOWED_LIVE_META_KEYS.has(k))
  ));
  if (safeKeys.length === 0) return { success: true, skipped: true, versions: {} };

  const parsedExplicit = Number(explicitTs);
  const nowCurrent = Date.now();
  const nowMs = (Number.isFinite(parsedExplicit) && parsedExplicit > 0 && parsedExplicit <= nowCurrent + 60000)
    ? Math.floor(parsedExplicit)
    : nowCurrent;
  const fieldsObj = { updatedAt: nowMs };
  const versions = {};
  for (const k of safeKeys) {
    fieldsObj[k] = nowMs;
    versions[k] = nowMs;
  }

  const collection = getStoreCollectionName(cleanCode);
  const base = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/${CONFIG.firebase.firestoreDatabaseId}/documents`;
  const maskParams = Object.keys(fieldsObj).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  const url = `${base}/${collection}/${encodeURIComponent(cleanCode)}/settings/live_meta?${maskParams}`;

  const res = await fetchWithTimeout(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: jsonToFirestoreFields(fieldsObj) })
  });
  return { success: Boolean(res && res.ok), status: res?.status || 502, bumped: safeKeys, versions };
}
