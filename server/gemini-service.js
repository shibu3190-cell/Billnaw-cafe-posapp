// server/gemini-service.js - Server-side Gemini AI operations
// Keeps GEMINI_API_KEY secure in server environment memory. No API key is ever exposed to client.

import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import { CONFIG } from './config.js';

const clientsCache = new Map();
const keyVerificationCache = new Map();
const verificationInFlight = new Map();
const imageNoQuotaCache = new Map();
let defaultKeyVerificationSlot = null;
let defaultImageNoQuotaSlot = null;
const MAX_CLIENTS_CACHE_ENTRIES = 50;
const MAX_VERIFICATION_CACHE_ENTRIES = 100;
const LIVE_PROBE_CACHE_TTL_MS = 60000;
const IMAGE_NO_QUOTA_TTL_MS = 60 * 60 * 1000;
const MAX_BASE64_CHARS = 12 * 1024 * 1024;

function _isServerDefaultKeyHash(keyHash) {
  const defKey = (CONFIG.gemini.apiKey || '').trim();
  return Boolean(defKey && keyHash === hashCacheKey(defKey));
}

function _getVerificationEntry(keyHash) {
  if (_isServerDefaultKeyHash(keyHash) && defaultKeyVerificationSlot) {
    return defaultKeyVerificationSlot;
  }
  return keyVerificationCache.get(keyHash) || null;
}

function _setVerificationEntry(keyHash, entry) {
  if (_isServerDefaultKeyHash(keyHash)) {
    defaultKeyVerificationSlot = entry;
    return;
  }
  setBoundedCacheEntry(keyVerificationCache, keyHash, entry, MAX_VERIFICATION_CACHE_ENTRIES);
}

function _getImageNoQuotaAt(keyHash) {
  if (_isServerDefaultKeyHash(keyHash) && defaultImageNoQuotaSlot) {
    return defaultImageNoQuotaSlot;
  }
  return imageNoQuotaCache.get(keyHash) || 0;
}

function _setImageNoQuotaAt(keyHash, ts) {
  if (_isServerDefaultKeyHash(keyHash)) {
    defaultImageNoQuotaSlot = ts;
    return;
  }
  setBoundedCacheEntry(imageNoQuotaCache, keyHash, ts, MAX_VERIFICATION_CACHE_ENTRIES);
}

function hashCacheKey(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey || '')).digest('hex');
}

function setBoundedCacheEntry(cacheMap, cacheKey, value, maxSize) {
  if (cacheMap.has(cacheKey)) {
    cacheMap.delete(cacheKey);
  }
  while (cacheMap.size >= maxSize) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    cacheMap.delete(oldestKey);
  }
  cacheMap.set(cacheKey, value);
}

export function clearGeminiCaches() {
  clientsCache.clear();
  keyVerificationCache.clear();
  verificationInFlight.clear();
  imageNoQuotaCache.clear();
  defaultKeyVerificationSlot = null;
  defaultImageNoQuotaSlot = null;
  resetFoodImageRateLimits();
  return true;
}

export function invalidateGeminiKeyCache(apiKey = null) {
  const key = (apiKey || '').trim();
  if (key) {
    const hk = hashCacheKey(key);
    clientsCache.delete(hk);
    keyVerificationCache.delete(hk);
    imageNoQuotaCache.delete(hk);
    if (_isServerDefaultKeyHash(hk)) {
      defaultKeyVerificationSlot = null;
      defaultImageNoQuotaSlot = null;
    }
  } else {
    clientsCache.clear();
    keyVerificationCache.clear();
    imageNoQuotaCache.clear();
    defaultKeyVerificationSlot = null;
    defaultImageNoQuotaSlot = null;
  }
  return true;
}

export function resolveGeminiApiKey(customKey = null) {
  const custom = (customKey || '').trim();
  if (custom && custom.length > 15) {
    return custom;
  }
  return CONFIG.gemini.apiKey || '';
}

export function getGeminiClient(customKey = null) {
  const key = resolveGeminiApiKey(customKey);
  if (!key || key.length < 15) {
    throw new Error('NO_API_KEY: A valid Gemini API key was not found. Please provide a key in backend Secrets (GEMINI_API_KEY) or in Settings.');
  }

  const clientCacheKey = hashCacheKey(key);
  if (!clientsCache.has(clientCacheKey)) {
    // Only AI Studio Build prepayment keys (AQ.*) expect the aistudio-build User-Agent header.
    // Standard Google AI Studio dedicated keys (AIza*) must use the default SDK headers.
    const clientOpts = key.startsWith('AQ.')
      ? { apiKey: key, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } }
      : { apiKey: key };
    setBoundedCacheEntry(clientsCache, clientCacheKey, new GoogleGenAI(clientOpts), MAX_CLIENTS_CACHE_ENTRIES);
  }

  return clientsCache.get(clientCacheKey);
}

/**
 * Detailed key & billing check used by Settings > Test Key and status diagnostics.
 * Supports optional liveProbe (tiny 1-token generateContent) to detect 402 billing depletion
 * and model availability that GET /v1beta/models does not report.
 */
