// ============================================================
// 📊 JS/DASHBOARD.JS - Analytics, Chart Engine, Expenses & Reports
// ============================================================

let currentDashboardRange = 'today';
let currentDashboardMetric = 'all';

function _blockCashierDashboardAction(msg = 'Cashiers have read-only Today Shift Summary access.') {
    if (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode()) {
        if (typeof showToast === 'function') showToast(msg, 'error');
        return true;
    }
    return false;
}

function addExpense() {
    if (_blockCashierDashboardAction('Permission denied: Cashiers cannot manage expenses.')) return;
    const nameEl = document.getElementById('quickExpenseNameInput') || document.getElementById('expenseName'); 
    const costEl = document.getElementById('quickExpenseCostInput') || document.getElementById('expenseCost'); 
    if (!nameEl || !costEl) {
        if (typeof openQuickExpenseModal === 'function') openQuickExpenseModal();
        return;
    }
    const name = nameEl.value ? nameEl.value.trim() : ''; 
    const cost = parseFloat(costEl.value); 
    if (name && !isNaN(cost) && cost > 0) { 
        const bName = (typeof currentStaff !== 'undefined' && currentStaff?.name) ? currentStaff.name : 'Admin';
        const bId = (typeof currentStaff !== 'undefined' && currentStaff?.id) ? currentStaff.id : 1;
        const bRole = (typeof currentStaff !== 'undefined' && currentStaff?.role) ? currentStaff.role : 'Admin';

        const newExpense = { 
            id: Date.now(), 
            date: new Date().toLocaleDateString(), 
            filterDate: (typeof getLocalISODate === 'function') ? getLocalISODate() : '', 
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), 
            name: name, 
            cost: cost,
            biller: bName,
            billerId: bId,
            billerName: bName,
            billerRole: bRole
        };
        dailyExpenses.unshift(newExpense); 
        if (typeof persistExpensesFirebase === 'function') persistExpensesFirebase(newExpense); 
        if (typeof saveToLocal === 'function') saveToLocal(); 
        nameEl.value = ''; 
        costEl.value = ''; 
        renderExpensesUI(); 
        if (typeof renderDashboardAnalytics === 'function') renderDashboardAnalytics();
        showToast("Expense recorded."); 
    } else { 
        showToast("Please enter Item Name and Cost."); 
    }
}
window.addExpense = addExpense;

function editExpense(id) { 
    if (_blockCashierDashboardAction('Permission denied: Cashiers cannot manage expenses.')) return;
    const exp = dailyExpenses.find(e => e.id === id); 
    if (!exp) return;
    const modal = document.getElementById('quickExpenseModal');
    if (modal) {
        const editId = document.getElementById('quickExpenseEditId');
        const nameInput = document.getElementById('quickExpenseNameInput') || document.getElementById('quickExpenseName');
        const costInput = document.getElementById('quickExpenseCostInput') || document.getElementById('quickExpenseCost');
        const title = document.getElementById('quickExpenseModalTitle');
        if (editId) editId.value = exp.id;
        if (nameInput) nameInput.value = exp.name || '';
        if (costInput) costInput.value = exp.cost || '';
        if (title) title.innerText = 'Edit Expense';
        modal.style.display = 'flex';
        modal.setAttribute('aria-hidden', 'false');
        setTimeout(() => nameInput?.focus(), 50);
        return;
    }
    const nameEl = document.getElementById('expenseName');
    const costEl = document.getElementById('expenseCost');
    if (nameEl) nameEl.value = exp.name;
    if (costEl) costEl.value = exp.cost;
}
window.editExpense = editExpense;

function deleteExpense(id) { 
    if (_blockCashierDashboardAction('Permission denied: Cashiers cannot manage expenses.')) return;
    if(confirm("Delete this expense?")) { 
        dailyExpenses = dailyExpenses.filter(e => e.id !== id); 
        persistExpensesFirebase(); 
        renderExpensesUI(); 
        showToast("Expense deleted."); 
    } 
}
window.deleteExpense = deleteExpense;

function renderExpensesUI() { 
    const tbody = document.getElementById('expensesTableBody');
    if (!tbody) return;
    tbody.innerHTML = dailyExpenses.map((exp, index) => {
        if(!exp.id) exp.id = Date.now() + index;
        return `<tr><td style="color: var(--text-muted);">${exp.time}</td><td style="font-weight: 600; color: var(--text-dark);">${escapeHtml(exp.name)}</td><td style="color: var(--danger); font-weight: 800;">-₹ ${exp.cost.toFixed(2)}</td><td><button class="btn btn-outline" style="padding: 6px 10px; font-size: 12px; margin-right: 5px;" onclick="editExpense(${exp.id})">Edit</button><button class="btn btn-danger" style="padding: 6px 10px; font-size: 12px;" onclick="deleteExpense(${exp.id})">Del</button></td></tr>`;
    }).join(''); 
}
window.renderExpensesUI = renderExpensesUI;

function openQuickExpenseModal() {
    if (_blockCashierDashboardAction('Permission denied: Cashiers cannot manage expenses.')) return;
    const modal = document.getElementById('quickExpenseModal');
    if (modal) {
        const editId = document.getElementById('quickExpenseEditId');
        if (editId) editId.value = '';
        const title = document.getElementById('quickExpenseModalTitle');
        if (title) title.innerText = 'Record Expense';
        const n = document.getElementById('quickExpenseNameInput') || document.getElementById('quickExpenseName');
        const c = document.getElementById('quickExpenseCostInput') || document.getElementById('quickExpenseCost');
        if (n) n.value = '';
        if (c) c.value = '';
        modal.style.display = 'flex';
        modal.setAttribute('aria-hidden', 'false');
        setTimeout(() => n?.focus(), 50);
    }
}
window.openQuickExpenseModal = openQuickExpenseModal;

function closeQuickExpenseModal() {
    const modal = document.getElementById('quickExpenseModal');
    if (modal) {
        modal.style.display = 'none';
        modal.setAttribute('aria-hidden', 'true');
    }
    const editId = document.getElementById('quickExpenseEditId');
    if (editId) editId.value = '';
    const title = document.getElementById('quickExpenseModalTitle');
    if (title) title.innerText = 'Record Expense';
}
window.closeQuickExpenseModal = closeQuickExpenseModal;

function saveQuickExpense() {
    if (_blockCashierDashboardAction('Permission denied: Cashiers cannot manage expenses.')) return;
    const editIdEl = document.getElementById('quickExpenseEditId');
    const editId = editIdEl && editIdEl.value ? parseInt(editIdEl.value, 10) : null;
    const name = (document.getElementById('quickExpenseNameInput') || document.getElementById('quickExpenseName'))?.value.trim();
    const cost = parseFloat((document.getElementById('quickExpenseCostInput') || document.getElementById('quickExpenseCost'))?.value);
    if (!name || isNaN(cost) || cost <= 0) {
        return showToast("Please enter a valid item name and amount.");
    }
    if (editId) {
        const exp = dailyExpenses.find(e => e.id === editId);
        if (exp) {
            exp.name = name;
            exp.cost = cost;
            if (typeof persistExpensesFirebase === 'function') persistExpensesFirebase(exp);
        }
        if (editIdEl) editIdEl.value = '';
        showToast("Expense updated.");
    } else {
        const newExpense = {
            id: Date.now(),
            date: new Date().toLocaleDateString(),
            filterDate: (typeof getLocalISODate === 'function') ? getLocalISODate() : '',
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            name: name,
            cost: cost
        };
        dailyExpenses.unshift(newExpense);
        if (typeof persistExpensesFirebase === 'function') persistExpensesFirebase(newExpense);
        showToast(`Recorded expense: ${name} (₹ ${cost.toFixed(2)})`);
    }
    if (typeof saveToLocal === 'function') saveToLocal();
    renderExpensesUI();
    renderDashboardAnalytics();
    closeQuickExpenseModal();
    const totEl = document.getElementById('expensesModalTotal');
    if (totEl && Array.isArray(dailyExpenses)) {
        const todayISO = (typeof getLocalISODate === 'function') ? getLocalISODate() : '';
        const todayExp = dailyExpenses.filter(e => e.filterDate === todayISO || (e.date && e.date.startsWith(new Date().toLocaleDateString())));
        const sum = todayExp.reduce((s, e) => s + (Number(e.cost) || 0), 0);
        totEl.innerText = `Today's Total: ₹ ${sum.toFixed(2)}`;
    }
}
window.saveQuickExpense = saveQuickExpense;

function openInteractiveCustomDatePicker() {
    const modal = document.getElementById('reportCustomDatePickerModal');
    if (!modal) return;
    const today = getLocalISODate();
    const startInput = document.getElementById('calendarPickerStartDate');
    const endInput = document.getElementById('calendarPickerEndDate');
    const customStart = document.getElementById('reportCustomStartDate')?.value;
    const customEnd = document.getElementById('reportCustomEndDate')?.value;
    if (startInput) startInput.value = customStart || today;
    if (endInput) endInput.value = customEnd || today;
    modal.style.display = 'flex';
}
window.openInteractiveCustomDatePicker = openInteractiveCustomDatePicker;

function closeInteractiveCustomDatePicker() {
    const modal = document.getElementById('reportCustomDatePickerModal');
    if (modal) modal.style.display = 'none';
}
window.closeInteractiveCustomDatePicker = closeInteractiveCustomDatePicker;

function setCustomCalendarPreset(preset) {
    const startInput = document.getElementById('calendarPickerStartDate');
    const endInput = document.getElementById('calendarPickerEndDate');
    if (!startInput || !endInput) return;
    const now = new Date();
    const todayISO = getLocalISODate(now);
    endInput.value = todayISO;

    if (preset === '7days') {
        const d = new Date();
        d.setDate(d.getDate() - 7);
        startInput.value = getLocalISODate(d);
    } else if (preset === '30days') {
        const d = new Date();
        d.setDate(d.getDate() - 30);
        startInput.value = getLocalISODate(d);
    } else if (preset === 'thisMonth') {
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        startInput.value = `${y}-${m}-01`;
    } else if (preset === 'lastMonth') {
        const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const y = lastMonthDate.getFullYear();
        const m = String(lastMonthDate.getMonth() + 1).padStart(2, '0');
        const lastDay = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
        startInput.value = `${y}-${m}-01`;
        endInput.value = `${y}-${m}-${String(lastDay).padStart(2, '0')}`;
    }
}
window.setCustomCalendarPreset = setCustomCalendarPreset;

function applyInteractiveCustomDateRange() {
    const startVal = document.getElementById('calendarPickerStartDate')?.value;
    const endVal = document.getElementById('calendarPickerEndDate')?.value;
    const repStart = document.getElementById('reportCustomStartDate');
    const repEnd = document.getElementById('reportCustomEndDate');
    if (repStart) repStart.value = startVal || '';
    if (repEnd) repEnd.value = endVal || '';
    closeInteractiveCustomDatePicker();
    setDashboardDateRange('custom', true);
}
window.applyInteractiveCustomDateRange = applyInteractiveCustomDateRange;

function isCashierTodayOnlyMode() {
    const active = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    if (!active || !active.role) return false;
    const norm = (typeof normalizeRole === 'function') ? normalizeRole(active.role) : String(active.role || '').trim();
    return String(norm || '').trim().toLowerCase() === 'cashier';
}
window.isCashierTodayOnlyMode = isCashierTodayOnlyMode;

function applyDashboardRoleRestrictions() {
    const cashierOnly = isCashierTodayOnlyMode();
    if (typeof document === 'undefined') return cashierOnly;

    ['fRange-yesterday', 'fRange-week', 'fRange-month', 'fRange-all', 'fRange-custom'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = cashierOnly ? 'none' : '';
    });
    const customWrap = document.getElementById('reportCustomDateWrap');
    if (customWrap && cashierOnly) customWrap.style.display = 'none';

    const monthInput = document.getElementById('reportDateSelect');
    const monthWrap = monthInput?.closest('.dash-desktop-filter-item') || monthInput;
    if (monthWrap) monthWrap.style.display = cashierOnly ? 'none' : '';

    const exportBtn = document.getElementById('reportExportModalBtn');
    if (exportBtn) exportBtn.style.display = cashierOnly ? 'none' : '';

    const expCard = document.getElementById('kpiCard-expenses');
    if (expCard) expCard.style.display = cashierOnly ? 'none' : '';

    const profitCard = document.getElementById('kpiCard-profit');
    if (profitCard) profitCard.style.display = cashierOnly ? 'none' : '';

    const marginPill = document.querySelector('.donut-pill[data-donut="margin"]');
    if (marginPill) marginPill.style.display = cashierOnly ? 'none' : '';

    const labelSpan = document.getElementById('reportActiveRangeLabel');
    if (cashierOnly) {
        currentDashboardRange = 'today';
        if (labelSpan) labelSpan.textContent = 'Today (Shift Summary)';
        if (currentDonutDataset === 'margin') {
            currentDonutDataset = 'payment';
            document.querySelectorAll('.donut-pill').forEach(btn => {
                if (btn.getAttribute('data-donut') === 'payment') btn.classList.add('active');
                else btn.classList.remove('active');
            });
        }
    } else if (labelSpan && labelSpan.textContent === 'Today (Shift Summary)') {
        labelSpan.textContent = 'Today';
    }
    return cashierOnly;
}
window.applyDashboardRoleRestrictions = applyDashboardRoleRestrictions;

function setDashboardDateRange(range, fromCalendar = false) {
    if (isCashierTodayOnlyMode() && range !== 'today') {
        range = 'today';
        if (typeof showToast === 'function') {
            showToast("Cashiers can view Today's Shift Summary only.", "info");
        }
    }
    currentDashboardRange = range;
    ['today', 'yesterday', 'week', 'month', 'all', 'custom'].forEach(r => {
        const btn = document.getElementById(`fRange-${r}`);
        if (btn) {
            if (r === range) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        }
    });
    const customWrap = document.getElementById('reportCustomDateWrap');
    if (customWrap) {
        customWrap.style.display = (range === 'custom') ? 'inline-flex' : 'none';
    }
    if (range === 'custom' && !fromCalendar) {
        const customStart = document.getElementById('reportCustomStartDate')?.value;
        const customEnd = document.getElementById('reportCustomEndDate')?.value;
        if (!customStart && !customEnd) {
            openInteractiveCustomDatePicker();
            return;
        }
    }
    renderDashboardAnalytics();
}
window.setDashboardDateRange = setDashboardDateRange;

function applyCustomDashboardDateRange() {
    if (isCashierTodayOnlyMode()) {
        currentDashboardRange = 'today';
        if (typeof showToast === 'function') showToast("Cashiers can view Today's Shift Summary only.", "info");
        renderDashboardAnalytics();
        return;
    }
    currentDashboardRange = 'custom';
    renderDashboardAnalytics();
}
window.applyCustomDashboardDateRange = applyCustomDashboardDateRange;

function toggleReportDatePopover() {
    const popover = document.getElementById('reportDatePopover');
    if (!popover) return;
    const isShowing = popover.style.display !== 'none';
    popover.style.display = isShowing ? 'none' : 'block';
}
window.toggleReportDatePopover = toggleReportDatePopover;

function closeReportDatePopover() {
    const popover = document.getElementById('reportDatePopover');
    if (popover) popover.style.display = 'none';
}
window.closeReportDatePopover = closeReportDatePopover;

function selectReportDatePreset(range, label) {
    if (isCashierTodayOnlyMode() && range !== 'today') {
        if (typeof showToast === 'function') showToast("Cashiers can view Today's Shift Summary only.", "info");
        closeReportDatePopover();
        setDashboardDateRange('today');
        return;
    }
    const labelSpan = document.getElementById('reportActiveRangeLabel');
    if (labelSpan) labelSpan.textContent = label;
    setDashboardDateRange(range);
    if (range !== 'custom') {
        closeReportDatePopover();
    }
}
window.selectReportDatePreset = selectReportDatePreset;

function openReportExportModal() {
    if (isCashierTodayOnlyMode()) {
        if (typeof showToast === 'function') showToast("Export & Z-Reports are restricted to Admin.", "error");
        return;
    }
    const modal = document.getElementById('reportExportModal');
    if (modal) modal.style.display = 'flex';
}
window.openReportExportModal = openReportExportModal;

function closeReportExportModal() {
    const modal = document.getElementById('reportExportModal');
    if (modal) modal.style.display = 'none';
}
window.closeReportExportModal = closeReportExportModal;

// Dismiss date range popover on outside click
document.addEventListener('click', (e) => {
    const popover = document.getElementById('reportDatePopover');
    const trigger = document.getElementById('reportDateRangeBtn');
    if (popover && popover.style.display !== 'none') {
        if (!popover.contains(e.target) && !trigger?.contains(e.target)) {
            popover.style.display = 'none';
        }
    }
});

function filterDashboardByMetric(metric) {
    if (metric === 'expenses') {
        openExpensesDetailModal();
        return;
    }
    if (metric === 'orders') {
        openOrdersLogModal();
        return;
    }
    currentDashboardMetric = (currentDashboardMetric === metric) ? 'all' : metric;
    
    const kpiCards = document.querySelectorAll('.dashboard-kpi-card');
    kpiCards.forEach(card => card.classList.remove('kpi-selected'));
    
    if (currentDashboardMetric !== 'all') {
        const targetCard = document.getElementById(`kpiCard-${currentDashboardMetric}`);
        if (targetCard) targetCard.classList.add('kpi-selected');
    }
    
    renderDashboardAnalytics();
}
window.filterDashboardByMetric = filterDashboardByMetric;

let ordersModalCurrentPage = 0;
const ordersModalPageSize = 12;

function getDashboardRangeLabel() {
    if (currentDashboardRange === 'today') return 'Today';
    if (currentDashboardRange === 'yesterday') return 'Yesterday';
    if (currentDashboardRange === 'week') return 'This Week';
    if (currentDashboardRange === 'month') {
        const m = document.getElementById('reportDateSelect')?.value;
        return m ? `Month (${m})` : 'This Month';
    }
    if (currentDashboardRange === 'custom') {
        const start = document.getElementById('reportCustomStartDate')?.value;
        const end = document.getElementById('reportCustomEndDate')?.value;
        if (start && end) return `Custom Range (${start} to ${end})`;
        if (start) return `Since ${start}`;
        if (end) return `Until ${end}`;
        return 'Custom Range';
    }
    return 'All Time';
}
window.getDashboardRangeLabel = getDashboardRangeLabel;

function openOrdersLogModal() {
    const modal = document.getElementById('ordersLogModal');
    if (!modal) return;
    ordersModalCurrentPage = 0;
    const searchInput = document.getElementById('ordersModalSearchInput');
    if (searchInput) searchInput.value = '';
    renderOrdersLogModalCards();
    modal.style.display = 'flex';
}
window.openOrdersLogModal = openOrdersLogModal;

function closeOrdersLogModal() {
    const modal = document.getElementById('ordersLogModal');
    if (modal) modal.style.display = 'none';
}
window.closeOrdersLogModal = closeOrdersLogModal;

function ordersModalPrevPage() {
    if (ordersModalCurrentPage > 0) {
        ordersModalCurrentPage--;
        renderOrdersLogModalCards();
    }
}
window.ordersModalPrevPage = ordersModalPrevPage;

function ordersModalNextPage() {
    ordersModalCurrentPage++;
    renderOrdersLogModalCards();
}
window.ordersModalNextPage = ordersModalNextPage;

function onOrdersModalSearchInput() {
    ordersModalCurrentPage = 0;
    renderOrdersLogModalCards();
}
window.onOrdersModalSearchInput = onOrdersModalSearchInput;

