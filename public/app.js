let ME = null;
let USERS = [];
let FUNDS = [];
let BUDGET_LINES = [];
let DIRECTIONS = [];
let ACCOUNTS = [];
let ALLOCATION_RULES = [];
let SETTINGS = {};

async function api(path, options) {
  const res = await fetch('/api' + path, Object.assign({
    headers: { 'Content-Type': 'application/json' }
  }, options));
  if (res.status === 401) { location.href = 'login.html'; throw new Error('Не авторизованы'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
  return data;
}

const GROUP_LABELS = { revenue: 'ФП — % от Дохода', margin: 'ФМ — % от Маржинального дохода', adjusted: 'ФС — % от Скорр. дохода' };
const GROUP_ORDER = ['revenue', 'margin', 'adjusted'];

function userName(id) { const u = USERS.find(x => x.id === id); return u ? u.name : '—'; }
function fundName(id) { const f = FUNDS.find(x => x.id === id); return f ? (f.code + ' ' + f.name) : '—'; }
function lineLabel(id) { const l = BUDGET_LINES.find(x => x.id === id); return l ? (l.code + ' ' + l.name) : '—'; }
function directionName(id) { const d = DIRECTIONS.find(x => x.id === id); return d ? d.name : '—'; }
function accountName(id) { const a = ACCOUNTS.find(x => x.id === id); return a ? a.name : '—'; }
function fundGroupLabel(fundId) { const f = FUNDS.find(x => x.id === fundId); return f ? (GROUP_LABELS[f.groupType] || '—') : '—'; }
function fundGroupId(fundId) { const f = FUNDS.find(x => x.id === fundId); return f ? f.groupType : null; }
function money(n) { return Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
function toDateStr(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function fmtDateRu(dateStr) { const [y, m, d] = dateStr.split('-'); return `${d}.${m}.${y}`; }
// Платёжный день в компании — четверг; "ближайший" включает сегодня, если сегодня и есть четверг.
function nearestThursday(from) {
  const d = new Date(from);
  const diff = (4 - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + diff);
  return toDateStr(d);
}
function statusBadge(status) {
  const labels = { draft: 'Черновик', pending: 'На согласовании', approved: 'Утверждена', rejected: 'Отклонена', paid: 'Оплачена' };
  return `<span class="badge ${status}">${labels[status] || status}</span>`;
}

async function init() {
  try {
    const data = await api('/me');
    ME = data.user;
    ME.fullAccess = data.fullAccess;
    ME.isCfo = data.isCfo;
  } catch (e) { return; }

  document.getElementById('userName').textContent = ME.name + (ME.role === 'admin' ? ' (админ)' : '');
  if (ME.role === 'admin') document.getElementById('adminTabBtn').style.display = '';
  if (ME.fullAccess) {
    document.getElementById('allTabBtn').style.display = '';
    document.getElementById('payTabBtn').style.display = '';
    document.getElementById('fundsTabBtn').style.display = '';
  }
  if (ME.mustChangePassword) showChangePassword();

  document.querySelectorAll('#tabs button').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  [USERS, FUNDS, BUDGET_LINES, DIRECTIONS, ACCOUNTS, ALLOCATION_RULES, SETTINGS] = await Promise.all([
    api('/users'), api('/funds'), api('/budget-lines'), api('/directions'), api('/accounts'), api('/allocation-rules'), api('/settings')
  ]);

  const today = toDateStr(new Date());
  document.getElementById('nr_dueDate').value = nearestThursday(new Date());
  document.getElementById('rev_date').value = today;
  document.getElementById('rule_effective_from').value = today;
  document.getElementById('summary_date').value = today;
  document.getElementById('acc_balance_date').value = today;
  document.getElementById('acc_balance_date').addEventListener('change', refreshAccountBalancesAsOf);
  document.getElementById('rev_balance_date').value = today;
  document.getElementById('rev_balance_date').addEventListener('change', refreshRevenueByDirection);
  // Периоды по умолчанию — текущая финансовая неделя (ср-вт), а не календарная.
  const financialWeek = financialWeekRange(0);
  document.getElementById('rev_period_from').value = financialWeek.from;
  document.getElementById('rev_period_to').value = financialWeek.to;
  document.getElementById('summary_period_from').value = financialWeek.from;
  document.getElementById('summary_period_to').value = financialWeek.to;
  document.getElementById('funds_period_from').value = financialWeek.from;
  document.getElementById('funds_period_to').value = financialWeek.to;

  refreshDirectionSelects();
  refreshFundSelects();
  refreshBudgetLineSelects();
  refreshNrBudgetLineOptions();

  document.getElementById('nr_fund').addEventListener('change', () => { refreshNrBudgetLineOptions(); updateLineInfo(); });
  document.getElementById('nr_budgetLine').addEventListener('change', updateLineInfo);
  document.getElementById('nr_dueDate').addEventListener('change', updateLineInfo);
  updateLineInfo();

  document.getElementById('rule_fund_select').addEventListener('change', updateRuleDirectionVisibility);
  updateRuleDirectionVisibility();

  await refreshAccounts();
  await refreshRevenueByDirection();
  await refreshRevenueList();
  await refreshAllocationRules();
  await refreshDaySummary();
  await refreshReconciliation();
  await refreshFunds();
  await refreshMine();
  await refreshApprovals();
  await refreshAllRequests();
  await refreshPaymentQueue();
  await refreshLines();
  if (ME.role === 'admin') await refreshUsers();
}

function fillSelect(id, items, keepFirst) {
  const select = document.getElementById(id);
  if (!select) return;
  const keep = keepFirst ? select.innerHTML : '';
  select.innerHTML = keep;
  items.forEach(it => {
    const opt = document.createElement('option');
    opt.value = it.value; opt.textContent = it.label;
    select.appendChild(opt);
  });
}

function refreshDirectionSelects() {
  fillSelect('rev_direction', DIRECTIONS.map(d => ({ value: d.id, label: d.name })));
  fillSelect('rule_direction_select', DIRECTIONS.map(d => ({ value: d.id, label: d.name })), true);
}
// Фонды, доступные этому пользователю: он либо ответственный ЦФО по статье
// (BUDGET_LINES.responsibleUserId — один человек, он же согласует), либо ему
// выдан отдельный доступ как обычному сотруднику (FUNDS.accessUserIds).
function myFundIds() {
  if (!ME) return [];
  const viaResponsible = BUDGET_LINES.filter(l => l.responsibleUserId === ME.id).map(l => l.fundId);
  const viaAccess = FUNDS.filter(f => (f.accessUserIds || []).includes(ME.id)).map(f => f.id);
  return Array.from(new Set([...viaResponsible, ...viaAccess].filter(Boolean)));
}
function refreshFundSelects() {
  const active = FUNDS.filter(f => !f.archived);
  fillSelect('rule_fund_select', active.map(f => ({ value: f.id, label: f.code + ' — ' + f.name })));
  fillSelect('fund_balance_select', active.map(f => ({ value: f.id, label: f.code + ' — ' + f.name })));
  fillSelect('op_from', active.map(f => ({ value: f.id, label: f.code + ' — ' + f.name })));
  fillSelect('op_to', active.map(f => ({ value: f.id, label: f.code + ' — ' + f.name })));
  const own = myFundIds();
  const nrFunds = (ME && ME.fullAccess) ? active : active.filter(f => own.includes(f.id));
  fillSelect('nr_fund', nrFunds.map(f => ({ value: f.id, label: f.code + ' — ' + f.name })), true);
  updateRuleDirectionVisibility();
  document.getElementById('fundsMovementBlock').style.display = (ME && ME.isCfo) ? '' : 'none';
  document.getElementById('fundsTransferBlock').style.display = (ME && ME.fullAccess) ? '' : 'none';
}
function refreshBudgetLineSelects() {
  const active = BUDGET_LINES.filter(l => !l.archived);
  fillSelect('plan_line_select', active.map(l => ({ value: l.id, label: l.code + ' — ' + l.name })));
}
// Статья жёстко привязана к одному фонду — список статей на новой заявке
// фильтруется по фонду, выбранному выше, чтобы нельзя было выбрать чужую статью.
function refreshNrBudgetLineOptions() {
  const fundId = document.getElementById('nr_fund').value;
  const select = document.getElementById('nr_budgetLine');
  if (!fundId) { select.innerHTML = '<option value="">— сначала выберите фонд —</option>'; return; }
  const items = BUDGET_LINES.filter(l => !l.archived && l.fundId === fundId)
    .map(l => ({ value: l.id, label: l.code + ' — ' + l.name }));
  select.innerHTML = '<option value="">— выберите статью —</option>';
  items.forEach(it => {
    const opt = document.createElement('option');
    opt.value = it.value; opt.textContent = it.label;
    select.appendChild(opt);
  });
}
function updateRuleDirectionVisibility() {
  const fund = FUNDS.find(f => f.id === document.getElementById('rule_fund_select').value);
  document.getElementById('rule_direction_wrap').style.display = fund && fund.groupType === 'revenue' ? '' : 'none';
}

function switchTab(tab) {
  document.querySelectorAll('.tab-content').forEach(el => el.style.display = 'none');
  document.querySelectorAll('#tabs button').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + tab).style.display = '';
  const tabBtn = document.querySelector(`#tabs button[data-tab="${tab}"]`);
  if (tabBtn) tabBtn.classList.add('active');
}

// ---------- Reconciliation banner ----------

async function refreshReconciliation() {
  const r = await api('/reconciliation');
  const el = document.getElementById('reconBanner');
  const ok = Math.abs(r.difference) < 0.01;
  el.innerHTML = `<b>Сверка:</b> остаток во всех фондах ${money(r.totalFundsBalance)} руб.
    &nbsp;|&nbsp; остаток на счетах и в кассе ${money(r.totalAccountsBalance)} руб.
    &nbsp;|&nbsp; расхождение: <span class="${ok ? 'ok' : 'warn'}">${money(r.difference)} руб.${ok ? ' (сходится)' : ' — ЕСТЬ РАСХОЖДЕНИЕ!'}</span>`;
}

// ---------- Accounts / cash ----------

async function refreshAccounts() {
  ACCOUNTS = await api('/accounts');
  fillSelect('nr_account', ACCOUNTS.map(a => ({ value: a.id, label: a.name + (a.type === 'cash' ? ' (касса)' : '') })));
  const el = document.getElementById('accountsList');
  if (!ACCOUNTS.length) { el.innerHTML = '<p class="muted">Счета и касса ещё не добавлены.</p>'; return; }
  const { date: lastEntryDate } = await api('/accounts/last-entry-date');
  const lastEntryLabel = lastEntryDate ? fmtDateRu(lastEntryDate) : '—';
  let html = `<table><tr><th>Название</th><th>Тип</th><th>Остаток на ${lastEntryLabel}</th><th>Остаток на дату</th><th></th></tr>`;
  ACCOUNTS.forEach(a => {
    html += `<tr><td>${a.name}</td><td>${a.type === 'cash' ? 'Касса' : 'Расчётный счёт'}</td><td>${money(a.balance)}</td>`
      + `<td><input type="number" step="0.01" id="acc_inline_${a.id}" style="margin:0" oninput="updateAccTotal()"></td>`
      + `<td><button class="icon-btn" title="Сохранить" onclick="setAccountBalance('${a.id}')">&#10003;</button></td></tr>`;
  });
  html += `<tr><td><b>Итого</b></td><td></td><td><b id="acc_total_current"></b></td><td><b id="acc_total_entered"></b></td><td></td></tr>`;
  html += '</table>';
  el.innerHTML = html;
  await refreshAccountBalancesAsOf();
}

async function refreshAccountBalancesAsOf() {
  const date = document.getElementById('acc_balance_date').value || toDateStr(new Date());
  const balances = await api(`/accounts/balances-as-of?date=${date}`);
  balances.forEach(b => {
    const input = document.getElementById(`acc_inline_${b.id}`);
    if (input) input.value = round2(b.balance);
  });
  updateAccTotal();
}

function updateAccTotal() {
  const currentEl = document.getElementById('acc_total_current');
  const enteredEl = document.getElementById('acc_total_entered');
  if (!currentEl || !enteredEl) return;
  const totalCurrent = ACCOUNTS.reduce((sum, a) => sum + Number(a.balance || 0), 0);
  const totalEntered = ACCOUNTS.reduce((sum, a) => {
    const input = document.getElementById(`acc_inline_${a.id}`);
    const v = input && input.value !== '' ? Number(input.value) : 0;
    return sum + v;
  }, 0);
  currentEl.textContent = money(totalCurrent);
  enteredEl.textContent = money(totalEntered);
}

async function createAccount() {
  const status = document.getElementById('acc_status');
  try {
    await api('/admin/accounts', {
      method: 'POST',
      body: JSON.stringify({ name: document.getElementById('acc_name').value, type: document.getElementById('acc_type').value })
    });
    status.className = 'status-msg success'; status.textContent = 'Добавлено.';
    document.getElementById('acc_name').value = '';
    await refreshAccounts();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function setAccountBalance(id) {
  const status = document.getElementById('acc_balance_status');
  try {
    const input = document.getElementById(`acc_inline_${id}`);
    if (input.value === '') throw new Error('Введите сумму остатка.');
    const date = document.getElementById('acc_balance_date').value || undefined;
    await api(`/admin/accounts/${id}/set-balance`, {
      method: 'POST',
      body: JSON.stringify({ targetBalance: input.value, date })
    });
    status.className = 'status-msg success'; status.textContent = 'Остаток сохранён.';
    await refreshAccounts(); await refreshReconciliation();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

// ---------- Revenue ----------

async function createDirection() {
  const status = document.getElementById('rev_dir_status');
  try {
    const name = document.getElementById('rev_new_direction').value.trim();
    if (!name) throw new Error('Укажите название направления');
    await api('/admin/directions', { method: 'POST', body: JSON.stringify({ name }) });
    DIRECTIONS = await api('/directions');
    refreshDirectionSelects();
    await refreshRevenueByDirection();
    document.getElementById('rev_new_direction').value = '';
    status.className = 'status-msg success'; status.textContent = 'Направление добавлено.';
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function submitRevenue() {
  const status = document.getElementById('rev_status');
  try {
    const payload = {
      directionId: document.getElementById('rev_direction').value,
      date: document.getElementById('rev_date').value,
      amount: document.getElementById('rev_amount').value,
      comment: document.getElementById('rev_comment').value
    };
    let result;
    status.className = 'status-msg success';
    if (editingRevenueId) {
      result = await api(`/admin/revenue/${editingRevenueId}`, { method: 'PUT', body: JSON.stringify(payload) });
      status.textContent = `Запись изменена, фонды за ${payload.date} пересчитаны.`;
    } else {
      result = await api('/revenue', { method: 'POST', body: JSON.stringify(payload) });
      status.textContent = result.postings
        ? `Выручка внесена, фонды за ${payload.date} пересчитаны (${result.postings} начислени${result.postings === 1 ? 'е' : 'й'}).`
        : 'Выручка внесена. Внимание: ни для одного фонда нет активного правила — деньги не попали ни в один фонд!';
    }
    cancelRevenueEdit();
    await refreshRevenueByDirection(); await refreshRevenueList(); await refreshFunds(); await refreshReconciliation();
    if (document.getElementById('summary_date').value === payload.date) await refreshDaySummary();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

// ---------- Revenue: quick entry by direction (за дату) ----------

async function refreshRevenueByDirection() {
  const date = document.getElementById('rev_balance_date').value || toDateStr(new Date());
  const entries = await api(`/revenue?from=${date}&to=${date}`);
  const el = document.getElementById('revenueByDirectionList');
  if (!DIRECTIONS.length) { el.innerHTML = '<p class="muted">Сначала добавьте хотя бы одно направление дохода.</p>'; return; }
  let html = '<table><tr><th>Направление</th><th>Сумма за дату</th><th></th></tr>';
  let total = 0;
  DIRECTIONS.forEach(d => {
    const sum = round2(entries.filter(e => e.directionId === d.id).reduce((s, e) => s + Number(e.amount), 0));
    total += sum;
    html += `<tr><td>${d.name}</td>`
      + `<td><input type="number" step="0.01" id="rev_inline_${d.id}" value="${sum ? sum : ''}" style="margin:0"></td>`
      + `<td><button class="icon-btn" title="Сохранить" onclick="saveRevenueInline('${d.id}')">&#10003;</button></td></tr>`;
  });
  html += `<tr><td><b>Итого</b></td><td><b>${money(total)}</b></td><td></td></tr>`;
  html += '</table>';
  el.innerHTML = html;
}

async function saveRevenueInline(directionId) {
  const status = document.getElementById('rev_inline_status');
  const date = document.getElementById('rev_balance_date').value || toDateStr(new Date());
  const input = document.getElementById(`rev_inline_${directionId}`);
  if (input.value === '') { status.className = 'status-msg error'; status.textContent = 'Введите сумму.'; return; }
  try {
    const dayEntries = (await api(`/revenue?from=${date}&to=${date}`)).filter(e => e.directionId === directionId);
    if (dayEntries.length > 1) {
      status.className = 'status-msg error';
      status.textContent = 'За эту дату и направление уже несколько отдельных записей — отредактируйте их по отдельности в списке ниже.';
      return;
    }
    let result;
    if (dayEntries.length === 1) {
      result = await api(`/admin/revenue/${dayEntries[0].id}`, {
        method: 'PUT', body: JSON.stringify({ directionId, date, amount: input.value, comment: dayEntries[0].comment })
      });
    } else {
      result = await api('/revenue', { method: 'POST', body: JSON.stringify({ directionId, date, amount: input.value, comment: '' }) });
    }
    status.className = 'status-msg success';
    status.textContent = `Сохранено, фонды за ${date} пересчитаны.`;
    await refreshRevenueByDirection(); await refreshRevenueList(); await refreshFunds(); await refreshReconciliation();
    if (document.getElementById('summary_date').value === date) await refreshDaySummary();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

// ---------- Revenue: period report ----------

function weekStart(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - dow);
  return toDateStr(d);
}

async function refreshRevenuePeriodReport() {
  const from = document.getElementById('rev_period_from').value;
  const to = document.getElementById('rev_period_to').value;
  const groupBy = document.getElementById('rev_period_group').value;
  const el = document.getElementById('revPeriodReport');
  if (!from || !to) { el.innerHTML = '<p class="muted">Укажите период.</p>'; return; }

  const entries = await api(`/revenue?from=${from}&to=${to}`);
  const groups = {};
  entries.forEach(e => {
    const key = groupBy === 'week' ? weekStart(e.date) : e.date;
    if (!groups[key]) groups[key] = {};
    groups[key][e.directionId] = (groups[key][e.directionId] || 0) + Number(e.amount);
  });
  const keys = Object.keys(groups).sort();
  if (!keys.length) { el.innerHTML = '<p class="muted">За этот период записей нет.</p>'; return; }

  let html = '<table><tr><th>' + (groupBy === 'week' ? 'Неделя с' : 'Дата') + '</th>';
  DIRECTIONS.forEach(d => html += `<th>${d.name}</th>`);
  html += '<th>Итого</th></tr>';
  const columnTotals = {};
  let grandTotal = 0;
  keys.forEach(key => {
    html += `<tr><td>${key}</td>`;
    let rowTotal = 0;
    DIRECTIONS.forEach(d => {
      const v = groups[key][d.id] || 0;
      rowTotal += v;
      columnTotals[d.id] = (columnTotals[d.id] || 0) + v;
      html += `<td>${v ? money(v) : ''}</td>`;
    });
    grandTotal += rowTotal;
    html += `<td><b>${money(rowTotal)}</b></td></tr>`;
  });
  html += '<tr><td><b>Итого</b></td>';
  DIRECTIONS.forEach(d => html += `<td><b>${money(columnTotals[d.id] || 0)}</b></td>`);
  html += `<td><b>${money(grandTotal)}</b></td></tr>`;
  html += '</table>';
  el.innerHTML = html;
}

// ---------- Day summary ----------

async function refreshDaySummary() {
  const date = document.getElementById('summary_date').value || toDateStr(new Date());
  const s = await api(`/day-summary?date=${date}`);
  const el = document.getElementById('daySummary');
  const b = s.bases;
  const fsWarn = Math.abs(s.groupTotals.adjusted - 1) > 0.0005;
  el.innerHTML = `
    <table>
      <tr><th>Доход (сумма выручки за день)</th><td>${money(b.revenue)}</td></tr>
      <tr><td colspan="2" class="muted">− начислено в ФП (${(s.groupTotals.revenue * 100).toFixed(2)}%)</td></tr>
      <tr><th>Маржинальный доход</th><td>${money(b.marginBase)}</td></tr>
      <tr><td colspan="2" class="muted">− начислено в ФМ (${(s.groupTotals.margin * 100).toFixed(2)}%)</td></tr>
      <tr><th>Скорректированный доход</th><td>${money(b.adjustedBase)}</td></tr>
      <tr><td colspan="2" class="muted">− начислено в ФС (<span class="${fsWarn ? 'warn' : 'ok'}">${(s.groupTotals.adjusted * 100).toFixed(2)}%${fsWarn ? ' — должно быть 100%!' : ''}</span>)</td></tr>
      <tr><th>Итого начислено в фонды за день</th><td>${money(s.totalPosted)}</td></tr>
    </table>`;
}

async function refreshDaySummaryRange() {
  const from = document.getElementById('summary_period_from').value;
  const to = document.getElementById('summary_period_to').value;
  const el = document.getElementById('daySummaryRange');
  if (!from || !to) { el.innerHTML = '<p class="muted">Укажите период.</p>'; return; }

  const s = await api(`/day-summary/range?from=${from}&to=${to}`);
  const t = s.totals;
  const fpPct = t.revenue ? (t.fpTotal / t.revenue * 100) : 0;
  const fmPct = t.marginBase ? (t.fmTotal / t.marginBase * 100) : 0;
  const fsPct = t.adjustedBase ? (t.fsTotal / t.adjustedBase * 100) : 0;
  const fsWarn = t.adjustedBase > 0 && Math.abs(fsPct - 100) > 0.05;
  el.innerHTML = `
    <table>
      <tr><th>Доход за период</th><td>${money(t.revenue)}</td></tr>
      <tr><td colspan="2" class="muted">− начислено в ФП (${fpPct.toFixed(2)}% в среднем за период)</td></tr>
      <tr><th>Маржинальный доход</th><td>${money(t.marginBase)}</td></tr>
      <tr><td colspan="2" class="muted">− начислено в ФМ (${fmPct.toFixed(2)}% в среднем за период)</td></tr>
      <tr><th>Скорректированный доход</th><td>${money(t.adjustedBase)}</td></tr>
      <tr><td colspan="2" class="muted">− начислено в ФС (<span class="${fsWarn ? 'warn' : 'ok'}">${fsPct.toFixed(2)}% в среднем за период${fsWarn ? ' — должно быть 100%!' : ''}</span>)</td></tr>
      <tr><th>Итого начислено в фонды за период</th><td>${money(s.totalPosted)}</td></tr>
    </table>`;
}

let REVENUE_ENTRIES = [];
let editingRevenueId = null;

async function refreshRevenueList() {
  REVENUE_ENTRIES = await api('/revenue');
  const el = document.getElementById('revenueList');
  if (!REVENUE_ENTRIES.length) { el.innerHTML = '<p class="muted">Записей ещё нет.</p>'; return; }
  const isAdmin = ME && ME.role === 'admin';
  let html = '<table><tr><th>Дата</th><th>Направление</th><th>Сумма</th><th>Комментарий</th>' + (isAdmin ? '<th></th>' : '') + '</tr>';
  REVENUE_ENTRIES.slice(0, 50).forEach(e => {
    html += `<tr><td>${e.date}</td><td>${directionName(e.directionId)}</td><td>${money(e.amount)}</td><td>${e.comment || ''}</td>`;
    if (isAdmin) {
      html += `<td style="white-space:nowrap">
        <button class="icon-btn icon-edit" title="Изменить" onclick="editRevenueEntry('${e.id}')">&#9998;</button>
        <button class="icon-btn icon-delete" title="Удалить" onclick="deleteRevenueEntry('${e.id}')">&#10005;</button>
      </td>`;
    }
    html += '</tr>';
  });
  html += '</table>';
  el.innerHTML = html;
}

function editRevenueEntry(id) {
  const e = REVENUE_ENTRIES.find(x => x.id === id);
  if (!e) return;
  editingRevenueId = id;
  document.getElementById('rev_direction').value = e.directionId;
  document.getElementById('rev_date').value = e.date;
  document.getElementById('rev_amount').value = e.amount;
  document.getElementById('rev_comment').value = e.comment || '';
  document.getElementById('rev_edit_panel').style.display = '';
  document.getElementById('rev_edit_panel').scrollIntoView({ behavior: 'smooth' });
}

function cancelRevenueEdit() {
  editingRevenueId = null;
  document.getElementById('rev_amount').value = '';
  document.getElementById('rev_comment').value = '';
  document.getElementById('rev_edit_panel').style.display = 'none';
}

async function deleteRevenueEntry(id) {
  if (!confirm('Удалить эту запись о выручке? Фонды за эту дату будут пересчитаны заново.')) return;
  try {
    await api(`/admin/revenue/${id}`, { method: 'DELETE' });
    if (editingRevenueId === id) cancelRevenueEdit();
    await refreshRevenueByDirection(); await refreshRevenueList(); await refreshFunds(); await refreshReconciliation(); await refreshDaySummary();
  } catch (e) { alert(e.message); }
}

// ---------- Allocation rules ----------

async function refreshAllocationRules() {
  ALLOCATION_RULES = await api('/allocation-rules');
  const el = document.getElementById('rulesTable');
  if (!ALLOCATION_RULES.length) { el.innerHTML = '<p class="muted">Правил ещё нет.</p>'; return; }
  const sorted = ALLOCATION_RULES.slice().sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1));
  let html = '<table><tr><th>Фонд</th><th>Тип / база</th><th>Направление</th><th>%</th><th>Действует с</th><th></th></tr>';
  sorted.forEach(r => {
    const dirLabel = r.directionId ? directionName(r.directionId) : (fundGroupId(r.fundId) === 'revenue' ? 'Общий доход' : '—');
    html += `<tr><td>${fundName(r.fundId)}</td><td>${fundGroupLabel(r.fundId)}</td><td>${dirLabel}</td><td>${(r.percent * 100).toFixed(2)}%</td><td>${r.effectiveFrom}</td>`
      + `<td><button class="secondary" style="margin:0;padding:4px 8px;font-size:12px" onclick="editAllocationRule('${r.id}')">Изменить</button></td></tr>`;
  });
  html += '</table>';
  el.innerHTML = html;
}

function editAllocationRule(id) {
  const r = ALLOCATION_RULES.find(x => x.id === id);
  if (!r) return;
  document.getElementById('rule_fund_select').value = r.fundId;
  document.getElementById('rule_percent').value = (r.percent * 100).toFixed(2);
  document.getElementById('rule_effective_from').value = r.effectiveFrom;
  updateRuleDirectionVisibility();
  document.getElementById('rule_direction_select').value = r.directionId || '';
  document.getElementById('tab-rules').scrollIntoView({ behavior: 'smooth' });
}

// Picks, for a given fund, the allocation rule version in effect on asOfDate
// (same logic as the server's activeRuleForFund, used here only to pre-fill the form).
function activeRuleClientSide(fundId, asOfDate) {
  const candidates = ALLOCATION_RULES.filter(r => r.fundId === fundId && r.effectiveFrom <= asOfDate);
  if (!candidates.length) return null;
  return candidates.reduce((best, r) => (!best || r.effectiveFrom > best.effectiveFrom) ? r : best, null);
}

function openNewRulePanel() {
  document.getElementById('bulkRulePanel').style.display = '';
  if (!document.getElementById('bulk_effective_from').value) {
    document.getElementById('bulk_effective_from').value = toDateStr(new Date());
  }
  document.getElementById('bulk_effective_from').addEventListener('change', renderBulkFundInputs);
  renderBulkFundInputs();
  document.getElementById('bulkRulePanel').scrollIntoView({ behavior: 'smooth' });
}

function renderBulkFundInputs() {
  const asOfDate = document.getElementById('bulk_effective_from').value || toDateStr(new Date());
  const el = document.getElementById('bulkFundInputs');
  if (!FUNDS.length) { el.innerHTML = '<p class="muted">Сначала добавьте хотя бы один фонд.</p>'; return; }

  let html = '';
  GROUP_ORDER.forEach(groupType => {
    const groupFunds = FUNDS.filter(f => f.groupType === groupType && !f.archived);
    if (!groupFunds.length) return;
    const isRevenue = groupType === 'revenue';
    html += `<h4 style="margin-bottom:4px">${GROUP_LABELS[groupType]}</h4><table><tr><th>Фонд</th>`
      + (isRevenue ? '<th style="width:200px">Направление</th>' : '')
      + '<th style="width:140px">% (0–100)</th></tr>';
    groupFunds.forEach(f => {
      const active = activeRuleClientSide(f.id, asOfDate);
      const value = active ? (active.percent * 100).toFixed(2) : '';
      html += `<tr><td>${f.code} — ${f.name}</td>`;
      if (isRevenue) {
        html += `<td><select id="bulk_dir_${f.id}"><option value=""${active && !active.directionId ? ' selected' : ''}>— Общий доход —</option>` + DIRECTIONS.map(d =>
          `<option value="${d.id}"${active && active.directionId === d.id ? ' selected' : ''}>${d.name}</option>`).join('') + '</select></td>';
      }
      html += `<td><input type="number" step="0.01" min="0" max="100" id="bulk_pct_${f.id}" value="${value}" placeholder="0"></td></tr>`;
    });
    html += '</table>';
  });
  el.innerHTML = html;
}

async function submitBulkRules() {
  const status = document.getElementById('bulk_status');
  const effectiveFrom = document.getElementById('bulk_effective_from').value;
  if (!effectiveFrom) { status.className = 'status-msg error'; status.textContent = 'Укажите дату действия'; return; }

  let saved = 0;
  try {
    for (const f of FUNDS) {
      const input = document.getElementById(`bulk_pct_${f.id}`);
      if (!input || input.value === '') continue;
      const percent = Number(input.value) / 100;
      const dirSelect = document.getElementById(`bulk_dir_${f.id}`);
      const directionId = dirSelect ? (dirSelect.value || null) : undefined;
      await api('/admin/allocation-rules', {
        method: 'POST', body: JSON.stringify({ fundId: f.id, percent, effectiveFrom, directionId })
      });
      saved++;
    }
    status.className = 'status-msg success';
    status.textContent = saved ? `Сохранено правил: ${saved}.` : 'Ничего не заполнено — нечего сохранять.';
    await refreshAllocationRules();
    if (saved) document.getElementById('bulkRulePanel').style.display = 'none';
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function saveAllocationRule() {
  const status = document.getElementById('rule_alloc_status');
  try {
    const fundId = document.getElementById('rule_fund_select').value;
    const percent = Number(document.getElementById('rule_percent').value || 0) / 100;
    const effectiveFrom = document.getElementById('rule_effective_from').value;
    const directionId = document.getElementById('rule_direction_select').value || null;
    if (!fundId) throw new Error('Выберите фонд');
    if (!effectiveFrom) throw new Error('Укажите дату, с которой действует правило');
    await api('/admin/allocation-rules', { method: 'POST', body: JSON.stringify({ fundId, percent, effectiveFrom, directionId }) });
    status.className = 'status-msg success';
    status.textContent = 'Правило сохранено. Записи до этой даты, сделанные по прежнему правилу, не меняются.';
    await refreshAllocationRules();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function createFund() {
  const status = document.getElementById('new_fund_status');
  try {
    const groupType = document.getElementById('new_fund_type').value;
    const number = document.getElementById('new_fund_number').value;
    const name = document.getElementById('new_fund_name').value.trim();
    if (!name) throw new Error('Укажите название фонда');
    const fund = await api('/admin/funds', { method: 'POST', body: JSON.stringify({ groupType, number, name }) });
    FUNDS = await api('/funds');
    refreshFundSelects();
    document.getElementById('new_fund_number').value = '';
    document.getElementById('new_fund_name').value = '';
    status.className = 'status-msg success'; status.textContent = `Фонд добавлен: ${fund.code}.`;
    await refreshFunds();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

// ---------- Requests (later steps, already scaffolded) ----------

async function updateLineInfo() {
  const id = document.getElementById('nr_budgetLine').value;
  const info = document.getElementById('nr_lineInfo');
  if (!id) { info.textContent = ''; return; }
  const line = BUDGET_LINES.find(l => l.id === id);
  const fund = FUNDS.find(f => f.id === line.fundId);
  const period = (document.getElementById('nr_dueDate').value || toDateStr(new Date())).slice(0, 7);
  const remaining = await api(`/budget-lines/${id}/remaining?period=${period}`);
  let html = `Фонд: ${fund ? fund.code + ' — ' + fund.name : '—'} | Остаток фонда: ${fund ? money(fund.balance) + ' руб.' : '—'}<br>`;
  html += `Ответственный: ${userName(line.responsibleUserId)}<br>`;
  html += remaining.plan !== null
    ? `План на ${period}: ${money(remaining.plan)} руб., списано: ${money(remaining.spent)} руб., остаток по статье: <b>${money(remaining.remaining)}</b> руб.`
    : `План по статье на ${period} не задан.`;
  info.innerHTML = html;
}

let editingDraftId = null;
let editingApprovedId = null;

function toggleOffBudgetReason() {
  const checked = document.getElementById('nr_offBudget').checked;
  document.getElementById('nr_offBudgetBlock').style.display = checked ? '' : 'none';
  if (!checked) document.getElementById('nr_offBudgetReason').value = '';
}

function nrFormData() {
  const fd = new FormData();
  fd.append('budgetLineId', document.getElementById('nr_budgetLine').value);
  fd.append('accountId', document.getElementById('nr_account').value);
  fd.append('amount', document.getElementById('nr_amount').value);
  fd.append('dueDate', document.getElementById('nr_dueDate').value);
  fd.append('counterparty', document.getElementById('nr_counterparty').value);
  fd.append('purpose', document.getElementById('nr_purpose').value);
  fd.append('comment', document.getElementById('nr_comment').value);
  const offBudget = document.getElementById('nr_offBudget').checked;
  fd.append('offBudget', offBudget ? '1' : '0');
  fd.append('offBudgetReason', document.getElementById('nr_offBudgetReason').value);
  const file = document.getElementById('nr_attachment').files[0];
  if (file) fd.append('attachment', file);
  return fd;
}

function resetNrForm() {
  editingDraftId = null;
  editingApprovedId = null;
  document.getElementById('nr_editing_notice').style.display = 'none';
  document.getElementById('nr_editing_approved_notice').style.display = 'none';
  document.getElementById('nr_saveDraftBtn').style.display = '';
  document.getElementById('nr_submitBtn').style.display = '';
  document.getElementById('nr_saveApprovedBtn').style.display = 'none';
  document.getElementById('nr_fund').value = '';
  refreshNrBudgetLineOptions();
  document.getElementById('nr_account').value = '';
  document.getElementById('nr_amount').value = '';
  document.getElementById('nr_counterparty').value = '';
  document.getElementById('nr_purpose').value = '';
  document.getElementById('nr_comment').value = '';
  document.getElementById('nr_attachment').value = '';
  document.getElementById('nr_offBudget').checked = false;
  document.getElementById('nr_offBudgetReason').value = '';
  document.getElementById('nr_offBudgetBlock').style.display = 'none';
  document.getElementById('nr_dueDate').value = nearestThursday(new Date());
}

function cancelDraftEdit() { resetNrForm(); }

async function saveDraft() {
  const status = document.getElementById('nr_status');
  status.className = 'status-msg';
  try {
    const url = editingDraftId ? `/api/requests/${editingDraftId}` : '/api/requests';
    const formData = nrFormData();
    if (!editingDraftId) formData.append('asDraft', '1');
    const res = await fetch(url, { method: editingDraftId ? 'PUT' : 'POST', body: formData });
    if (res.status === 401) { location.href = 'login.html'; return; }
    const result = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(result.error || 'Ошибка запроса');
    status.className = 'status-msg success';
    status.textContent = `Черновик №${result.request.number} сохранён.`;
    await refreshMine();
  } catch (e) {
    status.className = 'status-msg error';
    status.textContent = e.message;
  }
}

async function submitRequest() {
  const status = document.getElementById('nr_status');
  status.className = 'status-msg';

  const fields = {
    fund: document.getElementById('nr_fund').value,
    budgetLineId: document.getElementById('nr_budgetLine').value,
    accountId: document.getElementById('nr_account').value,
    amount: document.getElementById('nr_amount').value,
    dueDate: document.getElementById('nr_dueDate').value,
    counterparty: document.getElementById('nr_counterparty').value,
    purpose: document.getElementById('nr_purpose').value,
    comment: document.getElementById('nr_comment').value
  };
  if (Object.values(fields).some(v => !v)) {
    status.className = 'status-msg error';
    status.textContent = 'Заполните все обязательные поля.';
    return;
  }
  if (document.getElementById('nr_offBudget').checked && !document.getElementById('nr_offBudgetReason').value.trim()) {
    status.className = 'status-msg error';
    status.textContent = 'Укажите причину сверхбюджетного платежа.';
    return;
  }

  try {
    const url = editingDraftId ? `/api/requests/${editingDraftId}/submit` : '/api/requests';
    const res = await fetch(url, { method: 'POST', body: nrFormData() });
    if (res.status === 401) { location.href = 'login.html'; return; }
    const result = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(result.error || 'Ошибка запроса');

    status.className = 'status-msg success';
    status.textContent = `Заявка №${result.request.number} отправлена, статус: ${statusBadge(result.request.status)}`;
    resetNrForm();
    await refreshMine(); await refreshFunds(); await refreshLines(); await refreshReconciliation();
  } catch (e) {
    status.className = 'status-msg error';
    status.textContent = e.message;
  }
}

async function editDraft(id) {
  try {
    const r = await api(`/requests/${id}`);
    editingDraftId = id;
    editingApprovedId = null;
    document.getElementById('nr_editing_approved_notice').style.display = 'none';
    document.getElementById('nr_saveDraftBtn').style.display = '';
    document.getElementById('nr_submitBtn').style.display = '';
    document.getElementById('nr_saveApprovedBtn').style.display = 'none';
    document.getElementById('nr_editing_notice').style.display = '';
    document.getElementById('nr_editing_number').textContent = r.number;
    document.getElementById('nr_fund').value = r.fundId || '';
    refreshNrBudgetLineOptions();
    document.getElementById('nr_budgetLine').value = r.budgetLineId || '';
    document.getElementById('nr_account').value = r.accountId || '';
    document.getElementById('nr_amount').value = r.amount || '';
    document.getElementById('nr_dueDate').value = r.dueDate || nearestThursday(new Date());
    document.getElementById('nr_counterparty').value = r.counterparty || '';
    document.getElementById('nr_purpose').value = r.purpose || '';
    document.getElementById('nr_comment').value = r.comment || '';
    document.getElementById('nr_attachment').value = '';
    document.getElementById('nr_offBudget').checked = !!r.offBudget;
    document.getElementById('nr_offBudgetReason').value = r.offBudgetReason || '';
    document.getElementById('nr_offBudgetBlock').style.display = r.offBudget ? '' : 'none';
    switchTab('new');
    updateLineInfo();
  } catch (e) { alert(e.message); }
}

async function editApprovedRequest(id) {
  try {
    const r = await api(`/requests/${id}`);
    editingApprovedId = id;
    editingDraftId = null;
    document.getElementById('nr_editing_notice').style.display = 'none';
    document.getElementById('nr_saveDraftBtn').style.display = 'none';
    document.getElementById('nr_submitBtn').style.display = 'none';
    document.getElementById('nr_saveApprovedBtn').style.display = '';
    document.getElementById('nr_editing_approved_notice').style.display = '';
    document.getElementById('nr_editing_approved_number').textContent = r.number;
    document.getElementById('nr_fund').value = r.fundId || '';
    refreshNrBudgetLineOptions();
    document.getElementById('nr_budgetLine').value = r.budgetLineId || '';
    document.getElementById('nr_account').value = r.accountId || '';
    document.getElementById('nr_amount').value = r.amount || '';
    document.getElementById('nr_dueDate').value = r.dueDate || nearestThursday(new Date());
    document.getElementById('nr_counterparty').value = r.counterparty || '';
    document.getElementById('nr_purpose').value = r.purpose || '';
    document.getElementById('nr_comment').value = r.comment || '';
    document.getElementById('nr_attachment').value = '';
    document.getElementById('nr_offBudget').checked = !!r.offBudget;
    document.getElementById('nr_offBudgetReason').value = r.offBudgetReason || '';
    document.getElementById('nr_offBudgetBlock').style.display = r.offBudget ? '' : 'none';
    switchTab('new');
    updateLineInfo();
  } catch (e) { alert(e.message); }
}

async function saveApprovedEdit() {
  const status = document.getElementById('nr_status');
  status.className = 'status-msg';

  const fields = {
    budgetLineId: document.getElementById('nr_budgetLine').value,
    accountId: document.getElementById('nr_account').value,
    amount: document.getElementById('nr_amount').value,
    dueDate: document.getElementById('nr_dueDate').value,
    counterparty: document.getElementById('nr_counterparty').value,
    purpose: document.getElementById('nr_purpose').value,
    comment: document.getElementById('nr_comment').value
  };
  if (Object.values(fields).some(v => !v)) {
    status.className = 'status-msg error';
    status.textContent = 'Заполните все обязательные поля.';
    return;
  }
  if (document.getElementById('nr_offBudget').checked && !document.getElementById('nr_offBudgetReason').value.trim()) {
    status.className = 'status-msg error';
    status.textContent = 'Укажите причину сверхбюджетного платежа.';
    return;
  }

  try {
    const res = await fetch(`/api/requests/${editingApprovedId}/edit-approved`, { method: 'PUT', body: nrFormData() });
    if (res.status === 401) { location.href = 'login.html'; return; }
    const result = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(result.error || 'Ошибка запроса');

    status.className = 'status-msg success';
    status.textContent = `Заявка №${result.request.number} изменена.`;
    resetNrForm();
    await refreshAllRequests(); await refreshPaymentQueue(); await refreshMine(); await refreshApprovals();
    await refreshFunds(); await refreshLines(); await refreshReconciliation();
  } catch (e) {
    status.className = 'status-msg error';
    status.textContent = e.message;
  }
}

async function deleteDraft(id) {
  if (!confirm('Удалить черновик?')) return;
  try {
    await api(`/requests/${id}`, { method: 'DELETE' });
    if (editingDraftId === id) resetNrForm();
    await refreshMine();
  } catch (e) { alert(e.message); }
}

async function viewRequest(id) {
  try {
    const r = await api(`/requests/${id}`);
    document.getElementById('reqm_number').textContent = r.number;
    const fund = FUNDS.find(f => f.id === r.fundId);
    const attachHtml = r.attachmentFile
      ? `<a href="/api/requests/${r.id}/attachment" target="_blank">${r.attachmentFile.originalName}</a>`
      : '—';
    let stepsHtml = '<p class="muted">Виз нет (принято без согласования).</p>';
    if (r.steps && r.steps.length) {
      stepsHtml = '<table><tr><th>#</th><th>Согласующий</th><th>Статус</th><th>Дата</th><th>Комментарий</th></tr>'
        + r.steps.map(s => `<tr><td>${s.order}</td><td>${userName(s.approverUserId)}</td><td>${statusBadge(s.status === 'waiting' ? 'pending' : s.status)}</td>`
          + `<td>${s.date ? fmtDateRu(s.date.slice(0, 10)) : '—'}</td><td>${s.comment || ''}</td></tr>`).join('')
        + '</table>';
    }
    document.getElementById('reqm_body').innerHTML = `
      <p><b>Фонд:</b> ${fund ? fund.code + ' — ' + fund.name : '—'}<br>
      <b>Статья:</b> ${lineLabel(r.budgetLineId)}<br>
      <b>Счёт:</b> ${accountName(r.accountId)}<br>
      <b>Сумма:</b> ${money(r.amount)} руб.<br>
      <b>Контрагент:</b> ${r.counterparty || '—'}<br>
      <b>Назначение платежа:</b> ${r.purpose || '—'}<br>
      <b>Комментарий:</b> ${r.comment || '—'}<br>
      <b>Срок оплаты:</b> ${r.dueDate ? fmtDateRu(r.dueDate) : '—'}<br>
      <b>Статус:</b> ${statusBadge(r.status)}<br>
      <b>Вложение:</b> ${attachHtml}${r.offBudget ? `<br><b class="warn">Вне бюджета:</b> ${r.offBudgetReason || '—'}` : ''}</p>
      <h4>Согласование</h4>
      ${stepsHtml}
    `;
    document.getElementById('reqModal').style.display = 'flex';
  } catch (e) { alert(e.message); }
}

async function refreshMine() {
  const list = await api('/requests?mine=1');
  const el = document.getElementById('mineList');
  if (!list.length) { el.innerHTML = '<p class="muted">Заявок пока нет.</p>'; return; }
  el.innerHTML = renderRequestsTable(list, false);
}

async function refreshApprovals() {
  const list = await api('/requests?pendingForMe=1');
  const el = document.getElementById('approveList');
  if (!list.length) { el.innerHTML = '<p class="muted">Нет заявок, ожидающих вашего согласования.</p>'; return; }
  el.innerHTML = renderRequestsTable(list, true);
}

async function refreshAllRequests() {
  if (!ME || !ME.fullAccess) return;
  const el = document.getElementById('allList');
  try {
    const list = await api('/requests');
    el.innerHTML = list.length ? renderRequestsTable(list, false) : '<p class="muted">Заявок пока нет.</p>';
  } catch (e) { el.innerHTML = `<p class="muted">${e.message}</p>`; }
}

async function refreshPaymentQueue() {
  if (!ME || !ME.fullAccess) return;
  const el = document.getElementById('payList');
  try {
    const list = (await api('/requests')).filter(r => r.status === 'approved');
    list.sort((a, b) => (a.dueDate || '') < (b.dueDate || '') ? -1 : 1);
    el.innerHTML = list.length ? renderRequestsTable(list, false) : '<p class="muted">Нет заявок, ожидающих оплаты.</p>';
  } catch (e) { el.innerHTML = `<p class="muted">${e.message}</p>`; }
}

function renderRequestsTable(list, withApproveActions) {
  const canEditDate = ME && ME.isCfo;
  let html = '<table><tr><th>№</th><th>Дата</th><th>Статья</th><th>Счёт</th><th>Сумма</th><th>Контрагент</th><th>Срок оплаты</th><th>Статус</th><th>Вложение</th><th>Действие</th></tr>';
  list.forEach(r => {
    const dueCell = (canEditDate && r.dueDate)
      ? `<input type="date" id="due_${r.id}" value="${r.dueDate}" style="margin:0;width:140px" onchange="changeDueDate('${r.id}')">`
      : (r.dueDate ? fmtDateRu(r.dueDate) : '—');
    const attachCell = r.attachmentFile
      ? `<a href="/api/requests/${r.id}/attachment" target="_blank" title="${r.attachmentFile.originalName}">📎</a>`
      : '—';

    let actions = `<button class="icon-btn icon-view" title="Открыть" onclick="viewRequest('${r.id}')">&#128065;</button>`;
    if (r.status === 'draft') {
      actions += `<button class="icon-btn icon-edit" title="Изменить" onclick="editDraft('${r.id}')">&#9998;</button>`
        + `<button class="icon-btn icon-delete" title="Удалить" onclick="deleteDraft('${r.id}')">&#10005;</button>`;
    }
    if (withApproveActions) {
      actions += `<button class="icon-btn icon-approve" title="Согласовать" onclick="decide('${r.id}','approve')">&#10003;</button>`
        + `<button class="icon-btn icon-reject" title="Отклонить" onclick="decide('${r.id}','reject')">&#10005;</button>`
        + (ME && ME.isCfo ? `<button class="icon-btn icon-postpone" title="Перенести на след. ФН" onclick="postponeRequest('${r.id}')">&#8594;</button>` : '');
    }
    if (r.status === 'approved' && ME && ME.isCfo) {
      actions += `<button class="icon-btn icon-edit" title="Изменить" onclick="editApprovedRequest('${r.id}')">&#9998;</button>`
        + `<button class="icon-btn icon-postpone" title="Перенести на след. ФН" onclick="postponeRequest('${r.id}')">&#8594;</button>`
        + `<button class="icon-btn icon-reject" title="Отклонить" onclick="decide('${r.id}','reject')">&#10005;</button>`;
    }
    if (r.status === 'approved' && ME && ME.fullAccess) {
      actions += `<button class="icon-btn icon-paid" title="Отметить оплаченной" onclick="markPaid('${r.id}')">&#128176;</button>`;
    }

    const offBudgetMark = r.offBudget ? ` <span class="warn" title="Вне бюджета: ${(r.offBudgetReason || '').replace(/"/g, '&quot;')}">&#9888;</span>` : '';
    html += `<tr><td>${r.number}</td><td>${r.date}</td><td>${lineLabel(r.budgetLineId)}${offBudgetMark}</td><td>${accountName(r.accountId)}</td><td>${money(r.amount)}</td>`
      + `<td>${r.counterparty || ''}</td><td>${dueCell}</td><td>${statusBadge(r.status)}</td><td>${attachCell}</td><td>${actions}</td></tr>`;
  });
  html += '</table>';
  return html;
}

async function markPaid(requestId) {
  try {
    await api(`/requests/${requestId}/mark-paid`, { method: 'POST' });
    await refreshAllRequests(); await refreshPaymentQueue(); await refreshMine(); await refreshApprovals();
  } catch (e) { alert(e.message); }
}

async function changeDueDate(requestId) {
  const value = document.getElementById(`due_${requestId}`).value;
  try {
    await api(`/requests/${requestId}/due-date`, { method: 'PUT', body: JSON.stringify({ dueDate: value }) });
    await refreshMine(); await refreshApprovals(); await refreshAllRequests(); await refreshPaymentQueue();
  } catch (e) { alert(e.message); }
}

async function postponeRequest(requestId) {
  try {
    const result = await api(`/requests/${requestId}/postpone`, { method: 'POST' });
    await refreshApprovals(); await refreshMine(); await refreshAllRequests(); await refreshPaymentQueue();
    alert(`Новая дата оплаты: ${fmtDateRu(result.dueDate)}`);
  } catch (e) { alert(e.message); }
}

async function decide(requestId, action) {
  const comment = prompt(action === 'approve' ? 'Комментарий (необязательно):' : 'Причина отклонения:') || '';
  try {
    await api(`/requests/${requestId}/${action}`, { method: 'POST', body: JSON.stringify({ comment }) });
    await refreshApprovals(); await refreshMine(); await refreshAllRequests(); await refreshPaymentQueue(); await refreshFunds(); await refreshLines(); await refreshReconciliation();
  } catch (e) { alert(e.message); }
}

async function refreshFunds() {
  FUNDS = await api('/funds');
  refreshFundSelects();
  if (!ME || !ME.fullAccess) return;
  const el = document.getElementById('fundsList');
  const showArchived = document.getElementById('funds_show_archived').checked;
  const isAdmin = ME && ME.role === 'admin';
  const list = showArchived ? FUNDS : FUNDS.filter(f => !f.archived);
  const btn = document.getElementById('funds_archive_btn');
  if (btn) { btn.style.display = isAdmin ? '' : 'none'; btn.textContent = showArchived ? 'Вернуть из архива' : 'Переместить в архив'; }

  const { from, to } = financialWeekRange(0);
  document.getElementById('fundsCurrentWeekLabel').textContent = `Текущая ФН: ${fmtDateRu(from)} — ${fmtDateRu(to)}`;
  const movement = await api(`/funds/period-movement?from=${from}&to=${to}`);
  const movementById = {};
  movement.funds.forEach(f => { movementById[f.id] = f; });

  let html = '<table><tr>' + (isAdmin ? '<th></th>' : '')
    + '<th>Код</th><th>Название</th><th>Остаток на начало</th><th>Поступило</th><th>Израсходовано</th><th>Остаток на конец</th><th></th></tr>';
  list.forEach(f => {
    const m = movementById[f.id] || { openingBalance: 0, inflow: 0, outflow: 0, closingBalance: f.balance };
    html += `<tr${f.archived ? ' style="opacity:.55"' : ''}>`;
    if (isAdmin) html += `<td><input type="checkbox" class="fund-check" value="${f.id}" style="width:auto;margin:0"></td>`;
    html += `<td>${f.code}</td><td>${f.name}${f.archived ? ' <span class="muted">(архив)</span>' : ''}</td>`
      + `<td>${money(m.openingBalance)}</td><td class="ok">${money(m.inflow)}</td><td class="warn">${money(m.outflow)}</td>`
      + `<td class="${m.closingBalance < 0 ? 'warn' : 'ok'}">${money(m.closingBalance)}</td>`
      + `<td><button class="icon-btn icon-view" title="Движение по фонду" onclick="viewFundLedger('${f.id}')">&#128065;</button>`
      + (isAdmin ? ` <button class="icon-btn" title="Доступ сотрудников" onclick="openFundAccess('${f.id}')">&#128100;</button>` : '')
      + `</td></tr>`;
  });
  html += '</table>';
  el.innerHTML = html;
  await refreshFundOperations();
}

const FUND_LEDGER_TYPE_LABELS = {
  accrual: 'Начисление', payment: 'Списание (заявка)', adjustment: 'Корректировка',
  transfer: 'Перемещение между фондами', income: 'Прочий приход', expense: 'Прочий расход'
};
const FUND_OP_TYPE_LABELS = { transfer: 'Перемещение', income: 'Прочий приход', expense: 'Прочий расход' };

async function viewFundLedger(fundId) {
  try {
    const fund = FUNDS.find(f => f.id === fundId);
    document.getElementById('flm_fundName').textContent = fund ? `${fund.code} — ${fund.name}` : '';
    const entries = (await api(`/funds/${fundId}/ledger`)).slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let running = 0;
    let html = '<table><tr><th>Дата</th><th>Тип</th><th>Сумма</th><th>Остаток</th><th>Комментарий</th></tr>';
    entries.forEach(e => {
      running += Number(e.amount);
      html += `<tr><td>${fmtDateRu(e.date)}</td><td>${FUND_LEDGER_TYPE_LABELS[e.type] || e.type}</td>`
        + `<td class="${e.amount < 0 ? 'warn' : 'ok'}">${money(e.amount)}</td><td>${money(running)}</td><td>${e.comment || ''}</td></tr>`;
    });
    if (!entries.length) html += '<tr><td colspan="5" class="muted">Движений нет.</td></tr>';
    html += '</table>';
    document.getElementById('flm_body').innerHTML = html;
    document.getElementById('fundLedgerModal').style.display = 'flex';
  } catch (e) { alert(e.message); }
}

let fam_fundId = null;
function openFundAccess(fundId) {
  const fund = FUNDS.find(f => f.id === fundId);
  if (!fund) return;
  fam_fundId = fundId;
  document.getElementById('fam_fundName').textContent = `${fund.code} — ${fund.name}`;
  const current = fund.accessUserIds || [];
  const responsibleIds = new Set(BUDGET_LINES.filter(l => l.fundId === fundId && l.responsibleUserId).map(l => l.responsibleUserId));
  let html = '';
  USERS.forEach(u => {
    if (responsibleIds.has(u.id)) return; // ответственный ЦФО уже имеет доступ по умолчанию
    const checked = current.includes(u.id) ? 'checked' : '';
    html += `<label style="display:block;margin:4px 0"><input type="checkbox" class="fam-check" value="${u.id}" ${checked} style="width:auto;margin-right:6px">${u.name}</label>`;
  });
  if (!html) html = '<p class="muted">Нет доступных сотрудников.</p>';
  document.getElementById('fam_body').innerHTML = html;
  document.getElementById('fundAccessModal').style.display = 'flex';
}

async function saveFundAccess() {
  if (!fam_fundId) return;
  const userIds = Array.from(document.querySelectorAll('.fam-check:checked')).map(c => c.value);
  try {
    await api(`/admin/funds/${fam_fundId}/access`, { method: 'POST', body: JSON.stringify({ userIds }) });
    document.getElementById('fundAccessModal').style.display = 'none';
    await refreshFunds();
  } catch (e) { alert(e.message); }
}

// Финансовая неделя в компании: среда - вторник (а не стандартная пн-вс).
function financialWeekRange(offset) {
  const now = new Date();
  const dow = now.getDay(); // 0=вс..6=сб
  const diffToWed = (dow - 3 + 7) % 7;
  const start = new Date(now);
  start.setDate(now.getDate() - diffToWed + offset * 7);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return { from: toDateStr(start), to: toDateStr(end) };
}

function setFinancialWeek(offset) {
  const { from, to } = financialWeekRange(offset);
  document.getElementById('funds_period_from').value = from;
  document.getElementById('funds_period_to').value = to;
  refreshFundsPeriodReport();
}

function setMovementFinancialWeek(offset) {
  const { from, to } = financialWeekRange(offset);
  document.getElementById('movement_period_from').value = from;
  document.getElementById('movement_period_to').value = to;
  refreshFundsPeriodMovement();
}

async function refreshFundsPeriodMovement() {
  if (!ME || !ME.isCfo) return;
  const from = document.getElementById('movement_period_from').value;
  const to = document.getElementById('movement_period_to').value;
  const el = document.getElementById('fundsMovementReport');
  if (!from || !to) { el.innerHTML = '<p class="muted">Укажите период.</p>'; return; }
  try {
    const s = await api(`/funds/period-movement?from=${from}&to=${to}`);
    let html = '<table><tr><th>Код</th><th>Название</th><th>Остаток на начало</th><th>Поступило</th><th>Выбыло</th><th>Остаток на конец</th></tr>';
    s.funds.filter(f => !f.archived).forEach(f => {
      html += `<tr><td>${f.code}</td><td>${f.name}</td><td>${money(f.openingBalance)}</td>`
        + `<td class="ok">${money(f.inflow)}</td><td class="warn">${money(f.outflow)}</td><td>${money(f.closingBalance)}</td></tr>`;
    });
    html += '</table>';
    el.innerHTML = html;
  } catch (e) { el.innerHTML = `<p class="muted">${e.message}</p>`; }
}

function updateFundOpFieldsVisibility() {
  const type = document.getElementById('op_type').value;
  document.getElementById('op_from_block').style.display = (type === 'transfer' || type === 'expense') ? '' : 'none';
  document.getElementById('op_to_block').style.display = (type === 'transfer' || type === 'income') ? '' : 'none';
}

async function createFundOperation() {
  const status = document.getElementById('op_status');
  status.className = 'status-msg';
  const type = document.getElementById('op_type').value;
  const fromFundId = document.getElementById('op_from').value;
  const toFundId = document.getElementById('op_to').value;
  const amount = document.getElementById('op_amount').value;
  const comment = document.getElementById('op_comment').value;
  if (!amount) { status.className = 'status-msg error'; status.textContent = 'Укажите сумму.'; return; }
  if (type === 'transfer' && (!fromFundId || !toFundId)) {
    status.className = 'status-msg error'; status.textContent = 'Выберите фонд-источник и фонд-получатель.'; return;
  }
  if (type === 'income' && !toFundId) { status.className = 'status-msg error'; status.textContent = 'Выберите фонд.'; return; }
  if (type === 'expense' && !fromFundId) { status.className = 'status-msg error'; status.textContent = 'Выберите фонд.'; return; }

  try {
    await api('/funds/operations', {
      method: 'POST',
      body: JSON.stringify({
        type,
        fromFundId: (type === 'transfer' || type === 'expense') ? fromFundId : undefined,
        toFundId: (type === 'transfer' || type === 'income') ? toFundId : undefined,
        amount, comment
      })
    });
    status.className = 'status-msg success';
    status.textContent = 'Операция проведена.';
    document.getElementById('op_amount').value = '';
    document.getElementById('op_comment').value = '';
    await refreshFunds(); await refreshFundOperations();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function refreshFundOperations() {
  if (!ME || !ME.fullAccess) return;
  const el = document.getElementById('fundOperationsList');
  try {
    const list = await api('/funds/operations');
    if (!list.length) { el.innerHTML = '<p class="muted">Операций пока нет.</p>'; return; }
    let html = '<table><tr><th>Дата</th><th>Тип</th><th>Откуда</th><th>Куда</th><th>Сумма</th><th>Комментарий</th><th>Автор</th></tr>';
    list.forEach(op => {
      const fromFund = FUNDS.find(f => f.id === op.fromFundId);
      const toFund = FUNDS.find(f => f.id === op.toFundId);
      html += `<tr><td>${fmtDateRu(op.date)}</td><td>${FUND_OP_TYPE_LABELS[op.type] || op.type}</td>`
        + `<td>${fromFund ? fromFund.code : '—'}</td><td>${toFund ? toFund.code : '—'}</td>`
        + `<td>${money(op.amount)}</td><td>${op.comment || ''}</td><td>${userName(op.userId)}</td></tr>`;
    });
    html += '</table>';
    el.innerHTML = html;
  } catch (e) { el.innerHTML = `<p class="muted">${e.message}</p>`; }
}

function setRevenueFinancialWeek(offset) {
  const { from, to } = financialWeekRange(offset);
  document.getElementById('rev_period_from').value = from;
  document.getElementById('rev_period_to').value = to;
  refreshRevenuePeriodReport();
}

function setSummaryFinancialWeek(offset) {
  const { from, to } = financialWeekRange(offset);
  document.getElementById('summary_period_from').value = from;
  document.getElementById('summary_period_to').value = to;
  refreshDaySummaryRange();
}

async function refreshFundsPeriodReport() {
  const from = document.getElementById('funds_period_from').value;
  const to = document.getElementById('funds_period_to').value;
  const el = document.getElementById('fundsPeriodReport');
  if (!from || !to) { el.innerHTML = '<p class="muted">Укажите период.</p>'; return; }
  const s = await api(`/funds/period-distribution?from=${from}&to=${to}`);
  let html = '<table><tr><th>Код</th><th>Название</th><th>Тип</th><th>Начислено за период</th></tr>';
  let total = 0;
  s.funds.forEach(f => {
    total += f.amount;
    html += `<tr><td>${f.code}</td><td>${f.name}</td><td>${GROUP_LABELS[f.groupType] || '—'}</td><td>${money(f.amount)}</td></tr>`;
  });
  html += `<tr><td colspan="3"><b>Итого</b></td><td><b>${money(total)}</b></td></tr>`;
  html += '</table>';
  el.innerHTML = html;
}

async function fundsBulkArchiveAction() {
  const showArchived = document.getElementById('funds_show_archived').checked;
  const ids = Array.from(document.querySelectorAll('.fund-check:checked')).map(c => c.value);
  if (!ids.length) { alert('Отметьте галочкой хотя бы один фонд.'); return; }
  try {
    for (const id of ids) {
      await api(`/admin/funds/${id}/archive`, { method: 'POST', body: JSON.stringify({ archived: !showArchived }) });
    }
    await refreshFunds();
  } catch (e) { alert(e.message); }
}

async function setFundBalance() {
  const status = document.getElementById('fund_balance_status');
  try {
    const id = document.getElementById('fund_balance_select').value;
    if (!id) throw new Error('Выберите фонд');
    await api(`/admin/funds/${id}/set-balance`, {
      method: 'POST',
      body: JSON.stringify({
        targetBalance: document.getElementById('fund_balance_amount').value,
        date: document.getElementById('fund_balance_date').value || undefined,
        comment: document.getElementById('fund_balance_comment').value || undefined
      })
    });
    status.className = 'status-msg success'; status.textContent = 'Остаток сохранён.';
    document.getElementById('fund_balance_amount').value = '';
    document.getElementById('fund_balance_comment').value = '';
    await refreshFunds(); await refreshReconciliation();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function refreshLines() {
  BUDGET_LINES = await api('/budget-lines');
  refreshBudgetLineSelects();
  const el = document.getElementById('linesList');
  const showArchived = document.getElementById('lines_show_archived').checked;
  const isAdmin = ME && ME.role === 'admin';
  const list = showArchived ? BUDGET_LINES : BUDGET_LINES.filter(l => !l.archived);
  const btn = document.getElementById('lines_archive_btn');
  if (btn) { btn.style.display = isAdmin ? '' : 'none'; btn.textContent = showArchived ? 'Вернуть из архива' : 'Переместить в архив'; }
  let html = '<table><tr>' + (isAdmin ? '<th></th>' : '') + '<th>Код</th><th>Название</th><th>Фонд</th><th>Ответственный</th></tr>';
  list.forEach(l => {
    html += `<tr${l.archived ? ' style="opacity:.55"' : ''}>`;
    if (isAdmin) html += `<td><input type="checkbox" class="line-check" value="${l.id}" style="width:auto;margin:0"></td>`;
    html += `<td>${l.code}</td><td>${l.name}${l.archived ? ' <span class="muted">(архив)</span>' : ''}</td><td>${fundName(l.fundId)}</td><td>${userName(l.responsibleUserId)}</td></tr>`;
  });
  html += '</table>';
  el.innerHTML = html;
}

async function linesBulkArchiveAction() {
  const showArchived = document.getElementById('lines_show_archived').checked;
  const ids = Array.from(document.querySelectorAll('.line-check:checked')).map(c => c.value);
  if (!ids.length) { alert('Отметьте галочкой хотя бы одну статью.'); return; }
  try {
    for (const id of ids) {
      await api(`/admin/budget-lines/${id}/archive`, { method: 'POST', body: JSON.stringify({ archived: !showArchived }) });
    }
    await refreshLines();
  } catch (e) { alert(e.message); }
}

async function refreshUsers() {
  USERS = await api('/users');
  const el = document.getElementById('usersList');
  let html = '<table><tr><th>Имя</th><th>Логин</th><th>Роль</th><th></th></tr>';
  USERS.forEach(u => {
    html += `<tr><td>${u.name}</td><td>${u.login}</td><td>${u.role}</td>`
      + `<td><button class="icon-btn" title="Сбросить пароль" onclick="resetUserPassword('${u.id}', '${u.name.replace(/'/g, "\\'")}')">Сбросить пароль</button></td></tr>`;
  });
  html += '</table>';
  el.innerHTML = html;
  refreshVisaSelects();
}

async function resetUserPassword(id, name) {
  if (!confirm(`Сбросить пароль пользователю «${name}»?`)) return;
  try {
    const result = await api(`/admin/users/${id}/reset-password`, { method: 'POST' });
    alert(`Новый временный пароль для «${name}»: ${result.password}\nПри входе система попросит сменить его.`);
  } catch (e) { alert(e.message); }
}

// ---------- Admin: statyi import, plans, approval rules, users ----------

function parseCsvArea(id) {
  return document.getElementById(id).value.split('\n').map(l => l.trim()).filter(Boolean)
    .map(l => l.split(';').map(s => s.trim()));
}

async function importBudgetLines() {
  const status = document.getElementById('imp_lines_status');
  try {
    const rows = parseCsvArea('imp_lines').map(c => ({
      code: c[0], name: c[1], fundCode: c[2], fundName: c[3], responsibleName: c[4]
    }));
    const result = await api('/admin/budget-lines/import', { method: 'POST', body: JSON.stringify({ rows }) });
    status.className = 'status-msg success';
    status.textContent = `Готово: создано ${result.created}, обновлено ${result.updated}.`;
    FUNDS = await api('/funds'); BUDGET_LINES = await api('/budget-lines'); USERS = await api('/users');
    refreshFundSelects();
    await refreshLines(); await refreshFunds(); await refreshUsers();
    refreshBudgetLineSelects();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function savePlan() {
  const status = document.getElementById('plan_status');
  try {
    await api('/admin/budget-plans', {
      method: 'POST',
      body: JSON.stringify({
        budgetLineId: document.getElementById('plan_line_select').value,
        period: document.getElementById('plan_period').value,
        planAmount: document.getElementById('plan_amount').value
      })
    });
    status.className = 'status-msg success'; status.textContent = 'План сохранён.';
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

function refreshVisaSelects() {
  fillSelect('settings_treasurer', USERS.map(u => ({ value: u.id, label: u.name })), true);
  fillSelect('settings_cfo', USERS.map(u => ({ value: u.id, label: u.name })), true);
  if (SETTINGS.treasurerUserId) document.getElementById('settings_treasurer').value = SETTINGS.treasurerUserId;
  if (SETTINGS.cfoUserId) document.getElementById('settings_cfo').value = SETTINGS.cfoUserId;
}

async function saveVisaSettings() {
  const status = document.getElementById('settings_status');
  try {
    SETTINGS = await api('/admin/settings', {
      method: 'POST',
      body: JSON.stringify({
        treasurerUserId: document.getElementById('settings_treasurer').value || null,
        cfoUserId: document.getElementById('settings_cfo').value || null
      })
    });
    status.className = 'status-msg success'; status.textContent = 'Визы согласования сохранены.';
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function createUser() {
  const status = document.getElementById('user_status');
  try {
    await api('/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('user_name').value,
        login: document.getElementById('user_login').value,
        password: document.getElementById('user_password').value,
        role: document.getElementById('user_role').value
      })
    });
    status.className = 'status-msg success'; status.textContent = 'Пользователь создан.';
    await refreshUsers();
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

function showChangePassword() {
  document.getElementById('pwModal').style.display = 'flex';
}
async function changePassword() {
  const status = document.getElementById('pw_status');
  try {
    await api('/me/change-password', { method: 'POST', body: JSON.stringify({ newPassword: document.getElementById('pw_new').value }) });
    status.className = 'status-msg success'; status.textContent = 'Пароль изменён.';
    setTimeout(() => { document.getElementById('pwModal').style.display = 'none'; }, 800);
  } catch (e) { status.className = 'status-msg error'; status.textContent = e.message; }
}

async function logout() { await api('/logout', { method: 'POST' }); location.href = 'login.html'; }

init();
