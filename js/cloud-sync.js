// js/cloud-sync.js - Multi-Device Staff Profile Gateway, Real-Time Presence & Background Sync
'use strict';

const _csEsc = (str) => (typeof escapeHtml === 'function')
    ? escapeHtml(str)
    : String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));

// ============================================================================
// 1. CLOUD SYNC LOADING OVERLAY (Full-Screen Branded Hydration Screen)
// ============================================================================

let _cloudSyncHideTimer = null;

function showCloudSyncOverlay(message = 'Syncing Shop Profile, Menu & Active Tables...') {
    if (_cloudSyncHideTimer) {
        clearTimeout(_cloudSyncHideTimer);
        _cloudSyncHideTimer = null;
    }
    let overlay = document.getElementById('cloudSyncOverlay');
    const activeShopName = (typeof shopProfile !== 'undefined' && shopProfile?.name) || localStorage.getItem('billnaw_shop_name') || 'Billnaw POS';
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'cloudSyncOverlay';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:1000040;background:linear-gradient(135deg,#0F3D33 0%,#0B2E26 100%);display:flex;flex-direction:column;align-items:center;justify-content:center;color:#FFFFFF;font-family:inherit;padding:24px;box-sizing:border-box;text-align:center;';
        overlay.innerHTML = `
            <div style="width:72px;height:72px;border-radius:20px;overflow:hidden;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.15);display:flex;align-items:center;justify-content:center;margin-bottom:20px;box-shadow:0 12px 30px rgba(0,0,0,0.3);">
                <img src="icon-192.png" alt="Billnaw POS" style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;">
            </div>
            <h2 style="font-size:22px;font-weight:800;margin:0 0 8px 0;letter-spacing:0.2px;">${_csEsc(activeShopName)} Cloud Sync</h2>
            <p id="cloudSyncStatus" style="font-size:14px;color:rgba(255,255,255,0.78);margin:0 0 24px 0;max-width:320px;line-height:1.4;">${_csEsc(message)}</p>
            <div style="width:240px;height:6px;background:rgba(255,255,255,0.12);border-radius:99px;overflow:hidden;position:relative;">
                <div id="cloudSyncBar" style="height:100%;width:15%;background:linear-gradient(90deg,#10B981,#34D399);border-radius:99px;transition:width 0.35s ease;"></div>
            </div>
            <span id="cloudSyncPct" style="font-size:12px;font-weight:700;color:#A7F3D0;margin-top:10px;">15%</span>
        `;
        document.body.appendChild(overlay);
    } else {
        const titleEl = overlay.querySelector('h2');
        if (titleEl) titleEl.innerText = `${activeShopName} Cloud Sync`;
        setCloudSyncProgress(15, message);
    }
    if (typeof window.setActiveAuthOverlay === 'function') {
        window.setActiveAuthOverlay('cloudSyncOverlay');
    } else if (overlay) {
        overlay.style.zIndex = '1000040';
        overlay.style.display = 'flex';
    }
}

function hideCloudSyncOverlay(immediate = false) {
    if (_cloudSyncHideTimer) {
        clearTimeout(_cloudSyncHideTimer);
        _cloudSyncHideTimer = null;
    }
    const finalizeOverlayHide = () => {
        if (typeof window !== 'undefined' && typeof window.applyStationProfileRestrictions === 'function') {
            try { window.applyStationProfileRestrictions(); } catch (_) {}
        }
        if (typeof window !== 'undefined' && typeof window.enforcePostCloudSyncStaffLock === 'function') {
            try { window.enforcePostCloudSyncStaffLock(); } catch (_) {}
        }
    };
    const overlay = document.getElementById('cloudSyncOverlay');
    if (overlay) {
        setCloudSyncProgress(100, 'Cloud Sync Complete');
        if (immediate) {
            overlay.style.display = 'none';
            finalizeOverlayHide();
        } else {
            _cloudSyncHideTimer = setTimeout(() => {
                _cloudSyncHideTimer = null;
                overlay.style.display = 'none';
                finalizeOverlayHide();
            }, 250);
        }
    } else {
        finalizeOverlayHide();
    }
}

function setCloudSyncProgress(pct, message) {
    const bar = document.getElementById('cloudSyncBar');
    const pctEl = document.getElementById('cloudSyncPct');
    const statusEl = document.getElementById('cloudSyncStatus');
    if (bar) bar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    if (pctEl) pctEl.innerText = `${Math.round(pct)}%`;
    if (statusEl && message) statusEl.innerText = message;
}

window.showCloudSyncOverlay = showCloudSyncOverlay;
window.hideCloudSyncOverlay = hideCloudSyncOverlay;
window.setCloudSyncProgress = setCloudSyncProgress;

// ============================================================================
// 2. WHO'S WORKING? (Staff Profile Selector Gateway)
// ============================================================================

let _pendingSelectedStaff = null;

