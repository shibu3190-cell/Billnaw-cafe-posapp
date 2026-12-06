if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        // Track whether a SW was already controlling this page before registration.
        // Prevents first-time visitors from suffering a redundant full-page reload when SW claims the tab,
        // then flips to true once controlled so future deployments still auto-reload long-running POS tabs.
        let hadController = Boolean(navigator.serviceWorker.controller);

        navigator.serviceWorker.register('./service-worker.js')
            .then(reg => {
                console.log('[SW] ServiceWorker registered with scope:', reg.scope);
                reg.update().catch(() => {});
                if (reg.waiting && hadController) {
                    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                }
                // Check for SW updates periodically
                setInterval(() => {
                    reg.update().catch(() => {});
                }, 10 * 60 * 1000);
            })
            .catch(err => {
                console.warn('[SW] Registration failed:', err);
            });

        // Auto-refresh ONLY when upgrading from an existing SW controller (skip first install & active rush-hour transactions)
        let refreshing = false;
        let deferredPollTimer = null;
        let syncWaitStartedAt = 0;
        const _isModalVisible = (id) => {
            if (typeof document === 'undefined' || !document.getElementById) return false;
            const el = document.getElementById(id);
            return Boolean(el && el.style && el.style.display && el.style.display !== 'none');
        };
        const _hasActiveBackendSync = () => {
            const count = Number(window._inFlightBackendSyncCount || 0);
            if (count <= 0) {
                syncWaitStartedAt = 0;
                return false;
            }
            if (!syncWaitStartedAt) syncWaitStartedAt = Date.now();
            return (Date.now() - syncWaitStartedAt) < 12000;
        };
        const _hasFocusedEditableInput = () => {
            if (typeof document === 'undefined') return false;
            const active = document.activeElement;
            if (!active || !active.tagName) return false;
            const tag = String(active.tagName).toUpperCase();
            return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable === true;
        };
        const _isPosTransactionActive = () => {
            const waRecent = Boolean(window._waExternalSharePendingAt && (Date.now() - Number(window._waExternalSharePendingAt)) < 120000);
            const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            return Boolean(
                isHidden ||
                waRecent ||
                window._isCheckoutInFlight ||
                window._isKotDispatchInFlight ||
                _hasActiveBackendSync() ||
                _hasFocusedEditableInput() ||
                _isModalVisible('checkoutModal') ||
                _isModalVisible('kotModal') ||
                _isModalVisible('editOrderModal') ||
                _isModalVisible('billInvoiceModal') ||
                _isModalVisible('waBillPhoneModal') ||
                _isModalVisible('menuModal') ||
                _isModalVisible('addDishModal') ||
                _isModalVisible('customerModal') ||
                _isModalVisible('staffModal') ||
                _isModalVisible('quickExpenseModal') ||
                _isModalVisible('quickDiscountModal') ||
                _isModalVisible('storeProfileModal') ||
                _isModalVisible('gstConfigModal') ||
                _isModalVisible('paymentConfigModal') ||
                _isModalVisible('printerSettingsModal') ||
                _isModalVisible('clientQuotaModal') ||
                _isModalVisible('aiPreviewModal') ||
                _isModalVisible('loginOverlay') ||
                _isModalVisible('staffSwitchModal') ||
                _isModalVisible('spotManagerOverrideModal') ||
                _isModalVisible('firstLoginPinModal') ||
                _isModalVisible('shopAuthModal') ||
                _isModalVisible('cloudSyncOverlay') ||
                _isModalVisible('devicePairingOverlay')
            );
        };
        const _hideIdleUpdateBanner = () => {
            const el = typeof document !== 'undefined' ? document.getElementById('swIdleUpdateBanner') : null;
            if (el) el.remove();
        };
        const _showIdleUpdateBanner = () => {
            if (typeof document === 'undefined' || !document.body) return;
            if (document.getElementById('swIdleUpdateBanner')) return;
            const banner = document.createElement('div');
            banner.id = 'swIdleUpdateBanner';
            banner.setAttribute('role', 'status');
            banner.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:1000055;background:#0F3D33;color:#F8F6F2;border:1px solid #2DD4BF;border-radius:12px;padding:10px 14px;display:flex;align-items:center;gap:10px;box-shadow:0 8px 24px rgba(0,0,0,0.28);font-family:Poppins,sans-serif;font-size:12px;max-width:340px;';
            const msg = document.createElement('span');
            msg.textContent = 'Update ready — will apply when idle';
            msg.style.cssText = 'font-weight:600;line-height:1.3;';
            const btnNow = document.createElement('button');
            btnNow.type = 'button';
            btnNow.textContent = 'Refresh';
            btnNow.style.cssText = 'background:#2DD4BF;color:#0D2622;border:none;border-radius:8px;padding:5px 10px;font-weight:700;font-size:11px;cursor:pointer;white-space:nowrap;';
            btnNow.onclick = () => {
                _hideIdleUpdateBanner();
                refreshing = true;
                window._pendingAppUpdateReload = false;
                window.location.reload();
            };
            const btnLater = document.createElement('button');
            btnLater.type = 'button';
            btnLater.textContent = 'Later';
            btnLater.style.cssText = 'background:transparent;color:#CBD5E1;border:1px solid rgba(255,255,255,0.25);border-radius:8px;padding:5px 8px;font-size:11px;cursor:pointer;';
            btnLater.onclick = () => {
                _hideIdleUpdateBanner();
            };
            banner.appendChild(msg);
            banner.appendChild(btnNow);
            banner.appendChild(btnLater);
            document.body.appendChild(banner);
        };
        const _performSafeReload = () => {
            if (refreshing || window._isApplyingAppUpdate) return;
            if (_isPosTransactionActive()) {
                window._pendingAppUpdateReload = true;
                _showIdleUpdateBanner();
                return;
            }
            if (deferredPollTimer) {
                clearInterval(deferredPollTimer);
                deferredPollTimer = null;
            }
            _hideIdleUpdateBanner();
            refreshing = true;
            window._pendingAppUpdateReload = false;
            console.log('[SW] New deployment detected, refreshing for latest version...');
            window.location.reload();
        };
        const _flushDeferredReloadIfIdle = () => {
            if (window._pendingAppUpdateReload && !_isPosTransactionActive()) {
                _performSafeReload();
            }
        };
        window.addEventListener('billnaw:checkout-settled', _flushDeferredReloadIfIdle);
        window.addEventListener('billnaw:kot-dispatched', _flushDeferredReloadIfIdle);
        window.addEventListener('billnaw:backend-sync-idle', _flushDeferredReloadIfIdle);

        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!hadController) {
                hadController = Boolean(navigator.serviceWorker.controller);
                return;
            }
            if (window._isApplyingAppUpdate) return;
            if (_isPosTransactionActive()) {
                window._pendingAppUpdateReload = true;
                _showIdleUpdateBanner();
                console.log('[SW] App update ready — deferring reload until active checkout/KOT/input completes.');
                if (!deferredPollTimer) {
                    deferredPollTimer = setInterval(() => {
                        if (!window._pendingAppUpdateReload || refreshing) {
                            clearInterval(deferredPollTimer);
                            deferredPollTimer = null;
                            return;
                        }
                        if (!_isPosTransactionActive()) {
                            _performSafeReload();
                        }
                    }, 1000);
                }
                return;
            }
            _performSafeReload();
        });

        // Receive messages from SW
        navigator.serviceWorker.addEventListener('message', (event) => {
            if (event.data && event.data.type === 'DEPLOY_CACHE_UPDATED') {
                console.log('[SW] Deploy cache updated to:', event.data.version);
            }
        });
    });
}