function renderOrderHistoryCard(order) {
    if (!order) return '';
    let tableStr = String(order.table || 'Takeaway');
    let isTakeaway = tableStr === 'Takeaway';
    let badgeClass = isTakeaway ? 'table-pill-takeaway' : 'table-pill-dinein';
    let tableDisplayText = isTakeaway ? 'Takeaway' : (tableStr.startsWith('Table') ? tableStr : `Table ${tableStr}`);
    
    let payBadgeClass = 'pay-badge-cash';
    const pModeLower = (order.paymentMode || '').toLowerCase();
    if (pModeLower === 'upi') payBadgeClass = 'pay-badge-upi';
    else if (pModeLower === 'card') payBadgeClass = 'pay-badge-card';
    else if (pModeLower === 'khata') payBadgeClass = 'pay-badge-khata';

    const esc = (val) => {
        const s = String(val ?? '');
        if (typeof escapeHtml === 'function') return escapeHtml(s);
        return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };
    const safeOrderIdArg = (idVal) => {
        const s = String(idVal ?? '');
        if (/^\d+$/.test(s)) return s;
        return esc(JSON.stringify(s));
    };

    const orderIdArg = safeOrderIdArg(order.id);
    const billLabel = esc(order.billNo || order.id || '-');
    const timeStr = esc((order.date && String(order.date).includes(',')) ? String(order.date).split(',')[1].trim() : (order.date || '-'));
    const safeTableDisplay = esc(tableDisplayText);
    const safePayMode = esc(order.paymentMode || 'Cash');
    const custName = order.customer ? esc(order.customer) : 'Walk-in Guest';
    const itemsSummary = esc(order.items || '-');
    const discountBadge = (order.discountAmount && Number(order.discountAmount) > 0)
        ? `<span style="font-size:10px; font-weight:700; color:var(--success); background:rgba(30,138,76,0.12); padding:2px 6px; border-radius:6px;">-${order.discount?.type === 'percent' ? esc(order.discount.value) + '%' : '₹ ' + Number(order.discountAmount).toFixed(2)}</span>`
        : '';

    return `
        <div class="order-history-card" onclick="viewOrderInvoiceModal(${orderIdArg})" style="background: var(--bg-surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px; cursor: pointer; transition: transform 0.15s ease, box-shadow 0.15s ease; display: flex; flex-direction: column; justify-content: space-between; gap: 10px;" onmouseover="this.style.boxShadow='0 4px 12px rgba(0,0,0,0.08)'; this.style.borderColor='var(--primary)';" onmouseout="this.style.boxShadow='none'; this.style.borderColor='var(--border)';">
            <div>
                <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 8px;">
                    <div>
                        <div class="order-inv-link" title="Click to view invoice details">#${billLabel}</div>
                        <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">${timeStr}</div>
                    </div>
                    <span class="custom-pill ${badgeClass}" style="font-size: 11px; padding: 3px 8px;">${safeTableDisplay}</span>
                </div>

                <div style="display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-dark); font-weight: 600; margin-bottom: 6px;">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted);"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                    <span>${custName}</span>
                </div>

                <div style="font-size: 12px; color: var(--text-muted); line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin-bottom: 8px;">
                    ${itemsSummary}
                </div>
            </div>

            <div style="border-top: 1px dashed var(--border); padding-top: 10px; display: flex; justify-content: space-between; align-items: center;">
                <div style="display: flex; align-items: center; gap: 6px;">
                    <span class="custom-pill ${payBadgeClass}" style="font-size: 11px; padding: 2px 8px;">${safePayMode}</span>
                    ${discountBadge}
                </div>
                <div style="text-align: right;">
                    <span style="font-size: 16px; font-weight: 800; color: var(--success); font-family: monospace;">₹ ${Number(order.amount || 0).toFixed(2)}</span>
                </div>
            </div>

            <div style="display: flex; gap: 6px; margin-top: 4px;" onclick="event.stopPropagation();">
                <button type="button" class="btn btn-outline btn-whatsapp-bill" style="flex: 1; padding: 5px 8px; font-size: 11px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; gap: 4px;" title="Send Bill on WhatsApp" onclick="shareOrderBillWhatsApp(${orderIdArg}, event);">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg>
                    <span>WhatsApp</span>
                </button>
                ${isCashierTodayOnlyMode() ? '' : `<button type="button" class="btn btn-outline" style="flex: 1; padding: 5px 8px; font-size: 11px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; gap: 4px;" onclick="openEditOrderModal(${orderIdArg});">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
                    <span>Edit</span>
                </button>`}
                <button type="button" class="btn btn-outline" style="padding: 5px 8px; font-size: 11px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center;" title="Print Receipt" onclick="reprintReceipt(${orderIdArg});">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>
                </button>
            </div>
        </div>
    `;
}
window.renderOrderHistoryCard = renderOrderHistoryCard;

function renderOrdersLogModalCards() {
    const cardsGrid = document.getElementById('ordersModalCardsGrid');
    if (!cardsGrid) return;

    const todayISO = (typeof getLocalISODate === 'function') ? getLocalISODate() : new Date().toISOString().slice(0, 10);
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const yesterdayISO = (typeof getLocalISODate === 'function') ? getLocalISODate(d) : d.toISOString().slice(0, 10);
    
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 7);
    const weekAgoISO = (typeof getLocalISODate === 'function') ? getLocalISODate(weekAgo) : weekAgo.toISOString().slice(0, 10);
    
    const selectedMonth = document.getElementById('reportDateSelect')?.value || ((typeof getLocalISOMonth === 'function') ? getLocalISOMonth() : new Date().toISOString().slice(0, 7));
    const customStart = document.getElementById('reportCustomStartDate')?.value || '';
    const customEnd = document.getElementById('reportCustomEndDate')?.value || '';

    const orders = Array.isArray(orderHistory) ? orderHistory : [];
    const cashierOnlyRange = (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode());
    const activeRange = cashierOnlyRange ? 'today' : currentDashboardRange;
    
    // Filter matching top date selection (exclude voided tombstones)
    let filtered = orders.filter(o => {
        if (_isOrderVoidRecord(o)) return false;
        const fDate = getOrderFilterDate(o);
        if (activeRange === 'today') return fDate === todayISO;
        if (activeRange === 'yesterday') return fDate === yesterdayISO;
        if (activeRange === 'week') return fDate >= weekAgoISO && fDate <= todayISO;
        if (activeRange === 'month') return fDate.startsWith(selectedMonth);
        if (activeRange === 'custom') {
            if (customStart && customEnd) return fDate >= customStart && fDate <= customEnd;
            if (customStart) return fDate >= customStart;
            if (customEnd) return fDate <= customEnd;
            return true;
        }
        return true;
    });

    const rangeLabel = getDashboardRangeLabel();
    const subtitleEl = document.getElementById('ordersModalFilterSubtitle');
    if (subtitleEl) {
        subtitleEl.textContent = `Showing ${filtered.length} completed orders for ${rangeLabel} (Filtered by top selection)`;
    }

    const countBadge = document.getElementById('ordersModalCountBadge');
    if (countBadge) {
        countBadge.textContent = `${filtered.length} Orders`;
    }

    const totalSum = filtered.reduce((s, o) => s + (Number(o.amount) || 0), 0);
    const amountBadge = document.getElementById('ordersModalAmountBadge');
    if (amountBadge) {
        amountBadge.textContent = `₹ ${totalSum.toFixed(2)}`;
    }

    // Secondary text search inside modal
    const searchVal = (document.getElementById('ordersModalSearchInput')?.value || '').trim().toLowerCase();
    if (searchVal) {
        filtered = filtered.filter(o => {
            const billStr = String(o.billNo || o.id || '').toLowerCase();
            const custStr = String(o.customer || '').toLowerCase();
            const itemsStr = String(o.items || '').toLowerCase();
            const payStr = String(o.paymentMode || '').toLowerCase();
            return billStr.includes(searchVal) || custStr.includes(searchVal) || itemsStr.includes(searchVal) || payStr.includes(searchVal);
        });
    }

    // Pagination
    const totalCount = filtered.length;
    const maxPage = Math.max(0, Math.ceil(totalCount / ordersModalPageSize) - 1);
    if (ordersModalCurrentPage > maxPage) ordersModalCurrentPage = maxPage;
    if (ordersModalCurrentPage < 0) ordersModalCurrentPage = 0;

    const startIdx = ordersModalCurrentPage * ordersModalPageSize;
    const paged = filtered.slice(startIdx, startIdx + ordersModalPageSize);

    // Update pagination controls
    const prevBtn = document.getElementById('ordersModalPrevBtn');
    const nextBtn = document.getElementById('ordersModalNextBtn');
    const pageInd = document.getElementById('ordersModalPageIndicator');

    if (prevBtn) prevBtn.disabled = (ordersModalCurrentPage === 0);
    if (nextBtn) nextBtn.disabled = (startIdx + ordersModalPageSize >= totalCount);
    if (pageInd) {
        pageInd.textContent = totalCount === 0 ? 'Page 0 of 0' : `Page ${ordersModalCurrentPage + 1} of ${maxPage + 1} (${totalCount} total)`;
    }

    if (paged.length === 0) {
        cardsGrid.innerHTML = `
            <div style="grid-column: 1 / -1; text-align: center; color: var(--text-muted); padding: 48px 20px; font-weight: 500; background: var(--bg-surface); border: 1.5px dashed var(--border); border-radius: 16px;">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 8px; opacity: 0.6;"><circle cx="12" cy="12" r="10"></circle><line x1="8" y1="12" x2="16" y2="12"></line></svg>
                <div>No orders found for the selected period.</div>
            </div>`;
        return;
    }

    cardsGrid.innerHTML = paged.map(order => renderOrderHistoryCard(order)).join('');
}
window.renderOrdersLogModalCards = renderOrdersLogModalCards;

let _invoicesCloudPageToken = null;
let _isLoadingCloudInvoices = false;

/**
 * On-demand paginated query for older historical invoices from the cloud (/invoices subcollection).
 * Caps local root memory footprint while enabling full audit access to past transactions.
 * @param {number} [pageSize=50]
 * @returns {Promise<{ success: boolean, count?: number, hasMore?: boolean, error?: string }>}
 */
async function loadOlderInvoicesFromCloud(pageSize = 50) {
    if (isCashierTodayOnlyMode()) {
        if (typeof showToast === 'function') showToast("Historical invoice archive is restricted to Admin.", "info");
        return { success: false, error: 'Restricted to Today Shift Summary' };
    }
    if (_isLoadingCloudInvoices) return { success: false, error: 'Already loading' };
    const loadBtn = document.getElementById('ordersModalLoadMoreCloudBtn');
    const origBtnHtml = loadBtn ? loadBtn.innerHTML : '';
    _isLoadingCloudInvoices = true;
    if (loadBtn) {
        loadBtn.disabled = true;
        loadBtn.innerHTML = `<span>Loading...</span>`;
    }

    try {
        const storeCode = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                          localStorage.getItem('billnaw_store_code') ||
                          localStorage.getItem('billnaw_shop_code') ||
                          (typeof shopProfile !== 'undefined' && (shopProfile?.storeCode || shopProfile?.id)) ||
                          '';

        if (!storeCode) {
            if (typeof showToast === 'function') showToast('Store session not active.', 'warning');
            return { success: false, error: 'No active store code' };
        }

        const token = (typeof getActiveAuthToken === 'function' ? getActiveAuthToken() : null) ||
                      localStorage.getItem('billnaw_auth_token') ||
                      localStorage.getItem('billnaw_shop_token') ||
                      '';

        let url = `/api/sync/invoices?pageSize=${encodeURIComponent(pageSize)}&storeCode=${encodeURIComponent(storeCode)}`;
        if (_invoicesCloudPageToken) {
            url += `&pageToken=${encodeURIComponent(_invoicesCloudPageToken)}`;
        }

        const headers = { 'Accept': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(url, { headers });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            if (typeof showToast === 'function') showToast('Could not fetch cloud invoices.', 'warning');
            return { success: false, error: errText };
        }

        const data = await res.json();
        const incomingInvoices = Array.isArray(data.invoices) ? data.invoices : [];
        _invoicesCloudPageToken = data.nextPageToken || null;

        if (incomingInvoices.length > 0) {
            if (!Array.isArray(orderHistory)) orderHistory = [];
            const existingIds = new Set(orderHistory.map(o => String(o.id || o.billNo || '').trim()));
            let addedCount = 0;
            incomingInvoices.forEach(inv => {
                const key = String(inv.id || inv.billNo || '').trim();
                if (key && !existingIds.has(key)) {
                    orderHistory.push(inv);
                    existingIds.add(key);
                    addedCount++;
                }
            });

            // Keep sorted newest to oldest
            orderHistory.sort((a, b) => {
                const tA = new Date(a.created_at || a.createdAt || a.settled_at || a.date || a.id || 0).getTime();
                const tB = new Date(b.created_at || b.createdAt || b.settled_at || b.date || b.id || 0).getTime();
                return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
            });

            if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_history', orderHistory);
            }

            if (typeof renderOrdersLogModalCards === 'function') {
                renderOrdersLogModalCards();
            }
            if (typeof renderDashboardAnalytics === 'function') {
                renderDashboardAnalytics();
            }

            if (typeof showToast === 'function') {
                showToast(`Loaded ${addedCount} historical orders from cloud.`, 'success');
            }
        } else {
            if (typeof showToast === 'function') {
                showToast('All cloud invoices already loaded.', 'info');
            }
        }

        return {
            success: true,
            invoicesLoaded: incomingInvoices.length,
            hasNextPage: Boolean(_invoicesCloudPageToken)
        };
    } catch (err) {
        console.warn('[CLOUD INVOICES] Load error:', err);
        if (typeof showToast === 'function') showToast('Cloud sync error.', 'warning');
        return { success: false, error: err.message };
    } finally {
        _isLoadingCloudInvoices = false;
        if (loadBtn) {
            loadBtn.disabled = false;
            loadBtn.innerHTML = origBtnHtml;
            if (!_invoicesCloudPageToken) {
                loadBtn.style.opacity = '0.6';
            }
        }
    }
}
window.loadOlderInvoicesFromCloud = loadOlderInvoicesFromCloud;

function onDashboardMonthChanged() {
    if (isCashierTodayOnlyMode()) {
        setDashboardDateRange('today');
        return;
    }
    currentDashboardRange = 'month';
    ['today', 'yesterday', 'week', 'all', 'custom'].forEach(r => {
        const btn = document.getElementById(`fRange-${r}`);
        if (btn) btn.classList.remove('active');
    });
    const mBtn = document.getElementById('fRange-month');
    if (mBtn) mBtn.classList.add('active');
    const customWrap = document.getElementById('reportCustomDateWrap');
    if (customWrap) customWrap.style.display = 'none';
    renderDashboardAnalytics();
}
window.onDashboardMonthChanged = onDashboardMonthChanged;

let historyLedgerCurrentPage = 0;
const historyLedgerPageSize = 25;

function historyLedgerNextPage() {
    historyLedgerCurrentPage++;
    renderDashboardAnalytics();
}
window.historyLedgerNextPage = historyLedgerNextPage;

function historyLedgerPrevPage() {
    if (historyLedgerCurrentPage > 0) {
        historyLedgerCurrentPage--;
        renderDashboardAnalytics();
    }
}
window.historyLedgerPrevPage = historyLedgerPrevPage;

function resetHistoryPagination() {
    historyLedgerCurrentPage = 0;
}
window.resetHistoryPagination = resetHistoryPagination;

/**
 * Universal date extractor for sales orders.
 * Accurately extracts YYYY-MM-DD from filterDate, ISO created_at / settled_at timestamps,
 * Unix millisecond IDs, or localized date strings across any device locale.
 */
function getOrderFilterDate(o) {
    if (!o) return '';
    if (o.filterDate && /^\d{4}-\d{2}-\d{2}$/.test(o.filterDate)) return o.filterDate;
    if (o.created_at) {
        const d = new Date(o.created_at);
        if (!isNaN(d.getTime())) return (typeof getLocalISODate === 'function') ? getLocalISODate(d) : d.toISOString().slice(0, 10);
    }
    if (o.settled_at) {
        const d = new Date(o.settled_at);
        if (!isNaN(d.getTime())) return (typeof getLocalISODate === 'function') ? getLocalISODate(d) : d.toISOString().slice(0, 10);
    }
    if (o.id && typeof o.id === 'number' && o.id > 1500000000000) {
        return (typeof getLocalISODate === 'function') ? getLocalISODate(new Date(o.id)) : new Date(o.id).toISOString().slice(0, 10);
    }
    if (o.date) {
        const parts = o.date.split(',')[0].trim().split(/[\/\-]/);
        if (parts.length === 3) {
            if (parts[0].length === 4) return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
            if (parts[2].length === 4) return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        }
        const d = new Date(o.date);
        if (!isNaN(d.getTime())) return (typeof getLocalISODate === 'function') ? getLocalISODate(d) : d.toISOString().slice(0, 10);
    }
    return (typeof getLocalISODate === 'function') ? getLocalISODate() : '';
}
window.getOrderFilterDate = getOrderFilterDate;

/**
 * Universal date extractor for expense entries.
 */
function getExpenseFilterDate(e) {
    if (!e) return '';
    if (e.filterDate && /^\d{4}-\d{2}-\d{2}$/.test(e.filterDate)) return e.filterDate;
    if (e.created_at) {
        const d = new Date(e.created_at);
        if (!isNaN(d.getTime())) return (typeof getLocalISODate === 'function') ? getLocalISODate(d) : d.toISOString().slice(0, 10);
    }
    if (e.id && typeof e.id === 'number' && e.id > 1500000000000) {
        return (typeof getLocalISODate === 'function') ? getLocalISODate(new Date(e.id)) : new Date(e.id).toISOString().slice(0, 10);
    }
    if (e.date) {
        const parts = e.date.split(',')[0].trim().split(/[\/\-]/);
        if (parts.length === 3) {
            if (parts[0].length === 4) return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
            if (parts[2].length === 4) return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        }
        const d = new Date(e.date);
        if (!isNaN(d.getTime())) return (typeof getLocalISODate === 'function') ? getLocalISODate(d) : d.toISOString().slice(0, 10);
    }
    return (typeof getLocalISODate === 'function') ? getLocalISODate() : '';
}
window.getExpenseFilterDate = getExpenseFilterDate;

let _dailySummaryCacheMem = null;

function _getActiveSummaryStoreCode() {
    if (typeof getActiveStoreIdentifier === 'function') {
        const sc = getActiveStoreIdentifier();
        if (sc) return String(sc).trim().toUpperCase();
    }
    if (typeof localStorage !== 'undefined') {
        const ls = localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code') || '';
        if (ls) return String(ls).trim().toUpperCase();
    }
    return String((typeof shopProfile !== 'undefined' && (shopProfile?.storeCode || shopProfile?.id)) || '').trim().toUpperCase();
}

function _isOrderVoidRecord(o) {
    return Boolean(o && (
        String(o.status || '').toUpperCase() === 'VOID' ||
        o.isVoided === true ||
        o.voided === true ||
        (o.void_audit && typeof o.void_audit === 'object') ||
        (typeof isOrderVoided === 'function' && isOrderVoided(o))
    ));
}

function syncDailyReportSummaryCache() {
    const storeCode = _getActiveSummaryStoreCode();
    const byDate = {};
    const list = (typeof orderHistory !== 'undefined' && Array.isArray(orderHistory))
        ? orderHistory
        : (typeof window !== 'undefined' && Array.isArray(window.orderHistory) ? window.orderHistory : []);
    for (let i = 0; i < list.length; i++) {
        const o = list[i];
        if (!o || _isOrderVoidRecord(o)) continue;
        const dKey = typeof getOrderFilterDate === 'function'
            ? getOrderFilterDate(o)
            : (o.filterDate || (typeof getLocalISODate === 'function' ? getLocalISODate() : ''));
        if (!dKey) continue;
        if (!byDate[dKey]) {
            byDate[dKey] = { totalSales: 0, orderCount: 0, byPayment: {} };
        }
        const amt = Number(o.amount) || 0;
        const mode = String(o.paymentMode || 'Cash');
        byDate[dKey].totalSales += amt;
        byDate[dKey].orderCount += 1;
        byDate[dKey].byPayment[mode] = (byDate[dKey].byPayment[mode] || 0) + amt;
    }
    const snapshot = { version: 1, storeCode, updatedAt: Date.now(), byDate };
    _dailySummaryCacheMem = snapshot;
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('billnaw_daily_summary_v1', JSON.stringify(snapshot));
        }
    } catch (_) {}
    return snapshot;
}
window.syncDailyReportSummaryCache = syncDailyReportSummaryCache;
window.resetDailyReportSummaryCache = () => { _dailySummaryCacheMem = null; };

function getFastDailySummary(dateISO) {
    const target = dateISO || (typeof getLocalISODate === 'function' ? getLocalISODate() : '');
    const activeStore = _getActiveSummaryStoreCode();
    let snap = _dailySummaryCacheMem;
    if (!snap && typeof localStorage !== 'undefined') {
        try {
            const raw = localStorage.getItem('billnaw_daily_summary_v1');
            if (raw) snap = JSON.parse(raw);
        } catch (_) {}
    }
    if (!snap || !snap.byDate || String(snap.storeCode || '') !== String(activeStore || '')) {
        snap = syncDailyReportSummaryCache();
    }
    return (snap && snap.byDate && snap.byDate[target]) || { totalSales: 0, orderCount: 0, byPayment: {} };
}
window.getFastDailySummary = getFastDailySummary;

