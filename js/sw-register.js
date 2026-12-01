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
        const _isPosTransactionActive = () => {
            const waRecent = Boolean(window._waExternalSharePendingAt && (Date.now() - Number(window._waExternalSharePendingAt)) < 120000);
            const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            return Boolean(
                isHidden ||
                waRecent ||
                window._isCheckoutInFlight ||
                window._isKotDispatchInFlight ||
                _hasActiveBackendSync() ||
                _isModalVisible('checkoutModal') ||
                _isModalVisible('kotModal') ||
                _isModalVisible('editOrderModal') ||
                _isModalVisible('billInvoiceModal') ||
                _isModalVisible('waBillPhoneModal')
            );
        };
        const _performSafeReload = () => {
            if (refreshing || window._isApplyingAppUpdate) return;
            if (_isPosTransactionActive()) {
                window._pendingAppUpdateReload = true;
                return;
            }
            if (deferredPollTimer) {
                clearInterval(deferredPollTimer);
                deferredPollTimer = null;
            }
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
                console.log('[SW] App update ready — deferring reload until active checkout/KOT completes.');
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
