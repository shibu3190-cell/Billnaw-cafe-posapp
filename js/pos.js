// ============================================================
// 🛒 JS/POS.JS - Table Management, Cart, Checkout & Thermal Printing
// ============================================================

function switchFloor(floorName, btnEl) {
    if (typeof shopProfile !== 'undefined') shopProfile.activeFloor = floorName;
    const pills = document.querySelectorAll('#posFloorSelector .floor-pill');
    pills.forEach(p => p.classList.remove('active'));
    let targetPill = btnEl;
    if (!targetPill && pills.length > 0) {
        targetPill = Array.from(pills).find(p => p.textContent.trim().toLowerCase() === String(floorName).trim().toLowerCase());
    }
    if (targetPill) targetPill.classList.add('active');
    if (typeof showToast === 'function') showToast(`Floor switched: ${floorName}`);
}
window.switchFloor = switchFloor;

let _lastStaleTableCheckTime = 0;

function checkAndRolloverStaleTables(options = {}) {
    if (typeof tablesInfo === 'undefined' || !tablesInfo) return;
    const now = Date.now();
    // Throttle automatic checks to at most once every 5 minutes unless forced
    if (!options.force && (now - _lastStaleTableCheckTime < 300000)) return;
    _lastStaleTableCheckTime = now;

    const STALE_THRESHOLD_MS = 14 * 60 * 60 * 1000; // 14 hours
    const todayDateStr = new Date(now).toDateString();
    let rolledOverCount = 0;
    const archivedOrders = [];

    for (const [tableNum, tInfo] of Object.entries(tablesInfo)) {
        if (!tInfo) continue;
        const hasItems = Array.isArray(tInfo.items) && tInfo.items.length > 0;
        if (!hasItems) continue;

        const _parseRolloverTs = (val) => {
            if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
            if (typeof val === 'string' && val.trim() !== '') {
                const n = Number(val);
                if (Number.isFinite(n) && n > 0) return n;
                const d = Date.parse(val);
                if (!Number.isNaN(d) && d > 0) return d;
            }
            return 0;
        };
        const savedTime = _parseRolloverTs(tInfo.savedTime) || null;
        const updatedAtTs = _parseRolloverTs(tInfo.updatedAt) || null;
        const lastActivityTs = Math.max(savedTime || 0, updatedAtTs || 0);
        let isStale = false;
        if (lastActivityTs > 0) {
            const lastActivityDateStr = new Date(lastActivityTs).toDateString();
            const elapsedSinceActivity = now - lastActivityTs;
            // Stale if untouched for >= 14 hours, OR from a prior calendar date AND idle for >= 4 hours
            // (protects live midnight-crossing dinner/KOT tables while still rolling over yesterday's abandoned tables)
            if (
                elapsedSinceActivity >= STALE_THRESHOLD_MS ||
                (lastActivityDateStr !== todayDateStr && elapsedSinceActivity >= (4 * 60 * 60 * 1000))
            ) {
                isStale = true;
            }
        }

        if (isStale) {
            rolledOverCount++;
            const tNumInt = Number(tableNum);
            const archiveRecord = {
                id: `archived_tbl_${tableNum}_${savedTime || now}`,
                tableNumber: tNumInt,
                tableName: (typeof getTableName === 'function') ? getTableName(tNumInt) : `Table ${tNumInt}`,
                items: [...tInfo.items],
                savedTime: savedTime,
                archivedAt: now,
                archivedDate: todayDateStr,
                cartDiscount: tInfo.cartDiscount || 0,
                customer: tInfo.customer || null,
                reason: 'PRIOR_DAY_UNBILLED_ROLLOVER'
            };
            archivedOrders.push(archiveRecord);

            // Clean physical table so it is ready for today
            const priorSessionId = tInfo.tableSessionId || tInfo.orderId || null;
            tInfo.status = 'empty';
            tInfo.occupied = false;
            tInfo.items = [];
            tInfo.savedTime = null;
            tInfo.cartDiscount = 0;
            tInfo.customer = null;
            tInfo.kotPrintedMap = {};
            tInfo.kotPending = false;
            tInfo.addonAddedAt = null;
            tInfo.addonAddedBy = '';
            tInfo.lastAddonItemName = '';
            tInfo.readyForBillingTime = null;
            tInfo.readyForBillingBy = null;
            tInfo.tableSessionId = null;
            tInfo.orderId = null;
            tInfo.clearedSessionId = priorSessionId;
            tInfo.clearedAt = now;
            tInfo.updatedAt = now;
        }
    }

    if (rolledOverCount > 0) {
        if (typeof persistTables === 'function') persistTables();
        if (typeof syncTableUI === 'function') syncTableUI();
        if (typeof updateCartUI === 'function') updateCartUI();
        if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        if (typeof idb !== 'undefined' && idb.get && idb.set) {
            idb.get('cafe_unsettled_orders').then(existing => {
                const list = Array.isArray(existing) ? existing : [];
                return idb.set('cafe_unsettled_orders', list.concat(archivedOrders));
            }).catch((err) => {
                if (typeof console !== 'undefined' && console.warn) {
                    console.warn('[POS ROLLOVER] Failed to archive unsettled orders to IndexedDB:', err?.message || err);
                }
            });
        }
        if (typeof showToast === 'function') {
            showToast(`ℹ️ Archived ${rolledOverCount} unpaid table(s) from yesterday to Reports. Physical tables are now clear.`, 'info');
        }
    }
}
window.checkAndRolloverStaleTables = checkAndRolloverStaleTables;

function getEffectiveTableCount() {
    const configuredTables = Math.max(1, parseInt((typeof shopProfile !== 'undefined' && shopProfile?.tableCount) || 5, 10));
    let highestActiveTable = configuredTables;
    if (typeof tablesInfo === 'object' && tablesInfo) {
        Object.keys(tablesInfo).forEach(k => {
            const num = parseInt(k, 10);
            if (!isNaN(num) && tablesInfo[num]?.items?.length > 0 && num > highestActiveTable) {
                highestActiveTable = num;
            }
        });
    }
    return highestActiveTable;
}
window.getEffectiveTableCount = getEffectiveTableCount;

function renderTables() {
    checkAndRolloverStaleTables();
    const grid = document.getElementById('tableGridUI');
    if (!grid) return;
    grid.innerHTML = '';
    const totalTables = getEffectiveTableCount();

    const tablesWrapper = document.getElementById('tablesWrapper');
    if (tablesWrapper) {
        tablesWrapper.style.display = (shopProfile.showTablesInPos === false) ? 'none' : 'block';
    }
    
    let occupiedCount = 0;
    for (let i = 1; i <= totalTables; i++) {
        const tInfo = tablesInfo[i];
        if (tInfo && tInfo.items && tInfo.items.length > 0) occupiedCount++;
    }
    const statsEl = document.getElementById('tableStatsSummary');
    if (statsEl) {
        statsEl.innerHTML = `<strong>${occupiedCount}</strong> Active • <strong>${Math.max(0, totalTables - occupiedCount)}</strong> Vacant`;
    }

    const posActiveBadge = document.getElementById('posActiveTableBadge');
    if (posActiveBadge) {
        posActiveBadge.innerText = getTableName(activeTable);
    }

    const activeNum = Number(activeTable) || 1;
    const tableButtonsHtml = [];
    for (let i = 1; i <= totalTables; i++) {
        const tInfo = tablesInfo[i];
        const tableName = getTableName(i);
        const hasItems = tInfo && tInfo.items && tInfo.items.length > 0;
        const vState = getTableVisualState(i, tInfo);
        let classes = vState.classes;
        const statusTag = vState.statusTag;
        if (i === activeNum) classes += ' selected';
        
        const itemCount = hasItems 
            ? tInfo.items.reduce((s, it) => s + (Number(it?.qty) || 0), 0) 
            : 0;
        const countBadge = itemCount > 0 ? `<span class="table-item-badge">${itemCount}</span>` : '';

        tableButtonsHtml.push(`
            <button type="button" id="table-btn-${i}" class="${classes}" onclick="selectTable(${i})" title="Table ${escapeHtml(tableName)}">
                <div class="table-status-dot"></div>
                <span class="table-num-pill">${i}</span>
                <span class="table-t-code">T${i}</span>
                <span class="table-status-tag">${statusTag}</span>
                <span class="table-btn-name" style="display:none;">${escapeHtml(tableName)}</span>
                ${countBadge}
            </button>
        `);
    }
    grid.innerHTML = tableButtonsHtml.join('');
}
window.renderTables = renderTables;

let _tablesViewFilter = 'all';
let _tablesViewFloor = 'Ground Floor';
let _tablesFilterCollapsed = true;

function toggleTablesFilterCollapse(forceState) {
    const drawer = document.getElementById('tablesCollapsibleFilters');
    const toggleBtn = document.getElementById('tablesFilterToggleBtn');
    if (!drawer) return;
    if (typeof forceState === 'boolean') {
        _tablesFilterCollapsed = !forceState;
    } else {
        _tablesFilterCollapsed = !_tablesFilterCollapsed;
    }
    drawer.style.display = _tablesFilterCollapsed ? 'none' : 'flex';
    if (toggleBtn) {
        toggleBtn.classList.toggle('expanded', !_tablesFilterCollapsed);
        toggleBtn.setAttribute('aria-expanded', String(!_tablesFilterCollapsed));
    }
}
window.toggleTablesFilterCollapse = toggleTablesFilterCollapse;

function renderTablesView(filter) {
    if (filter) _tablesViewFilter = filter;
    const currentFilter = _tablesViewFilter || 'all';
    
    // Throttled reactive sync when viewing tables (15s guard prevents redundant Firestore reads on tab switching)
    if (typeof runBackgroundHealthCheck === 'function') {
        const lastSync = window._lastTablesViewSync || 0;
        if (Date.now() - lastSync > 15000) {
            window._lastTablesViewSync = Date.now();
            runBackgroundHealthCheck(true);
        }
    }
    
    checkAndRolloverStaleTables();
    const grid = document.getElementById('tablesViewGridUI');
    if (!grid) return;
    
    // Strictly scale table count to what the shop selected in settings (default 5)
    // Also include any active tables with orders beyond configured count to prevent orphaned orders
    const totalTables = getEffectiveTableCount();
    
    let occupiedCount = 0;
    let readyBillingCount = 0;
    let vacantCount = 0;
    
    for (let i = 1; i <= totalTables; i++) {
        const tInfo = tablesInfo[i];
        const hasItems = tInfo && tInfo.items && tInfo.items.length > 0;
        if (hasItems) {
            occupiedCount++;
            if (tInfo.status === 'ready_for_billing') readyBillingCount++;
        } else {
            vacantCount++;
        }
    }
    
    const floorLabel = document.getElementById('tablesActiveFloorLabel');
    if (floorLabel) floorLabel.innerText = _tablesViewFloor || 'Ground Floor';

    const filterLabel = document.getElementById('tablesActiveFilterLabel');
    if (filterLabel) {
        const filterNames = { all: 'Filter', occupied: 'Occupied', ready_for_billing: 'Bill Ready', vacant: 'Vacant' };
        filterLabel.innerText = filterNames[currentFilter] || 'Filter';
    }

    const summaryBadge = document.getElementById('tablesViewStatsSummary');
    if (summaryBadge) {
        summaryBadge.innerHTML = readyBillingCount > 0
            ? `<strong>${occupiedCount}</strong> Active • <strong>${readyBillingCount}</strong> Bill Ready • <strong>${vacantCount}</strong> Vacant`
            : `<strong>${occupiedCount}</strong> Active • <strong>${vacantCount}</strong> Vacant`;
    }
    
    let gridHtml = '';
    for (let i = 1; i <= totalTables; i++) {
        const tInfo = tablesInfo[i];
        const tableName = getTableName(i);
        let classes = 'table-btn table-view-card';
        let statusTag = 'VACANT';
        const hasItems = tInfo && tInfo.items && tInfo.items.length > 0;
        
        let totals = { finalTotal: 0 };
        if (hasItems) {
            if (typeof calculateOrderTotals === 'function') {
                totals = calculateOrderTotals(tInfo.items, tInfo.discount);
            } else {
                const sub = tInfo.items.reduce((s, it) => s + ((it.price || 0) * (it.qty || 1)), 0);
                totals = { finalTotal: sub };
            }
        }
        const vState = getTableVisualState(i, tInfo);
        classes = vState.classes + ' table-view-card';
        statusTag = vState.statusTag;
        
        if (i === (Number(activeTable) || 1)) classes += ' selected';
        
        // Filter logic
        if (currentFilter === 'occupied' && !hasItems) continue;
        if (currentFilter === 'ready_for_billing' && (!hasItems || tInfo.status !== 'ready_for_billing')) continue;
        if (currentFilter === 'vacant' && hasItems) continue;
        
        const itemCount = hasItems 
            ? tInfo.items.reduce((s, it) => s + (Number(it?.qty) || 0), 0) 
            : 0;
        const countBadge = itemCount > 0 ? `<span class="table-item-badge">${itemCount}</span>` : '';
        const amountDisplay = hasItems ? `₹ ${totals.finalTotal.toFixed(2)}` : 'Vacant';
        
        gridHtml += `
            <button type="button" id="tables-view-btn-${i}" class="${classes}" onclick="selectTableInTableView(${i})" title="Table ${escapeHtml(tableName)}">
                <div class="table-status-dot"></div>
                <span class="table-num-pill">${i}</span>
                <span class="table-t-code">T${i}</span>
                <span class="table-status-tag">${statusTag}</span>
                <span class="table-btn-name" style="display:none;">${escapeHtml(tableName)}</span>
                <span class="table-card-amount ${hasItems ? 'has-total' : ''}" style="display:none;">${amountDisplay}</span>
                ${countBadge}
            </button>
        `;
    }
    grid.innerHTML = gridHtml;
    
    updateTableOrderFloatingBar();
}
window.renderTablesView = renderTablesView;

function selectTableInTableView(num) {
    const targetNum = parseInt(num, 10);
    if (!Number.isFinite(targetNum) || targetNum < 1) return;
    const wasAlreadySelected = (typeof activeTable !== 'undefined' && Number(activeTable) === targetNum);
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[targetNum] : null;
    const hasItems = tInfo && Array.isArray(tInfo.items) && tInfo.items.length > 0;

    if (typeof selectTable === 'function') {
        selectTable(targetNum);
    } else {
        activeTable = targetNum;
        window.activeTable = targetNum;
    }
    
    // Guarantee strictly 1 selected card on grid
    const activeNum = Number(activeTable) || 1;
    const allCards = document.querySelectorAll('.table-view-card[id^="tables-view-btn-"]');
    allCards.forEach(btn => {
        const idNum = parseInt(btn.id.replace('tables-view-btn-', ''), 10);
        if (idNum === activeNum) btn.classList.add('selected');
        else btn.classList.remove('selected');
    });
    
    updateTableOrderFloatingBar();

    // If user taps an already-selected vacant table, jump to POS to add items
    if (wasAlreadySelected && !hasItems && typeof switchTab === 'function') {
        switchTab('pos');
    }
}
window.selectTableInTableView = selectTableInTableView;

function openCartDrawerFromTableView() {
    if (typeof updateCartUI === 'function') updateCartUI();
    const drawer = document.getElementById('cartDrawer');
    const overlay = document.getElementById('cartDrawerOverlay');
    if (drawer) {
        const isClosing = drawer.classList.contains('open');
        if (isClosing) {
            drawer.classList.remove('open');
            if (overlay) overlay.classList.remove('show');
            document.body?.classList.remove('cart-drawer-from-tables');
        } else {
            document.body?.classList.add('cart-drawer-from-tables');
            drawer.classList.add('open');
            if (overlay) overlay.classList.add('show');
        }
    }
}
window.openCartDrawerFromTableView = openCartDrawerFromTableView;

function updateTableOrderFloatingBar() {
    const bar = document.getElementById('tableOrderFloatingBar');
    if (!bar) return;
    
    const curT = (typeof activeTable !== 'undefined') ? activeTable : 1;
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[curT] : null;
    const hasItems = tInfo && Array.isArray(tInfo.items) && tInfo.items.length > 0;
    const tableName = (typeof getTableName === 'function') ? getTableName(curT) : `Table ${curT}`;
    
    const codeEl = document.getElementById('tofbTableCode');
    if (codeEl) codeEl.innerText = `T${curT}`;
    
    const nameEl = document.getElementById('tofbTableName');
    if (nameEl) nameEl.innerText = tableName;
    
    const tagEl = document.getElementById('tofbStatusTag');
    const serverEl = document.getElementById('tofbServerTag');
    const previewEl = document.getElementById('tofbItemsPreview');
    const totalEl = document.getElementById('tofbTotalVal');
    const countEl = document.getElementById('tablesFcCount');
    const checkoutBtn = document.getElementById('tofbCheckoutBtn');
    const printBtn = document.getElementById('tofbPrintKotBtn');
    
    // If the table has NO order, no pill should come up at all (exact POS screen behavior)
    if (!hasItems) {
        if (tagEl) {
            tagEl.innerText = 'VACANT';
            tagEl.className = 'tofb-status-tag vacant';
        }
        if (serverEl) serverEl.style.display = 'none';
        if (previewEl) previewEl.innerText = 'No active items';
        if (totalEl) totalEl.innerText = '₹ 0.00';
        if (countEl) countEl.innerText = '0 ITEMS';
        bar.style.display = 'none';
        return;
    }

    let totals = { finalTotal: 0 };
    if (typeof calculateOrderTotals === 'function') {
        totals = calculateOrderTotals(tInfo.items, tInfo.discount);
    } else {
        const sub = tInfo.items.reduce((s, it) => s + ((it.price || 0) * (it.qty || 1)), 0);
        totals = { finalTotal: sub };
    }
    
    const totalQty = tInfo.items.reduce((s, it) => s + (Number(it.qty) || 1), 0);
    if (countEl) countEl.innerText = `${totalQty} ${totalQty === 1 ? 'ITEM' : 'ITEMS'}`;
    
    const vState = getTableVisualState(curT, tInfo);
    const statusText = vState.floatingStatusText;
    
    if (tagEl) {
        tagEl.innerText = statusText;
        tagEl.className = 'tofb-status-tag ' + vState.floatingTagClass;
    }
    
    const waiter = tInfo.readyForBillingBy || tInfo.addonAddedBy || tInfo.serverName || '';
    if (serverEl) {
        if (waiter) {
            serverEl.innerText = `• Server: ${waiter}`;
            serverEl.style.display = 'inline';
        } else {
            serverEl.style.display = 'none';
        }
    }
    
    if (previewEl) {
        const itemsList = tInfo.items.map(it => `${it.qty}x ${it.name}`).join(', ');
        previewEl.innerText = itemsList || `${tInfo.items.length} items ordered`;
    }
    
    if (totalEl) totalEl.innerText = `₹ ${totals.finalTotal.toFixed(2)}`;
    if (checkoutBtn) {
        checkoutBtn.disabled = false;
        checkoutBtn.style.opacity = '1';
    }
    if (printBtn) printBtn.style.display = 'inline-flex';
    
    // Role-first action button: ONLY Floor Server gets Ready for Billing; Cashier, Manager & Admin ALWAYS get CHECKOUT (never overridden by WAITER_MOBILE device tag)
    const activeStaffForBar = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const barNormRole = activeStaffForBar && activeStaffForBar.role
        ? (typeof normalizeRole === 'function' ? normalizeRole(activeStaffForBar.role) : activeStaffForBar.role)
        : '';
    const isFloorServer = barNormRole
        ? (barNormRole === 'Floor Server' || barNormRole === 'Server' || barNormRole === 'Waiter')
        : (typeof isFloorServerRole === 'function' && isFloorServerRole());
    if (checkoutBtn) {
        const btnSpan = checkoutBtn.querySelector('span') || checkoutBtn;
        if (isFloorServer) {
            btnSpan.textContent = 'Ready for Billing';
            checkoutBtn.title = 'Mark Table Ready for Billing & Notify Cashier';
            checkoutBtn.onclick = () => {
                if (typeof handleReadyForBilling === 'function') handleReadyForBilling();
            };
        } else {
            btnSpan.textContent = 'CHECKOUT';
            checkoutBtn.title = 'Proceed to Checkout & Settle';
            checkoutBtn.onclick = () => checkoutFromTableView();
        }
    }
    const addInPosBtn = document.getElementById('tofbAddInPosBtn');
    if (addInPosBtn) {
        const addSpan = addInPosBtn.querySelector('span') || addInPosBtn;
        addSpan.textContent = 'Add / Edit';
    }
    
    bar.style.display = 'flex';
}
window.updateTableOrderFloatingBar = updateTableOrderFloatingBar;

function addItemsInPosFromTableView() {
    document.body?.classList.remove('cart-drawer-from-tables');
    document.getElementById('cartDrawer')?.classList.remove('open');
    document.getElementById('cartDrawerOverlay')?.classList.remove('show');
    const curT = (typeof activeTable !== 'undefined') ? activeTable : 1;
    if (typeof selectTable === 'function') selectTable(curT);
    if (typeof switchTab === 'function') switchTab('pos');
}
window.addItemsInPosFromTableView = addItemsInPosFromTableView;

function checkoutFromTableView() {
    document.body?.classList.remove('cart-drawer-from-tables');
    const curT = (typeof activeTable !== 'undefined') ? activeTable : 1;
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[curT] : null;
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) {
        if (typeof showToast === 'function') showToast(`Table ${curT} has no active order to checkout!`, 'warning');
        return;
    }
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const normRole = active && active.role ? (typeof normalizeRole === 'function' ? normalizeRole(active.role) : active.role) : '';
    if (normRole === 'Floor Server' || normRole === 'Server' || normRole === 'Waiter') {
        if (typeof handleReadyForBilling === 'function') {
            handleReadyForBilling();
        } else if (typeof showToast === 'function') {
            showToast('Floor Server can print KOT & mark Ready for Billing. Counter Cashier settles bills.', 'info');
        }
        return;
    }
    if (typeof openCheckoutModal === 'function') openCheckoutModal();
}
window.checkoutFromTableView = checkoutFromTableView;

function printTableFromTableView() {
    const curT = (typeof activeTable !== 'undefined') ? activeTable : 1;
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[curT] : null;
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) {
        if (typeof showToast === 'function') showToast(`Table ${curT} has no items to print!`, 'warning');
        return;
    }
    if (typeof printKitchenTicket === 'function') {
        printKitchenTicket();
    } else if (typeof showToast === 'function') {
        showToast('Printing unavailable', 'warning');
    }
}
window.printTableFromTableView = printTableFromTableView;

function filterTablesView(filter, btnEl) {
    _tablesViewFilter = filter;
    const container = document.getElementById('tablesFilterPills');
    if (container) {
        container.querySelectorAll('.filter-pill').forEach(b => b.classList.remove('active'));
    }
    if (btnEl) btnEl.classList.add('active');
    renderTablesView(filter);
}
window.filterTablesView = filterTablesView;

function switchTablesFloor(floor, btnEl) {
    _tablesViewFloor = floor;
    const container = document.getElementById('tablesFloorSelector');
    if (container) {
        container.querySelectorAll('.floor-pill').forEach(b => b.classList.remove('active'));
    }
    if (btnEl) btnEl.classList.add('active');
    if (typeof switchFloor === 'function') switchFloor(floor, btnEl);
    renderTablesView();
}
window.switchTablesFloor = switchTablesFloor;

function syncTableUI() {
    const totalTables = getEffectiveTableCount();
    const activeNum = Number(activeTable) || 1;
    let occupiedCount = 0;

    const tablesWrapper = document.getElementById('tablesWrapper');
    if (tablesWrapper) {
        tablesWrapper.style.display = (shopProfile.showTablesInPos === false) ? 'none' : 'block';
    }

    for (let i = 1; i <= totalTables; i++) {
        const tInfo = tablesInfo[i];
        const hasItems = tInfo && tInfo.items && tInfo.items.length > 0;
        if (hasItems) occupiedCount++;

        const tBtn = document.getElementById(`table-btn-${i}`);
        if (tBtn) {
            const vState = getTableVisualState(i, tInfo);
            let classes = vState.classes;
            const statusTag = vState.statusTag;
            if (i === activeNum) classes += ' selected';
            if (tBtn.className !== classes) tBtn.className = classes;

            // Status tag & T-code updates
            const tagEl = tBtn.querySelector('.table-status-tag');
            if (tagEl) tagEl.innerText = statusTag;
            const codeEl = tBtn.querySelector('.table-t-code');
            if (codeEl) codeEl.innerText = `T${i}`;

            // Name update
            const nameEl = tBtn.querySelector('.table-btn-name');
            if (nameEl) nameEl.innerText = getTableName(i);

            // Item count badge update
            const itemCount = hasItems 
                ? tInfo.items.reduce((s, it) => s + (Number(it?.qty) || 0), 0) 
                : 0;
            const existingBadge = tBtn.querySelector('.table-item-badge');
            if (itemCount > 0) {
                if (existingBadge) {
                    existingBadge.innerText = itemCount;
                } else {
                    const badgeSpan = document.createElement('span');
                    badgeSpan.className = 'table-item-badge';
                    badgeSpan.innerText = itemCount;
                    tBtn.appendChild(badgeSpan);
                }
            } else if (existingBadge) {
                existingBadge.remove();
            }
        }
    }

    // Defensive single-selection invariant: clear stale .selected on any extra rendered table buttons
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('#tableGridUI .table-btn[id^="table-btn-"]').forEach(btn => {
            const idNum = parseInt(btn.id.replace('table-btn-', ''), 10);
            if (idNum !== activeNum) btn.classList.remove('selected');
        });
        document.querySelectorAll('#tablesViewGridUI .table-view-card[id^="tables-view-btn-"]').forEach(btn => {
            const idNum = parseInt(btn.id.replace('tables-view-btn-', ''), 10);
            if (idNum === activeNum) btn.classList.add('selected');
            else btn.classList.remove('selected');
        });
    }

    const statsEl = document.getElementById('tableStatsSummary');
    if (statsEl) {
        statsEl.innerHTML = `<strong>${occupiedCount}</strong> Active • <strong>${Math.max(0, totalTables - occupiedCount)}</strong> Vacant`;
    }

    const currentTableName = getTableName(activeTable);
    const aTable = document.getElementById('activeTableUI'); if (aTable) aTable.innerText = currentTableName;
    const cartTableTitle = document.getElementById('cartTableTitle'); if (cartTableTitle) cartTableTitle.innerText = `Table ${currentTableName}`;
    const kTable = document.getElementById('kotTableNoDisplay'); if (kTable) kTable.innerText = currentTableName;
    const kBadge = document.getElementById('kotNextNumberBadge'); if (kBadge && typeof peekNextKotNumber === 'function') kBadge.innerText = 'KOT #' + peekNextKotNumber();
    const cTable = document.getElementById('checkoutTableNoDisplay'); if (cTable) cTable.innerText = currentTableName;
    const discountModalTableNo = document.getElementById('discountModalTableNo'); if (discountModalTableNo) discountModalTableNo.innerText = currentTableName;
    
    const posActiveBadge = document.getElementById('posActiveTableBadge');
    if (posActiveBadge) {
        posActiveBadge.innerText = currentTableName;
    }
    
    // Topbar Active Table Display & Occupied Status (Hidden hook preserved for compatibility)
    const topbarDisplay = document.getElementById('topbarTableDisplay');
    if (topbarDisplay) topbarDisplay.innerText = currentTableName;
    const topbarDot = document.getElementById('topbarTableDot');
    if (topbarDot) {
        const isOccupied = tablesInfo[activeTable] && tablesInfo[activeTable].items && tablesInfo[activeTable].items.length > 0;
        topbarDot.className = 'topbar-table-dot ' + (isOccupied ? 'occupied' : 'empty');
    }
    const topbarPill = document.getElementById('topbarTablePill');
    if (topbarPill) {
        topbarPill.style.display = 'none';
    }

    // Sync Floor Table View if active
    if (document.getElementById('tables')?.classList.contains('active')) {
        if (typeof renderTablesView === 'function') renderTablesView();
    }

    // Live-refresh open checkout modal if active table changed remotely (e.g. add-on item arrived mid-checkout)
    const openCheckoutEl = document.getElementById('checkoutModal');
    if (openCheckoutEl && openCheckoutEl.style.display === 'flex') {
        const activeTInfo = tablesInfo[activeTable];
        if (activeTInfo && Array.isArray(activeTInfo.items) && activeTInfo.items.length > 0 && typeof calculateOrderTotals === 'function') {
            const liveTotals = calculateOrderTotals(activeTInfo.items, activeTInfo.discount);
            const liveTotEl = document.getElementById('checkoutTotal');
            if (liveTotEl) liveTotEl.innerText = liveTotals.finalTotal.toFixed(2);
            const liveItemsEl = document.getElementById('checkoutTotalItems');
            if (liveItemsEl) liveItemsEl.innerText = activeTInfo.items.length;
            const liveAddonBanner = document.getElementById('checkoutAddonNoticeBanner');
            const liveAddonText = document.getElementById('checkoutAddonNoticeText');
            if (liveAddonBanner) {
                const liveAddon = hasUnprintedAddonItems(activeTInfo);
                if (liveAddon.hasAddon) {
                    liveAddonBanner.style.display = 'flex';
                    if (liveAddonText) liveAddonText.innerText = `Includes unprinted add-on items (${liveAddon.unprintedCount} qty)`;
                } else {
                    liveAddonBanner.style.display = 'none';
                }
            }
            const cashInput = document.getElementById('checkoutCashTenderedInput');
            if (cashInput && typeof onCashTenderedChange === 'function') {
                onCashTenderedChange(cashInput.value);
            }
        } else {
            openCheckoutEl.style.display = 'none';
            if (typeof showToast === 'function') {
                showToast('Table was settled on another device.', 'info');
            }
        }
    }
}
window.syncTableUI = syncTableUI;

function triggerSmartMenuUpload() {
    if (typeof switchTab === 'function') switchTab('menu');
    const uploader = document.getElementById('aiMenuUploader') || document.getElementById('aiMenuFileInput');
    if (uploader) {
        try { uploader.value = null; } catch(e) {}
        uploader.click();
    }
}
window.triggerSmartMenuUpload = triggerSmartMenuUpload;

function selectTable(num) { 
    const targetNum = parseInt(num, 10);
    if (!Number.isFinite(targetNum) || targetNum < 1) return;
    const checkoutModal = document.getElementById('checkoutModal');
    const isCheckoutVisible = Boolean(
        checkoutModal &&
        checkoutModal.style &&
        (checkoutModal.style.display === 'flex' || checkoutModal.style.display === 'block')
    );
    if (isCheckoutVisible && typeof onCheckoutTableSelect === 'function') {
        onCheckoutTableSelect(targetNum);
        return;
    }
    if (targetNum !== Number(activeTable) && typeof flushDebouncedTablePersist === 'function') {
        flushDebouncedTablePersist();
    }
    activeTable = targetNum;
    window.activeTable = targetNum;
    syncTableUI(); 
    updateCartUI(); 
    if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities(); 
}
window.selectTable = selectTable;

function bookTable() { 
    let tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[activeTable] : null;
    if (!tInfo) return;
    const currentTableName = (typeof getTableName === 'function') ? getTableName(activeTable) : `Table ${activeTable}`;

    // If table has items, never pre-stamp printed KOT flags — route through sendToKitchen() so KOT prints/dispatches first
    if (Array.isArray(tInfo.items) && tInfo.items.length > 0) {
        const delta = (typeof computeKotDelta === 'function') ? computeKotDelta(activeTable) : { hasNewItems: true };
        if (delta.hasNewItems) {
            if (typeof sendToKitchen === 'function') {
                sendToKitchen();
                return;
            }
            if (tInfo.status !== 'kot' && tInfo.status !== 'ready_for_billing' && tInfo.status !== 'served') {
                tInfo.status = 'saved';
                tInfo.kotPending = true;
            }
            persistTables();
            syncTableUI();
            if (typeof updateCartUI === 'function') updateCartUI();
            if (typeof showToast === 'function') showToast(`Table ${currentTableName} saved — send KOT when ready.`, 'info');
            return;
        } else {
            if (typeof showToast === 'function') showToast("KOT already sent for all items.", "info");
            return;
        }
    }

    // Otherwise, empty table reservation toggle (Cashier / Admin only)
    if (typeof canManageTableStatus === 'function' && !canManageTableStatus()) {
        const staffRole = (typeof currentStaff !== 'undefined' && currentStaff?.role) || 'Server';
        if (typeof showToast === 'function') {
            showToast(`Permission denied: ${staffRole} cannot reserve tables. Only Cashier or Admin can do that.`, 'warning');
        }
        return;
    }

    const newStatus = tInfo.status === 'booked' ? 'empty' : 'booked'; 
    tInfo.status = newStatus; 
    if (typeof broadcastTableDelta === 'function') {
        broadcastTableDelta(activeTable, tInfo);
    } else {
        persistTables(); 
        syncTableUI(); 
    }
    if (typeof showToast === 'function') {
        showToast(tInfo.status === 'booked' ? `Table ${currentTableName} reserved!` : `Table ${currentTableName} reservation cleared!`);
    }
}
window.bookTable = bookTable;

// ⚡ HIGH-THROUGHPUT TABLE PERSIST DEBOUNCER (1000ms Tap Batching; KOT/Checkout flush immediately)
let _tablePersistDebounceTimer = null;
const TABLE_PERSIST_DEBOUNCE_MS = 1000;

function debouncedPersistTables(delay = TABLE_PERSIST_DEBOUNCE_MS) {
    if (typeof idb !== 'undefined' && idb.set && typeof tablesInfo !== 'undefined') {
        idb.set('cafe_tables', tablesInfo);
    }
    if (_tablePersistDebounceTimer) {
        clearTimeout(_tablePersistDebounceTimer);
    }
    _tablePersistDebounceTimer = setTimeout(() => {
        _tablePersistDebounceTimer = null;
        if (typeof persistTables === 'function') {
            persistTables();
        }
    }, delay);
}
window.debouncedPersistTables = debouncedPersistTables;

function flushDebouncedTablePersist() {
    if (_tablePersistDebounceTimer) {
        clearTimeout(_tablePersistDebounceTimer);
        _tablePersistDebounceTimer = null;
        if (typeof persistTables === 'function') {
            persistTables();
        }
    }
}
window.flushDebouncedTablePersist = flushDebouncedTablePersist;

function addToCart(itemId, event) {
    if (event) event.stopPropagation();
    let tInfo = (typeof tablesInfo !== 'undefined' && tablesInfo[activeTable]) ? tablesInfo[activeTable] : (window.tablesInfo ? window.tablesInfo[activeTable] : null); 
    const itemsPool = (typeof menuItems !== 'undefined' && Array.isArray(menuItems) && menuItems.length > 0) ? menuItems : (window.menuItems || []);
    const menuItem = itemsPool.find(m => String(m.id) === String(itemId)); 
    if(!menuItem || !tInfo) return;
    if (menuItem.isDeleted === true || menuItem.isAvailable === false || menuItem.is_active === false) {
        if (typeof showToast === 'function') showToast(`⚠️ ${menuItem.name || 'Item'} is unavailable or removed from menu.`);
        return;
    }
    const wasEmpty = !Array.isArray(tInfo.items) || tInfo.items.length === 0;
    const existing = tInfo.items.find(i => String(i.id) === String(itemId) || (i.name && menuItem.name && i.name === menuItem.name));
    const _rawAvail = (menuItem.stockQty !== undefined && menuItem.stockQty !== null && typeof menuItem.stockQty !== 'boolean' && !(typeof menuItem.stockQty === 'string' && menuItem.stockQty.trim() === '')) ? menuItem.stockQty : menuItem.stock;
    const _availNum = (typeof window !== 'undefined' && typeof window._getMenuStockQty === 'function') ? window._getMenuStockQty(menuItem) : ((Number.isFinite(Number(_rawAvail)) && Number(_rawAvail) > 0) ? Number(_rawAvail) : 0);
    if (menuItem.trackStock && (existing ? existing.qty + 1 : 1) > _availNum) return showToast(`Only ${_availNum} left!`);
    const nowTs = Date.now();
    if (existing) {
        existing.qty = Number(existing.qty || 1) + 1;
    } else {
        const snapPrice = Number(menuItem.price) || 0;
        tInfo.items.push({
            id: menuItem.id,
            name: menuItem.name,
            price: snapPrice,
            rate: snapPrice, // Explicit immutable price snapshot
            gstRate: menuItem.gstRate !== undefined ? Number(menuItem.gstRate) : 0,
            qty: 1,
            qtyKotPrinted: 0,
            image: menuItem.image || menuItem.image_url || '',
            category: menuItem.category || '',
            priceSnapshotAt: nowTs,
            isAvailable: true
        });
    }
    if (wasEmpty || !tInfo.tableSessionId) {
        const devTag = (typeof _syncClientInstanceId === 'string' && _syncClientInstanceId)
            ? _syncClientInstanceId.replace(/[^A-Za-z0-9]/g, '').slice(-6)
            : 'pos';
        const freshSessionId = `TS_${nowTs}_${devTag}_${Math.random().toString(36).slice(2, 6)}`;
        tInfo.tableSessionId = freshSessionId;
        tInfo.orderId = freshSessionId;
        tInfo.tableSeq = 1;
        tInfo.lastOrderId = null;
        tInfo.clearedSessionId = null;
    } else {
        tInfo.tableSeq = (Number(tInfo.tableSeq || 0) || 0) + 1;
    }
    if(tInfo.status === 'empty' || tInfo.status === 'booked' || !tInfo.status) tInfo.status = 'occupied'; 
    tInfo.occupied = true;
    if (wasEmpty || !tInfo.savedTime) tInfo.savedTime = nowTs;
    const prevUpdTs = (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(tInfo.updatedAt) : (Number(tInfo.updatedAt || 0) || 0);
    const prevClrTs = (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(tInfo.clearedAt) : (Number(tInfo.clearedAt || 0) || 0);
    tInfo.updatedAt = Math.max(nowTs, prevUpdTs + 1, prevClrTs + 1);
    tInfo.clearedAt = null;
    if (Array.isArray(tInfo.removedItemIds) && menuItem.id !== undefined && menuItem.id !== null) {
        const addedIdStr = String(menuItem.id);
        tInfo.removedItemIds = tInfo.removedItemIds.filter(r => String(r) !== addedIdStr);
    }
    if (typeof _syncTableAddonStateAfterMutation === 'function') {
        _syncTableAddonStateAfterMutation(activeTable, tInfo, menuItem.name, true);
    }
    debouncedPersistTables(); 
    syncTableUI(); 
    updateCartUI(); 
    if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities(menuItem.id);
}
window.addToCart = addToCart;

function modifyQty(itemId, delta, event) {
    if (event) event.stopPropagation();
    let tInfo = (typeof tablesInfo !== 'undefined' && tablesInfo[activeTable]) ? tablesInfo[activeTable] : (window.tablesInfo ? window.tablesInfo[activeTable] : null); 
    if (!tInfo) return;
    const item = tInfo.items.find(i => String(i.id) === String(itemId)); 
    const itemsPool = (typeof menuItems !== 'undefined' && Array.isArray(menuItems) && menuItems.length > 0) ? menuItems : (window.menuItems || []);
    const menuItem = itemsPool.find(m => String(m.id) === String(itemId));
    if (item) {
        const isRemotelyDeleted = !menuItem && itemsPool.length > 0;
        if (delta > 0 && (isRemotelyDeleted || (menuItem && (menuItem.isDeleted === true || menuItem.isAvailable === false || menuItem.is_active === false)))) {
            if (typeof showToast === 'function') showToast(`⚠️ ${(menuItem && menuItem.name) || item.name || 'Item'} is unavailable or removed from menu.`);
            return;
        }
        const _rawAvail = menuItem ? ((menuItem.stockQty !== undefined && menuItem.stockQty !== null && typeof menuItem.stockQty !== 'boolean' && !(typeof menuItem.stockQty === 'string' && menuItem.stockQty.trim() === '')) ? menuItem.stockQty : menuItem.stock) : 0;
        const _availNum = menuItem ? ((typeof window !== 'undefined' && typeof window._getMenuStockQty === 'function') ? window._getMenuStockQty(menuItem) : ((Number.isFinite(Number(_rawAvail)) && Number(_rawAvail) > 0) ? Number(_rawAvail) : 0)) : 0;
        if (delta > 0 && menuItem && menuItem.trackStock && (item.qty + delta) > _availNum) return showToast(`Only ${_availNum} left!`);
        if (delta < 0) {
            const printedForItem = Math.max(
                Number(item.qtyKotPrinted || 0) || 0,
                (tInfo.kotPrintedMap && tInfo.kotPrintedMap[String(item.id)] !== undefined) ? (Number(tInfo.kotPrintedMap[String(item.id)] || 0) || 0) : 0,
                (tInfo.kotPrintedMap && item.name && tInfo.kotPrintedMap[item.name] !== undefined) ? (Number(tInfo.kotPrintedMap[item.name] || 0) || 0) : 0
            );
            const activeRoleForQty = (typeof currentStaff !== 'undefined' && currentStaff && currentStaff.role)
                ? (typeof normalizeRole === 'function' ? normalizeRole(currentStaff.role) : String(currentStaff.role))
                : '';
            const isFloorServerQty = activeRoleForQty === 'Floor Server' || (typeof isFloorServerRole === 'function' && isFloorServerRole());
            if (isFloorServerQty && printedForItem > 0 && (item.qty + delta) < printedForItem) {
                if (typeof showToast === 'function') {
                    showToast('Cannot reduce or remove already-KOT\'d items. Ask Cashier or Manager.', 'warning');
                }
                return;
            }
        }
        item.qty += delta; 
        if (typeof item.qtyKotPrinted === 'number' && item.qtyKotPrinted > item.qty) {
            item.qtyKotPrinted = Math.max(0, item.qty);
        }
        if (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object') {
            const idKey = String(item.id);
            if (tInfo.kotPrintedMap[idKey] !== undefined && tInfo.kotPrintedMap[idKey] > item.qty) {
                tInfo.kotPrintedMap[idKey] = Math.max(0, item.qty);
            }
            if (item.name && tInfo.kotPrintedMap[item.name] !== undefined && tInfo.kotPrintedMap[item.name] > item.qty) {
                tInfo.kotPrintedMap[item.name] = Math.max(0, item.qty);
            }
        }
        const isDishRemoved = item.qty <= 0;
        if (isDishRemoved) {
            tInfo.items = tInfo.items.filter(i => String(i.id) !== String(itemId));
            const removedIdStr = (item.id !== undefined && item.id !== null) ? String(item.id).trim() : '';
            if (removedIdStr && removedIdStr !== '__proto__' && removedIdStr !== 'constructor' && removedIdStr !== 'prototype') {
                const prevRemoved = Array.isArray(tInfo.removedItemIds) ? tInfo.removedItemIds.map(String) : [];
                if (!prevRemoved.includes(removedIdStr)) prevRemoved.push(removedIdStr);
                tInfo.removedItemIds = prevRemoved.slice(-50);
            }
            if (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object') {
                delete tInfo.kotPrintedMap[String(item.id)];
                if (item.name) delete tInfo.kotPrintedMap[item.name];
            }
        }
        const prevModTs = (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(tInfo.updatedAt) : (Number(tInfo.updatedAt || 0) || 0);
        const nowTs = Math.max(Date.now(), prevModTs + 1);
        tInfo.updatedAt = nowTs;
        tInfo.tableSeq = (Number(tInfo.tableSeq || 0) || 0) + 1;
        if(tInfo.items.length === 0 && tInfo.status !== 'booked') { 
            const hadPrintedKot = Boolean(
                tInfo.status === 'kot' ||
                tInfo.status === 'ready_for_billing' ||
                (tInfo.kotPrintedMap && Object.keys(tInfo.kotPrintedMap).some(k => Number(tInfo.kotPrintedMap[k] || 0) > 0))
            );
            const emptiedSessionId = hadPrintedKot ? (tInfo.tableSessionId || tInfo.orderId || tInfo.clearedSessionId || null) : null;
            tInfo.status = 'empty'; 
            tInfo.occupied = false;
            tInfo.savedTime = null; 
            tInfo.lastReminder = null; 
            tInfo.kotPrintedMap = {};
            tInfo.kotPending = false;
            tInfo.addonAddedAt = null;
            tInfo.addonAddedBy = '';
            tInfo.lastAddonItemName = '';
            tInfo.readyForBillingTime = null;
            tInfo.readyForBillingBy = null;
            tInfo.tableSessionId = null;
            tInfo.orderId = null;
            tInfo.clearedSessionId = emptiedSessionId;
            if (hadPrintedKot) tInfo.clearedAt = nowTs;
        } else if (tInfo.items.length > 0) {
            if (!tInfo.savedTime) {
                tInfo.savedTime = nowTs;
                if (tInfo.status === 'empty') tInfo.status = 'occupied';
                tInfo.clearedAt = null;
            }
            if (typeof _syncTableAddonStateAfterMutation === 'function') {
                _syncTableAddonStateAfterMutation(activeTable, tInfo, item.name, delta > 0);
            }
        }
        debouncedPersistTables(); 
        syncTableUI(); 
        updateCartUI(); 
        if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities(item.id);

        // Sync Kitchen Order Tickets when dish quantity changes or dish is removed
        try {
            const currentTName = typeof getTableName === 'function' ? getTableName(activeTable) : `Table ${activeTable}`;
            const rawKots = localStorage.getItem('billnaw_active_kots');
            if (rawKots) {
                const kotList = JSON.parse(rawKots);
                let changed = false;
                const activeNames = tInfo.items.map(it => it.name);
                const matchingKots = [];
                kotList.forEach(k => {
                    const matches = (
                        k.table_id === currentTName ||
                        k.table_id === `Table ${activeTable}` ||
                        k.table_id === String(activeTable) ||
                        k.kot_id === `KOT-TBL-${activeTable}`
                    );
                    if (matches && ['PENDING', 'PREPARING', 'READY'].includes(k.status)) {
                        if (tInfo.items.length === 0) {
                            k.status = 'CANCELLED';
                            k.cancellation_reason = 'All dishes removed';
                            k.updated_at = new Date().toISOString();
                            changed = true;
                        } else if (isDishRemoved && Array.isArray(k.items)) {
                            const prevLen = k.items.length;
                            k.items = k.items.filter(it => activeNames.includes(it.name));
                            if (k.items.length !== prevLen) {
                                if (k.items.length === 0) {
                                    k.status = 'CANCELLED';
                                    k.cancellation_reason = 'Dishes removed from order';
                                }
                                k.updated_at = new Date().toISOString();
                                changed = true;
                            }
                        } else if (delta < 0 && Array.isArray(k.items)) {
                            matchingKots.push(k);
                        }
                    }
                });
                if (!isDishRemoved && delta < 0 && matchingKots.length > 0) {
                    const totalKotQty = matchingKots.reduce((sum, k) => {
                        const row = k.items.find(it => it.name === item.name);
                        return sum + (row ? (Number(row.quantity) || 0) : 0);
                    }, 0);
                    let excess = totalKotQty - item.qty;
                    for (let i = 0; i < matchingKots.length && excess > 0; i++) {
                        const k = matchingKots[i];
                        const row = k.items.find(it => it.name === item.name);
                        if (!row) continue;
                        const curQty = Number(row.quantity) || 0;
                        const take = Math.min(excess, curQty);
                        if (take > 0) {
                            row.quantity = curQty - take;
                            excess -= take;
                            k.items = k.items.filter(it => (Number(it.quantity) || 0) > 0);
                            if (k.items.length === 0) {
                                k.status = 'CANCELLED';
                                k.cancellation_reason = 'Dishes removed from order';
                            }
                            k.updated_at = new Date().toISOString();
                            changed = true;
                        }
                    }
                }
                if (changed) {
                    localStorage.setItem('billnaw_active_kots', JSON.stringify(kotList));
                    window.dispatchEvent(new CustomEvent('billnaw:kot-status-changed', { detail: { table: currentTName } }));
                    if (window.kotUIInstance && typeof window.kotUIInstance.loadKots === 'function') {
                        window.kotUIInstance.loadKots();
                    }
                }
            }
        } catch(kotErr) {
            console.warn('[POS KOT] Failed to update active KOT on item quantity modification:', kotErr);
            if (typeof showToast === 'function') {
                showToast("⚠️ Warning: Kitchen ticket status could not be auto-updated locally.", "warning");
            }
        }
    }
}
window.modifyQty = modifyQty;

function clearTable() {
    if(confirm("Clear this entire order?")) {
        if (_tablePersistDebounceTimer) {
            clearTimeout(_tablePersistDebounceTimer);
            _tablePersistDebounceTimer = null;
        }
        const curClearTbl = tablesInfo[activeTable];
        const prevClearSess = curClearTbl?.tableSessionId || curClearTbl?.orderId || curClearTbl?.clearedSessionId || null;
        const prevClearTs = (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(curClearTbl?.updatedAt) : (Number(curClearTbl?.updatedAt || 0) || 0);
        const nowTs = Math.max(Date.now(), prevClearTs + 1);
        const currentTName = typeof getTableName === 'function' ? getTableName(activeTable) : `Table ${activeTable}`;
        tablesInfo[activeTable] = { id: String(activeTable), items: [], status: 'empty', occupied: false, savedTime: null, lastReminder: null, kotPrintedMap: {}, addonAddedAt: null, addonAddedBy: '', lastAddonItemName: '', readyForBillingTime: null, readyForBillingBy: null, tableSessionId: null, orderId: null, clearedSessionId: prevClearSess, clearedAt: nowTs, updatedAt: nowTs };
        persistTables();
        syncTableUI();
        updateCartUI();
        if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();

        // Immediately cancel/clear active KOTs for this table
        try {
            const rawKots = localStorage.getItem('billnaw_active_kots');
            if (rawKots) {
                const kotList = JSON.parse(rawKots);
                let changed = false;
                if (Array.isArray(kotList)) {
                    const normCurrentName = String(currentTName || '').trim().toLowerCase();
                    const normTableLabel = `table ${activeTable}`.toLowerCase();
                    const normTableId = String(activeTable).trim().toLowerCase();
                    kotList.forEach(k => {
                        if (!k || typeof k !== 'object') return;
                        const kTbl = String(k.table_id || k.tableNo || '').trim().toLowerCase();
                        const matches = (
                            (normCurrentName && kTbl === normCurrentName) ||
                            kTbl === normTableLabel ||
                            kTbl === normTableId ||
                            k.kot_id === `KOT-TBL-${activeTable}`
                        );
                        if (matches && ['PENDING', 'PREPARING', 'READY'].includes(k.status)) {
                            k.status = 'CANCELLED';
                            k.cancellation_reason = 'Table Cleared';
                            k.updated_at = new Date().toISOString();
                            changed = true;
                        }
                    });
                }
                if (changed) {
                    const cappedKots = kotList.slice(0, 50);
                    localStorage.setItem('billnaw_active_kots', JSON.stringify(kotList));
                    window.dispatchEvent(new CustomEvent('billnaw:kot-status-changed', { detail: { table: currentTName, status: 'CANCELLED' } }));
                    if (typeof persistKots === 'function') {
                        persistKots();
                    } else if (typeof dispatchBackendStoreSync === 'function') {
                        dispatchBackendStoreSync({ kots: cappedKots }, true);
                    }
                }
            }
        } catch(kotErr) {
            console.warn('[POS KOT] Failed to cancel active KOTs on table clear:', kotErr);
            if (typeof showToast === 'function') {
                showToast("⚠️ Notice: Active KOT cancellation failed to persist locally.", "warning");
            }
        }

        if (window.kotUIInstance && typeof window.kotUIInstance.loadKots === 'function') {
            window.kotUIInstance.loadKots();
        }
        if (typeof window.renderKdsUI === 'function') {
            window.renderKdsUI();
        }

        const drawer = document.getElementById('cartDrawer'); if (drawer) drawer.classList.remove('open');
        const overlay = document.getElementById('cartDrawerOverlay'); if (overlay) overlay.classList.remove('show');
    }
}
window.clearTable = clearTable;

// ============================================================
// 🏷️ QUICK DISCOUNT HANDLERS & PRICING GLUE
// ============================================================
let currentDiscountModalType = 'percent';

function getActiveTableCustomer() {
    let tInfo = tablesInfo[activeTable];
    if (tInfo && tInfo.customer) return tInfo.customer;
    if (selectedCustomerForOrder) {
        return customersList.find(c => String(c.id) === String(selectedCustomerForOrder)) || null;
    }
    return null;
}
window.getActiveTableCustomer = getActiveTableCustomer;

function getCustomerEligibleDiscountRate(cust) {
    if (!cust) return 0;
    if (cust.customDiscountRate !== undefined && cust.customDiscountRate !== null && !isNaN(cust.customDiscountRate) && Number(cust.customDiscountRate) > 0) {
        return Number(cust.customDiscountRate);
    }
    const tierRates = shopProfile.tierDiscountRates || { Platinum: 15, Gold: 10, Silver: 5, Bronze: 0 };
    const tier = cust.tier || (typeof calculateCustomerTier === 'function' ? calculateCustomerTier(cust.totalVisits || 0).name : 'Bronze');
    return tierRates[tier] || 0;
}
window.getCustomerEligibleDiscountRate = getCustomerEligibleDiscountRate;

function openQuickDiscountModal(bypassRoleCheck = false) {
    if (!bypassRoleCheck && typeof currentStaff !== 'undefined' && currentStaff) {
        const canDiscount = typeof hasPermission === 'function' ? hasPermission(currentStaff, 'can_apply_discount') : (currentStaff.role === 'Admin' || currentStaff.role === 'Manager');
        if (!canDiscount) {
            if (typeof requestManagerOverride === 'function') {
                requestManagerOverride({
                    title: "Manager Authorization Required",
                    actionDescription: `${currentStaff.role} role cannot apply discounts. Enter Manager or Admin PIN:`,
                    requiredRole: 'Manager',
                    onSuccess: () => {
                        openQuickDiscountModal(true);
                    }
                });
                return;
            }
        }
    }

    let tInfo = tablesInfo[activeTable];
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) {
        return showToast(`Table ${activeTable} is empty! Add items first.`);
    }
    const modal = document.getElementById('quickDiscountModal');
    if (!modal) return;
    
    const tableNoEl = document.getElementById('discountModalTableNo');
    if (tableNoEl) tableNoEl.innerText = activeTable;

    const currentDiscount = tInfo.discount || null;
    currentDiscountModalType = currentDiscount ? currentDiscount.type : 'percent';
    
    setDiscountModalType(currentDiscountModalType, false);
    
    const inputVal = document.getElementById('discountCustomValInput');
    if (inputVal) {
        inputVal.value = currentDiscount ? currentDiscount.value : '';
    }

    const reasonSelect = document.getElementById('discountReasonSelect');
    const customReasonInput = document.getElementById('discountCustomReasonInput');
    if (reasonSelect) {
        if (currentDiscount && currentDiscount.reason) {
            const hasOption = Array.from(reasonSelect.options).some(o => o.value === currentDiscount.reason);
            if (hasOption) {
                reasonSelect.value = currentDiscount.reason;
                if (customReasonInput) customReasonInput.style.display = 'none';
            } else {
                reasonSelect.value = 'custom';
                if (customReasonInput) {
                    customReasonInput.style.display = 'block';
                    customReasonInput.value = currentDiscount.reason;
                }
            }
        } else {
            reasonSelect.value = 'Regular Customer';
            if (customReasonInput) {
                customReasonInput.style.display = 'none';
                customReasonInput.value = '';
            }
        }
    }

    const removeBtn = document.getElementById('btnRemoveDiscountInModal');
    if (removeBtn) {
        removeBtn.style.display = currentDiscount ? 'inline-block' : 'none';
    }

    updateDiscountPreview();
    modal.style.display = 'flex';
}
window.openQuickDiscountModal = openQuickDiscountModal;

function closeQuickDiscountModal() {
    const modal = document.getElementById('quickDiscountModal');
    if (modal) modal.style.display = 'none';
}
window.closeQuickDiscountModal = closeQuickDiscountModal;

function setDiscountModalType(type, shouldRecalc = true) {
    currentDiscountModalType = type;
    const btnPercent = document.getElementById('discountTypePercentBtn');
    const btnFixed = document.getElementById('discountTypeFixedBtn');
    const label = document.getElementById('discountCustomInputLabel');
    const suffix = document.getElementById('discountInputSuffix');

    if (type === 'percent') {
        if (btnPercent) { btnPercent.className = 'btn active'; btnPercent.style.background = 'var(--primary)'; btnPercent.style.color = '#fff'; }
        if (btnFixed) { btnFixed.className = 'btn btn-outline'; btnFixed.style.background = 'transparent'; btnFixed.style.color = 'var(--text-dark)'; }
        if (label) label.innerText = 'Discount Percentage (%)';
        if (suffix) suffix.innerText = '%';
    } else {
        if (btnPercent) { btnPercent.className = 'btn btn-outline'; btnPercent.style.background = 'transparent'; btnPercent.style.color = 'var(--text-dark)'; }
        if (btnFixed) { btnFixed.className = 'btn active'; btnFixed.style.background = 'var(--primary)'; btnFixed.style.color = '#fff'; }
        if (label) label.innerText = 'Flat Cash Discount Amount (₹)';
        if (suffix) suffix.innerText = '₹';
    }

    renderDiscountPresetPills();
    if (shouldRecalc) {
        updateDiscountPreview();
    }
}
window.setDiscountModalType = setDiscountModalType;

function renderDiscountPresetPills() {
    const container = document.getElementById('discountPresetPillsContainer');
    if (!container) return;
    container.innerHTML = '';

    const presets = currentDiscountModalType === 'percent'
        ? (shopProfile.discountPercentPresets || [5, 10, 15, 20, 25])
        : (shopProfile.discountFixedPresets || [20, 50, 100, 200]);

    const currentVal = parseFloat(document.getElementById('discountCustomValInput')?.value) || 0;

    presets.forEach(p => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'filter-pill' + (currentVal === p ? ' active' : '');
        btn.style.fontSize = '12px';
        btn.style.padding = '6px 12px';
        btn.innerText = currentDiscountModalType === 'percent' ? `${p}%` : `₹ ${p}`;
        btn.onclick = () => {
            const input = document.getElementById('discountCustomValInput');
            if (input) input.value = p;
            renderDiscountPresetPills();
            updateDiscountPreview();
        };
        container.appendChild(btn);
    });
}
window.renderDiscountPresetPills = renderDiscountPresetPills;

function onDiscountInputChanged() {
    renderDiscountPresetPills();
    updateDiscountPreview();
}
window.onDiscountInputChanged = onDiscountInputChanged;

function onDiscountReasonSelected(val) {
    const customInput = document.getElementById('discountCustomReasonInput');
    if (!customInput) return;
    if (val === 'custom') {
        customInput.style.display = 'block';
        customInput.focus();
    } else {
        customInput.style.display = 'none';
    }
}
window.onDiscountReasonSelected = onDiscountReasonSelected;

function updateDiscountPreview() {
    let tInfo = tablesInfo[activeTable];
    const items = tInfo?.items || [];
    const val = parseFloat(document.getElementById('discountCustomValInput')?.value) || 0;

    let discountObj = null;
    if (val > 0) {
        discountObj = {
            type: currentDiscountModalType,
            value: val
        };
    }

    const totals = calculateOrderTotals(items, discountObj);

    const grossEl = document.getElementById('discountPreviewGross');
    const amtEl = document.getElementById('discountPreviewAmt');
    const netEl = document.getElementById('discountPreviewNet');

    if (grossEl) grossEl.innerText = `₹ ${totals.grossSubtotal.toFixed(2)}`;
    if (amtEl) amtEl.innerText = `-₹ ${totals.discountAmount.toFixed(2)}`;
    if (netEl) netEl.innerText = `₹ ${totals.finalTotal.toFixed(2)}`;
}
window.updateDiscountPreview = updateDiscountPreview;

function applyQuickDiscount() {
    let tInfo = tablesInfo[activeTable];
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) return showToast("Cart is empty!");

    const val = parseFloat(document.getElementById('discountCustomValInput')?.value) || 0;
    if (val <= 0) {
        return showToast("Please enter a valid discount value greater than 0");
    }

    if (currentDiscountModalType === 'percent') {
        const maxPercent = shopProfile.maxDiscountPercent || 50;
        if (val > maxPercent) {
            return showToast(`⚠️ Discount cannot exceed max limit of ${maxPercent}%`);
        }
    } else {
        const maxFixed = shopProfile.maxDiscountFixed || 1000;
        if (val > maxFixed) {
            return showToast(`⚠️ Fixed discount cannot exceed max limit of ₹ ${maxFixed}`);
        }
    }

    let reason = document.getElementById('discountReasonSelect')?.value || 'Discount';
    if (reason === 'custom') {
        reason = document.getElementById('discountCustomReasonInput')?.value.trim() || 'Custom Discount';
    }

    const totals = calculateOrderTotals(tInfo.items, { type: currentDiscountModalType, value: val });

    tInfo.discount = {
        type: currentDiscountModalType,
        value: val,
        amount: totals.discountAmount,
        reason: reason
    };

    persistTables();
    updateCartUI();
    closeQuickDiscountModal();
    showToast(`🏷️ Discount of ${currentDiscountModalType === 'percent' ? val + '%' : '₹ ' + val} applied!`);
}
window.applyQuickDiscount = applyQuickDiscount;

function removeQuickDiscount() {
    let tInfo = tablesInfo[activeTable];
    if (tInfo) {
        tInfo.discount = null;
        persistTables();
        updateCartUI();
        showToast("Discount removed.");
    }
}
window.removeQuickDiscount = removeQuickDiscount;

function applyCustomerSuggestedDiscount() {
    let tInfo = tablesInfo[activeTable];
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) return showToast("Cart is empty!");

    const cust = getActiveTableCustomer();
    if (!cust) return showToast("No customer selected for this order.");

    const discountRate = getCustomerEligibleDiscountRate(cust);
    if (discountRate <= 0) return showToast("Customer is not eligible for a discount.");

    const totals = calculateOrderTotals(tInfo.items, { type: 'percent', value: discountRate });
    tInfo.discount = {
        type: 'percent',
        value: discountRate,
        amount: totals.discountAmount,
        reason: `${cust.name} (${cust.tier || 'VIP'} Loyalty)`
    };

    persistTables();
    updateCartUI();
    showToast(`🎁 Applied ${discountRate}% VIP discount for ${cust.name}!`);
}
window.applyCustomerSuggestedDiscount = applyCustomerSuggestedDiscount;

function updateCartUI() {
    const cartDiv = document.getElementById('cartUI');
    if (!cartDiv) return;
    if (!tablesInfo[activeTable]) {
        tablesInfo[activeTable] = { items: [], status: 'empty', savedTime: null, lastReminder: null };
    }
    let tInfo = tablesInfo[activeTable];
    let currentCart = tInfo?.items || [];
    let currentDiscount = tInfo?.discount || null;

    if (currentCart.length === 0) {
        cartDiv.innerHTML = `<div style="text-align: center; color: var(--text-muted); margin-top: 40px; font-weight: 600;">Select items from the menu to start an order.</div>`;
    } else {
        const anyKotPrinted = currentCart.some(it => Number(it.qtyKotPrinted || 0) > 0);

        // ⚡ FLICKER-FREE TARGETED DOM DIFFING & IN-PLACE PATCHING (preserves <img> and DOM nodes on + / -)
        const existingCartItems = (cartDiv.querySelectorAll && typeof cartDiv.querySelectorAll === 'function') 
            ? cartDiv.querySelectorAll('.cart-item') 
            : [];
        const existingIds = Array.from(existingCartItems).map(el => el.getAttribute('data-cart-item-id'));
        const targetIds = currentCart.map(it => String(it.id));

        const canPatchInPlace = existingIds.length === targetIds.length &&
                                existingIds.every((id, idx) => id === targetIds[idx]);

        if (canPatchInPlace) {
            currentCart.forEach((item, idx) => {
                const itemEl = existingCartItems[idx];
                if (!itemEl) return;
                const itemTotal = item.price * item.qty;
                const printedQty = Number(item.qtyKotPrinted || 0);
                const orderedQty = Number(item.qty || 0);

                let kotBadgeHtml = '';
                if (anyKotPrinted) {
                    if (orderedQty > printedQty && printedQty > 0) {
                        kotBadgeHtml = ` <span class="cart-kot-badge addon" style="font-size:9px; font-weight:800; padding:1px 5px; border-radius:6px; background:#FEF3C7; color:#B45309; border:1px solid #FDE68A;">+${orderedQty - printedQty} ADD-ON</span>`;
                    } else if (orderedQty > printedQty && printedQty === 0) {
                        kotBadgeHtml = ` <span class="cart-kot-badge addon" style="font-size:9px; font-weight:800; padding:1px 5px; border-radius:6px; background:#FEF3C7; color:#B45309; border:1px solid #FDE68A;">+${orderedQty} ADD-ON</span>`;
                    } else if (printedQty > 0 && orderedQty === printedQty) {
                        kotBadgeHtml = ` <span class="cart-kot-badge sent" style="font-size:9px; font-weight:700; padding:1px 5px; border-radius:6px; background:#DCFCE7; color:#15803D;">KOT Sent</span>`;
                    }
                }

                const nameEl = itemEl.querySelector ? itemEl.querySelector('.cart-item-name') : null;
                if (nameEl) {
                    const expectedNameHtml = `${escapeHtml(item.name)}${kotBadgeHtml}`;
                    if (nameEl.innerHTML !== expectedNameHtml) {
                        nameEl.innerHTML = expectedNameHtml;
                    }
                }

                const mathEl = itemEl.querySelector ? itemEl.querySelector('.cart-item-math') : null;
                if (mathEl) {
                    const expectedMath = `₹ ${item.price.toFixed(2)} each`;
                    if (mathEl.textContent !== expectedMath) mathEl.textContent = expectedMath;
                }

                const lineTotalEl = itemEl.querySelector ? itemEl.querySelector('.cart-item-price') : null;
                if (lineTotalEl) {
                    const expectedTotal = `₹ ${itemTotal.toFixed(2)}`;
                    if (lineTotalEl.textContent !== expectedTotal) lineTotalEl.textContent = expectedTotal;
                }

                const qtySpan = itemEl.querySelector ? itemEl.querySelector('.qty-pill span') : null;
                if (qtySpan) {
                    const expectedQty = String(item.qty);
                    if (qtySpan.textContent !== expectedQty) qtySpan.textContent = expectedQty;
                }
            });
        } else {
            // Single-assignment DOM build (avoids O(N^2) innerHTML += layout destruction)
            const itemsHtml = currentCart.map((item) => {
                let itemTotal = item.price * item.qty;
                const menuItem = (Array.isArray(window.menuItems) ? window.menuItems : []).find(m => String(m.id) === String(item.id));
                const itemImg = item.image || item.image_url || (menuItem && (menuItem.image || menuItem.image_url)) || (typeof getGourmetFoodImage === 'function' ? getGourmetFoodImage(item.name, item.category || (menuItem && menuItem.category)) : '') || '';
                const fallbackSrc = typeof generateFallbackImage === 'function' ? generateFallbackImage(item.name, item.category || (menuItem && menuItem.category) || '') : 'assets/default-food.png';
                const finalThumbSrc = itemImg || fallbackSrc;
                const safeItemIdAttr = escapeHtml(String(item.id));
                const safeItemJsArg = JSON.stringify(item.id).replace(/"/g, '&quot;');
                const finalThumbAttr = escapeHtml(String(finalThumbSrc || ''));
                const fallbackAttr = escapeHtml(String(fallbackSrc || ''));
                const thumbHtml = `<img src="${finalThumbAttr}" alt="${escapeHtml(item.name)}" class="cart-item-thumb" loading="lazy" data-fallback-src="${fallbackAttr}" onerror="this.onerror=null; this.src=this.dataset.fallbackSrc || 'assets/default-food.png';">`;

                const printedQty = Number(item.qtyKotPrinted || 0);
                const orderedQty = Number(item.qty || 0);
                let kotBadgeHtml = '';
                if (anyKotPrinted) {
                    if (orderedQty > printedQty && printedQty > 0) {
                        kotBadgeHtml = ` <span class="cart-kot-badge addon" style="font-size:9px; font-weight:800; padding:1px 5px; border-radius:6px; background:#FEF3C7; color:#B45309; border:1px solid #FDE68A;">+${orderedQty - printedQty} ADD-ON</span>`;
                    } else if (orderedQty > printedQty && printedQty === 0) {
                        kotBadgeHtml = ` <span class="cart-kot-badge addon" style="font-size:9px; font-weight:800; padding:1px 5px; border-radius:6px; background:#FEF3C7; color:#B45309; border:1px solid #FDE68A;">+${orderedQty} ADD-ON</span>`;
                    } else if (printedQty > 0 && orderedQty === printedQty) {
                        kotBadgeHtml = ` <span class="cart-kot-badge sent" style="font-size:9px; font-weight:700; padding:1px 5px; border-radius:6px; background:#DCFCE7; color:#15803D;">KOT Sent</span>`;
                    }
                }

                return `<div class="cart-item" data-cart-item-id="${safeItemIdAttr}">
                    ${thumbHtml}
                    <div class="cart-item-info">
                        <div class="cart-item-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}${kotBadgeHtml}</div>
                        <div class="cart-item-math">₹ ${item.price.toFixed(2)} each</div>
                    </div>
                    <div class="cart-item-right">
                        <span class="cart-item-price">₹ ${itemTotal.toFixed(2)}</span>
                        <div class="qty-pill">
                            <button type="button" onclick="modifyQty(${safeItemJsArg}, -1, event)" aria-label="Decrease quantity">-</button>
                            <span>${Number(item.qty) || 0}</span>
                            <button type="button" onclick="modifyQty(${safeItemJsArg}, 1, event)" aria-label="Increase quantity">+</button>
                        </div>
                    </div>
                </div>`;
            }).join('');

            cartDiv.innerHTML = itemsHtml;
        }
    }
    
    const totals = calculateOrderTotals(currentCart, currentDiscount);
    const totalEl = document.getElementById('totalUI');
    if (totalEl) totalEl.innerText = totals.finalTotal.toFixed(2); 

    // Quick Discount Button in Action Bar
    const discountBtn = document.getElementById('cartDiscountBtn');
    if (discountBtn) {
        if (shopProfile.discountsEnabled === false) {
            discountBtn.style.display = 'none';
        } else {
            discountBtn.style.display = 'inline-block';
            const btnTextEl = discountBtn.querySelector('.btn-text');
            if (currentDiscount && totals.discountAmount > 0) {
                discountBtn.classList.add('active');
                const label = currentDiscount.type === 'percent' 
                    ? `${currentDiscount.value}% Off` 
                    : `₹ ${currentDiscount.value} Off`;
                if (btnTextEl) {
                    btnTextEl.textContent = label;
                } else {
                    discountBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg><span class="btn-text">${label}</span>`;
                }
                discountBtn.style.background = 'var(--success)';
                discountBtn.style.color = '#fff';
            } else {
                discountBtn.classList.remove('active');
                if (btnTextEl) {
                    btnTextEl.textContent = 'Discount';
                } else {
                    discountBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg><span class="btn-text">Discount</span>`;
                }
                discountBtn.style.background = '';
                discountBtn.style.color = '';
            }
        }
    }

    // Discount Breakdown Line Row in Cart Footer
    const discountLineRow = document.getElementById('cartDiscountLineRow');
    const discountDesc = document.getElementById('cartDiscountDesc');
    const discountAmt = document.getElementById('cartDiscountAmt');
    if (discountLineRow) {
        if (currentDiscount && totals.discountAmount > 0) {
            discountLineRow.style.display = 'flex';
            if (discountDesc) {
                const typeLabel = currentDiscount.type === 'percent' ? `${currentDiscount.value}%` : 'Flat';
                const reasonLabel = currentDiscount.reason ? ` (${escapeHtml(currentDiscount.reason)})` : '';
                discountDesc.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg><span>Discount ${typeLabel}${reasonLabel}:</span>`;
            }
            if (discountAmt) discountAmt.innerText = `-₹ ${totals.discountAmount.toFixed(2)}`;
        } else {
            discountLineRow.style.display = 'none';
        }
    }

    // Customer Special Discount Prompt Banner in Cart
    const custBanner = document.getElementById('cartCustomerDiscountBanner');
    const custBannerText = document.getElementById('cartCustomerDiscountText');
    if (custBanner) {
        const activeCust = getActiveTableCustomer();
        const eligibleRate = getCustomerEligibleDiscountRate(activeCust);
        if (shopProfile.discountsEnabled !== false && activeCust && eligibleRate > 0 && (!currentDiscount || currentDiscount.value !== eligibleRate)) {
            custBanner.style.display = 'flex';
            if (custBannerText) {
                custBannerText.innerText = `🎁 ${escapeHtml(activeCust.name)} (${activeCust.tier || 'Loyalty'}): ${eligibleRate}% VIP discount available`;
            }
        } else {
            custBanner.style.display = 'none';
        }
    }

    // 🧠 Factor 3: Psychological Loss Aversion Alert (Protects Diner Loyalty)
    const lossAlertEl = document.getElementById('cartLossAversionAlert');
    const lossAlertMsg = document.getElementById('cartLossAversionMsg');
    if (lossAlertEl) {
        const activeCust = getActiveTableCustomer();
        if (currentCart.length > 0 && totals.finalTotal > 0) {
            if (!activeCust || !activeCust.phone) {
                const ptsEst = Math.max(1, Math.floor(totals.finalTotal / 50));
                const cashEst = Math.max(5, Math.round(totals.finalTotal * 0.05));
                if (lossAlertMsg) {
                    lossAlertMsg.innerHTML = `⚠️ Unclaimed Loyalty: Customer will forfeit <strong>₹ ${cashEst} VIP discount</strong> on this order. (Diner forfeits +${ptsEst} VIP points)`;
                }
                lossAlertEl.style.display = 'flex';
            } else {
                lossAlertEl.style.display = 'none';
            }
        } else {
            lossAlertEl.style.display = 'none';
        }
    }

    // 📊 Factor 4: Relative Evaluation Contrast (Transparent GST Percentage Framing)
    const gstBreakdownEl = document.getElementById('gstBreakdownUI');
    if (gstBreakdownEl) {
        const taxPct = totals.finalTotal > 0 ? ((totals.totalTax / totals.finalTotal) * 100).toFixed(1) : '0';
        if (totals.gstMode === 'exclusive') {
            gstBreakdownEl.innerHTML = totals.totalTax > 0 
                ? `Subtotal ₹ ${totals.subtotal.toFixed(2)} + GST: ₹ ${totals.totalTax.toFixed(2)} <span class="gst-pct-pill">Just ${taxPct}%</span>` 
                : "No GST Applied";
        } else if (totals.gstMode === 'none') {
            gstBreakdownEl.innerText = "GST Exempt (0%)";
        } else {
            gstBreakdownEl.innerHTML = totals.totalTax > 0 
                ? `GST & Service: ₹ ${totals.totalTax.toFixed(2)} <span class="gst-pct-pill">Just ${taxPct}% of total</span>` 
                : "No GST Applied";
        }
    }
    
    let totalItems = currentCart.reduce((sum, item) => sum + item.qty, 0);
    const fc = document.getElementById('floatingCart');
    const desktopBtn = document.getElementById('desktopCheckoutBtn');
    const desktopBtnSub = document.getElementById('desktopCheckoutBtnSub');

    if (desktopBtn) {
        if (totalItems > 0) {
            desktopBtn.disabled = false;
            if (desktopBtnSub) desktopBtnSub.innerText = `₹ ${totals.finalTotal.toFixed(2)} ➔`;
        } else {
            desktopBtn.disabled = true;
            if (desktopBtnSub) desktopBtnSub.innerText = `(Empty)`;
        }
    }
    // Self-healing RBAC guard: ensure Floor Server never sees CHECKOUT on desktop, mobile cart pill, or tables bar
    if (typeof isFloorServerRole === 'function' && isFloorServerRole() && typeof applyStationProfileRestrictions === 'function') {
        const mobileBarBtn = (typeof document !== 'undefined' && typeof document.querySelector === 'function')
            ? document.querySelector('#floatingCart .sc-right')
            : null;
        const tofbBtn = (typeof document !== 'undefined' && typeof document.getElementById === 'function')
            ? document.getElementById('tofbCheckoutBtn')
            : null;
        const hasStaleCheckoutLabel =
            (desktopBtn && String(desktopBtn.textContent || '').toUpperCase().includes('CHECKOUT')) ||
            (mobileBarBtn && String(mobileBarBtn.textContent || '').toUpperCase().includes('CHECKOUT')) ||
            (tofbBtn && String(tofbBtn.textContent || '').toUpperCase().includes('CHECKOUT'));
        if (hasStaleCheckoutLabel) {
            applyStationProfileRestrictions();
        }
    }
    
    if (fc) {
        if (totalItems > 0) {
            fc.style.display = 'flex';
            const fcCount = document.getElementById('fc-count'); if (fcCount) fcCount.innerText = `${totalItems} ITEMS`;
            const fcTot = document.getElementById('fc-total'); if (fcTot) fcTot.innerText = `${totals.finalTotal.toFixed(2)}`;
            fc.classList.remove('pop-animation');
            void fc.offsetWidth;
            fc.classList.add('pop-animation');
        } else {
            fc.style.display = 'none';
            const drawer = document.getElementById('cartDrawer'); if (drawer) drawer.classList.remove('open');
            const overlay = document.getElementById('cartDrawerOverlay'); if (overlay) overlay.classList.remove('show');
            document.body?.classList.remove('cart-drawer-from-tables');
        }
    }
    if (typeof updateTableOrderFloatingBar === 'function') {
        updateTableOrderFloatingBar();
    }
    cartDiv.scrollTop = cartDiv.scrollHeight;
}
window.updateCartUI = updateCartUI;

function toggleCartDrawer() { 
    const drawer = document.getElementById('cartDrawer'); 
    const overlay = document.getElementById('cartDrawerOverlay');
    if (drawer) drawer.classList.toggle('open'); 
    if (overlay && drawer) {
        if (drawer.classList.contains('open')) {
            overlay.classList.add('show');
            if (document.getElementById('tables')?.classList.contains('active')) {
                document.body?.classList.add('cart-drawer-from-tables');
            }
        } else {
            overlay.classList.remove('show');
            document.body?.classList.remove('cart-drawer-from-tables');
        }
    }
}
window.toggleCartDrawer = toggleCartDrawer;

function markServed() { 
    let tInfo = tablesInfo[activeTable]; 
    if(!tInfo || tInfo.items.length === 0) return showToast("Table empty!"); 
    tInfo.status = 'served'; 
    tInfo.lastReminder = Date.now(); 
    persistTables(); 
    syncTableUI(); 
    document.getElementById('cartDrawer')?.classList.remove('open'); 
    document.getElementById('cartDrawerOverlay')?.classList.remove('show'); 
    document.body?.classList.remove('cart-drawer-from-tables');
    showToast(`Table ${activeTable} served. Timer started.`); 
}
window.markServed = markServed;

setInterval(() => { 
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (shopProfile.unpaidTableAlert === false) return;
    const now = Date.now(); 
    let needsSync = false; 
    const total = shopProfile.tableCount || 5;
    for(let i = 1; i <= total; i++) { 
        let tInfo = tablesInfo[i]; 
        if(tInfo && (tInfo.status === 'served' || tInfo.status === 'alert' || tInfo.status === 'saved' || tInfo.status === 'occupied')) { 
            const timeBase = tInfo.lastReminder || tInfo.savedTime;
            if(timeBase && (now - timeBase) >= ALERT_THRESHOLD_MS) { 
                tInfo.status = 'alert'; 
                tInfo.lastReminder = now; 
                needsSync = true; 
                showToast(`⚠️ Table ${i} unpaid!`); 
            } 
        } 
    } 
    if(needsSync) { 
        syncTableUI(); 
        if (typeof idb !== 'undefined' && idb.set) {
            try {
                idb.set('cafe_tables', tablesInfo).catch(() => {});
            } catch (_) {}
        }
    } 
}, 5000);


// ============================================================================
// 3. DELTA-KOT ENGINE (Smart Incremental KOT Printing)
// ============================================================================

function hasUnprintedAddonItems(tInfo) {
    if (!tInfo || !Array.isArray(tInfo.items) || tInfo.items.length === 0) {
        return { hasAddon: false, unprintedCount: 0, isPriorKotOrSaved: false };
    }
    const printedMap = (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object' && !Array.isArray(tInfo.kotPrintedMap)) ? tInfo.kotPrintedMap : {};
    const statusNorm = String(tInfo.status || '').trim().toLowerCase();
    let isPriorKotOrSaved = (
        statusNorm === 'kot' ||
        Object.keys(printedMap).some(k => {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
            const v = Number(printedMap[k] || 0);
            return Number.isFinite(v) && v > 0;
        })
    );
    let unprintedCount = 0;

    for (let idx = 0; idx < tInfo.items.length; idx++) {
        const item = tInfo.items[idx];
        if (!item || typeof item !== 'object') continue;
        const rawOrdered = Number(item.qty ?? item.quantity ?? 0);
        const ordered = (Number.isFinite(rawOrdered) && rawOrdered > 0) ? rawOrdered : 0;
        const rawPrintedItem = Number(item.qtyKotPrinted || 0);
        const printedFromItem = (Number.isFinite(rawPrintedItem) && rawPrintedItem > 0) ? rawPrintedItem : 0;
        const idKey = (item.id !== undefined && item.id !== null) ? String(item.id) : '';
        const nameKey = (item.name && typeof item.name === 'string') ? item.name : '';
        let rawPrintedMap = 0;
        if (idKey && Object.prototype.hasOwnProperty.call(printedMap, idKey)) {
            rawPrintedMap = Number(printedMap[idKey] || 0);
        } else if (nameKey && Object.prototype.hasOwnProperty.call(printedMap, nameKey)) {
            rawPrintedMap = Number(printedMap[nameKey] || 0);
        }
        const printedFromMap = (Number.isFinite(rawPrintedMap) && rawPrintedMap > 0) ? rawPrintedMap : 0;
        const printed = Math.max(printedFromItem, printedFromMap);
        if (printed > 0) isPriorKotOrSaved = true;
        if (ordered > printed) {
            unprintedCount += (ordered - printed);
        }
    }

    return {
        hasAddon: Boolean(isPriorKotOrSaved && unprintedCount > 0),
        unprintedCount,
        isPriorKotOrSaved
    };
}
window.hasUnprintedAddonItems = hasUnprintedAddonItems;

function getTableVisualState(tableId, tInfo) {
    const hasItems = Boolean(tInfo && Array.isArray(tInfo.items) && tInfo.items.length > 0);
    if (!hasItems) {
        return {
            classes: 'table-btn empty',
            cssClasses: 'table-btn empty',
            statusTag: 'VACANT',
            floatingStatusText: 'VACANT',
            floatingTagClass: 'occupied',
            isItemAdded: false,
            unprintedCount: 0,
            hasItems: false
        };
    }

    const addonInfo = hasUnprintedAddonItems(tInfo);
    if (addonInfo.hasAddon) {
        const classes = 'table-btn occupied kot item-added';
        return {
            classes,
            cssClasses: classes,
            statusTag: 'ITEM ADDED',
            floatingStatusText: 'ITEM ADDED',
            floatingTagClass: 'item-added',
            isItemAdded: true,
            unprintedCount: addonInfo.unprintedCount,
            hasItems: true
        };
    }

    if (tInfo.status === 'ready_for_billing') {
        const classes = 'table-btn ready-billing';
        return {
            classes,
            cssClasses: classes,
            statusTag: 'BILL READY',
            floatingStatusText: 'BILL READY',
            floatingTagClass: 'ready-billing',
            isItemAdded: false,
            unprintedCount: 0,
            hasItems: true
        };
    }

    if (tInfo.status === 'billed' || tInfo.status === 'served') {
        const classes = 'table-btn billed';
        return {
            classes,
            cssClasses: classes,
            statusTag: 'BILLED',
            floatingStatusText: 'BILLED',
            floatingTagClass: 'occupied',
            isItemAdded: false,
            unprintedCount: 0,
            hasItems: true
        };
    }

    const hasAnyKotPrinted = Boolean(
        (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object' && Object.values(tInfo.kotPrintedMap).some(q => Number(q || 0) > 0)) ||
        tInfo.items.some(it => Number(it?.qtyKotPrinted || 0) > 0)
    );

    if ((tInfo.status === 'saved' || tInfo.kotPending === true) && !hasAnyKotPrinted) {
        const classes = 'table-btn occupied kot-pending';
        const unprintedCount = tInfo.items.reduce((s, it) => s + (Number(it?.qty || it?.quantity || 0) || 0), 0);
        return {
            classes,
            cssClasses: classes,
            statusTag: 'KOT PENDING',
            floatingStatusText: 'KOT PENDING',
            floatingTagClass: 'kot-pending',
            isItemAdded: false,
            isKotPending: true,
            unprintedCount,
            hasItems: true
        };
    }

    let classes = 'table-btn occupied';
    if (tInfo.status === 'alert') {
        classes += ' alert';
    } else if (tInfo.status === 'kot' || hasAnyKotPrinted) {
        classes += ' kot';
    }
    const savedTs = Number(tInfo.savedTime);
    const elapsedMinutes = (Number.isFinite(savedTs) && savedTs > 0)
        ? Math.max(1, Math.floor((Date.now() - savedTs) / 60000))
        : 1;
    let formattedTimer = `${elapsedMinutes}m`;
    if (elapsedMinutes >= 1440) {
        formattedTimer = 'Yesterday';
        classes += ' stale-table';
    } else if (elapsedMinutes >= 60) {
        const hrs = Math.floor(elapsedMinutes / 60);
        const mins = elapsedMinutes % 60;
        formattedTimer = `${hrs}h ${mins}m`;
    }

    return {
        classes,
        cssClasses: classes,
        statusTag: formattedTimer,
        floatingStatusText: (tInfo.status === 'kot' || hasAnyKotPrinted) ? 'KOT SENT' : 'OCCUPIED',
        floatingTagClass: 'occupied',
        isItemAdded: false,
        unprintedCount: 0,
        hasItems: true
    };
}
window.getTableVisualState = getTableVisualState;

function _syncTableAddonStateAfterMutation(tableId, tInfo, itemName, isIncrease) {
    if (!tInfo || typeof tInfo !== 'object') return;
    const addonInfo = hasUnprintedAddonItems(tInfo);
    if (isIncrease && tInfo.status === 'ready_for_billing') {
        tInfo.status = addonInfo.isPriorKotOrSaved ? 'kot' : 'occupied';
        tInfo.readyForBillingTime = null;
        tInfo.readyForBillingBy = null;
    }
    if (isIncrease && addonInfo.hasAddon) {
        const nowTs = Date.now();
        const staffObj = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
        const staffName = (staffObj && staffObj.name) ? staffObj.name : 'Staff';
        const cleanItemName = String(itemName || '').trim() || 'Item';
        tInfo.addonAddedAt = nowTs;
        tInfo.addonAddedBy = staffName;
        tInfo.lastAddonItemName = cleanItemName;

        try {
            const mesh = (typeof posMeshChannel !== 'undefined' && posMeshChannel) ? posMeshChannel : (typeof window !== 'undefined' ? window.posMeshChannel : null);
            if (mesh && typeof mesh.postMessage === 'function') {
                const tableName = (typeof getTableName === 'function') ? getTableName(tableId) : `Table ${tableId}`;
                const storeCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
                mesh.postMessage({
                    type: 'ITEM_ADDED',
                    storeCode,
                    tableNumber: tableId,
                    tableName,
                    itemName: cleanItemName,
                    staffName,
                    addonAddedAt: nowTs,
                    unprintedCount: addonInfo.unprintedCount
                });
            }
        } catch (_) {}
    } else if (!addonInfo.hasAddon) {
        tInfo.addonAddedAt = null;
        tInfo.addonAddedBy = '';
        tInfo.lastAddonItemName = '';
    }
}

function markTableKotItemsPrinted(tableId) {
    const dispatchedItems = (arguments.length > 1) ? arguments[1] : null;
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[tableId] : null;
    if (!tInfo || !Array.isArray(tInfo.items)) return;
    tInfo.kotPrintedMap = (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object') ? tInfo.kotPrintedMap : {};
    if (Array.isArray(dispatchedItems) && dispatchedItems.length > 0) {
        dispatchedItems.forEach(dItem => {
            if (!dItem || typeof dItem !== 'object') return;
            const addQty = Number(dItem.qty ?? dItem.quantity ?? 0) || 0;
            if (addQty <= 0) return;
            const targetItem = tInfo.items.find(it => it && (
                (dItem.id !== undefined && it.id !== undefined && String(it.id) === String(dItem.id)) ||
                (dItem.name && it.name && it.name === dItem.name)
            ));
            if (!targetItem) return;
            const maxQty = Number(targetItem.qty ?? targetItem.quantity ?? 0) || 0;
            const prevPrinted = Number(targetItem.qtyKotPrinted || 0) || 0;
            const nextPrinted = Math.min(maxQty, prevPrinted + addQty);
            targetItem.qtyKotPrinted = nextPrinted;
            if (targetItem.id !== undefined && targetItem.id !== null) {
                tInfo.kotPrintedMap[String(targetItem.id)] = nextPrinted;
            }
            if (targetItem.name) {
                tInfo.kotPrintedMap[targetItem.name] = nextPrinted;
            }
        });
    } else {
        tInfo.items.forEach(item => {
            item.qtyKotPrinted = Number(item.qty || item.quantity || 0);
            const ordered = item.qtyKotPrinted;
            if (item.id !== undefined && item.id !== null) {
                tInfo.kotPrintedMap[String(item.id)] = ordered;
            }
            if (item.name) {
                tInfo.kotPrintedMap[item.name] = ordered;
            }
        });
    }
    tInfo.status = 'kot';
    tInfo.kotPending = false;
    if (typeof hasUnprintedAddonItems !== 'function' || !hasUnprintedAddonItems(tInfo).hasAddon) {
        tInfo.addonAddedAt = null;
        tInfo.addonAddedBy = '';
        tInfo.lastAddonItemName = '';
    }
    const prevKotTs = (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(tInfo.updatedAt) : (Number(tInfo.updatedAt || 0) || 0);
    tInfo.updatedAt = Math.max(Date.now(), prevKotTs + 1);
    tInfo.tableSeq = (Number(tInfo.tableSeq || 0) || 0) + 1;
}
window.markTableKotItemsPrinted = markTableKotItemsPrinted;

function computeKotDelta(tableId) {
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[tableId] : null;
    if (!tInfo || !Array.isArray(tInfo.items) || tInfo.items.length === 0) {
        return { deltaItems: [], totalDeltaCount: 0, hasNewItems: false, isAddon: false };
    }

    const deltaItems = [];
    let totalDeltaCount = 0;
    const printedMap = (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object') ? tInfo.kotPrintedMap : {};
    let anyPrintedBefore = (tInfo.status === 'kot') || Object.values(printedMap).some(v => Number(v || 0) > 0);

    tInfo.items.forEach(item => {
        const ordered = Number(item.qty || item.quantity || 0);
        const printedFromItem = Number(item.qtyKotPrinted || 0);
        const printedFromMap = Number(
            (item.id !== undefined && item.id !== null && printedMap[String(item.id)] !== undefined)
                ? printedMap[String(item.id)]
                : (item.name && printedMap[item.name] !== undefined ? printedMap[item.name] : 0)
        );
        const printed = Math.max(printedFromItem, printedFromMap);
        if (printed > 0) {
            anyPrintedBefore = true;
            if (item.qtyKotPrinted !== printed) {
                item.qtyKotPrinted = Math.min(ordered, printed);
            }
        }

        if (ordered > printed) {
            const deltaQty = ordered - printed;
            totalDeltaCount += deltaQty;
            deltaItems.push({
                ...item,
                qty: deltaQty,
                quantity: deltaQty,
                _deltaQty: deltaQty,
                isAddon: anyPrintedBefore
            });
        }
    });

    if (anyPrintedBefore) {
        deltaItems.forEach(di => { di.isAddon = true; });
    }

    return {
        deltaItems,
        totalDeltaCount,
        hasNewItems: deltaItems.length > 0,
        isAddon: anyPrintedBefore
    };
}
window.computeKotDelta = computeKotDelta;

let _pendingKotRelayPayload = null;
let _pendingKotRollbackState = null;

function _commitDispatchedKotState({ targetTable, newKot, currentTableName, notes, kotNo }) {
    if (typeof getNextUnifiedKotNumber === 'function' && Number.isFinite(Number(kotNo))) {
        getNextUnifiedKotNumber(Number(kotNo));
    }
    const cleanNote = _sanitizeKotNoteText(notes || newKot?.notes || newKot?.special_instructions || '');
    if (cleanNote && typeof tablesInfo !== 'undefined' && tablesInfo && tablesInfo[targetTable]) {
        tablesInfo[targetTable].notes = cleanNote;
        tablesInfo[targetTable].updatedAt = Math.max(Date.now(), Number(tablesInfo[targetTable].updatedAt || 0) + 1);
    }
    try {
        const raw = localStorage.getItem('billnaw_active_kots');
        const list = raw ? JSON.parse(raw) : [];
        const filtered = Array.isArray(list) ? list.filter(k => k && k.kot_id !== newKot.kot_id) : [];
        filtered.unshift(newKot);
        localStorage.setItem('billnaw_active_kots', JSON.stringify(filtered.slice(0, 100)));
    } catch (storageErr) {
        console.warn('[POS KOT] Failed to save active KOT to local storage:', storageErr);
        if (typeof showToast === 'function') {
            showToast("⚠️ Warning: Kitchen ticket could not be cached locally.", "warning");
        }
    }
    if (typeof markTableKotItemsPrinted === 'function') {
        markTableKotItemsPrinted(targetTable, Array.isArray(newKot?.items) ? newKot.items : null);
    }
    if (typeof persistTables === 'function') persistTables();
    if (typeof syncTableUI === 'function') syncTableUI();
    if (typeof updateCartUI === 'function') updateCartUI();
}

let _lastPublishedPrinterCapabilitySig = '';
function _getLocalHardwarePrinterSummary() {
    const bridge = (typeof window !== 'undefined') ? window.ThermalPrinterBridge : null;
    const isSingle = Boolean(bridge?.routing?.singlePrinterMode || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_single_printer_mode') === 'true'));
    const p1 = bridge?.printers?.printer1 || window.posPrinters?.printer1 || null;
    const p2 = bridge?.printers?.printer2 || window.posPrinters?.printer2 || null;
    const checkSlot = (s) => {
        if (!s) return null;
        if (s.characteristic && (!s.device?.gatt || s.device.gatt.connected !== false)) return s.transport || 'BLUETOOTH';
        if (s.device && (!s.device.gatt || s.device.gatt.connected !== false)) return s.transport || 'USB';
        if (s.serialPort) return 'SERIAL';
        if (s.transport === 'NETWORK' && s.host) return 'NETWORK';
        if (s.transport === 'SYSTEM_DIALOG') return 'SYSTEM_DIALOG';
        return null;
    };
    const t2 = !isSingle ? checkSlot(p2) : null;
    const t1 = checkSlot(p1);
    const legacyBle = (typeof printCharacteristic !== 'undefined' && printCharacteristic) || (typeof window !== 'undefined' && window.printCharacteristic);
    const transport = t2 || t1 || (legacyBle ? 'BLUETOOTH' : null);
    const connected = Boolean(transport);
    const isMasterHub = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_master_print_hub') === 'true');
    const staffRole = (typeof currentStaff !== 'undefined' && currentStaff?.role)
        ? (typeof normalizeRole === 'function' ? normalizeRole(currentStaff.role) : String(currentStaff.role))
        : '';
    return { connected, transport, isMasterHub, staffRole };
}

function publishDevicePrinterCapability(force = false) {
    try {
        if (typeof window === 'undefined') return;
        // Guard: NEVER create a skeleton /devices/{devId} doc before device pairing/authorization finishes!
        const devStatus = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_device_status') : null;
        if (devStatus !== 'AUTHORIZED') return;
        const shopId = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : null;
        const devId = (typeof getOrCreateDeviceId === 'function')
            ? getOrCreateDeviceId()
            : (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_device_id') : null);
        if (!shopId || !devId) return;
        const summary = _getLocalHardwarePrinterSummary();
        // Floor Servers are order-takers, not counter relay hosts (unless explicitly checked as Master Hub)
        const canServeAsRelayHost = summary.connected && (summary.isMasterHub || summary.staffRole !== 'Floor Server');
        const sig = `${shopId}|${devId}|${canServeAsRelayHost}|${summary.transport || ''}|${summary.isMasterHub}|${summary.staffRole}`;
        if (!force && sig === _lastPublishedPrinterCapabilitySig) return;
        _lastPublishedPrinterCapabilitySig = sig;
        if (typeof window.dispatchBackendDeviceSync === 'function') {
            window.dispatchBackendDeviceSync('printer_capability', {
                storeCode: shopId,
                deviceId: devId,
                printerConnected: canServeAsRelayHost,
                printerTransport: canServeAsRelayHost ? summary.transport : null,
                isPrintHub: Boolean(summary.isMasterHub && canServeAsRelayHost),
                printerStaffRole: summary.staffRole || 'Counter',
                printerUpdatedAt: new Date().toISOString()
            }).catch(() => {});
        }
    } catch (_) {}
}
window.publishDevicePrinterCapability = publishDevicePrinterCapability;

function resolveBestRemoteKotPrinterTarget() {
    const list = (typeof window !== 'undefined' && Array.isArray(window.authorizedDevices)) ? window.authorizedDevices : [];
    if (list.length === 0) return null;
    const myDevId = (typeof getOrCreateDeviceId === 'function')
        ? getOrCreateDeviceId()
        : (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_device_id') : null);
    const MAX_PRINTER_STALE_MS = 12 * 60 * 60 * 1000;
    const now = Date.now();
    const candidates = list.filter(d => {
        if (!d || !d.deviceId || (myDevId && String(d.deviceId) === String(myDevId))) return false;
        const st = String(d.status || '').toUpperCase();
        // Strict allowlist: only AUTHORIZED devices may serve as remote KOT print hubs (never PENDING/REVOKED)
        if (st !== 'AUTHORIZED') return false;
        if (d.printerConnected !== true) return false;
        const updatedMs = d.printerUpdatedAt ? Date.parse(d.printerUpdatedAt) : (d.lastActive ? Date.parse(d.lastActive) : 0);
        if (updatedMs > 0 && (now - updatedMs) > MAX_PRINTER_STALE_MS && d.printerTransport !== 'NETWORK') return false;
        return true;
    });
    if (candidates.length === 0) return null;
    const rankDevice = (d) => {
        if (d.isPrintHub === true) return 0;
        const normRole = typeof normalizeRole === 'function' ? normalizeRole(d.printerStaffRole || d.role || '') : String(d.printerStaffRole || d.role || '');
        if (normRole === 'Cashier') return 1;
        if (normRole === 'Admin' || normRole === 'Manager') return 2;
        return 3;
    };
    candidates.sort((a, b) => {
        const ra = rankDevice(a);
        const rb = rankDevice(b);
        if (ra !== rb) return ra - rb;
        return (Date.parse(b.printerUpdatedAt || b.lastActive || 0) || 0) - (Date.parse(a.printerUpdatedAt || a.lastActive || 0) || 0);
    });
    const best = candidates[0];
    const normBestRole = typeof normalizeRole === 'function' ? normalizeRole(best.printerStaffRole || best.role || '') : String(best.printerStaffRole || best.role || '');
    const roleLabel = best.isPrintHub
        ? 'Master Print Hub'
        : (normBestRole === 'Admin' || normBestRole === 'Manager' ? 'Admin Printer' : (normBestRole === 'Cashier' ? 'Cashier Printer' : 'Counter Printer'));
    return {
        deviceId: String(best.deviceId),
        deviceName: String(best.deviceName || best.name || roleLabel),
        roleLabel,
        transport: best.printerTransport || 'BLUETOOTH'
    };
}
window.resolveBestRemoteKotPrinterTarget = resolveBestRemoteKotPrinterTarget;

function _hasDirectLocalKotPrinter() {
    const summary = _getLocalHardwarePrinterSummary();
    if (!summary.connected) return false;
    // Floor Server phones default to no local thermal printer unless BLE/USB/Serial/Network is actively paired
    if (summary.transport === 'SYSTEM_DIALOG' && typeof isFloorServerRole === 'function' && isFloorServerRole()) {
        return false;
    }
    return true;
}

function promptKotRelayFallback(kotPayload) {
    _pendingKotRelayPayload = kotPayload;
    const modal = document.getElementById('kotRelayFallbackModal');
    if (modal) {
        const target = resolveBestRemoteKotPrinterTarget();
        const targetTextEl = document.getElementById('kotRelayTargetText');
        const btnTextEl = document.getElementById('btnConfirmKotRelayText');
        if (targetTextEl) {
            targetTextEl.textContent = target
                ? `No local printer connected on this device. Send KOT to ${target.roleLabel} (${target.deviceName})?`
                : 'No local printer connected on this device. Send KOT to connected Cashier / Admin printer?';
        }
        if (btnTextEl) {
            btnTextEl.textContent = target ? `Print via ${target.roleLabel}` : 'Print via Cashier / Admin';
        }
        const previewEl = document.getElementById('kotRelayPreviewBox');
        if (previewEl && kotPayload) {
            const itemCount = Array.isArray(kotPayload.items) ? kotPayload.items.reduce((a, it) => a + (Number(it.qty || it.quantity || 1) || 1), 0) : 0;
            const noteText = _sanitizeKotNoteText(kotPayload.special_instructions || kotPayload.notes || '');
            previewEl.innerHTML = `<div><strong>${escapeHtml(kotPayload.kotDisplayNo || 'KOT')}</strong> · Table ${escapeHtml(String(kotPayload.tableNo || kotPayload.table || ''))} (${itemCount} items)</div>` +
                (noteText ? `<div style="margin-top:4px; color:#92400E; font-weight:700;">Note: ${escapeHtml(noteText)}</div>` : '');
            previewEl.style.display = 'block';
        }
        modal.style.display = 'flex';
        if (!modal.dataset.backdropBound) {
            modal.dataset.backdropBound = '1';
            modal.addEventListener('click', (ev) => {
                if (ev.target === modal) cancelKotRelayFallback();
            });
        }
    }
}

function _restorePendingKotRollback(snap, toastMsg) {
    if (!snap) return;
    try {
        if (snap.kotId) {
            const rawK = localStorage.getItem('billnaw_active_kots');
            if (rawK) {
                const list = JSON.parse(rawK);
                if (Array.isArray(list)) {
                    localStorage.setItem('billnaw_active_kots', JSON.stringify(list.filter(k => k && k.kot_id !== snap.kotId)));
                }
            }
        }
        if (typeof syncTableUI === 'function') syncTableUI();
        if (typeof updateCartUI === 'function') updateCartUI();
        if (window.kotUIInstance && typeof window.kotUIInstance.loadKots === 'function') window.kotUIInstance.loadKots();
        if (toastMsg && typeof showToast === 'function') showToast(toastMsg, 'info');
    } catch (_) {}
}

async function confirmKotRelayFallback() {
    const modal = document.getElementById('kotRelayFallbackModal');
    if (modal) modal.style.display = 'none';

    if (!_pendingKotRelayPayload) return;
    const payload = _pendingKotRelayPayload;
    const rollbackSnap = _pendingKotRollbackState;
    _pendingKotRelayPayload = null;
    _pendingKotRollbackState = null;

    const cloudEnqueue = window.enqueueCloudKotPrintJob || (window.ThermalPrinterBridge && window.ThermalPrinterBridge.enqueueCloudKotPrintJob);
    if (typeof cloudEnqueue !== 'function') {
        _restorePendingKotRollback(rollbackSnap, null);
        if (typeof showToast === 'function') showToast("Cloud relay unavailable — items kept pending for retry.", 'error');
        return;
    }
    try {
        const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (window.shopProfile && window.shopProfile.id) || '';
        const target = resolveBestRemoteKotPrinterTarget();
        const relayPayload = target
            ? { ...payload, targetDeviceId: target.deviceId, targetRoleLabel: target.roleLabel }
            : payload;
        await _withPrintTimeout(cloudEnqueue(relayPayload, { shopId }), 4500, 'KOT relay enqueue');
        if (typeof showToast === 'function') {
            showToast(target ? `KOT sent to ${target.roleLabel}!` : "KOT queued to Counter Printer!", 'success');
        }
        resetKotCommentBox();
        if (rollbackSnap && rollbackSnap.deferredDispatch) {
            const d = rollbackSnap.deferredDispatch;
            _commitDispatchedKotState({
                targetTable: d.activeTable,
                newKot: d.newKot,
                currentTableName: d.currentTableName,
                notes: d.notes,
                kotNo: d.kotNo
            });
            if (window.kotUIInstance && typeof window.kotUIInstance.handleDispatchKot === 'function') {
                await window.kotUIInstance.handleDispatchKot(d.currentTableName, d.newKot.items, d.notes || '', d.newKot);
            } else {
                window.dispatchEvent(new CustomEvent('billnaw:kot-created', { detail: { kot: d.newKot } }));
                if (typeof playKdsAudioChime === 'function') playKdsAudioChime();
            }
            if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
                const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
                try { posMeshChannel.postMessage({ type: 'KOT_DISPATCHED', storeCode: sc || '', kot: d.newKot, kotNo: d.kotNo }); } catch(_) {}
            }
        }
    } catch (err) {
        console.error("Cloud print relay enqueue failed:", err);
        _restorePendingKotRollback(rollbackSnap, null);
        if (typeof showToast === 'function') showToast("Failed to send KOT to counter printer — comment & items kept for retry.", 'error');
    }
}

function cancelKotRelayFallback() {
    _pendingKotRelayPayload = null;
    const modal = document.getElementById('kotRelayFallbackModal');
    if (modal) modal.style.display = 'none';
    resetKotCommentBox();
    if (_pendingKotRollbackState) {
        const snap = _pendingKotRollbackState;
        _pendingKotRollbackState = null;
        _restorePendingKotRollback(snap, 'KOT cancelled — items remain pending for next KOT.');
    }
}

window.promptKotRelayFallback = promptKotRelayFallback;
window.confirmKotRelayFallback = confirmKotRelayFallback;
window.cancelKotRelayFallback = cancelKotRelayFallback;

function sendToKitchen() { 
    if (typeof flushDebouncedTablePersist === 'function') flushDebouncedTablePersist();
    let tInfo = tablesInfo[activeTable]; 
    if(!tInfo || !Array.isArray(tInfo.items) || tInfo.items.length === 0) return showToast("Nothing to send!"); 
    
    const delta = computeKotDelta(activeTable);
    if (!delta.hasNewItems) {
        showToast("KOT already sent for all items.", "info");
        return;
    }

    syncTableUI(); 

    const kTable = document.getElementById('kotTableNoDisplay');
    if (kTable) {
        kTable.innerText = String(activeTable) + (delta.isAddon ? ` (Add-on: +${delta.totalDeltaCount} items)` : '');
    }
    const kBadge = document.getElementById('kotNextNumberBadge');
    if (kBadge && typeof peekNextKotNumber === 'function') {
        kBadge.innerText = 'KOT #' + peekNextKotNumber();
    }

    const previewList = document.getElementById('kotItemsPreviewList');
    if (previewList && Array.isArray(delta.deltaItems)) {
        previewList.innerHTML = delta.deltaItems.map(it => {
            const addonTag = delta.isAddon ? `<span style="font-size:9px; font-weight:800; padding:1px 5px; border-radius:6px; background:#FEF3C7; color:#B45309; margin-left:6px;">ADD-ON</span>` : '';
            return `<div style="display:flex; justify-content:space-between; align-items:center; padding:3px 0; border-bottom:1px dashed rgba(0,0,0,0.06);">
                <span style="font-weight:700; color:var(--text-dark);">${escapeHtml(it.name)}${addonTag}</span>
                <span style="font-weight:800; color:var(--primary);">x${it.qty || it.quantity || 1}</span>
            </div>`;
        }).join('');
        previewList.style.display = 'block';
    }

    const btnSubmit = document.getElementById('btnKotPrintSubmit') || document.querySelector('#kotModal .btn-warning');
    const localPrinterReady = _hasDirectLocalKotPrinter();
    const remoteTarget = !localPrinterReady ? resolveBestRemoteKotPrinterTarget() : null;
    const routeBadge = document.getElementById('kotPrintRouteBadge');
    if (routeBadge) {
        if (localPrinterReady) {
            routeBadge.textContent = 'Local Printer';
            routeBadge.classList.remove('is-kds-only');
            routeBadge.style.display = 'inline-flex';
        } else if (remoteTarget) {
            routeBadge.textContent = `Via ${remoteTarget.roleLabel}`;
            routeBadge.classList.remove('is-kds-only');
            routeBadge.style.display = 'inline-flex';
        } else {
            routeBadge.textContent = 'KDS Only (No Printer Online)';
            routeBadge.classList.add('is-kds-only');
            routeBadge.style.display = 'inline-flex';
        }
    }
    if (btnSubmit) {
        btnSubmit.disabled = false;
        const spanText = btnSubmit.querySelector('.btn-text') || btnSubmit.querySelector('span') || btnSubmit;
        if (delta.isAddon) {
            spanText.innerText = `Save & Print (+${delta.totalDeltaCount})`;
        } else if (localPrinterReady) {
            spanText.innerText = 'Save & Print';
        } else if (remoteTarget) {
            spanText.innerText = `Print via ${remoteTarget.roleLabel}`;
        } else {
            spanText.innerText = 'Save & Send';
        }
    }

    document.getElementById('cartDrawer')?.classList.remove('open'); 
    document.getElementById('cartDrawerOverlay')?.classList.remove('show'); 
    document.body?.classList.remove('cart-drawer-from-tables'); 
    resetKotCommentBox();
    const existingSavedNote = _sanitizeKotNoteText(tInfo.notes || '');
    if (existingSavedNote) {
        const noteInput = document.getElementById('kotCommentInput');
        if (noteInput) noteInput.value = existingSavedNote;
        toggleKotCommentBox(true);
    }
    const kotModal = document.getElementById('kotModal');
    if (kotModal) kotModal.style.display = 'flex';
}
window.sendToKitchen = sendToKitchen;

function saveKotDraftOnly() {
    if (typeof flushDebouncedTablePersist === 'function') flushDebouncedTablePersist();
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[activeTable] : null;
    if (!tInfo || !Array.isArray(tInfo.items) || tInfo.items.length === 0) {
        closeKotModal();
        if (typeof showToast === 'function') showToast('Nothing to save!', 'info');
        return false;
    }

    const commentWrap = (typeof document !== 'undefined') ? document.getElementById('kotCommentWrap') : null;
    const typedNote = (typeof getKotCommentValue === 'function') ? getKotCommentValue() : '';
    if (typedNote) {
        tInfo.notes = typedNote;
    } else if (commentWrap && commentWrap.style && commentWrap.style.display !== 'none') {
        tInfo.notes = '';
    }

    const hasAnyKotPrinted = Boolean(
        (tInfo.kotPrintedMap && typeof tInfo.kotPrintedMap === 'object' && Object.values(tInfo.kotPrintedMap).some(q => Number(q || 0) > 0)) ||
        tInfo.items.some(it => Number(it?.qtyKotPrinted || 0) > 0)
    );

    if (tInfo.status !== 'kot' && tInfo.status !== 'ready_for_billing' && tInfo.status !== 'served') {
        tInfo.status = 'saved';
    }
    tInfo.kotPending = !hasAnyKotPrinted;
    tInfo.occupied = true;
    if (!tInfo.savedTime) tInfo.savedTime = Date.now();
    const prevTs = (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(tInfo.updatedAt) : (Number(tInfo.updatedAt || 0) || 0);
    tInfo.updatedAt = Math.max(Date.now(), prevTs + 1);
    tInfo.tableSeq = (Number(tInfo.tableSeq || 0) || 0) + 1;

    if (typeof persistTables === 'function') persistTables();
    if (typeof syncTableUI === 'function') syncTableUI();
    if (typeof updateCartUI === 'function') updateCartUI();
    closeKotModal();

    const currentTableName = (typeof getTableName === 'function') ? getTableName(activeTable) : String(activeTable || 1);
    const hasUnsentKot = (typeof computeKotDelta === 'function') ? computeKotDelta(activeTable).hasNewItems : !hasAnyKotPrinted;
    if (typeof showToast === 'function') {
        const msg = !hasAnyKotPrinted
            ? `Table ${currentTableName} saved — KOT pending for Cashier/Kitchen (no KOT # used).`
            : (hasUnsentKot
                ? `Table ${currentTableName} items & note saved — Add-on KOT pending.`
                : `Table ${currentTableName} kitchen note saved.`);
        showToast(msg, 'success');
    }
    return true;
}
window.saveKotDraftOnly = saveKotDraftOnly;

function resetKotCommentBox() {
    if (typeof document === 'undefined') return;
    const input = document.getElementById('kotCommentInput');
    const wrap = document.getElementById('kotCommentWrap');
    const toggleBtn = document.getElementById('kotCommentToggleBtn');
    if (input) input.value = '';
    if (wrap) wrap.style.display = 'none';
    if (toggleBtn) toggleBtn.style.display = 'inline-flex';
}
window.resetKotCommentBox = resetKotCommentBox;

function closeKotModal() {
    resetKotCommentBox();
    const kotModal = typeof document !== 'undefined' ? document.getElementById('kotModal') : null;
    if (kotModal) kotModal.style.display = 'none';
}
window.closeKotModal = closeKotModal;

function toggleKotCommentBox(forceOpen = true) {
    if (typeof document === 'undefined') return;
    const wrap = document.getElementById('kotCommentWrap');
    const toggleBtn = document.getElementById('kotCommentToggleBtn');
    const input = document.getElementById('kotCommentInput');
    if (!wrap) return;
    const shouldOpen = forceOpen === true ? true : (wrap.style.display === 'none');
    wrap.style.display = shouldOpen ? 'block' : 'none';
    if (toggleBtn) toggleBtn.style.display = shouldOpen ? 'none' : 'inline-flex';
    if (shouldOpen && input && typeof input.focus === 'function') {
        try { input.focus(); } catch (_) {}
    }
}
window.toggleKotCommentBox = toggleKotCommentBox;

function appendKotCommentChip(chipText) {
    if (typeof document === 'undefined') return;
    const cleanChip = String(chipText || '').trim();
    if (!cleanChip) return;
    const wrap = document.getElementById('kotCommentWrap');
    const toggleBtn = document.getElementById('kotCommentToggleBtn');
    const input = document.getElementById('kotCommentInput');
    if (wrap) wrap.style.display = 'block';
    if (toggleBtn) toggleBtn.style.display = 'none';
    if (!input) return;
    const existing = String(input.value || '').trim();
    const existingParts = existing ? existing.split(/\s*,\s*/).map(s => s.toLowerCase()) : [];
    if (!existingParts.includes(cleanChip.toLowerCase())) {
        const next = existing ? `${existing}, ${cleanChip}` : cleanChip;
        input.value = next.slice(0, 200);
    }
    if (typeof input.focus === 'function') {
        try { input.focus(); } catch (_) {}
    }
}
window.appendKotCommentChip = appendKotCommentChip;

function _sanitizeKotNoteText(raw) {
    return String(raw || '').replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200);
}

function getKotCommentValue() {
    if (typeof document === 'undefined') return '';
    const input = document.getElementById('kotCommentInput');
    if (!input) return '';
    return _sanitizeKotNoteText(input.value);
}
window.getKotCommentValue = getKotCommentValue;

function selectPayment(mode, context) {
    if(context === 'checkout') { 
        const pModeInput = document.getElementById('selectedPaymentMode');
        if (pModeInput) pModeInput.value = mode; 
        document.querySelectorAll('#checkoutModal .pay-btn').forEach(b => b.classList.remove('selected')); 
        const btn = document.getElementById('btnPay' + mode);
        if (btn) btn.classList.add('selected'); 

        const cashWrap = document.getElementById('checkoutCashTenderContainer');
        const upiWrap = document.getElementById('checkoutUpiQrContainer');
        const cardWrap = document.getElementById('checkoutCardContainer');
        const khataWrap = document.getElementById('checkoutKhataContainer');

        if (cashWrap) cashWrap.style.display = mode === 'Cash' ? 'block' : 'none';
        if (upiWrap) upiWrap.style.display = mode === 'UPI' ? 'flex' : 'none';
        if (cardWrap) cardWrap.style.display = mode === 'Card' ? 'block' : 'none';
        if (khataWrap) khataWrap.style.display = mode === 'Khata' ? 'block' : 'none';

        const cTot = parseFloat(document.getElementById('checkoutTotal')?.innerText) || 0;
        if (mode === 'Cash') {
            setupCheckoutTenderEngine(cTot);
        } else if (mode === 'UPI') {
            renderCheckoutUpiQr(cTot);
        } else if (mode === 'Khata') {
            const dueDateInput = document.getElementById('checkoutKhataDueDateInput');
            if (dueDateInput && !dueDateInput.value) {
                dueDateInput.value = getDueDefaultDate(7);
            }
            updateCheckoutKhataCustomerInfo();
        }
    } else if (context === 'edit') { 
        const editModeInput = document.getElementById('editSelectedPaymentMode');
        if (editModeInput) editModeInput.value = mode; 
        document.querySelectorAll('#editOrderModal .pay-btn').forEach(b => b.classList.remove('selected')); 
        const btn = document.getElementById('editBtnPay' + mode);
        if (btn) btn.classList.add('selected'); 
    }
}
window.selectPayment = selectPayment;

function getDueDefaultDate(daysAhead = 7) {
    const d = new Date();
    d.setDate(d.getDate() + daysAhead);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}
window.getDueDefaultDate = getDueDefaultDate;

function updateCheckoutKhataCustomerInfo() {
    const cId = document.getElementById('checkoutCustomerId')?.value;
    const cName = document.getElementById('checkoutCustomerName')?.value?.trim();
    const prevBadge = document.getElementById('checkoutKhataPrevDueBadge');
    const prevAmt = document.getElementById('checkoutKhataPrevDueAmt');
    const balInfo = document.getElementById('checkoutKhataBalanceInfo');
    const balDisplay = document.getElementById('checkoutKhataCustomerCreditBalance');

    let matched = null;
    if (typeof customersList !== 'undefined' && Array.isArray(customersList)) {
        if (cId) {
            matched = customersList.find(c => String(c.id) === String(cId));
        }
        if (!matched && cName) {
            const digits = (cName.match(/\d{6,15}/) || [''])[0];
            matched = customersList.find(c => (digits && c.phone && c.phone.includes(digits)) || (c.name && c.name.toLowerCase() === cName.toLowerCase()));
        }
    }

    if (matched) {
        const balance = Number(matched.balanceDue) || 0;
        if (prevAmt) prevAmt.innerText = balance.toFixed(2);
        if (prevBadge) prevBadge.style.display = balance > 0 ? 'inline-block' : 'none';
        if (balDisplay) balDisplay.innerText = `₹ ${balance.toFixed(2)}`;
        if (balInfo) balInfo.style.display = 'flex';
    } else {
        if (prevBadge) prevBadge.style.display = 'none';
        if (balInfo) balInfo.style.display = 'none';
    }
}
window.updateCheckoutKhataCustomerInfo = updateCheckoutKhataCustomerInfo;

function validateKhataCheckout(paymentMode, assignedCustomer) {
    if (paymentMode === 'Khata' && (!assignedCustomer || (!assignedCustomer.id && !assignedCustomer.name))) {
        return { valid: false, error: "Please select or add a customer to record this order on Khata / Udhar." };
    }
    return { valid: true };
}
window.validateKhataCheckout = validateKhataCheckout;

// ⚡ Factor 5: Fast Cash Tender Engine
function setupCheckoutTenderEngine(orderTotal) {
    const denomRow = document.getElementById('checkoutDenomPills');
    const tenderInput = document.getElementById('checkoutCashTenderedInput');
    if (!tenderInput) return;

    tenderInput.value = orderTotal > 0 ? orderTotal.toFixed(2) : '';
    onCashTenderedChange(tenderInput.value);

    if (!denomRow) return;

    const denoms = new Set();
    denoms.add(Math.round(orderTotal * 100) / 100);

    const steps = [10, 20, 50, 100, 200, 500, 2000];
    steps.forEach(step => {
        if (orderTotal < step) {
            denoms.add(step);
        } else {
            const nextRound = Math.ceil(orderTotal / step) * step;
            if (nextRound > orderTotal) denoms.add(nextRound);
        }
    });

    const sorted = Array.from(denoms).sort((a, b) => a - b).slice(0, 5);

    denomRow.innerHTML = sorted.map(d => {
        const isExact = Math.abs(d - orderTotal) < 0.01;
        const label = isExact ? `Exact (₹ ${orderTotal.toFixed(0)})` : `₹ ${d}`;
        const activeClass = isExact ? 'active' : '';
        return `<button type="button" class="denom-pill ${activeClass}" onclick="setTenderAmount(${d}, this)">${label}</button>`;
    }).join('');
}
window.setupCheckoutTenderEngine = setupCheckoutTenderEngine;

function setTenderAmount(amount, btnEl) {
    const tenderInput = document.getElementById('checkoutCashTenderedInput');
    if (tenderInput) {
        tenderInput.value = Number(amount).toFixed(2);
        onCashTenderedChange(tenderInput.value);
    }
    if (btnEl) {
        document.querySelectorAll('#checkoutDenomPills .denom-pill').forEach(p => p.classList.remove('active'));
        btnEl.classList.add('active');
    }
}
window.setTenderAmount = setTenderAmount;

function onCashTenderedChange(val) {
    const orderTotal = parseFloat(document.getElementById('checkoutTotal')?.innerText) || 0;
    const tendered = parseFloat(val) || 0;
    const diff = tendered - orderTotal;

    const dueBox = document.getElementById('checkoutChangeDueBox');
    const dueLabel = document.getElementById('checkoutChangeDueLabel');
    const dueDisplay = document.getElementById('checkoutChangeDueDisplay');

    if (!dueBox || !dueDisplay) return;

    if (diff >= 0) {
        dueBox.classList.remove('shortage');
        if (dueLabel) dueLabel.innerText = 'Change Due to Diner:';
        dueDisplay.innerText = `₹ ${diff.toFixed(2)}`;
    } else {
        dueBox.classList.add('shortage');
        if (dueLabel) dueLabel.innerText = 'Amount Short:';
        dueDisplay.innerText = `₹ ${Math.abs(diff).toFixed(2)}`;
    }

    document.querySelectorAll('#checkoutDenomPills .denom-pill').forEach(p => {
        const text = p.innerText;
        if ((text.includes('Exact') && Math.abs(tendered - orderTotal) < 0.01) || text === `₹ ${tendered}` || text === `₹ ${tendered}`) {
            p.classList.add('active');
        } else {
            p.classList.remove('active');
        }
    });
}
window.onCashTenderedChange = onCashTenderedChange;

function normalizeShopQrMode(mode) {
    return String(mode || '').trim().toLowerCase() === 'normal' ? 'normal' : 'dynamic';
}
window.normalizeShopQrMode = normalizeShopQrMode;

function buildShopUpiPayUri(upiId, shopName, amount, qrMode) {
    const cleanUpi = String(upiId || '').replace(/[\r\n\x00-\x1F\x7F]+/g, '').trim();
    if (!cleanUpi) return '';
    const cleanName = String(shopName || 'billnaw').replace(/[\r\n\x00-\x1F\x7F]+/g, ' ').trim() || 'billnaw';
    const mode = normalizeShopQrMode(qrMode !== undefined ? qrMode : (typeof shopProfile !== 'undefined' && shopProfile ? shopProfile.qrMode : 'dynamic'));
    const numAmt = Number(amount);
    if (mode === 'normal' || !Number.isFinite(numAmt) || numAmt <= 0) {
        return `upi://pay?pa=${encodeURIComponent(cleanUpi)}&pn=${encodeURIComponent(cleanName)}&cu=INR`;
    }
    return `upi://pay?pa=${encodeURIComponent(cleanUpi)}&pn=${encodeURIComponent(cleanName)}&am=${numAmt.toFixed(2)}&cu=INR`;
}
window.buildShopUpiPayUri = buildShopUpiPayUri;

// 📱 Factor 5: In-Modal UPI QR Preview (honors shopProfile.qrMode: 'dynamic' | 'normal')
function renderCheckoutUpiQr(amount) {
    const canvasHolder = document.getElementById('checkoutModalQrCanvas');
    const amtDisplay = document.getElementById('checkoutUpiAmtDisplay');
    const qrHint = document.getElementById('checkoutUpiQrHint');
    if (amtDisplay) amtDisplay.innerText = amount.toFixed(2);
    if (!canvasHolder) return;
    canvasHolder.innerHTML = '';

    const upiId = shopProfile.upiId || '';
    if (!upiId) {
        canvasHolder.innerHTML = `<div style="padding: 16px 8px; color: var(--text-muted); font-size: 11px; max-width: 180px;">No UPI ID configured.<br><a href="#" onclick="document.getElementById('checkoutModal').style.display='none'; openSettingsModal(); return false;" style="color: var(--primary); font-weight: 700; text-decoration: underline; margin-top: 6px; display: inline-block;">Configure in Settings</a></div>`;
        return;
    }

    const shopName = shopProfile.name || shopProfile.shopName || 'billnaw';
    const qrMode = normalizeShopQrMode(shopProfile.qrMode);
    const upiString = buildShopUpiPayUri(upiId, shopName, amount, qrMode);
    if (qrHint) {
        qrHint.innerText = qrMode === 'normal'
            ? `Normal UPI QR — Customer enters ₹ ${Number(amount || 0).toFixed(2)} manually`
            : 'Scan with Google Pay, PhonePe, Paytm, or BHIM';
    }

    if (window.QRCode) {
        new QRCode(canvasHolder, {
            text: upiString,
            width: 144,
            height: 144,
            colorDark: "#2B1C15",
            colorLight: "#FFFFFF",
            correctLevel: QRCode.CorrectLevel.M
        });
    } else {
        canvasHolder.innerHTML = `<div style="font-size:11px; color:var(--text-muted);">QR Code Generator Loading...</div>`;
    }
}
window.renderCheckoutUpiQr = renderCheckoutUpiQr;

function isBluetoothPrinterConnected() {
    if (typeof printCharacteristic !== 'undefined' && Boolean(printCharacteristic)) return true;
    if (typeof window !== 'undefined') {
        if (window.printCharacteristic) return true;
        if (window.posPrinters?.printer1 && Boolean(window.posPrinters.printer1.characteristic)) return true;
        if (window.posPrinters?.printer2 && Boolean(window.posPrinters.printer2.characteristic)) return true;
        if (window.ThermalPrinterBridge?.printers?.printer1?.characteristic) return true;
        if (window.ThermalPrinterBridge?.printers?.printer2?.characteristic) return true;
        if (window.ThermalPrinterBridge?.activeCharacteristic) return true;
    }
    return false;
}
window.isBluetoothPrinterConnected = isBluetoothPrinterConnected;

const _DEFAULT_PAY_BTN_HTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px; vertical-align: middle;"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg><span class="btn-text">Pay &amp; Print</span>';

function _resetCheckoutPayButton(btnEl) {
    const target = btnEl || (typeof document !== 'undefined' ? document.querySelector('#checkoutModal .btn-success') : null);
    if (!target) return;
    target.disabled = false;
    if (typeof target.removeAttribute === 'function') {
        target.removeAttribute('data-action-locked');
        target.removeAttribute('data-action-locked-at');
    }
    target.innerHTML = _DEFAULT_PAY_BTN_HTML;
}
window._resetCheckoutPayButton = _resetCheckoutPayButton;

function _withPrintTimeout(promise, ms, label = 'Print operation') {
    let timerId = null;
    const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
        if (timerId) clearTimeout(timerId);
    });
}

function openCheckoutModal(bypassRoleCheck = false) {
    _resetCheckoutPayButton();
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) {
        if (typeof showToast === 'function') showToast("Transaction blocked: device pending authorization or revoked.");
        return;
    }
    if (!bypassRoleCheck) {
        const activeStaff = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
        if (!activeStaff || !activeStaff.role) {
            if (typeof showToast === 'function') showToast('Please unlock terminal with a cashier or admin PIN before checkout.', 'warning');
            if (typeof lockTerminal === 'function') lockTerminal(false);
            return;
        }
        const normRole = typeof normalizeRole === 'function' ? normalizeRole(activeStaff.role) : activeStaff.role;
        const isFloorServerRole = (normRole === 'Floor Server' || normRole === 'Server' || normRole === 'Waiter');
        if (isFloorServerRole) {
            // Strict Floor Server boundary: KOT print/send & Ready for Billing only — never direct cash/UPI settlement even with BLE printer
            if (typeof handleReadyForBilling === 'function') {
                handleReadyForBilling();
            } else if (typeof showToast === 'function') {
                showToast('Floor Server can print KOT & mark Ready for Billing. Counter Cashier settles bills.', 'info');
            }
            return;
        }
        const canSettle = (typeof hasPermission === 'function'
            ? hasPermission(activeStaff, 'can_settle_bills')
            : ['Admin', 'Manager', 'Cashier'].includes(normRole));
        if (!canSettle) {
            if (typeof requestManagerOverride === 'function') {
                requestManagerOverride({
                    title: "Manager Authorization Required",
                    actionDescription: `${activeStaff.role} role cannot settle bills. Enter Manager or Admin PIN to authorize payment settlement:`,
                    requiredRole: 'Manager',
                    onSuccess: () => {
                        window._spotCheckoutOverrideActive = true;
                        openCheckoutModal(true);
                    }
                });
                return;
            }
            return;
        }
    }

    if (typeof flushDebouncedTablePersist === 'function') flushDebouncedTablePersist();
    let tInfo = tablesInfo[activeTable]; 
    if(!tInfo || tInfo.items.length === 0) return showToast(`Table ${activeTable} is empty!`);
    const totals = calculateOrderTotals(tInfo.items, tInfo.discount);
    const currentTableName = (typeof getTableName === 'function') ? getTableName(activeTable) : String(activeTable);
    
    const cTot = document.getElementById('checkoutTotal'); if (cTot) cTot.innerText = totals.finalTotal.toFixed(2); 
    const cTable = document.getElementById('checkoutTableNoDisplay'); if (cTable) cTable.innerText = currentTableName; 
    const cItems = document.getElementById('checkoutTotalItems'); if (cItems) cItems.innerText = tInfo.items.length;
    const cType = document.getElementById('checkoutOrderType'); if (cType) cType.value = "Dine-In"; 

    const addonNoticeBanner = document.getElementById('checkoutAddonNoticeBanner');
    const addonNoticeText = document.getElementById('checkoutAddonNoticeText');
    if (addonNoticeBanner) {
        const addonInfo = (typeof hasUnprintedAddonItems === 'function') ? hasUnprintedAddonItems(tInfo) : { hasAddon: false, unprintedCount: 0 };
        if (addonInfo.hasAddon) {
            addonNoticeBanner.style.display = 'flex';
            if (addonNoticeText) {
                addonNoticeText.innerText = `Includes unprinted add-on items (${addonInfo.unprintedCount} qty)`;
            }
        } else {
            addonNoticeBanner.style.display = 'none';
        }
    }

    // Checkout Discount Breakdown
    const discBox = document.getElementById('checkoutDiscountBreakdown');
    const discPrompt = document.getElementById('checkoutAddDiscountPrompt');
    const grossSubEl = document.getElementById('checkoutGrossSubtotal');
    const discLabelEl = document.getElementById('checkoutDiscountLabel');
    const discAmtEl = document.getElementById('checkoutDiscountAmt');
    const gstNoteEl = document.getElementById('checkoutGstNote');

    if (tInfo.discount && totals.discountAmount > 0) {
        if (discBox) discBox.style.display = 'block';
        if (discPrompt) discPrompt.style.display = 'none';
        if (grossSubEl) grossSubEl.innerText = `₹ ${totals.grossSubtotal.toFixed(2)}`;
        if (discLabelEl) {
            const dType = tInfo.discount.type === 'percent' ? `${tInfo.discount.value}%` : 'Fixed';
            discLabelEl.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 4px; vertical-align: middle;"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg><span>Discount (${dType}${tInfo.discount.reason ? ' • ' + escapeHtml(tInfo.discount.reason) : ''}):</span>`;
        }
        if (discAmtEl) discAmtEl.innerText = `-₹ ${totals.discountAmount.toFixed(2)}`;
        if (gstNoteEl) {
            const taxPct = totals.finalTotal > 0 ? ((totals.totalTax / totals.finalTotal) * 100).toFixed(1) : '0';
            gstNoteEl.innerHTML = totals.gstMode === 'exclusive' 
                ? `+₹ ${totals.totalTax.toFixed(2)} GST Added <span class="gst-pct-pill">Just ${taxPct}%</span>` 
                : (totals.gstMode === 'none' ? 'Tax Exempt' : `Includes ₹ ${totals.totalTax.toFixed(2)} GST <span class="gst-pct-pill">Just ${taxPct}%</span>`);
        }
    } else {
        if (discBox) discBox.style.display = 'none';
        if (discPrompt) discPrompt.style.display = shopProfile.discountsEnabled !== false ? 'block' : 'none';
    }
    
    selectPayment('Cash', 'checkout');
    setupCheckoutTenderEngine(totals.finalTotal);
    
    // Initialize Khata state & default due date (7 days ahead)
    const khataDueDateEl = document.getElementById('checkoutKhataDueDateInput');
    if (khataDueDateEl) khataDueDateEl.value = getDueDefaultDate(7);
    const khataNotesEl = document.getElementById('checkoutKhataNotesInput');
    if (khataNotesEl) khataNotesEl.value = '';

    const custSelectEl = document.getElementById('checkoutCustomerSelect');
    if (custSelectEl && !custSelectEl._khataBound) {
        custSelectEl._khataBound = true;
        custSelectEl.addEventListener('change', () => updateCheckoutKhataCustomerInfo());
    }
    const custNameEl = document.getElementById('checkoutCustomerName');
    if (custNameEl && !custNameEl._khataBound) {
        custNameEl._khataBound = true;
        custNameEl.addEventListener('input', () => updateCheckoutKhataCustomerInfo());
    }

    if (typeof populateCheckoutCustomerDropdown === 'function') {
        populateCheckoutCustomerDropdown();
    }
    if (selectedCustomerForOrder) {
        const cust = customersList.find(c => String(c.id) === String(selectedCustomerForOrder));
        if (cust) {
            const selectEl = document.getElementById('checkoutCustomerSelect');
            if (selectEl) selectEl.value = cust.id;
            if (typeof onCheckoutCustomerSelect === 'function') onCheckoutCustomerSelect(cust.id);
        } else {
            if (typeof resetCheckoutCustomerFields === 'function') resetCheckoutCustomerFields();
        }
    } else {
        if (typeof resetCheckoutCustomerFields === 'function') resetCheckoutCustomerFields();
    }
    updateCheckoutKhataCustomerInfo();
    
    const bNameInput = document.getElementById('checkoutBillerName');
    if (bNameInput) bNameInput.value = currentStaff ? currentStaff.name : 'Admin';
    
    document.getElementById('cartDrawer')?.classList.remove('open'); 
    document.getElementById('cartDrawerOverlay')?.classList.remove('show'); 
    const cModal = document.getElementById('checkoutModal');
    if (cModal) cModal.style.display = 'flex';
    const picker = document.getElementById('checkoutTablePickerDropdown');
    if (picker) picker.style.display = 'none';
    renderCheckoutTablePicker();
}
window.openCheckoutModal = openCheckoutModal;

function toggleCheckoutTablePicker(force) {
    const picker = document.getElementById('checkoutTablePickerDropdown');
    if (!picker) return;
    const isVisible = picker.style.display !== 'none';
    const shouldShow = typeof force === 'boolean' ? force : !isVisible;
    if (shouldShow) {
        renderCheckoutTablePicker();
        picker.style.display = 'block';
    } else {
        picker.style.display = 'none';
    }
}
window.toggleCheckoutTablePicker = toggleCheckoutTablePicker;

function renderCheckoutTablePicker() {
    const grid = document.getElementById('checkoutTablePickerGrid');
    if (!grid) return;
    const totalTables = getEffectiveTableCount();
    let html = '';
    for (let i = 1; i <= totalTables; i++) {
        const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[i] : null;
        const isOccupied = tInfo && Array.isArray(tInfo.items) && tInfo.items.length > 0;
        const isCurrent = i === activeTable;
        const tName = (typeof getTableName === 'function') ? getTableName(i) : `T${i}`;
        const statusClass = isCurrent ? 'current' : (isOccupied ? 'occupied' : 'vacant');
        
        let borderCol = isCurrent ? 'var(--primary, #143832)' : (isOccupied ? '#f59e0b' : '#10b981');
        let bgCol = isCurrent ? 'rgba(20, 56, 50, 0.12)' : (isOccupied ? 'rgba(245, 158, 11, 0.1)' : 'rgba(16, 185, 129, 0.08)');
        let textCol = isCurrent ? 'var(--primary, #143832)' : (isOccupied ? '#b45309' : '#047857');
        let badgeText = isCurrent ? 'ACTIVE' : (isOccupied ? `${tInfo.items.length} itm` : 'FREE');

        html += `<button type="button" class="checkout-table-chip ${statusClass}" onclick="onCheckoutTableSelect(${i})" style="padding: 6px 4px; border-radius: 8px; font-size: 12px; font-weight: 700; display: flex; flex-direction: column; align-items: center; justify-content: center; border: 1.5px solid ${borderCol}; background: ${bgCol}; color: ${textCol}; cursor: pointer;">
            <span>${escapeHtml(tName)}</span>
            <span style="font-size: 9px; font-weight: 600; opacity: 0.85;">${badgeText}</span>
        </button>`;
    }
    grid.innerHTML = html;
}
window.renderCheckoutTablePicker = renderCheckoutTablePicker;

function onCheckoutTableSelect(newTableNo) {
    const rawTarget = String(newTableNo ?? '').trim();
    if (!/^\d+$/.test(rawTarget)) return;
    const targetTableNo = parseInt(rawTarget, 10);
    const maxTableCap = Math.max((typeof getEffectiveTableCount === 'function' ? getEffectiveTableCount() : 50), 200);
    if (!Number.isInteger(targetTableNo) || targetTableNo < 1 || targetTableNo > maxTableCap) return;
    const sourceTableNo = Number(activeTable);
    if (!Number.isInteger(sourceTableNo) || sourceTableNo < 1) return;
    if (targetTableNo === sourceTableNo) {
        toggleCheckoutTablePicker(false);
        return;
    }
    if (typeof tablesInfo === 'undefined' || !tablesInfo) tablesInfo = {};
    const currentTInfo = tablesInfo[sourceTableNo];
    const targetTInfo = tablesInfo[targetTableNo];
    const targetHasItems = targetTInfo && Array.isArray(targetTInfo.items) && targetTInfo.items.length > 0;
    const currentHasItems = currentTInfo && Array.isArray(currentTInfo.items) && currentTInfo.items.length > 0;

    const fromName = (typeof getTableName === 'function') ? getTableName(sourceTableNo) : `Table ${sourceTableNo}`;
    const toName = (typeof getTableName === 'function') ? getTableName(targetTableNo) : `Table ${targetTableNo}`;

    if (!targetHasItems && currentHasItems) {
        // RBAC guard (fail-closed): only unlocked Cashier/Manager/Admin staff with can_settle_bills may transfer/clear active tables
        if (typeof window !== 'undefined' && window.isTerminalLocked === true) {
            if (typeof showToast === 'function') showToast('Terminal is locked. Unlock before transferring tables.', 'warning');
            toggleCheckoutTablePicker(false);
            return;
        }
        const activeStaff = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
        const isAuthMode = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
        let canTransfer = false;
        if (activeStaff && activeStaff.role) {
            const rawRoleLower = String(activeStaff.role).trim().toLowerCase();
            const normRole = typeof normalizeRole === 'function' ? normalizeRole(activeStaff.role) : String(activeStaff.role).trim();
            const normRoleLower = String(normRole).trim().toLowerCase();
            const isFloor = (
                rawRoleLower === 'floor server' || rawRoleLower === 'server' || rawRoleLower === 'waiter' ||
                normRoleLower === 'floor server' || normRoleLower === 'server' || normRoleLower === 'waiter'
            );
            const isExplicitAllowedRole = ['admin', 'owner', 'superadmin', 'manager', 'cashier'].includes(rawRoleLower) ||
                ['admin', 'owner', 'superadmin', 'manager', 'cashier'].includes(normRoleLower);
            canTransfer = !isFloor && (typeof hasPermission === 'function'
                ? (isExplicitAllowedRole && hasPermission(activeStaff, 'can_settle_bills'))
                : isExplicitAllowedRole);
        } else {
            canTransfer = !isAuthMode;
        }
        if (!canTransfer) {
            if (typeof showToast === 'function') showToast('Permission denied: Only Cashier, Manager, or Admin can transfer active tables.', 'warning');
            toggleCheckoutTablePicker(false);
            return;
        }
        // Target is vacant: Move / Transfer active table order with authoritative destination id & fresh CSPRNG session ID
        if (_tablePersistDebounceTimer) {
            clearTimeout(_tablePersistDebounceTimer);
            _tablePersistDebounceTimer = null;
        }
        const parseTs = (v) => (typeof _parseClientTableTs === 'function') ? _parseClientTableTs(v) : (Number(v || 0) || 0);
        const prevTransferSess = currentTInfo?.tableSessionId || currentTInfo?.orderId || null;
        const maxPriorTs = Math.max(
            parseTs(currentTInfo?.updatedAt),
            parseTs(currentTInfo?.clearedAt),
            parseTs(targetTInfo?.updatedAt),
            parseTs(targetTInfo?.clearedAt)
        );
        const transferTs = Math.max(Date.now(), maxPriorTs + 1);
        let randHex = '';
        try {
            if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
                const bytes = new Uint8Array(8);
                crypto.getRandomValues(bytes);
                randHex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
            }
        } catch (_) {}
        if (!randHex) {
            randHex = Math.random().toString(16).slice(2, 10).padEnd(8, '0') + Math.random().toString(16).slice(2, 10).padEnd(8, '0');
        }
        const freshTransferSess = `TS_${transferTs}_${randHex}`;
        const transferredTable = {
            ...JSON.parse(JSON.stringify(currentTInfo)),
            id: String(targetTableNo),
            tableSessionId: freshTransferSess,
            orderId: freshTransferSess,
            tableSeq: 1,
            lastOrderId: null,
            updatedAt: transferTs,
            clearedAt: null,
            clearedSessionId: null
        };
        delete transferredTable.name;
        if (targetTInfo && targetTInfo.name) transferredTable.name = targetTInfo.name;
        tablesInfo[targetTableNo] = transferredTable;
        tablesInfo[sourceTableNo] = { id: String(sourceTableNo), items: [], status: 'vacant', occupied: false, notes: '', savedTime: null, lastReminder: null, kotPrintedMap: {}, addonAddedAt: null, addonAddedBy: '', lastAddonItemName: '', readyForBillingTime: null, readyForBillingBy: null, tableSessionId: null, orderId: null, clearedSessionId: prevTransferSess, clearedAt: transferTs, updatedAt: transferTs };
        activeTable = targetTableNo;
        window.activeTable = targetTableNo;
        persistTables();
        syncTableUI();
        updateCartUI();
        openCheckoutModal(true);
        toggleCheckoutTablePicker(false);
        if (typeof showToast === 'function') showToast(`Order transferred from ${fromName} to ${toName}`, 'success');
    } else if (targetHasItems) {
        // Target is occupied: switch checkout context to target table's active order
        activeTable = targetTableNo;
        window.activeTable = targetTableNo;
        syncTableUI();
        updateCartUI();
        openCheckoutModal(true);
        toggleCheckoutTablePicker(false);
        if (typeof showToast === 'function') showToast(`Switched checkout to ${toName}`, 'info');
    } else {
        // Target is vacant, current has no items: close checkout modal first so syncTableUI never thinks active table vanished remotely
        const modal = document.getElementById('checkoutModal');
        if (modal) modal.style.display = 'none';
        toggleCheckoutTablePicker(false);
        activeTable = targetTableNo;
        window.activeTable = targetTableNo;
        syncTableUI();
        updateCartUI();
        if (typeof showToast === 'function') showToast(`Selected ${toName}`, 'info');
    }
}
window.onCheckoutTableSelect = onCheckoutTableSelect;

function executeHtmlPrint(divId) {
    return new Promise(resolve => {
        let iframe = document.getElementById('print-iframe');
        if (!iframe) { 
            iframe = document.createElement('iframe'); 
            iframe.id = 'print-iframe'; 
            iframe.style.position = 'fixed'; 
            iframe.style.right = '0'; 
            iframe.style.bottom = '0'; 
            iframe.style.width = '0'; 
            iframe.style.height = '0'; 
            iframe.style.border = '0'; 
            document.body.appendChild(iframe); 
        }
        
        let qrScript = '';
        // Invariant: UPI payment QR must ONLY appear on customer bills/receipts, NEVER on KOT kitchen tickets
        if (divId === 'print-receipt' && shopProfile.showQr && shopProfile.upiId) {
            const qrCanvas = document.querySelector('#printQrCode canvas');
            const qrImg = document.querySelector('#printQrCode img');
            let qrSrc = '';
            if (qrCanvas && typeof qrCanvas.toDataURL === 'function') {
                qrSrc = qrCanvas.toDataURL('image/png');
            } else if (qrImg && qrImg.src) {
                qrSrc = qrImg.src;
            }
            if (qrSrc) {
                qrScript = `<div style="text-align:center; margin-top:14px; padding-top:8px; border-top:1px dashed #000;">
                    <div style="font-weight:bold; font-size:12px; margin-bottom:4px; letter-spacing:0.5px;">SCAN TO PAY VIA UPI</div>
                    <img class="print-qr-img" src="${qrSrc}" style="margin:0 auto; display:block; width:144px; height:144px; max-width:144px; image-rendering:pixelated;">
                    <div style="font-size:10px; margin-top:4px; font-weight:bold;">UPI: ${escapeHtml(shopProfile.upiId)}</div>
                </div>`;
            }
        }
        
        if (divId === 'print-kot') {
            if (typeof document !== 'undefined' && document.body && document.body.classList) {
                document.body.classList.add('printing-kot');
            }
        } else {
            if (typeof document !== 'undefined' && document.body && document.body.classList) {
                document.body.classList.remove('printing-kot');
            }
            const printLogoEl = document.getElementById('printLogo');
            if (printLogoEl) {
                if (shopProfile.logo) {
                    printLogoEl.src = shopProfile.logo;
                    printLogoEl.style.display = 'block';
                } else {
                    printLogoEl.src = '';
                    printLogoEl.style.display = 'none';
                }
            }
        }

        let settled = false;
        let printTimerId = null;
        let failsafeTimerId = null;
        const finishPrint = () => {
            if (settled) return;
            settled = true;
            if (printTimerId) {
                clearTimeout(printTimerId);
                printTimerId = null;
            }
            if (failsafeTimerId) {
                clearTimeout(failsafeTimerId);
                failsafeTimerId = null;
            }
            try {
                if (typeof document !== 'undefined' && document.body && document.body.classList) {
                    document.body.classList.remove('printing-kot', 'printing');
                }
            } catch (_) {}
            try {
                if (typeof window !== 'undefined' && typeof window.focus === 'function') {
                    window.focus();
                }
            } catch (_) {}
            resolve();
        };

        try {
            if (!iframe || !iframe.contentWindow || !iframe.contentWindow.document) {
                finishPrint();
                return;
            }
            const printElem = document.getElementById(divId);
            const content = printElem ? printElem.innerHTML : '';
            const doc = iframe.contentWindow.document;
            const docTitle = divId === 'print-kot' ? 'KOT' : 'Receipt';
            doc.open();
            doc.write(`<html><head><title>${docTitle}</title><style>body{font-family:'Courier New',Courier,monospace;font-size:12px;color:#000;margin:0;padding:10px;width:300px;}.print-center{text-align:center;}.print-row{display:flex;justify-content:space-between;margin-bottom:5px;}.print-line{border-bottom:1px dashed #000;margin:8px 0;}#printLogo{max-width:72px;max-height:72px;margin:0 auto 6px auto;object-fit:contain;filter:grayscale(100%) contrast(200%);}.print-qr-img{width:144px !important;height:144px !important;max-width:144px !important;filter:none !important;}</style></head><body>${content} ${qrScript}</body></html>`);
            doc.close();
        } catch (docErr) {
            console.warn('[Print] Document render warning:', docErr?.message || docErr);
            finishPrint();
            return;
        }

        // Failsafe deadline guarantees Promise settlement even if mobile WebView throttles/blocks print()
        let didInvokePrint = false;
        const finishPrintWithResult = (printedFlag, reason = null) => {
            if (settled) return;
            settled = true;
            if (printTimerId) {
                clearTimeout(printTimerId);
                printTimerId = null;
            }
            if (failsafeTimerId) {
                clearTimeout(failsafeTimerId);
                failsafeTimerId = null;
            }
            try {
                if (typeof document !== 'undefined' && document.body && document.body.classList) {
                    document.body.classList.remove('printing-kot', 'printing');
                }
            } catch (_) {}
            try {
                if (typeof window !== 'undefined' && typeof window.focus === 'function') {
                    window.focus();
                }
            } catch (_) {}
            resolve({ printed: Boolean(printedFlag), reason });
        };
        failsafeTimerId = setTimeout(() => finishPrintWithResult(didInvokePrint, didInvokePrint ? null : 'TIMEOUT'), 2500);
        printTimerId = setTimeout(() => {
            let skipReason = null;
            try {
                const isBg = typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden');
                if (isBg) {
                    skipReason = 'TAB_HIDDEN';
                } else if (iframe && iframe.contentWindow) {
                    try {
                        if (typeof iframe.contentWindow.focus === 'function') {
                            iframe.contentWindow.focus();
                        }
                    } catch (_) {}
                    try {
                        if (typeof iframe.contentWindow.print === 'function') {
                            iframe.contentWindow.print();
                            didInvokePrint = true;
                        }
                    } catch (printErr) {
                        skipReason = printErr?.message || 'PRINT_DIALOG_ERROR';
                        console.warn('[Print] System print dialog warning:', skipReason);
                    }
                    try {
                        if (typeof iframe.blur === 'function') iframe.blur();
                    } catch (_) {}
                }
            } finally {
                finishPrintWithResult(didInvokePrint, skipReason);
            }
        }, 500);
    });
}
window.executeHtmlPrint = executeHtmlPrint;

let _isCheckoutInFlight = false;
if (typeof window !== 'undefined') {
    try {
        Object.defineProperty(window, '_isCheckoutInFlight', {
            configurable: true,
            enumerable: true,
            get() { return _isCheckoutInFlight; },
            set(val) { _isCheckoutInFlight = Boolean(val); }
        });
    } catch (_) {
        window._isCheckoutInFlight = _isCheckoutInFlight;
    }
}

async function confirmCheckout() {
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) {
        _isCheckoutInFlight = false;
        if (typeof window !== 'undefined') window._isCheckoutInFlight = false;
        if (typeof showToast === 'function') showToast("Transaction blocked: device revoked or pending authorization.");
        throw new Error('Device revoked; transaction aborted');
    }

    if (_isCheckoutInFlight) {
        console.warn('[POS Checkout] Blocked concurrent settlement execution');
        return;
    }
    if (typeof window !== 'undefined' && window._isCheckoutInFlight) {
        console.warn('[POS Checkout] Blocked concurrent settlement execution');
        return;
    }
    if (typeof _isCheckoutInFlight !== 'undefined') _isCheckoutInFlight = true;
    if (typeof window !== 'undefined') {
        window._isCheckoutInFlight = true;
        window._checkoutStartedAt = Date.now();
    }

    let payBtn = null;
    let didAttemptExecution = false;
    try {
    // Fail-closed settlement RBAC guard (strict Floor Server & unauthenticated protection)
    const activeStaffSettlement = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    if (!activeStaffSettlement || !activeStaffSettlement.role) {
        if (typeof showToast === 'function') showToast('Please unlock terminal with a cashier or admin PIN before settling bills.', 'warning');
        return;
    }
    const settleNormRole = typeof normalizeRole === 'function' ? normalizeRole(activeStaffSettlement.role) : activeStaffSettlement.role;
    const isFloorServerSettle = (settleNormRole === 'Floor Server' || settleNormRole === 'Server' || settleNormRole === 'Waiter');
    const isPermittedToSettle = !isFloorServerSettle && (typeof hasPermission === 'function'
        ? hasPermission(activeStaffSettlement, 'can_settle_bills')
        : ['Admin', 'Manager', 'Cashier'].includes(settleNormRole));
    if (!isPermittedToSettle && !window._spotCheckoutOverrideActive) {
        if (isFloorServerSettle && typeof handleReadyForBilling === 'function') {
            handleReadyForBilling();
        } else if (typeof showToast === 'function') {
            showToast(`${activeStaffSettlement.role} role is not permitted to settle bills.`, 'warning');
        }
        return;
    }
    window._spotCheckoutOverrideActive = false;
    // Cancel any pending pre-checkout table debounce timer instead of flushing occupied items
    // immediately before clearing the table (prevents occupied/clear race in sync coalescing).
    if (_tablePersistDebounceTimer) {
        clearTimeout(_tablePersistDebounceTimer);
        _tablePersistDebounceTimer = null;
    }
    let tInfo = tablesInfo[activeTable]; 
    if(!tInfo || tInfo.items.length === 0) return showToast(`Table ${activeTable} is empty!`);
    
    const pMode = document.getElementById('selectedPaymentMode')?.value || 'Cash';
    const cName = document.getElementById('checkoutCustomerName')?.value.trim() || '';
    const cId = document.getElementById('checkoutCustomerId')?.value || '';

    // Khata payment mode requires an assigned customer
    if (pMode === 'Khata') {
        const hasAssigned = cId || cName || (typeof currentCheckoutCustomer !== 'undefined' && currentCheckoutCustomer);
        if (!hasAssigned) {
            showToast("⚠️ Khata payment requires assigning a customer. Please select or add a diner.");
            const nameInput = document.getElementById('checkoutCustomerName');
            if (nameInput) nameInput.focus();
            return;
        }
    }

    const totals = calculateOrderTotals(tInfo.items, tInfo.discount);
    const total = totals.finalTotal;

    // Fast Cash Tender Validation
    if (pMode === 'Cash') {
        const tenderVal = parseFloat(document.getElementById('checkoutCashTenderedInput')?.value);
        const amountTendered = !isNaN(tenderVal) ? tenderVal : total;
        if (amountTendered < total - 0.01) {
            showToast(`Amount tendered (₹ ${amountTendered.toFixed(2)}) is less than total payable (₹ ${total.toFixed(2)})`);
            return;
        }
    }

    didAttemptExecution = true;
    payBtn = document.querySelector('#checkoutModal .btn-success');
    if (payBtn) {
        payBtn.disabled = true;
        if (typeof payBtn.setAttribute === 'function') {
            payBtn.setAttribute('data-action-locked', 'true');
            payBtn.setAttribute('data-action-locked-at', String(Date.now()));
        }
        payBtn.innerHTML = printCharacteristic 
            ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px; vertical-align: middle;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg><span>Printing Receipt...</span>' 
            : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px; vertical-align: middle;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><span>Generating Receipt...</span>';
    }
    const cModal = document.getElementById('checkoutModal');
    
    const itemNames = tInfo.items.map(i => `${i.name} (x${i.qty})`).join(', ');

        const oType = document.getElementById('checkoutOrderType')?.value || 'Dine-In'; 
        const tenderVal = parseFloat(document.getElementById('checkoutCashTenderedInput')?.value);
        const amountTendered = pMode === 'Cash' ? (!isNaN(tenderVal) ? tenderVal : total) : total;
        const changeReturned = pMode === 'Cash' ? Math.max(0, amountTendered - total) : 0;
        const bName = document.getElementById('checkoutBillerName')?.value.trim() || (currentStaff?.name || 'Admin');
        const bId = (currentStaff && currentStaff.id) ? currentStaff.id : 1;
        const bRole = (currentStaff && currentStaff.role) ? currentStaff.role : 'Admin';
        const fullDateStr = new Date().toLocaleString(); 
        const safeFilterDate = getLocalISODate(); 
        const finalTableStr = oType === 'Takeaway' ? 'Takeaway' : getTableName(activeTable);

        const currentStartNo = Number(shopProfile.startInvoiceNo) || 1001; 
        const highestExistingBill = orderHistory.length > 0
            ? orderHistory.reduce((maxNo, o) => {
                const rawNo = o && (o.billNo ?? o.bill_no);
                const parsed = typeof rawNo === 'number' ? rawNo : parseInt(String(rawNo || '').replace(/\D/g, ''), 10);
                return (Number.isFinite(parsed) && parsed > maxNo) ? parsed : maxNo;
            }, 0)
            : 0;
        const persistedLastBillNo = Math.max(
            Number((typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_last_bill_no') : 0) || 0) || 0,
            Number((shopProfile && shopProfile.lastBillNo) || 0) || 0
        );
        const generatedBillNo = Math.max(currentStartNo, highestExistingBill + 1, persistedLastBillNo + 1);

        const nowTs = Date.now();
        if (typeof window !== 'undefined') {
            window._lastGeneratedOrderId = Math.max(nowTs, (Number(window._lastGeneratedOrderId) || 0) + 1);
        }
        const baseOrderTs = (typeof window !== 'undefined' && window._lastGeneratedOrderId) ? window._lastGeneratedOrderId : nowTs;
        const resolvedDeviceId = (typeof getOrCreateDeviceId === 'function')
            ? getOrCreateDeviceId()
            : (typeof getDeviceIdentity === 'function' && getDeviceIdentity() && getDeviceIdentity().deviceId)
                ? getDeviceIdentity().deviceId
                : (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_device_id') || '') : '');
        const deviceTag = String(resolvedDeviceId || '').replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase();
        const generatedOrderId = deviceTag ? `${baseOrderTs}_${deviceTag}` : baseOrderTs;

        const newOrder = { 
            id: generatedOrderId, 
            billNo: generatedBillNo, 
            created_at: new Date(nowTs).toISOString(),
            date: fullDateStr, 
            filterDate: safeFilterDate, 
            table: finalTableStr, 
            tableId: activeTable,
            orderType: oType, 
            paymentMode: pMode, 
            amountTendered: amountTendered,
            changeReturned: changeReturned,
            deviceId: resolvedDeviceId,
            updatedAt: nowTs,
            editVersion: 0,
            customer: cName, 
            biller: bName, 
            billerId: bId,
            billerName: bName,
            billerRole: bRole,
            items: itemNames, 
            rawItems: JSON.parse(JSON.stringify(tInfo.items)), 
            amount: total,
            grossSubtotal: totals.grossSubtotal,
            discount: tInfo.discount ? JSON.parse(JSON.stringify(tInfo.discount)) : null,
            discountAmount: totals.discountAmount,
            subtotal: totals.subtotal,
            tax: totals.totalTax,
            gstMode: totals.gstMode
        };
        
        // --- CUSTOMER & LOYALTY HISTORY RECORDING ---
        let matchedCustomer = null;
        if (cId) {
            matchedCustomer = customersList.find(c => String(c.id) === String(cId));
        }
        if (!matchedCustomer && cName) {
            const digits = (cName.match(/\d{6,15}/) || [''])[0];
            matchedCustomer = customersList.find(c => (digits && c.phone && c.phone.includes(digits)) || (c.name && c.name.toLowerCase() === cName.toLowerCase()));
        }

        const ptsEarned = Math.max(1, Math.floor(total / 50));
        let newCust = null;

        if (matchedCustomer) {
            matchedCustomer.totalVisits = (matchedCustomer.totalVisits || 0) + 1;
            matchedCustomer.totalSpend = (matchedCustomer.totalSpend || 0) + total;
            matchedCustomer.loyaltyPoints = (matchedCustomer.loyaltyPoints || 0) + ptsEarned;
            matchedCustomer.lastVisitDate = new Date().toLocaleDateString();
            matchedCustomer.lastVisit = Date.now();
            matchedCustomer.updatedAt = Date.now();
            if (!matchedCustomer.history) matchedCustomer.history = [];
            matchedCustomer.history.unshift({
                orderId: newOrder.id,
                billNo: generatedBillNo,
                date: fullDateStr,
                amount: total,
                items: itemNames,
                pointsEarned: ptsEarned
            });
            persistCustomersFirebase(matchedCustomer);
            if (typeof renderCustomersUI === 'function') renderCustomersUI();
            if (typeof populateCheckoutCustomerDropdown === 'function') populateCheckoutCustomerDropdown();
            showToast(`⭐ +${ptsEarned} Loyalty Pts added for ${matchedCustomer.name}!`);
        } else if (cName) {
            const digits = (cName.match(/\d{10}/) || [''])[0];
            const cleanName = cName.replace(/\(\d+\)/g, '').trim();
            const nowMs = Date.now();
            newCust = {
                id: nowMs,
                name: cleanName || cName,
                phone: digits || '',
                notes: 'Registered from checkout',
                totalVisits: 1,
                totalSpend: total,
                loyaltyPoints: ptsEarned,
                balanceDue: 0,
                createdDate: new Date().toISOString().split('T')[0],
                lastVisitDate: new Date().toLocaleDateString(),
                lastVisit: nowMs,
                updatedAt: nowMs,
                history: [{
                    orderId: newOrder.id,
                    billNo: generatedBillNo,
                    date: fullDateStr,
                    amount: total,
                    items: itemNames,
                    pointsEarned: ptsEarned
                }]
            };
            customersList.unshift(newCust);
            persistCustomersFirebase(newCust);
            if (typeof renderCustomersUI === 'function') renderCustomersUI();
            if (typeof populateCheckoutCustomerDropdown === 'function') populateCheckoutCustomerDropdown();
        }

        // Persist resolved customer phone & ID on order for multi-device sync and WhatsApp bill sharing
        const rawResolvedPhone = (matchedCustomer && matchedCustomer.phone)
            ? matchedCustomer.phone
            : ((newCust && newCust.phone) ? newCust.phone : cName);
        const resolvedCustomerPhone = (typeof extractNormalizedPhone === 'function')
            ? extractNormalizedPhone(rawResolvedPhone)
            : '';
        const resolvedCustomerId = (matchedCustomer && matchedCustomer.id !== undefined)
            ? String(matchedCustomer.id)
            : ((newCust && newCust.id !== undefined) ? String(newCust.id) : (cId ? String(cId) : ''));
        if (resolvedCustomerPhone) {
            newOrder.customerPhone = resolvedCustomerPhone;
        }
        if (resolvedCustomerId) {
            newOrder.customerId = resolvedCustomerId;
        }

        // --- KHATA / PAY LATER AUTO-RECORDING & DEBT SYNC ---
        if (pMode === 'Khata') {
            const effectiveCust = matchedCustomer || newCust;
            const effectiveCustId = effectiveCust ? effectiveCust.id : (cId || `CUST-${Date.now()}`);
            const effectiveCustName = effectiveCust ? effectiveCust.name : (cName || 'Diner');
            const effectiveCustPhone = effectiveCust ? (effectiveCust.phone || '') : '';
            const dueDateVal = document.getElementById('checkoutKhataDueDateInput')?.value || getDueDefaultDate(7);
            const khataNotesVal = document.getElementById('checkoutKhataNotesInput')?.value?.trim() || `Table ${finalTableStr} Bill #${generatedBillNo}`;

            const khataDueEntry = {
                id: `KHATA-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                type: 'customer',
                entityId: effectiveCustId,
                customerId: effectiveCustId,
                name: effectiveCustName,
                phone: effectiveCustPhone,
                billNo: `BILL-${generatedBillNo}`,
                amount: total,
                balanceDue: total,
                dueDate: dueDateVal,
                status: 'Pending',
                createdDate: new Date().toISOString(),
                updatedAt: Date.now(),
                notes: khataNotesVal
            };

            if (effectiveCust) {
                effectiveCust.balanceDue = (Number(effectiveCust.balanceDue) || 0) + total;
                effectiveCust.updatedAt = Date.now();
                if (!effectiveCust.dues) effectiveCust.dues = [];
                effectiveCust.dues.unshift(khataDueEntry);
                persistCustomersFirebase(effectiveCust);
            }

            let currentKhata = window.khataList;
            if (!Array.isArray(currentKhata)) {
                try {
                    const rawK = localStorage.getItem('cafe_khata');
                    currentKhata = rawK ? JSON.parse(rawK) : [];
                } catch (e) {
                    currentKhata = [];
                }
                window.khataList = currentKhata;
            }
            currentKhata.unshift(khataDueEntry);
            window.khataList = currentKhata;

            try {
                localStorage.setItem('cafe_khata', JSON.stringify(currentKhata));
            } catch (storageErr) {
                console.warn('[POS KHATA] Failed to save Khata due to localStorage:', storageErr);
                if (typeof showToast === 'function') {
                    showToast("⚠️ Warning: Khata ledger could not be saved to local storage quota.", "warning");
                }
            }
            if (typeof idb !== 'undefined' && idb.set) {
                try {
                    idb.set('cafe_khata', currentKhata);
                } catch (idbErr) {
                    console.warn('[POS KHATA] Failed to save Khata due to IndexedDB:', idbErr);
                    if (typeof showToast === 'function') {
                        showToast("⚠️ Warning: Khata ledger could not be saved to IndexedDB storage.", "warning");
                    }
                }
            }
            if (typeof persistKhata === 'function') {
                persistKhata(currentKhata);
            }
            if (typeof renderKhataUI === 'function') {
                renderKhataUI();
            }
            showToast(`📝 ₹ ${total.toFixed(2)} added to ${effectiveCustName}'s Khata Due ledger!`);
        }
        selectedCustomerForOrder = null;

        const useAtomicCheckoutPacket = (typeof persistCheckoutPacket === 'function');
        const stockUpdates = {};
        const stockDeltas = {};
        const stockUpdatedAt = Date.now();
        let stockModified = false;
        tInfo.items.forEach(cartItem => {
            const mItem = menuItems.find(m => m && String(m.id) === String(cartItem.id));
            if (mItem && mItem.trackStock) {
                const qtySold = Math.max(0, Number(cartItem.qty ?? cartItem.quantity ?? 0) || 0);
                const curQty = (typeof window._getMenuStockQty === 'function') ? window._getMenuStockQty(mItem) : Math.max(0, Number.isFinite(Number(mItem.stockQty ?? mItem.stock)) ? Number(mItem.stockQty ?? mItem.stock) : 0);
                const newStock = Math.max(0, curQty - qtySold);
                mItem.stockQty = newStock;
                mItem.stock = newStock;
                mItem.stockUpdatedAt = stockUpdatedAt;
                mItem.updatedAt = stockUpdatedAt;
                const idKey = String(mItem.id);
                stockUpdates[idKey] = newStock;
                stockDeltas[idKey] = { delta: -qtySold, fallbackQty: newStock, orderId: String(newOrder.id) };
                stockModified = true;
            }
        });
        if (stockModified) {
            if (typeof persistMenuStockDelta === 'function') {
                persistMenuStockDelta(stockUpdates, { skipSync: useAtomicCheckoutPacket });
            } else if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_menu', menuItems);
            }
        }
        orderHistory.unshift(newOrder); 
        if (typeof saveToLocal === 'function') {
            try { saveToLocal(); } catch (_) {}
        }
        if (typeof recordHighestBillNumber === 'function') {
            recordHighestBillNumber(generatedBillNo);
        } else {
            try { localStorage.setItem('billnaw_last_bill_no', String(generatedBillNo)); } catch (_) {}
            if (shopProfile) shopProfile.lastBillNo = generatedBillNo;
        }
        if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
        if (typeof deductInventoryForOrder === 'function') deductInventoryForOrder(newOrder);
        if (_tablePersistDebounceTimer) {
            clearTimeout(_tablePersistDebounceTimer);
            _tablePersistDebounceTimer = null;
        }
        const settledSessionId = tInfo.tableSessionId || tInfo.orderId || null;
        const settledAtTs = Math.max(Date.now(), Number(tInfo.updatedAt || 0) + 1);
        tablesInfo[activeTable] = { items: [], status: 'empty', occupied: false, savedTime: null, lastReminder: null, kotPrintedMap: {}, addonAddedAt: null, addonAddedBy: '', lastAddonItemName: '', readyForBillingTime: null, readyForBillingBy: null, tableSessionId: null, orderId: null, clearedSessionId: settledSessionId, clearedAt: settledAtTs, updatedAt: settledAtTs, lastOrderId: newOrder.id, id: String(activeTable) }; 
        persistTables({ skipSync: useAtomicCheckoutPacket });
        if (cModal) cModal.style.display = 'none'; 

        // Mark any active KOT for this settled table as SERVED and clear from KDS
        let updatedKotListForPacket = null;
        try {
            const currentTName = typeof getTableName === 'function' ? getTableName(activeTable) : `Table ${activeTable}`;
            const rawKots = localStorage.getItem('billnaw_active_kots');
            if (rawKots) {
                const kotList = JSON.parse(rawKots);
                let changed = false;
                kotList.forEach(k => {
                    const matches = (
                        k.table_id === currentTName ||
                        k.table_id === `Table ${activeTable}` ||
                        k.table_id === String(activeTable) ||
                        k.kot_id === `KOT-TBL-${activeTable}` ||
                        (k.table_id && String(k.table_id).toLowerCase() === String(currentTName).toLowerCase())
                    );
                    if (matches && k.status !== 'CANCELLED') {
                        k.status = 'SERVED';
                        k.updated_at = new Date().toISOString();
                        changed = true;
                    }
                });
                if (changed) {
                    updatedKotListForPacket = kotList;
                    localStorage.setItem('billnaw_active_kots', JSON.stringify(kotList));
                    window.dispatchEvent(new CustomEvent('billnaw:kot-status-changed', { detail: { table: currentTName, status: 'SERVED' } }));
                }
            }
            if (window.kotUIInstance && typeof window.kotUIInstance.loadKots === 'function') {
                window.kotUIInstance.loadKots();
            }
            if (typeof window.renderKdsUI === 'function') {
                window.renderKdsUI();
            }
        } catch(kotErr) {
            console.warn('[POS KOT] Failed to transition active KOT to SERVED upon bill settlement:', kotErr);
            if (typeof showToast === 'function') {
                showToast("⚠️ Warning: Kitchen ticket status could not be updated to SERVED.", "warning");
            }
        } 
        
        syncTableUI(); 
        updateCartUI(); 
        if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        
        const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
        showToast(isOfflineNow
            ? `✅ Bill #${generatedBillNo} saved locally (Offline — will auto-sync).`
            : "✅ Payment recorded & Table cleared.");
        // Persist atomic checkout packet (table clear + bill + stockDeltas + kots) BEFORE opening WhatsApp
        // or thermal print dialog so low-RAM Android tab suspension never drops table clear or stock deduction.
        let checkoutSyncPromise = null;
        if (useAtomicCheckoutPacket) {
            checkoutSyncPromise = persistCheckoutPacket({
                tableId: activeTable,
                tableData: { ...tablesInfo[activeTable], status: 'cleared', occupied: false, lastOrderId: newOrder.id, clearedSessionId: settledSessionId },
                newOrder,
                stockDeltas: stockModified ? stockDeltas : undefined,
                kots: updatedKotListForPacket || undefined
            });
            persistHistoryFirebase(newOrder, { skipBackendSync: true });
        } else {
            checkoutSyncPromise = persistHistoryFirebase(newOrder);
        }
        if (checkoutSyncPromise && typeof checkoutSyncPromise.then === 'function') {
            await Promise.race([
                checkoutSyncPromise.catch(() => false),
                new Promise(resolve => setTimeout(resolve, 1200))
            ]);
        }
        let waOpenedOnCheckout = false;
        if (resolvedCustomerPhone && typeof openWhatsAppBillLink === 'function' && typeof formatOrderBillWhatsAppText === 'function') {
            const waOpenRes = openWhatsAppBillLink(resolvedCustomerPhone, formatOrderBillWhatsAppText(newOrder), generatedBillNo);
            if (waOpenRes && waOpenRes.opened) {
                waOpenedOnCheckout = true;
                newOrder.whatsappSharedAt = Date.now();
                newOrder.whatsappShareCount = 1;
                if (typeof saveToLocal === 'function') { try { saveToLocal(); } catch (_) {} }
            }
        } 
        const bridge = (typeof window !== 'undefined' && window.ThermalPrinterBridge) ? window.ThermalPrinterBridge : null;
        const receiptSlot = (bridge && bridge.routing)
            ? (bridge.routing.singlePrinterMode ? 'printer1' : (bridge.routing.defaultReceiptPrinter || 'printer1'))
            : 'printer1';
        const receiptCfg = (bridge && bridge.printers && bridge.printers[receiptSlot])
            ? bridge.printers[receiptSlot]
            : ((typeof window !== 'undefined' && window.posPrinters && window.posPrinters[receiptSlot]) ? window.posPrinters[receiptSlot] : null);
        const hasNativePrintBridge = Boolean(
            typeof window !== 'undefined' && (window.Capacitor?.isNativePlatform?.() || window.__TAURI__)
        );
        const hasActiveHardwareOrSystemPrinter = Boolean(
            printCharacteristic ||
            (bridge && bridge.activeCharacteristic) ||
            hasNativePrintBridge ||
            (receiptCfg && (
                receiptCfg.characteristic ||
                receiptCfg.serialPort ||
                receiptCfg.device ||
                receiptCfg.host ||
                receiptCfg.transport === 'SYSTEM_DIALOG'
            ))
        );
        if (!waOpenedOnCheckout || hasActiveHardwareOrSystemPrinter) {
            try {
                await _withPrintTimeout(sendEscPosToPrinter(newOrder), 6000, 'Receipt print');
            } catch (printTimeoutErr) {
                console.warn('[POS PRINT] Receipt print did not complete within 6s failsafe:', printTimeoutErr?.message || printTimeoutErr);
                if (typeof closePrinterSelectModal === 'function') {
                    try { closePrinterSelectModal(null); } catch (_) {}
                }
                if (typeof showToast === 'function') {
                    showToast(`Bill #${generatedBillNo} saved! Printer timed out — use Reprint in Reports if needed.`, 'warning');
                }
            }
        }

    } catch (e) { 
        if (e && e.message === 'Device revoked; transaction aborted') {
            throw e;
        }
        console.error(e); 
        showToast("❌ Error processing checkout."); 
    } 
    finally { 
        _resetCheckoutPayButton(payBtn);
        if (!didAttemptExecution) {
            if (typeof _isCheckoutInFlight !== 'undefined') _isCheckoutInFlight = false;
            if (typeof window !== 'undefined') {
                window._isCheckoutInFlight = false;
                window._checkoutStartedAt = 0;
                if (typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('billnaw:checkout-settled'));
                }
            }
        } else {
            setTimeout(() => {
                if (typeof _isCheckoutInFlight !== 'undefined') _isCheckoutInFlight = false;
                if (typeof window !== 'undefined') {
                    window._isCheckoutInFlight = false;
                    window._checkoutStartedAt = 0;
                    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
                        window.dispatchEvent(new CustomEvent('billnaw:checkout-settled'));
                    }
                }
            }, 800);
        }
    }
}
window.confirmCheckout = confirmCheckout;
window.settleOrder = confirmCheckout;
window.completeCheckout = confirmCheckout;

// --- THERMAL PRINTER ESC/POS UTILITIES ---
let bleDevice = null; 
let bleServer = null; 
let printCharacteristic = null;

// Multi-slot printer map in window
window.posPrinters = window.posPrinters || {
    printer1: { id: 'printer1', name: null, device: null, server: null, characteristic: null, status: 'DISCONNECTED' },
    printer2: { id: 'printer2', name: null, device: null, server: null, characteristic: null, status: 'DISCONNECTED' }
};

async function getLogoBytes(base64Image, customMaxWidth = 240) {
    if (!base64Image || typeof Image === 'undefined') return null;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            if (timeoutId) clearTimeout(timeoutId);
            resolve(val);
        };
        const timeoutId = setTimeout(() => finish(null), 2500);
        const img = new Image();
        img.onload = () => {
            try {
                const canvas = document.createElement('canvas'); 
                const ctx = canvas.getContext('2d');
                if (!ctx) return finish(null);
                const maxWidth = customMaxWidth; 
                let width = img.width; 
                let height = img.height;
                if (!width || !height) return finish(null);
                if (width > maxWidth) { 
                    const ratio = maxWidth / width; 
                    width = maxWidth; 
                    height = height * ratio; 
                }
                width = Math.floor(width / 8) * 8; 
                height = Math.floor(height);
                if (width <= 0 || height <= 0) return finish(null);
                canvas.width = width; 
                canvas.height = height;
                ctx.fillStyle = 'white'; 
                ctx.fillRect(0, 0, width, height); 
                ctx.imageSmoothingEnabled = false; 
                ctx.drawImage(img, 0, 0, width, height);
                const imgData = ctx.getImageData(0, 0, width, height).data; 
                const widthBytes = width / 8;
                const data = new Uint8Array(8 + (widthBytes * height));
                data[0] = 0x1D; data[1] = 0x76; data[2] = 0x30; data[3] = 0x00;
                data[4] = widthBytes & 0xFF; data[5] = (widthBytes >> 8) & 0xFF;
                data[6] = height & 0xFF; data[7] = (height >> 8) & 0xFF;
                let offset = 8;
                for (let y = 0; y < height; y++) {
                    for (let x = 0; x < width; x += 8) {
                        let byte = 0;
                        for (let b = 0; b < 8; b++) {
                            const idx = ((y * width) + x + b) * 4;
                            const brightness = (imgData[idx] * 0.299 + imgData[idx + 1] * 0.587 + imgData[idx + 2] * 0.114);
                            if (brightness < 128) byte |= (1 << (7 - b)); 
                        }
                        data[offset++] = byte;
                    }
                }
                finish(data);
            } catch (err) {
                console.warn('[POS PRINT] Logo raster conversion skipped:', err?.message || err);
                finish(null);
            }
        };
        img.onerror = () => finish(null);
        img.onabort = () => finish(null);
        try {
            img.src = base64Image;
        } catch (_) {
            finish(null);
        }
    });
}
window.getLogoBytes = getLogoBytes;

async function connectBluetoothPrinter(printerSlot = 'printer1') {
    const slotKey = (printerSlot === 'printer2') ? 'printer2' : 'printer1';
    const btn = document.getElementById(slotKey === 'printer2' ? 'btnBleStatus2' : 'btnBleStatus');
    const originalText = btn ? btn.innerHTML : 'Search & Pair Printer';
    try {
        if (!navigator.bluetooth) { 
            alert("❌ BLUETOOTH NOT SUPPORTED!\n\nApple iOS (iPhone/iPad) blocks Web Bluetooth. You must use Android Chrome, Windows Chrome, or Mac Chrome."); 
            return; 
        }
        if (!window.isSecureContext) { 
            alert("❌ INSECURE CONNECTION!\n\nWeb Bluetooth ONLY works on 'https://' websites or localhost."); 
            return; 
        }
        if (btn) btn.innerHTML = "Searching...";
        showToast(`Looking for ${slotKey === 'printer2' ? 'Kitchen (Printer 2)' : 'Receipt (Printer 1)'} BLE printer...`);

        // Universal thermal printer service UUIDs including Ezo BLE (0000ff00)
        const BLE_PRINTER_UUIDS = [
            '000018f0-0000-1000-8000-00805f9b34fb', // Rongta / POS-58
            'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Zijiang / Milestone
            '49535343-fe7d-4ae5-8fa9-9fafd205e455', // ISSC Transparent UART
            '0000ff00-0000-1000-8000-00805f9b34fb', // Ezo BLE / Telink / Bekene
            '0000fee7-0000-1000-8000-00805f9b34fb'  // Tencent / WeChat AirSync
        ];

        const device = await navigator.bluetooth.requestDevice({ 
            acceptAllDevices: true, 
            optionalServices: BLE_PRINTER_UUIDS
        });

        device.addEventListener('gattserverdisconnected', () => {
            console.warn(`[BLE] Printer in slot ${slotKey} (${device.name || 'Printer'}) disconnected.`);
            if (window.posPrinters && window.posPrinters[slotKey]) {
                window.posPrinters[slotKey].status = 'DISCONNECTED';
                window.posPrinters[slotKey].device = null;
                window.posPrinters[slotKey].server = null;
                window.posPrinters[slotKey].characteristic = null;
            }
            if (window.ThermalPrinterBridge && window.ThermalPrinterBridge.printers && window.ThermalPrinterBridge.printers[slotKey]) {
                window.ThermalPrinterBridge.printers[slotKey].status = 'DISCONNECTED';
                window.ThermalPrinterBridge.printers[slotKey].device = null;
                window.ThermalPrinterBridge.printers[slotKey].server = null;
                window.ThermalPrinterBridge.printers[slotKey].characteristic = null;
            }
            if (window.ThermalPrinterBridge && (slotKey === 'printer1' || window.ThermalPrinterBridge.activeBluetoothDevice === device)) {
                window.ThermalPrinterBridge.activeBluetoothDevice = null;
                window.ThermalPrinterBridge.activeCharacteristic = null;
            }
            if (slotKey === 'printer1' || (!window.posPrinters?.printer1?.characteristic && bleDevice === device)) {
                bleDevice = null;
                bleServer = null;
                printCharacteristic = null;
                window.printCharacteristic = null;
            }
            if (btn) {
                btn.innerHTML = "Search & Pair Printer";
                btn.style.background = "transparent";
                btn.style.color = "var(--accent)";
            }
            showToast(`⚠️ ${device.name || 'Printer'} (${slotKey}) Disconnected!`);
            if (typeof evaluateKitchenStationConsumer === 'function') {
                evaluateKitchenStationConsumer();
            }
            if (typeof applyStationProfileRestrictions === 'function') {
                applyStationProfileRestrictions();
            }
        });

        const server = await device.gatt.connect();

        // Dynamic GATT Traversal across getPrimaryServices()
        let foundChar = null;
        let foundService = null;

        try {
            const services = await server.getPrimaryServices();
            for (const service of services) {
                try {
                    const characteristics = await service.getCharacteristics();
                    for (const char of characteristics) {
                        if (char.properties && (char.properties.write || char.properties.writeWithoutResponse)) {
                            foundChar = char;
                            foundService = service;
                            break;
                        }
                    }
                } catch (e) {
                    console.warn(`[BLE] Failed reading characteristics on service ${service.uuid}:`, e);
                }
                if (foundChar) break;
            }
        } catch (enumErr) {
            console.warn("[BLE] getPrimaryServices() dynamic enumeration failed, trying direct UUID fallback:", enumErr);
        }

        // Fallback: Targeted lookup across all known printer service UUIDs
        if (!foundChar) {
            for (const uuid of BLE_PRINTER_UUIDS) {
                try {
                    const service = await server.getPrimaryService(uuid);
                    const characteristics = await service.getCharacteristics();
                    for (const char of characteristics) {
                        if (char.properties && (char.properties.write || char.properties.writeWithoutResponse)) {
                            foundChar = char;
                            foundService = service;
                            break;
                        }
                    }
                } catch (e) {
                    // Service not found on this peripheral
                }
                if (foundChar) break;
            }
        }

        if (!foundChar) {
            try { device.gatt.disconnect(); } catch (_) {}
            alert("❌ Printer paired, but it does not support standard text printing.");
            if (btn) btn.innerHTML = originalText;
            return;
        }

        // Store in multi-slot map
        window.posPrinters[slotKey] = {
            id: slotKey,
            name: device.name || 'Bluetooth Thermal Printer',
            device: device,
            server: server,
            characteristic: foundChar,
            serviceUuid: foundService?.uuid || null,
            charUuid: foundChar.uuid,
            status: 'CONNECTED',
            transport: 'BLUETOOTH'
        };

        // Mirror to legacy globals if printer1 or if primary was null
        if (slotKey === 'printer1' || !printCharacteristic) {
            bleDevice = device;
            bleServer = server;
            printCharacteristic = foundChar;
            window.printCharacteristic = foundChar;
        }

        // Mirror to ThermalPrinterBridge if loaded
        if (typeof ThermalPrinterBridge !== 'undefined' && ThermalPrinterBridge.printers) {
            ThermalPrinterBridge.printers[slotKey].device = device;
            ThermalPrinterBridge.printers[slotKey].server = server;
            ThermalPrinterBridge.printers[slotKey].characteristic = foundChar;
            ThermalPrinterBridge.printers[slotKey].status = 'CONNECTED';
            ThermalPrinterBridge.printers[slotKey].name = device.name || 'Bluetooth Printer';
            ThermalPrinterBridge.printers[slotKey].transport = 'BLUETOOTH';
            if (slotKey === 'printer1') {
                ThermalPrinterBridge.activeBluetoothDevice = device;
                ThermalPrinterBridge.activeCharacteristic = foundChar;
            }
        }

        showToast(`🖨️ ${device.name || 'Printer'} Connected to ${slotKey === 'printer2' ? 'Kitchen (Printer 2)' : 'Receipt (Printer 1)'}!`);
        if (typeof evaluateKitchenStationConsumer === 'function') {
            evaluateKitchenStationConsumer();
        }
        if (typeof applyStationProfileRestrictions === 'function') {
            applyStationProfileRestrictions();
        }
        if (btn) {
            btn.innerHTML = "Connected";
            btn.style.background = "var(--success)";
            btn.style.color = "#fff";
        }
    } catch (error) { 
        console.error(error);
        if (btn) btn.innerHTML = originalText;
        if(error.name === 'NotFoundError') { showToast("❌ Pairing cancelled by user."); }
        else if (error.name === 'SecurityError') { alert("❌ SECURITY ERROR: Browser blocked Bluetooth access."); }
        else if (error.name === 'NotAllowedError') { alert("❌ PERMISSION DENIED: Grant Bluetooth permissions in device settings."); }
        else { alert("❌ BLUETOOTH ERROR:\n" + error.message); }
    }
}
window.connectBluetoothPrinter = connectBluetoothPrinter;

// --- DUAL THERMAL PRINTER SETTINGS & INTERACTIVE ROUTING (M2 R2) ---
function openPrinterSettingsModal() {
    const modal = document.getElementById('printerSettingsModal');
    if (!modal) return;

    let config = null;
    if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.loadPrinterSettings === 'function') {
        config = window.ThermalPrinterBridge.loadPrinterSettings();
    } else {
        try {
            const raw = localStorage.getItem('billnaw_printers_config') || localStorage.getItem('pos_dual_printers');
            if (raw) config = JSON.parse(raw);
        } catch (_) {}
    }

    const p1 = config?.printer1 || window.ThermalPrinterBridge?.printers?.printer1 || window.posPrinters?.printer1 || {};
    const p2 = config?.printer2 || window.ThermalPrinterBridge?.printers?.printer2 || window.posPrinters?.printer2 || {};
    const routing = config?.routing || window.ThermalPrinterBridge?.routing || {};

    // Printer 1
    const t1 = document.getElementById('printer1Transport'); if (t1 && p1.transport) t1.value = p1.transport;
    const w1 = document.getElementById('printer1PaperWidth'); if (w1 && p1.paperWidth) w1.value = p1.paperWidth;
    const h1 = document.getElementById('printer1Host'); if (h1 && p1.host) h1.value = p1.host;
    const prt1 = document.getElementById('printer1Port'); if (prt1 && p1.port) prt1.value = p1.port;

    // Printer 2
    const t2 = document.getElementById('printer2Transport'); if (t2 && p2.transport) t2.value = p2.transport;
    const w2 = document.getElementById('printer2PaperWidth'); if (w2 && p2.paperWidth) w2.value = p2.paperWidth;
    const h2 = document.getElementById('printer2Host'); if (h2 && p2.host) h2.value = p2.host;
    const prt2 = document.getElementById('printer2Port'); if (prt2 && p2.port) prt2.value = p2.port;

    // Routing
    const dr = document.getElementById('cfgDefaultReceiptPrinter'); if (dr && routing.defaultReceiptPrinter) dr.value = routing.defaultReceiptPrinter;
    const dk = document.getElementById('cfgDefaultKotPrinter'); if (dk && routing.defaultKotPrinter) dk.value = routing.defaultKotPrinter;

    const isSingle = Boolean(routing.singlePrinterMode || localStorage.getItem('billnaw_single_printer_mode') === 'true');
    const singleEl = document.getElementById('cfgSinglePrinterMode');
    if (singleEl) {
        singleEl.checked = isSingle;
        handleSinglePrinterToggle(isSingle);
    }

    const hubEl = document.getElementById('cfgMasterPrintHub');
    if (hubEl) hubEl.checked = localStorage.getItem('billnaw_master_print_hub') === 'true';
    const relayEl = document.getElementById('cfgKotRelayMode');
    if (relayEl) relayEl.value = localStorage.getItem('billnaw_kot_relay_mode') || 'ASK_ON_FAILURE';
    const ap = document.getElementById('cfgAlwaysPromptPrinters'); if (ap) ap.checked = Boolean(routing.alwaysPrompt);

    handlePrinterTransportChange('printer1');
    handlePrinterTransportChange('printer2');
    updatePrinterSlotBadges();

    applyPrinterModalRoleRestrictions();

    modal.style.display = 'flex';
}
window.openPrinterSettingsModal = openPrinterSettingsModal;

function applyPrinterModalRoleRestrictions() {
    const isFloorServer = (typeof isFloorServerRole === 'function' && isFloorServerRole());
    const modal = document.getElementById('printerSettingsModal');
    if (!modal) return;

    // 1. Single printer mode banner
    const singleCheckbox = document.getElementById('cfgSinglePrinterMode');
    const singleBanner = singleCheckbox ? (singleCheckbox.closest('div[style*="background"]') || singleCheckbox.parentElement?.parentElement) : null;
    if (singleBanner) singleBanner.style.display = isFloorServer ? 'none' : 'flex';

    // 2. Printer 1 slot card (Receipts)
    const p2Card = document.getElementById('printer2SlotCard');
    const p1Card = p2Card ? p2Card.previousElementSibling : null;
    if (p1Card) p1Card.style.display = isFloorServer ? 'none' : 'flex';

    // 3. Printer 2 slot card (Kitchen KOT)
    if (p2Card) {
        p2Card.style.display = 'flex';
        p2Card.style.opacity = '1';
        p2Card.style.pointerEvents = 'auto';

        const p2Transport = document.getElementById('printer2Transport');
        if (p2Transport) {
            if (isFloorServer) {
                p2Transport.value = 'BLUETOOTH';
                p2Transport.disabled = true;
            } else {
                p2Transport.disabled = false;
            }
        }
        const p2Net = document.getElementById('printer2NetworkSettings');
        if (p2Net && isFloorServer) p2Net.style.display = 'none';

        const btnPair2 = document.getElementById('btnPairPrinter2');
        if (btnPair2) btnPair2.disabled = false;
        const btnTest2 = document.getElementById('btnTestPrinter2');
        if (btnTest2) btnTest2.disabled = false;
    }

    // 4. Role routing preferences card
    const defaultReceiptSel = document.getElementById('cfgDefaultReceiptPrinter');
    const routingCard = defaultReceiptSel ? defaultReceiptSel.closest('.card') : null;
    if (routingCard) routingCard.style.display = isFloorServer ? 'none' : 'block';
}
window.applyPrinterModalRoleRestrictions = applyPrinterModalRoleRestrictions;

function handleSinglePrinterToggle(isSingle) {
    const dr = document.getElementById('cfgDefaultReceiptPrinter');
    const dk = document.getElementById('cfgDefaultKotPrinter');
    const p2Card = document.getElementById('printer2SlotCard');
    const badge = document.getElementById('singlePrinterActiveBadge');
    if (isSingle) {
        if (dr) dr.value = 'printer1';
        if (dk) dk.value = 'printer1';
        if (p2Card) p2Card.style.opacity = '0.55';
        if (badge) {
            badge.innerText = 'UNIFIED ACTIVE';
            badge.style.background = 'rgba(20, 56, 50, 0.15)';
            badge.style.color = 'var(--primary)';
        }
    } else {
        if (p2Card) p2Card.style.opacity = '1';
        if (badge) {
            badge.innerText = 'DUAL MODE';
            badge.style.background = '#F1F5F9';
            badge.style.color = '#64748B';
        }
    }
}
window.handleSinglePrinterToggle = handleSinglePrinterToggle;

function closePrinterSettingsModal() {
    const modal = document.getElementById('printerSettingsModal');
    if (modal) modal.style.display = 'none';
}
window.closePrinterSettingsModal = closePrinterSettingsModal;

function handlePrinterTransportChange(slotKey) {
    const transportEl = document.getElementById(slotKey === 'printer2' ? 'printer2Transport' : 'printer1Transport');
    const netDiv = document.getElementById(slotKey === 'printer2' ? 'printer2NetworkSettings' : 'printer1NetworkSettings');
    const pairBtnText = document.getElementById(slotKey === 'printer2' ? 'btnPairPrinter2Text' : 'btnPairPrinter1Text');
    const val = transportEl ? transportEl.value : 'BLUETOOTH';

    if (netDiv) {
        netDiv.style.display = (val === 'NETWORK') ? 'block' : 'none';
    }
    if (pairBtnText) {
        if (val === 'BLUETOOTH') pairBtnText.innerText = 'Pair Bluetooth';
        else if (val === 'USB') pairBtnText.innerText = 'Connect USB OTG';
        else if (val === 'NETWORK') pairBtnText.innerText = 'Save Network IP';
        else if (val === 'SYSTEM_DIALOG') pairBtnText.innerText = 'System Dialog Active';
    }
    if (typeof evaluateKitchenStationConsumer === 'function') {
        evaluateKitchenStationConsumer();
    }
}
window.handlePrinterTransportChange = handlePrinterTransportChange;

function updatePrinterSlotBadges() {
    const b1 = document.getElementById('printer1StatusBadge');
    const b2 = document.getElementById('printer2StatusBadge');
    const name1 = document.getElementById('printer1DeviceNameDisplay');
    const name2 = document.getElementById('printer2DeviceNameDisplay');

    const p1 = window.ThermalPrinterBridge?.printers?.printer1 || window.posPrinters?.printer1 || {};
    const p2 = window.ThermalPrinterBridge?.printers?.printer2 || window.posPrinters?.printer2 || {};

    if (b1) {
        const isReady = p1.status === 'CONNECTED' || p1.transport === 'SYSTEM_DIALOG' || Boolean(p1.characteristic || p1.device || p1.host);
        b1.innerText = isReady ? (p1.transport === 'SYSTEM_DIALOG' ? 'SYSTEM DIALOG' : 'CONNECTED') : 'DISCONNECTED';
        b1.style.background = isReady ? '#DCFCE7' : '#F1F5F9';
        b1.style.color = isReady ? '#166534' : '#64748B';
    }
    if (name1 && p1.name) name1.innerText = p1.name;

    if (b2) {
        const isReady = p2.status === 'CONNECTED' || p2.transport === 'SYSTEM_DIALOG' || Boolean(p2.characteristic || p2.device || p2.host);
        b2.innerText = isReady ? (p2.transport === 'SYSTEM_DIALOG' ? 'SYSTEM DIALOG' : 'CONNECTED') : 'DISCONNECTED';
        b2.style.background = isReady ? '#DCFCE7' : '#F1F5F9';
        b2.style.color = isReady ? '#166534' : '#64748B';
    }
    if (name2 && p2.name) name2.innerText = p2.name;
}
window.updatePrinterSlotBadges = updatePrinterSlotBadges;

async function pairPrinterSlot(slotKey = 'printer1') {
    const transportEl = document.getElementById(slotKey === 'printer2' ? 'printer2Transport' : 'printer1Transport');
    const transport = transportEl ? transportEl.value : 'BLUETOOTH';

    if (transport === 'BLUETOOTH') {
        if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.connectBluetoothPrinter === 'function') {
            await window.ThermalPrinterBridge.connectBluetoothPrinter(slotKey);
            updatePrinterSlotBadges();
        } else {
            await connectBluetoothPrinter(slotKey);
        }
    } else if (transport === 'USB') {
        if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.connectUsbPrinter === 'function') {
            const res = await window.ThermalPrinterBridge.connectUsbPrinter(slotKey);
            const usbConnected = Boolean(res && !res.error && res.success !== false);
            if (usbConnected) {
                if (typeof showToast === 'function') showToast(`USB Printer connected on ${slotKey}!`, 'success');
            } else {
                if (typeof showToast === 'function') showToast(`USB connection failed: ${res?.error?.message || res?.error || 'Connection cancelled'}`);
            }
            updatePrinterSlotBadges();
        }
    } else if (transport === 'NETWORK') {
        const hostInput = document.getElementById(slotKey === 'printer2' ? 'printer2Host' : 'printer1Host');
        const portInput = document.getElementById(slotKey === 'printer2' ? 'printer2Port' : 'printer1Port');
        const host = hostInput?.value?.trim();
        const port = Number(portInput?.value) || 9100;
        if (!host) {
            alert("Please enter a valid IP address or hostname for the Network Printer.");
            return;
        }
        if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.connectNetworkPrinter === 'function') {
            await window.ThermalPrinterBridge.connectNetworkPrinter(slotKey, host, port);
            if (typeof showToast === 'function') showToast(`Network Printer ${host}:${port} configured on ${slotKey}!`, 'success');
            updatePrinterSlotBadges();
        }
    } else if (transport === 'SYSTEM_DIALOG') {
        if (window.ThermalPrinterBridge && window.ThermalPrinterBridge.printers[slotKey]) {
            window.ThermalPrinterBridge.printers[slotKey].transport = 'SYSTEM_DIALOG';
            window.ThermalPrinterBridge.printers[slotKey].status = 'CONNECTED';
            window.ThermalPrinterBridge.persistPrinterConfig();
            updatePrinterSlotBadges();
            if (typeof showToast === 'function') showToast(`System Print Dialog selected for ${slotKey}`, 'success');
        }
    }
    if (typeof evaluateKitchenStationConsumer === 'function') {
        evaluateKitchenStationConsumer();
    }
}
window.pairPrinterSlot = pairPrinterSlot;

function populateKotPrintDom(record) {
    if (typeof document === 'undefined' || !record) return;
    const safeEsc = (typeof escapeHtml === 'function')
        ? escapeHtml
        : (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
    const isAddonRec = Boolean(record.isAddon);
    const setTxt = (el, val) => {
        if (!el) return;
        const s = String(val ?? '');
        if ('textContent' in el) el.textContent = s;
        el.innerText = s;
    };
    setTxt(document.getElementById('printKotHeaderTitle'), isAddonRec ? 'KITCHEN TICKET (ADD-ON)' : 'KITCHEN TICKET');
    setTxt(document.getElementById('printKotTableNo'), record.tableNo || record.table || 'T1');
    setTxt(document.getElementById('printKotDisplayNo'), record.kotDisplayNo || record.kotId || 'KOT');
    setTxt(document.getElementById('printKotTime'), record.date || new Date().toLocaleTimeString());
    const bn = record.billerName || record.biller || 'Staff';
    const br = record.billerRole || 'Staff';
    setTxt(document.getElementById('printKotBiller'), `${bn} (${br})`);
    const itemsEl = document.getElementById('printKotItems');
    if (itemsEl) {
        const recItems = Array.isArray(record.items) ? record.items : (Array.isArray(record.rawItems) ? record.rawItems : []);
        let html = '';
        recItems.forEach(item => {
            const qty = Number(item?.qty ?? item?.quantity ?? 1) || 1;
            const addonBadge = isAddonRec ? ' [ADD-ON]' : '';
            html += `<div style="display:flex; justify-content:space-between; margin-bottom: 8px; border-bottom: 1px dashed #ccc; padding-bottom: 4px;"><span>${safeEsc(item?.name || 'Item')}${addonBadge}</span><span style="font-size:18px;">x${qty}</span></div>`;
        });
        itemsEl.innerHTML = html;
    }
    const noteBoxEl = document.getElementById('printKotNoteBox');
    if (noteBoxEl) {
        const kotNote = _sanitizeKotNoteText(record.special_instructions || record.notes || '');
        if (kotNote) {
            setTxt(noteBoxEl, `NOTE: ${kotNote}`);
            noteBoxEl.style.display = 'block';
        } else {
            setTxt(noteBoxEl, '');
            noteBoxEl.style.display = 'none';
        }
    }
}

async function testPrinterSlot(slotKey = 'printer1') {
    const isKot = slotKey === 'printer2';
    const dummyPayload = isKot ? {
        kotDisplayNo: 'TEST-KOT',
        table: 'T1',
        tableNo: 'T1',
        items: [
            { name: "Standard Espresso", qty: 2, notes: "Extra hot" },
            { name: "Club Sandwich", qty: 1, notes: "No onions" }
        ],
        biller: 'Counter Test',
        billerName: 'Counter Test',
        billerRole: 'Test',
        created_at: new Date().toISOString()
    } : {
        billNo: 'TEST-999',
        date: new Date().toLocaleString(),
        orderType: 'Dine-In',
        paymentMode: 'Cash',
        amount: 270,
        rawItems: [
            { name: "Standard Espresso", qty: 1, price: 80, gstRate: 5 },
            { name: "Water Bottle", qty: 2, price: 20, gstRate: 0 }
        ]
    };

    if (window.ThermalPrinterBridge) {
        if (typeof showToast === 'function') showToast(`Dispatching test print to ${slotKey}...`);
        const slotConfig = window.ThermalPrinterBridge.printers[slotKey] || {};
        const width = slotConfig.paperWidth || (isKot ? '58mm' : '80mm');
        const bytes = window.ThermalPrinterBridge.generateEscPosCommands(dummyPayload, width, { isKot });
        const res = await window.ThermalPrinterBridge.dispatchToPrinterSlot(slotKey, bytes, {
            skipBrowserFallback: slotConfig.transport !== 'SYSTEM_DIALOG'
        });
        const testPrinted = Boolean(res && !res.error && res.success !== false && res.data?.printed === true);
        if (testPrinted) {
            if (res.data?.method === 'BROWSER_DIALOG' && typeof executeHtmlPrint === 'function') {
                if (isKot) {
                    populateKotPrintDom(dummyPayload);
                    await executeHtmlPrint('print-kot');
                } else {
                    const receiptEl = typeof document !== 'undefined' ? document.getElementById('print-receipt') : null;
                    const prevHtml = receiptEl ? receiptEl.innerHTML : null;
                    if (receiptEl) {
                        receiptEl.innerHTML = '<div class="print-center"><strong>PRINTER TEST SLIP</strong><div>Receipt Slot Ready (TEST-999)</div></div>';
                    }
                    try {
                        await executeHtmlPrint('print-receipt');
                    } finally {
                        if (receiptEl && prevHtml !== null) receiptEl.innerHTML = prevHtml;
                    }
                }
            }
            if (typeof showToast === 'function') showToast(`Test print dispatched to ${slotKey}!`, 'success');
        } else {
            if (typeof showToast === 'function') showToast(`Test print to ${slotKey} failed: ${res?.error?.message || res?.error || 'Disconnected'}`);
        }
    } else {
        testThermalPrinter();
    }
}
window.testPrinterSlot = testPrinterSlot;

function savePrinterSettingsFromUi() {
    const t1 = document.getElementById('printer1Transport')?.value || 'BLUETOOTH';
    const w1 = document.getElementById('printer1PaperWidth')?.value || '80mm';
    const h1 = document.getElementById('printer1Host')?.value?.trim() || '';
    const prt1 = Number(document.getElementById('printer1Port')?.value) || 9100;

    const t2 = document.getElementById('printer2Transport')?.value || 'BLUETOOTH';
    const w2 = document.getElementById('printer2PaperWidth')?.value || '58mm';
    const h2 = document.getElementById('printer2Host')?.value?.trim() || '';
    const prt2 = Number(document.getElementById('printer2Port')?.value) || 9100;

    const isSingle = Boolean(document.getElementById('cfgSinglePrinterMode')?.checked);
    localStorage.setItem('billnaw_single_printer_mode', isSingle ? 'true' : 'false');

    const dr = isSingle ? 'printer1' : (document.getElementById('cfgDefaultReceiptPrinter')?.value || 'printer1');
    const dk = isSingle ? 'printer1' : (document.getElementById('cfgDefaultKotPrinter')?.value || 'printer2');
    const ap = Boolean(document.getElementById('cfgAlwaysPromptPrinters')?.checked);

    const config = {
        printer1: { transport: t1, paperWidth: w1, host: h1, port: prt1 },
        printer2: { transport: t2, paperWidth: w2, host: h2, port: prt2 },
        routing: { defaultReceiptPrinter: dr, defaultKotPrinter: dk, alwaysPrompt: ap, singlePrinterMode: isSingle }
    };

    const isMasterHub = Boolean(document.getElementById('cfgMasterPrintHub')?.checked);
    const kotRelayMode = document.getElementById('cfgKotRelayMode')?.value || 'ASK_ON_FAILURE';
    localStorage.setItem('billnaw_master_print_hub', isMasterHub ? 'true' : 'false');
    localStorage.setItem('billnaw_kot_relay_mode', kotRelayMode);

    if (isMasterHub && typeof startCloudKotQueueConsumer === 'function') {
        const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (window.shopProfile && window.shopProfile.id);
        if (shopId) startCloudKotQueueConsumer(shopId);
    }

    if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.savePrinterSettings === 'function') {
        window.ThermalPrinterBridge.savePrinterSettings(config);
    } else {
        localStorage.setItem('billnaw_printers_config', JSON.stringify(config));
        localStorage.setItem('pos_dual_printers', JSON.stringify(config));
    }

    if (typeof showToast === 'function') {
        showToast(isSingle ? "Single printer configuration saved! Both Bills and KOT will print on Printer 1." : "Dual printer configuration saved successfully!", 'success');
    }
    closePrinterSettingsModal();
    if (typeof evaluateKitchenStationConsumer === 'function') {
        evaluateKitchenStationConsumer();
    }
}
window.savePrinterSettingsFromUi = savePrinterSettingsFromUi;

let _printerSelectCallback = null;
function openPrinterSelectModal(role, onSelect) {
    _printerSelectCallback = onSelect;
    const modal = document.getElementById('printerSelectModal');
    if (!modal) return;

    const label = document.getElementById('printerSelectRoleLabel');
    if (label) label.innerText = (role === 'KOT') ? 'Kitchen KOT Ticket' : 'Customer Receipt';

    const p1 = window.ThermalPrinterBridge?.printers?.printer1 || window.posPrinters?.printer1 || {};
    const p2 = window.ThermalPrinterBridge?.printers?.printer2 || window.posPrinters?.printer2 || {};

    const p1Details = document.getElementById('printer1SelectDetails');
    if (p1Details) p1Details.innerText = `${p1.paperWidth || '80mm'} • ${p1.transport || 'Bluetooth'}`;
    const p2Details = document.getElementById('printer2SelectDetails');
    if (p2Details) p2Details.innerText = `${p2.paperWidth || '58mm'} • ${p2.transport || 'Bluetooth'}`;

    modal.style.display = 'flex';
}
window.openPrinterSelectModal = openPrinterSelectModal;

function closePrinterSelectModal(selectedSlot = null) {
    const modal = document.getElementById('printerSelectModal');
    if (modal) modal.style.display = 'none';
    if (typeof _printerSelectCallback === 'function') {
        const cb = _printerSelectCallback;
        _printerSelectCallback = null;
        cb(selectedSlot);
    }
}
window.closePrinterSelectModal = closePrinterSelectModal;

function handleInteractivePrinterSelect(selectedSlot) {
    closePrinterSelectModal(selectedSlot);
}
window.handleInteractivePrinterSelect = handleInteractivePrinterSelect;


/**
 * Non-Blocking ESC/POS Thermal Receipt Generator
 * Strictly transmits text-only ESC/POS commands with zero raster graphics overhead for food images.
 * Food photography is completely omitted from thermal transmission to guarantee 0ms print queue delay.
 * 
 * STATUTORY COMPLIANCE & SECURITY INVARIANT:
 * Customer bills, receipts, and settled invoices must strictly and exclusively print locally
 * (via local physical thermal printer or local browser print dialog).
 * Customer receipts NEVER queue to Distributed Cloud Print Relay.
 */
async function sendEscPosToPrinter(rawOrder) {
    const order = (rawOrder && typeof rawOrder === 'object') ? { ...rawOrder } : {};
    if (typeof document !== 'undefined' && document.body && document.body.classList) {
        document.body.classList.remove('printing-kot');
    }
    if (typeof ensureShopProfileHydrated === 'function') {
        try { await _withPrintTimeout(ensureShopProfileHydrated(), 1500, 'Shop profile hydration'); } catch (e) {
            console.warn('[POS PRINT] Shop profile hydration warning before printing:', e);
        }
    }
    if (typeof updateProfileVisuals === 'function') updateProfileVisuals();

    // Ensure order.rawItems is always a structured array of item objects
    if (!Array.isArray(order.rawItems) || order.rawItems.length === 0 || typeof order.rawItems[0] !== 'object') {
        if (Array.isArray(order.items) && order.items.length > 0 && typeof order.items[0] === 'object') {
            order.rawItems = order.items;
        } else if (typeof order.items === 'string' && order.items.trim()) {
            const chunks = order.items.split(',').map(s => s.trim()).filter(Boolean);
            const catalog = Array.isArray(menuItems) ? menuItems : [];
            order.rawItems = chunks.map(c => {
                const m1 = c.match(/^(.*?)\s*\(x(\d+)\)$/i);
                const name = m1 ? m1[1].trim() : c;
                const qty = m1 ? (parseInt(m1[2], 10) || 1) : 1;
                const found = catalog.find(m => m && m.name && m.name.toLowerCase() === name.toLowerCase());
                return {
                    name,
                    qty,
                    price: found ? Number(found.price) : Number(((Number(order.amount || 0)) / Math.max(1, chunks.length * qty)).toFixed(2)),
                    gstRate: found && found.gstRate !== undefined ? found.gstRate : undefined
                };
            });
        } else {
            order.rawItems = [];
        }
    }

    let gstSummary = {}; 
    const gstMode = order.gstMode || getStoreGstConfig().mode;
    const isGstActive = gstMode !== 'none';
    const { defaultRate } = getStoreGstConfig();
    let rawSubtotal = 0;
    let totalTax = 0;
    const hasDiscount = order.discountAmount && Number(order.discountAmount) > 0;
    const discountAmount = hasDiscount ? Number(order.discountAmount) : 0;
    const grossSubtotal = order.grossSubtotal || (order.rawItems.reduce((s, i) => s + (i.price * i.qty), 0));

    const qrCodeDiv = document.getElementById('printQrCode');
    if (qrCodeDiv) {
        qrCodeDiv.innerHTML = '';
        if (shopProfile.showQr && shopProfile.upiId && window.QRCode) {
            const upiString = buildShopUpiPayUri(shopProfile.upiId, shopProfile.name || 'billnaw', Number(order.amount || 0), shopProfile.qrMode);
            new QRCode(qrCodeDiv, { text: upiString, width: 230, height: 230, colorDark : "#000000", colorLight : "#ffffff", correctLevel : QRCode.CorrectLevel.L });
            await new Promise(r => setTimeout(r, 60)); 
        }
    }

    // Document & Business Headers for HTML print preview
    const pInvoiceTitle = document.getElementById('printInvoiceTitle');
    if (pInvoiceTitle) pInvoiceTitle.innerText = isGstActive ? 'TAX INVOICE' : 'RETAIL INVOICE';

    const pShopName = document.getElementById('printShopName');
    if (pShopName) pShopName.innerText = shopProfile.name || 'billnaw';

    const pShopAddr = document.getElementById('printShopAddress');
    if (pShopAddr) {
        pShopAddr.innerText = shopProfile.address || '';
        pShopAddr.style.display = shopProfile.address ? 'block' : 'none';
    }

    const pShopPhone = document.getElementById('printShopPhone');
    if (pShopPhone) {
        pShopPhone.innerText = shopProfile.phone ? `Tel: ${shopProfile.phone}` : '';
        pShopPhone.style.display = shopProfile.phone ? 'block' : 'none';
    }

    const pFssai = document.getElementById('printFssai');
    if (pFssai) {
        pFssai.innerText = shopProfile.fssai ? `FSSAI Lic. No.: ${shopProfile.fssai}` : '';
        pFssai.style.display = shopProfile.fssai ? 'block' : 'none';
    }

    const pGstin = document.getElementById('printGstin');
    if (pGstin) {
        pGstin.innerText = (isGstActive && shopProfile.gstin) ? `GSTIN: ${shopProfile.gstin}` : '';
        pGstin.style.display = (isGstActive && shopProfile.gstin) ? 'block' : 'none';
    }

    const pBillNo = document.getElementById('printBillNo'); if (pBillNo) pBillNo.innerText = order.billNo;
    const pDate = document.getElementById('printDate'); if (pDate) pDate.innerText = order.date;
    const pTableNoRow = document.getElementById('printTableNoRow');
    const pTableNo = document.getElementById('printTableNo');
    if (pTableNoRow) {
        if(order.orderType === 'Takeaway') { pTableNoRow.style.display = 'none'; }
        else { pTableNoRow.style.display = 'block'; if (pTableNo) pTableNo.innerText = String(order.table || 'T1'); }
    }
    const pOrderType = document.getElementById('printOrderType'); if (pOrderType) pOrderType.innerText = order.orderType;
    const pPayMode = document.getElementById('printPayMode'); if (pPayMode) pPayMode.innerText = order.paymentMode;
    const pCustRow = document.getElementById('printCustomerRow');
    const pCust = document.getElementById('printCustomer');
    if (pCustRow) { if(order.customer) { pCustRow.style.display = 'block'; if (pCust) pCust.innerText = order.customer; } else { pCustRow.style.display = 'none'; } }
    const pBillerRow = document.getElementById('printBillerRow');
    const pBiller = document.getElementById('printBiller');
    if (pBillerRow) { if(order.biller) { pBillerRow.style.display = 'block'; if (pBiller) pBiller.innerText = order.biller; } else { pBillerRow.style.display = 'none'; } }
    
    const printItemsEl = document.getElementById('printItems');
    if (printItemsEl) {
        printItemsEl.innerHTML = ''; 
        order.rawItems.forEach(item => { 
            let itemTotal = item.price * item.qty; 
            let gst = (item.gstRate !== undefined && item.gstRate !== null && !isNaN(item.gstRate) && Number(item.gstRate) > 0) ? Number(item.gstRate) : defaultRate;
            if (!isGstActive) gst = 0;

            printItemsEl.innerHTML += `<div class="print-row"><span>${escapeHtml(item.name)} x${item.qty}</span><span>₹ ${itemTotal.toFixed(2)}</span></div>`; 
        });

        // Use order totals if available, otherwise recalculate
        const totals = calculateOrderTotals(order.rawItems, order.discount || (hasDiscount ? { type: 'fixed', value: discountAmount } : null));
        rawSubtotal = totals.subtotal;
        totalTax = totals.totalTax;
        gstSummary = totals.gstSummary || {};

        if (hasDiscount || (isGstActive && gstMode === 'exclusive')) {
            printItemsEl.innerHTML += `<div class="print-line"></div>`;
            if (hasDiscount) {
                printItemsEl.innerHTML += `<div class="print-row" style="font-weight:600;"><span>Gross Subtotal</span><span>₹ ${grossSubtotal.toFixed(2)}</span></div>`;
                const dLabel = order.discount && order.discount.type === 'percent' ? `Discount (${order.discount.value}%)` : 'Discount (Flat)';
                printItemsEl.innerHTML += `<div class="print-row" style="font-weight:600; color:#c00;"><span>${dLabel}</span><span>-₹ ${discountAmount.toFixed(2)}</span></div>`;
            }
            if (isGstActive && gstMode === 'exclusive' && totalTax > 0) {
                printItemsEl.innerHTML += `<div class="print-row" style="font-weight:600;"><span>Net Taxable Subtotal</span><span>₹ ${rawSubtotal.toFixed(2)}</span></div>`;
                printItemsEl.innerHTML += `<div class="print-row" style="font-weight:600;"><span>Total GST</span><span>₹ ${totalTax.toFixed(2)}</span></div>`;
            }
        }

        if(Object.keys(gstSummary).length > 0 && isGstActive) {
            let htmlGstContent = '<div class="print-line"></div><div style="font-weight:700; font-size:11px; margin-bottom:5px; text-align:center;">--- GST BREAKDOWN ---</div>';
            for(let rate in gstSummary) {
                let slab = gstSummary[rate];
                let base = Number(slab.base || 0).toFixed(2);
                let cgst = Number(slab.cgst || (slab.tax / 2)).toFixed(2);
                let sgst = Number(slab.sgst || (slab.tax / 2)).toFixed(2);
                let halfRate = Number(rate) / 2;
                htmlGstContent += `<div style="font-size:11px; color:#333; margin-bottom:4px;">
                    <div style="display:flex; justify-content:space-between;"><span>Taxable Value (${rate}%)</span><span>₹ ${base}</span></div>
                    <div style="display:flex; justify-content:space-between;"><span>CGST @ ${halfRate}%</span><span>₹ ${cgst}</span></div>
                    <div style="display:flex; justify-content:space-between;"><span>SGST @ ${halfRate}%</span><span>₹ ${sgst}</span></div>
                </div>`;
            }
            printItemsEl.innerHTML += htmlGstContent;
        }

        if (order.paymentMode === 'Cash' && order.amountTendered && order.amountTendered > order.amount) {
            printItemsEl.innerHTML += `<div class="print-line"></div>`;
            printItemsEl.innerHTML += `<div class="print-row" style="font-weight:600;"><span>Cash Tendered</span><span>₹ ${Number(order.amountTendered).toFixed(2)}</span></div>`;
            printItemsEl.innerHTML += `<div class="print-row" style="font-weight:700; color:#266838;"><span>Change Due</span><span>₹ ${Number(order.changeReturned).toFixed(2)}</span></div>`;
        } else if (order.paymentMode === 'Khata') {
            printItemsEl.innerHTML += `<div class="print-line"></div>`;
            printItemsEl.innerHTML += `<div class="print-row" style="font-weight:700; color:#b45309;"><span>Khata Due (Pay Later)</span><span>₹ ${Number(order.amount).toFixed(2)}</span></div>`;
        }
    }
    const pTot = document.getElementById('printTotal'); if (pTot) pTot.innerText = `₹ ${order.amount.toFixed(2)}`;
    
    // Ensure printLogo img element is properly synchronized for print preview
    const printLogo = document.getElementById('printLogo');
    if (printLogo) {
        if (shopProfile.logo) {
            printLogo.src = shopProfile.logo;
            printLogo.style.display = 'block';
        } else {
            printLogo.src = '';
            printLogo.style.display = 'none';
        }
    }

    // Convert Logo and Dynamic UPI QR Code into ESC/POS monochrome bitmap bytes
    let logoBytes = null;
    if (shopProfile.logo && typeof getLogoBytes === 'function') {
        try {
            logoBytes = await getLogoBytes(shopProfile.logo, 240);
        } catch (e) {
            console.warn('[Print] Logo conversion failed:', e);
        }
    }

    let qrBytes = null;
    if (shopProfile.showQr && shopProfile.upiId) {
        const qrCanvas = qrCodeDiv ? qrCodeDiv.querySelector('canvas') : null;
        const qrImg = qrCodeDiv ? qrCodeDiv.querySelector('img') : null;
        const qrDataUrl = (qrCanvas && typeof qrCanvas.toDataURL === 'function')
            ? qrCanvas.toDataURL('image/png')
            : (qrImg && qrImg.src ? qrImg.src : null);
        if (qrDataUrl && typeof getLogoBytes === 'function') {
            try {
                qrBytes = await getLogoBytes(qrDataUrl, 180);
            } catch (e) {
                console.warn('[Print] QR conversion failed:', e);
            }
        }
    }

    // Attach calculated GST summary, subtotal, storeProfile, logoBytes & qrBytes to cloned order so ThermalPrinterBridge has exact tax breakdown & assets without mutating orderHistory
    order.gstMode = gstMode;
    order.subtotal = rawSubtotal;
    order.totalTax = totalTax;
    order.gstSummary = gstSummary;
    order.grossSubtotal = grossSubtotal;
    order.discountAmount = discountAmount;
    order.storeProfile = shopProfile;
    order.logoBytes = logoBytes;
    order.qrBytes = qrBytes;

    // Route print job through ThermalPrinterBridge if available
    if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.routePrintJob === 'function') {
        try {
            const routeResult = await window.ThermalPrinterBridge.routePrintJob(order, { role: 'RECEIPT', storeProfile: shopProfile });
            if (routeResult && (routeResult.data?.printed || routeResult.data?.cancelled)) {
                if (routeResult.data?.method === 'BROWSER_DIALOG') {
                    await executeHtmlPrint('print-receipt');
                }
                return routeResult;
            }
        } catch (routeErr) {
            console.warn('[PrinterBridge] routePrintJob error, falling back:', routeErr);
        }
    }

    if (!printCharacteristic && !window.posPrinters?.printer1?.characteristic) {
        await executeHtmlPrint('print-receipt');
        return;
    }

    const ESC = '\x1B'; const GS = '\x1D'; const INIT = ESC + '@'; 
    const ALIGN_CENTER = ESC + 'a\x01'; const ALIGN_LEFT = ESC + 'a\x00'; const BOLD_ON = ESC + 'E\x01'; const BOLD_OFF = ESC + 'E\x00'; const DOUBLE_SIZE = GS + '!\x11'; const NORMAL_SIZE = GS + '!\x00';
    const safeEscField = (v) => (typeof sanitizeEscPosText === 'function')
        ? sanitizeEscPosText(v)
        : String(v ?? '').replace(/[\u20B9\u20A8]\s*/g, 'Rs. ').replace(/\u00A0/g, ' ').replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');

    let receiptText = INIT;
    receiptText += ALIGN_CENTER + DOUBLE_SIZE + BOLD_ON + safeEscField(shopProfile.name || 'billnaw') + '\n' + NORMAL_SIZE + BOLD_OFF;
    if(shopProfile.address) receiptText += safeEscField(shopProfile.address) + '\n';
    if(shopProfile.phone) receiptText += 'Tel: ' + safeEscField(shopProfile.phone) + '\n';
    if(shopProfile.fssai) receiptText += 'FSSAI Lic. No.: ' + safeEscField(shopProfile.fssai) + '\n';
    if(isGstActive && shopProfile.gstin) receiptText += 'GSTIN: ' + safeEscField(shopProfile.gstin) + '\n';
    receiptText += '--------------------------------\n'; 
    receiptText += ALIGN_CENTER + BOLD_ON + (isGstActive ? 'TAX INVOICE' : 'RETAIL INVOICE') + '\n' + BOLD_OFF;
    receiptText += '--------------------------------\n'; 
    receiptText += ALIGN_LEFT;
    receiptText += BOLD_ON + 'Invoice: #' + safeEscField(order.billNo || 'TEST') + '\n' + BOLD_OFF;
    if(order.orderType !== 'Takeaway') receiptText += 'Table: ' + safeEscField(String(order.table).replace('Table ', '')) + '\n';
    receiptText += 'Date: ' + safeEscField(order.date) + '\n';
    receiptText += 'Type: ' + safeEscField(order.orderType || 'Dine-In') + '\n';
    receiptText += 'Payment: ' + safeEscField(order.paymentMode || 'Cash') + '\n';
    if (order.paymentMode === 'Khata') receiptText += 'Balance Due: Rs.' + Number(order.amount).toFixed(2) + '\n';
    if(order.customer) receiptText += 'Customer: ' + safeEscField(order.customer) + '\n';
    if(order.biller) receiptText += 'Staff: ' + safeEscField(order.biller) + '\n';
    receiptText += '--------------------------------\n';

    order.rawItems.forEach(item => {
        let name = safeEscField(item.name || 'Item').replace(/\n/g, ' ');
        let qty = item.qty || 1;
        let priceStr = (item.price * qty).toFixed(2);
        let qtyName = `${qty}x ${name}`; 
        if (qtyName.length + priceStr.length >= 31) { 
            let avail = Math.max(10, 31 - priceStr.length - 1);
            let firstChunk = qtyName;
            let rem = '';
            if (qtyName.length > avail) {
                const sp = qtyName.lastIndexOf(' ', avail);
                if (sp > 0) {
                    firstChunk = qtyName.slice(0, sp).trim();
                    rem = qtyName.slice(sp + 1).trim();
                } else {
                    firstChunk = qtyName.slice(0, avail);
                    rem = qtyName.slice(avail).trim();
                }
            }
            receiptText += firstChunk.padEnd(avail, ' ') + ' ' + priceStr.padStart(31 - avail, ' ') + '\n';
            if (rem) {
                receiptText += '  ' + rem.substring(0, 30) + '\n';
            }
        } else { 
            const spaces = Math.max(1, 32 - qtyName.length - priceStr.length);
            receiptText += qtyName + ' '.repeat(spaces) + priceStr + '\n'; 
        }
    });

    const calculatedTotals = calculateOrderTotals(order.rawItems, order.discount || (hasDiscount ? { type: 'fixed', value: discountAmount } : null));
    rawSubtotal = calculatedTotals.subtotal;
    totalTax = calculatedTotals.totalTax;
    gstSummary = calculatedTotals.gstSummary || {};

    receiptText += '--------------------------------\n';
    if (hasDiscount) {
        receiptText += `Gross Amount:`.padEnd(20, ' ') + `Rs.${grossSubtotal.toFixed(2)}`.padStart(12, ' ') + '\n';
        const dLabel = order.discount && order.discount.type === 'percent' ? `Discount (${Number(order.discount.value) || 0}%):` : `Discount:`;
        receiptText += dLabel.padEnd(20, ' ') + `-Rs.${discountAmount.toFixed(2)}`.padStart(12, ' ') + '\n';
    }
    if (gstMode === 'exclusive' && totalTax > 0) {
        receiptText += `Subtotal:`.padEnd(20, ' ') + `Rs.${rawSubtotal.toFixed(2)}`.padStart(12, ' ') + '\n';
        receiptText += `GST Tax:`.padEnd(20, ' ') + `Rs.${totalTax.toFixed(2)}`.padStart(12, ' ') + '\n';
    }
    if (hasDiscount || (gstMode === 'exclusive' && totalTax > 0)) {
        receiptText += '--------------------------------\n';
    }

    if (Object.keys(gstSummary).length > 0 && gstMode !== 'none') {
        receiptText += ALIGN_CENTER + '--- GST BREAKDOWN ---\n' + ALIGN_LEFT;
        for(let rate in gstSummary) {
            let base = gstSummary[rate].base.toFixed(2); 
            let halfGst = (gstSummary[rate].tax / 2).toFixed(2);
            receiptText += `Taxable Value (${rate}%)`.padEnd(22, ' ') + base.padStart(10, ' ') + '\n';
            receiptText += `CGST @ ${rate/2}%`.padEnd(22, ' ') + halfGst.padStart(10, ' ') + '\n';
            receiptText += `SGST @ ${rate/2}%`.padEnd(22, ' ') + halfGst.padStart(10, ' ') + '\n';
            receiptText += '\n';
        }
        receiptText += '--------------------------------\n';
    }

    receiptText += ALIGN_CENTER + DOUBLE_SIZE + BOLD_ON + `TOTAL: Rs.${order.amount.toFixed(2)}\n` + NORMAL_SIZE + BOLD_OFF;
    receiptText += '--------------------------------\n';

    if (order.paymentMode === 'Cash' && order.amountTendered && order.amountTendered > order.amount) {
        receiptText += ALIGN_LEFT;
        receiptText += `Cash Tendered:`.padEnd(20, ' ') + `Rs.${Number(order.amountTendered).toFixed(2)}`.padStart(12, ' ') + '\n';
        receiptText += `Change Due:`.padEnd(20, ' ') + `Rs.${Number(order.changeReturned).toFixed(2)}`.padStart(12, ' ') + '\n';
        receiptText += '--------------------------------\n';
    }

    let payloads = [];
    
    if (shopProfile.logo) {
        const logoBytes = await getLogoBytes(shopProfile.logo, 240);
        if (logoBytes) { 
            payloads.push(new Uint8Array([0x1B, 0x61, 0x01])); 
            payloads.push(logoBytes); 
            payloads.push(new Uint8Array([0x0A])); 
        }
    }

    // Intentional ESC/POS bytes remain intact because all user-supplied fields were sanitized above via safeEscField
    payloads.push(new TextEncoder().encode(receiptText));

    if (shopProfile.showQr && shopProfile.upiId) {
        const qrCanvas = qrCodeDiv ? qrCodeDiv.querySelector('canvas') : null;
        if (qrCanvas) {
            const qrBytes = await getLogoBytes(qrCanvas.toDataURL('image/jpeg', 1.0), 180);
            if (qrBytes) {
                payloads.push(new Uint8Array([0x1B, 0x61, 0x01]));
                payloads.push(new TextEncoder().encode("\nScan to Pay\n"));
                payloads.push(qrBytes);
                payloads.push(new Uint8Array([0x0A]));
            }
        }
    }

    payloads.push(new TextEncoder().encode(ALIGN_CENTER + 'Thank you, visit again.\nPowered by Billnaw POS\n\x0A\x0A\x0A\x0A\x1D\x56\x42\x00'));

    let totalLength = payloads.reduce((sum, p) => sum + p.length, 0);
    let finalPayload = new Uint8Array(totalLength);
    let offset = 0; 
    for (let p of payloads) { 
        finalPayload.set(p, offset); 
        offset += p.length; 
    }

    const targetChar = window.posPrinters?.printer1?.characteristic || printCharacteristic;
    const CHUNK_SIZE = 100; 
    try { 
        if (targetChar && targetChar.service?.device?.gatt && targetChar.service.device.gatt.connected === false) {
            throw new Error('Bluetooth printer disconnected before receipt write');
        }
        for (let i = 0; i < finalPayload.length; i += CHUNK_SIZE) { 
            const chunk = finalPayload.slice(i, i + CHUNK_SIZE); 
            if (targetChar) {
                if (typeof targetChar.writeValueWithoutResponse === 'function' && targetChar.properties && targetChar.properties.writeWithoutResponse) {
                    await _withPrintTimeout(targetChar.writeValueWithoutResponse(chunk), 2500, 'BLE chunk write');
                } else if (typeof targetChar.writeValue === 'function') {
                    await _withPrintTimeout(targetChar.writeValue(chunk), 2500, 'BLE chunk write');
                } else if (typeof targetChar.writeValueWithResponse === 'function') {
                    await _withPrintTimeout(targetChar.writeValueWithResponse(chunk), 2500, 'BLE chunk write');
                }
            }
            await new Promise(resolve => setTimeout(resolve, 25)); 
        } 
    } catch(e) { 
        console.error(e); 
        try {
            if (typeof localStorage !== 'undefined' && order) {
                const rawFailed = localStorage.getItem('pos_failed_print_jobs');
                const failedList = rawFailed ? JSON.parse(rawFailed) : [];
                failedList.push({
                    orderId: order.id,
                    billNo: order.billNo,
                    amount: order.amount,
                    error: e && e.message ? e.message : 'Printer write failed',
                    failedAt: new Date().toISOString()
                });
                localStorage.setItem('pos_failed_print_jobs', JSON.stringify(failedList.slice(-20)));
            }
            if (typeof window !== 'undefined' && order) {
                window._lastFailedPrintOrderId = order.id;
                if (typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('billnaw:receipt-print-failed', { detail: { orderId: order.id, billNo: order.billNo } }));
                }
            }
        } catch (_) {}
        showToast(`⚠️ Print Failed (Bill #${order?.billNo || ''} saved). Reprint from Orders Log.`, 'warning'); 
    }
}
window.sendEscPosToPrinter = sendEscPosToPrinter;

// ============================================================================
// 🔢 UNIFIED SEQUENTIAL KOT NUMBER ENGINE
// ============================================================================
function peekNextKotNumber() {
    let lastKot = 0;
    try {
        const stored = parseInt(localStorage.getItem('billnaw_last_kot_no') || '0', 10);
        if (!isNaN(stored) && stored > lastKot) lastKot = stored;

        if (typeof shopProfile !== 'undefined' && shopProfile && shopProfile.lastKotNo) {
            const spKot = parseInt(shopProfile.lastKotNo, 10);
            if (!isNaN(spKot) && spKot > lastKot) lastKot = spKot;
        }

        const rawKots = localStorage.getItem('billnaw_active_kots');
        if (rawKots) {
            const list = JSON.parse(rawKots);
            if (Array.isArray(list)) {
                list.forEach(k => {
                    let kn = 0;
                    if (k.kotNumber && !isNaN(parseInt(k.kotNumber, 10))) {
                        kn = parseInt(k.kotNumber, 10);
                    } else if (k.kotNo && !isNaN(parseInt(k.kotNo, 10))) {
                        kn = parseInt(k.kotNo, 10);
                    } else if (k.kot_id) {
                        const m = String(k.kot_id).match(/^KOT-(\d+)$/i);
                        if (m) {
                            const parsed = parseInt(m[1], 10);
                            if (parsed < 100000) kn = parsed;
                        }
                    }
                    if (kn > lastKot) lastKot = kn;
                });
            }
        }
    } catch(e) {
        console.warn('[POS KOT] Failed to parse active KOTs while peeking next KOT number:', e);
    }
    return lastKot + 1;
}
window.peekNextKotNumber = peekNextKotNumber;

function getNextUnifiedKotNumber(reservedKotNo = null) {
    const peeked = peekNextKotNumber();
    const resNum = Number(reservedKotNo);
    const nextKot = (Number.isFinite(resNum) && resNum > 0) ? Math.max(peeked, Math.floor(resNum)) : peeked;
    try {
        localStorage.setItem('billnaw_last_kot_no', String(nextKot));
        if (typeof shopProfile !== 'undefined' && shopProfile) {
            shopProfile.lastKotNo = nextKot;
            // Role Guard: Only Admin/Owner or staff with explicit can_change_settings may dispatch a profile sync;
            // Cashier, Manager, Floor Server, or locked terminals must NOT enqueue restricted profile writes.
            const isLockedForKot = Boolean(typeof window !== 'undefined' && window.isTerminalLocked === true);
            const activeStaffForKot = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
            const kotStaffRole = String(activeStaffForKot?.role || '').trim().toLowerCase();
            const canPersistKotProfile = Boolean(
                !isLockedForKot &&
                activeStaffForKot &&
                activeStaffForKot.role &&
                (kotStaffRole === 'admin' ||
                 kotStaffRole === 'owner' ||
                 kotStaffRole === 'superadmin' ||
                 (typeof hasPermission === 'function' && hasPermission(activeStaffForKot, 'can_change_settings')))
            );
            if (canPersistKotProfile) {
                if (typeof persistProfile === 'function') persistProfile();
                else if (typeof persistShopProfile === 'function') persistShopProfile();
            }
        }
    } catch(e) {
        console.warn('[POS KOT] Failed to persist last KOT number to storage:', e);
    }
    return nextKot;
}
window.getNextUnifiedKotNumber = getNextUnifiedKotNumber;

function _resolveKotRelayMode() {
    const explicit = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_kot_relay_mode') : null;
    if (explicit) return explicit;
    const isAuthLiveShop = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
    return isAuthLiveShop ? 'ASK_ON_FAILURE' : 'LOCAL_ONLY';
}

/**
 * Non-Blocking Kitchen Order Ticket (KOT) Generator
 * Strictly text-only ESC/POS command stream with zero raster graphics overhead.
 * When local kitchen printer is disconnected or out of range, seamlessly falls back
 * to Distributed Cloud Print Relay via enqueueCloudKotPrintJob.
 */
async function sendKotToPrinter(tableNo, items, options = {}) {
    const billerName = (currentStaff && currentStaff.name) ? currentStaff.name : 'Admin';
    const billerRole = (currentStaff && currentStaff.role) ? currentStaff.role : 'Server';
    const kotNo = options.kotNumber || options.kotNo || (typeof getNextUnifiedKotNumber === 'function' ? getNextUnifiedKotNumber() : 1);
    const kotId = options.kotId || `KOT-${kotNo}`;
    const kotDisplayNo = options.kotDisplayNo || `KOT #${kotNo}`;
    const isAddon = Boolean(options.isAddon);
    const kotHeader = options.kotHeader || (isAddon ? `ADD-ON / RUNNING ORDER - TABLE ${tableNo} (${kotDisplayNo})` : `KITCHEN ORDER TICKET - TABLE ${tableNo} (${kotDisplayNo})`);

    const kotComment = _sanitizeKotNoteText(options.special_instructions || options.notes || '');
    const cleanKotItems = (Array.isArray(items) ? items : []).slice(0, 80).map(it => {
        const q = Math.max(1, Math.min(999, Number(it?.qty ?? it?.quantity ?? 1) || 1));
        return {
            id: it?.id !== undefined && it?.id !== null ? String(it.id) : '',
            name: _sanitizeKotNoteText(it?.name || it?.item_name || 'Item').slice(0, 80) || 'Item',
            qty: q,
            quantity: q,
            notes: _sanitizeKotNoteText(it?.notes || '').slice(0, 120),
            isAddon: Boolean(it?.isAddon || isAddon)
        };
    });
    const kotJobPayload = {
        jobType: 'KOT',
        kotId: kotId,
        kotNo: kotNo,
        kotNumber: kotNo,
        kotDisplayNo: kotDisplayNo,
        table: tableNo,
        tableNo: tableNo,
        items: cleanKotItems,
        rawItems: cleanKotItems,
        biller: billerName,
        server_staff_id: billerName,
        billerName: billerName,
        billerRole: billerRole,
        isAddon: isAddon,
        kotHeader: kotHeader,
        notes: kotComment,
        special_instructions: kotComment,
        date: new Date().toLocaleTimeString(),
        created_at: new Date().toISOString()
    };

    // 1. Direct 1-tap Floor Server & RELAY-mode smart routing (Local -> Master Hub -> Cashier -> Admin -> Safe KDS Save)
    populateKotPrintDom(kotJobPayload);
    const relayModePref = _resolveKotRelayMode();
    const isFloorServerUser = (typeof isFloorServerRole === 'function' && isFloorServerRole());
    const localHardwareReady = _hasDirectLocalKotPrinter();
    const cloudEnqueueFn = window.enqueueCloudKotPrintJob || (window.ThermalPrinterBridge && window.ThermalPrinterBridge.enqueueCloudKotPrintJob);

    if ((relayModePref === 'RELAY' || (isFloorServerUser && !localHardwareReady && relayModePref !== 'LOCAL_ONLY')) && typeof cloudEnqueueFn === 'function') {
        const remoteTarget = resolveBestRemoteKotPrinterTarget();
        if (remoteTarget) {
            try {
                const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || shopProfile?.id || '';
                const targetedPayload = {
                    ...kotJobPayload,
                    targetDeviceId: remoteTarget.deviceId,
                    targetRoleLabel: remoteTarget.roleLabel
                };
                const enqueueRes = await _withPrintTimeout(cloudEnqueueFn(targetedPayload, { shopId }), 4500, 'KOT relay enqueue');
                if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
                return { success: true, queuedToCloud: true, jobId: enqueueRes.jobId, targetRoleLabel: remoteTarget.roleLabel };
            } catch (directRelayErr) {
                console.error('[POS KOT] Direct auto-relay to connected counter printer failed:', directRelayErr);
                if (isFloorServerUser) {
                    if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
                    return { success: true, savedOnly: true, relayError: directRelayErr?.message || 'Relay failed' };
                }
            }
        } else if (isFloorServerUser) {
            // Zero printers online: save KOT + comment cleanly to Table/KDS without blocking Floor Server or showing fake Cashier toast
            if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
            return { success: true, savedOnly: true, noPrinterOnline: true };
        }
    }

    if (typeof document !== 'undefined' && document.body && document.body.classList) {
        document.body.classList.add('printing-kot');
    }
    if (window.ThermalPrinterBridge && typeof window.ThermalPrinterBridge.routePrintJob === 'function') {
        try {
            const canUseCloudRelay = Boolean(
                relayModePref !== 'LOCAL_ONLY' &&
                (typeof promptKotRelayFallback === 'function' || typeof cloudEnqueueFn === 'function')
            );
            const routeResult = await window.ThermalPrinterBridge.routePrintJob(kotJobPayload, { role: 'KOT', skipBrowserFallback: canUseCloudRelay });
            if (routeResult && (routeResult.data?.printed || routeResult.data?.cancelled)) {
                if (routeResult.data?.method === 'BROWSER_DIALOG') {
                    await executeHtmlPrint('print-kot');
                }
                if (typeof document !== 'undefined' && document.body && document.body.classList) {
                    document.body.classList.remove('printing-kot');
                }
                return routeResult;
            }

            // If routeResult indicates failure to print (e.g. printer disconnected or out of range)
            if (routeResult && (routeResult.error || routeResult.success === false || !routeResult.data?.printed)) {
                const relayMode = _resolveKotRelayMode();
                const remoteTarget = resolveBestRemoteKotPrinterTarget();
                if (relayMode !== 'LOCAL_ONLY' && remoteTarget && typeof cloudEnqueueFn === 'function') {
                    try {
                        const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || shopProfile?.id || '';
                        const enqueueRes = await _withPrintTimeout(
                            cloudEnqueueFn({ ...kotJobPayload, targetDeviceId: remoteTarget.deviceId, targetRoleLabel: remoteTarget.roleLabel }, { shopId }),
                            4500,
                            'KOT relay enqueue'
                        );
                        if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
                        return { success: true, queuedToCloud: true, jobId: enqueueRes.jobId, targetRoleLabel: remoteTarget.roleLabel };
                    } catch (autoErr) {
                        console.warn('[POS KOT] Auto-relay fallback error, falling back to prompt:', autoErr?.message || autoErr);
                    }
                }
                if (relayMode === 'ASK_ON_FAILURE' && typeof promptKotRelayFallback === 'function') {
                    if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
                    promptKotRelayFallback(kotJobPayload);
                    return { success: true, queuedToCloud: false, prompted: true };
                }

                if (relayMode !== 'LOCAL_ONLY' && typeof cloudEnqueueFn === 'function') {
                    try {
                        const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || shopProfile?.id || '';
                        const enqueueRes = await _withPrintTimeout(cloudEnqueueFn(kotJobPayload, { shopId }), 4500, 'KOT relay enqueue');
                        if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
                        return { success: true, queuedToCloud: true, jobId: enqueueRes.jobId };
                    } catch (cloudErr) {
                        console.error("Cloud print relay enqueue fallback failed:", cloudErr);
                        // Fall through cleanly to browser print dialog if Cloud Relay enqueue also fails
                        await executeHtmlPrint('print-kot');
                        if (typeof document !== 'undefined' && document.body && document.body.classList) {
                            document.body.classList.remove('printing-kot');
                        }
                        return { success: true, method: 'BROWSER_DIALOG' };
                    }
                }
            }
        } catch (routeErr) {
            console.warn("routePrintJob failed or threw, falling back to direct / cloud relay:", routeErr);
        }
    }

    const isSinglePrinter = Boolean(
        window.ThermalPrinterBridge?.routing?.singlePrinterMode ||
        localStorage.getItem('billnaw_single_printer_mode') === 'true'
    );
    const targetKotChar = isSinglePrinter
        ? (window.posPrinters?.printer1?.characteristic || printCharacteristic || window.posPrinters?.printer2?.characteristic)
        : (window.posPrinters?.printer2?.characteristic || window.posPrinters?.printer1?.characteristic || printCharacteristic);
    if (!targetKotChar) {
        const relayMode = _resolveKotRelayMode();
        if (relayMode === 'ASK_ON_FAILURE' && typeof promptKotRelayFallback === 'function') {
            if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
            promptKotRelayFallback(kotJobPayload);
            return { success: true, queuedToCloud: false, prompted: true };
        }

        // No local printer connection: Attempt Distributed Cloud Print Relay fallback
        const cloudEnqueue = window.enqueueCloudKotPrintJob || (window.ThermalPrinterBridge && window.ThermalPrinterBridge.enqueueCloudKotPrintJob);
        if (relayMode !== 'LOCAL_ONLY' && typeof cloudEnqueue === 'function') {
            try {
                const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || shopProfile?.id || '';
                const enqueueRes = await _withPrintTimeout(cloudEnqueue(kotJobPayload, { shopId }), 4500, 'KOT relay enqueue');
                if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
                if (typeof showToast === 'function') {
                    showToast("Kitchen printer out of range. KOT queued to Counter Printer!", 'success');
                }
                return { success: true, queuedToCloud: true, jobId: enqueueRes.jobId };
            } catch (cloudErr) {
                console.error("Cloud print relay enqueue failed:", cloudErr);
            }
        }

        // Secondary fallback to browser HTML print dialog if cloud relay unavailable
        populateKotPrintDom(kotJobPayload);
        await executeHtmlPrint('print-kot');
        if (typeof document !== 'undefined' && document.body && document.body.classList) document.body.classList.remove('printing-kot');
        return { success: true, method: 'BROWSER_DIALOG' };
    }

    const ESC = '\x1B'; const GS = '\x1D'; const INIT = ESC + '@'; const ALIGN_CENTER = ESC + 'a\x01'; const ALIGN_LEFT = ESC + 'a\x00'; const BOLD_ON = ESC + 'E\x01'; const BOLD_OFF = ESC + 'E\x00'; const DOUBLE_SIZE = GS + '!\x11'; const NORMAL_SIZE = GS + '!\x00'; const FEED_AND_CUT = '\x0A\x0A\x0A\x0A' + GS + 'V\x42\x00'; 
    const safeKotField = (v) => _sanitizeKotNoteText(
        (typeof sanitizeEscPosText === 'function')
            ? sanitizeEscPosText(v)
            : String(v ?? '').replace(/[\u20B9\u20A8]\s*/g, 'Rs. ').replace(/\u00A0/g, ' ')
    );

    let kotText = INIT; 
    kotText += ALIGN_CENTER + BOLD_ON + (isAddon ? "KITCHEN TICKET (ADD-ON)\n" : "KITCHEN TICKET\n") + BOLD_OFF; 
    kotText += DOUBLE_SIZE + BOLD_ON + safeKotField(kotDisplayNo) + "\n" + NORMAL_SIZE + BOLD_OFF; 
    kotText += "--------------------------------\n"; 
    kotText += DOUBLE_SIZE + BOLD_ON + `TABLE: ${safeKotField(tableNo)}\n` + NORMAL_SIZE + BOLD_OFF; 
    kotText += `Time: ${safeKotField(new Date().toLocaleTimeString())} | Server: ${safeKotField(billerName)}\n`; 
    kotText += "--------------------------------\n"; 
    kotText += ALIGN_LEFT;
    items.forEach(item => { 
        kotText += DOUBLE_SIZE + `${Number(item.qty || item.quantity || 1) || 1}x ${safeKotField(item.name || 'Item')}\n` + NORMAL_SIZE; 
        kotText += "--------------------------------\n"; 
    });
    if (kotComment) {
        kotText += BOLD_ON + `NOTE: ${safeKotField(kotComment)}\n` + BOLD_OFF;
        kotText += "--------------------------------\n";
    }
    kotText += ALIGN_CENTER + "*** END OF KOT ***\n" + FEED_AND_CUT;
    const encoder = new TextEncoder(); 
    // Intentional ESC/POS bytes remain intact because all user-supplied fields were sanitized above via safeKotField
    const payload = encoder.encode(kotText); 
    const CHUNK_SIZE = 100; 
    try { 
        if (targetKotChar && targetKotChar.service?.device?.gatt && targetKotChar.service.device.gatt.connected === false) {
            throw new Error('Bluetooth kitchen printer disconnected before write');
        }
        for (let i = 0; i < payload.length; i += CHUNK_SIZE) { 
            const chunk = payload.slice(i, i + CHUNK_SIZE); 
            if (targetKotChar) {
                if (typeof targetKotChar.writeValueWithoutResponse === 'function' && targetKotChar.properties && targetKotChar.properties.writeWithoutResponse) {
                    await _withPrintTimeout(targetKotChar.writeValueWithoutResponse(chunk), 2500, 'KOT BLE write');
                } else if (typeof targetKotChar.writeValue === 'function') {
                    await _withPrintTimeout(targetKotChar.writeValue(chunk), 2500, 'KOT BLE write');
                } else if (typeof targetKotChar.writeValueWithResponse === 'function') {
                    await _withPrintTimeout(targetKotChar.writeValueWithResponse(chunk), 2500, 'KOT BLE write');
                }
            }
            await new Promise(resolve => setTimeout(resolve, 25)); 
        } 
    } catch(e) { 
        console.error("KOT direct print error:", e); 
        // Fallback to Cloud Print Relay if direct Bluetooth transmission fails (respecting LOCAL_ONLY)
        const relayModeErr = _resolveKotRelayMode();
        const cloudEnqueue = window.enqueueCloudKotPrintJob || (window.ThermalPrinterBridge && window.ThermalPrinterBridge.enqueueCloudKotPrintJob);
        if (relayModeErr !== 'LOCAL_ONLY' && typeof cloudEnqueue === 'function') {
            try {
                const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || shopProfile?.id || '';
                const enqueueRes = await _withPrintTimeout(cloudEnqueue(kotJobPayload, { shopId }), 4500, 'KOT relay enqueue');
                if (typeof showToast === 'function') {
                    showToast("Kitchen printer out of range. KOT queued to Counter Printer!", 'success');
                }
                return { success: true, queuedToCloud: true, jobId: enqueueRes.jobId };
            } catch (cloudErr) {
                console.error("Cloud print relay enqueue fallback failed:", cloudErr);
            }
        }
        showToast("❌ KOT Print Failed."); 
        return { success: false, data: { failed: true } };
    }
}
window.sendKotToPrinter = sendKotToPrinter;

// ============================================================================
// 🛰️ DISTRIBUTED CLOUD PRINT RELAY: OPERATIONAL KITCHEN QUEUE CONSUMER (M3 R3)
// ============================================================================
let _kotQueueUnsubscribe = null;
let _currentKotConsumerShopId = null;
let _isProcessingKotQueue = false;
const _kotJobProcessingSet = new Set(); // Local in-flight & cooldown job cache

/**
 * Checks whether this station has an active, ready kitchen printer.
 * Evaluates defaultKotPrinter slot (printer2 by default).
 * @returns {boolean}
 */
function isKitchenPrinterConnected() {
    const bridge = window.ThermalPrinterBridge;
    const kotSlot = bridge?.routing?.defaultKotPrinter || 'printer2';
    const slot = bridge?.printers?.[kotSlot] || window.posPrinters?.[kotSlot];
    if (slot) {
        if (bridge && typeof bridge.isPrinterReady === 'function') {
            if (bridge.isPrinterReady(kotSlot)) return true;
        } else if (
            slot.status === 'CONNECTED' ||
            Boolean(slot.characteristic) ||
            Boolean(slot.device) ||
            (slot.transport === 'NETWORK' && Boolean(slot.host)) ||
            slot.transport === 'SYSTEM_DIALOG'
        ) {
            return true;
        }
    }
    const slot1 = bridge?.printers?.printer1 || window.posPrinters?.printer1;
    if (slot1 && (
        Boolean(slot1.characteristic) ||
        Boolean(slot1.device && (!slot1.device.gatt || slot1.device.gatt.connected)) ||
        Boolean(slot1.serialPort) ||
        (slot1.transport === 'NETWORK' && Boolean(slot1.host)) ||
        slot1.transport === 'SYSTEM_DIALOG'
    )) {
        return true;
    }
    if (typeof printCharacteristic !== 'undefined' && Boolean(printCharacteristic)) {
        return true;
    }
    if (window.printCharacteristic) {
        return true;
    }
    return false;
}
window.isKitchenPrinterConnected = isKitchenPrinterConnected;

/**
 * Processes a single KOT print job: claim -> format -> dispatch -> complete.
 * @param {Object} job - Queued job payload (with id / jobId)
 * @param {string} [shopId] - Shop tenant ID
 * @param {Object} [options={}] - Options (e.g. { db, workerDeviceId, dispatchFn, ignoreConnectionCheck, force })
 * @returns {Promise<{ success: boolean, jobId: string, status: string, error?: string }>}
 */
async function processCloudKotJob(job, shopId, options = {}) {
    if (!job || (!job.id && !job.jobId)) return { success: false, error: 'Invalid job' };
    const jobId = job.id || job.jobId;
    const FORBIDDEN_BILLING_KEYS = [
        'billNo', 'bill_no', 'amount', 'invoice', 'invoice_id', 'invoiceNo', 'invoice_no',
        'final_payable_paise', 'final_total_paise', 'grandTotal', 'grand_total',
        'paymentMode', 'payment_mode', 'subtotal', 'grossSubtotal', 'totalTax',
        'tax', 'total', 'discount', 'discountAmount', 'upiId', 'qrPayload'
    ];
    const isForbiddenNonKotPayload = (rec) => {
        if (!rec || typeof rec !== 'object') return false;
        if (rec.jobType && String(rec.jobType).toUpperCase() !== 'KOT') return true;
        return FORBIDDEN_BILLING_KEYS.some(k => rec[k] !== undefined && rec[k] !== null && rec[k] !== '');
    };
    if (isForbiddenNonKotPayload(job)) {
        console.warn(`[CloudKotConsumer] Rejected non-KOT or billing payload for job ${jobId}`);
        return { success: false, jobId, status: 'rejected', error: 'Forbidden non-KOT payload' };
    }
    if (_kotJobProcessingSet.has(jobId) && !options.force) {
        return { success: false, jobId, error: 'Job already in processing cache' };
    }

    // Guard: Verify kitchen printer is still physically connected (unless bypassed in tests)
    if (!options.ignoreConnectionCheck && !isKitchenPrinterConnected()) {
        console.warn(`[CloudKotConsumer] Kitchen printer not connected. Aborting claim for job ${jobId}`);
        return { success: false, jobId, error: 'Kitchen printer not connected' };
    }

    _kotJobProcessingSet.add(jobId);

    const resolvedShopId = shopId || _currentKotConsumerShopId ||
                           (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                           (typeof shopProfile !== 'undefined' && shopProfile?.id) ||
                           (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_store_code') || localStorage.getItem('storeId')) : null) ||
                           null;
    if (!resolvedShopId) {
        _kotJobProcessingSet.delete(jobId);
        return { success: false, jobId, error: 'Active shopId missing' };
    }

    const bridge = window.ThermalPrinterBridge;
    const claimFn = (bridge && typeof bridge.claimPrintJob === 'function')
        ? bridge.claimPrintJob.bind(bridge)
        : (typeof window.claimPrintJob === 'function' ? window.claimPrintJob : null);
    const completeFn = (bridge && typeof bridge.completePrintJob === 'function')
        ? bridge.completePrintJob.bind(bridge)
        : (typeof window.completePrintJob === 'function' ? window.completePrintJob : null);

    if (!claimFn || !completeFn) {
        console.error("[CloudKotConsumer] claimPrintJob or completePrintJob API missing.");
        _kotJobProcessingSet.delete(jobId);
        return { success: false, jobId, error: 'Platform bridge API missing' };
    }

    const targetDb = options.db || (typeof window !== 'undefined' ? (window.firestoreDB || window.firebaseDB) : null);
    const workerDeviceId = options.workerDeviceId ||
                           (typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : null) ||
                           (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id')) : null) ||
                           `kitchen_station_${Math.random().toString(36).substring(2, 8)}`;

    const MAX_KOT_JOB_AGE_MS = 15 * 60 * 1000;
    const rawCreated = job.created_at || job.createdAt || 0;
    const jobCreatedAtPre = typeof rawCreated === 'number' ? rawCreated : (Date.parse(rawCreated) || 0);
    const isStaleOrSettledJob = (recCreatedTs, kotRefId, tableRefName) => {
        if (recCreatedTs > 0 && (Date.now() - recCreatedTs) > MAX_KOT_JOB_AGE_MS) {
            return 'Expired stale KOT (>15m)';
        }
        try {
            const tPool = (typeof tablesInfo !== 'undefined' && tablesInfo) ? tablesInfo : (typeof window !== 'undefined' ? window.tablesInfo : null);
            if (tPool && tableRefName) {
                const targetLower = String(tableRefName).trim().toLowerCase();
                for (const [kId, tbl] of Object.entries(tPool)) {
                    const tName = (typeof getTableName === 'function') ? String(getTableName(kId)).trim().toLowerCase() : `table ${kId}`;
                    if (tName === targetLower || String(kId).toLowerCase() === targetLower || `table ${kId}` === targetLower) {
                        const clearedTs = Number(tbl?.clearedAt || 0);
                        const emptyNow = (!Array.isArray(tbl?.items) || tbl.items.length === 0) && (tbl?.status === 'empty' || tbl?.status === 'vacant');
                        if (emptyNow && clearedTs > 0 && (recCreatedTs === 0 || clearedTs >= recCreatedTs)) {
                            return 'Table already settled';
                        }
                    }
                }
            }
            if (kotRefId && typeof localStorage !== 'undefined') {
                const rawK = localStorage.getItem('billnaw_active_kots');
                if (rawK) {
                    const list = JSON.parse(rawK);
                    const matched = Array.isArray(list) ? list.find(x => x && (x.kot_id === kotRefId || x.id === kotRefId)) : null;
                    if (matched && (matched.status === 'SERVED' || matched.status === 'CANCELLED')) {
                        return `KOT already ${matched.status}`;
                    }
                }
            }
        } catch (_) {}
        return null;
    };

    // Priority target grace window (single-shot): if job explicitly targets a specific hub/Cashier/Admin device,
    // wait once up to 4s (clock-skew safe) before a secondary backup device claims it, and cancel timer if consumer stops.
    if (!options.force && !options._deferredOnce && job.targetDeviceId && String(job.targetDeviceId) !== String(workerDeviceId)) {
        const jobAgeMs = jobCreatedAtPre > 0 ? (Date.now() - jobCreatedAtPre) : 0;
        if (jobAgeMs < 4000) {
            _kotJobProcessingSet.delete(jobId);
            const waitMs = Math.min(4100, Math.max(500, 4100 - Math.max(0, jobAgeMs)));
            const timerRef = setTimeout(() => {
                _kotDeferredRetryTimers.delete(timerRef);
                if (!_kotQueueUnsubscribe || _currentKotConsumerShopId !== resolvedShopId) return;
                if (typeof processCloudKotJob === 'function') {
                    processCloudKotJob(job, resolvedShopId, { ...options, _deferredOnce: true }).catch(() => {});
                }
            }, waitMs);
            _kotDeferredRetryTimers.add(timerRef);
            return { success: false, jobId, status: 'deferred_to_target', error: 'Deferred to target printer hub' };
        }
    }

    let claimedRecord = null;
    try {
        claimedRecord = await claimFn(targetDb, resolvedShopId, jobId, workerDeviceId, options);
    } catch (claimErr) {
        // Natural outcome in multi-station race: another station claimed this job
        console.debug(`[CloudKotConsumer] Job ${jobId} claim bypassed:`, claimErr.message);
        setTimeout(() => _kotJobProcessingSet.delete(jobId), 10000);
        return { success: false, jobId, error: claimErr.message };
    }

    if (!claimedRecord) {
        _kotJobProcessingSet.delete(jobId);
        return { success: false, jobId, error: 'Claim returned null record' };
    }
    if (isForbiddenNonKotPayload(claimedRecord)) {
        console.warn(`[CloudKotConsumer] Rejected claimed non-KOT/billing record for job ${jobId}`);
        try { await completeFn(targetDb, resolvedShopId, jobId, false, 'Forbidden non-KOT payload', { ...options, attempts: 99 }); } catch (_) {}
        _kotJobProcessingSet.delete(jobId);
        return { success: false, jobId, status: 'failed', error: 'Forbidden non-KOT payload' };
    }

    const recCreatedRaw = claimedRecord.created_at || claimedRecord.createdAt || jobCreatedAtPre || 0;
    const recCreatedTs = typeof recCreatedRaw === 'number' ? recCreatedRaw : (Date.parse(recCreatedRaw) || 0);
    const skipReason = isStaleOrSettledJob(recCreatedTs, claimedRecord.kotId || job.kotId, claimedRecord.tableNo || claimedRecord.table || job.tableNo);
    if (skipReason) {
        console.info(`[CloudKotConsumer] Skipping job ${jobId}: ${skipReason}`);
        try {
            await completeFn(targetDb, resolvedShopId, jobId, false, skipReason, { ...options, attempts: 99 });
        } catch (_) {}
        setTimeout(() => _kotJobProcessingSet.delete(jobId), 60000);
        return { success: false, jobId, status: 'failed', error: skipReason };
    }

    console.info(`[CloudKotConsumer] Claimed job ${jobId} for table ${claimedRecord.tableNo || job.tableNo}`);
    if (typeof showToast === 'function') {
        showToast(`Auto-Printing KOT for Table ${claimedRecord.tableNo || job.tableNo || '1'} (from Floor Server)...`, 'info');
    }

    // Resolve target kitchen printer slot and paper width (honor singlePrinterMode & ready fallback)
    const isSinglePrinter = Boolean(
        bridge?.routing?.singlePrinterMode ||
        (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' && localStorage.getItem('billnaw_single_printer_mode') === 'true')
    );
    const rawKotSlot = isSinglePrinter ? 'printer1' : (bridge?.routing?.defaultKotPrinter || 'printer2');
    const kotSlot = (rawKotSlot === 'printer1' || rawKotSlot === 'printer2') ? rawKotSlot : 'printer1';
    const fallbackSlot = kotSlot === 'printer2' ? 'printer1' : 'printer2';
    const effectiveFallbackSlot = isSinglePrinter ? null : fallbackSlot;
    const isSlotReady = (slotName) => {
        if (!slotName) return false;
        if (bridge && typeof bridge.isPrinterReady === 'function') {
            return Boolean(bridge.isPrinterReady(slotName));
        }
        const s = bridge?.printers?.[slotName] || window.posPrinters?.[slotName];
        if (!s) return false;
        return Boolean(
            s.status === 'CONNECTED' ||
            s.characteristic ||
            s.device ||
            s.serialPort ||
            (s.transport === 'NETWORK' && s.host) ||
            s.transport === 'SYSTEM_DIALOG'
        );
    };
    const activeSlot = (!isSlotReady(kotSlot) && effectiveFallbackSlot && isSlotReady(effectiveFallbackSlot)) ? effectiveFallbackSlot : kotSlot;
    const slotConfig = bridge?.printers?.[activeSlot] || window.posPrinters?.[activeSlot] || {};
    const paperWidth = slotConfig.paperWidth || '58mm';

    const isDispatchPrinted = (res) => Boolean(
        res &&
        !res.error &&
        res.success !== false &&
        res.data?.printed === true
    );

    let printSuccess = false;
    let printError = null;

    try {
        let bytes = null;
        if (bridge && typeof bridge.generateEscPosCommands === 'function') {
            bytes = bridge.generateEscPosCommands(claimedRecord, paperWidth, { isKot: true });
        }

        if (options.dispatchFn && typeof options.dispatchFn === 'function') {
            const customRes = await options.dispatchFn(activeSlot, bytes, claimedRecord);
            printSuccess = Boolean(customRes && !customRes.error && (customRes.success !== false));
            if (!printSuccess) printError = customRes?.error?.message || customRes?.error || 'Custom dispatch failed';
        } else if (bridge && typeof bridge.dispatchToPrinterSlot === 'function') {
            const activeTransport = slotConfig.transport || '';
            let dispatchRes = await bridge.dispatchToPrinterSlot(activeSlot, bytes, {
                skipBrowserFallback: activeTransport !== 'SYSTEM_DIALOG'
            });
            if (!isDispatchPrinted(dispatchRes) && activeSlot === kotSlot && effectiveFallbackSlot && isSlotReady(effectiveFallbackSlot)) {
                const fbConfig = bridge?.printers?.[effectiveFallbackSlot] || window.posPrinters?.[effectiveFallbackSlot] || {};
                const fbBytes = (typeof bridge.generateEscPosCommands === 'function')
                    ? bridge.generateEscPosCommands(claimedRecord, fbConfig.paperWidth || '58mm', { isKot: true })
                    : bytes;
                dispatchRes = await bridge.dispatchToPrinterSlot(effectiveFallbackSlot, fbBytes, {
                    skipBrowserFallback: fbConfig.transport !== 'SYSTEM_DIALOG'
                });
            }
            printSuccess = isDispatchPrinted(dispatchRes);
            if (printSuccess && dispatchRes?.data?.method === 'BROWSER_DIALOG') {
                populateKotPrintDom({ ...job, ...claimedRecord });
                if (typeof executeHtmlPrint === 'function') {
                    const htmlRes = await executeHtmlPrint('print-kot');
                    if (htmlRes && htmlRes.printed === false) {
                        printSuccess = false;
                        printError = htmlRes.reason === 'TAB_HIDDEN'
                            ? 'Counter tab is hidden — browser print skipped'
                            : (htmlRes.reason || 'Browser print dialog did not run');
                    }
                }
            }
            if (!printSuccess && !printError) {
                printError = dispatchRes?.error?.message || dispatchRes?.error || 'Dispatch returned failure';
            }
        } else {
            // Direct write fallback using characteristic
            const targetChar = window.posPrinters?.[kotSlot]?.characteristic ||
                               window.posPrinters?.printer2?.characteristic ||
                               window.posPrinters?.printer1?.characteristic ||
                               window.printCharacteristic ||
                               (typeof printCharacteristic !== 'undefined' ? printCharacteristic : null);
            if (targetChar) {
                const payloadBytes = bytes || new TextEncoder().encode(`KOT: Table ${claimedRecord.tableNo || 'T1'}\n\n`);
                const CHUNK_SIZE = 100;
                for (let i = 0; i < payloadBytes.length; i += CHUNK_SIZE) {
                    const chunk = payloadBytes.slice(i, i + CHUNK_SIZE);
                    if (typeof targetChar.writeValueWithoutResponse === 'function' && targetChar.properties?.writeWithoutResponse) {
                        await targetChar.writeValueWithoutResponse(chunk);
                    } else if (typeof targetChar.writeValue === 'function') {
                        await targetChar.writeValue(chunk);
                    }
                    await new Promise(r => setTimeout(r, 25));
                }
                printSuccess = true;
            } else {
                printError = "No writable printer characteristic available";
            }
        }
    } catch (err) {
        printSuccess = false;
        printError = err.message || String(err);
        console.error(`[CloudKotConsumer] Physical printing error for job ${jobId}:`, err);
    }

    // Complete job status in Firestore (fenced with workerDeviceId + claimed attempts count)
    let completeRes = null;
    try {
        completeRes = await completeFn(targetDb, resolvedShopId, jobId, printSuccess, printError, {
            ...options,
            workerDeviceId,
            attempts: Number(claimedRecord.attempts || 1)
        });
        if (printSuccess) {
            if (typeof showToast === 'function') {
                showToast(`🖨️ Remote KOT (Table ${claimedRecord.tableNo || ''}) printed at kitchen!`, 'success');
            }
        } else {
            if (typeof showToast === 'function') {
                showToast(`⚠️ Remote KOT print failed: ${printError}`);
            }
        }
    } catch (completeErr) {
        console.error(`[CloudKotConsumer] Failed to update job status for ${jobId}:`, completeErr);
    } finally {
        // Cooldown in cache to prevent immediate re-trigger on local snapshot echo
        setTimeout(() => _kotJobProcessingSet.delete(jobId), 15000);
    }

    return {
        success: printSuccess,
        jobId,
        status: completeRes?.status || (printSuccess ? 'printed' : 'failed'),
        error: printError
    };
}
window.processCloudKotJob = processCloudKotJob;

/**
 * Starts listening to the Firestore print queue for the specified shopId.
 * Idempotent: If already listening to this shopId, no-op.
 * @param {string} shopId
 * @returns {boolean}
 */
function startCloudKotQueueConsumer(shopId) {
    if (!shopId || typeof shopId !== 'string') return false;

    // Idempotency check: Already listening to this shop
    if (_kotQueueUnsubscribe && _currentKotConsumerShopId === shopId) {
        return true;
    }

    // If switching stores, teardown previous listener
    if (_kotQueueUnsubscribe) {
        stopCloudKotQueueConsumer();
    }

    const bridge = window.ThermalPrinterBridge;
    const listenFn = (bridge && typeof bridge.listenPrintQueue === 'function')
        ? bridge.listenPrintQueue.bind(bridge)
        : (typeof window.listenPrintQueue === 'function' ? window.listenPrintQueue : null);

    if (!listenFn) {
        console.warn("[CloudKotConsumer] listenPrintQueue API unavailable.");
        return false;
    }

    const db = (typeof window !== 'undefined' ? (window.firestoreDB || window.firebaseDB) : null) || null;
    _currentKotConsumerShopId = shopId;

    try {
        _kotQueueUnsubscribe = listenFn(db, shopId, async (incomingJobs) => {
            if (_isProcessingKotQueue) return;
            _isProcessingKotQueue = true;
            try {
                const jobs = Array.isArray(incomingJobs) ? incomingJobs : (incomingJobs ? [incomingJobs] : []);
                const queuedJobs = jobs.filter(j => j && j.status === 'queued' && !_kotJobProcessingSet.has(j.id));
                if (queuedJobs.length === 0) return;

                // Process jobs sequentially (FIFO) to prevent hardware write collisions
                for (const job of queuedJobs) {
                    await processCloudKotJob(job, shopId);
                }
            } finally {
                _isProcessingKotQueue = false;
            }
        });

        console.info(`[CloudKotConsumer] Active kitchen queue consumer listening for shop: ${shopId}`);
        return true;
    } catch (err) {
        console.error("[CloudKotConsumer] Failed to start queue consumer:", err);
        _kotQueueUnsubscribe = null;
        _currentKotConsumerShopId = null;
        return false;
    }
}
window.startCloudKotQueueConsumer = startCloudKotQueueConsumer;

/**
 * Stops the active print queue consumer and releases the Firestore snapshot subscription.
 */
const _kotDeferredRetryTimers = new Set();
function stopCloudKotQueueConsumer() {
    _kotDeferredRetryTimers.forEach(t => clearTimeout(t));
    _kotDeferredRetryTimers.clear();
    if (_kotQueueUnsubscribe) {
        try {
            _kotQueueUnsubscribe();
            console.info(`[CloudKotConsumer] Stopped queue consumer for shop: ${_currentKotConsumerShopId}`);
        } catch (e) {
            console.warn("[CloudKotConsumer] Error unsubscribing from queue:", e);
        }
        _kotQueueUnsubscribe = null;
    }
    _currentKotConsumerShopId = null;
    _kotJobProcessingSet.clear();
}
window.stopCloudKotQueueConsumer = stopCloudKotQueueConsumer;

/**
 * Re-evaluates station printer readiness and manages consumer lifecycle.
 */
function evaluateKitchenStationConsumer() {
    const shopId = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                   (typeof shopProfile !== 'undefined' && shopProfile?.id) ||
                   (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_store_code') || localStorage.getItem('storeId')) : null) ||
                   null;

    const isExplicitMasterHub = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_master_print_hub') === 'true');
    const isFloorServerHere = (typeof isFloorServerRole === 'function' && isFloorServerRole());
    const shouldConsume = Boolean(shopId) && (isExplicitMasterHub || (!isFloorServerHere && isKitchenPrinterConnected()));

    if (shouldConsume) {
        startCloudKotQueueConsumer(shopId);
    } else {
        stopCloudKotQueueConsumer();
    }
    publishDevicePrinterCapability();
}
window.evaluateKitchenStationConsumer = evaluateKitchenStationConsumer;

// Auto-evaluate station consumer on initial load or Firebase authentication
if (typeof window !== 'undefined') {
    window.addEventListener('firebaseLoaded', () => {
        if (typeof evaluateKitchenStationConsumer === 'function') {
            evaluateKitchenStationConsumer();
        }
    });
    if (typeof document !== 'undefined') {
        if (document.readyState === 'complete' || document.readyState === 'interactive') {
            setTimeout(() => { if (typeof evaluateKitchenStationConsumer === 'function') evaluateKitchenStationConsumer(); }, 500);
        } else {
            window.addEventListener('DOMContentLoaded', () => {
                setTimeout(() => { if (typeof evaluateKitchenStationConsumer === 'function') evaluateKitchenStationConsumer(); }, 500);
            });
        }
    }
}


let _isKotDispatchInFlight = false;
if (typeof window !== 'undefined') {
    try {
        Object.defineProperty(window, '_isKotDispatchInFlight', {
            get: () => _isKotDispatchInFlight,
            set: (val) => { _isKotDispatchInFlight = Boolean(val); },
            configurable: true
        });
    } catch (_) {
        window._isKotDispatchInFlight = _isKotDispatchInFlight;
    }
}

async function printKitchenTicket() {
    if (_isKotDispatchInFlight) {
        console.warn('[POS KOT] Blocked concurrent KOT dispatch execution');
        return;
    }
    if (typeof window !== 'undefined' && window._isKotDispatchInFlight) {
        console.warn('[POS KOT] Blocked concurrent KOT dispatch execution');
        return;
    }
    if (typeof _isKotDispatchInFlight !== 'undefined') _isKotDispatchInFlight = true;
    if (typeof window !== 'undefined') {
        window._isKotDispatchInFlight = true;
        window._kotDispatchStartedAt = Date.now();
    }

    const btn = document.querySelector('#kotModal .btn-warning'); 
    try {
        let tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[activeTable] : null;
        const currentTableName = (typeof getTableName === 'function') ? getTableName(activeTable) : String(activeTable || 1);

        const delta = (typeof computeKotDelta === 'function')
            ? computeKotDelta(activeTable)
            : { deltaItems: tInfo?.items || [], isAddon: false, hasNewItems: Boolean(tInfo?.items?.length) };

        if (!delta.hasNewItems) {
            if (typeof showToast === 'function') showToast("KOT already sent for all items.", "info");
            const kotModal = document.getElementById('kotModal');
            if (kotModal) kotModal.style.display = 'none';
            return;
        }

        if (btn) {
            btn.disabled = true; 
            btn.innerHTML = (window.posPrinters?.printer2?.characteristic || window.posPrinters?.printer1?.characteristic || printCharacteristic)
                ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px; vertical-align: middle;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg><span>Printing KOT...</span>' 
                : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px; vertical-align: middle;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><span>Generating KOT...</span>';
        }

        const kotNo = (typeof peekNextKotNumber === 'function') ? peekNextKotNumber() : 1;
        const rawDev = (typeof getOrCreateDeviceId === 'function')
            ? getOrCreateDeviceId()
            : (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_device_id') || '') : '');
        const devTag = rawDev ? String(rawDev).replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase() : '';
        const kotId = devTag ? `KOT-${kotNo}-${devTag}` : `KOT-${kotNo}`;
        const kotDisplayNo = `KOT #${kotNo}`;
        const kotHeader = delta.isAddon ? `ADD-ON / RUNNING ORDER - TABLE ${currentTableName} (${kotDisplayNo})` : `KITCHEN ORDER TICKET - TABLE ${currentTableName} (${kotDisplayNo})`;
        const kotItemsToDispatch = (delta && Array.isArray(delta.deltaItems) && delta.deltaItems.length > 0)
            ? delta.deltaItems.map(it => ({ ...it }))
            : (tInfo?.items || []).map(it => ({ ...it }));

        const kotComment = (typeof getKotCommentValue === 'function') ? getKotCommentValue() : '';
        const effectiveKotNote = kotComment || _sanitizeKotNoteText(tablesInfo[activeTable]?.notes || '');
        const newKot = {
            kot_id: kotId,
            kotNumber: kotNo,
            kotNo: kotNo,
            kotDisplayNo: kotDisplayNo,
            isAddon: Boolean(delta.isAddon),
            table_id: currentTableName,
            tableNo: currentTableName,
            notes: effectiveKotNote,
            special_instructions: effectiveKotNote,
            items: kotItemsToDispatch.map(it => ({
                id: it.id,
                name: it.name,
                quantity: it.qty || it.quantity || 1,
                notes: it.notes || '',
                isAddon: Boolean(delta.isAddon)
            })),
            status: 'PENDING',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        };

        // Store deferred commit state WITHOUT pre-stamping kotPrintedMap or billnaw_active_kots before print/relay confirms
        _pendingKotRollbackState = {
            activeTable,
            kotId,
            deferredDispatch: {
                activeTable,
                currentTableName,
                newKot,
                kotNo,
                notes: effectiveKotNote
            }
        };

        let kotSendRes = null;
        try {
            kotSendRes = await _withPrintTimeout(
                sendKotToPrinter(currentTableName, kotItemsToDispatch, { isAddon: delta.isAddon, kotHeader, kotNumber: kotNo, kotNo: kotNo, kotId: kotId, kotDisplayNo: kotDisplayNo, notes: effectiveKotNote, special_instructions: effectiveKotNote }),
                6500,
                'KOT print'
            );
        } catch (kotTimeoutErr) {
            console.warn('[POS KOT] KOT print timed out after 6.5s failsafe:', kotTimeoutErr?.message || kotTimeoutErr);
            kotSendRes = { success: true, savedOnly: true, timedOut: true };
        }
        if (kotSendRes && kotSendRes.prompted) {
            // Keep typed comment intact while #kotRelayFallbackModal is open (do NOT wipe until confirmed or cancelled!)
            const kotModalEl = document.getElementById('kotModal');
            if (kotModalEl) kotModalEl.style.display = 'none';
            return;
        }
        _pendingKotRollbackState = null;

        if (kotSendRes && (kotSendRes.success === false || (kotSendRes.data && (kotSendRes.data.cancelled || kotSendRes.data.failed)))) {
            if (kotSendRes.data && kotSendRes.data.cancelled && typeof showToast === 'function') {
                showToast('KOT print cancelled — items remain pending for next KOT.', 'info');
            }
            closeKotModal();
            return;
        }

        // Confirmed print / dispatch / KDS save: now persist billnaw_active_kots, table notes & stamp qtyKotPrinted
        _commitDispatchedKotState({
            targetTable: activeTable,
            newKot,
            currentTableName,
            notes: effectiveKotNote,
            kotNo
        });
        resetKotCommentBox();

        if (window.kotUIInstance && typeof window.kotUIInstance.handleDispatchKot === 'function') {
            await window.kotUIInstance.handleDispatchKot(currentTableName, newKot.items, effectiveKotNote, newKot);
        } else {
            window.dispatchEvent(new CustomEvent('billnaw:kot-created', { detail: { kot: newKot } }));
            if (typeof playKdsAudioChime === 'function') playKdsAudioChime();
        }

        // Broadcast to multi-terminal mesh
        if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
            const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
            try { posMeshChannel.postMessage({ type: 'KOT_DISPATCHED', storeCode: sc || '', kot: newKot, kotNo: kotNo }); } catch(e) {
                console.warn('[POS KOT] posMeshChannel dispatch warning:', e);
            }
        }

        const kotModal = document.getElementById('kotModal');
        if (kotModal) kotModal.style.display = 'none';
        if (kotSendRes && kotSendRes.queuedToCloud) {
            const viaLabel = kotSendRes.targetRoleLabel || 'Counter Printer';
            showToast(`Table ${currentTableName} KOT${effectiveKotNote ? ' & note' : ''} sent to ${viaLabel}!`, 'success');
        } else if (kotSendRes && kotSendRes.savedOnly) {
            showToast(
                kotSendRes.timedOut
                    ? `Table ${currentTableName} KOT saved to Kitchen/KDS (printer timed out).`
                    : (kotSendRes.relayError
                        ? `Counter printer relay failed — Table ${currentTableName} KOT${effectiveKotNote ? ' & note' : ''} saved to Kitchen/KDS.`
                        : `No printer connected — Table ${currentTableName} KOT${effectiveKotNote ? ' & note' : ''} saved to Kitchen/KDS.`),
                kotSendRes.relayError || kotSendRes.timedOut ? 'warning' : 'info'
            );
        } else {
            showToast(`Table ${currentTableName} KOT sent to Kitchen!`, 'success');
        }
    } catch(e) { 
        console.error(e); 
        showToast("Error processing KOT."); 
    } finally { 
        if (btn) {
            btn.disabled = false; 
            btn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px; vertical-align: middle;"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg><span class="btn-text">Save &amp; Print</span>'; 
        }
        if (typeof _isKotDispatchInFlight !== 'undefined') _isKotDispatchInFlight = false;
        if (typeof window !== 'undefined') {
            window._isKotDispatchInFlight = false;
            window._kotDispatchStartedAt = 0;
            window.dispatchEvent(new CustomEvent('billnaw:kot-dispatched'));
        }
    }
}
window.printKitchenTicket = printKitchenTicket;

function reprintReceipt(orderId) { 
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof canAccessStoreData === 'function' && !canAccessStoreData())) return;
    const order = orderHistory.find(o => o && String(o.id) === String(orderId)); 
    if (!order || !order.rawItems) return showToast("Cannot print old order details."); 
    sendEscPosToPrinter(order); 
}
window.reprintReceipt = reprintReceipt;

// ============================================================
// 🧾 BILL INVOICE PREVIEW MODAL HANDLERS
// ============================================================
let currentInvoiceOrder = null;

function viewOrderInvoiceModal(orderId) {
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof canAccessStoreData === 'function' && !canAccessStoreData())) {
        return;
    }
    const order = orderHistory.find(o => o && String(o.id) === String(orderId));
    if (!order) return showToast("❌ Invoice details not found.");

    currentInvoiceOrder = order;
    const modal = document.getElementById('billInvoiceModal');
    if (!modal) return;

    const isGstActive = (order.gstMode || getStoreGstConfig().mode) !== 'none';
    const invTitle = document.getElementById('invModalTitle');
    if (invTitle) invTitle.innerText = isGstActive ? 'Tax Invoice' : 'Retail Invoice';

    const invDocBadge = document.getElementById('invModalDocTypeBadge');
    if (invDocBadge) invDocBadge.innerText = isGstActive ? 'TAX INVOICE' : 'RETAIL INVOICE';

    // Set business headers
    const invShopLogo = document.getElementById('invModalLogo');
    if (invShopLogo) {
        if (shopProfile.logo) {
            invShopLogo.src = shopProfile.logo;
            invShopLogo.style.display = 'block';
        } else {
            invShopLogo.src = '';
            invShopLogo.style.display = 'none';
        }
    }

    const invShopName = document.getElementById('invModalShopName');
    if (invShopName) invShopName.innerText = shopProfile.name || "billnaw";

    const invShopAddr = document.getElementById('invModalShopAddress');
    if (invShopAddr) {
        invShopAddr.innerText = shopProfile.address || "";
        invShopAddr.style.display = shopProfile.address ? 'block' : 'none';
    }

    const invShopPhone = document.getElementById('invModalShopPhone');
    if (invShopPhone) {
        invShopPhone.innerText = shopProfile.phone ? `Tel: ${shopProfile.phone}` : "";
        invShopPhone.style.display = shopProfile.phone ? 'block' : 'none';
    }

    const invShopFssai = document.getElementById('invModalShopFssai');
    if (invShopFssai) {
        if (shopProfile.fssai) {
            invShopFssai.style.display = 'inline-block';
            invShopFssai.innerText = `FSSAI: ${shopProfile.fssai}`;
        } else {
            invShopFssai.style.display = 'none';
        }
    }

    const invShopGstin = document.getElementById('invModalShopGstin');
    if (invShopGstin) {
        if (isGstActive && shopProfile.gstin) {
            invShopGstin.style.display = 'inline-block';
            invShopGstin.innerText = `GSTIN: ${shopProfile.gstin}`;
        } else {
            invShopGstin.style.display = 'none';
        }
    }

    // Invoice Meta
    const invBillNo = document.getElementById('invModalBillNo');
    if (invBillNo) invBillNo.innerText = `#${order.billNo || order.id}`;

    const invDate = document.getElementById('invModalDate');
    if (invDate) invDate.innerText = order.date || "";

    const invTable = document.getElementById('invModalTable');
    if (invTable) {
        invTable.innerText = order.orderType === 'Takeaway' ? 'Takeaway' : (order.table || 'Table 1');
    }

    const invOrderType = document.getElementById('invModalOrderType');
    if (invOrderType) invOrderType.innerText = order.orderType || 'Dine-In';

    const invPayMode = document.getElementById('invModalPayMode');
    if (invPayMode) invPayMode.innerText = order.paymentMode || 'Cash';

    const invCustomer = document.getElementById('invModalCustomer');
    if (invCustomer) invCustomer.innerText = order.customer || 'Walk-in Guest';

    const invBiller = document.getElementById('invModalBiller');
    if (invBiller) invBiller.innerText = order.biller || 'Cashier';

    // Defensive resolution of item rows for preview
    let itemsToRender = [];
    if (Array.isArray(order.rawItems) && order.rawItems.length > 0 && typeof order.rawItems[0] === 'object') {
        itemsToRender = order.rawItems;
    } else if (Array.isArray(order.items) && order.items.length > 0 && typeof order.items[0] === 'object') {
        itemsToRender = order.items;
    } else if (typeof order.items === 'string' && order.items.trim()) {
        const chunks = order.items.split(',').map(s => s.trim()).filter(Boolean);
        const catalog = (typeof menuItems !== 'undefined' && Array.isArray(menuItems)) ? menuItems : [];
        itemsToRender = chunks.map(c => {
            const m1 = c.match(/^(.*?)\s*\(x(\d+)\)$/i);
            const m2 = c.match(/^(\d+)\s*x\s+(.*)$/i);
            const name = m1 ? m1[1].trim() : (m2 ? m2[2].trim() : c);
            const qty = m1 ? (parseInt(m1[2], 10) || 1) : (m2 ? (parseInt(m2[1], 10) || 1) : 1);
            const matched = catalog.find(m => m && m.name && m.name.toLowerCase() === name.toLowerCase());
            return {
                name,
                qty,
                price: matched ? Number(matched.price || 0) : Number(((Number(order.amount || 0)) / Math.max(1, chunks.length * qty)).toFixed(2))
            };
        });
    }

    // Items table rows
    const itemsTableBody = document.getElementById('invModalItemsBody');
    if (itemsTableBody) {
        let itemsHtml = '';
        if (itemsToRender.length === 0) {
            itemsHtml = '<tr><td colspan="4" style="text-align:center; padding:12px; color:var(--text-muted);">No item details available.</td></tr>';
        } else {
            itemsToRender.forEach(item => {
                const name = (typeof escapeHtml === 'function') ? escapeHtml(item.name || item.item_name || 'Item') : (item.name || 'Item');
                const price = Number(item.price || item.rate || 0);
                const qty = Number(item.qty || item.quantity || 1);
                const itemTotal = price * qty;
                itemsHtml += `
                    <tr>
                        <td style="padding: 10px 8px; border-bottom: 1px solid var(--border); font-size: 13px;">
                            <div style="font-weight: 700; color: var(--text-dark);">${name}</div>
                        </td>
                        <td style="padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: center; font-size: 13px; font-weight: 700;">
                            x${qty}
                        </td>
                        <td style="padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: right; font-size: 13px; font-family: monospace;">
                            ₹ ${price.toFixed(2)}
                        </td>
                        <td style="padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: right; font-size: 13px; font-weight: 700; font-family: monospace;">
                            ₹ ${itemTotal.toFixed(2)}
                        </td>
                    </tr>
                `;
            });
        }
        itemsTableBody.innerHTML = itemsHtml;
    }

    // Calculations & Discounts
    const hasDiscount = Boolean(order.discountAmount && Number(order.discountAmount) > 0);
    const grossSubtotal = order.grossSubtotal !== undefined 
        ? order.grossSubtotal 
        : (itemsToRender.length > 0 ? itemsToRender.reduce((s, i) => s + ((Number(i.price) || 0) * (Number(i.qty) || 1)), 0) : order.amount);
    
    const grossEl = document.getElementById('invModalGrossSubtotal');
    if (grossEl) grossEl.innerText = `₹ ${Number(grossSubtotal).toFixed(2)}`;

    const discountRow = document.getElementById('invModalDiscountRow');
    const discountLabel = document.getElementById('invModalDiscountLabel');
    const discountAmtEl = document.getElementById('invModalDiscountAmt');
    if (discountRow) {
        if (hasDiscount) {
            discountRow.style.display = 'flex';
            const typeStr = order.discount && order.discount.type === 'percent' ? `${order.discount.value}%` : 'Flat';
            const reasonStr = order.discount && order.discount.reason ? ` (${escapeHtml(order.discount.reason)})` : '';
            if (discountLabel) {
                discountLabel.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24"><use href="#icon-tag"></use></svg><span>Discount ${typeStr}${reasonStr}:</span>`;
            }
            if (discountAmtEl) discountAmtEl.innerText = `-₹ ${Number(order.discountAmount).toFixed(2)}`;
        } else {
            discountRow.style.display = 'none';
        }
    }

    const netTaxableRow = document.getElementById('invModalTaxableRow');
    const netTaxableEl = document.getElementById('invModalTaxableAmt');
    if (netTaxableRow && netTaxableEl) {
        if (order.gstMode === 'exclusive' && (order.tax || 0) > 0) {
            netTaxableRow.style.display = 'flex';
            netTaxableEl.innerText = `₹ ${(order.subtotal || (order.amount - order.tax)).toFixed(2)}`;
        } else {
            netTaxableRow.style.display = 'none';
        }
    }

    const taxRow = document.getElementById('invModalTaxRow');
    const taxAmtEl = document.getElementById('invModalTaxAmt');
    if (taxRow && taxAmtEl) {
        if (isGstActive && (order.tax || 0) > 0) {
            taxRow.style.display = 'flex';
            taxAmtEl.innerText = `₹ ${Number(order.tax).toFixed(2)}`;
        } else {
            taxRow.style.display = 'none';
        }
    }

    // Itemized GST breakdown in invoice modal
    const invGstBreakdown = document.getElementById('invModalGstBreakdown');
    if (invGstBreakdown) {
        const effectiveItems = itemsToRender.length > 0 ? itemsToRender : (order.rawItems || []);
        const modalTotals = calculateOrderTotals(effectiveItems, order.discount || (hasDiscount ? { type: 'fixed', value: discountAmount } : null));
        if (isGstActive && modalTotals.gstSummary && Object.keys(modalTotals.gstSummary).length > 0) {
            let breakdownHtml = '<div style="font-weight:700; font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:2px; letter-spacing:0.5px;">Tax Breakdown</div>';
            for (let r in modalTotals.gstSummary) {
                let slab = modalTotals.gstSummary[r];
                let base = Number(slab.base || 0).toFixed(2);
                let half = Number(slab.cgst || (slab.tax / 2)).toFixed(2);
                let halfRate = Number(r) / 2;
                breakdownHtml += `
                    <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
                        <span>Taxable (${r}%):</span>
                        <span style="font-family:monospace; font-weight:600;">₹ ${base}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
                        <span>CGST @ ${halfRate}%:</span>
                        <span style="font-family:monospace;">₹ ${half}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
                        <span>SGST @ ${halfRate}%:</span>
                        <span style="font-family:monospace;">₹ ${half}</span>
                    </div>
                `;
            }
            invGstBreakdown.innerHTML = breakdownHtml;
            invGstBreakdown.style.display = 'flex';
        } else {
            invGstBreakdown.style.display = 'none';
        }
    }

    const grandTotalEl = document.getElementById('invModalGrandTotal');
    if (grandTotalEl) grandTotalEl.innerText = `₹ ${Number(order.amount).toFixed(2)}`;

    // UPI QR Preview inside modal (honors shopProfile.qrMode: 'dynamic' | 'normal')
    const invQrWrap = document.getElementById('invModalQrWrap');
    const invQrCode = document.getElementById('invModalQrCode');
    const invQrCaption = document.getElementById('invModalQrCaption');
    if (invQrWrap && invQrCode) {
        if (shopProfile.showQr && shopProfile.upiId && window.QRCode) {
            invQrCode.innerHTML = '';
            const qrMode = normalizeShopQrMode(shopProfile.qrMode);
            const upiString = buildShopUpiPayUri(shopProfile.upiId, shopProfile.name || 'billnaw', Number(order.amount || 0), qrMode);
            new QRCode(invQrCode, {
                text: upiString,
                width: 117,
                height: 117,
                colorDark: "#2B1C15",
                colorLight: "#FFFFFF",
                correctLevel: QRCode.CorrectLevel.M
            });
            if (invQrCaption) {
                invQrCaption.innerText = qrMode === 'normal'
                    ? `Scan to Pay via UPI (Normal QR • ${shopProfile.upiId})`
                    : `Scan to Pay ₹ ${Number(order.amount || 0).toFixed(2)} via UPI (${shopProfile.upiId})`;
            }
            invQrWrap.style.display = 'block';
        } else {
            invQrWrap.style.display = 'none';
        }
    }

    // Set action buttons (WhatsApp, Print, Edit, Void)
    const waBtn = document.getElementById('invModalWhatsappBtn');
    if (waBtn) {
        waBtn.onclick = (ev) => {
            shareOrderBillWhatsApp(order.id, ev);
        };
    }
    const printBtn = document.getElementById('invModalPrintBtn');
    if (printBtn) {
        printBtn.onclick = () => {
            sendEscPosToPrinter(order);
        };
    }
    const editBtn = document.getElementById('invModalEditBtn');
    if (editBtn) {
        editBtn.onclick = () => {
            closeOrderInvoiceModal();
            if (typeof openEditOrderModal === 'function') openEditOrderModal(order.id);
        };
    }
    const voidBtn = document.getElementById('invModalVoidBtn');
    if (voidBtn) {
        voidBtn.onclick = () => {
            closeOrderInvoiceModal();
            if (typeof voidTransaction === 'function') voidTransaction(order.id);
        };
    }

    modal.style.display = 'flex';
}
window.viewOrderInvoiceModal = viewOrderInvoiceModal;

function closeOrderInvoiceModal() {
    const modal = document.getElementById('billInvoiceModal');
    if (modal) modal.style.display = 'none';
}
window.closeOrderInvoiceModal = closeOrderInvoiceModal;

// ============================================================================
// WHATSAPP BILL SHARE ENGINE (Reports Total Orders, Invoice Modal & Checkout)
// ============================================================================

function extractNormalizedPhone(raw) {
    if (raw === undefined || raw === null) return '';
    const str = String(raw).trim();
    if (!str) return '';
    // Reject prose containing multiple short separated numbers (e.g. "Flat 12 Block 34 Pin 567890")
    // and ignore unprefixed 1-3 digit tokens like "Table 12 9876543210" while supporting +CC / 91 prefixes
    const cleanedForScan = str.replace(/\(\s*\d{1,4}\s*\)/g, ' ');
    const phoneMatch = cleanedForScan.match(/(?:^|[\s,:;(])((?:\+\d{1,3}|91)[\s-]?)?(0?\d{10}|\d{5}[\s-]\d{5}|\d{3,4}[\s-]\d{3}[\s-]\d{4})(?=$|[\s,;)])/);
    if (!phoneMatch) return '';
    const candidate = (phoneMatch[1] || '') + (phoneMatch[2] || '');
    let digits = candidate.replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('0')) {
        digits = digits.slice(1);
    }
    if (digits.length < 10 || digits.length > 15) return '';
    if (typeof formatWhatsAppPhone === 'function') {
        const formatted = String(formatWhatsAppPhone(digits) || '').replace(/\D/g, '');
        if (formatted.length >= 10 && formatted.length <= 15) return formatted;
    }
    return digits.length === 10 ? `91${digits}` : digits;
}
window.extractNormalizedPhone = extractNormalizedPhone;

function resolveOrderCustomerPhone(order) {
    if (!order || typeof order !== 'object') return '';
    const direct = extractNormalizedPhone(order.customerPhone || order.phone || '');
    if (direct) return direct;

    const pool = (typeof customersList !== 'undefined' && Array.isArray(customersList))
        ? customersList
        : (Array.isArray(window.customersList) ? window.customersList : []);

    if (order.customerId !== undefined && order.customerId !== null && String(order.customerId).trim() !== '') {
        const byId = pool.find(c => c && String(c.id) === String(order.customerId));
        if (byId && byId.phone) {
            const p = extractNormalizedPhone(byId.phone);
            if (p) return p;
        }
    }
    if (order.customer && typeof order.customer === 'string') {
        const embedded = extractNormalizedPhone(order.customer);
        if (embedded) return embedded;
        const normName = order.customer.trim().toLowerCase();
        const byName = pool.find(c => c && c.name && String(c.name).trim().toLowerCase() === normName && c.phone);
        if (byName) {
            const p = extractNormalizedPhone(byName.phone);
            if (p) return p;
        }
    }
    return '';
}
window.resolveOrderCustomerPhone = resolveOrderCustomerPhone;

function _sanitizeWhatsAppLine(val) {
    return String(val ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[*_~`]/g, '')
        .trim();
}

function formatOrderBillWhatsAppText(order) {
    if (!order || typeof order !== 'object') return '';
    const profile = (typeof shopProfile !== 'undefined' && shopProfile) ? shopProfile : (window.shopProfile || {});
    const shopName = _sanitizeWhatsAppLine(profile.name || profile.shopName || 'Billnaw POS') || 'Billnaw POS';
    const lines = [`*${shopName}*`];
    if (profile.address) lines.push(_sanitizeWhatsAppLine(profile.address));
    if (profile.phone) lines.push(`Phone: ${_sanitizeWhatsAppLine(profile.phone)}`);
    if (profile.gstin) lines.push(`GSTIN: ${_sanitizeWhatsAppLine(profile.gstin)}`);
    if (profile.fssai) lines.push(`FSSAI: ${_sanitizeWhatsAppLine(profile.fssai)}`);

    lines.push('------------------------');
    lines.push(`*Bill #${_sanitizeWhatsAppLine(order.billNo || order.id || '-')}*`);
    if (order.date) lines.push(`Date: ${_sanitizeWhatsAppLine(order.date)}`);
    const tbl = _sanitizeWhatsAppLine(order.table || order.orderType || 'Dine-In');
    const pMode = _sanitizeWhatsAppLine(order.paymentMode || 'Cash');
    lines.push(`Order: ${tbl} | Mode: ${pMode}`);
    if (order.customer) lines.push(`Customer: ${_sanitizeWhatsAppLine(order.customer)}`);
    lines.push('------------------------');

    const structuredItems = Array.isArray(order.rawItems) && order.rawItems.length > 0
        ? order.rawItems
        : (Array.isArray(order.items) ? order.items : []);

    if (structuredItems.length > 0) {
        structuredItems.forEach((it) => {
            if (!it || typeof it !== 'object') return;
            const qty = Number(it.qty ?? it.quantity ?? 1) || 1;
            const rate = Number(it.rate ?? it.price ?? it.unitPrice ?? 0) || 0;
            const itemName = _sanitizeWhatsAppLine(it.name || it.item_name || it.menuItemName || 'Item') || 'Item';
            const lineTotal = (qty * rate).toFixed(2);
            lines.push(`• ${qty}x ${itemName} — Rs.${lineTotal}`);
        });
    } else if (typeof order.items === 'string' && order.items.trim()) {
        lines.push(_sanitizeWhatsAppLine(order.items));
    }

    lines.push('------------------------');
    const gross = Number(order.grossSubtotal);
    const disc = Number(order.discountAmount || 0);
    const tax = Number(order.tax || 0);
    const grand = Number(order.amount || 0);
    const gstModeNorm = String(order.gstMode || profile.gstMode || '').trim().toLowerCase();

    if (Number.isFinite(gross) && gross > 0 && (disc > 0 || (tax > 0 && gstModeNorm === 'exclusive'))) {
        lines.push(`Subtotal: Rs.${gross.toFixed(2)}`);
    }
    if (Number.isFinite(disc) && disc > 0) {
        lines.push(`Discount: -Rs.${disc.toFixed(2)}`);
    }
    if (Number.isFinite(tax) && tax > 0) {
        lines.push(gstModeNorm === 'inclusive' ? `Includes GST: Rs.${tax.toFixed(2)}` : `GST: Rs.${tax.toFixed(2)}`);
    }
    lines.push(`*Grand Total: Rs.${(Number.isFinite(grand) ? grand : 0).toFixed(2)}*`);

    if (pMode.toLowerCase() === 'khata' && profile.upiId) {
        lines.push(`UPI Pay ID: ${_sanitizeWhatsAppLine(profile.upiId)}`);
    }
    lines.push('');
    lines.push('Thank you, visit again!');
    return lines.join('\n');
}
window.formatOrderBillWhatsAppText = formatOrderBillWhatsAppText;

function _showWhatsAppFallbackToast(waUrl, billNo) {
    try {
        if (typeof waUrl === 'string' && waUrl.startsWith('https://wa.me/')) {
            let host = document.getElementById('waFallbackToastHost');
            if (!host && document.body && typeof document.body.appendChild === 'function') {
                host = document.createElement('div');
                host.id = 'waFallbackToastHost';
                host.style.cssText = 'position:fixed;bottom:84px;left:50%;transform:translateX(-50%);z-index:1000065;display:flex;flex-direction:column;gap:8px;max-width:92%;pointer-events:none;';
                document.body.appendChild(host);
            }
            const targetContainer = host || document.getElementById('toast-container');
            if (targetContainer && typeof targetContainer.appendChild === 'function') {
                const link = document.createElement('a');
                link.href = waUrl;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.className = 'wa-fallback-toast-link';
                link.style.pointerEvents = 'auto';
                link.textContent = `Tap to open WhatsApp for Bill #${billNo || ''}`.trim();
                link.onclick = () => {
                    try {
                        if (typeof window !== 'undefined') window._waExternalSharePendingAt = Date.now();
                    } catch (_) {}
                    setTimeout(() => { try { link.remove(); } catch (_) {} }, 300);
                };
                targetContainer.appendChild(link);
                setTimeout(() => { try { link.remove(); } catch (_) {} }, 12000);
                return;
            }
        }
    } catch (_) {}
    if (typeof showToast === 'function') {
        showToast(`WhatsApp popup blocked for Bill #${billNo || ''}. Tap WhatsApp in Reports to send.`, 'info');
    }
}

function openWhatsAppBillLink(phone, billText, billNo) {
    const cleanPhone = phone ? extractNormalizedPhone(phone) : '';
    const safeText = String(billText || '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
    let encoded = '';
    try {
        encoded = encodeURIComponent(safeText);
    } catch (_) {
        encoded = encodeURIComponent(`Bill #${billNo || ''}`);
    }
    const waUrl = cleanPhone
        ? `https://wa.me/${cleanPhone}?text=${encoded}`
        : `https://wa.me/?text=${encoded}`;

    // Release active input focus & any leftover print body class BEFORE switching apps to WhatsApp
    // so mobile WebViews/PWAs never freeze or keep keyboard/focus trapped upon return.
    try {
        if (typeof document !== 'undefined') {
            if (document.activeElement && typeof document.activeElement.blur === 'function') {
                document.activeElement.blur();
            }
            if (document.body && document.body.classList) {
                document.body.classList.remove('printing-kot', 'printing');
            }
        }
        if (typeof window !== 'undefined') {
            window._waExternalSharePendingAt = Date.now();
        }
    } catch (_) {}

    let opened = null;
    try {
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
            // Do not pass 'noopener' in windowFeatures (spec forces null return even when unblocked);
            // instead null out opened.opener immediately for security + accurate popup-blocker detection.
            opened = window.open(waUrl, '_blank');
            if (opened) {
                try { opened.opener = null; } catch (_) {}
            }
        }
    } catch (_) {
        opened = null;
    }

    if (!opened) {
        _showWhatsAppFallbackToast(waUrl, billNo);
    }
    return { waUrl, opened: Boolean(opened) };
}
window.openWhatsAppBillLink = openWhatsAppBillLink;

function openWaBillPhoneModal(order) {
    if (!order) return;
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof canAccessStoreData === 'function' && !canAccessStoreData())) {
        return;
    }
    const modal = document.getElementById('waBillPhoneModal');
    const idInput = document.getElementById('waBillOrderId');
    const subtitle = document.getElementById('waBillModalSubtitle');
    const phoneInput = document.getElementById('waBillPhoneInput');
    if (idInput) idInput.value = String(order.id);
    if (subtitle) {
        const custPart = order.customer ? ` (${order.customer})` : '';
        subtitle.innerText = `Bill #${order.billNo || order.id}${custPart} • ₹ ${Number(order.amount || 0).toFixed(2)}`;
    }
    if (phoneInput) {
        phoneInput.value = '';
    }
    if (modal) {
        modal.style.display = 'flex';
        setTimeout(() => {
            try { if (phoneInput) phoneInput.focus(); } catch (_) {}
        }, 50);
    }
}
window.openWaBillPhoneModal = openWaBillPhoneModal;

function closeWaBillPhoneModal() {
    const phoneInput = document.getElementById('waBillPhoneInput');
    if (phoneInput && typeof phoneInput.blur === 'function') {
        try { phoneInput.blur(); } catch (_) {}
    }
    const modal = document.getElementById('waBillPhoneModal');
    if (modal) modal.style.display = 'none';
}
window.closeWaBillPhoneModal = closeWaBillPhoneModal;

function _recordOrderWhatsAppShare(order, newPhone) {
    if (!order || typeof order !== 'object') return;
    if (typeof isOrderVoided === 'function' && isOrderVoided(order)) return;
    if (newPhone) {
        order.customerPhone = newPhone;
    }
    order.whatsappSharedAt = Date.now();
    order.whatsappShareCount = (Number(order.whatsappShareCount) || 0) + 1;
    if (typeof saveToLocal === 'function') {
        try { saveToLocal(); } catch (_) {}
    }
    if (typeof persistHistoryFirebase === 'function') {
        try { persistHistoryFirebase(order); } catch (_) {}
    }
    if (typeof renderOrdersLogModalCards === 'function') {
        const logModal = document.getElementById('ordersLogModal');
        if (logModal && logModal.style.display !== 'none') {
            try { renderOrdersLogModalCards(); } catch (_) {}
        }
    }
}

function submitWaBillPhoneModal(skipNumber = false) {
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof canAccessStoreData === 'function' && !canAccessStoreData())) {
        closeWaBillPhoneModal();
        return;
    }
    const orderIdVal = document.getElementById('waBillOrderId')?.value || '';
    const historyPool = (typeof orderHistory !== 'undefined' && Array.isArray(orderHistory))
        ? orderHistory
        : (Array.isArray(window.orderHistory) ? window.orderHistory : []);
    const order = historyPool.find(o => o && String(o.id) === String(orderIdVal));
    if (!order) {
        closeWaBillPhoneModal();
        if (typeof showToast === 'function') showToast('Bill not found.', 'warning');
        return;
    }
    if (typeof isOrderVoided === 'function' && isOrderVoided(order)) {
        closeWaBillPhoneModal();
        if (typeof showToast === 'function') showToast('Cannot share a voided bill on WhatsApp.', 'warning');
        return;
    }

    if (skipNumber) {
        closeWaBillPhoneModal();
        const billText = formatOrderBillWhatsAppText(order);
        openWhatsAppBillLink('', billText, order.billNo || order.id);
        return;
    }

    const phoneInput = document.getElementById('waBillPhoneInput');
    const rawVal = phoneInput ? phoneInput.value.trim() : '';
    const normalized = extractNormalizedPhone(rawVal);
    if (!normalized) {
        if (typeof showToast === 'function') showToast('Please enter a valid 10-digit WhatsApp number.', 'warning');
        if (phoneInput) phoneInput.focus();
        return;
    }

    closeWaBillPhoneModal();
    _recordOrderWhatsAppShare(order, normalized);
    const billText = formatOrderBillWhatsAppText(order);
    openWhatsAppBillLink(normalized, billText, order.billNo || order.id);
}
window.submitWaBillPhoneModal = submitWaBillPhoneModal;

function shareOrderBillWhatsApp(orderId, event) {
    if (event && typeof event.stopPropagation === 'function') {
        event.stopPropagation();
    }
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof canAccessStoreData === 'function' && !canAccessStoreData())) {
        return;
    }
    const historyPool = (typeof orderHistory !== 'undefined' && Array.isArray(orderHistory))
        ? orderHistory
        : (Array.isArray(window.orderHistory) ? window.orderHistory : []);
    const order = historyPool.find(o => o && String(o.id) === String(orderId));
    if (!order) {
        if (typeof showToast === 'function') showToast('Invoice not found.', 'warning');
        return;
    }
    if (typeof isOrderVoided === 'function' && isOrderVoided(order)) {
        if (typeof showToast === 'function') showToast('Cannot share a voided bill on WhatsApp.', 'warning');
        return;
    }

    const phone = resolveOrderCustomerPhone(order);
    if (!phone) {
        openWaBillPhoneModal(order);
        return;
    }

    _recordOrderWhatsAppShare(order, phone !== order.customerPhone ? phone : '');
    const billText = formatOrderBillWhatsAppText(order);
    openWhatsAppBillLink(phone, billText, order.billNo || order.id);
}
window.shareOrderBillWhatsApp = shareOrderBillWhatsApp;

function printCurrentInvoiceModal() {
    if (currentInvoiceOrder) {
        sendEscPosToPrinter(currentInvoiceOrder);
    }
}
window.printCurrentInvoiceModal = printCurrentInvoiceModal;

function testThermalPrinter() { 
    const dummyOrder = { 
        billNo: 'TEST-999', 
        date: new Date().toLocaleString(), 
        orderType: 'Dine-In', 
        paymentMode: 'Cash', 
        amount: 270, 
        rawItems: [ 
            { name: "Standard Espresso", qty: 1, price: 80, gstRate: 5 }, 
            { name: "Water Bottle", qty: 2, price: 20, gstRate: 0 } 
        ] 
    }; 
    sendEscPosToPrinter(dummyOrder); 
}
window.testThermalPrinter = testThermalPrinter;

function markBilled(tableId) {
    if (typeof canManageTableStatus === 'function' && !canManageTableStatus()) {
        if (typeof showToast === 'function') showToast("Access Denied: Only Cashier or Admin can update table status");
        return;
    }
    const t = tableId || activeTable;
    let tInfo = tablesInfo[t];
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) return (typeof showToast === 'function' ? showToast("Table empty!") : null);
    tInfo.status = 'billed';
    tInfo.updatedAt = new Date().toISOString();
    if (typeof broadcastTableDelta === 'function') {
        broadcastTableDelta(t, tInfo);
    } else {
        persistTables();
    }
    syncTableUI();
    if (typeof showToast === 'function') showToast(`Table ${t} marked as Billed`);
}
window.markBilled = markBilled;

function renderLowStockNotifications() {
    const listEl = document.getElementById('lowStockAlertsList');
    const badgeEl = document.getElementById('topbarNotificationBadge');
    let alertCount = 0;
    let alertsHtml = '';

    // 1. Raw Materials Low Stock
    const rawMaterials = window.rawMaterials || (window.CULINARY_INVENTORY_ENGINE && window.CULINARY_INVENTORY_ENGINE.rawMaterials) || [];
    if (Array.isArray(rawMaterials)) {
        rawMaterials.forEach(rm => {
            const current = Number(rm.current_stock ?? rm.currentStock ?? 0);
            const min = Number(rm.min_threshold ?? rm.minStock ?? 5);
            if (current <= min) {
                alertCount++;
                alertsHtml += `
                    <div style="display: flex; align-items: center; justify-content: space-between; background: #FEF2F2; border: 1px solid #FECACA; padding: 10px 12px; border-radius: 10px;">
                        <div>
                            <div style="font-size: 13px; font-weight: 700; color: #991B1B;">⚠️ ${rm.name || rm.material_id}</div>
                            <div style="font-size: 11px; color: #B91C1C;">Stock: ${current} ${rm.consumption_unit || rm.unit || 'units'} (Min: ${min})</div>
                        </div>
                        <button type="button" class="btn btn-outline" style="font-size: 11px; padding: 4px 8px; border-radius: 6px; font-weight: 700; background: #FFFFFF; color: #991B1B; border-color: #FECACA;" onclick="if(window.openRestockModal) window.openRestockModal('${rm.material_id || rm.id}')">Restock</button>
                    </div>
                `;
            }
        });
    }

    // 2. Menu Items Low Stock
    const items = window.menuItems || [];
    if (Array.isArray(items)) {
        items.forEach(item => {
            const lowStockQty = (typeof window._getMenuStockQty === 'function') ? window._getMenuStockQty(item) : Math.max(0, Number.isFinite(Number((item.stockQty !== undefined && item.stockQty !== null && !(typeof item.stockQty === 'string' && item.stockQty.trim() === '')) ? item.stockQty : item.stock)) ? Number((item.stockQty !== undefined && item.stockQty !== null && !(typeof item.stockQty === 'string' && item.stockQty.trim() === '')) ? item.stockQty : item.stock) : 0);
            if (item.trackStock && lowStockQty <= 3) {
                alertCount++;
                alertsHtml += `
                    <div style="display: flex; align-items: center; justify-content: space-between; background: #FFFBEB; border: 1px solid #FDE68A; padding: 10px 12px; border-radius: 10px;">
                        <div>
                            <div style="font-size: 13px; font-weight: 700; color: #92400E;">📦 ${item.name}</div>
                            <div style="font-size: 11px; color: #B45309;">Only ${lowStockQty} left in stock</div>
                        </div>
                    </div>
                `;
            }
        });
    }

    if (listEl) {
        listEl.innerHTML = alertsHtml || '<div style="font-size: 13px; color: var(--text-muted); padding: 12px; text-align: center; background: var(--bg); border-radius: 10px;">All stock levels optimal ✅</div>';
    }

    // 3. Unpaid Table Alerts (>15 mins)
    const unpaidListEl = document.getElementById('unpaidTableAlertsList');
    let unpaidHtml = '';
    const now = Date.now();
    const currentTables = window.tablesInfo || {};
    for (let t = 1; t <= 12; t++) {
        const table = currentTables[t];
        const startTime = table ? (table.occupiedSince || table.savedTime) : null;
        if (table && table.status === 'occupied' && startTime) {
            const elapsedMins = Math.floor((now - startTime) / 60000);
            if (elapsedMins >= 15) {
                alertCount++;
                unpaidHtml += `
                    <div style="display: flex; align-items: center; justify-content: space-between; background: #EFF6FF; border: 1px solid #BFDBFE; padding: 10px 12px; border-radius: 10px;">
                        <div>
                            <div style="font-size: 13px; font-weight: 700; color: #1E40AF;">🪑 Table ${t} (${elapsedMins}m)</div>
                            <div style="font-size: 11px; color: #3B82F6;">Occupied since ${new Date(startTime).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</div>
                        </div>
                        <button type="button" class="btn btn-outline" style="font-size: 11px; padding: 4px 8px; border-radius: 6px; font-weight: 700; background: #FFFFFF; color: #1E40AF; border-color: #BFDBFE;" onclick="selectTable(${t}); toggleNotificationDrawer(false);">View</button>
                    </div>
                `;
            }
        }
    }
    if (unpaidListEl) {
        unpaidListEl.innerHTML = unpaidHtml || '<div style="font-size: 13px; color: var(--text-muted); padding: 12px; text-align: center; background: var(--bg); border-radius: 10px;">No unpaid table alerts</div>';
    }

    if (badgeEl) {
        badgeEl.innerText = alertCount;
        badgeEl.style.display = alertCount > 0 ? 'inline-flex' : 'none';
    }
}
window.renderLowStockNotifications = renderLowStockNotifications;

function toggleNotificationDrawer(openState) {
    const drawer = document.getElementById('bellNotificationDrawer') || document.getElementById('notificationDrawer');
    const overlay = document.getElementById('notificationDrawerOverlay');
    const isOpen = drawer ? (drawer.classList.contains('open') || drawer.style.display === 'block') : false;
    const shouldOpen = typeof openState === 'boolean' ? openState : !isOpen;
    if (drawer) {
        if (shouldOpen) {
            renderLowStockNotifications();
            drawer.style.display = 'block';
            drawer.classList.add('open');
        } else {
            drawer.style.display = 'none';
            drawer.classList.remove('open');
        }
    }
    if (overlay) {
        if (shouldOpen) {
            overlay.style.display = 'block';
            overlay.classList.add('show');
        } else {
            overlay.style.display = 'none';
            overlay.classList.remove('show');
        }
    }
}
window.toggleNotificationDrawer = toggleNotificationDrawer;
window.closeNotificationDrawer = () => toggleNotificationDrawer(false);

// ============================================================================
// POS Catalog Tiles, Item Cards & Search Filtering with Lazy Loading & Fallbacks
// ============================================================================

/**
 * Render a single POS catalog tile / item card with lazy loading and instant SVG onerror fallback.
 */
function renderCatalogTile(item) {
    if (!item) return '';
    const thumbSrc = item.image || item.image_url || (typeof getGourmetFoodImage === 'function' ? getGourmetFoodImage(item.name, item.category) : (typeof generateFallbackImage === 'function' ? generateFallbackImage(item.name, item.category) : 'assets/default-food.png'));
    const fallbackSrc = typeof generateFallbackImage === 'function' ? generateFallbackImage(item.name, item.category || '') : 'assets/default-food.png';
    const popularBadge = item.badge ? `<div class="badge-popular">${escapeHtml(item.badge)}</div>` : '';
    const tileStockQty = (typeof window._getMenuStockQty === 'function') ? window._getMenuStockQty(item) : Math.max(0, Number.isFinite(Number((item.stockQty !== undefined && item.stockQty !== null && !(typeof item.stockQty === 'string' && item.stockQty.trim() === '')) ? item.stockQty : item.stock)) ? Number((item.stockQty !== undefined && item.stockQty !== null && !(typeof item.stockQty === 'string' && item.stockQty.trim() === '')) ? item.stockQty : item.stock) : 0);
    const stockBadge = item.trackStock && tileStockQty <= 5 && tileStockQty > 0 
        ? `<div class="stock-badge low">${tileStockQty} left</div>` 
        : (item.trackStock && tileStockQty > 5 ? `<div class="stock-badge">${tileStockQty} left</div>` : '');

    const safeItemJsArg = JSON.stringify(item.id).replace(/"/g, '&quot;');
    const safeThumbAttr = escapeHtml(String(thumbSrc || ''));
    const safeFallbackAttr = escapeHtml(String(fallbackSrc || ''));
    return `
    <div class="menu-card clean-item-card" onclick="addToCart(${safeItemJsArg}, event)">
        <div class="card-img-wrapper">
            <img src="${safeThumbAttr}" class="card-img" alt="${escapeHtml(item.name)}" loading="lazy" data-fallback-src="${safeFallbackAttr}" onerror="this.onerror=null; this.src=this.dataset.fallbackSrc || 'assets/default-food.png';">
            ${popularBadge}
            ${stockBadge}
        </div>
        <div class="card-content">
            <div class="card-top-row">
                <span class="cat-label">${escapeHtml(item.category || 'General')}</span>
                ${item.trackStock && tileStockQty > 0 ? `<span class="stock-pill">+${tileStockQty}pc</span>` : ''}
            </div>
            <div class="name">${escapeHtml(item.name)}</div>
            <div class="card-bottom-row">
                <div class="card-price-col">
                    <span class="price">₹ ${Number(item.price) || 0}</span>
                </div>
            </div>
        </div>
    </div>`;
}
window.renderCatalogTile = renderCatalogTile;

/**
 * Filter POS catalog items by search term and category.
 */
function filterPosCatalogItems(searchTerm, category = 'All') {
    const term = (searchTerm || '').toLowerCase().trim();
    const items = (Array.isArray(window.menuItems) ? window.menuItems : []).filter(i => !i.is_template && i.source !== 'template' && i.is_active !== false);
    return items.filter(item => {
        const matchesCat = category === 'All' || item.category === category;
        const matchesSearch = !term || (item.name && item.name.toLowerCase().includes(term)) || (item.category && item.category.toLowerCase().includes(term));
        return matchesCat && matchesSearch;
    });
}
window.filterPosCatalogItems = filterPosCatalogItems;

/**
 * Render live search suggestions with dish thumbnails and instant fallbacks.
 */
function renderPosSearchSuggestions(query, targetElementId = 'posSearchSuggestions') {
    const container = typeof targetElementId === 'string' ? document.getElementById(targetElementId) : targetElementId;
    if (!container) return;
    const term = (query || '').toLowerCase().trim();
    if (!term) {
        container.innerHTML = '';
        container.style.display = 'none';
        return;
    }
    const matches = filterPosCatalogItems(term).slice(0, 6);
    if (matches.length === 0) {
        container.innerHTML = '<div style="padding: 10px 14px; font-size: 12px; color: var(--text-muted);">No matching dishes found.</div>';
        container.style.display = 'block';
        return;
    }
    const safeTargetIdJs = (typeof targetElementId === 'string') ? JSON.stringify(targetElementId).replace(/"/g, '&quot;') : '""';
    container.innerHTML = matches.map(item => {
        const thumbSrc = item.image || item.image_url || (typeof generateFallbackImage === 'function' ? generateFallbackImage(item.name, item.category) : 'assets/default-food.png');
        const fallbackSrc = typeof generateFallbackImage === 'function' ? generateFallbackImage(item.name, item.category || '') : 'assets/default-food.png';
        const safeIdJs = JSON.stringify(item.id).replace(/"/g, '&quot;');
        const safeThumb = escapeHtml(String(thumbSrc || ''));
        const safeFallback = escapeHtml(String(fallbackSrc || ''));
        return `<div class="pos-search-suggestion-item" onclick="addToCart(${safeIdJs}, event); if(${safeTargetIdJs} && document.getElementById(${safeTargetIdJs})) document.getElementById(${safeTargetIdJs}).style.display='none';" style="display: flex; align-items: center; gap: 10px; padding: 8px 12px; cursor: pointer; border-bottom: 1px solid var(--border-subtle);">
            <img src="${safeThumb}" class="suggestion-thumb" alt="${escapeHtml(item.name)}" loading="lazy" data-fallback-src="${safeFallback}" onerror="this.onerror=null; this.src=this.dataset.fallbackSrc || 'assets/default-food.png';" style="width: 32px; height: 32px; border-radius: 6px; object-fit: cover; flex-shrink: 0;">
            <div style="flex: 1; min-width: 0;">
                <div style="font-size: 13px; font-weight: 700; color: var(--text-dark); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(item.name)}</div>
                <div style="font-size: 11px; color: var(--text-muted);">${escapeHtml(item.category || '')}</div>
            </div>
            <div style="font-size: 13px; font-weight: 800; color: #143832;">₹ ${Number(item.price) || 0}</div>
        </div>`;
    }).join('');
    container.style.display = 'block';
}
window.renderPosSearchSuggestions = renderPosSearchSuggestions;