async function renderDashboardAnalytics() {
    applyDashboardRoleRestrictions();
    const todayISO = getLocalISODate();
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const yesterdayISO = getLocalISODate(d);
    
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 7);
    const weekAgoISO = getLocalISODate(weekAgo);
    
    const selectedMonth = document.getElementById('reportDateSelect')?.value || getLocalISOMonth();
    const customStart = document.getElementById('reportCustomStartDate')?.value || '';
    const customEnd = document.getElementById('reportCustomEndDate')?.value || '';
    
    // 1. Date Range Filtering (excluding VOID / cancelled invoices from revenue & KPIs)
    const cashierOnlyDash = (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode());
    const activeDashRange = cashierOnlyDash ? 'today' : currentDashboardRange;
    if (cashierOnlyDash) currentDashboardRange = 'today';
    const _isVoidedOrder = (o) => Boolean(o && (String(o.status || '').toUpperCase() === 'VOID' || o.isVoided === true || o.voided === true || (o.void_audit && typeof o.void_audit === 'object') || (typeof isOrderVoided === 'function' && isOrderVoided(o))));
    let filteredOrders = orderHistory.filter(o => {
        if (_isVoidedOrder(o)) return false;
        const fDate = getOrderFilterDate(o);
        if (activeDashRange === 'today') return fDate === todayISO;
        if (activeDashRange === 'yesterday') return fDate === yesterdayISO;
        if (activeDashRange === 'week') return fDate >= weekAgoISO && fDate <= todayISO;
        if (activeDashRange === 'month') return fDate.startsWith(selectedMonth);
        if (activeDashRange === 'custom') {
            if (customStart && customEnd) return fDate >= customStart && fDate <= customEnd;
            if (customStart) return fDate >= customStart;
            if (customEnd) return fDate <= customEnd;
            return true;
        }
        return true;
    });

    let filteredExpenses = cashierOnlyDash ? [] : dailyExpenses.filter(e => {
        const fDate = getExpenseFilterDate(e);
        if (activeDashRange === 'today') return fDate === todayISO;
        if (activeDashRange === 'yesterday') return fDate === yesterdayISO;
        if (activeDashRange === 'week') return fDate >= weekAgoISO && fDate <= todayISO;
        if (activeDashRange === 'month') return fDate.startsWith(selectedMonth);
        if (activeDashRange === 'custom') {
            if (customStart && customEnd) return fDate >= customStart && fDate <= customEnd;
            if (customStart) return fDate >= customStart;
            if (customEnd) return fDate <= customEnd;
            return true;
        }
        return true;
    });

    // 2. Compute Aggregates
    if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
    const totalSales = filteredOrders.reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const totalExpenses = cashierOnlyDash ? 0 : filteredExpenses.reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
    const netProfit = cashierOnlyDash ? 0 : (totalSales - totalExpenses);
    const orderCount = filteredOrders.length;
    const avgOrderVal = orderCount > 0 ? (totalSales / orderCount) : 0;
    const profitMargin = (!cashierOnlyDash && totalSales > 0) ? ((netProfit / totalSales) * 100).toFixed(1) : 0;

    // 3. Update KPI Card DOM
    const kpiSalesEl = document.getElementById('kpiGrossSales');
    const kpiExpEl = document.getElementById('kpiTotalExpenses');
    const kpiProfitEl = document.getElementById('kpiNetProfit');
    const kpiOrdersEl = document.getElementById('kpiTotalOrders');
    const kpiAvgEl = document.getElementById('kpiAvgOrderValue');
    
    if (kpiSalesEl) kpiSalesEl.innerText = `₹ ${totalSales.toFixed(2)}`;
    if (kpiExpEl) kpiExpEl.innerText = cashierOnlyDash ? '--' : `₹ ${totalExpenses.toFixed(2)}`;
    if (kpiProfitEl) {
        kpiProfitEl.innerText = cashierOnlyDash ? '--' : `₹ ${netProfit.toFixed(2)}`;
        if (!cashierOnlyDash) kpiProfitEl.style.color = (netProfit < 0) ? 'var(--danger)' : 'var(--success)';
    }
    if (kpiOrdersEl) kpiOrdersEl.innerText = orderCount;
    if (kpiAvgEl) kpiAvgEl.innerText = `₹ ${avgOrderVal.toFixed(2)}`;

    const kpiGrossSub = document.getElementById('kpiGrossSub');
    if (kpiGrossSub) kpiGrossSub.innerText = `From ${orderCount} transactions`;

    const kpiExpenseSub = document.getElementById('kpiExpenseSub');
    if (kpiExpenseSub) kpiExpenseSub.innerText = cashierOnlyDash ? 'Restricted' : `${filteredExpenses.length} expense entries`;

    const kpiProfitSub = document.getElementById('kpiProfitSub');
    if (kpiProfitSub) kpiProfitSub.innerText = cashierOnlyDash ? 'Restricted' : `${profitMargin}% operating margin`;

    const kpiOrdersSub = document.getElementById('kpiOrdersSub');
    if (kpiOrdersSub) kpiOrdersSub.innerText = `Avg ticket ₹ ${avgOrderVal.toFixed(0)}`;

    if (document.getElementById('statSales')) document.getElementById('statSales').innerText = `₹ ${totalSales.toFixed(2)}`;
    if (document.getElementById('statExpenses')) document.getElementById('statExpenses').innerText = cashierOnlyDash ? '--' : `₹ ${totalExpenses.toFixed(2)}`;
    if (document.getElementById('statProfit')) document.getElementById('statProfit').innerText = cashierOnlyDash ? '--' : `₹ ${netProfit.toFixed(2)}`;

    // 4. Secondary Filters
    const payModeFilter = document.getElementById('dashPayModeFilter')?.value || 'all';
    const orderTypeFilter = document.getElementById('dashOrderTypeFilter')?.value || 'all';
    const searchKeyword = (document.getElementById('dashSearchInput')?.value || '').trim().toLowerCase();

    let displayOrders = filteredOrders.filter(o => {
        if (payModeFilter !== 'all' && (o.paymentMode || 'Cash').toLowerCase() !== payModeFilter.toLowerCase()) return false;
        if (orderTypeFilter !== 'all' && (o.orderType || 'Dine-In').toLowerCase() !== orderTypeFilter.toLowerCase()) return false;
        if (searchKeyword) {
            const billStr = String(o.billNo || '');
            const custStr = (o.customer || '').toLowerCase();
            const itemsStr = (o.items || '').toLowerCase();
            const tableStr = String(o.table || '').toLowerCase();
            if (!billStr.includes(searchKeyword) && !custStr.includes(searchKeyword) && !itemsStr.includes(searchKeyword) && !tableStr.includes(searchKeyword)) {
                return false;
            }
        }
        return true;
    });

    const totalMatching = displayOrders.length;
    const totalPages = Math.ceil(totalMatching / historyLedgerPageSize) || 1;
    if (historyLedgerCurrentPage >= totalPages) historyLedgerCurrentPage = Math.max(0, totalPages - 1);

    const startIdx = historyLedgerCurrentPage * historyLedgerPageSize;
    const pagedOrders = displayOrders.slice(startIdx, startIdx + historyLedgerPageSize);

    const subtitleEl = document.getElementById('dashLogCountSubtitle');
    if (subtitleEl) subtitleEl.innerText = `Showing ${pagedOrders.length} of ${totalMatching} recorded sales`;

    const prevBtn = document.getElementById('historyPrevPageBtn');
    const nextBtn = document.getElementById('historyNextPageBtn');
    const indicator = document.getElementById('historyPageIndicator');
    if (prevBtn) prevBtn.disabled = historyLedgerCurrentPage <= 0;
    if (nextBtn) nextBtn.disabled = historyLedgerCurrentPage >= totalPages - 1;
    if (indicator) indicator.innerText = `Page ${historyLedgerCurrentPage + 1} of ${totalPages} (${totalMatching} bills)`;

    // 5. Render History Cards Grid & Table Body
    const cardsContainer = document.getElementById('historyCardsGrid');
    if (cardsContainer) {
        if (pagedOrders.length === 0) {
            cardsContainer.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; color: var(--text-muted); padding: 36px 20px; font-weight: 500; background: var(--bg-surface); border: 1px dashed var(--border); border-radius: 12px;">No transactions found matching the selected range and filters.</div>`;
        } else {
            cardsContainer.innerHTML = pagedOrders.map(order => renderOrderHistoryCard(order)).join('');
        }
    }

    // Render Tabular Ledger Body
    const tbody = document.getElementById('historyTableBody');
    if (tbody) {
        if (pagedOrders.length === 0) {
            tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 30px; font-weight: 500;">No transactions found matching the selected range and filters.</td></tr>`;
        } else {
            tbody.innerHTML = pagedOrders.map(order => {
                let tableStr = String(order.table || 'Takeaway');
                let badgeClass = tableStr === 'Takeaway' ? 'table-pill-takeaway' : 'table-pill-dinein';
                let isTakeaway = tableStr === 'Takeaway';
                let tableIconSvg = isTakeaway
                    ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 4px; vertical-align: -1px;"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`
                    : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 4px; vertical-align: -1px;"><path d="M19 9V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v3"/><path d="M3 16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v5Z"/><path d="M5 18v3"/><path d="M19 18v3"/></svg>`;
                let tableDisplayText = isTakeaway ? 'Takeaway' : (tableStr.startsWith('Table') ? tableStr : `Table ${tableStr}`);
                const escRow = (v) => {
                    const s = String(v ?? '');
                    return (typeof escapeHtml === 'function') ? escapeHtml(s) : s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
                };
                const rowOrderIdArg = /^\d+$/.test(String(order.id ?? '')) ? String(order.id) : escRow(JSON.stringify(String(order.id ?? '')));
                const rowSafeDomId = escRow(String(order.id ?? '').replace(/[^A-Za-z0-9_-]/g, '_'));
                let tableLabel = `${tableIconSvg}<span>${escRow(tableDisplayText)}</span>`;
                
                let payBadgeClass = 'pay-badge-cash';
                if ((order.paymentMode || '').toLowerCase() === 'upi') payBadgeClass = 'pay-badge-upi';
                if ((order.paymentMode || '').toLowerCase() === 'card') payBadgeClass = 'pay-badge-card';

                let custHtml = `<span style="display: inline-flex; align-items: center; gap: 4px; color: var(--text-muted); font-size: 12px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.7;"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>Walk-in</span>`;
                if (order.customer) {
                    custHtml = `<span style="display: inline-flex; align-items: center; gap: 4px; font-weight: 600; color: var(--text-dark); font-size: 13px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted);"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>${escRow(order.customer)}</span>`;
                }

                const timeStr = escRow((order.date && String(order.date).includes(',')) ? String(order.date).split(',')[1].trim() : (order.date || '-'));

                const discountBadge = (order.discountAmount && Number(order.discountAmount) > 0)
                    ? `<span style="display:inline-block; font-size:10px; font-weight:700; color:var(--success); background:rgba(30,138,76,0.12); padding:2px 6px; border-radius:6px; margin-top:2px;">-${order.discount?.type === 'percent' ? escRow(order.discount.value) + '%' : '₹' + Number(order.discountAmount).toFixed(2)}</span>`
                    : '';

                return `
                    <tr class="compact-ledger-row" onclick="openTransactionActionSheet(${rowOrderIdArg})" style="cursor: pointer;" title="Tap to view bill actions">
                        <td class="ledger-date" style="text-align: center; font-size: 12px; color: var(--text-muted); white-space: nowrap;">${timeStr}</td>
                        <td><strong style="color: var(--primary); font-size: 14px; font-family: monospace;">#${escRow(order.billNo || '-')}</strong></td>
                        <td><span class="custom-pill ${badgeClass}" style="display: inline-flex; align-items: center;">${tableLabel}</span></td>
                        <td>${custHtml}</td>
                        <td style="font-size: 12px; max-width: 200px; color: var(--text-dark); white-space: normal;">${escRow(order.items || '-')}</td>
                        <td><span class="custom-pill ${payBadgeClass}">${escRow(order.paymentMode || 'Cash')}</span></td>
                        <td class="ledger-amount" style="font-weight: 800; color: var(--success); font-size: 14px; text-align: right; font-variant-numeric: tabular-nums;">
                            <div>₹ ${Number(order.amount || 0).toFixed(2)}</div>
                            ${discountBadge}
                        </td>
                        <td class="ledger-actions" style="text-align: center; white-space: nowrap; position: relative;" onclick="event.stopPropagation();">
                            <div class="action-dropdown">
                                <button type="button" class="action-dropdown-btn" onclick="toggleActionDropdown(event, ${rowOrderIdArg})" title="Actions" aria-label="Order actions">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1.5"></circle><circle cx="19" cy="12" r="1.5"></circle><circle cx="5" cy="12" r="1.5"></circle></svg>
                                </button>
                                <div class="action-dropdown-menu" id="actionDropdown-${rowSafeDomId}">
                                    <button type="button" class="action-dropdown-item" onclick="closeAllActionDropdowns(); viewOrderInvoiceModal(${rowOrderIdArg});">
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>
                                        <span>View Bill</span>
                                    </button>
                                    <button type="button" class="action-dropdown-item" onclick="closeAllActionDropdowns(); shareOrderBillWhatsApp(${rowOrderIdArg}, event);">
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#059669" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg>
                                        <span>Send on WhatsApp</span>
                                    </button>
                                    ${isCashierTodayOnlyMode() ? '' : `<button type="button" class="action-dropdown-item" onclick="closeAllActionDropdowns(); openEditOrderModal(${rowOrderIdArg});">
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
                                        <span>Edit Order</span>
                                    </button>`}
                                    <button type="button" class="action-dropdown-item" onclick="closeAllActionDropdowns(); reprintReceipt(${rowOrderIdArg});">
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>
                                        <span>Print Receipt</span>
                                    </button>
                                    ${isCashierTodayOnlyMode() ? '' : `<button type="button" class="action-dropdown-item danger" onclick="closeAllActionDropdowns(); voidTransaction(${rowOrderIdArg});">
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                                        <span>Void Order</span>
                                    </button>`}
                                </div>
                            </div>
                        </td>
                    </tr>
                `;
            }).join('');
        }
    }

    if (typeof setDashboardViewMode === 'function') {
        setDashboardViewMode(currentDashboardViewMode);
    }

    // 6. Selling Items (Top 5 Preview Card synced with Executive Business Overview filters -> Click opens Full-Page Selling Items)
    const topListEl = document.getElementById('dashTopSellingList');
    if (topListEl) {
        const overviewFilteredForSelling = filteredOrders.filter(o => {
            if (payModeFilter !== 'all' && String(o.paymentMode || 'Cash').toLowerCase() !== payModeFilter.toLowerCase()) return false;
            if (orderTypeFilter !== 'all' && String(o.orderType || 'Dine-In').toLowerCase() !== orderTypeFilter.toLowerCase()) return false;
            return true;
        });
        const allSoldItems = aggregateSellingItems(overviewFilteredForSelling, { sortBy: 'qty' });
        const sortedItems = allSoldItems.slice(0, 5);

        if (sortedItems.length === 0) {
            topListEl.innerHTML = `<div style="text-align: center; color: var(--text-muted); font-size: 12px; padding: 15px;">No selling item data recorded in this filter.</div>`;
        } else {
            const rowsHtml = sortedItems.map((item, idx) => {
                const rankCls = idx === 0 ? 'rank-gold' : (idx === 1 ? 'rank-silver' : (idx === 2 ? 'rank-bronze' : 'rank-plain'));
                return `
                    <div style="display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--border-color); font-size: 13px; gap: 8px;">
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span class="selling-rank-badge ${rankCls}">${idx + 1}</span>
                            <span style="font-weight: 600; color: var(--text-dark); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(item.name)}</span>
                        </div>
                        <div style="text-align: right; flex-shrink: 0; font-variant-numeric: tabular-nums;">
                            <span style="font-weight: 700; color: var(--primary);">${item.qty} sold</span>
                            ${item.revenue > 0 ? `<span style="font-size: 11px; color: var(--text-muted); margin-left: 6px;">(₹ ${item.revenue.toFixed(0)})</span>` : ''}
                        </div>
                    </div>
                `;
            }).join('');
            const moreHint = allSoldItems.length > 5
                ? `<div style="text-align: center; font-size: 11px; font-weight: 700; color: var(--em-dark); padding-top: 4px;">+${allSoldItems.length - 5} more items — tap for full page</div>`
                : `<div style="text-align: center; font-size: 11px; font-weight: 600; color: var(--text-muted); padding-top: 4px;">Tap for full-page breakdown &amp; search</div>`;
            topListEl.innerHTML = rowsHtml + moreHint;
        }
    }

    // 7. Render Interactive Sales Chart & Vertical Progress Meters
    renderVerticalProgressMeters(filteredOrders);
    const ordersLogModal = document.getElementById('ordersLogModal');
    if (ordersLogModal && ordersLogModal.style.display !== 'none' && typeof renderOrdersLogModalCards === 'function') {
        renderOrdersLogModalCards();
    }
    const sellingItemsModalEl = document.getElementById('sellingItemsModal');
    if (sellingItemsModalEl && sellingItemsModalEl.style.display !== 'none' && typeof renderSellingItemsModal === 'function') {
        renderSellingItemsModal();
    }
    await renderDashboardChart(filteredOrders, filteredExpenses, selectedMonth);
}
window.renderDashboardAnalytics = renderDashboardAnalytics;

// ============================================================================
// SELLING ITEMS AGGREGATION & FULL-PAGE DRILL-DOWN (EXECUTIVE OVERVIEW SYNCED)
// ============================================================================
let _sellingItemsModalPeriod = 'today';
let _sellingItemsModalSort = 'qty';
let _sellingItemsSearchTimer = null;
let _sellingItemsLastFocusedEl = null;
const _VALID_SELLING_PERIODS = ['today', 'yesterday', 'week', 'month', 'all', 'custom'];
const _SELLING_PERIOD_LABELS = {
    today: 'Today',
    yesterday: 'Yesterday',
    week: 'This Week',
    month: 'This Month',
    all: 'All Time',
    custom: 'Custom Range'
};

function _isOrderVoidedForSelling(o) {
    return Boolean(
        o && (
            String(o.status || '').toUpperCase() === 'VOID' ||
            o.isVoided === true ||
            o.voided === true ||
            (o.void_audit && typeof o.void_audit === 'object') ||
            (typeof isOrderVoided === 'function' && isOrderVoided(o))
        )
    );
}

function aggregateSellingItems(ordersList, options = {}) {
    const sortBy = options.sortBy === 'revenue' ? 'revenue' : 'qty';
    const searchQuery = String(options.query || '').trim().toLowerCase();
    const catalog = (typeof window !== 'undefined' && Array.isArray(window.menuItems))
        ? window.menuItems
        : (typeof menuItems !== 'undefined' && Array.isArray(menuItems) ? menuItems : []);
    const catalogPriceByName = new Map();
    const catalogCategoryByName = new Map();
    for (const m of catalog) {
        if (m && m.name) {
            const key = String(m.name).trim().toLowerCase();
            const p = Number(m.price);
            if (Number.isFinite(p) && p > 0) catalogPriceByName.set(key, p);
            if (m.category) catalogCategoryByName.set(key, String(m.category).trim());
        }
    }

    const byKey = new Map();
    const list = Array.isArray(ordersList) ? ordersList : [];
    for (const o of list) {
        if (!o || _isOrderVoidedForSelling(o)) continue;
        if (Array.isArray(o.rawItems) && o.rawItems.length > 0) {
            for (const it of o.rawItems) {
                const rawName = String(it?.name || '').trim();
                if (!rawName) continue;
                const key = rawName.toLowerCase();
                const qty = Math.max(0, Number(it?.qty ?? it?.quantity ?? 1) || 0);
                if (qty <= 0) continue;
                const hasExplicitPrice = it?.price !== null && it?.price !== undefined && it?.price !== '';
                const unitP = hasExplicitPrice ? Number(it.price) : NaN;
                const resolvedUnit = (Number.isFinite(unitP) && unitP >= 0) ? unitP : (catalogPriceByName.get(key) || 0);
                const resolvedCat = String(it?.category || catalogCategoryByName.get(key) || '').trim();
                const prev = byKey.get(key) || { name: rawName, category: resolvedCat, qty: 0, revenue: 0, orderCount: 0 };
                byKey.set(key, {
                    name: prev.name,
                    category: prev.category || resolvedCat,
                    qty: prev.qty + qty,
                    revenue: prev.revenue + (resolvedUnit * qty),
                    orderCount: prev.orderCount + 1
                });
            }
        } else if (typeof o.items === 'string' && o.items.trim()) {
            const parts = o.items.split(',');
            for (const p of parts) {
                const match = p.match(/(.+?)\s*\(x(\d+)\)/i);
                if (!match) continue;
                const rawName = match[1].trim();
                const qty = parseInt(match[2], 10) || 0;
                if (!rawName || qty <= 0) continue;
                const key = rawName.toLowerCase();
                const fallbackUnit = catalogPriceByName.get(key) || 0;
                const resolvedCat = catalogCategoryByName.get(key) || '';
                const prev = byKey.get(key) || { name: rawName, category: resolvedCat, qty: 0, revenue: 0, orderCount: 0 };
                byKey.set(key, {
                    name: prev.name,
                    category: prev.category || resolvedCat,
                    qty: prev.qty + qty,
                    revenue: prev.revenue + (fallbackUnit * qty),
                    orderCount: prev.orderCount + 1
                });
            }
        }
    }

    let result = Array.from(byKey.values()).map(entry => ({
        ...entry,
        unitPrice: entry.qty > 0 ? (entry.revenue / entry.qty) : 0
    }));

    if (searchQuery) {
        result = result.filter(item =>
            item.name.toLowerCase().includes(searchQuery) ||
            (item.category && item.category.toLowerCase().includes(searchQuery))
        );
    }

    result.sort((a, b) => {
        if (sortBy === 'revenue') {
            if (b.revenue !== a.revenue) return b.revenue - a.revenue;
            return b.qty - a.qty;
        }
        if (b.qty !== a.qty) return b.qty - a.qty;
        return b.revenue - a.revenue;
    });

    return result;
}
window.aggregateSellingItems = aggregateSellingItems;