function showStaffProfileSelector(shopName = '', options = {}) {
    const overlay = document.getElementById('staffProfileSelector');
    if (!overlay) return;

    // Never flicker under/over higher-priority shop login, pairing, or v3 update overlays.
    // If cloudSyncOverlay is currently finishing/hiding (or caller explicitly transitions from Cloud Sync after login),
    // dismiss cloudSyncOverlay immediately so the post-login Profile & PIN screen is NEVER silently aborted!
    let activeOv = (typeof window.getActiveAuthOverlay === 'function') ? window.getActiveAuthOverlay() : null;
    if (activeOv === 'cloudSyncOverlay' && (_cloudSyncHideTimer !== null || (options && options.fromCloudSync === true))) {
        hideCloudSyncOverlay(true);
        activeOv = (typeof window.getActiveAuthOverlay === 'function') ? window.getActiveAuthOverlay() : null;
    }
    if (activeOv === 'shopAuthModal' || activeOv === 'appUpdateInstallOverlay' || activeOv === 'cloudSyncOverlay' || activeOv === 'devicePairingOverlay') {
        return;
    }

    const sName = shopName || (window.shopProfile && (window.shopProfile.name || window.shopProfile.shopName)) || 'BillNaw Cafe';
    const titleEl = document.getElementById('staffSelectorShopName');
    if (titleEl) titleEl.innerText = sName;

    // Reset any stale inline PIN prompt so user picks a profile cleanly
    _cancelStaffPinEntry();

    // Hide the "Skip" link whenever terminal is locked, 24h PIN shift expired, or booted via unverified default fallback
    const skipBtn = overlay.querySelector('button[onclick*="hideStaffProfileSelector"]');
    const mustVerifyPin = _mustForceStaffPinEntry();
    if (skipBtn) {
        skipBtn.style.display = mustVerifyPin ? 'none' : '';
    }

    _renderStaffProfileCards();
    if (typeof window.setActiveAuthOverlay === 'function') {
        window.setActiveAuthOverlay('staffProfileSelector');
    } else {
        overlay.style.zIndex = '1000001';
        overlay.style.display = 'flex';
    }
}

function _mustForceStaffPinEntry() {
    const pinVerifiedRaw = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_pin_verified_at') : null;
    const isShiftPinValid = Boolean(pinVerifiedRaw && (Date.now() - Number(pinVerifiedRaw)) < (24 * 60 * 60 * 1000));
    const isTerminalLocked = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true') ||
        (typeof window !== 'undefined' && window.isTerminalLocked === true);
    const hasUnverifiedBootFallback = (typeof window !== 'undefined') && (
        window._isDefaultBootStaffFallback === true ||
        !window.currentStaff
    );
    return isTerminalLocked || !isShiftPinValid || hasUnverifiedBootFallback;
}

function hideStaffProfileSelector(force = false) {
    const mustVerifyPin = !force && _mustForceStaffPinEntry();
    if (mustVerifyPin) {
        if (typeof showToast === 'function') {
            showToast('Please select your staff profile and enter your 4-digit PIN.', 'warning');
        }
        return false;
    }
    const overlay = document.getElementById('staffProfileSelector');
    if (overlay) overlay.style.display = 'none';
    _cancelStaffPinEntry();
    return true;
}

function _renderStaffProfileCards() {
    const grid = document.getElementById('staffProfileGrid');
    if (!grid) return;

    const staffSource = (typeof window !== 'undefined' && Array.isArray(window.staffList)) ? window.staffList : [];
    const deletedSet = new Set((typeof getDeletedStaffIds === 'function' ? getDeletedStaffIds() : []).map(String));
    const activeStoreCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (window.myClientID || (window.shopProfile && window.shopProfile.storeCode) || '');
    const activeEmail = String((window.shopProfile && (window.shopProfile.ownerEmail || window.shopProfile.email)) || '').toLowerCase().trim();
    const isAbhijitShop = (typeof _isLegacyQuarantineTenant === 'function')
        ? _isLegacyQuarantineTenant(activeStoreCode, activeEmail)
        : (() => {
            const h = (s) => { let v = 2166136261; for (let i = 0; i < s.length; i++) { v ^= s.charCodeAt(i); v = Math.imul(v, 16777619); } return (v >>> 0).toString(16); };
            const lp = activeEmail.split('@')[0];
            return h(String(activeStoreCode || '').trim().toUpperCase()) === '94af19ab' || (lp.length >= 12 && h(lp.slice(0, 12)) === '9528d87c');
        })();
    const BAPI_QUARANTINE_IDS = new Set(['1793965135000', '1793965355981', '1794229462515', '1794307359978', '1794308489640', '1794308708078', '1794308990021', '1794309081290', '1794310972228']);

    // Always synthesize Admin Profile at the very top
    const adminStaff = {
        id: 'admin',
        name: (window.shopProfile && (window.shopProfile.ownerName || window.shopProfile.name)) || 'Store Admin',
        role: 'Admin',
        isAdmin: true
    };

    const seenIds = new Set(['admin', '1']);
    const nonAdminProfiles = [];
    for (const staff of staffSource) {
        if (!staff || !staff.id) continue;
        const sId = String(staff.id);
        if (staff.id === 'admin' || staff.role === 'Admin' || staff.id === 1) continue;
        if (deletedSet.has(sId)) continue;
        if (isAbhijitShop && BAPI_QUARANTINE_IDS.has(sId)) continue;
        if (seenIds.has(sId)) continue;
        seenIds.add(sId);
        nonAdminProfiles.push(staff);
    }

    const allProfiles = [
        adminStaff,
        ...nonAdminProfiles
    ];
    const sessions = (typeof window !== 'undefined' && window.activeStaffSessions) || [];

    grid.innerHTML = allProfiles.map(staff => {
        const isOnline = sessions.some(s => (s.staffId === staff.id || s.staffName === staff.name) && (s.status === 'online' || s.status === 'ONLINE'));
        const initials = (staff.name || 'ST').split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();
        
        const roleBadgeCls = staff.role === 'Admin' ? 'background:#143832;color:#FFF;' :
                             staff.role === 'Cashier' ? 'background:rgba(20,56,50,0.1);color:#143832;' :
                             (staff.role === 'Floor Server' || staff.role === 'Server') ? 'background:rgba(224,90,56,0.1);color:#E05A38;' :
                             'background:rgba(199,126,26,0.1);color:#C77E1A;';

        const roleBorder = staff.role === 'Admin' ? '#143832' :
                           staff.role === 'Cashier' ? '#2563EB' :
                           (staff.role === 'Floor Server' || staff.role === 'Server') ? '#E05A38' : '#C77E1A';

        return `
            <div class="staff-gateway-card" data-staff-id="${_csEsc(String(staff.id))}" data-staff-name="${_csEsc(staff.name || '')}" data-staff-role="${_csEsc(staff.role || '')}" onclick="onStaffProfileSelected(this.dataset.staffId, encodeURIComponent(this.dataset.staffName || ''), encodeURIComponent(this.dataset.staffRole || ''))" style="background:#FFFFFF;border:1.5px solid #E2E8F0;border-radius:16px;padding:16px 12px;text-align:center;cursor:pointer;position:relative;transition:all 0.2s ease;box-shadow:0 4px 14px rgba(0,0,0,0.04);">
                <div style="position:relative;width:52px;height:52px;margin:0 auto 10px auto;">
                    <div style="width:52px;height:52px;border-radius:16px;background:${roleBorder};color:#FFFFFF;display:flex;align-items:center;justify-content:center;font-size:18px;font-weight:800;">${_csEsc(initials)}</div>
                    <span style="position:absolute;bottom:-2px;right:-2px;width:12px;height:12px;border-radius:50%;background:${isOnline ? '#22C55E' : '#94A3B8'};border:2px solid #FFFFFF;"></span>
                </div>
                <div style="font-weight:700;font-size:14px;color:#1E293B;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${_csEsc(staff.name)}</div>
                <span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:700;${roleBadgeCls}">${_csEsc(staff.role)}</span>
            </div>
        `;
    }).join('');
}
window._renderStaffProfileCards = _renderStaffProfileCards;

