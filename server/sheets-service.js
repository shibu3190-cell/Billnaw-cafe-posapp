// server/sheets-service.js - Google Sheets Relay Service
// Keeps confidential Webhook URLs and API credentials hidden on backend.
// Browser clients only communicate with /api/sheets/* endpoints.

import { CONFIG } from './config.js';
import { validateGoogleSheetsWebhookUrl } from './network-guard.js';

export async function relayGoogleSheetsAction({ action, clientId, data, customWebhookUrl }) {
  const cleanAction = typeof action === 'string' ? action.trim() : '';
  if (!cleanAction || !/^[A-Za-z0-9_.:-]{1,64}$/.test(cleanAction)) {
    const err = new Error('Invalid or missing Google Sheets relay action.');
    err.statusCode = 400;
    throw err;
  }

  // Use custom webhook only if provided in server env or shop profile, else use server default
  const targetUrl = customWebhookUrl || CONFIG.sheets.defaultWebhookUrl;

  if (!targetUrl) {
    throw new Error('Google Sheets webhook URL is not configured on the backend.');
  }

  const urlCheck = validateGoogleSheetsWebhookUrl(targetUrl);
  if (!urlCheck.valid) {
    const err = new Error(urlCheck.error || 'Invalid Google Sheets webhook URL.');
    err.statusCode = 400;
    throw err;
  }

  const payload = {
    action: cleanAction,
    clientId: clientId || 'DEFAULT',
    data,
    timestamp: new Date().toISOString()
  };

  try {
    // Google Apps Script /exec webhooks return a 302 redirect to script.googleusercontent.com after executing doPost;
    // validate every redirect target against the allowlist instead of blindly following or breaking live GAS webhooks.
    const MAX_SHEETS_REDIRECTS = 1;
    let currentUrl = urlCheck.url;
    let res = null;
    for (let hop = 0; hop <= MAX_SHEETS_REDIRECTS; hop++) {
      res = await fetch(currentUrl, {
        method: hop === 0 ? 'POST' : 'GET',
        headers: hop === 0 ? { 'Content-Type': 'application/json' } : undefined,
        redirect: 'manual',
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(15000)
          : undefined,
        body: hop === 0 ? JSON.stringify(payload) : undefined
      });
      if (res.status >= 300 && res.status < 400) {
        await res.text().catch(() => '');
        const loc = res.headers?.get?.('location') || '';
        if (!loc || hop === MAX_SHEETS_REDIRECTS) {
          const redirectErr = new Error('Too many or missing redirects from Google Sheets webhook.');
          redirectErr.statusCode = 400;
          throw redirectErr;
        }
        const resolvedRedirect = new URL(loc, currentUrl).toString();
        const nextCheck = validateGoogleSheetsWebhookUrl(resolvedRedirect);
        if (!nextCheck.valid) {
          const redirectErr = new Error(nextCheck.error || 'Redirect target disallowed for Google Sheets webhook.');
          redirectErr.statusCode = 400;
          throw redirectErr;
        }
        currentUrl = nextCheck.url;
        continue;
      }
      break;
    }

    // Consume response safely without leaking third-party external body back to callers
    await res.text().catch(() => '');
    if (!res.ok) {
      return {
        success: false,
        queued: true,
        status: res.status,
        error: `Google Sheets webhook returned HTTP ${res.status}`
      };
    }

    return {
      success: true,
      status: res.status
    };
  } catch (error) {
    if (error && error.statusCode === 400) {
      throw error;
    }
    console.log('[Sheets Relay] Note:', error.message);
    return {
      success: false,
      queued: true,
      error: error.message
    };
  }
}