function _filterOrdersForSellingPeriod(period) {
    const cashierOnly = (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode());
    const fallbackRange = _VALID_SELLING_PERIODS.includes(currentDashboardRange) ? currentDashboardRange : 'today';
    const requested = _VALID_SELLING_PERIODS.includes(period) ? period : fallbackRange;
    const safePeriod = cashierOnly ? 'today' : requested;

    const todayISO = (typeof getLocalISODate === 'function') ? getLocalISODate() : new Date().toISOString().slice(0, 10);
    const yDate = new Date();
    yDate.setDate(yDate.getDate() - 1);
    const yesterdayISO = (typeof getLocalISODate === 'function') ? getLocalISODate(yDate) : yDate.toISOString().slice(0, 10);
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 7);
    const weekAgoISO = (typeof getLocalISODate === 'function') ? getLocalISODate(weekAgo) : weekAgo.toISOString().slice(0, 10);

    const selectedMonth = (typeof document !== 'undefined' && document.getElementById('reportDateSelect')?.value)
        || ((typeof getLocalISOMonth === 'function') ? getLocalISOMonth() : todayISO.slice(0, 7));
    const customStart = (typeof document !== 'undefined' && document.getElementById('reportCustomStartDate')?.value) || '';
    const customEnd = (typeof document !== 'undefined' && document.getElementById('reportCustomEndDate')?.value) || '';
    const payModeFilter = (typeof document !== 'undefined' && document.getElementById('dashPayModeFilter')?.value) || 'all';
    const orderTypeFilter = (typeof document !== 'undefined' && document.getElementById('dashOrderTypeFilter')?.value) || 'all';

    const allOrders = Array.isArray(orderHistory) ? orderHistory : [];

    return {
        period: safePeriod,
        cashierOnly,
        selectedMonth,
        customStart,
        customEnd,
        payModeFilter,
        orderTypeFilter,
        orders: allOrders.filter(o => {
            if (!o || _isOrderVoidedForSelling(o)) return false;
            const fDate = (typeof getOrderFilterDate === 'function') ? getOrderFilterDate(o) : String(o.date || '').slice(0, 10);
            let dateOk = true;
            if (safePeriod === 'today') dateOk = (fDate === todayISO);
            else if (safePeriod === 'yesterday') dateOk = (fDate === yesterdayISO);
            else if (safePeriod === 'week') dateOk = (fDate >= weekAgoISO && fDate <= todayISO);
            else if (safePeriod === 'month') dateOk = fDate.startsWith(selectedMonth);
            else if (safePeriod === 'custom') {
                if (customStart && customEnd) dateOk = (fDate >= customStart && fDate <= customEnd);
                else if (customStart) dateOk = (fDate >= customStart);
                else if (customEnd) dateOk = (fDate <= customEnd);
            }
            if (!dateOk) return false;
            if (payModeFilter !== 'all' && String(o.paymentMode || 'Cash').toLowerCase() !== payModeFilter.toLowerCase()) return false;
            if (orderTypeFilter !== 'all' && String(o.orderType || 'Dine-In').toLowerCase() !== orderTypeFilter.toLowerCase()) return false;
            return true;
        })
    };
}

function _syncExecutiveFilterControlsFromSelling(period, label) {
    if (typeof currentDashboardRange !== 'undefined') {
        currentDashboardRange = period;
    }
    if (typeof document !== 'undefined') {
        const rangeLabelEl = document.getElementById('reportActiveRangeLabel');
        if (rangeLabelEl && label) rangeLabelEl.textContent = label;
        _VALID_SELLING_PERIODS.forEach(r => {
            const btn = document.getElementById(`fRange-${r}`);
            if (btn) btn.classList.toggle('active', r === period);
        });
        const customWrap = document.getElementById('reportCustomDateWrap');
        if (customWrap) customWrap.style.display = period === 'custom' ? 'block' : 'none';
    }
}

function openSellingItemsModal(initialPeriod) {
    const cashierOnly = (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode());
    const activeOverviewRange = _VALID_SELLING_PERIODS.includes(currentDashboardRange) ? currentDashboardRange : 'today';
    const chosen = _VALID_SELLING_PERIODS.includes(initialPeriod) ? initialPeriod : activeOverviewRange;
    _sellingItemsModalPeriod = cashierOnly ? 'today' : chosen;
    _sellingItemsModalSort = 'qty';
    if (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body) {
        _sellingItemsLastFocusedEl = document.activeElement;
    }
    const searchEl = document.getElementById('sellingItemsSearchInput');
    if (searchEl) searchEl.value = '';
    renderSellingItemsModal();
    const modal = document.getElementById('sellingItemsModal');
    if (modal) {
        modal.style.display = 'flex';
        const backBtn = modal.querySelector('.selling-items-close-btn');
        if (backBtn && typeof backBtn.focus === 'function') {
            setTimeout(() => { try { backBtn.focus(); } catch (_) {} }, 30);
        }
    }
}
window.openSellingItemsModal = openSellingItemsModal;

function closeSellingItemsModal() {
    const modal = document.getElementById('sellingItemsModal');
    if (modal) modal.style.display = 'none';
    const prevEl = _sellingItemsLastFocusedEl;
    _sellingItemsLastFocusedEl = null;
    if (prevEl && typeof prevEl.focus === 'function') {
        try { prevEl.focus(); } catch (_) {}
    }
}
window.closeSellingItemsModal = closeSellingItemsModal;

function setSellingItemsPeriod(period) {
    const cashierOnly = (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode());
    if (cashierOnly && period !== 'today') {
        if (typeof showToast === 'function') showToast('Cashier view is restricted to Today shift data.', 'info');
        _sellingItemsModalPeriod = 'today';
        if (typeof currentDashboardRange !== 'undefined') currentDashboardRange = 'today';
        renderSellingItemsModal();
        return;
    }
    if (!_VALID_SELLING_PERIODS.includes(period)) return;
    _sellingItemsModalPeriod = period;
    const label = _SELLING_PERIOD_LABELS[period] || 'Today';
    _syncExecutiveFilterControlsFromSelling(period, label);
    if (typeof renderDashboardAnalytics === 'function') {
        renderDashboardAnalytics();
    } else {
        renderSellingItemsModal();
    }
}
window.setSellingItemsPeriod = setSellingItemsPeriod;

function onSellingCustomDateChanged() {
    if (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode()) {
        _sellingItemsModalPeriod = 'today';
        if (typeof currentDashboardRange !== 'undefined') currentDashboardRange = 'today';
        return;
    }
    const sStart = document.getElementById('sellingCustomStartDate')?.value || '';
    const sEnd = document.getElementById('sellingCustomEndDate')?.value || '';
    const dashStart = document.getElementById('reportCustomStartDate');
    const dashEnd = document.getElementById('reportCustomEndDate');
    if (dashStart) dashStart.value = sStart;
    if (dashEnd) dashEnd.value = sEnd;
    _sellingItemsModalPeriod = 'custom';
    _syncExecutiveFilterControlsFromSelling('custom', 'Custom');
    if (typeof renderDashboardAnalytics === 'function') {
        renderDashboardAnalytics();
    } else {
        renderSellingItemsModal();
    }
}
window.onSellingCustomDateChanged = onSellingCustomDateChanged;

function onSellingMonthChanged() {
    if (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode()) {
        _sellingItemsModalPeriod = 'today';
        if (typeof currentDashboardRange !== 'undefined') currentDashboardRange = 'today';
        return;
    }
    const mVal = document.getElementById('sellingMonthInput')?.value || '';
    const dashMonth = document.getElementById('reportDateSelect');
    if (dashMonth && mVal) dashMonth.value = mVal;
    _sellingItemsModalPeriod = 'month';
    _syncExecutiveFilterControlsFromSelling('month', mVal ? `Month (${mVal})` : 'This Month');
    if (typeof renderDashboardAnalytics === 'function') {
        renderDashboardAnalytics();
    } else {
        renderSellingItemsModal();
    }
}
window.onSellingMonthChanged = onSellingMonthChanged;

function onSellingSecondaryFilterChanged() {
    const sPay = document.getElementById('sellingPayModeFilter')?.value || 'all';
    const sType = document.getElementById('sellingOrderTypeFilter')?.value || 'all';
    const dPay = document.getElementById('dashPayModeFilter');
    const dType = document.getElementById('dashOrderTypeFilter');
    if (dPay) dPay.value = sPay;
    if (dType) dType.value = sType;
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('.dashPayFilterPill').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-mode') === sPay);
        });
    }
    if (typeof renderDashboardAnalytics === 'function') {
        renderDashboardAnalytics();
    } else {
        renderSellingItemsModal();
    }
}
window.onSellingSecondaryFilterChanged = onSellingSecondaryFilterChanged;

function setSellingItemsSort(sortBy) {
    _sellingItemsModalSort = (sortBy === 'revenue') ? 'revenue' : 'qty';
    renderSellingItemsModal();
}
window.setSellingItemsSort = setSellingItemsSort;

function debouncedRenderSellingItemsModal() {
    if (_sellingItemsSearchTimer) clearTimeout(_sellingItemsSearchTimer);
    _sellingItemsSearchTimer = setTimeout(() => {
        _sellingItemsSearchTimer = null;
        renderSellingItemsModal();
    }, 160);
}
window.debouncedRenderSellingItemsModal = debouncedRenderSellingItemsModal;

function renderSellingItemsModal() {
    if (typeof document === 'undefined') return;
    const activeOverviewRange = _VALID_SELLING_PERIODS.includes(currentDashboardRange) ? currentDashboardRange : _sellingItemsModalPeriod;
    const {
        period,
        cashierOnly,
        selectedMonth,
        customStart,
        customEnd,
        payModeFilter,
        orderTypeFilter,
        orders
    } = _filterOrdersForSellingPeriod(activeOverviewRange);
    _sellingItemsModalPeriod = period;

    // 1. Sync period pills & Cashier RBAC state
    const pillsWrap = document.getElementById('sellingItemsPeriodPills');
    if (pillsWrap) {
        pillsWrap.querySelectorAll('.selling-period-pill').forEach(btn => {
            const p = btn.getAttribute('data-period');
            const isRestricted = cashierOnly && p !== 'today';
            btn.style.display = isRestricted ? 'none' : '';
            btn.classList.toggle('active', p === period);
            btn.setAttribute('aria-pressed', p === period ? 'true' : 'false');
        });
    }

    // 2. Sync Custom date inputs, Month picker, Payment & Order Type dropdowns with Executive Overview
    const customRow = document.getElementById('sellingCustomDateRow');
    if (customRow) customRow.style.display = (!cashierOnly && period === 'custom') ? 'flex' : 'none';
    const monthRow = document.getElementById('sellingMonthPickerRow');
    if (monthRow) monthRow.style.display = (!cashierOnly && period === 'month') ? 'flex' : 'none';
    if (!cashierOnly) {
        const sStartEl = document.getElementById('sellingCustomStartDate');
        const sEndEl = document.getElementById('sellingCustomEndDate');
        if (sStartEl && sStartEl.value !== customStart) sStartEl.value = customStart;
        if (sEndEl && sEndEl.value !== customEnd) sEndEl.value = customEnd;
        const sMonthEl = document.getElementById('sellingMonthInput');
        if (sMonthEl && selectedMonth && sMonthEl.value !== selectedMonth) sMonthEl.value = selectedMonth;
    }

    const sPayEl = document.getElementById('sellingPayModeFilter');
    const sTypeEl = document.getElementById('sellingOrderTypeFilter');
    if (sPayEl && sPayEl.value !== payModeFilter) sPayEl.value = payModeFilter;
    if (sTypeEl && sTypeEl.value !== orderTypeFilter) sTypeEl.value = orderTypeFilter;

    // 3. Sync sort toggle buttons
    const qtyBtn = document.getElementById('sellingSortQtyBtn');
    const revBtn = document.getElementById('sellingSortRevBtn');
    if (qtyBtn) {
        qtyBtn.classList.toggle('active', _sellingItemsModalSort === 'qty');
        qtyBtn.setAttribute('aria-pressed', _sellingItemsModalSort === 'qty' ? 'true' : 'false');
    }
    if (revBtn) {
        revBtn.classList.toggle('active', _sellingItemsModalSort === 'revenue');
        revBtn.setAttribute('aria-pressed', _sellingItemsModalSort === 'revenue' ? 'true' : 'false');
    }

    const query = (document.getElementById('sellingItemsSearchInput')?.value || '').trim();
    const items = aggregateSellingItems(orders, { sortBy: _sellingItemsModalSort, query });

    // 4. Build Executive Overview filter summary badge & subtitle
    let rangeDesc = _SELLING_PERIOD_LABELS[period] || 'Today';
    if (period === 'month' && selectedMonth) rangeDesc = `Month (${selectedMonth})`;
    if (period === 'custom' && (customStart || customEnd)) {
        rangeDesc = `${customStart || '...'} to ${customEnd || '...'}`;
    }
    const filterTokens = [rangeDesc];
    if (payModeFilter !== 'all') filterTokens.push(payModeFilter);
    if (orderTypeFilter !== 'all') filterTokens.push(orderTypeFilter);

    const dlBtnEl = document.getElementById('sellingItemsDownloadBtn');
    if (dlBtnEl) {
        dlBtnEl.style.display = cashierOnly ? 'none' : 'inline-flex';
        const filterSummaryLabel = filterTokens.join(' · ');
        dlBtnEl.setAttribute('aria-label', `Download selling items CSV for ${filterSummaryLabel}`);
        dlBtnEl.setAttribute('title', `Download CSV (${filterSummaryLabel})`);
        dlBtnEl.classList.toggle('is-empty', items.length === 0);
    }

    const subEl = document.getElementById('sellingItemsModalSub');
    if (subEl) {
        subEl.textContent = `${filterTokens.join(' · ')} — Sorted by ${_sellingItemsModalSort === 'revenue' ? 'Price / Revenue' : 'Sold Quantity'}`;
    }

    const totalQty = items.reduce((acc, it) => acc + it.qty, 0);
    const totalRev = items.reduce((acc, it) => acc + it.revenue, 0);
    const summaryEl = document.getElementById('sellingItemsSummaryStrip');
    if (summaryEl) {
        summaryEl.innerHTML = `
            <div class="selling-summary-metric"><span>Items Sold</span><strong>${items.length}</strong></div>
            <div class="selling-summary-metric"><span>Total Qty</span><strong>${totalQty}</strong></div>
            <div class="selling-summary-metric"><span>Total Revenue</span><strong>₹ ${totalRev.toFixed(0)}</strong></div>
        `;
    }

    const listEl = document.getElementById('sellingItemsModalList');
    if (!listEl) return;

    if (items.length === 0) {
        listEl.innerHTML = `
            <div class="selling-items-empty">
                ${query ? `No sold items matching "${escapeHtml(query)}" for ${escapeHtml(filterTokens.join(' · '))}.` : `No items sold for ${escapeHtml(filterTokens.join(' · '))}.`}
            </div>
        `;
        return;
    }

    const shareDenominator = _sellingItemsModalSort === 'revenue' ? (totalRev || 1) : (totalQty || 1);
    listEl.innerHTML = items.map((item, idx) => {
        const rankCls = idx === 0 ? 'rank-gold' : (idx === 1 ? 'rank-silver' : (idx === 2 ? 'rank-bronze' : 'rank-plain'));
        const unitLabel = item.unitPrice > 0 ? `₹ ${item.unitPrice.toFixed(0)} / unit` : 'Unit price N/A';
        const catBadge = item.category ? `<span class="selling-item-cat-pill">${escapeHtml(item.category)}</span>` : '';
        const revLabel = item.revenue > 0 ? `₹ ${item.revenue.toFixed(2)}` : '—';
        const metricVal = _sellingItemsModalSort === 'revenue' ? item.revenue : item.qty;
        const rawPct = shareDenominator > 0 ? Math.round((metricVal / shareDenominator) * 100) : 0;
        const displayPct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
        const sharePct = displayPct > 0 ? Math.max(2, displayPct) : 0;
        return `
            <div class="selling-item-row">
                <div class="selling-item-left">
                    <span class="selling-rank-badge ${rankCls}">${idx + 1}</span>
                    <div class="selling-item-meta">
                        <div class="selling-item-name-line">
                            <span class="selling-item-name">${escapeHtml(item.name)}</span>
                            ${catBadge}
                        </div>
                        <div class="selling-item-sub">${unitLabel} · ${displayPct}% share</div>
                        <div class="selling-share-track"><div class="selling-share-fill" style="width: ${sharePct}%;"></div></div>
                    </div>
                </div>
                <div class="selling-item-right">
                    <span class="selling-item-qty-pill">${item.qty} sold</span>
                    <span class="selling-item-rev">${revLabel}</span>
                </div>
            </div>
        `;
    }).join('');
}
window.renderSellingItemsModal = renderSellingItemsModal;

function _csvEscapeSellingCell(val) {
    const raw = String(val ?? '').replace(/\r\n|\r|\n/g, ' ');
    const safe = (/^[=+\-@\t\r]/.test(raw) || /^[=+\-@]/.test(raw.trimStart())) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
}

function buildSellingItemsCSV(items, meta = {}) {
    const list = Array.isArray(items) ? items : [];
    const sortBy = meta.sortBy === 'revenue' ? 'revenue' : 'qty';
    const shopName = String(meta.shopName || 'Billnaw POS').trim() || 'Billnaw POS';
    const filterSummary = String(meta.filterSummary || 'Today').trim();
    const searchQuery = String(meta.searchQuery || '').trim();
    const totalQty = list.reduce((acc, it) => acc + (Number(it.qty) || 0), 0);
    const totalRev = list.reduce((acc, it) => acc + (Number(it.revenue) || 0), 0);
    const shareDenominator = sortBy === 'revenue' ? (totalRev || 1) : (totalQty || 1);

    const lines = [
        [_csvEscapeSellingCell('Shop'), _csvEscapeSellingCell(shopName)].join(','),
        [_csvEscapeSellingCell('Filter'), _csvEscapeSellingCell(filterSummary)].join(','),
        [_csvEscapeSellingCell('Sorted By'), _csvEscapeSellingCell(sortBy === 'revenue' ? 'Price / Revenue' : 'Sold Quantity')].join(',')
    ];
    if (searchQuery) {
        lines.push([_csvEscapeSellingCell('Search Query'), _csvEscapeSellingCell(searchQuery)].join(','));
    }
    lines.push('');
    lines.push('Rank,Item Name,Category,Unit Price (INR),Qty Sold,Total Revenue (INR),Share (%)');

    list.forEach((item, idx) => {
        const rawQty = Number(item.qty);
        const rawRev = Number(item.revenue);
        const rawUnit = Number(item.unitPrice);
        const qty = Number.isFinite(rawQty) ? rawQty : 0;
        const rev = Number.isFinite(rawRev) ? rawRev : 0;
        const unit = Number.isFinite(rawUnit) ? rawUnit : 0;
        const metricVal = sortBy === 'revenue' ? rev : qty;
        const rawPct = shareDenominator > 0 ? Math.round((metricVal / shareDenominator) * 100) : 0;
        const sharePct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
        lines.push([
            idx + 1,
            _csvEscapeSellingCell(item.name || ''),
            _csvEscapeSellingCell(item.category || ''),
            unit.toFixed(2),
            qty,
            rev.toFixed(2),
            `${sharePct}%`
        ].join(','));
    });

    lines.push([
        '',
        _csvEscapeSellingCell(`TOTAL (${list.length} items)`),
        '""',
        '',
        totalQty,
        totalRev.toFixed(2),
        list.length > 0 ? '100%' : '0%'
    ].join(','));

    return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
window.buildSellingItemsCSV = buildSellingItemsCSV;

function downloadSellingItemsReport() {
    if (typeof isCashierTodayOnlyMode === 'function' && isCashierTodayOnlyMode()) {
        if (typeof showToast === 'function') showToast('CSV export is restricted to Admin.', 'error');
        return false;
    }
    const activeOverviewRange = _VALID_SELLING_PERIODS.includes(currentDashboardRange) ? currentDashboardRange : _sellingItemsModalPeriod;
    const {
        period,
        selectedMonth,
        customStart,
        customEnd,
        payModeFilter,
        orderTypeFilter,
        orders
    } = _filterOrdersForSellingPeriod(activeOverviewRange);

    const query = (typeof document !== 'undefined' && document.getElementById('sellingItemsSearchInput')?.value || '').trim();
    const items = aggregateSellingItems(orders, { sortBy: _sellingItemsModalSort, query });
    if (items.length === 0) {
        if (typeof showToast === 'function') showToast('No selling items found in this filter to download.', 'info');
        return false;
    }

    let rangeDesc = _SELLING_PERIOD_LABELS[period] || 'Today';
    let rangeSlug = period || 'today';
    if (period === 'month' && selectedMonth) {
        rangeDesc = `Month (${selectedMonth})`;
        rangeSlug = `month_${selectedMonth}`;
    } else if (period === 'custom' && (customStart || customEnd)) {
        rangeDesc = `${customStart || '...'} to ${customEnd || '...'}`;
        rangeSlug = `custom_${customStart || 'start'}_to_${customEnd || 'end'}`;
    } else if (period === 'today') {
        const todayStr = (typeof getLocalISODate === 'function') ? getLocalISODate() : new Date().toISOString().slice(0, 10);
        rangeSlug = `today_${todayStr}`;
    }

    const filterTokens = [rangeDesc];
    const slugParts = [rangeSlug];
    if (payModeFilter !== 'all') {
        filterTokens.push(payModeFilter);
        slugParts.push(payModeFilter);
    }
    if (orderTypeFilter !== 'all') {
        filterTokens.push(orderTypeFilter);
        slugParts.push(orderTypeFilter);
    }

    const shopName = (typeof shopProfile !== 'undefined' && shopProfile && shopProfile.name)
        ? String(shopProfile.name).trim()
        : ((typeof window !== 'undefined' && window.shopProfile && window.shopProfile.name) ? String(window.shopProfile.name).trim() : 'Billnaw POS');
    const csvContent = buildSellingItemsCSV(items, {
        shopName,
        filterSummary: filterTokens.join(' · '),
        sortBy: _sellingItemsModalSort,
        searchQuery: query
    });

    const sanitizeSlug = (s) => String(s || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
    const shopSlug = sanitizeSlug(shopName) || 'Billnaw';
    const filterSlug = slugParts.map(sanitizeSlug).filter(Boolean).join('_') || 'report';
    const filename = `${shopSlug}_SellingItems_${filterSlug}.csv`;

    if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof document !== 'undefined') {
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const objectUrl = URL.createObjectURL(blob);
        try {
            const link = document.createElement('a');
            link.href = objectUrl;
            link.setAttribute('download', filename);
            if (document.body && typeof document.body.appendChild === 'function') {
                document.body.appendChild(link);
                try {
                    link.click();
                } finally {
                    document.body.removeChild(link);
                }
            } else if (typeof link.click === 'function') {
                link.click();
            }
        } finally {
            if (typeof URL.revokeObjectURL === 'function') {
                setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch (_) {} }, 1000);
            }
        }
    }
    if (typeof showToast === 'function') showToast(`Selling items CSV downloaded (${filterTokens.join(' · ')})`, 'success');
    return { filename, count: items.length, csv: csvContent };
}
window.downloadSellingItemsReport = downloadSellingItemsReport;