function onStaffProfileSelected(staffId, encodedName, encodedRole) {
    const staffName = decodeURIComponent(encodedName);
    const staffRole = decodeURIComponent(encodedRole);

    _pendingSelectedStaff = { id: staffId, name: staffName, role: staffRole };

    const staffSource = (typeof window !== 'undefined' && Array.isArray(window.staffList)) ? window.staffList : [];
    const matched = staffSource.find(s => String(s.id) === String(staffId));
    const isFirstLogin = matched && (matched.mustChangePin === true || (matched.initialOtp && !matched.otpConsumed));

    // Prompt for 4-digit PIN / OTP verification
    const pinWrap = document.getElementById('staffPinEntryWrap');
    const pinNameEl = document.getElementById('staffPinName');
    const promptTextEl = pinWrap ? pinWrap.querySelector('p') : null;

    if (pinNameEl) pinNameEl.innerText = staffName;
    if (promptTextEl) {
        const safeStaffName = _csEsc(staffName);
        promptTextEl.innerHTML = isFirstLogin
            ? `Enter 4-Digit Onboarding OTP for <span id="staffPinName" style="color: var(--primary);">${safeStaffName}</span>`
            : `Enter 4-Digit PIN for <span id="staffPinName" style="color: var(--primary);">${safeStaffName}</span>`;
    }

    if (pinWrap) {
        pinWrap.style.display = 'block';
        const pInput = document.getElementById('staffGatewayPinInput');
        if (pInput) {
            pInput.value = '';
            pInput.placeholder = isFirstLogin ? 'OTP' : '••••';
            pInput.focus();
        }
    }
}

function appendGatewayPin(digit) {
    const input = document.getElementById('staffGatewayPinInput');
    if (input && input.value.length < 4) {
        input.value += digit;
        if (input.value.length === 4) {
            confirmStaffProfilePin();
        }
    }
}

function clearGatewayPin() {
    const input = document.getElementById('staffGatewayPinInput');
    if (input) {
        input.value = '';
        input.focus();
    }
}

function backspaceGatewayPin() {
    const input = document.getElementById('staffGatewayPinInput');
    if (input && input.value.length > 0) {
        input.value = input.value.slice(0, -1);
    }
}

function _hasLocalStaffPinMaterial(staff) {
    return Boolean(staff && (staff.pin_hash || staff.pinHash || staff.hash || staff.pin || staff.otpHash || staff.initialOtp));
}

function _hasLocalAdminPinMaterial() {
    const list = (typeof window !== 'undefined' && Array.isArray(window.staffList)) ? window.staffList : [];
    return Boolean(
        (typeof shopProfile !== 'undefined' && (shopProfile?.adminPinHash || shopProfile?.adminSaltedPinHash)) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_admin_pin_hash')) ||
        list.some(s => s && (s.role === 'Admin' || s.role === 'Owner') && _hasLocalStaffPinMaterial(s))
    );
}

async function _cacheLocalVerifiedStaffPin(staff, rawPin) {
    if (!staff || !rawPin) return;
    try {
        const cleanPin = String(rawPin).trim();
        if (typeof generatePinSalt === 'function' && typeof hashPin === 'function') {
            const salt = generatePinSalt();
            const hash = await hashPin(cleanPin, salt);
            staff.pin_salt = salt;
            staff.pin_hash = hash;
            staff.pinSalt = salt;
            staff.pinHash = hash;
            delete staff.pin;
        }
        if (typeof window !== 'undefined' && Array.isArray(window.staffList)) {
            const idx = window.staffList.findIndex(s => s && String(s.id) === String(staff.id));
            if (idx >= 0) {
                window.staffList[idx] = { ...window.staffList[idx], ...staff };
            } else {
                window.staffList.push({ ...staff });
            }
            try { localStorage.setItem('billnaw_store_staff', JSON.stringify(window.staffList)); } catch (_) {}
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_staff', window.staffList).catch(() => {});
        }
        if ((staff.role === 'Admin' || staff.role === 'Owner') && typeof hashString === 'function') {
            const legacyAdminHash = hashString(cleanPin);
            if (typeof window !== 'undefined' && window.shopProfile) {
                window.shopProfile.adminPinHash = legacyAdminHash;
            }
            if (typeof shopProfile !== 'undefined' && shopProfile) {
                shopProfile.adminPinHash = legacyAdminHash;
            }
            try { localStorage.setItem('billnaw_admin_pin_hash', legacyAdminHash); } catch (_) {}
        }
        if (typeof saveToLocal === 'function') saveToLocal();
    } catch (_) {}
}