export async function verifyGeminiKeyDetailed(apiKey = null, { liveProbe = false, forceLiveProbe = false } = {}) {
  const key = resolveGeminiApiKey(apiKey);
  if (!key || key.length < 15) {
    return { operational: false, statusCode: 401, code: 'NO_API_KEY', reason: 'No valid Gemini API key configured.' };
  }
  const cacheKey = hashCacheKey(key);

  if (!forceLiveProbe) {
    const cached = _getVerificationEntry(cacheKey);
    if (cached) {
      const age = Date.now() - cached.timestamp;
      const maxAge = liveProbe
        ? LIVE_PROBE_CACHE_TTL_MS
        : (cached.operational ? 300000 : 30000);
      if (age < maxAge && (!liveProbe || cached.liveProbed || !cached.operational)) {
        return {
          operational: cached.operational,
          statusCode: cached.statusCode || (cached.operational ? 200 : 401),
          code: cached.code || (cached.operational ? 'OK' : 'INVALID_API_KEY'),
          reason: cached.reason || (cached.operational ? 'Operational' : 'Key not operational'),
          modelTested: cached.modelTested || null
        };
      }
      if (!liveProbe && age >= maxAge) {
        if (_isServerDefaultKeyHash(cacheKey)) defaultKeyVerificationSlot = null;
        else keyVerificationCache.delete(cacheKey);
      }
    }
  }

  const inFlightKey = `${cacheKey}:${liveProbe ? 'live' : 'fast'}`;
  if (!forceLiveProbe && verificationInFlight.has(inFlightKey)) {
    return verificationInFlight.get(inFlightKey);
  }

  const probeWork = (async () => {

  // Step 1: Fast models list check (catches invalid keys & fetches enabled models)
  let availableModels = [];
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=100`, {
      signal: AbortSignal.timeout(4500)
    });
    const bodyText = await res.text().catch(() => '');
    let parsedBody = null;
    try { parsedBody = bodyText ? JSON.parse(bodyText) : null; } catch (_) {}

    if (res.ok) {
      if (parsedBody && Array.isArray(parsedBody.models)) {
        availableModels = parsedBody.models.map(m => String(m.name || '').replace(/^models\//, '')).filter(Boolean);
      }
      if (!liveProbe) {
        const entry = { operational: true, statusCode: 200, code: 'OK', reason: 'Operational', timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
    } else {
      const errMsg = String(parsedBody?.error?.message || bodyText || `HTTP ${res.status}`);
      const isDefiniteInvalidKey =
        res.status === 401 ||
        (res.status === 400 && /api.?key|invalid/i.test(errMsg)) ||
        (res.status === 403 && /api.?key|unauthenticated|disabled|forbidden|not.?valid|referer|referrer|ip/i.test(errMsg));

      if (res.status === 402 || /prepayment credits are depleted|billing/i.test(errMsg)) {
        const entry = { operational: false, statusCode: 402, code: 'BILLING_DEPLETED', reason: 'Gemini prepayment/billing credits are depleted (HTTP 402).', timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
      if (isDefiniteInvalidKey) {
        const entry = { operational: false, statusCode: res.status, code: 'INVALID_API_KEY', reason: sanitizeErrorForClient(errMsg, key), timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
    }
  } catch (_) {
    if (!liveProbe) {
      const looksValid = Boolean(key && key.length >= 20);
      const entry = { operational: looksValid, statusCode: looksValid ? 200 : 401, code: looksValid ? 'OK' : 'INVALID_API_KEY', reason: looksValid ? 'Reachable (fallback)' : 'Invalid key length', timestamp: Date.now() };
      _setVerificationEntry(cacheKey, entry);
      return entry;
    }
  }

  // Step 2 (liveProbe === true): Run a tiny 1-token generateContent check so 402 / 429 / model permissions are caught immediately!
  const ai = getGeminiClient(key);
  const probeOrder = buildRuntimeModelOrder(key);
  const preferredProbes = availableModels.length > 0
    ? [...probeOrder.filter(m => availableModels.includes(m)), ...probeOrder.filter(m => !availableModels.includes(m))]
    : probeOrder;

  let lastProbeErr = null;
  for (const modelName of Array.from(new Set(preferredProbes)).slice(0, 2)) {
    try {
      const resp = await generateWithThinkingFallback({
        ai,
        modelName,
        contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
        baseConfig: { maxOutputTokens: 16 },
        timeoutMs: 8000,
        timeoutMsg: `Probe timed out on ${modelName}`
      });
      if (resp) {
        const entry = { operational: true, liveProbed: true, statusCode: 200, code: 'OK', reason: `Verified operational (${modelName})`, modelTested: modelName, timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
    } catch (probeErr) {
      lastProbeErr = probeErr;
      const msg = String(probeErr?.message || probeErr);
      if (probeErr?.status === 402 || /prepayment credits are depleted|code":402/i.test(msg)) {
        const entry = { operational: false, statusCode: 402, code: 'BILLING_DEPLETED', reason: 'Gemini prepayment/billing credits are depleted (HTTP 402). Top up in Google AI Studio or use another Gemini key.', timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
      if (probeErr?.status === 401 || /API_KEY_INVALID|API key not valid|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED/i.test(msg)) {
        const entry = { operational: false, statusCode: 401, code: 'INVALID_API_KEY', reason: 'Invalid or unauthorized Gemini API key.', timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
      if (probeErr?.status === 429 || /RESOURCE_EXHAUSTED|quota exceeded|rate.?limit/i.test(msg)) {
        const entry = { operational: false, statusCode: 429, code: 'GEMINI_RATE_LIMIT', reason: 'Gemini API rate limit or free-tier quota exceeded (HTTP 429). Wait a minute or enable billing in Google AI Studio.', timestamp: Date.now() };
        _setVerificationEntry(cacheKey, entry);
        return entry;
      }
    }
  }

  const fallbackReason = lastProbeErr ? sanitizeErrorForClient(String(lastProbeErr.message || lastProbeErr), key) : 'Unable to reach Gemini generateContent API.';
  const failEntry = { operational: false, statusCode: lastProbeErr?.status || 502, code: 'PROBE_FAILED', reason: fallbackReason, timestamp: Date.now() };
  _setVerificationEntry(cacheKey, failEntry);
  return failEntry;
  })();

  if (!forceLiveProbe) {
    verificationInFlight.set(inFlightKey, probeWork);
  }
  try {
    return await probeWork;
  } finally {
    if (verificationInFlight.get(inFlightKey) === probeWork) {
      verificationInFlight.delete(inFlightKey);
    }
  }
}

/**
 * Validates whether a Gemini API key is currently active and authenticated.
 */
export async function isGeminiKeyOperational(apiKey = null) {
  const details = await verifyGeminiKeyDetailed(apiKey, { liveProbe: false });
  return Boolean(details && details.operational);
}

export const CANDIDATE_TIMEOUT_MS = 7000;

export const CANDIDATE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  CONFIG.gemini.model || 'gemini-3.5-flash-lite'
];

const LEGACY_DEPRECATED_MODEL_RE = /^gemini-2\.[05]-flash(?:-lite)?$/i;

/**
 * Returns the compatible low-latency thinkingConfig for a given Gemini model
 * so hidden reasoning tokens do not inflate Vision OCR timeouts.
 */
export function getThinkingConfigForModel(modelName) {
  const normalized = String(modelName || '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.startsWith('gemini-3.5-flash-lite') || normalized === 'gemini-flash-lite-latest') {
    return { thinkingLevel: 'MINIMAL' };
  }
  if (
    normalized === 'gemini-3.1-flash-lite' ||
    normalized.includes('gemini-3') ||
    normalized.includes('gemini-2.5') ||
    normalized.includes('flash-latest')
  ) {
    return { thinkingBudget: 0 };
  }
  return null;
}

/**
 * Builds the prioritized non-deprecated Vision OCR model cascade for any Gemini API key.
 */
export function buildRuntimeModelOrder(_apiKey = null) {
  const configured = String(CONFIG.gemini.model || '').trim();
  const preferred = configured && !LEGACY_DEPRECATED_MODEL_RE.test(configured) ? [configured] : [];
  const ordered = [
    ...preferred,
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.5-flash',
    'gemini-flash-latest',
    'gemini-3.8-flash',
    ...CANDIDATE_MODELS
  ];
  return Array.from(new Set(ordered.filter(m => m && !LEGACY_DEPRECATED_MODEL_RE.test(m))));
}

/**
 * Invokes ai.models.generateContent with per-model thinking minimization and a single
 * automatic fallback without thinkingConfig if a model variant rejects it with HTTP 400.
 */
async function generateWithThinkingFallback({ ai, modelName, contents, baseConfig, timeoutMs, timeoutMsg }) {
  const callModel = async (includeThinking) => {
    const config = { ...baseConfig };
    const thinkingCfg = includeThinking ? getThinkingConfigForModel(modelName) : null;
    if (thinkingCfg) {
      config.thinkingConfig = thinkingCfg;
    }
    return await executeWithTimeout(async () => {
      return await ai.models.generateContent({
        model: modelName,
        contents,
        config
      });
    }, timeoutMs, timeoutMsg);
  };

  try {
    return await callModel(true);
  } catch (firstErr) {
    const firstMsg = String(firstErr?.message || firstErr);
    if ((firstErr?.status === 400 || firstMsg.includes('INVALID_ARGUMENT')) && /thinking/i.test(firstMsg)) {
      return await callModel(false);
    }
    throw firstErr;
  }
}

/**
 * Execute an async operation with a strict millisecond timeout using Promise.race
 */
export async function executeWithTimeout(promiseFn, timeoutMs = CANDIDATE_TIMEOUT_MS, errorMsg = 'Operation timed out') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(errorMsg);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });

  try {
    return await Promise.race([promiseFn(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Cleans and sanitizes raw price inputs from Gemini OCR or JSON into a positive float.
 * Handles currency prefixes/abbreviations (Rs., Rs, INR, ₹, $, €, £, ¥, MRP),
 * trailing slashes/dashes (/-), thousands separators, leading dots, and negative values.
 *
 * @param {number|string|null|undefined} rawPrice
 * @returns {number} Non-negative numeric price (default 0)
 */
export function cleanParsedPrice(rawPrice) {
  let price = 0;
  if (typeof rawPrice === 'number') {
    price = rawPrice;
  } else if (rawPrice && typeof rawPrice === 'string') {
    const rawStr = rawPrice.trim();
    // Guard against negative price strings (e.g. "-50", "- Rs. 50", "Rs. -50", "-$15")
    const parts = rawStr.split(/\d/);
    if (parts.length > 1 && parts[0].includes('-')) {
      return 0;
    }
    // Strip currency abbreviations, symbols, colons, and abbreviation periods
    const strippedStr = rawStr
      .replace(/(?:mrp|rs|inr|₹|\$|€|£|¥)\s*[:.]?\s*/gi, '')
      .replace(/,/g, '')
      .trim();

    // Match the first valid numeric segment (prevents "80-150" or "80/150" concatenating to 80150)
    const numMatch = strippedStr.match(/\d+(?:\.\d+)?/);
    if (numMatch) {
      price = parseFloat(numMatch[0]) || 0;
    } else {
      const fallbackClean = strippedStr.replace(/[^\d.]/g, '').replace(/^\.+/, '');
      price = parseFloat(fallbackClean) || 0;
    }
  }
  if (!Number.isFinite(price) || isNaN(price) || price < 0) price = 0;
  return price;
}

/**
 * Resilient multi-strategy JSON parser for AI vision OCR outputs.
 * Handles direct JSON, markdown code fences, leading conversational preambles,
 * outermost bracket/brace slicing, and diverse object/array schemas.
 */
export function parseMenuJsonSafely(rawText) {
  if (!rawText || typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('AI output was empty or invalid string.');
  }

  const text = rawText.trim();
  let parsed = null;

  // Strategy 1: Direct JSON parse
  try {
    parsed = JSON.parse(text);
  } catch (e1) {
    // Strategy 2: Code fence regex matching (handles ```json ... ``` or ``` ... ``` anywhere in text)
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenceMatch && fenceMatch[1]) {
      try {
        parsed = JSON.parse(fenceMatch[1].trim());
      } catch (e2) {
        // Continue to bracket extraction
      }
    }

    // Strategy 3: Find outermost object curly braces { ... }
    if (!parsed) {
      const firstBrace = text.indexOf('{');
      const lastBrace = text.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          parsed = JSON.parse(text.substring(firstBrace, lastBrace + 1));
        } catch (e3) {
          // Continue to array extraction
        }
      }
    }

    // Strategy 4: Find outermost array brackets [ ... ]
    if (!parsed) {
      const firstBracket = text.indexOf('[');
      const lastBracket = text.lastIndexOf(']');
      if (firstBracket !== -1 && lastBracket > firstBracket) {
        try {
          parsed = JSON.parse(text.substring(firstBracket, lastBracket + 1));
        } catch (e4) {
          // Fall through
        }
      }
    }
  }

  if (!parsed || (typeof parsed !== 'object' && !Array.isArray(parsed))) {
    throw new Error('AI output was not valid JSON');
  }

  // Extract and normalize categories from any top-level key variant
  let rawCategories = [];
  if (Array.isArray(parsed)) {
    if (parsed.length > 0 && Array.isArray(parsed[0]?.items)) {
      rawCategories = parsed;
    } else {
      // Group flat items by category if annotated, otherwise group as General
      const catMap = new Map();
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const cName = String(item.category_name || item.category || item.group || item.section || 'General').trim() || 'General';
        if (!catMap.has(cName)) catMap.set(cName, []);
        catMap.get(cName).push(item);
      }
      if (catMap.size > 0) {
        rawCategories = Array.from(catMap.entries()).map(([name, items]) => ({
          name,
          category_name: name,
          items
        }));
      } else {
        rawCategories = [{ category_name: 'General', items: parsed }];
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const rawList = parsed.menu_categories ||
                    parsed.categories ||
                    parsed.menu ||
                    parsed.items ||
                    parsed.dishes ||
                    parsed.products ||
                    parsed.menu_items ||
                    (parsed.data && (parsed.data.menu_categories || parsed.data.categories || parsed.data.items || parsed.data.menu)) ||
                    (parsed.result && (parsed.result.menu_categories || parsed.result.categories || parsed.result.items));

    if (Array.isArray(rawList)) {
      if (rawList.length > 0 && Array.isArray(rawList[0].items)) {
        rawCategories = rawList;
      } else {
        // Group flat items by category if available
        const catMap = new Map();
        for (const item of rawList) {
          if (!item || typeof item !== 'object') continue;
          const cName = String(item.category_name || item.category || item.group || item.section || 'General').trim() || 'General';
          if (!catMap.has(cName)) catMap.set(cName, []);
          catMap.get(cName).push(item);
        }
        if (catMap.size > 0) {
          rawCategories = Array.from(catMap.entries()).map(([name, items]) => ({ category_name: name, name, items }));
        } else {
          rawCategories = [{ category_name: 'General', items: rawList }];
        }
      }
    } else {
      // Check if keys are category names mapping to item arrays: { "Beverages": [...], "Desserts": [...] }
      const entries = Object.entries(parsed).filter(([k, v]) => Array.isArray(v) && k !== 'gst_pricing_note' && k !== 'notes');
      if (entries.length > 0) {
        rawCategories = entries.map(([name, items]) => ({ category_name: name, name, items }));
      }
    }
  }

  // Normalize categories and dish items for POS compatibility
  const normalizedCategories = (Array.isArray(rawCategories) ? rawCategories : []).map(cat => ({
    name: String(cat.category_name || cat.name || cat.category || 'General').trim() || 'General',
    items: (Array.isArray(cat.items) ? cat.items : []).map(item => {
      if (!item || typeof item !== 'object') return null;
      const name = String(item.item_name || item.name || item.title || item.dish || item.dishName || '').trim();
      const price = cleanParsedPrice(item.price !== undefined ? item.price : (item.rate !== undefined ? item.rate : (item.Price !== undefined ? item.Price : item.cost)));

      let isVeg = null;
      if (typeof item.isVeg === 'boolean') isVeg = item.isVeg;
      else if (typeof item.is_veg === 'boolean') isVeg = item.is_veg;
      else if (typeof item.veg === 'boolean') isVeg = item.veg;
      else if (typeof item.vegetarian === 'boolean') isVeg = item.vegetarian;

      return {
        name,
        description: item.description ? String(item.description).trim() : (item.desc ? String(item.desc).trim() : null),
        price,
        isVeg
      };
    }).filter(Boolean).filter(i => i.name.length > 0)
  })).filter(c => c.items.length > 0);

  return {
    menu_categories: normalizedCategories,
    categories: normalizedCategories,
    gst_pricing_note: parsed.gst_pricing_note || 'inclusive'
  };
}

/**
 * Digitizes menu scan/photo/pdf into structured JSON menu
 */
export async function extractMenuFromDocument({ base64Data, mimeType, apiKey, aiClient = null }) {
  if (!base64Data) {
    throw new Error('No image or PDF menu data provided.');
  }

  const resolvedKey = resolveGeminiApiKey(apiKey);
  if (!resolvedKey || resolvedKey.length < 15) {
    const err = new Error('NO_API_KEY: Gemini API Key is required for Vision OCR.');
    err.status = 401;
    err.code = 'NO_API_KEY';
    throw err;
  }

  const ai = aiClient || getGeminiClient(resolvedKey);

  // Clean base64 extraction and upper size bound before regex work
  let cleanBase64 = '';
  let detectedMime = mimeType || 'image/jpeg';

  if (Buffer.isBuffer(base64Data)) {
    if (base64Data.length > 9 * 1024 * 1024) {
      const sizeErr = new Error('Menu payload exceeds 9MB maximum limit.');
      sizeErr.status = 413;
      sizeErr.code = 'PAYLOAD_TOO_LARGE';
      throw sizeErr;
    }
    cleanBase64 = base64Data.toString('base64');
  } else if (typeof base64Data === 'string') {
    if (base64Data.length > MAX_BASE64_CHARS + 128) {
      const sizeErr = new Error('Menu image/PDF payload is too large.');
      sizeErr.status = 413;
      sizeErr.code = 'PAYLOAD_TOO_LARGE';
      throw sizeErr;
    }
    if (base64Data.startsWith('data:')) {
      const match = base64Data.match(/^data:([^;]+);base64,(.+)$/s);
      if (match) {
        if (match[1]) detectedMime = match[1].trim();
        cleanBase64 = match[2].trim();
      } else {
        const parts = base64Data.split(',');
        cleanBase64 = (parts[1] || parts[0]).trim();
      }
    } else {
      cleanBase64 = base64Data.trim();
    }
    cleanBase64 = cleanBase64.replace(/\s+/g, '');
  }

  if (!cleanBase64 || cleanBase64.length < 10) {
    throw new Error('Invalid or empty image payload.');
  }
  if (cleanBase64.length > MAX_BASE64_CHARS) {
    const sizeErr = new Error('Encoded menu payload exceeds maximum allowed size.');
    sizeErr.status = 413;
    sizeErr.code = 'PAYLOAD_TOO_LARGE';
    throw sizeErr;
  }

  const validMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];
  if (!validMimes.includes(detectedMime.toLowerCase())) {
    detectedMime = 'image/jpeg';
  }

  const promptParts = [
    {
      text: `You are an advanced, specialized Restaurant & Cafe POS Data Entry Automation Engine. Analyze the provided menu image or PDF and convert it into structured JSON.

Strict rules:
1. EXTRACTION ACCURACY: Extract every food item, beverage, variation, combo, and category visible in the menu. Do not summarize, truncate, or invent items.
2. PRICE CLEANING: Extract the exact numeric float price (e.g., 120). Strip currency symbols (₹, Rs., INR, $, £, €, AED) and trailing punctuation. If multiple sizes exist (e.g., Regular 120, Large 180), create distinct items ("Cappuccino (Regular)", "Cappuccino (Large)"). If price is absent or market price, use null.
3. LAYOUT INTELLIGENCE: Accurately parse multi-column layouts, grids, tables, and chalkboard sections without crossing columns horizontally.
4. CATEGORIZATION: Group items under their printed menu category headings (e.g., Coffee & Tea, Starters, Mains, Desserts). Use logical culinary groupings if headings are omitted.
5. DIETARY / VEG RECOGNITION:
   - "isVeg": true if marked with green veg dot or inherently vegetarian.
   - "isVeg": false if marked with red/brown dot or contains meat/chicken/fish/egg/mutton/prawn.
   - "isVeg": null if ambiguous.
6. COMPACT OUTPUT: Output ONLY valid JSON matching the schema below. Keep JSON minimal and do not generate item descriptions.

Schema:
{
  "menu_categories": [
    {
      "category_name": "Hot Coffee",
      "items": [
        {
          "item_name": "Espresso",
          "price": 120,
          "isVeg": true
        }
      ]
    }
  ],
  "gst_pricing_note": "inclusive"
}`
    },
    {
      inlineData: {
        mimeType: detectedMime,
        data: cleanBase64
      }
    }
  ];

  const candidateModels = buildRuntimeModelOrder(resolvedKey);
  const cacheKey = hashCacheKey(resolvedKey);

  let bestParsedResult = null;
  let emptyParsedFallback = null;
  let emptyModelResponses = 0;
  let consecutiveRateLimits = 0;
  let successfulModel = null;
  let lastError = null;
  const startTime = Date.now();
  const isLambdaServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT);
  const isCloudRun = Boolean(process.env.K_SERVICE || process.env.K_REVISION);
  // Netlify/Lambda has tight 10s/26s gateway limits; Cloud Run sits behind Cloudflare Pages' 50s AI proxy cap.
  const PER_MODEL_CAP_MS = isLambdaServerless ? 9500 : (isCloudRun ? 18000 : 28000);
  const MAX_TOTAL_CASCADE_MS = isLambdaServerless ? 22000 : (isCloudRun ? 42000 : 55000);

  for (const modelName of candidateModels) {
    const elapsed = Date.now() - startTime;
    const remainingBudget = MAX_TOTAL_CASCADE_MS - elapsed;
    if (remainingBudget < 2000) {
      break;
    }
    const perModelTimeout = Math.min(PER_MODEL_CAP_MS, remainingBudget);

    try {
      const response = await generateWithThinkingFallback({
        ai,
        modelName,
        contents: [{ role: 'user', parts: promptParts }],
        baseConfig: {
          responseMimeType: 'application/json',
          maxOutputTokens: 16384
        },
        timeoutMs: perModelTimeout,
        timeoutMsg: `Model '${modelName}' request exceeded ${perModelTimeout}ms timeout`
      });

      const candidateText = response?.text ? response.text.trim() : '';
      consecutiveRateLimits = 0;
      if (!candidateText) {
        lastError = new Error(`Model '${modelName}' returned an empty response.`);
        continue;
      }

      const parsed = parseMenuJsonSafely(candidateText);
      if (parsed && Array.isArray(parsed.categories) && parsed.categories.length > 0) {
        bestParsedResult = parsed;
        successfulModel = modelName;
        if (!aiClient) {
          setBoundedCacheEntry(keyVerificationCache, cacheKey, {
            operational: true,
            statusCode: 200,
            code: 'OK',
            reason: `Operational (${modelName})`,
            modelTested: modelName,
            timestamp: Date.now()
          }, MAX_VERIFICATION_CACHE_ENTRIES);
        }
        break;
      }

      // Lighter models can return {"categories":[]} on dense/low-contrast photos; retry up to 2 models before accepting empty
      if (!emptyParsedFallback) {
        emptyParsedFallback = {
          ...parsed,
          modelUsed: modelName
        };
      }
      emptyModelResponses++;
      lastError = new Error(`Model '${modelName}' detected 0 menu items.`);
      if (emptyModelResponses >= 2) {
        break;
      }
      continue;
    } catch (modelErr) {
      const errMsg = sanitizeErrorForClient(String(modelErr?.message || modelErr), resolvedKey);
      const status = Number(modelErr?.status || 0);

      // 1. Billing / prepayment credits depleted -> fail fast & mark key cache
      if (status === 402 || /prepayment credits are depleted|"code":\s*402/i.test(errMsg)) {
        const billingErr = new Error('Gemini API prepayment/billing credits are depleted (HTTP 402).');
        billingErr.status = 402;
        billingErr.code = 'BILLING_DEPLETED';
        lastError = billingErr;
        if (!aiClient) {
          setBoundedCacheEntry(keyVerificationCache, cacheKey, {
            operational: false,
            statusCode: 402,
            code: 'BILLING_DEPLETED',
            reason: billingErr.message,
            timestamp: Date.now()
          }, MAX_VERIFICATION_CACHE_ENTRIES);
        }
        break;
      }

      // 2. Definite key-level auth failure -> fail fast (do NOT break on model-specific 403/404!)
      const isDefiniteKeyAuthError =
        status === 401 ||
        /API_KEY_INVALID|API key not valid|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED|API key expired/i.test(errMsg);
      if (isDefiniteKeyAuthError) {
        const authErr = new Error('Invalid or unauthorized Gemini API key.');
        authErr.status = 401;
        authErr.code = 'INVALID_API_KEY';
        lastError = authErr;
        if (!aiClient) {
          setBoundedCacheEntry(keyVerificationCache, cacheKey, {
            operational: false,
            statusCode: 401,
            code: 'INVALID_API_KEY',
            reason: authErr.message,
            timestamp: Date.now()
          }, MAX_VERIFICATION_CACHE_ENTRIES);
        }
        break;
      }

      // 3. Rate limit (429) or model error/timeout -> break fast after 2 consecutive 429s to avoid hammering project quota
      if (status === 429 || /RESOURCE_EXHAUSTED|quota exceeded|rate.?limit/i.test(errMsg)) {
        const rateErr = new Error(errMsg || 'Gemini API rate limit exceeded.');
        rateErr.status = 429;
        rateErr.code = 'GEMINI_RATE_LIMIT';
        lastError = rateErr;
        consecutiveRateLimits++;
        if (consecutiveRateLimits >= 2) {
          break;
        }
      } else {
        consecutiveRateLimits = 0;
        const wrappedErr = new Error(errMsg || `Model '${modelName}' extraction failed.`);
        if (status) wrappedErr.status = status;
        if (modelErr?.code) wrappedErr.code = modelErr.code;
        if (modelErr?.name === 'TimeoutError') wrappedErr.name = 'TimeoutError';
        lastError = wrappedErr;
      }
      continue;
    }
  }

  if (bestParsedResult) {
    return {
      ...bestParsedResult,
      modelUsed: successfulModel
    };
  }

  if (emptyParsedFallback && (!lastError || /detected 0 menu items/i.test(String(lastError.message || '')))) {
    return emptyParsedFallback;
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error('AI Vision could not extract menu items from this document.');
}

const SERVER_CULINARY_PHOTO_MAP = [
  // 1. Samosa & Crispy Snacks
  {
    keys: ['samosa', 'singara', 'samosha', 'aloo samosa', 'samosa chaat', 'samosachaat', 'punjabi samosa', 'patti samosa', 'keema samosa'],
    url: 'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1601050690117-94f5f6fa8bd7?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1601050690123-e18712a206a4?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1601050690105-021d7b1d9bf5?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 2. Tea, Chai & Hot Beverages
  {
    keys: ['tea', 'chai', 'masala chai', 'ginger tea', 'cutting chai', 'hot tea', 'kulhad chai', 'kadak chai', 'green tea', 'elaichi chai', 'adrak chai', 'lemon tea', 'black tea'],
    url: 'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1544787219-7f47ccb76574?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1561336313-0bd5e0b27ec8?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1597481499750-3e6b22637e12?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 3. Chicken Curry & Non-Veg Gravies
  {
    keys: ['chicken curry', 'butter chicken', 'chicken masala', 'murgh kari', 'chicken handi', 'kadai chicken', 'mutton curry', 'chicken korma', 'chicken tikka masala', 'chicken gravy', 'rogan josh', 'chicken', 'mutton', 'fish curry'],
    url: 'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1610057099443-fde8c4d50f91?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1565557623262-b51c2513a641?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 4. Masala Coke, Cola & Fizzy Refreshers
  {
    keys: ['masala coke', 'masala cola', 'spiced coke', 'spiced cola', 'coke', 'coca cola', 'cola', 'pepsi', 'thums up', 'lemon coke', 'diet coke', 'cold drink', 'fizz', 'soda'],
    url: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1551024709-8f23befc6f87?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1581009146145-b5ef050c2e1e?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1629203851122-3726ecdf080e?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 5. Biryani & Royal Rice
  {
    keys: ['biryani', 'chicken biryani', 'mutton biryani', 'veg biryani', 'hyderabadi biryani', 'dum biryani', 'pulao', 'jeera rice', 'fried rice', 'egg biryani', 'paneer biryani'],
    url: 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1633945274405-b6c8069047b0?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1596797038530-2c107229654b?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 6. Paneer & Veg Main Courses
  {
    keys: ['paneer', 'paneer butter masala', 'paneer tikka', 'shahi paneer', 'kadai paneer', 'matar paneer', 'palak paneer', 'paneer makhani', 'paneer lababdar', 'paneer pasanda', 'veg kadai'],
    url: 'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1631452180519-c014fe946bc7?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 7. Cold Coffee, Frappes & Shakes
  {
    keys: ['cold coffee', 'iced coffee', 'frappe', 'iced latte', 'cold brew', 'ice coffee', 'mocha frappe', 'shake', 'milkshake', 'chocolate shake', 'oreo shake', 'vanilla shake', 'strawberry shake'],
    url: 'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1461023058943-07fcbe16d735?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1572442388796-11668a67e53d?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1541658016709-82535e94bc69?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 8. Hot Coffee, Cappuccino & Espresso
  {
    keys: ['coffee', 'cappuccino', 'espresso', 'latte', 'hot coffee', 'americano', 'filter coffee', 'mocha', 'flat white', 'macchiato', 'hot chocolate', 'hot cocoa'],
    url: 'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1509042239860-f550ce710b93?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1511920170033-f8396924c348?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 9. Burgers
  {
    keys: ['burger', 'veg burger', 'chicken burger', 'cheese burger', 'crispy burger', 'aloo tikki burger', 'paneer burger', 'slider'],
    url: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1550547660-d9450f859349?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1586190848861-99aa4a171e90?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1571091718767-18b5b1457add?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 10. Pizza
  {
    keys: ['pizza', 'margherita', 'margherita pizza', 'paneer pizza', 'cheese pizza', 'farmhouse pizza', 'pepperoni', 'veg pizza', 'bbq pizza'],
    url: 'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1604382354936-07c5d9983bd3?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1574071318508-1cdbab80d002?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 11. French Fries & Finger Snacks
  {
    keys: ['fries', 'french fries', 'peri peri fries', 'potato wedges', 'nuggets', 'cheese balls', 'finger chips', 'crispy corn', 'potatoes', 'nachos', 'loaded nachos'],
    url: 'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1585109649139-366815a0d713?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1630384060421-cb20d0e0649d?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1541592106381-b31e9677c0e5?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 12. Sandwiches & Toasts
  {
    keys: ['sandwich', 'grilled sandwich', 'club sandwich', 'cheese sandwich', 'veg sandwich', 'paneer sandwich', 'toast', 'garlic bread', 'panini'],
    url: 'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1554433607-66b5efe9d304?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1525351484163-7529414344d8?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1619096252214-ef06c45683e3?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 13. Momos & Dim Sums
  {
    keys: ['momo', 'momos', 'steamed momos', 'fried momos', 'veg momos', 'chicken momos', 'dim sum', 'dumpling', 'kurkure momos', 'wonton'],
    url: 'https://images.unsplash.com/photo-1625220194771-7ebdea0b70b9?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1625220194771-7ebdea0b70b9?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1534422298391-e4f8c172dddb?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1541696432-82c6da8ce7bf?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1496116218417-1a781b1c416c?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 14. South Indian (Dosa, Idli, Vada, Sambar)
  {
    keys: ['dosa', 'masala dosa', 'plain dosa', 'ghee roast', 'paper dosa', 'paneer dosa', 'idli', 'vada', 'medu vada', 'sambar', 'uttapam', 'appam'],
    url: 'https://images.unsplash.com/photo-1668236543090-82eba5ee5976?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1668236543090-82eba5ee5976?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1630383249896-424e482df921?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1610192244261-3f33de3f55e4?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 15. Lassi, Smoothies & Yogurt Drinks
  {
    keys: ['lassi', 'mango lassi', 'sweet lassi', 'rose lassi', 'smoothie', 'chaas', 'buttermilk', 'mattha'],
    url: 'https://images.unsplash.com/photo-1527661591475-527312dd65f5?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1527661591475-527312dd65f5?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1553530666-ba11a7da3888?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1570696516188-ade861b84a49?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1556881286-fc6915169721?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 16. Dal, Curries & Gravies
  {
    keys: ['dal', 'dal makhani', 'dal tadka', 'yellow dal', 'dal fry', 'chole', 'rajma', 'curry', 'chana masala', 'sambhar'],
    url: 'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1585937421612-70a008356fbe?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1565557623262-b51c2513a641?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 17. Noodles, Pasta & Indo-Chinese
  {
    keys: ['noodles', 'hakka noodles', 'chowmein', 'veg noodles', 'schezwan noodles', 'pasta', 'manchurian', 'chilli chicken', 'chilli paneer', 'pasta alfredo', 'red sauce pasta', 'chinese'],
    url: 'https://images.unsplash.com/photo-1585032226651-759b368d7246?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1585032226651-759b368d7246?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1612927601601-6638404737ce?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1603133872878-684f208fb84b?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1551183053-bf91a1d81141?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 18. Rolls & Wraps
  {
    keys: ['roll', 'kathi roll', 'egg roll', 'paneer roll', 'chicken roll', 'wrap', 'frankie', 'shawarma', 'spring roll'],
    url: 'https://images.unsplash.com/photo-1626777552726-4a6b54c97e46?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1626777552726-4a6b54c97e46?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1565299585323-38d6b0865b47?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1628840042765-356cda07504e?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1529042410759-befb1204b468?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 19. Desserts & Cakes
  {
    keys: ['pastry', 'cake', 'chocolate cake', 'brownie', 'ice cream', 'sundae', 'cheesecake', 'waffle', 'pancake', 'muffin', 'dessert', 'lava cake'],
    url: 'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1578985545062-69928b1d9587?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1563805042-7684c019e1cb?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1509440159596-0249088772ff?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 20. Indian Sweets (Gulab Jamun, Halwa, Kheer)
  {
    keys: ['gulab jamun', 'rasgulla', 'kheer', 'halwa', 'gajar halwa', 'jalebi', 'sweet', 'mithai', 'rasmalai', 'kaju katli'],
    url: 'https://images.unsplash.com/photo-1605197584547-c93de1a00564?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1605197584547-c93de1a00564?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1599785209707-a456fc1337bb?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1541544741938-0af808871cc0?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 21. Mocktails, Coolers & Juices
  {
    keys: ['mojito', 'virgin mojito', 'mocktail', 'lemonade', 'fresh lime soda', 'nimbu pani', 'juice', 'orange juice', 'watermelon juice', 'cooler', 'iced tea'],
    url: 'https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1536935338788-846bb9981813?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1556881286-fc6915169721?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1497534446932-c925b458314e?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 22. Soups
  {
    keys: ['soup', 'tomato soup', 'sweet corn soup', 'hot and sour soup', 'manchow soup', 'chicken soup', 'clear soup', 'mushroom soup'],
    url: 'https://images.unsplash.com/photo-1547592166-23ac45744acd?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1547592166-23ac45744acd?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1603105037880-880cd4edfb0d?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1541832676-9b763b0239ab?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1578873375972-04b36021f1e9?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 23. Indian Breads & Tandoor
  {
    keys: ['naan', 'butter naan', 'garlic naan', 'roti', 'tandoori roti', 'paratha', 'aloo paratha', 'laccha paratha', 'kulcha', 'bhature', 'puri', 'poori'],
    url: 'https://images.unsplash.com/photo-1506084868230-bb9d95c24759?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1506084868230-bb9d95c24759?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1565557623262-b51c2513a641?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1631452180519-c014fe946bc7?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 24. Street Food & Chaat
  {
    keys: ['pav bhaji', 'vada pav', 'pani puri', 'golgappe', 'bhel puri', 'sev puri', 'dahi puri', 'chaat', 'kachori', 'chole bhature'],
    url: 'https://images.unsplash.com/photo-1606491956689-2ea866880c84?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1606491956689-2ea866880c84?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1601050690117-94f5f6fa8bd7?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1601050690123-e18712a206a4?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 25. Breakfast & Eggs
  {
    keys: ['egg', 'omelette', 'omelet', 'egg bhurji', 'boiled egg', 'scrambled egg', 'french toast', 'egg roll', 'breakfast'],
    url: 'https://images.unsplash.com/photo-1525351484163-7529414344d8?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1525351484163-7529414344d8?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1586190848861-99aa4a171e90?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1550547660-d9450f859349?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1509440159596-0249088772ff?w=600&auto=format&fit=crop&q=80'
    ]
  },
  // 26. Salads & Bowls
  {
    keys: ['salad', 'caesar salad', 'green salad', 'sprout salad', 'greek salad', 'fruit salad', 'bowl', 'healthy'],
    url: 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=600&auto=format&fit=crop&q=80',
    urls: [
      'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1540420773420-3366772f4999?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=600&auto=format&fit=crop&q=80',
      'https://images.unsplash.com/photo-1505576399279-565b52d4ac71?w=600&auto=format&fit=crop&q=80'
    ]
  }
];

export function getCuratedFoodPhotoServer(name, category = '', variation = 0, allowCategoryFallback = true) {
  if (!name && !category) return null;
  const clean = String(name || '').toLowerCase().trim();
  const cleanCat = String(category || '').toLowerCase().trim();
  const vIdx = Math.max(0, parseInt(variation, 10) || 0);

  // 1. Exact full-name match against any keyword
  if (clean) {
    for (const entry of SERVER_CULINARY_PHOTO_MAP) {
      for (const k of entry.keys) {
        if (clean === k) {
          if (entry.urls && entry.urls.length > 0) {
            return entry.urls[vIdx % entry.urls.length];
          }
          return entry.url;
        }
      }
    }
  }

  // 2. High-precision scored keyword match:
  if (clean) {
    let bestEntry = null;
    let highestScore = 0;

    for (const entry of SERVER_CULINARY_PHOTO_MAP) {
      let entryScore = 0;
      for (const k of entry.keys) {
        const escapedK = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wordBoundaryRegex = new RegExp('(?:^|\\s|_|-|\\/)' + escapedK + '(?:$|\\s|_|-|\\/)', 'i');
        if (wordBoundaryRegex.test(clean)) {
          const matchScore = k.length * 10;
          if (matchScore > entryScore) {
            entryScore = matchScore;
          }
        }
      }

      if (entryScore > 0) {
        if (cleanCat && (
          (entry.theme && cleanCat.includes(entry.theme)) ||
          (entry.badge && cleanCat.includes(entry.badge.toLowerCase())) ||
          entry.keys.some(k => cleanCat.includes(k) || k.includes(cleanCat))
        )) {
          entryScore += 50;
        }

        if (entryScore > highestScore) {
          highestScore = entryScore;
          bestEntry = entry;
        }
      }
    }

    if (bestEntry) {
      if (bestEntry.urls && bestEntry.urls.length > 0) {
        return bestEntry.urls[vIdx % bestEntry.urls.length];
      }
      return bestEntry.url;
    }
  }

  // 3. Category level matching with multi-variation image pools
  if (allowCategoryFallback) {
    if (cleanCat.includes('beverage') || cleanCat.includes('drink') || cleanCat.includes('tea') || cleanCat.includes('coffee') || cleanCat.includes('juice')) {
      const bevList = [
        'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=600&auto=format&fit=crop&q=80'
      ];
      return bevList[vIdx % bevList.length];
    }
    if (cleanCat.includes('snack') || cleanCat.includes('starter') || cleanCat.includes('appetizer') || cleanCat.includes('quick bite')) {
      const snackList = [
        'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1625220194771-7ebdea0b70b9?w=600&auto=format&fit=crop&q=80'
      ];
      return snackList[vIdx % snackList.length];
    }
    if (cleanCat.includes('main') || cleanCat.includes('curry') || cleanCat.includes('course') || cleanCat.includes('meal') || cleanCat.includes('rice') || cleanCat.includes('biryani')) {
      const mainList = [
        'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80'
      ];
      return mainList[vIdx % mainList.length];
    }
    if (cleanCat.includes('dessert') || cleanCat.includes('sweet') || cleanCat.includes('cake') || cleanCat.includes('ice cream') || cleanCat.includes('bakery')) {
      const sweetList = [
        'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1605197584547-c93de1a00564?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1578985545062-69928b1d9587?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1563805042-7684c019e1cb?w=600&auto=format&fit=crop&q=80'
      ];
      return sweetList[vIdx % sweetList.length];
    }
    if (cleanCat.includes('fast') || cleanCat.includes('burger') || cleanCat.includes('pizza') || cleanCat.includes('sandwich')) {
      const fastList = [
        'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80'
      ];
      return fastList[vIdx % fastList.length];
    }
  }

  return null;
}

export function getDishVariationCountServer(name, category = '') {
  if (!name && !category) return 4;
  const clean = String(name || '').toLowerCase().trim();
  const cleanCat = String(category || '').toLowerCase().trim();
  if (clean) {
    for (const entry of SERVER_CULINARY_PHOTO_MAP) {
      for (const k of entry.keys) {
        if (clean === k) {
          return (entry.urls && entry.urls.length > 0) ? entry.urls.length : 4;
        }
      }
    }
    let bestEntry = null;
    let highestScore = 0;
    for (const entry of SERVER_CULINARY_PHOTO_MAP) {
      let entryScore = 0;
      for (const k of entry.keys) {
        const escapedK = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wordBoundaryRegex = new RegExp('(?:^|\\s|_|-|\\/)' + escapedK + '(?:$|\\s|_|-|\\/)', 'i');
        if (wordBoundaryRegex.test(clean)) {
          const matchScore = k.length * 10;
          if (matchScore > entryScore) entryScore = matchScore;
        }
      }
      if (entryScore > 0) {
        if (cleanCat && (
          (entry.theme && cleanCat.includes(entry.theme)) ||
          (entry.badge && cleanCat.includes(entry.badge.toLowerCase())) ||
          entry.keys.some(k => cleanCat.includes(k) || k.includes(cleanCat))
        )) {
          entryScore += 50;
        }
        if (entryScore > highestScore) {
          highestScore = entryScore;
          bestEntry = entry;
        }
      }
    }
    if (bestEntry && bestEntry.urls && bestEntry.urls.length > 0) {
      return bestEntry.urls.length;
    }
  }
  return 10;
}

const dishOnlineImageCache = new Map();

/**
 * Searches online authentic food photographs via Wikimedia Commons / public culinary imagery
 * Returns real food photos matching the dish name and category for accurate visual rendering.
 */
export async function searchDishFoodImages(dishName, category = '', variationIndex = 0) {
  const cleanName = String(dishName || '').trim();
  if (!cleanName) return null;
  const vIdx = Math.max(0, parseInt(variationIndex, 10) || 0);

  const cacheKey = cleanName.toLowerCase();
  if (!dishOnlineImageCache.has(cacheKey)) {
    try {
      const q = encodeURIComponent(`${cleanName} food`);
      const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${q}&gsrnamespace=6&prop=imageinfo&iiprop=url&format=json&origin=*`;
      const res = await fetch(url, { headers: { 'User-Agent': 'BillnawPOS/1.0 (contact@billnawcafe.com)' } });
      if (res.ok) {
        const data = await res.json();
        const pages = Object.values(data.query?.pages || {});
        const images = pages
          .map(p => p.imageinfo?.[0]?.url)
          .filter(u => {
            if (!u) return false;
            const cleanUrl = u.split('?')[0].toLowerCase();
            const isImage = cleanUrl.endsWith('.jpg') || cleanUrl.endsWith('.jpeg') || cleanUrl.endsWith('.png') || cleanUrl.endsWith('.webp');
            const isJunk = cleanUrl.includes('.svg') || cleanUrl.includes('logo') || cleanUrl.includes('flag') || cleanUrl.includes('icon') || cleanUrl.includes('map') || cleanUrl.includes('diagram') || cleanUrl.includes('seal') || cleanUrl.includes('symbol');
            return isImage && !isJunk;
          });

        if (images.length > 0) {
          dishOnlineImageCache.set(cacheKey, images);
        }
      }

      // If no images found, try alternative search without "food"
      if (!dishOnlineImageCache.has(cacheKey) || dishOnlineImageCache.get(cacheKey).length === 0) {
        const q2 = encodeURIComponent(cleanName);
        const url2 = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${q2}&gsrnamespace=6&prop=imageinfo&iiprop=url&format=json&origin=*`;
        const res2 = await fetch(url2, { headers: { 'User-Agent': 'BillnawPOS/1.0 (contact@billnawcafe.com)' } });
        if (res2.ok) {
          const data2 = await res2.json();
          const pages2 = Object.values(data2.query?.pages || {});
          const images2 = pages2
            .map(p => p.imageinfo?.[0]?.url)
            .filter(u => {
              if (!u) return false;
              const cleanUrl = u.split('?')[0].toLowerCase();
              const isImage = cleanUrl.endsWith('.jpg') || cleanUrl.endsWith('.jpeg') || cleanUrl.endsWith('.png') || cleanUrl.endsWith('.webp');
              const isJunk = cleanUrl.includes('.svg') || cleanUrl.includes('logo') || cleanUrl.includes('flag') || cleanUrl.includes('icon') || cleanUrl.includes('map');
              return isImage && !isJunk;
            });
          if (images2.length > 0) {
            dishOnlineImageCache.set(cacheKey, images2);
          }
        }
      }
    } catch (e) {
      console.warn('[Dish Search] Online image search warning:', e.message);
    }
  }

  const cachedList = dishOnlineImageCache.get(cacheKey);
  if (cachedList && cachedList.length > 0) {
    return cachedList[vIdx % cachedList.length];
  }

  return null;
}

/**
 * Generates gourmet photo for menu item with Curated Culinary Library as authoritative engine,
 * Real Online Food Photography Search for custom dishes and rich variations,
 * and Gemini AI as a smart culinary visual classifier.
 */
export async function generateMenuItemImage({ prompt, itemName, category = '', variation = 0, apiKey }) {
  const vIdx = Math.max(0, parseInt(variation, 10) || 0);
  const cleanItemName = (itemName || prompt || '').trim();
  const cleanCat = (category || '').trim();

  // 1. Primary Engine: Direct Curated Culinary Library Match with seamless variation looping
  const directCuratedUrl = getCuratedFoodPhotoServer(cleanItemName, cleanCat, vIdx, false);
  if (directCuratedUrl) {
    return {
      imageUrl: directCuratedUrl,
      source: 'curated-culinary',
      variation: vIdx,
      success: true
    };
  }

  // 2. Real Dish Online Image Search Engine (Google / Wikimedia authentic food photography)
  // Ensures authentic, real food photos for any dish rather than assuming or guessing
  try {
    const onlineImageUrl = await searchDishFoodImages(cleanItemName, cleanCat, vIdx);
    if (onlineImageUrl) {
      return {
        imageUrl: onlineImageUrl,
        source: 'online-food-search',
        variation: vIdx,
        success: true
      };
    }
  } catch (searchErr) {
    console.warn('[Image Generator] Online search fallback:', searchErr.message);
  }

  // 3. Secondary Engine: Gemini AI Smart Culinary Visual Classifier for unknown/custom dishes
  const effectiveKey = resolveGeminiApiKey(apiKey);
  if (effectiveKey && await isGeminiKeyOperational(effectiveKey)) {
    try {
      const ai = getGeminiClient(effectiveKey);
      const classificationPrompt = `You are a professional culinary AI classifier.
Given the dish name "${cleanItemName}" and category "${cleanCat}", classify it into the single closest food/beverage visual match from this list:
[samosa, tea, chicken curry, masala coke, biryani, paneer, cold coffee, hot coffee, burger, pizza, fries, sandwich, momos, dosa, lassi, dal, noodles, roll, dessert, sweets, mocktail, soup, naan, chaat, breakfast, salad]

Output strictly a JSON object: {"matched_type": "one_item_from_list"}`;

      const candidateModels = [...new Set([
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-flash-latest',
        CONFIG.gemini.model,
        'gemini-3.8-flash',
        'gemini-3.5-flash'
      ].filter(Boolean))];

      for (const modelName of candidateModels) {
        try {
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 4000));
          const response = await Promise.race([
            ai.models.generateContent({
              model: modelName,
              contents: [{ role: 'user', parts: [{ text: classificationPrompt }] }],
              config: {
                responseMimeType: 'application/json'
              }
            }),
            timeoutPromise
          ]);

          if (response && response.text) {
            const parsed = JSON.parse(response.text.trim().replace(/^```(json)?|```$/gi, ''));
            const matchedKey = parsed.matched_type || parsed.category || '';
            if (matchedKey) {
              const classifiedUrl = getCuratedFoodPhotoServer(matchedKey, cleanCat, vIdx, true);
              if (classifiedUrl) {
                return {
                  imageUrl: classifiedUrl,
                  source: 'gemini-culinary-classifier',
                  variation: vIdx,
                  success: true
                };
              }
            }
          }
          break;
        } catch (mErr) {
          continue;
        }
      }
    } catch (geminiErr) {
      // Seamlessly fall through to culinary fallback
    }
  }

  // 4. Fallback to category pool or default appetizing cafe visual
  const fallbackUrl = getCuratedFoodPhotoServer(cleanItemName, cleanCat || 'Snacks', vIdx, true);
  if (fallbackUrl) {
    return {
      imageUrl: fallbackUrl,
      source: 'curated-culinary-fallback',
      variation: vIdx,
      success: true
    };
  }

  return { imageUrl: null, message: 'Use instant generated vector fallback.', variation: vIdx, success: true };
}

/**
 * Generates an appetizing AI WhatsApp promotional campaign tailored to billnaw.
 */
export async function generateMarketingCampaign({
  theme = 'weekend',
  discountPercent = 15,
  minOrder = 199,
  validTill = 'this Sunday',
  storeName = 'billnaw',
  customNotes = '',
  apiKey = null
}) {
  const effectiveKey = resolveGeminiApiKey(apiKey);
  const prompt = `You are a savvy restaurant & cafe marketing copywriter for "${storeName}".
Write an appetizing, warm, and highly engaging WhatsApp marketing message.
The message MUST include the placeholder token "{customer_name}" so it can be personalized for each diner.
Theme: ${theme}
Discount: ${discountPercent}% off (on orders above ₹${minOrder})
Validity: ${validTill}
Store Name: ${storeName}
Additional notes: ${customNotes || 'Dine-in and takeaway available.'}

Guidelines:
- Keep it punchy, friendly, and formatted for WhatsApp with tasteful emojis (☕, ✨, 🍽️, 🌟).
- Length should be around 50 to 80 words.
- Explicitly mention that showing this message unlocks the discount.
- Return ONLY the final message text without markdown backticks or quotes.`;

  if (effectiveKey) {
    try {
      const ai = getGeminiClient(effectiveKey);
      const candidateModels = [...new Set([
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-flash-latest',
        CONFIG.gemini.model,
        'gemini-3.8-flash',
        'gemini-3.5-flash'
      ].filter(Boolean))];

      for (const modelName of candidateModels) {
        try {
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 3500));
          const response = await Promise.race([
            ai.models.generateContent({
              model: modelName,
              contents: prompt
            }),
            timeoutPromise
          ]);
          if (response && response.text) {
            return {
              text: response.text.trim().replace(/^```(markdown)?|```$/gi, '').trim(),
              source: 'gemini-ai'
            };
          }
        } catch (err) {
          continue;
        }
      }
    } catch (e) {
      // Fall through to fallback
    }
  }

  // Fallback high-converting templates with dynamic variables
  const fallbackTemplates = {
    weekend: `Hey {customer_name}! ☕ Weekend vibes are in full swing at ${storeName}!\n\nTreat yourself and your friends to our chef specials and delicious cafe favorites. Enjoy a flat *${discountPercent}% OFF* on all orders above ₹${minOrder} until ${validTill}.\n\nShow this WhatsApp message at billing to claim your discount. See you soon! ✨🍽️`,
    vip: `Dear {customer_name} 💎, thank you for being one of our most valued patrons at ${storeName}!\n\nTo thank you for your loyalty, we have unlocked an exclusive *${discountPercent}% OFF* for you on your next visit (Min order ₹${minOrder}).\n\nOffer valid till ${validTill}. We look forward to serving you again! ☕✨`,
    inactive: `We miss you, {customer_name}! ☕ It's been a while since your last visit to ${storeName}.\n\nYour favorite corner table and fresh brews are waiting for you. Drop by this week and enjoy *${discountPercent}% OFF* your bill with code *WELCOMEBACK* (Min order ₹${minOrder}).\n\nValid till ${validTill}. Drop in today! 🌟`,
    loyalty: `Special Loyalty Rewards for you, {customer_name}! 🪙\n\nEarn 2X Loyalty Points and get *${discountPercent}% OFF* on your cafe bill this week at ${storeName} (Min order ₹${minOrder}). Valid till ${validTill}.\n\nShow this message at counter checkout to redeem. Cheers! ☕🍽️`
  };

  return {
    text: fallbackTemplates[theme] || fallbackTemplates.weekend,
    source: 'template-engine'
  };
}

export const IMAGEN_NEGATIVE_PROMPT = 'text, watermark, typography, letters, font, logo, signature, brand name, sticker, packaging, plastic wrapper, box, cartoon, illustration, drawing, 3d render, cgi, blurry, distorted, disfigured, low resolution, multiple dishes, collage, split screen, dirty background, hands, fingers, human face, people';

/**
 * Synthesizes an 8-layer commercial food photography prompt for Google Imagen 3.
 * Layers:
 * 1. Subject / Core Dish Specification
 * 2. Authentic Cuisine Context
 * 3. Dietary Specifics & Guardrails
 * 4. Plating & Restaurant-Grade Tableware/Vessels
 * 5. Sensory Textures, Fresh Garnishes & Steam
 * 6. Directional Natural Lighting & Ambient Warmth
 * 7. Professional Camera Optics, 85mm f/1.8 Shallow Depth-of-Field & Bokeh
 * 8. Active Composition Purity & Suppression (zero text/watermark/logos/packaging)
 */
export function buildCommercialFoodPrompt({ dishName, cuisine = '', servingStyle = '', dietary = [] }) {
  const cleanName = String(dishName || '').replace(/[<>`$\x00-\x1F]/g, '').trim();
  const cleanCuisine = String(cuisine || '').replace(/[<>`$\x00-\x1F]/g, '').trim();
  const cleanServing = String(servingStyle || '').replace(/[<>`$\x00-\x1F]/g, '').trim();

  // Normalize dietary array/string
  let dietaryList = [];
  if (Array.isArray(dietary)) {
    dietaryList = dietary.map(d => String(d || '').replace(/[<>`$\x00-\x1F]/g, '').trim()).filter(Boolean);
  } else if (typeof dietary === 'string' && dietary.trim()) {
    dietaryList = dietary.split(',').map(d => d.replace(/[<>`$\x00-\x1F]/g, '').trim()).filter(Boolean);
  }

  // Layer 1: Subject / Core Dish Specification
  const layer1Subject = `Award-winning commercial food photography of ${cleanName}`;

  // Layer 2: Authentic Cuisine Context
  const layer2Cuisine = cleanCuisine ? `authentic ${cleanCuisine} culinary preparation` : '';

  // Layer 3: Dietary Specifics
  let layer3Dietary = '';
  if (dietaryList.length > 0) {
    layer3Dietary = `${dietaryList.join(', ')} presentation, authentic fresh wholesome ingredients`;
  }

  // Layer 4: Plating & Vessels
  let layer4Plating = cleanServing;
  if (!layer4Plating) {
    const lowerName = cleanName.toLowerCase();
    const lowerCuisine = cleanCuisine.toLowerCase();
    if (lowerName.includes('biryani') || lowerName.includes('pulao') || lowerName.includes('rice')) {
      layer4Plating = 'served in an artisanal brass handi, garnished with golden fried birista onions and fresh mint sprigs, accompanied by a small brass bowl of chilled cucumber raita';
    } else if (lowerName.includes('curry') || lowerName.includes('gravy') || lowerName.includes('dal') || lowerName.includes('paneer') || lowerName.includes('chicken') || lowerName.includes('makhani')) {
      layer4Plating = 'served in a rustic glazed ceramic bowl with a delicate swirl of fresh cream and chopped coriander microgreens, artisanal plating';
    } else if (lowerName.includes('tea') || lowerName.includes('chai')) {
      layer4Plating = 'served in a traditional terracotta kulhad cup with cardamom garnish and steaming hot aromatic chai';
    } else if (lowerName.includes('coffee') || lowerName.includes('latte') || lowerName.includes('cappuccino') || lowerName.includes('espresso')) {
      layer4Plating = 'served in a clean clear glass latte mug with velvety smooth microfoam latte art and light dusting of cinnamon';
    } else if (lowerName.includes('pizza') || lowerName.includes('burger') || lowerName.includes('sandwich') || lowerName.includes('wrap') || lowerName.includes('roll') || lowerName.includes('fries')) {
      layer4Plating = 'appetizingly served on a dark slate board and rustic wooden board with a ramekin of homemade artisanal dipping sauce';
    } else if (lowerName.includes('dosa') || lowerName.includes('idli') || lowerName.includes('vada') || lowerCuisine.includes('south indian')) {
      layer4Plating = 'served on a fresh vibrant green banana leaf liner with traditional steel katoris of fresh coconut chutney and steaming lentil sambar';
    } else {
      layer4Plating = 'elegantly plated on restaurant-grade artisanal matte ceramic tableware with clean appetizing presentation';
    }
  }

  // Layer 5: Sensory Textures, Fresh Garnishes & Delicate Steam
  const layer5Sensory = 'vibrant natural textures, appetizing glossy culinary glaze, fresh herb garnishes, delicate subtle steam rising from the dish';

  // Layer 6: Directional Natural Lighting & Ambient Warmth
  const layer6Lighting = 'diffused warm natural morning window daylight at 5000K, soft gentle directional shadows, warm ambient cafe lighting';

  // Layer 7: Professional Camera Optics & Depth of Field
  const layer7Optics = 'shot on Hasselblad 50MP medium format, 85mm f/1.8 lens, tack-sharp focal plane on hero garnish, shallow depth-of-field, silky smooth creamy background bokeh';

  // Layer 8: Active Composition Purity & Cleanliness Guardrails
  const layer8Purity = 'single isolated hero dish on a clean rustic dining tabletop, zero text, zero watermark, zero logos, zero packaging, ultra-realistic editorial food photograph, 4k commercial cafe standard';

  const layers = [
    layer1Subject,
    layer2Cuisine,
    layer3Dietary,
    layer4Plating,
    layer5Sensory,
    layer6Lighting,
    layer7Optics,
    layer8Purity
  ].filter(Boolean);

  return layers.join(', ');
}

/**
 * Generates commercial food image using Google Imagen 3 (imagen-3.0-generate-002)
 * Dual-strategy:
 * 1. Official @google/genai SDK ai.models.generateImages
 * 2. Official Google AI Studio Developer API REST predict fallback (for Google AI Studio keys)
 * Seamlessly normalizes base64 image data.
 */
export async function generateImagenFoodImage({
  dishName,
  cuisine = '',
  servingStyle = '',
  dietary = [],
  aspectRatio = '1:1',
  apiKey = null
}) {
  const resolvedKey = resolveGeminiApiKey(apiKey);
  if (!resolvedKey || resolvedKey.length < 15) {
    throw new Error('NO_API_KEY: Gemini API Key is missing or not configured on the server.');
  }

  const cleanDishName = String(dishName || '').trim();
  if (!cleanDishName || cleanDishName.length < 2) {
    throw new Error('dishName is required (minimum 2 characters).');
  }

  const imgKeyHash = hashCacheKey(resolvedKey);
  const cachedNoQuotaAt = _getImageNoQuotaAt(imgKeyHash);
  if (cachedNoQuotaAt && (Date.now() - cachedNoQuotaAt) < IMAGE_NO_QUOTA_TTL_MS) {
    throw new Error('FREE_TIER_NO_IMAGE_QUOTA: Google AI Studio Free Tier has 0 quota for AI image generation. Linking a billing account in Google AI Studio is required for AI-rendered images.');
  }

  const prompt = buildCommercialFoodPrompt({ dishName: cleanDishName, cuisine, servingStyle, dietary });
  const ALLOWED_ASPECT_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'];
  const validAspectRatio = ALLOWED_ASPECT_RATIOS.includes(aspectRatio) ? aspectRatio : '1:1';
  const usedModel = CONFIG.gemini.imagenModel || 'imagen-3.0-generate-002';

  let base64Image = null;
  let mimeType = 'image/jpeg';
  let source = 'gemini-imagen';

  // Strategy A: Modern Gemini Multimodal Image Generation via generateContent
  const candidateImageModels = [
    'gemini-2.5-flash-image',
    'gemini-3.1-flash-image',
    'gemini-3.1-flash-lite-image',
    'gemini-3-pro-image'
  ];

  let isFreeTierNoQuota = false;
  for (const modelName of candidateImageModels) {
    try {
      const restEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(resolvedKey)}`;
      const restRes = await fetch(restEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ['IMAGE', 'TEXT']
          }
        })
      });

      if (restRes.ok) {
        const data = await restRes.json();
        const candidate = data?.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        for (const p of parts) {
          if (p.inlineData && p.inlineData.data) {
            base64Image = p.inlineData.data;
            mimeType = p.inlineData.mimeType || 'image/jpeg';
            source = 'gemini-ai';
            break;
          }
        }
        if (base64Image) break;
      } else {
        const errorJson = await restRes.json().catch(() => ({}));
        const errMsg = String(errorJson?.error?.message || '');
        if (restRes.status === 429 && /\blimit:\s*0\b/i.test(errMsg) && /free.?tier/i.test(errMsg)) {
          isFreeTierNoQuota = true;
          break;
        }
      }
    } catch (modelErr) {
      continue;
    }
  }

  if (isFreeTierNoQuota) {
    _setImageNoQuotaAt(imgKeyHash, Date.now());
    throw new Error('FREE_TIER_NO_IMAGE_QUOTA: Google AI Studio Free Tier has 0 quota for AI image generation. Linking a billing account in Google AI Studio is required for AI-rendered images.');
  }

  // Strategy B: Try official @google/genai SDK generateImages (if available)
  let sdkFailedDueToPlatform = false;
  if (!base64Image) {
    try {
      const ai = getGeminiClient(resolvedKey);
      const sdkResponse = await ai.models.generateImages({
        model: usedModel,
        prompt,
        config: {
          numberOfImages: 1,
          outputMimeType: 'image/jpeg',
          outputCompressionQuality: 85,
          aspectRatio: validAspectRatio,
          personGeneration: 'DONT_ALLOW',
          safetyFilterLevel: 'BLOCK_MEDIUM_AND_ABOVE',
          negativePrompt: IMAGEN_NEGATIVE_PROMPT,
          includeRaiReason: true,
          addWatermark: false
        }
      });

      const firstImg = sdkResponse?.generatedImages?.[0];
      if (firstImg?.image?.imageBytes) {
        base64Image = firstImg.image.imageBytes;
        mimeType = firstImg.image.mimeType || 'image/jpeg';
        source = 'imagen-3.0-sdk';
      } else if (firstImg?.raiFilteredReason) {
        throw new Error(`RAI_FILTERED: Image generation filtered by safety guidelines: ${firstImg.raiFilteredReason}`);
      }
    } catch (sdkError) {
      const errText = String(sdkError?.message || sdkError);
      if (
        errText.includes('Enterprise Agent Platform') ||
        errText.includes('Vertex AI') ||
        errText.includes('not supported') ||
        errText.includes('deprecated') ||
        errText.includes('is not a function') ||
        errText.includes('404')
      ) {
        sdkFailedDueToPlatform = true;
      } else {
        throw sdkError;
      }
    }
  }

  // Strategy C: Official Google AI Studio Developer API REST predict endpoint
  if (!base64Image && sdkFailedDueToPlatform) {
    const restEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${usedModel}:predict?key=${encodeURIComponent(resolvedKey)}`;
    const restBody = {
      instances: [{ prompt }],
      parameters: {
        sampleCount: 1,
        aspectRatio: validAspectRatio,
        outputMimeType: 'image/jpeg',
        outputCompressionQuality: 85,
        personGeneration: 'dont_allow',
        negativePrompt: IMAGEN_NEGATIVE_PROMPT
      }
    };

    const restRes = await fetch(restEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(restBody)
    });

    if (!restRes.ok) {
      const errorJson = await restRes.json().catch(() => ({}));
      const msg = errorJson?.error?.message || `Imagen API returned status ${restRes.status}`;
      throw new Error(msg);
    }

    const data = await restRes.json();
    const firstPrediction = data?.predictions?.[0];
    if (firstPrediction?.bytesBase64Encoded) {
      base64Image = firstPrediction.bytesBase64Encoded;
      mimeType = firstPrediction.mimeType || 'image/jpeg';
      source = 'imagen-3.0-rest';
    } else {
      throw new Error('NO_PREDICTIONS: Imagen API did not return image bytes.');
    }
  }

  if (!base64Image) {
    throw new Error('FAILED_TO_GENERATE: No image bytes returned.');
  }

  // Ensure clean base64 string without data prefix
  if (base64Image.startsWith('data:')) {
    const commaIdx = base64Image.indexOf(',');
    if (commaIdx !== -1) {
      base64Image = base64Image.substring(commaIdx + 1);
    }
  }

  return {
    success: true,
    base64Data: `data:${mimeType};base64,${base64Image}`,
    rawBase64: base64Image,
    mimeType,
    prompt,
    source,
    model: usedModel
  };
}

/**
 * Sanitizes error messages by aggressively redacting any Gemini/Google API keys.
 */
export function sanitizeErrorForClient(errMsg, apiKey = '') {
  let clean = String(errMsg || 'An error occurred during image generation.');
  if (apiKey && apiKey.length > 5) {
    clean = clean.split(apiKey).join('[REDACTED_API_KEY]');
  }
  const envKey1 = process.env.GEMINI_API_KEY;
  if (envKey1 && envKey1.length > 5) {
    clean = clean.split(envKey1).join('[REDACTED_API_KEY]');
  }
  const envKey2 = process.env.GEMINI_API_KEY2;
  if (envKey2 && envKey2.length > 5) {
    clean = clean.split(envKey2).join('[REDACTED_API_KEY]');
  }
  const envKey3 = CONFIG.gemini?.apiKey;
  if (envKey3 && envKey3.length > 5) {
    clean = clean.split(envKey3).join('[REDACTED_API_KEY]');
  }
  clean = clean.replace(/AIzaSy[A-Za-z0-9_-]{33}/g, '[REDACTED_API_KEY]');
  clean = clean.replace(/AQ\.[A-Za-z0-9_-]{30,}/g, '[REDACTED_API_KEY]');
  return clean;
}

/**
 * Validates request payload for food image generation.
 */
export function validateFoodImageGenRequest(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a valid JSON object.' };
  }

  const rawDishName = String(body.dishName || body.itemName || body.prompt || '').trim();
  if (!rawDishName || rawDishName.length < 2) {
    return { valid: false, error: 'dishName is required (minimum 2 characters).' };
  }
  if (rawDishName.length > 100) {
    return { valid: false, error: 'dishName cannot exceed 100 characters.' };
  }

  const sanitizedDishName = rawDishName.replace(/[<>`$\x00-\x1F]/g, '').trim();
  if (sanitizedDishName.length < 2) {
    return { valid: false, error: 'dishName must contain at least 2 valid characters.' };
  }

  const ALLOWED_ASPECT_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'];
  const aspectRatio = ALLOWED_ASPECT_RATIOS.includes(body.aspectRatio) ? body.aspectRatio : '1:1';

  let dietary = [];
  if (Array.isArray(body.dietary)) {
    dietary = body.dietary.map(d => String(d || '').replace(/[<>`$\x00-\x1F]/g, '').trim()).filter(Boolean).slice(0, 5);
  } else if (typeof body.dietary === 'string' && body.dietary.trim()) {
    dietary = body.dietary.split(',').map(d => d.replace(/[<>`$\x00-\x1F]/g, '').trim()).filter(Boolean).slice(0, 5);
  }

  return {
    valid: true,
    data: {
      dishName: sanitizedDishName,
      cuisine: String(body.cuisine || '').replace(/[<>`$\x00-\x1F]/g, '').trim().slice(0, 50),
      servingStyle: String(body.servingStyle || '').replace(/[<>`$\x00-\x1F]/g, '').trim().slice(0, 150),
      dietary,
      aspectRatio,
      clientId: String(body.clientId || '').trim().slice(0, 50),
      variation: Math.max(0, parseInt(body.variation, 10) || 0)
    }
  };
}