async function ensureChartJsLoaded() {
    if (window.Chart) return true;
    if (typeof loadLazyScript !== 'function') return false;
    try {
        await loadLazyScript('js/vendor/chart.umd.min.js?v=3023');
        return Boolean(window.Chart);
    } catch (localErr) {
        try {
            await loadLazyScript('https://cdn.jsdelivr.net/npm/chart.js');
            return Boolean(window.Chart);
        } catch (e) {
            console.warn("Could not lazy-load Chart.js:", e);
            return false;
        }
    }
}

async function renderDashboardChart(orders, expenses, selectedMonth) {
    const ctx = document.getElementById('monthlySalesChart');
    if (!ctx) return;

    const loaded = await ensureChartJsLoaded();
    if (!loaded || !window.Chart) return;

    let labels = [];
    let salesData = [];
    let expenseData = [];

    if (currentDashboardRange === 'today' || currentDashboardRange === 'yesterday') {
        for (let h = 8; h <= 23; h++) {
            const hourLabel = `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
            labels.push(hourLabel);
            
            const salesHour = orders.filter(o => {
                const timeMatch = o.date.match(/(\d+):(\d+):?(\d+)?\s*(AM|PM)?/i);
                if (timeMatch) {
                    let hour = parseInt(timeMatch[1]);
                    const ampm = timeMatch[4];
                    if (ampm && ampm.toUpperCase() === 'PM' && hour < 12) hour += 12;
                    if (ampm && ampm.toUpperCase() === 'AM' && hour === 12) hour = 0;
                    return hour === h;
                }
                return false;
            }).reduce((sum, o) => sum + (Number(o.amount) || 0), 0);

            salesData.push(salesHour);
            expenseData.push(0);
        }
    } else if (currentDashboardRange === 'week') {
        for (let i = 6; i >= 0; i--) {
            const dt = new Date();
            dt.setDate(dt.getDate() - i);
            const iso = getLocalISODate(dt);
            const dayLabel = dt.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' });
            labels.push(dayLabel);
            
            const dSales = orders.filter(o => getOrderFilterDate(o) === iso).reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
            const dExp = expenses.filter(e => getExpenseFilterDate(e) === iso).reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
            salesData.push(dSales);
            expenseData.push(dExp);
        }
    } else {
        const [yearStr, monthStr] = selectedMonth.split('-');
        const year = parseInt(yearStr);
        const month = parseInt(monthStr);
        const daysInMonth = new Date(year, month, 0).getDate();

        for (let i = 1; i <= daysInMonth; i++) {
            const dayStr = String(i).padStart(2, '0');
            const targetDate = `${selectedMonth}-${dayStr}`;
            labels.push(dayStr);
            
            const dSales = orders.filter(o => getOrderFilterDate(o) === targetDate).reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
            const dExp = expenses.filter(e => getExpenseFilterDate(e) === targetDate).reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
            salesData.push(dSales);
            expenseData.push(dExp);
        }
    }

    if (monthlyChartInstance) {
        monthlyChartInstance.destroy();
    }

    monthlyChartInstance = new Chart(ctx.getContext('2d'), {
        type: 'bar',
        data: {
            labels: labels,
            datasets: [
                {
                    label: 'Revenue (₹)',
                    data: salesData,
                    backgroundColor: 'rgba(58, 125, 68, 0.85)',
                    borderColor: '#3A7D44',
                    borderWidth: 1,
                    borderRadius: 4
                },
                {
                    label: 'Expenses (₹)',
                    data: expenseData,
                    backgroundColor: 'rgba(181, 59, 59, 0.85)',
                    borderColor: '#B53B3B',
                    borderWidth: 1,
                    borderRadius: 4
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                y: {
                    beginAtZero: true,
                    grid: { color: 'rgba(0, 0, 0, 0.05)' },
                    ticks: { callback: val => `₹ ${val}` }
                },
                x: {
                    grid: { display: false }
                }
            },
            plugins: {
                legend: { position: 'top', labels: { boxWidth: 12, font: { size: 11, weight: 'bold' } } },
                tooltip: {
                    callbacks: {
                        label: ctx => ` ${ctx.dataset.label}: ₹ ${ctx.parsed.y.toFixed(2)}`
                    }
                }
            }
        }
    });

    // Render interactive Donut chart alongside bar timeline
    await renderDonutChart(orders, expenses);
}
window.renderDashboardChart = renderDashboardChart;

let donutChartInstance = null;
let currentDonutDataset = 'margin'; // 'margin' | 'category' | 'payment' | 'channel'
let lastDonutOrders = [];
let lastDonutExpenses = [];

function getCategoryForDishName(dishName) {
    if (!dishName) return 'General';
    const liveMenu = (typeof menuItems !== 'undefined' && Array.isArray(menuItems))
        ? menuItems
        : ((typeof window !== 'undefined' && Array.isArray(window.menuItems)) ? window.menuItems : null);
    if (liveMenu) {
        const found = liveMenu.find(m => m && m.name && m.name.toLowerCase() === dishName.toLowerCase());
        if (found && found.category) return found.category;
    }
    const lower = dishName.toLowerCase();
    if (lower.includes('chai') || lower.includes('tea') || lower.includes('coffee') || lower.includes('shake') || lower.includes('juice') || lower.includes('drink')) return 'Beverages';
    if (lower.includes('samosa') || lower.includes('roll') || lower.includes('sandwich') || lower.includes('burger') || lower.includes('fries') || lower.includes('snack')) return 'Snacks';
    if (lower.includes('biryani') || lower.includes('rice') || lower.includes('thali') || lower.includes('curry') || lower.includes('meal')) return 'Mains';
    if (lower.includes('cake') || lower.includes('brownie') || lower.includes('pastry') || lower.includes('sweet') || lower.includes('dessert')) return 'Desserts';
    return 'Specialties';
}

async function renderDonutChart(orders, expenses) {
    if (orders) lastDonutOrders = orders;
    if (expenses) lastDonutExpenses = expenses;

    const canvas = document.getElementById('dashDonutChart') || document.getElementById('revenueDistributionDonut');
    if (!canvas) return;

    const loaded = await ensureChartJsLoaded();
    if (!loaded || !window.Chart) return;

    let labels = [];
    let datasetData = [];
    let backgroundColors = [];
    let isCurrency = true;

    if (currentDonutDataset === 'margin') {
        const totalSales = (lastDonutOrders || []).reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
        const totalExp = (lastDonutExpenses || []).reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
        const netProfit = Math.max(0, totalSales - totalExp);

        if (totalSales === 0 && totalExp === 0) {
            labels = ['No Financial Data'];
            datasetData = [1];
            backgroundColors = ['#E2E8F0'];
            isCurrency = false;
        } else {
            labels = ['Net Margin (Profit)', 'Operating Expenses'];
            datasetData = [netProfit, totalExp];
            backgroundColors = ['#143832', '#B53B3B'];
        }
    } else if (currentDonutDataset === 'category') {
        const catMap = {};
        (lastDonutOrders || []).forEach(o => {
            if (Array.isArray(o.rawItems)) {
                o.rawItems.forEach(i => {
                    const cat = i.category || getCategoryForDishName(i.name) || 'General Menu';
                    const rev = (Number(i.price) || 0) * (Number(i.qty) || 1);
                    catMap[cat] = (catMap[cat] || 0) + rev;
                });
            } else if (o.items) {
                const parts = o.items.split(',');
                parts.forEach(p => {
                    const match = p.match(/(.+?)\s*\(x(\d+)\)/);
                    if (match) {
                        const name = match[1].trim();
                        const cat = getCategoryForDishName(name) || 'General Menu';
                        const qty = parseInt(match[2]) || 1;
                        catMap[cat] = (catMap[cat] || 0) + (qty * 50);
                    }
                });
            }
        });

        const sortedCats = Object.entries(catMap).sort((a, b) => b[1] - a[1]);
        if (sortedCats.length === 0) {
            labels = ['No Category Sales'];
            datasetData = [1];
            backgroundColors = ['#E2E8F0'];
            isCurrency = false;
        } else {
            labels = sortedCats.map(c => c[0]);
            datasetData = sortedCats.map(c => c[1]);
            const palette = ['#143832', '#2D6A4F', '#52796F', '#E76F51', '#F4A261', '#2A9D8F', '#457B9D', '#1D3557'];
            backgroundColors = labels.map((_, i) => palette[i % palette.length]);
        }
    } else if (currentDonutDataset === 'payment') {
        const payMap = { 'Cash': 0, 'UPI': 0, 'Card': 0, 'Khata': 0 };
        (lastDonutOrders || []).forEach(o => {
            const mode = (o.paymentMode || 'Cash').trim().toUpperCase();
            const normalized = mode === 'UPI' ? 'UPI' : (mode === 'CARD' ? 'Card' : (mode === 'KHATA' ? 'Khata' : 'Cash'));
            payMap[normalized] = (payMap[normalized] || 0) + (Number(o.amount) || 0);
        });

        labels = payMap['Khata'] > 0 ? ['Cash', 'UPI', 'Card', 'Khata'] : ['Cash', 'UPI', 'Card'];
        datasetData = payMap['Khata'] > 0 ? [payMap['Cash'], payMap['UPI'], payMap['Card'], payMap['Khata']] : [payMap['Cash'], payMap['UPI'], payMap['Card']];
        backgroundColors = payMap['Khata'] > 0 ? ['#2D6A4F', '#4361EE', '#F77F00', '#DC2626'] : ['#2D6A4F', '#4361EE', '#F77F00'];
        if (datasetData.every(v => v === 0)) {
            labels = ['No Payment Data'];
            datasetData = [1];
            backgroundColors = ['#E2E8F0'];
            isCurrency = false;
        }
    } else if (currentDonutDataset === 'channel') {
        const typeMap = { 'Dine-In': 0, 'Takeaway': 0 };
        (lastDonutOrders || []).forEach(o => {
            const isTakeaway = (o.orderType && o.orderType.toLowerCase() === 'takeaway') || (o.table === 'Takeaway');
            const key = isTakeaway ? 'Takeaway' : 'Dine-In';
            typeMap[key] = (typeMap[key] || 0) + (Number(o.amount) || 0);
        });

        labels = ['Dine-In', 'Takeaway'];
        datasetData = [typeMap['Dine-In'], typeMap['Takeaway']];
        backgroundColors = ['#143832', '#E76F51'];
        if (datasetData.every(v => v === 0)) {
            labels = ['No Channel Data'];
            datasetData = [1];
            backgroundColors = ['#E2E8F0'];
            isCurrency = false;
        }
    }

    if (donutChartInstance) {
        donutChartInstance.destroy();
        donutChartInstance = null;
    }

    donutChartInstance = new Chart(canvas.getContext('2d'), {
        type: 'doughnut',
        data: {
            labels: labels,
            datasets: [{
                data: datasetData,
                backgroundColor: backgroundColors,
                borderWidth: 2,
                borderColor: '#FFFFFF',
                hoverOffset: 4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '65%',
            plugins: {
                legend: {
                    position: 'bottom',
                    labels: {
                        boxWidth: 10,
                        padding: 8,
                        font: { size: 11, weight: 'bold' }
                    }
                },
                tooltip: {
                    callbacks: {
                        label: ctx => {
                            if (!isCurrency) return ` ${ctx.label}`;
                            return ` ${ctx.label}: ₹ ${Number(ctx.raw).toFixed(2)}`;
                        }
                    }
                }
            }
        }
    });

    // Update Central Donut Total and Percentage in hole (Decision 2)
    const centerValEl = document.getElementById('donutCenterValue');
    const centerLabelEl = document.getElementById('donutCenterLabel');
    const centerSubEl = document.getElementById('donutCenterSub');

    if (centerValEl && centerLabelEl) {
        if (currentDonutDataset === 'margin') {
            const totalRev = (lastDonutOrders || []).reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
            const totalExp = (lastDonutExpenses || []).reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
            const netProfit = Math.max(0, totalRev - totalExp);
            const marginPct = totalRev > 0 ? Math.round((netProfit / totalRev) * 100) : 0;
            centerLabelEl.innerText = "Net Margin";
            centerValEl.innerText = `₹ ${Math.round(netProfit).toLocaleString('en-IN')}`;
            if (centerSubEl) centerSubEl.innerText = `${marginPct}% Margin`;
        } else if (currentDonutDataset === 'category') {
            const catSum = isCurrency ? datasetData.reduce((sum, v) => sum + (Number(v) || 0), 0) : 0;
            centerLabelEl.innerText = "Category Total";
            centerValEl.innerText = `₹ ${Math.round(catSum).toLocaleString('en-IN')}`;
            const topPct = (isCurrency && catSum > 0) ? Math.round(((datasetData[0] || 0) / catSum) * 100) : 0;
            if (centerSubEl) centerSubEl.innerText = `${topPct}% Top Share`;
        } else if (currentDonutDataset === 'payment') {
            const paySum = isCurrency ? datasetData.reduce((sum, v) => sum + (Number(v) || 0), 0) : 0;
            centerLabelEl.innerText = "Settled Total";
            centerValEl.innerText = `₹ ${Math.round(paySum).toLocaleString('en-IN')}`;
            const cashVal = isCurrency ? (Number(datasetData[0]) || 0) : 0;
            const cashPct = (isCurrency && paySum > 0) ? Math.round((cashVal / paySum) * 100) : 0;
            if (centerSubEl) centerSubEl.innerText = `${cashPct}% Cash`;
        } else if (currentDonutDataset === 'channel') {
            const chanSum = isCurrency ? datasetData.reduce((sum, v) => sum + (Number(v) || 0), 0) : 0;
            centerLabelEl.innerText = "Orders Volume";
            centerValEl.innerText = `₹ ${Math.round(chanSum).toLocaleString('en-IN')}`;
            const dineInVal = isCurrency ? (Number(datasetData[0]) || 0) : 0;
            const dineInPct = (isCurrency && chanSum > 0) ? Math.round((dineInVal / chanSum) * 100) : 0;
            if (centerSubEl) centerSubEl.innerText = `${dineInPct}% Dine-In`;
        }
    }
}
window.renderDonutChart = renderDonutChart;
window.renderDashboardDonut = renderDonutChart;

function toggleDonutDataset(datasetType) {
    currentDonutDataset = datasetType || 'margin';
    document.querySelectorAll('.donut-pill').forEach(btn => {
        if (btn.getAttribute('data-donut') === currentDonutDataset) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });
    renderDonutChart(lastDonutOrders, lastDonutExpenses);
}
window.toggleDonutDataset = toggleDonutDataset;

function renderStatements() {
    renderDashboardAnalytics();
}
window.renderStatements = renderStatements;

function exportFilteredSalesCSV() {
    if (isCashierTodayOnlyMode()) return showToast("CSV export is restricted to Admin.", "error");
    if (orderHistory.length === 0) return showToast("No sales data available to export.");

    const todayISO = getLocalISODate();
    const d = new Date(); d.setDate(d.getDate() - 1);
    const yesterdayISO = getLocalISODate(d);
    const weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
    const weekAgoISO = getLocalISODate(weekAgo);
    const selectedMonth = document.getElementById('reportDateSelect')?.value || getLocalISOMonth();
    const customStart = document.getElementById('reportCustomStartDate')?.value || '';
    const customEnd = document.getElementById('reportCustomEndDate')?.value || '';
    const payFilter = (document.getElementById('dashPayModeFilter')?.value || 'All').trim();
    const typeFilter = (document.getElementById('dashOrderTypeFilter')?.value || 'All').trim();
    const searchQ = (document.getElementById('dashSearchInput')?.value || '').trim().toLowerCase();

    const _isVoided = (o) => Boolean(o && (String(o.status || '').toUpperCase() === 'VOID' || o.isVoided === true || o.voided === true || (o.void_audit && typeof o.void_audit === 'object') || (typeof isOrderVoided === 'function' && isOrderVoided(o))));

    let exportSet = orderHistory.filter(o => {
        if (_isVoided(o)) return false;
        const fDate = getOrderFilterDate(o);
        if (currentDashboardRange === 'today' && fDate !== todayISO) return false;
        if (currentDashboardRange === 'yesterday' && fDate !== yesterdayISO) return false;
        if (currentDashboardRange === 'week' && !(fDate >= weekAgoISO && fDate <= todayISO)) return false;
        if (currentDashboardRange === 'month' && !fDate.startsWith(selectedMonth)) return false;
        if (currentDashboardRange === 'custom') {
            if (customStart && customEnd && !(fDate >= customStart && fDate <= customEnd)) return false;
            else if (customStart && !customEnd && fDate < customStart) return false;
            else if (!customStart && customEnd && fDate > customEnd) return false;
        }
        if (payFilter && payFilter.toLowerCase() !== 'all' && String(o.paymentMode || 'Cash').toLowerCase() !== payFilter.toLowerCase()) return false;
        if (typeFilter && typeFilter.toLowerCase() !== 'all' && String(o.orderType || 'Dine-In').toLowerCase() !== typeFilter.toLowerCase()) return false;
        if (searchQ) {
            const hay = `${o.billNo || ''} ${o.customer || ''} ${o.items || ''} ${o.table || ''} ${o.biller || ''}`.toLowerCase();
            if (!hay.includes(searchQ)) return false;
        }
        return true;
    });

    if (exportSet.length === 0) return showToast("No transactions found in this period to download.");

    let csv = "Invoice No,Date & Time,Table / Type,Order Type,Payment Mode,Customer Name,Biller / Staff,Subtotal (INR),GST Tax (INR),Total Amount (INR),Items Summary\n";

    exportSet.forEach(o => {
        const itemsClean = `"${String(o.items || '').replace(/"/g, '""')}"`;
        const custClean = `"${String(o.customer || 'Walk-in').replace(/"/g, '""')}"`;
        const billerClean = `"${String(o.biller || 'Staff').replace(/"/g, '""')}"`;
        const tableClean = `"${String(o.table || 'Takeaway').replace(/"/g, '""')}"`;
        const amtNum = Number(o.amount || 0);
        const subNum = (o.subtotal !== undefined && o.subtotal !== null && !isNaN(Number(o.subtotal))) ? Number(o.subtotal) : amtNum;
        const taxNum = Number(o.tax || 0);

        csv += `"${o.billNo || ''}","${o.date || ''}","${tableClean}","${o.orderType || 'Dine-In'}","${o.paymentMode || 'Cash'}",${custClean},${billerClean},${subNum.toFixed(2)},${taxNum.toFixed(2)},${amtNum.toFixed(2)},${itemsClean}\n`;
    });

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.setAttribute('download', `RoyalCafe_Sales_${currentDashboardRange}_${getLocalISODate()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast("📥 Sales report downloaded!");
}
window.exportFilteredSalesCSV = exportFilteredSalesCSV;

function exportExpensesCSV() {
    if (_blockCashierDashboardAction('Expenses CSV export is restricted to Admin.')) return;
    if (dailyExpenses.length === 0) return showToast("No expenses recorded yet.");

    let csv = "Date,Time,Expense / Vendor Name,Category,Payment Mode,Cost (INR)\n";
    dailyExpenses.forEach(e => {
        const nameClean = `"${(e.name || '').replace(/"/g, '""')}"`;
        csv += `"${e.date}","${e.time || ''}",${nameClean},"${e.category || 'Supplies'}","${e.paymentMode || 'Cash'}",${e.cost.toFixed(2)}\n`;
    });

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.setAttribute('download', `RoyalCafe_Expenses_${getLocalISODate()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast("📥 Expenses log downloaded!");
}
window.exportExpensesCSV = exportExpensesCSV;

/**
 * Generates and saves daily closing summary to reports/{date} in Firestore and IndexedDB.
 * Contains Total Sales, Total Tax, Payment split, Expenses, and Net Drawer amount.
 * @param {string} [targetDate] - ISO date string YYYY-MM-DD (defaults to today)
 * @returns {Promise<object>} The saved daily closing report
 */
async function saveDailyClosingSummary(targetDate = null) {
    if (_blockCashierDashboardAction('Daily closing summary writes are restricted to Admin/Manager.')) return null;
    const todayISO = targetDate || ((typeof getLocalISODate === 'function') ? getLocalISODate() : new Date().toISOString().slice(0, 10));
    const targetOrders = (Array.isArray(orderHistory) ? orderHistory : []).filter(o => {
        if (o && (String(o.status || '').toUpperCase() === 'VOID' || o.isVoided === true || o.voided === true || (o.void_audit && typeof o.void_audit === 'object') || (typeof isOrderVoided === 'function' && isOrderVoided(o)))) return false;
        const fDate = (typeof getOrderFilterDate === 'function') ? getOrderFilterDate(o) : (o.filterDate || (o.date && o.date.slice(0, 10)));
        return fDate === todayISO;
    });

    const targetExpenses = (Array.isArray(dailyExpenses) ? dailyExpenses : []).filter(e => {
        const fDate = (typeof getExpenseFilterDate === 'function') ? getExpenseFilterDate(e) : (e.filterDate || (e.date && e.date.slice(0, 10)));
        return fDate === todayISO;
    });

    const totalGross = targetOrders.reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const totalExp = targetExpenses.reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
    const totalTax = targetOrders.reduce((sum, o) => sum + (Number(o.tax) || 0), 0);

    const cashSales = targetOrders.filter(o => (o.paymentMode || 'Cash').toLowerCase() === 'cash').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const upiSales = targetOrders.filter(o => (o.paymentMode || '').toLowerCase() === 'upi').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const cardSales = targetOrders.filter(o => (o.paymentMode || '').toLowerCase() === 'card').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const khataSales = targetOrders.filter(o => (o.paymentMode || '').toLowerCase() === 'khata').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);

    const dineInCount = targetOrders.filter(o => (o.orderType || 'Dine-In') === 'Dine-In').length;
    const takeawayCount = targetOrders.filter(o => (o.orderType || '') === 'Takeaway').length;

    const netCashInDrawer = cashSales - totalExp;
    const netProfit = totalGross - totalExp;

    const storeCode = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                      localStorage.getItem('billnaw_store_code') ||
                      localStorage.getItem('billnaw_shop_code') ||
                      (typeof shopProfile !== 'undefined' && (shopProfile?.storeCode || shopProfile?.id)) ||
                      '';

    const closingSummary = {
        date: todayISO,
        storeCode,
        totalSales: Number(totalGross.toFixed(2)),
        totalGross: Number(totalGross.toFixed(2)),
        totalTax: Number(totalTax.toFixed(2)),
        totalExpenses: Number(totalExp.toFixed(2)),
        netCashInDrawer: Number(netCashInDrawer.toFixed(2)),
        netProfit: Number(netProfit.toFixed(2)),
        totalOrders: targetOrders.length,
        orderCount: targetOrders.length,
        paymentSplit: {
            cash: Number(cashSales.toFixed(2)),
            upi: Number(upiSales.toFixed(2)),
            card: Number(cardSales.toFixed(2)),
            khata: Number(khataSales.toFixed(2))
        },
        paymentBreakdown: {
            cash: Number(cashSales.toFixed(2)),
            upi: Number(upiSales.toFixed(2)),
            card: Number(cardSales.toFixed(2)),
            khata: Number(khataSales.toFixed(2))
        },
        orderTypeSplit: {
            dineIn: dineInCount,
            takeaway: takeawayCount
        },
        orderTypeBreakdown: {
            dineIn: dineInCount,
            takeaway: takeawayCount
        },
        closedBy: (typeof currentStaff !== 'undefined' && currentStaff?.name) || 'Admin',
        closedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    // 1. Local IndexedDB Persistence
    if (typeof idb !== 'undefined' && idb.set) {
        try {
            await idb.set(`cafe_report_${todayISO}`, closingSummary);
            const existingReports = (await idb.get('cafe_reports')) || {};
            existingReports[todayISO] = closingSummary;
            await idb.set('cafe_reports', existingReports);
        } catch (e) {
            console.warn('[REPORT] Local IndexedDB save notice:', e);
        }
    }

    // 2. Direct Firestore Subcollection Persistence: /shops/{storeCode}/reports/{YYYY-MM-DD}
    if (window.firestoreDB && window.firestoreDoc && window.firestoreSetDoc) {
        try {
            const reportDocRef = (typeof getStoreSubdocRef === 'function')
                ? getStoreSubdocRef('reports', todayISO)
                : null;
            if (reportDocRef) {
                await window.firestoreSetDoc(reportDocRef, closingSummary, { merge: true });
                console.log(`[REPORT] Daily closing summary synced to Firestore reports/${todayISO}`);
            }
        } catch (fErr) {
            console.warn('[REPORT] Firestore reports save notice:', fErr?.message || fErr);
        }
    }

    // 3. Backend REST sync for multi-tenant backup
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ dailyReport: closingSummary }, true);
    }

    window.dispatchEvent(new CustomEvent('billnaw:daily-report-saved', { detail: { report: closingSummary } }));
    return closingSummary;
}
window.saveDailyClosingSummary = saveDailyClosingSummary;

function printDailyZReport() {
    if (_blockCashierDashboardAction('Z-Report printing is restricted to Admin/Manager.')) return;
    const todayISO = getLocalISODate();
    // Auto-persist daily closing summary to reports/{todayISO}
    saveDailyClosingSummary(todayISO).catch((err) => {
        console.warn('[REPORT] Auto-persist daily closing summary notice:', err?.message || err);
    });
    const _isVoidZ = (o) => Boolean(o && (String(o.status || '').toUpperCase() === 'VOID' || o.isVoided === true || o.voided === true || (o.void_audit && typeof o.void_audit === 'object') || (typeof isOrderVoided === 'function' && isOrderVoided(o))));
    const todayOrders = orderHistory.filter(o => !_isVoidZ(o) && (getOrderFilterDate(o) === todayISO || o.filterDate === todayISO || (o.date && o.date.startsWith(new Date().toLocaleDateString()))));
    const todayExpenses = dailyExpenses.filter(e => (getExpenseFilterDate(e) === todayISO || e.filterDate === todayISO || (e.date && e.date.startsWith(new Date().toLocaleDateString()))));

    const totalGross = todayOrders.reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const totalExp = todayExpenses.reduce((sum, e) => sum + (Number(e.cost) || 0), 0);
    const totalTax = todayOrders.reduce((sum, o) => sum + (Number(o.tax) || 0), 0);

    const cashSales = todayOrders.filter(o => (o.paymentMode || 'Cash').toLowerCase() === 'cash').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const upiSales = todayOrders.filter(o => (o.paymentMode || '').toLowerCase() === 'upi').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const cardSales = todayOrders.filter(o => (o.paymentMode || '').toLowerCase() === 'card').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const khataSales = todayOrders.filter(o => (o.paymentMode || '').toLowerCase() === 'khata').reduce((sum, o) => sum + (Number(o.amount) || 0), 0);

    const dineInCount = todayOrders.filter(o => (o.orderType || 'Dine-In') === 'Dine-In').length;
    const takeawayCount = todayOrders.filter(o => (o.orderType || '') === 'Takeaway').length;

    const netCashInDrawer = cashSales - totalExp;

    const zReportHtml = `
        <div style="text-align: center; font-family: monospace; font-size: 13px; line-height: 1.4; padding: 15px; width: 300px; margin: 0 auto;">
            <div style="font-size: 16px; font-weight: bold;">${escapeHtml(shopProfile.name || 'Royal Cafe')}</div>
            <div style="font-size: 11px;">DAILY CLOSE (Z-REPORT)</div>
            <div>Date: ${new Date().toLocaleDateString()} | ${new Date().toLocaleTimeString()}</div>
            <div style="border-bottom: 1px dashed #000; margin: 8px 0;"></div>
            
            <div style="display: flex; justify-content: space-between;"><span>Total Orders:</span><strong>${todayOrders.length}</strong></div>
            <div style="display: flex; justify-content: space-between; font-size: 11px;"><span>• Dine-In Bills:</span><span>${dineInCount}</span></div>
            <div style="display: flex; justify-content: space-between; font-size: 11px;"><span>• Takeaway Bills:</span><span>${takeawayCount}</span></div>
            <div style="border-bottom: 1px dashed #000; margin: 8px 0;"></div>

            <div style="display: flex; justify-content: space-between; font-size: 14px; font-weight: bold;"><span>GROSS SALES:</span><span>₹ ${totalGross.toFixed(2)}</span></div>
            <div style="display: flex; justify-content: space-between; font-size: 11px;"><span>Total GST Tax:</span><span>₹ ${totalTax.toFixed(2)}</span></div>
            <div style="border-bottom: 1px dashed #000; margin: 8px 0;"></div>

            <div style="font-weight: bold; text-align: left; margin-bottom: 4px;">PAYMENT BREAKDOWN:</div>
            <div style="display: flex; justify-content: space-between;"><span>Cash:</span><span>₹ ${cashSales.toFixed(2)}</span></div>
            <div style="display: flex; justify-content: space-between;"><span>UPI / QR:</span><span>₹ ${upiSales.toFixed(2)}</span></div>
            <div style="display: flex; justify-content: space-between;"><span>Card:</span><span>₹ ${cardSales.toFixed(2)}</span></div>
            ${khataSales > 0 ? `<div style="display: flex; justify-content: space-between;"><span>Khata (Credit):</span><span>₹ ${khataSales.toFixed(2)}</span></div>` : ''}
            <div style="border-bottom: 1px dashed #000; margin: 8px 0;"></div>

            <div style="display: flex; justify-content: space-between; color: #B53B3B;"><span>Total Expenses:</span><span>-₹ ${totalExp.toFixed(2)}</span></div>
            <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 14px; margin-top: 4px;"><span>EST. CASH IN DRAWER:</span><span>₹ ${netCashInDrawer.toFixed(2)}</span></div>
            <div style="border-bottom: 1px dashed #000; margin: 8px 0;"></div>
            
            <div style="font-size: 11px; margin-top: 10px;">Generated by Royal Cafe POS</div>
        </div>
    `;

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
    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(`<html><head><title>Daily Z-Report</title><style>body{margin:0;padding:10px;font-family:monospace;}</style></head><body>${zReportHtml}</body></html>`);
    doc.close();
    setTimeout(() => {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
    }, 400);
}
window.printDailyZReport = printDailyZReport;

let currentEditingOrderItems = [];
let currentEditingOriginalItems = [];
let currentEditingOriginalAmount = 0;
let currentEditingOrderDiscount = null;
let editOrderCatalogQuery = '';
let editOrderCatalogExpanded = false;
const EDIT_ORDER_CATALOG_PAGE_SIZE = 25;
let editOrderCatalogVisibleLimit = EDIT_ORDER_CATALOG_PAGE_SIZE;
let _editOrderSearchTimer = null;
let _editCustomItemSeq = 0;

function _isCustomEditItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.isCustom === true) return true;
    const idStr = item.id !== undefined && item.id !== null ? String(item.id).trim() : '';
    return idStr.toUpperCase().startsWith('CUSTOM-');
}

function _escEditHtml(val) {
    if (typeof escapeHtml === 'function') return escapeHtml(val);
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function _escEditJs(val) {
    return String(val ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/&/g, '\\x26')
        .replace(/'/g, '\\x27')
        .replace(/"/g, '\\x22')
        .replace(/</g, '\\x3C')
        .replace(/>/g, '\\x3E')
        .replace(/[\r\n\u2028\u2029]/g, '');
}

function _getEditOrderMenuCatalog() {
    const raw = (typeof window !== 'undefined' && Array.isArray(window.menuItems) && window.menuItems.length > 0)
        ? window.menuItems
        : ((typeof menuItems !== 'undefined' && Array.isArray(menuItems)) ? menuItems : []);
    return raw.filter(m => m && !m.isDeleted && m.is_active !== false);
}

function closeEditOrderModal() {
    if (_editOrderSearchTimer) { clearTimeout(_editOrderSearchTimer); _editOrderSearchTimer = null; }
    editOrderCatalogExpanded = false;
    editOrderCatalogQuery = '';
    editOrderCatalogVisibleLimit = EDIT_ORDER_CATALOG_PAGE_SIZE;
    const modal = document.getElementById('editOrderModal');
    if (modal) modal.style.display = 'none';
}
window.closeEditOrderModal = closeEditOrderModal;

function openEditOrderCatalogPicker() {
    editOrderCatalogExpanded = true;
    renderEditOrderCatalogResults();
}
window.openEditOrderCatalogPicker = openEditOrderCatalogPicker;

function toggleEditOrderCatalogPicker() {
    editOrderCatalogExpanded = !editOrderCatalogExpanded;
    if (editOrderCatalogExpanded) {
        editOrderCatalogVisibleLimit = EDIT_ORDER_CATALOG_PAGE_SIZE;
        renderEditOrderCatalogResults();
    } else {
        const box = document.getElementById('editOrderCatalogResults');
        if (box) box.style.display = 'none';
    }
}
window.toggleEditOrderCatalogPicker = toggleEditOrderCatalogPicker;

function filterEditOrderCatalog(query) {
    if (_editOrderSearchTimer) { clearTimeout(_editOrderSearchTimer); _editOrderSearchTimer = null; }
    editOrderCatalogQuery = String(query || '').toLowerCase().trim();
    editOrderCatalogVisibleLimit = EDIT_ORDER_CATALOG_PAGE_SIZE;
    editOrderCatalogExpanded = true;
    renderEditOrderCatalogResults();
}
window.filterEditOrderCatalog = filterEditOrderCatalog;

function debouncedFilterEditOrderCatalog(query) {
    if (_editOrderSearchTimer) clearTimeout(_editOrderSearchTimer);
    _editOrderSearchTimer = setTimeout(() => {
        _editOrderSearchTimer = null;
        filterEditOrderCatalog(query);
    }, 200);
}
window.debouncedFilterEditOrderCatalog = debouncedFilterEditOrderCatalog;

function loadMoreEditOrderCatalog() {
    editOrderCatalogVisibleLimit += EDIT_ORDER_CATALOG_PAGE_SIZE;
    renderEditOrderCatalogResults();
}
window.loadMoreEditOrderCatalog = loadMoreEditOrderCatalog;

function renderEditOrderCatalogResults() {
    const box = document.getElementById('editOrderCatalogResults');
    if (!box) return;
    if (!editOrderCatalogExpanded) {
        box.style.display = 'none';
        return;
    }
    const catalog = _getEditOrderMenuCatalog();
    const q = editOrderCatalogQuery;
    const filtered = catalog.filter(item => {
        if (!q) return true;
        const name = String(item.name || '').toLowerCase();
        const cat = String(item.category || '').toLowerCase();
        return name.includes(q) || cat.includes(q);
    });

    box.style.display = 'block';
    if (filtered.length === 0) {
        box.innerHTML = `<div style="padding: 12px; text-align: center; font-size: 12px; color: var(--text-muted);">${catalog.length === 0 ? 'No menu items available. Use Custom to add an item.' : 'No menu items match your search.'}</div>`;
        return;
    }

    const visible = filtered.slice(0, editOrderCatalogVisibleLimit);
    const remaining = Math.max(0, filtered.length - visible.length);

    let html = visible.map(item => {
        const price = Number(item.price || 0);
        const stockVal = Number(item.stockQty ?? item.stock ?? 0);
        const stockTag = item.trackStock
            ? `<span class="edit-bill-stock-pill ${stockVal <= 0 ? 'is-out' : ''}">Stock: ${stockVal}</span>`
            : '';
        return `
            <button type="button" class="edit-bill-catalog-row" onclick="addMenuItemToEditOrder('${_escEditJs(item.id)}')">
                <div style="min-width: 0; text-align: left;">
                    <div style="font-size: 12.5px; font-weight: 700; color: var(--text-main); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${_escEditHtml(item.name || 'Item')}</div>
                    <div style="font-size: 10.5px; color: var(--text-muted); display: flex; align-items: center; gap: 6px;">
                        <span>${_escEditHtml(item.category || 'Menu')}</span>
                        ${stockTag}
                    </div>
                </div>
                <div style="display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0;">
                    <span style="font-size: 12.5px; font-weight: 800; color: var(--primary);">₹ ${price.toFixed(2)}</span>
                    <span class="edit-bill-add-pill">+ Add</span>
                </div>
            </button>
        `;
    }).join('');

    if (remaining > 0) {
        html += `<div style="padding: 6px; text-align: center;"><button type="button" class="btn btn-outline" onclick="loadMoreEditOrderCatalog()" style="font-size: 11px; padding: 4px 12px; border-radius: 10px;">Load More (${remaining} remaining)</button></div>`;
    }
    box.innerHTML = html;
}

function addMenuItemToEditOrder(menuItemId) {
    const catalog = _getEditOrderMenuCatalog();
    const target = catalog.find(m => String(m.id) === String(menuItemId));
    if (!target) return;

    const targetPrice = Number(target.price || 0);
    // Two-step lookup: exact catalog ID first, then non-custom name+price match
    let existingIdx = currentEditingOrderItems.findIndex(i =>
        !_isCustomEditItem(i) &&
        i.id !== undefined && i.id !== null && String(i.id).trim() !== '' && String(i.id) === String(target.id)
    );
    if (existingIdx === -1) {
        const targetNameLower = String(target.name || '').toLowerCase().trim();
        existingIdx = currentEditingOrderItems.findIndex(i =>
            !_isCustomEditItem(i) &&
            (i.id === undefined || i.id === null || String(i.id).trim() === '') &&
            String(i.name || '').toLowerCase().trim() === targetNameLower &&
            Number(i.price ?? i.rate ?? 0) === targetPrice
        );
    }

    if (existingIdx !== -1) {
        currentEditingOrderItems[existingIdx].qty = (Number(currentEditingOrderItems[existingIdx].qty || 0)) + 1;
        if (currentEditingOrderItems[existingIdx].id === undefined) currentEditingOrderItems[existingIdx].id = target.id;
    } else {
        currentEditingOrderItems.push({
            id: target.id,
            name: String(target.name || 'Item').trim(),
            category: target.category || 'General',
            price: targetPrice,
            qty: 1,
            gstRate: target.gstRate !== undefined ? Number(target.gstRate) : undefined,
            _addedInEdit: true
        });
    }

    renderEditOrderItems();
    if (typeof showToast === 'function') showToast(`Added "${target.name}" to bill`);
}
window.addMenuItemToEditOrder = addMenuItemToEditOrder;

function toggleEditOrderCustomItemForm() {
    const row = document.getElementById('editOrderCustomItemRow');
    if (!row) return;
    const isHidden = row.style.display === 'none' || !row.style.display;
    row.style.display = isHidden ? 'flex' : 'none';
    if (isHidden) {
        const nameEl = document.getElementById('editCustomItemName');
        if (nameEl) setTimeout(() => { try { nameEl.focus(); } catch (_) {} }, 30);
    }
}
window.toggleEditOrderCustomItemForm = toggleEditOrderCustomItemForm;

function addCustomItemToEditOrder() {
    const nameEl = document.getElementById('editCustomItemName');
    const priceEl = document.getElementById('editCustomItemPrice');
    const qtyEl = document.getElementById('editCustomItemQty');
    const name = String(nameEl?.value || '').trim().slice(0, 80);
    const rawPriceStr = String(priceEl?.value ?? '').trim();
    const price = rawPriceStr === '' ? NaN : Number(rawPriceStr);
    const rawQtyStr = String(qtyEl?.value ?? '1').trim();
    const qty = /^\d+$/.test(rawQtyStr) ? Number(rawQtyStr) : NaN;

    if (!name) {
        if (typeof showToast === 'function') showToast('Enter a custom item name.', 'warning');
        return;
    }
    if (!Number.isFinite(price) || price < 0 || price > 1000000) {
        if (typeof showToast === 'function') showToast('Enter a valid non-negative price.', 'warning');
        return;
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 500) {
        if (typeof showToast === 'function') showToast('Quantity must be a whole number between 1 and 500.', 'warning');
        return;
    }

    currentEditingOrderItems.push({
        id: 'CUSTOM-' + Date.now().toString(36) + '-' + (++_editCustomItemSeq),
        name,
        price: Math.round(price * 100) / 100,
        qty,
        isCustom: true,
        _addedInEdit: true
    });

    if (nameEl) nameEl.value = '';
    if (priceEl) priceEl.value = '';
    if (qtyEl) qtyEl.value = '1';
    const row = document.getElementById('editOrderCustomItemRow');
    if (row) row.style.display = 'none';

    renderEditOrderItems();
    if (typeof showToast === 'function') showToast(`Added custom item "${name}"`);
}
window.addCustomItemToEditOrder = addCustomItemToEditOrder;

function removeEditOrderItem(index) {
    if (!currentEditingOrderItems[index]) return;
    currentEditingOrderItems.splice(index, 1);
    renderEditOrderItems();
}
window.removeEditOrderItem = removeEditOrderItem;

function editOrderItemQty(index, delta) {
    if (!currentEditingOrderItems[index]) return;
    const cur = Number(currentEditingOrderItems[index].qty ?? currentEditingOrderItems[index].quantity ?? 1);
    currentEditingOrderItems[index].qty = Math.max(0, Math.min(500, cur + delta));
    renderEditOrderItems();
}
window.editOrderItemQty = editOrderItemQty;

function renderEditOrderTotalsPreview() {
    const previewEl = document.getElementById('editOrderTotalsPreview');
    if (!previewEl) return;

    const validItems = (Array.isArray(currentEditingOrderItems) ? currentEditingOrderItems : [])
        .filter(i => Number(i.qty ?? i.quantity ?? 0) > 0)
        .map(i => ({
            ...i,
            name: i.name || i.item_name || 'Item',
            qty: Number(i.qty ?? i.quantity ?? 1),
            price: Number(i.price ?? i.rate ?? i.unitPrice ?? 0)
        }));

    let subtotal = 0;
    let discountAmt = 0;
    let totalTax = 0;
    let newTotal = 0;

    if (validItems.length > 0) {
        if (typeof calculateOrderTotals === 'function') {
            const calc = calculateOrderTotals(validItems, currentEditingOrderDiscount);
            subtotal = Number(calc.subtotal || 0);
            discountAmt = Number(calc.discountAmount || 0);
            totalTax = Number(calc.totalTax || 0);
            newTotal = Number(calc.finalTotal || 0);
        } else {
            subtotal = validItems.reduce((sum, i) => sum + (i.price * i.qty), 0);
            newTotal = Math.max(0, subtotal);
        }
    }

    const diff = Math.round((newTotal - currentEditingOriginalAmount) * 100) / 100;
    const diffLabel = diff === 0
        ? 'No change'
        : (diff > 0 ? `+₹ ${diff.toFixed(2)}` : `-₹ ${Math.abs(diff).toFixed(2)}`);
    const diffColor = diff > 0 ? '#059669' : (diff < 0 ? '#DC2626' : 'var(--text-muted)');

    previewEl.innerHTML = `
        <div style="display: flex; justify-content: space-between; font-size: 11.5px; color: var(--text-muted); margin-bottom: 4px;">
            <span>Subtotal: ₹ ${subtotal.toFixed(2)}${discountAmt > 0 ? ` • Disc: -₹ ${discountAmt.toFixed(2)}` : ''}${totalTax > 0 ? ` • GST: ₹ ${totalTax.toFixed(2)}` : ''}</span>
            <span>Old: ₹ ${currentEditingOriginalAmount.toFixed(2)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; align-items: center;">
            <span style="font-size: 13px; font-weight: 800; color: var(--text-main);">Updated Total (${validItems.reduce((s, i) => s + i.qty, 0)} qty)</span>
            <div style="display: inline-flex; align-items: center; gap: 8px;">
                <span style="font-size: 11.5px; font-weight: 700; color: ${diffColor};">${diffLabel}</span>
                <span style="font-size: 15.5px; font-weight: 800; color: var(--primary);">₹ ${newTotal.toFixed(2)}</span>
            </div>
        </div>
    `;
}

function renderEditOrderItems() {
    const container = document.getElementById('editOrderItemsContainer');
    if (!container) return;
    if (!Array.isArray(currentEditingOrderItems) || currentEditingOrderItems.length === 0) {
        currentEditingOrderItems = [];
        container.innerHTML = '<div style="font-size: 12px; color: #DC2626; padding: 10px; background: #FEF2F2; border: 1px dashed #FCA5A5; border-radius: 10px;">No items on bill. Add at least 1 item above, or use Void Bill to cancel.</div>';
        renderEditOrderTotalsPreview();
        return;
    }
    let html = `<div style="display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 700; color: var(--text-muted); margin-bottom: 6px;"><span>Ordered Items &amp; Quantities</span><span>${currentEditingOrderItems.filter(i => Number(i.qty || 0) > 0).length} active</span></div>`;
    html += '<div style="display: flex; flex-direction: column; gap: 7px; max-height: 200px; overflow-y: auto; padding: 2px;">';
    currentEditingOrderItems.forEach((item, idx) => {
        const name = _escEditHtml(item.name || item.item_name || 'Item');
        const price = Number(item.price || item.rate || 0);
        const qty = Number(item.qty ?? item.quantity ?? 0);
        const itemTotal = price * qty;
        const isZero = qty <= 0;
        const tagHtml = isZero
            ? '<span style="font-size: 9.5px; font-weight: 800; color: #DC2626; background: #FEE2E2; padding: 1px 6px; border-radius: 6px;">Removed</span>'
            : (item._addedInEdit
                ? '<span style="font-size: 9.5px; font-weight: 800; color: #059669; background: #DCFCE7; padding: 1px 6px; border-radius: 6px;">New</span>'
                : '');
        html += `
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; background: var(--bg); padding: 8px 10px; border-radius: 10px; border: 1px solid var(--border); ${isZero ? 'opacity: 0.55;' : ''}">
                <div style="min-width: 0; flex: 1;">
                    <div style="font-size: 13px; font-weight: 700; color: var(--text-main); display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        <span>${name}</span>
                        ${tagHtml}
                    </div>
                    <div style="font-size: 11px; color: var(--text-muted);">₹ ${price.toFixed(2)} each • ₹ ${itemTotal.toFixed(2)}</div>
                </div>
                <div style="display: flex; align-items: center; gap: 5px; flex-shrink: 0;">
                    <button type="button" class="btn btn-outline" style="width: 26px; height: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; font-weight: 800;" onclick="editOrderItemQty(${idx}, -1)" aria-label="Decrease quantity">−</button>
                    <span style="font-size: 13px; font-weight: 800; min-width: 22px; text-align: center;">${qty}</span>
                    <button type="button" class="btn btn-outline" style="width: 26px; height: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; font-weight: 800;" onclick="editOrderItemQty(${idx}, 1)" aria-label="Increase quantity">+</button>
                    <button type="button" class="btn btn-outline" style="width: 26px; height: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; color: #DC2626; border-color: #FECACA;" onclick="removeEditOrderItem(${idx})" title="Remove item" aria-label="Remove item">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                </div>
            </div>
        `;
    });
    html += '</div>';
    container.innerHTML = html;
    renderEditOrderTotalsPreview();
}

function _hasSupervisorAccess() {
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) return false;
    const isLocked = Boolean(
        (typeof window !== 'undefined' && window.isTerminalLocked) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true')
    );
    if (isLocked) return false;
    const activeStaff = (typeof window !== 'undefined' && window.currentStaff) ? window.currentStaff : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const normRole = activeStaff && activeStaff.role ? (typeof normalizeRole === 'function' ? normalizeRole(activeStaff.role) : activeStaff.role) : null;
    return normRole === 'Admin' || normRole === 'Manager';
}

function openEditOrderModal(id) {
    if (!_hasSupervisorAccess()) {
        if (typeof showToast === 'function') showToast("Editing settled bills is locked to Admin only.", "error");
        return;
    }
    const order = orderHistory.find(o => String(o.id) === String(id));
    if (!order || _isOrderVoidRecord(order)) return;
    document.getElementById('editOrderId').value = id;
    document.getElementById('editBillNoDisplay').innerText = order.billNo || 'N/A';
    document.getElementById('editOrderType').value = order.orderType || (order.table === 'Takeaway' ? 'Takeaway' : 'Dine-In');
    selectPayment(order.paymentMode || 'Cash', 'edit');
    document.getElementById('editCustomerName').value = order.customer || '';
    document.getElementById('editBillerName').value = order.biller || '';

    const searchEl = document.getElementById('editOrderAddSearch');
    if (searchEl) searchEl.value = '';
    const customRow = document.getElementById('editOrderCustomItemRow');
    if (customRow) customRow.style.display = 'none';
    const reasonEl = document.getElementById('editOrderReason');
    if (reasonEl) reasonEl.value = '';
    const catBox = document.getElementById('editOrderCatalogResults');
    if (catBox) catBox.style.display = 'none';
    editOrderCatalogExpanded = false;
    editOrderCatalogQuery = '';
    editOrderCatalogVisibleLimit = EDIT_ORDER_CATALOG_PAGE_SIZE;

    // Defensive extraction of structured items
    const catalog = _getEditOrderMenuCatalog();
    let resolved = [];
    if (Array.isArray(order.rawItems) && order.rawItems.length > 0 && typeof order.rawItems[0] === 'object') {
        resolved = JSON.parse(JSON.stringify(order.rawItems));
    } else if (Array.isArray(order.items) && order.items.length > 0 && typeof order.items[0] === 'object') {
        resolved = JSON.parse(JSON.stringify(order.items));
    } else if (typeof order.items === 'string' && order.items.trim()) {
        const chunks = order.items.split(',').map(s => s.trim()).filter(Boolean);
        resolved = chunks.map(c => {
            const m1 = c.match(/^(.*?)\s*\(x(\d+)\)$/i);
            const m2 = c.match(/^(\d+)\s*x\s+(.*)$/i);
            const name = m1 ? m1[1].trim() : (m2 ? m2[2].trim() : c);
            const qty = m1 ? (parseInt(m1[2], 10) || 1) : (m2 ? (parseInt(m2[1], 10) || 1) : 1);
            const matched = catalog.find(m => m && m.name && m.name.toLowerCase() === name.toLowerCase());
            return {
                id: matched ? matched.id : undefined,
                name,
                qty,
                price: matched ? Number(matched.price || 0) : Number(((Number(order.amount || 0)) / Math.max(1, chunks.length * qty)).toFixed(2))
            };
        });
    }
    if (!Array.isArray(resolved)) resolved = [];
    // Resolve missing catalog IDs on legacy items BEFORE cloning original baseline so adding more produces a single clean delta
    resolved.forEach(it => {
        if (!it || _isCustomEditItem(it)) return;
        if (it.id === undefined || it.id === null || String(it.id).trim() === '') {
            const itName = String(it.name || it.item_name || '').toLowerCase().trim();
            if (itName) {
                const matched = catalog.find(m => m && m.name && m.name.toLowerCase().trim() === itName);
                if (matched && matched.id !== undefined && matched.id !== null) {
                    it.id = matched.id;
                }
            }
        }
    });
    currentEditingOriginalItems = JSON.parse(JSON.stringify(resolved));
    currentEditingOriginalAmount = Number(order.amount || 0);
    currentEditingOrderDiscount = order.discount || (Number(order.discountAmount || 0) > 0 ? { type: 'fixed', value: Number(order.discountAmount) } : null);
    currentEditingOrderItems = resolved;
    renderEditOrderItems();
    document.getElementById('editOrderModal').style.display = 'flex';
}
window.openEditOrderModal = openEditOrderModal;

function _computeEditBillItemDeltas(originalItems, nextItems) {
    const mapOld = new Map();
    const mapNew = new Map();
    const metaByKey = new Map();
    const keyFor = (item) => {
        if (item.id !== undefined && item.id !== null && String(item.id).trim() !== '') {
            return 'ID:' + String(item.id).trim();
        }
        return 'NAME:' + String(item.name || item.item_name || '').toLowerCase().trim();
    };
    (Array.isArray(originalItems) ? originalItems : []).forEach(it => {
        const q = Number(it.qty ?? it.quantity ?? 0);
        if (q <= 0) return;
        const k = keyFor(it);
        mapOld.set(k, (mapOld.get(k) || 0) + q);
        if (!metaByKey.has(k)) metaByKey.set(k, { id: it.id, name: it.name || it.item_name || 'Item', isCustom: _isCustomEditItem(it) });
    });
    (Array.isArray(nextItems) ? nextItems : []).forEach(it => {
        const q = Number(it.qty ?? it.quantity ?? 0);
        if (q <= 0) return;
        const k = keyFor(it);
        mapNew.set(k, (mapNew.get(k) || 0) + q);
        if (!metaByKey.has(k)) metaByKey.set(k, { id: it.id, name: it.name || it.item_name || 'Item', isCustom: _isCustomEditItem(it) });
    });

    const allKeys = new Set([...mapOld.keys(), ...mapNew.keys()]);
    const deltas = [];
    const summaryParts = [];
    allKeys.forEach(k => {
        const oldQ = mapOld.get(k) || 0;
        const newQ = mapNew.get(k) || 0;
        const deltaQty = newQ - oldQ;
        if (deltaQty !== 0) {
            const meta = metaByKey.get(k) || { id: '', name: 'Item', isCustom: false };
            deltas.push({ id: meta.id, name: meta.name, deltaQty, ...(meta.isCustom ? { isCustom: true } : {}) });
            summaryParts.push(`${deltaQty > 0 ? '+' : ''}${deltaQty} ${meta.name}`);
        }
    });
    return { deltas, summary: summaryParts.join(', ').slice(0, 260) };
}

function saveEditedOrder(shouldPrint = false) {
    if (!_hasSupervisorAccess()) {
        if (typeof showToast === 'function') showToast("Permission denied: Manager or Admin role required to edit bills.", "error");
        return;
    }
    const idRaw = document.getElementById('editOrderId').value;
    const order = orderHistory.find(o => String(o.id) === String(idRaw));
    if (!order || _isOrderVoidRecord(order)) return;

    const validItems = (Array.isArray(currentEditingOrderItems) ? currentEditingOrderItems : [])
        .filter(i => Number(i.qty ?? i.quantity ?? 0) > 0);
    if (validItems.length === 0) {
        if (typeof showToast === 'function') showToast("A bill must have at least 1 item. Use Void Bill to cancel this bill.", "error");
        return;
    }

    const previousAmount = Number(order.amount || 0);
    order.orderType = document.getElementById('editOrderType').value;
    order.paymentMode = document.getElementById('editSelectedPaymentMode').value;
    order.customer = document.getElementById('editCustomerName').value.trim();
    order.biller = document.getElementById('editBillerName').value.trim();
    if (order.orderType === 'Takeaway') order.table = 'Takeaway';

    const normalizedItems = validItems.map(i => {
        const copy = { ...i };
        delete copy._addedInEdit;
        return {
            ...copy,
            name: String(copy.name || copy.item_name || copy.menuItemName || 'Item').trim(),
            qty: Number(copy.qty ?? copy.quantity ?? 1),
            price: Number(copy.price ?? copy.rate ?? copy.unitPrice ?? 0)
        };
    });

    const { deltas, summary } = _computeEditBillItemDeltas(currentEditingOriginalItems, normalizedItems);

    order.rawItems = JSON.parse(JSON.stringify(normalizedItems));
    order.items = normalizedItems.map(i => `${i.name} (x${i.qty})`).join(', ');
    if (typeof calculateOrderTotals === 'function') {
        const effectiveDiscount = order.discount || (Number(order.discountAmount || 0) > 0 ? { type: 'fixed', value: Number(order.discountAmount) } : null);
        const recalculated = calculateOrderTotals(normalizedItems, effectiveDiscount);
        order.grossSubtotal = recalculated.grossSubtotal;
        order.discountAmount = recalculated.discountAmount;
        order.subtotal = recalculated.subtotal;
        order.tax = recalculated.totalTax;
        order.gstMode = recalculated.gstMode;
        order.amount = recalculated.finalTotal;
    } else {
        order.amount = Math.max(0, normalizedItems.reduce((sum, i) => sum + (i.price * i.qty), 0));
    }

    // Keep Cash tender & change consistent if bill total or paymentMode changed
    const nextOrderAmt = Number(order.amount || 0);
    if (order.paymentMode === 'Cash' && Number(order.amountTendered || 0) > 0) {
        if (Number(order.amountTendered) >= nextOrderAmt) {
            order.changeReturned = Math.round((Number(order.amountTendered) - nextOrderAmt) * 100) / 100;
        } else {
            order.amountTendered = nextOrderAmt;
            order.changeReturned = 0;
        }
    } else if (order.paymentMode !== 'Cash') {
        order.amountTendered = nextOrderAmt;
        order.changeReturned = 0;
    }

    // Apply net Menu trackStock delta locally & prepare atomic stockDeltas map (skip custom items; aggregate net delta per menuItem.id before clamping)
    const stockDeltas = {};
    let stockModified = false;
    const catalog = _getEditOrderMenuCatalog();
    const netMenuItemDelta = new Map();
    const menuItemById = new Map();
    deltas.forEach(d => {
        if (_isCustomEditItem(d)) return;
        let menuItem = null;
        if (d.id !== undefined && d.id !== null && String(d.id).trim() !== '') {
            menuItem = catalog.find(m => String(m.id) === String(d.id));
        }
        if (!menuItem && d.name) {
            const targetName = String(d.name).toLowerCase().trim();
            menuItem = catalog.find(m => m.name && m.name.toLowerCase().trim() === targetName);
        }
        if (menuItem && menuItem.trackStock === true) {
            const idKey = String(menuItem.id);
            netMenuItemDelta.set(idKey, (netMenuItemDelta.get(idKey) || 0) + Number(d.deltaQty || 0));
            menuItemById.set(idKey, menuItem);
        }
    });
    netMenuItemDelta.forEach((totalDeltaQty, idKey) => {
        const roundedDelta = Math.round(totalDeltaQty * 1000) / 1000;
        if (roundedDelta === 0) return;
        const menuItem = menuItemById.get(idKey);
        const curStock = Number(menuItem.stockQty ?? menuItem.stock ?? 0);
        const nextStock = Math.max(0, Math.round((curStock - roundedDelta) * 1000) / 1000);
        menuItem.stockQty = nextStock;
        menuItem.stock = nextStock;
        stockDeltas[idKey] = { delta: -roundedDelta, fallbackQty: nextStock };
        stockModified = true;
    });

    const editorStaff = (typeof window !== 'undefined' && window.currentStaff) ? window.currentStaff : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const editReason = String(document.getElementById('editOrderReason')?.value || '').trim().slice(0, 140);
    const nowTs = Date.now();
    order.editVersion = (Number(order.editVersion) || 0) + 1;
    order.editedBy = (editorStaff && editorStaff.name) || 'Admin';
    order.editedByStaffId = (editorStaff && editorStaff.id !== undefined) ? String(editorStaff.id) : '';
    order.editedByRole = (editorStaff && editorStaff.role) || 'Admin';
    order.updatedAt = nowTs;
    order.editedAt = nowTs;
    if (!Array.isArray(order.editHistory)) order.editHistory = [];
    order.editHistory.push({
        editVersion: order.editVersion,
        editedAt: nowTs,
        editedBy: order.editedBy,
        editedByRole: order.editedByRole,
        previousAmount,
        newAmount: Number(order.amount || 0),
        reason: editReason,
        summary: summary || 'Bill metadata updated'
    });
    if (order.editHistory.length > 20) order.editHistory = order.editHistory.slice(-20);

    if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
    persistHistoryFirebase(order, stockModified ? { stockDeltas } : {});

    // Zero-load Culinary net stock delta (skips with 0 calls if shop is opted-out or has 0 recipes)
    if (deltas.length > 0 && typeof window !== 'undefined' && window.culinaryInventory && typeof window.culinaryInventory.adjustOrderDelta === 'function') {
        window.culinaryInventory.adjustOrderDelta({
            orderId: order.id,
            editVersion: order.editVersion,
            deltas
        });
    }

    if (stockModified) {
        if (typeof idb !== 'undefined' && typeof idb.set === 'function' && typeof menuItems !== 'undefined') {
            try { idb.set('cafe_menu', menuItems); } catch (_) {}
        }
        if (typeof renderMenuUI === 'function') { try { renderMenuUI(); } catch (_) {} }
        if (typeof renderMenuCatalogUI === 'function') { try { renderMenuCatalogUI(); } catch (_) {} }
        if (typeof renderInventoryTelemetryUI === 'function') { try { renderInventoryTelemetryUI(); } catch (_) {} }
    }

    renderDashboardAnalytics();
    if (typeof showToast === 'function') showToast(`Bill #${order.billNo || ''} updated (₹ ${Number(order.amount || 0).toFixed(2)}).`);
    closeEditOrderModal();

    if (shouldPrint === true && typeof reprintReceipt === 'function') {
        setTimeout(() => { try { reprintReceipt(order.id); } catch (_) {} }, 120);
    }
}
window.saveEditedOrder = saveEditedOrder;

function exportHistoryToExcel() {
    exportFilteredSalesCSV();
}
window.exportHistoryToExcel = exportHistoryToExcel;

// --- MOBILE-FIRST TRANSACTION BOTTOM ACTION SHEET CONTROLLER ---
let currentActionSheetOrderId = null;

function openTransactionActionSheet(orderId) {
    const order = orderHistory.find(o => String(o.id) === String(orderId));
    if (!order) return;
    currentActionSheetOrderId = order.id;

    const modal = document.getElementById('transactionActionSheetModal');
    if (!modal) return;

    const billEl = document.getElementById('txnSheetBillNo');
    if (billEl) billEl.innerText = `Bill #${order.billNo || order.id || '-'}`;

    const tableBadge = document.getElementById('txnSheetTableBadge');
    if (tableBadge) {
        let tableStr = String(order.table || 'Takeaway');
        tableBadge.innerText = tableStr === 'Takeaway' ? 'Takeaway' : (tableStr.startsWith('Table') ? tableStr : `Table ${tableStr}`);
        tableBadge.className = tableStr === 'Takeaway' ? 'custom-pill table-pill-takeaway' : 'custom-pill table-pill-dinein';
    }

    const dateEl = document.getElementById('txnSheetDateTime');
    if (dateEl) dateEl.innerText = order.date || '';

    const custEl = document.getElementById('txnSheetCustomer');
    if (custEl) custEl.innerText = order.customer || 'Walk-in';

    const payEl = document.getElementById('txnSheetPayment');
    if (payEl) {
        payEl.innerText = order.paymentMode || 'Cash';
        let payBadgeClass = 'pay-badge-cash';
        if ((order.paymentMode || '').toLowerCase() === 'upi') payBadgeClass = 'pay-badge-upi';
        if ((order.paymentMode || '').toLowerCase() === 'card') payBadgeClass = 'pay-badge-card';
        payEl.className = `custom-pill ${payBadgeClass}`;
    }

    const itemsEl = document.getElementById('txnSheetItemsList');
    if (itemsEl) itemsEl.innerText = order.items || '-';

    const amtEl = document.getElementById('txnSheetTotalAmount');
    if (amtEl) amtEl.innerText = `₹ ${Number(order.amount || 0).toFixed(2)}`;

    // Direct Action Button bindings
    const btnEdit = document.getElementById('txnSheetBtnEdit');
    if (btnEdit) {
        btnEdit.onclick = () => {
            closeTransactionActionSheet();
            openEditOrderModal(order.id);
        };
    }
    const btnInvoice = document.getElementById('txnSheetBtnInvoice');
    if (btnInvoice) {
        btnInvoice.onclick = () => {
            closeTransactionActionSheet();
            viewOrderInvoiceModal(order.id);
        };
    }
    const btnPrint = document.getElementById('txnSheetBtnPrint');
    if (btnPrint) {
        btnPrint.onclick = () => {
            reprintReceipt(order.id);
        };
    }
    const btnVoid = document.getElementById('txnSheetBtnVoid');
    if (btnVoid) {
        btnVoid.onclick = () => {
            voidTransaction(order.id);
        };
    }

    modal.style.display = 'flex';
}
window.openTransactionActionSheet = openTransactionActionSheet;

function closeTransactionActionSheet() {
    const modal = document.getElementById('transactionActionSheetModal');
    if (modal) modal.style.display = 'none';
}
window.closeTransactionActionSheet = closeTransactionActionSheet;

const _authorizedVoidOrderApprovers = new Map();

async function voidTransaction(orderId) {
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) {
        if (typeof showToast === 'function') showToast("Access restricted: device session inactive.", "error");
        return;
    }
    const isLocked = Boolean(
        (typeof window !== 'undefined' && window.isTerminalLocked) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true')
    );
    if (isLocked) {
        if (typeof showToast === 'function') showToast("Terminal is locked. Unlock to void bills.", "error");
        return;
    }
    const order = orderHistory.find(o => String(o.id) === String(orderId));
    if (!order || _isOrderVoidRecord(order)) return;

    const approvedSupervisor = _authorizedVoidOrderApprovers.get(String(orderId)) || null;
    if (approvedSupervisor) _authorizedVoidOrderApprovers.delete(String(orderId));

    if (!approvedSupervisor && !_hasSupervisorAccess()) {
        if (typeof requestManagerOverride === 'function') {
            requestManagerOverride({
                title: "Manager Authorization Required",
                actionDescription: `Enter Manager or Admin PIN to void Bill #${order.billNo || order.id}:`,
                grantVoidSession: true,
                onSuccess: (authorizingManager) => {
                    _authorizedVoidOrderApprovers.set(String(orderId), authorizingManager || { name: 'Manager Override', role: 'Manager' });
                    voidTransaction(orderId);
                }
            });
            return;
        }
        if (typeof showToast === 'function') showToast("Permission denied: Manager or Admin authorization required to void bills.", "error");
        return;
    }

    const confirmVoid = confirm(`⚠️ Are you sure you want to cancel / void Bill #${order.billNo || order.id} (₹ ${order.amount})?\n\nThis will remove it from sales records and recalculate revenue.`);
    if (!confirmVoid) return;

    const prevSnapshot = {
        status: order.status,
        voided_by: order.voided_by,
        voided_at: order.voided_at,
        void_reason: order.void_reason,
        void_audit: order.void_audit,
        updatedAt: order.updatedAt
    };

    // Keep soft-VOID tombstone in orderHistory so cloud/mesh sync propagates status: 'VOID' instead of resurrecting deleted bills
    const voidedAtIso = new Date().toISOString();
    const fallbackStaff = (typeof window !== 'undefined' && window.currentStaff) ? window.currentStaff : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const actingStaff = approvedSupervisor || fallbackStaff;
    const voidedByName = (actingStaff && actingStaff.name) || 'Admin';
    const voidedByStaffId = (actingStaff && actingStaff.id !== undefined) ? String(actingStaff.id) : voidedByName;
    order.status = 'VOID';
    order.voided_by = voidedByName;
    order.voided_at = voidedAtIso;
    order.void_reason = 'Cancelled by Manager/Admin';
    order.void_audit = {
        void_reason: 'Cancelled by Manager/Admin',
        voided_by_staff_id: voidedByStaffId,
        voided_by: voidedByName,
        voided_at: voidedAtIso
    };
    order.updatedAt = Date.now();
    if (typeof window !== 'undefined') window.orderHistory = orderHistory;
    saveToLocal();
    if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
    let syncResult = true;
    if (typeof persistHistoryFirebase === 'function') {
        try { syncResult = await persistHistoryFirebase(order); } catch (e) {}
    }
    const isSpotOverrideVoid = Boolean(approvedSupervisor && !_hasSupervisorAccess());
    const lastSyncStatus = typeof window !== 'undefined' ? Number(window._lastBackendSyncStatus) : 0;
    if (syncResult === false && (lastSyncStatus === 403 || isSpotOverrideVoid)) {
        order.status = prevSnapshot.status;
        if (prevSnapshot.voided_by === undefined) delete order.voided_by; else order.voided_by = prevSnapshot.voided_by;
        if (prevSnapshot.voided_at === undefined) delete order.voided_at; else order.voided_at = prevSnapshot.voided_at;
        if (prevSnapshot.void_reason === undefined) delete order.void_reason; else order.void_reason = prevSnapshot.void_reason;
        if (prevSnapshot.void_audit === undefined) delete order.void_audit; else order.void_audit = prevSnapshot.void_audit;
        if (prevSnapshot.updatedAt === undefined) delete order.updatedAt; else order.updatedAt = prevSnapshot.updatedAt;
        saveToLocal();
        if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
        closeTransactionActionSheet();
        if (typeof showToast === 'function') {
            showToast(
                lastSyncStatus === 403
                    ? "Void rejected by server (403): Manager or Admin session required to void settled bills."
                    : "Void could not sync with cloud server — rolled back safely. Please retry when online.",
                "error"
            );
        }
        renderDashboardAnalytics();
        if (typeof updateAllUI === 'function') updateAllUI();
        return;
    }
    closeTransactionActionSheet();
    if (typeof showToast === 'function') showToast(`Bill #${order.billNo || orderId} has been cancelled / voided.`);
    renderDashboardAnalytics();
    if (typeof updateAllUI === 'function') updateAllUI();
}
window.voidTransaction = voidTransaction;