function _clearStaleStaffTokens() {
    try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem('billnaw_staff_token');
        if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('billnaw_staff_token');
    } catch (_) {}
}

function _refreshFirebaseAfterStaffAuth() {
    if (typeof window === 'undefined') return;
    if (typeof window.forceRefreshFirebaseAuthForStaffChange === 'function') {
        window.forceRefreshFirebaseAuthForStaffChange().catch(() => {});
    } else if (typeof window.hydrateFirebaseAuthSessionFromBackend === 'function') {
        window.hydrateFirebaseAuthSessionFromBackend(true).catch(() => {});
    }
}

let _gatewayPinInFlight = false;
async function confirmStaffProfilePin() {
    if (_gatewayPinInFlight) return;
    if (!_pendingSelectedStaff) return;
    const input = document.getElementById('staffGatewayPinInput');
    const enteredPin = input ? input.value.trim() : '';

    if (enteredPin.length < 4) {
        if (typeof showToast === 'function') showToast("Please enter complete 4-digit PIN / OTP.", "warning");
        return;
    }

    _gatewayPinInFlight = true;
    try {
        let isValid = false;
        let targetStaff = null;
        const staffSource = (typeof window !== 'undefined' && Array.isArray(window.staffList)) ? window.staffList : [];
        const isAdminSelection = (_pendingSelectedStaff.role === 'Admin' || _pendingSelectedStaff.id === 'admin');
        const matched = isAdminSelection
            ? (staffSource.find(s => s && (s.role === 'Admin' || s.role === 'Owner' || s.id === 'admin' || s.id === 1)) || _pendingSelectedStaff)
            : staffSource.find(s => String(s.id) === String(_pendingSelectedStaff.id));
        const hasLocalHash = isAdminSelection ? _hasLocalAdminPinMaterial() : _hasLocalStaffPinMaterial(matched);
        const isOnlineNow = (typeof navigator === 'undefined' || navigator.onLine !== false);

        // 1. Local hash / sandbox verification first (preserves offline shift & VM unit sandboxes without fetch)
        if (isAdminSelection) {
            if (typeof verifyAdminPin === 'function' && (hasLocalHash || typeof fetch !== 'function' || !isOnlineNow)) {
                isValid = await verifyAdminPin(enteredPin);
            } else if (!hasLocalHash && typeof hashString === 'function') {
                const storedHash = (typeof shopProfile !== 'undefined' && shopProfile?.adminPinHash)
                    || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_admin_pin_hash'));
                if (storedHash && hashString(enteredPin) === storedHash) {
                    isValid = true;
                }
            }
            if (isValid) {
                targetStaff = matched || _pendingSelectedStaff;
            }
        } else if (matched) {
            if (typeof verifyStaffPin === 'function' && (hasLocalHash || typeof fetch !== 'function' || !isOnlineNow)) {
                isValid = await verifyStaffPin(matched, enteredPin);
            } else if (typeof verifyPin === 'function' && (matched.pin_salt || matched.pinSalt) && (matched.pin_hash || matched.pinHash)) {
                isValid = await verifyPin(enteredPin, matched.pin_salt || matched.pinSalt, matched.pin_hash || matched.pinHash);
            }
            if (isValid) {
                targetStaff = matched;
            }
        }

        // 2. Dual-path online fallback via POST /api/auth/staff-token when local hashes are stripped/absent
        if (!isValid && !hasLocalHash && typeof fetch === 'function' && isOnlineNow) {
            const activeShopToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
                || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
                || '';
            const storeCode = String(
                (typeof window !== 'undefined' && window.shopProfile && window.shopProfile.storeCode)
                || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
                || ''
            ).trim().toUpperCase();

            if (activeShopToken && storeCode) {
                let authPromise = null;
                try {
                    authPromise = fetch('/api/auth/staff-token', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${activeShopToken}`,
                            'x-auth-token': activeShopToken,
                            'x-shop-id': storeCode,
                            'x-store-code': storeCode
                        },
                        body: JSON.stringify({
                            storeCode,
                            pin: enteredPin,
                            staffId: (matched && matched.id !== undefined && matched.id !== 'admin') ? matched.id : undefined,
                            elevateMenu: false,
                            elevateVoid: false
                        })
                    });
                    if (typeof window !== 'undefined') window._staffTokenInFlightPromise = authPromise;
                    const res = await authPromise;
                    const data = res ? await res.json().catch(() => null) : null;
                    if (res && res.ok && data && data.success) {
                        if (data.requiresFirstLoginPinChange) {
                            const onboardingStaff = { ...(matched || _pendingSelectedStaff), ...(data.staff || {}), mustChangePin: true, otpConsumed: false };
                            _cancelStaffPinEntry();
                            hideStaffProfileSelector(true);
                            if (typeof openFirstLoginPinModal === 'function') {
                                openFirstLoginPinModal(onboardingStaff, enteredPin);
                            } else {
                                activateStaffProfileSession(onboardingStaff);
                            }
                            return;
                        }
                        if (data.staffToken) {
                            const resolvedStaff = { ...(matched || _pendingSelectedStaff), ...(data.staff || {}) };
                            try {
                                if (typeof localStorage !== 'undefined') localStorage.setItem('billnaw_staff_token', data.staffToken);
                                if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('billnaw_staff_token', data.staffToken);
                            } catch (_) {}
                            await _cacheLocalVerifiedStaffPin(resolvedStaff, enteredPin);
                            activateStaffProfileSession(resolvedStaff, { preserveStaffToken: true });
                            _refreshFirebaseAfterStaffAuth();
                            if (typeof flushOfflineSyncQueue === 'function') {
                                flushOfflineSyncQueue(true).catch(() => {});
                            }
                            return;
                        }
                    } else if (res && (res.status === 401 || res.status === 403)) {
                        _clearStaleStaffTokens();
                        if (data && data.adminPinSetupRequired) {
                            if (typeof showToast === 'function') {
                                showToast("Admin PIN is not configured yet. Please set an Admin PIN via Forgot PIN or Settings.", "warning");
                            }
                            clearGatewayPin();
                            return;
                        }
                    } else if (!res || !res.ok) {
                        console.warn('[CloudSync] Backend PIN check failed with HTTP', res ? res.status : 'unknown');
                        if (typeof showToast === 'function') {
                            showToast("Unable to verify PIN with server right now. Please try again.", "warning");
                        }
                        clearGatewayPin();
                        return;
                    }
                } catch (netErr) {
                    console.warn('[CloudSync] Backend PIN check network error:', netErr?.message || netErr);
                    if (typeof showToast === 'function') {
                        showToast("Network error while verifying PIN. Please check your connection and try again.", "warning");
                    }
                    clearGatewayPin();
                    return;
                } finally {
                    if (typeof window !== 'undefined' && window._staffTokenInFlightPromise === authPromise) {
                        window._staffTokenInFlightPromise = null;
                    }
                }
            }
        }

        if (isValid && targetStaff) {
            const isFirstLogin = targetStaff.mustChangePin === true || (targetStaff.initialOtp && !targetStaff.otpConsumed);
            if (isFirstLogin) {
                _cancelStaffPinEntry();
                hideStaffProfileSelector(true);
                if (typeof openFirstLoginPinModal === 'function') {
                    openFirstLoginPinModal(targetStaff, enteredPin);
                } else {
                    activateStaffProfileSession(targetStaff);
                }
                return;
            }
            activateStaffProfileSession(targetStaff);
            if (typeof requestSignedStaffToken === 'function') {
                Promise.resolve(requestSignedStaffToken(targetStaff, enteredPin)).then((tokResult) => {
                    const hasToken = Boolean(tokResult && (typeof tokResult === 'string' || tokResult.ok !== false));
                    if (!hasToken) {
                        const errMeta = (tokResult && typeof tokResult === 'object')
                            ? tokResult
                            : ((typeof window !== 'undefined' && window._lastStaffTokenResult) ? window._lastStaffTokenResult : null);
                        if (errMeta && (errMeta.status === 401 || errMeta.status === 403 || tokResult?.ok === false)) {
                            _clearStaleStaffTokens();
                        }
                        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
                            console.warn('[CloudSync] Staff token acquisition failed:', errMeta || 'No token returned');
                            if (typeof showToast === 'function') {
                                const msg = (errMeta && errMeta.status === 401)
                                    ? 'Staff session rejected by server (401). Please re-enter your PIN or sign in again.'
                                    : 'Signed staff token could not be refreshed; cloud sync may require re-authentication.';
                                showToast(msg, 'warning');
                            }
                        } else {
                            console.info('[CloudSync] Offline shift active; signed staff token deferred until back online.');
                        }
                        return;
                    }
                    _refreshFirebaseAfterStaffAuth();
                    if (typeof flushOfflineSyncQueue === 'function') {
                        flushOfflineSyncQueue(true).catch(() => {});
                    }
                }).catch((err) => {
                    if (err && (err.status === 401 || err.status === 403)) {
                        _clearStaleStaffTokens();
                    }
                    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
                        console.warn('[CloudSync] Staff token acquisition error:', err?.message || err);
                        if (typeof showToast === 'function') {
                            showToast('Staff token acquisition failed: ' + (err?.message || 'Please check connection and retry.'), 'warning');
                        }
                    } else {
                        console.info('[CloudSync] Offline shift active; signed staff token deferred.');
                    }
                });
            }
        } else {
            if (typeof showToast === 'function') showToast("Incorrect PIN / OTP. Please try again.", "error");
            clearGatewayPin();
        }
    } finally {
        _gatewayPinInFlight = false;
    }
}

function _cancelStaffPinEntry() {
    _pendingSelectedStaff = null;
    const pinWrap = document.getElementById('staffPinEntryWrap');
    if (pinWrap) pinWrap.style.display = 'none';
    clearGatewayPin();
}

function activateStaffProfileSession(staff, options = {}) {
    _cancelStaffPinEntry();
    hideStaffProfileSelector(true);
    if (typeof window !== 'undefined') {
        window.isTerminalLocked = false;
        window._isDefaultBootStaffFallback = false;
        window._menuAdminPinAuthorizedUntil = 0;
    }
    try { isTerminalLocked = false; } catch (_) {}
    if (typeof clearSignedStaffTokens === 'function') {
        clearSignedStaffTokens(options && options.preserveStaffToken === true ? 'elevated' : 'all');
    } else if (!(options && options.preserveStaffToken === true)) {
        try {
            localStorage.removeItem('billnaw_staff_token');
            sessionStorage.removeItem('billnaw_staff_token');
            sessionStorage.removeItem('billnaw_elevated_staff_token');
        } catch (e) {}
    }
    try { sessionStorage.removeItem('billnaw_admin_pin_auth_until'); } catch (e) {}

    if (typeof ensureShopProfileHydrated === 'function') {
        Promise.resolve(ensureShopProfileHydrated()).then(() => {
            if (typeof updateProfileVisuals === 'function') updateProfileVisuals();
        }).catch(() => {});
    }

    // 1. Set global active staff (normalized role + Firebase/derived permissions cached locally)
    const normRole = (typeof normalizeRole === 'function') ? normalizeRole(staff.role) : (staff.role || 'Cashier');
    const accessProfile = (typeof buildStaffAccessProfile === 'function')
        ? buildStaffAccessProfile({ ...staff, role: normRole })
        : { id: staff.id, name: staff.name, role: normRole };
    const activeObj = {
        id: staff.id,
        name: staff.name,
        role: normRole,
        permissions: accessProfile.permissions,
        allowedTabs: accessProfile.allowedTabs
    };
    const resolvedRoleFlag = (normRole === 'Admin') ? 'admin' : 'staff';
    window.currentStaff = activeObj;
    window.currentRole = resolvedRoleFlag;
    window.currentStaffAccess = accessProfile;
    try { currentStaff = activeObj; } catch (_) {}
    try { currentRole = resolvedRoleFlag; } catch (_) {}

    const devId = (typeof getDeviceId === 'function' ? getDeviceId() : null) || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_device_id') : null) || 'DEV_' + Math.random().toString(36).substring(2, 9);
    const sessionId = (typeof window !== 'undefined' && window.currentSessionId) || 'sess_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    window.currentSessionId = sessionId;

    // Align station profile to the unlocked staff's actual role so stale WAITER_MOBILE tags never trap a Cashier/Admin
    const derivedStationProfile = normRole === 'Kitchen Chef' ? 'KDS'
        : (normRole === 'Floor Server' ? 'WAITER_MOBILE'
        : (normRole === 'Admin' ? 'ADMIN' : 'BILLING_COUNTER'));

    try {
        localStorage.setItem('billnaw_active_staff', JSON.stringify(activeObj));
        localStorage.setItem('billnaw_staff_access_cache', JSON.stringify(accessProfile));
        localStorage.setItem('billnaw_station_profile', derivedStationProfile);
        localStorage.setItem('billnaw_last_staff_id', String(staff.id));
        localStorage.setItem('billnaw_current_session_id', sessionId);
        localStorage.setItem('billnaw_pin_verified_at', Date.now().toString());
        localStorage.removeItem('billnaw_terminal_locked');
    } catch(e) {}

    const nowIso = new Date().toISOString();
    const sessionRecord = {
        sessionId: sessionId,
        staffId: staff.id,
        staffName: staff.name,
        staffRole: staff.role || 'Cashier',
        deviceId: devId,
        deviceName: localStorage.getItem('billnaw_station_name') || 'Terminal',
        stationProfile: localStorage.getItem('billnaw_station_profile') || 'GENERAL_STATION',
        status: 'ONLINE',
        shiftStartedAt: nowIso,
        lastActiveAt: nowIso,
        isLocked: false
    };

    if (typeof syncSessionRecordToCloud === 'function') {
        syncSessionRecordToCloud(sessionRecord);
    }
    if (typeof startSessionHeartbeat === 'function') {
        startSessionHeartbeat(sessionRecord);
    }

    // 2. Register staffSession in Firebase
    registerStaffSessionCloud(staff);

    // 3. Update UI topbars & RBAC restrictions
    if (typeof updateStaffTopbarDisplay === 'function') {
        updateStaffTopbarDisplay(staff.name, staff.role);
    }
    const hdrStaff = document.getElementById('hdrActionStaffName');
    if (hdrStaff) hdrStaff.innerText = staff.name;
    const slideStaff = document.getElementById('slideStaffName');
    if (slideStaff) slideStaff.innerText = staff.name;

    // 3b. Route to role-appropriate initial view & refresh cart/table action pills after relogin PIN unlock
    const initialView = (typeof resolveInitialViewForStation === 'function')
        ? resolveInitialViewForStation(derivedStationProfile, normRole)
        : (normRole === 'Kitchen Chef' ? 'kds' : (normRole === 'Floor Server' ? 'tables' : 'pos'));
    if (typeof switchView === 'function') {
        try { switchView(initialView); } catch (_) {}
    } else if (typeof switchTab === 'function') {
        try { switchTab(initialView); } catch (_) {}
    }

    if (typeof applyStationProfileRestrictions === 'function') {
        applyStationProfileRestrictions();
    }
    if (typeof enforcePermissions === 'function') {
        enforcePermissions();
    }
    if (typeof updateCartUI === 'function') {
        try { updateCartUI(); } catch (_) {}
    }
    if (typeof syncTableUI === 'function') {
        try { syncTableUI(); } catch (_) {}
    }
    if (typeof updateTableOrderFloatingBar === 'function') {
        try { updateTableOrderFloatingBar(); } catch (_) {}
    }
    if (typeof attachFirestoreListener === 'function') {
        try { attachFirestoreListener(); } catch (_) {}
    }

    if (typeof showToast === 'function') {
        showToast(`Signed in as ${staff.name} (${staff.role})`, "success");
    }
}

// ============================================================================
// 3. REAL-TIME STAFF PRESENCE & 60-SECOND HEARTBEAT (staffSessions node)
// ============================================================================

let _staffPresenceHeartbeatTimer = null;
let _staffPresenceInitRetryTimer = null;
let _presenceSessionEpoch = 0;
let _currentSessionStaffId = null;
let _sessionStartTime = Date.now();
let _cachedActiveMinutes = 0;

function _clearStaffPresenceInitRetry() {
    if (_staffPresenceInitRetryTimer) {
        clearTimeout(_staffPresenceInitRetryTimer);
        _staffPresenceInitRetryTimer = null;
    }
}

function _isTerminalPresenceAuthRejection(result) {
    return Boolean(result && !result.ok && (result.status === 401 || result.status === 403));
}

function _staffTokenMatchesPresenceTarget(token, targetStaffId) {
    if (typeof window !== 'undefined' && typeof window._billnawStaffTokenMatchesTarget === 'function') {
        return window._billnawStaffTokenMatchesTarget(token, targetStaffId);
    }
    return true;
}

async function _sendStaffPresenceBackend(action, payload = {}, { keepalive = false } = {}) {
    if (typeof fetch !== 'function') return { ok: false, status: 0, skipped: true };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, status: 0, skipped: true };
    const _resolvePresenceStore = () => String(
        (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null)
        || (typeof window !== 'undefined' && window.shopProfile && window.shopProfile.storeCode)
        || (typeof localStorage !== 'undefined' && (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')))
        || ''
    ).trim().toUpperCase();
    let activeToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
        || '';
    const storeCode = _resolvePresenceStore();
    if (!activeToken || !storeCode) return { ok: false, status: 0, skipped: true };
    if (!keepalive && typeof window !== 'undefined' && window._staffTokenInFlightPromise) {
        try { await Promise.resolve(window._staffTokenInFlightPromise).catch(() => null); } catch (_) {}
        activeToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
            || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
            || '';
        const storeCodeAfterAwait = _resolvePresenceStore();
        if (!activeToken || !storeCodeAfterAwait || storeCodeAfterAwait !== storeCode) {
            return { ok: false, status: 0, skipped: true };
        }
    }
    const staffToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
        || '';
    if (!_staffTokenMatchesPresenceTarget(staffToken, payload.staffId ?? payload.id)) {
        return { ok: false, status: 403, skipped: true, reason: 'STAFF_TOKEN_MISMATCH' };
    }
    const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${activeToken}`,
        'x-auth-token': activeToken,
        'x-shop-id': storeCode,
        'x-store-code': storeCode
    };
    if (staffToken) headers['x-staff-token'] = staffToken;
    try {
        const res = await fetch('/api/staff-sessions/presence', {
            method: 'POST',
            keepalive: Boolean(keepalive),
            headers,
            body: JSON.stringify({
                storeCode,
                action,
                ...payload
            })
        });
        return { ok: Boolean(res && res.ok), status: Number(res ? res.status : 0) };
    } catch (_) {
        return { ok: false, status: 0 };
    }
}

function _hasAuthenticatedBackendPresenceContext() {
    if (typeof fetch !== 'function') return false;
    const activeToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
        || '';
    return Boolean(activeToken);
}

async function registerStaffSessionCloud(staff) {
    if (!staff || !staff.id) return;
    _clearStaffPresenceInitRetry();
    const myEpoch = ++_presenceSessionEpoch;
    const expectedStaffId = String(staff.id);
    _currentSessionStaffId = staff.id;
    _sessionStartTime = Date.now();
    _cachedActiveMinutes = 0;

    const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (window.shopProfile && window.shopProfile.id) || 'default_shop';
    const shortDevId = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_device_id')) || 'dev-' + Math.random().toString(36).slice(2, 8);
    const devInfo = `${navigator.userAgent.slice(0, 60)} | ${(navigator.userAgentData?.platform || navigator.platform || 'web')}`;

    const sessionPayload = {
        staffId: expectedStaffId,
        staffName: staff.name,
        role: staff.role,
        status: 'online',
        deviceInfo: devInfo,
        shortDeviceId: shortDevId,
        loginTimestamp: new Date().toISOString(),
        lastHeartbeat: new Date().toISOString(),
        totalActiveMinutesToday: 0
    };

    const _isStillCurrentSession = () => (
        myEpoch === _presenceSessionEpoch &&
        String(_currentSessionStaffId || '') === expectedStaffId &&
        !(typeof window !== 'undefined' && window.isTerminalLocked === true)
    );

    const _writeOnlinePresence = async () => {
        if (!_isStillCurrentSession()) return { ok: false, status: 0, skipped: true };
        const payloadNow = { ...sessionPayload, lastHeartbeat: new Date().toISOString() };
        if (_hasAuthenticatedBackendPresenceContext()) {
            return await _sendStaffPresenceBackend('online', payloadNow);
        }
        if (!window.firestoreDB || !window.firestoreDoc || !window.firestoreSetDoc) return { ok: false, status: 0 };
        // Wait for Firebase Auth hydration when window.auth is present so rules never reject with permission-denied
        if (window.auth && !window.auth.currentUser) return { ok: false, status: 0 };
        const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(shopId) : 'shops';
        const docRef = window.firestoreDoc(window.firestoreDB, rootCol, shopId, 'staffSessions', expectedStaffId);
        if (!docRef) return { ok: false, status: 0 };
        await window.firestoreSetDoc(docRef, payloadNow, { merge: true });
        return { ok: true, status: 200 };
    };

    // Route presence through Admin SDK backend endpoint (/api/staff-sessions/presence) when authenticated
    let initRes = { ok: false, status: 0 };
    try {
        initRes = await _writeOnlinePresence();
    } catch(e) {
        console.warn("[Presence] Cloud registration offline fallback:", e.message);
    }

    if (!_isStillCurrentSession()) return;

    // Never retry permanent auth/RBAC rejections (401/403) or leave listeners active against a rejected session
    if (_isTerminalPresenceAuthRejection(initRes)) {
        if (myEpoch === _presenceSessionEpoch) stopStaffPresenceHeartbeat({ skipOfflinePing: true });
        return;
    }

    // On page reload within a 24h shift, unlockTerminal can run before Firebase SDK/Auth finishes initializing.
    // Use a serialized setTimeout chain (~8s bounded wait) so staffSessions recovers from beforeunload's 'offline' status.
    if (!initRes || !initRes.ok) {
        let attempts = 0;
        const maxAttempts = 32; // ~8s bounded wait
        const scheduleRetry = () => {
            if (!_isStillCurrentSession() || attempts >= maxAttempts) {
                if (myEpoch === _presenceSessionEpoch) _clearStaffPresenceInitRetry();
                return;
            }
            _staffPresenceInitRetryTimer = setTimeout(async () => {
                _staffPresenceInitRetryTimer = null;
                attempts++;
                if (!_isStillCurrentSession()) return;
                let retryRes = { ok: false, status: 0 };
                try {
                    retryRes = await _writeOnlinePresence();
                } catch (_) {
                    retryRes = { ok: false, status: 0 };
                }
                if (!_isStillCurrentSession()) return;
                if (_isTerminalPresenceAuthRejection(retryRes)) {
                    stopStaffPresenceHeartbeat({ skipOfflinePing: true });
                    return;
                }
                if ((!retryRes || !retryRes.ok) && attempts < maxAttempts) {
                    scheduleRetry();
                }
            }, 250);
        };
        scheduleRetry();
    }

    // Start 5-minute active-only presence heartbeat (cuts ~80% of idle Firestore writes)
    _startStaffPresenceHeartbeat(shopId, expectedStaffId, myEpoch);
}

function _isActivePresenceSession(sessionEpoch, expectedStaffId) {
    return (
        sessionEpoch === _presenceSessionEpoch &&
        String(_currentSessionStaffId || '') === String(expectedStaffId) &&
        !(typeof window !== 'undefined' && window.isTerminalLocked === true)
    );
}

function _startStaffPresenceHeartbeat(shopId, staffId, sessionEpoch) {
    if (_staffPresenceHeartbeatTimer) {
        clearInterval(_staffPresenceHeartbeatTimer);
        _staffPresenceHeartbeatTimer = null;
    }

    _staffPresenceHeartbeatTimer = setInterval(async () => {
        if (!_isActivePresenceSession(sessionEpoch, staffId) || !shopId) return;

        const isHidden = (typeof document !== 'undefined' && document.visibilityState === 'hidden');
        if (isHidden) return;
        const status = 'online';
        const elapsedMins = Math.floor((Date.now() - _sessionStartTime) / 60000);
        const totalMinutes = _cachedActiveMinutes + elapsedMins;
        const hbPayload = {
            staffId: String(staffId),
            status: status,
            lastHeartbeat: new Date().toISOString(),
            totalActiveMinutesToday: totalMinutes
        };

        try {
            if (_hasAuthenticatedBackendPresenceContext()) {
                const hbRes = await _sendStaffPresenceBackend('heartbeat', hbPayload);
                if (_isTerminalPresenceAuthRejection(hbRes) && sessionEpoch === _presenceSessionEpoch) {
                    stopStaffPresenceHeartbeat({ skipOfflinePing: true });
                }
            } else if (window.firestoreDB && window.firestoreDoc && window.firestoreSetDoc) {
                const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(shopId) : 'shops';
                const docRef = window.firestoreDoc(window.firestoreDB, rootCol, shopId, 'staffSessions', staffId);
                if (docRef) {
                    await window.firestoreSetDoc(docRef, hbPayload, { merge: true });
                }
            }
        } catch(e) {
            console.warn("[Presence] Heartbeat sync failed:", e.message);
        }
    }, 300000);
}

function stopStaffPresenceHeartbeat(options = {}) {
    _presenceSessionEpoch++;
    _clearStaffPresenceInitRetry();
    if (_staffPresenceHeartbeatTimer) {
        clearInterval(_staffPresenceHeartbeatTimer);
        _staffPresenceHeartbeatTimer = null;
    }

    if (options && options.skipOfflinePing === true) {
        _currentSessionStaffId = null;
        return;
    }

    if (_currentSessionStaffId) {
        const offlineStaffId = String(_currentSessionStaffId);
        const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (window.shopProfile && window.shopProfile.id);
        const offlinePayload = {
            staffId: offlineStaffId,
            status: 'offline',
            lastHeartbeat: new Date().toISOString()
        };
        if (_hasAuthenticatedBackendPresenceContext()) {
            _sendStaffPresenceBackend('offline', offlinePayload, { keepalive: true }).catch(() => {});
        } else if (shopId && window.firestoreDB && window.firestoreDoc && window.firestoreSetDoc) {
            const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(shopId) : 'shops';
            const docRef = window.firestoreDoc(window.firestoreDB, rootCol, shopId, 'staffSessions', offlineStaffId);
            if (docRef) {
                window.firestoreSetDoc(docRef, offlinePayload, { merge: true }).catch(() => {});
            }
        }
        _currentSessionStaffId = null;
    }
}

// Window visibility and unload listeners
if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
        stopStaffPresenceHeartbeat();
    });

    document.addEventListener('visibilitychange', () => {
        if (_currentSessionStaffId) {
            const visStaffId = String(_currentSessionStaffId);
            const status = document.visibilityState === 'hidden' ? 'away' : 'online';
            const visPayload = {
                staffId: visStaffId,
                status: status,
                lastHeartbeat: new Date().toISOString()
            };
            if (_hasAuthenticatedBackendPresenceContext()) {
                _sendStaffPresenceBackend(status, visPayload, { keepalive: status === 'away' }).catch(() => {});
            } else {
                const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (window.shopProfile && window.shopProfile.id);
                if (shopId && window.firestoreDB && window.firestoreDoc && window.firestoreSetDoc) {
                    const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(shopId) : 'shops';
                    const docRef = window.firestoreDoc(window.firestoreDB, rootCol, shopId, 'staffSessions', visStaffId);
                    if (docRef) {
                        window.firestoreSetDoc(docRef, visPayload, { merge: true }).catch(() => {});
                    }
                }
            }
        }
    });
}

window.showStaffProfileSelector = showStaffProfileSelector;
window.hideStaffProfileSelector = hideStaffProfileSelector;
window.onStaffProfileSelected = onStaffProfileSelected;
window.appendGatewayPin = appendGatewayPin;
window.clearGatewayPin = clearGatewayPin;
window.backspaceGatewayPin = backspaceGatewayPin;
window.confirmStaffProfilePin = confirmStaffProfilePin;
window._cancelStaffPinEntry = _cancelStaffPinEntry;
window.registerStaffSessionCloud = registerStaffSessionCloud;
window.stopStaffPresenceHeartbeat = stopStaffPresenceHeartbeat;