const foodImageCooldownMap = new Map();
const FOOD_IMAGE_COOLDOWN_MS = 5000;
const FOOD_IMAGE_HOURLY_LIMIT = 20;
const FOOD_IMAGE_HOURLY_WINDOW_MS = 3600000;

/**
 * Enforces per-client/IP rate limits:
 * - 5 second minimum cooldown between successive calls
 * - 20 requests per hour burst limit
 */
export function checkFoodImageRateLimit(clientKey) {
  const now = Date.now();
  const entry = foodImageCooldownMap.get(clientKey) || { lastRequest: 0, requestsThisHour: [] };

  // 1. Minimum 5-second cooldown
  const elapsed = now - entry.lastRequest;
  if (elapsed < FOOD_IMAGE_COOLDOWN_MS) {
    const waitSecs = Math.max(1, Math.ceil((FOOD_IMAGE_COOLDOWN_MS - elapsed) / 1000));
    return {
      allowed: false,
      message: `Please wait ${waitSecs}s before generating another food image.`,
      retryAfter: waitSecs,
      cooldown: true
    };
  }

  // 2. Sliding 1-hour burst limit (max 20)
  const recentRequests = entry.requestsThisHour.filter(t => (now - t) < FOOD_IMAGE_HOURLY_WINDOW_MS);
  if (recentRequests.length >= FOOD_IMAGE_HOURLY_LIMIT) {
    const oldest = recentRequests[0];
    const retryAfter = Math.max(1, Math.ceil((FOOD_IMAGE_HOURLY_WINDOW_MS - (now - oldest)) / 1000));
    return {
      allowed: false,
      message: 'Hourly image generation quota reached for this terminal. Please try again later or upload an image.',
      retryAfter,
      cooldown: false
    };
  }

  // Record timestamp
  recentRequests.push(now);
  foodImageCooldownMap.set(clientKey, { lastRequest: now, requestsThisHour: recentRequests });
  return { allowed: true };
}

/**
 * Resets food image rate limits (used in testing or cache resets).
 */
export function resetFoodImageRateLimits() {
  foodImageCooldownMap.clear();
}