// --- ACTION DROPDOWN & ACCOUNT POPOVER CONTROLLERS (M2) ---
function toggleActionDropdown(event, orderId) {
    if (event) {
        event.stopPropagation();
        event.preventDefault();
    }
    const currentMenu = document.getElementById(`actionDropdown-${orderId}`);
    const wasOpen = currentMenu && currentMenu.classList.contains('show');
    closeAllActionDropdowns();
    if (currentMenu && !wasOpen) {
        currentMenu.classList.add('show');
    }
}
window.toggleActionDropdown = toggleActionDropdown;

function closeAllActionDropdowns() {
    document.querySelectorAll('.action-dropdown-menu.show').forEach(m => m.classList.remove('show'));
    if (typeof closeAllMenuActionDropdowns === 'function') {
        closeAllMenuActionDropdowns();
    }
}
window.closeAllActionDropdowns = closeAllActionDropdowns;

function toggleAccountPopover(event, forceState) {
    if (event) {
        event.stopPropagation();
    }
    const popover = document.getElementById('accountPopoverCard');
    if (!popover) return;

    const staffNameEl = document.getElementById('activeStaffName');
    const popStaffName = document.getElementById('popoverStaffName');
    if (staffNameEl && popStaffName) {
        popStaffName.innerText = staffNameEl.innerText || 'Admin Cashier';
    }

    if (typeof forceState === 'boolean') {
        popover.style.display = forceState ? 'block' : 'none';
    } else {
        const isShown = popover.style.display === 'block';
        popover.style.display = isShown ? 'none' : 'block';
    }
}
window.toggleAccountPopover = toggleAccountPopover;

function setDashboardPaymentFilter(mode) {
    const sel = document.getElementById('dashPayModeFilter');
    if (sel) {
        sel.value = mode;
    }
    document.querySelectorAll('.dashPayFilterPill').forEach(pill => {
        if (pill.getAttribute('data-mode') === mode) {
            pill.classList.add('active');
        } else {
            pill.classList.remove('active');
        }
    });
    renderDashboardAnalytics();
}
window.setDashboardPaymentFilter = setDashboardPaymentFilter;

let currentDashboardViewMode = 'cards';
if (typeof window !== 'undefined') window.currentDashboardViewMode = currentDashboardViewMode;

function setDashboardViewMode(mode) {
    currentDashboardViewMode = 'cards';
    if (typeof window !== 'undefined') window.currentDashboardViewMode = 'cards';
    try { localStorage.setItem('billnaw_dashboard_view_mode', 'cards'); } catch (e) {}

    const cardsGrid = document.getElementById('historyCardsGrid');
    const tableWrap = document.getElementById('historyTableViewWrap');
    const cardsBtn = document.getElementById('dashViewModeCardsBtn');
    const tableBtn = document.getElementById('dashViewModeTableBtn');

    if (cardsGrid) cardsGrid.style.display = 'grid';
    if (tableWrap) tableWrap.style.display = 'none';
    if (cardsBtn) cardsBtn.classList.add('active');
    if (tableBtn) tableBtn.classList.remove('active');
}
window.setDashboardViewMode = setDashboardViewMode;

// --- Decision 2: Clean Vertical Progress Meters for Categories & Payment Channels ---
function renderVerticalProgressMeters(orders) {
    const catContainer = document.getElementById('categoryVerticalMeters');
    const payContainer = document.getElementById('paymentVerticalMeters');
    const catTotalEl = document.getElementById('catMetersTotal');
    const payTotalEl = document.getElementById('paymentMetersTotal');

    if (!catContainer && !payContainer) return;

    const list = Array.isArray(orders) ? orders : [];

    // 1. Calculate Categories: Snacks, Beverages, Main Course, Others
    const catTotals = {
        'Snacks': 0,
        'Beverages': 0,
        'Main Course': 0,
        'Others': 0
    };

    list.forEach(o => {
        if (Array.isArray(o.rawItems)) {
            o.rawItems.forEach(i => {
                const dishCat = (i.category || getCategoryForDishName(i.name) || '').toLowerCase();
                const rev = (Number(i.price) || 0) * (Number(i.qty) || 1);
                if (dishCat.includes('snack') || dishCat.includes('roll') || dishCat.includes('burger') || dishCat.includes('sandwich')) {
                    catTotals['Snacks'] += rev;
                } else if (dishCat.includes('beverage') || dishCat.includes('tea') || dishCat.includes('coffee') || dishCat.includes('drink')) {
                    catTotals['Beverages'] += rev;
                } else if (dishCat.includes('main') || dishCat.includes('curry') || dishCat.includes('biryani') || dishCat.includes('rice') || dishCat.includes('thali')) {
                    catTotals['Main Course'] += rev;
                } else {
                    catTotals['Others'] += rev;
                }
            });
        } else if (o.items) {
            const rev = Number(o.amount) || 0;
            const lower = (o.items || '').toLowerCase();
            if (lower.includes('tea') || lower.includes('coffee') || lower.includes('shake') || lower.includes('chai')) {
                catTotals['Beverages'] += rev;
            } else if (lower.includes('samosa') || lower.includes('sandwich') || lower.includes('burger') || lower.includes('snack')) {
                catTotals['Snacks'] += rev;
            } else if (lower.includes('biryani') || lower.includes('paneer') || lower.includes('curry') || lower.includes('thali') || lower.includes('roti')) {
                catTotals['Main Course'] += rev;
            } else {
                catTotals['Others'] += rev;
            }
        }
    });

    const totalCatRev = Object.values(catTotals).reduce((a, b) => a + b, 0);
    if (catTotalEl) catTotalEl.innerText = `Total: ₹ ${Math.round(totalCatRev).toLocaleString('en-IN')}`;

    if (catContainer) {
        const catConfig = [
            { key: 'Snacks', label: 'Snacks', color: '#143832' },
            { key: 'Beverages', label: 'Beverages', color: '#0284C7' },
            { key: 'Main Course', label: 'Mains', color: '#D97706' },
            { key: 'Others', label: 'Others', color: '#8B5CF6' }
        ];

        catContainer.innerHTML = catConfig.map(c => {
            const val = catTotals[c.key] || 0;
            const pct = totalCatRev > 0 ? Math.round((val / totalCatRev) * 100) : 0;
            const barHeight = val > 0 ? Math.max(6, Math.min(100, pct)) : 0;
            return `
                <div class="vertical-meter-col">
                    <span class="meter-val-text">₹ ${Math.round(val)}</span>
                    <div class="meter-track-vertical">
                        <div class="meter-fill-vertical" style="height: ${barHeight}%; --pct: ${barHeight}%; background: ${c.color};"></div>
                    </div>
                    <span class="meter-pct-badge">${pct}%</span>
                    <span class="meter-label-bottom" title="${c.label}">${c.label}</span>
                </div>
            `;
        }).join('');
    }

    // 2. Calculate Payment Channels: Cash, UPI, Card, Khata
    const payTotals = { 'Cash': 0, 'UPI': 0, 'Card': 0, 'Khata': 0 };
    list.forEach(o => {
        if (o && (String(o.status || '').toUpperCase() === 'VOID' || o.isVoided === true || o.voided === true || (o.void_audit && typeof o.void_audit === 'object') || (typeof isOrderVoided === 'function' && isOrderVoided(o)))) return;
        const mode = (o.paymentMode || 'Cash').trim().toUpperCase();
        if (mode === 'UPI') payTotals['UPI'] += (Number(o.amount) || 0);
        else if (mode === 'CARD') payTotals['Card'] += (Number(o.amount) || 0);
        else if (mode === 'KHATA') payTotals['Khata'] += (Number(o.amount) || 0);
        else payTotals['Cash'] += (Number(o.amount) || 0);
    });

    const totalPayRev = Object.values(payTotals).reduce((a, b) => a + b, 0);
    if (payTotalEl) payTotalEl.innerText = `Total: ₹ ${Math.round(totalPayRev).toLocaleString('en-IN')}`;

    if (payContainer) {
        const payConfig = [
            { key: 'Cash', label: 'Cash', color: '#10B981' },
            { key: 'UPI', label: 'UPI / QR', color: '#4361EE' },
            { key: 'Card', label: 'Card / POS', color: '#F77F00' }
        ];

        payContainer.innerHTML = payConfig.map(p => {
            const val = payTotals[p.key] || 0;
            const pct = totalPayRev > 0 ? Math.round((val / totalPayRev) * 100) : 0;
            const barHeight = val > 0 ? Math.max(6, Math.min(100, pct)) : 0;
            return `
                <div class="vertical-meter-col">
                    <span class="meter-val-text">₹ ${Math.round(val)}</span>
                    <div class="meter-track-vertical">
                        <div class="meter-fill-vertical" style="height: ${barHeight}%; --pct: ${barHeight}%; background: ${p.color};"></div>
                    </div>
                    <span class="meter-pct-badge">${pct}%</span>
                    <span class="meter-label-bottom" title="${p.label}">${p.label}</span>
                </div>
            `;
        }).join('');
    }
}
window.renderVerticalProgressMeters = renderVerticalProgressMeters;

// --- Decision 1: Master Header Unified Actions Dropdown Handlers ---
function toggleHeaderActionsDropdown(event) {
    if (event) {
        event.stopPropagation();
    }
    const dropdown = document.getElementById('headerActionsDropdown');
    const trigger = document.getElementById('headerActionsBtn');
    if (!dropdown) return;

    const isVisible = dropdown.style.display === 'block';
    dropdown.style.display = isVisible ? 'none' : 'block';
    if (trigger) trigger.setAttribute('aria-expanded', isVisible ? 'false' : 'true');

    if (!isVisible) {
        // Sync active cashier name
        const activeName = document.getElementById('activeStaffName')?.innerText || 'Admin';
        const hdrStaff = document.getElementById('hdrActionStaffName');
        if (hdrStaff) hdrStaff.innerText = activeName;

        // Sync unread notification count
        const notifBadge = document.getElementById('topbarNotificationBadge');
        const count = notifBadge ? parseInt(notifBadge.innerText) || 0 : 0;
        const hdrBadge = document.getElementById('headerDropdownNotificationBadge');
        if (hdrBadge) {
            hdrBadge.innerText = count;
            hdrBadge.style.display = count > 0 ? 'inline-block' : 'none';
        }
        const noticeDot = document.getElementById('headerActionsNoticeDot');
        if (noticeDot) {
            noticeDot.style.display = count > 0 ? 'block' : 'none';
        }
    }
}
window.toggleHeaderActionsDropdown = toggleHeaderActionsDropdown;

function closeHeaderActionsDropdown() {
    const dropdown = document.getElementById('headerActionsDropdown');
    const trigger = document.getElementById('headerActionsBtn');
    if (dropdown) dropdown.style.display = 'none';
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
}
window.closeHeaderActionsDropdown = closeHeaderActionsDropdown;

// Global click-outside listener to dismiss .action-dropdown menus, #accountPopoverCard, and #headerActionsDropdown
document.addEventListener('click', (event) => {
    // Action dropdowns dismissal
    if (!event.target.closest('.action-dropdown')) {
        closeAllActionDropdowns();
    }
    // Account Popover dismissal
    const popover = document.getElementById('accountPopoverCard');
    const trigger = document.getElementById('topbarStaffDisplay');
    if (popover && popover.style.display === 'block') {
        if (!popover.contains(event.target) && (!trigger || !trigger.contains(event.target))) {
            popover.style.display = 'none';
        }
    }
    // Header Actions Dropdown dismissal
    const hdrDropdown = document.getElementById('headerActionsDropdown');
    const hdrTrigger = document.getElementById('headerActionsBtn');
    if (hdrDropdown && hdrDropdown.style.display === 'block') {
        if (!hdrDropdown.contains(event.target) && (!hdrTrigger || !hdrTrigger.contains(event.target))) {
            closeHeaderActionsDropdown();
        }
    }
});

// Window resize listener to dismiss mobile dropdown on wide screens
window.addEventListener('resize', () => {
    if (window.innerWidth >= 1080) {
        closeHeaderActionsDropdown();
    }
});

// Escape key listener for accessible dismissal of open dropdowns
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        closeHeaderActionsDropdown();
        closeAllActionDropdowns();
        const popover = document.getElementById('accountPopoverCard');
        if (popover) popover.style.display = 'none';
        if (typeof toggleWaPreviewExpand === 'function') {
            toggleWaPreviewExpand(false);
        }
        // Note: #ordersLogModal Escape dismissal is handled in top-down z-index order by app.js dismissTopModal()
    }
});

// Real-time synchronization: Re-render dashboard analytics when remote/subcollection invoices arrive
if (typeof window !== 'undefined') {
    window.addEventListener('billnaw:invoices-updated', () => {
        if (typeof renderDashboardAnalytics === 'function') {
            const dashTab = document.getElementById('dashboard');
            if (dashTab && dashTab.classList.contains('active')) {
                renderDashboardAnalytics();
            }
        }
        const ordersLogModal = document.getElementById('ordersLogModal');
        if (ordersLogModal && ordersLogModal.style.display !== 'none' && typeof renderOrdersLogModalCards === 'function') {
            renderOrdersLogModalCards();
        }
    });
}
