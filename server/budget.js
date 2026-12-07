function periodOf(dateStr) {
  return String(dateStr || '').slice(0, 7); // 'YYYY-MM'
}

// new Date().toISOString() converts to UTC, which can roll the date back a day
// relative to the server's local timezone — build the string from local parts instead.
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sumLedger(db, collection, idField, id) {
  const entries = db.get(collection).filter({ [idField]: id }).value();
  return round2(entries.reduce((sum, e) => sum + Number(e.amount), 0));
}

// Running balance up to and including asOfDate — ignores entries dated after it, so
// backdating a correction doesn't get thrown off by later entries already on record.
function sumLedgerAsOf(db, collection, idField, id, asOfDate) {
  const entries = db.get(collection).filter({ [idField]: id }).value().filter(e => e.date <= asOfDate);
  return round2(entries.reduce((sum, e) => sum + Number(e.amount), 0));
}

function fundBalance(db, fundId) {
  return sumLedger(db, 'fundLedger', 'fundId', fundId);
}

function fundLedgerHistory(db, fundId) {
  return db.get('fundLedger').filter({ fundId }).sortBy('date').value();
}

function accountBalance(db, accountId) {
  return sumLedger(db, 'accountLedger', 'accountId', accountId);
}

function accountBalanceAsOf(db, accountId, asOfDate) {
  return sumLedgerAsOf(db, 'accountLedger', 'accountId', accountId, asOfDate);
}

function accountLedgerHistory(db, accountId) {
  return db.get('accountLedger').filter({ accountId }).sortBy('date').value();
}

// Pushes an adjustment entry so the ledger's running balance AS OF `date` becomes
// exactly targetBalance (entries after that date, if any, keep applying on top of it).
function setLedgerBalance(db, uuid, collection, idField, id, targetBalance, date, comment) {
  const asOfDate = date || todayStr();
  const current = sumLedgerAsOf(db, collection, idField, id, asOfDate);
  const delta = Number(targetBalance) - current;
  db.get(collection).push({
    id: uuid(), [idField]: id, date: asOfDate,
    amount: delta, type: 'adjustment', refType: 'manual', refId: null,
    comment: comment || 'Корректировка остатка'
  }).write();
  return delta;
}

function totalFundsBalance(db) {
  return db.get('funds').value().reduce((sum, f) => sum + fundBalance(db, f.id), 0);
}

function totalAccountsBalance(db) {
  return db.get('accounts').value().reduce((sum, a) => sum + accountBalance(db, a.id), 0);
}

function reconciliation(db) {
  const funds = totalFundsBalance(db);
  const accounts = totalAccountsBalance(db);
  return {
    totalFundsBalance: funds,
    totalAccountsBalance: accounts,
    difference: Math.round((funds - accounts) * 100) / 100
  };
}

// Each fund has a fixed groupType telling which base its % rules apply to:
//   revenue  (ФП, Фонды прямых расходов)        — % от Дохода
//   margin   (ФМ, Фонды маржинального дохода)    — % от Маржинального дохода
//   adjusted (ФС, Фонды скорректированного дохода) — % от Скорректированного дохода
const BASE_TYPES = ['revenue', 'margin', 'adjusted'];
const BASE_LABELS = { revenue: 'Доход', margin: 'Маржинальный доход', adjusted: 'Скорректированный доход' };
const GROUP_PREFIX = { revenue: 'ФП', margin: 'ФМ', adjusted: 'ФС' };

// Rules are versioned by effectiveFrom date (history is never overwritten, so past
// distributions don't change retroactively when % changes). A ФП (revenue) fund can
// have several concurrent rules — one per revenue direction, e.g. ФП02 = 4.7% от
// "Прямых продаж" + 4.7% от "Партнёрской сети" — each its own version history. ФМ/ФС
// funds and a ФП rule with no direction (its base is the whole Доход, не одно
// направление) only ever have one. This returns, for each distinct directionId
// (null = "весь Доход"), the latest version in effect on asOfDate.
function activeRulesForFund(db, fundId, asOfDate) {
  const candidates = db.get('allocationRules').filter({ fundId }).value()
    .filter(r => r.effectiveFrom <= asOfDate);
  const byDirection = {};
  candidates.forEach(r => {
    const key = r.directionId || '_none_';
    if (!byDirection[key] || r.effectiveFrom > byDirection[key].effectiveFrom) byDirection[key] = r;
  });
  return Object.values(byDirection);
}

// For funds that only ever have one rule (ФМ/ФС) — the single active version, or null.
function activeRuleForFund(db, fundId, asOfDate) {
  return activeRulesForFund(db, fundId, asOfDate)[0] || null;
}

// Sum of % currently active for all funds of one groupType — used to flag e.g. that
// Фонды скорректированного дохода don't yet add up to 100% (so revenue is left unallocated).
function groupPercentSum(db, groupType, asOfDate) {
  return db.get('funds').filter({ groupType }).value()
    .reduce((sum, f) => sum + activeRulesForFund(db, f.id, asOfDate).reduce((s, r) => s + Number(r.percent), 0), 0);
}

function revenueByDirection(db, directionId, date) {
  return db.get('revenueEntries').filter({ directionId, date }).value()
    .reduce((sum, e) => sum + Number(e.amount), 0);
}

// Доход = сумма выручки по всем направлениям за дату.
// Фонды прямых расходов (ФП) каждый привязан к ОДНОМУ конкретному направлению
// (например, ФП01 наполняется только от "Партнёрской сети") — % берётся от выручки
// именно этого направления, а не от общего Дохода.
// Маржинальный доход = Доход минус то, что распределено в фонды прямых расходов (ФП).
// Скорректированный доход = Маржинальный доход минус то, что распределено в фонды
// маржинального дохода (ФМ). Фонды скорректированного дохода (ФС) должны в сумме
// давать 100%, чтобы остаток был распределён полностью.
// Pure calculation, no writes — each stage's fund amounts plus the running bases.
function computeCascade(db, date) {
  const revenue = db.get('revenueEntries').filter({ date }).value()
    .reduce((sum, e) => sum + Number(e.amount), 0);

  const fpFunds = db.get('funds').filter({ groupType: 'revenue' }).value();
  const fpAmounts = [];
  fpFunds.forEach(f => {
    activeRulesForFund(db, f.id, date).forEach(rule => {
      const base = rule.directionId ? revenueByDirection(db, rule.directionId, date) : revenue;
      fpAmounts.push({ fundId: f.id, percent: Number(rule.percent), directionId: rule.directionId || null, amount: base * Number(rule.percent) });
    });
  });
  const fpTotal = fpAmounts.reduce((s, a) => s + a.amount, 0);
  const marginBase = revenue - fpTotal;

  function stage(groupType, baseAmount) {
    const amounts = [];
    const funds = db.get('funds').filter({ groupType }).value();
    funds.forEach(f => {
      const rule = activeRuleForFund(db, f.id, date);
      if (!rule) return;
      amounts.push({ fundId: f.id, percent: Number(rule.percent), amount: baseAmount * Number(rule.percent) });
    });
    return amounts;
  }

  const fmAmounts = stage('margin', marginBase);
  const fmTotal = fmAmounts.reduce((s, a) => s + a.amount, 0);
  const adjustedBase = marginBase - fmTotal;

  const fsAmounts = stage('adjusted', adjustedBase);
  const fsTotal = fsAmounts.reduce((s, a) => s + a.amount, 0);

  return {
    bases: { date, revenue, fpTotal, marginBase, fmTotal, adjustedBase, fsTotal },
    postings: { revenue: fpAmounts, margin: fmAmounts, adjusted: fsAmounts }
  };
}

// Read-only: what the bases/fund amounts would be for this date, without touching the ledger.
function computeBasesForDate(db, date) {
  return computeCascade(db, date).bases;
}

// Recomputes fund accruals for one calendar date from scratch: removes any previous
// daily-distribution postings for that date, then reposts them per computeCascade.
// Safe to call repeatedly (e.g. after every revenue edit for the day).
function distributeDay(db, uuid, date) {
  db.get('fundLedger').remove({ refType: 'daily-distribution', refId: date }).write();

  const { bases, postings } = computeCascade(db, date);
  let count = 0;
  BASE_TYPES.forEach(groupType => {
    postings[groupType].forEach(p => {
      if (!p.amount) return;
      const direction = p.directionId ? db.get('directions').find({ id: p.directionId }).value() : null;
      const baseLabel = direction ? `Доход (${direction.name})` : (groupType === 'revenue' ? 'Доход (все направления)' : BASE_LABELS[groupType]);
      db.get('fundLedger').push({
        id: uuid(), fundId: p.fundId, date, amount: p.amount,
        type: 'accrual', refType: 'daily-distribution', refId: date,
        comment: `${baseLabel} × ${(p.percent * 100).toFixed(2)}%`
      }).write();
      count++;
    });
  });

  return { bases, postings: count };
}

function budgetLineRemaining(db, budgetLineId, period) {
  const plans = db.get('budgetPlans')
    .filter({ budgetLineId, period })
    .value();
  const plan = plans.reduce((sum, p) => sum + Number(p.planAmount), 0);

  const spent = db.get('requests')
    .filter(r => r.budgetLineId === budgetLineId
      && ['approved', 'paid'].includes(r.status)
      && periodOf(r.dueDate) === period)
    .value()
    .reduce((sum, r) => sum + Number(r.amount), 0);

  return { plan: plans.length ? plan : null, spent, remaining: plans.length ? plan - spent : null };
}

// Фиксированная цепочка виз: 1) руководитель ЦФО (ответственный по статье),
// 2) финансовый директор — одни и те же люди для любой заявки, независимо от
// суммы или статьи. Казначей в согласовании не участвует (только видит все
// заявки по компании — см. isFullAccessUser). Дубли (если один человек
// совмещает роли) схлопываются в один шаг.
function buildApproverChain(db, budgetLine) {
  const chain = [];
  if (budgetLine.responsibleUserId) chain.push(budgetLine.responsibleUserId);

  const settings = db.get('settings').value() || {};
  if (settings.cfoUserId && !chain.includes(settings.cfoUserId)) chain.push(settings.cfoUserId);
  return chain;
}

// Полный доступ (видит все заявки компании, без ограничения по фондам) — админ,
// казначей и финансовый директор. Остальные (руководители ЦФО) видят только
// заявки по фондам, за которые они отвечают (budgetLines.responsibleUserId).
function isFullAccessUser(db, user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const settings = db.get('settings').value() || {};
  return user.id === settings.treasurerUserId || user.id === settings.cfoUserId;
}

// Доступ к фонду на заведение заявок: либо ты ответственный ЦФО по статье
// этого фонда (budgetLines.responsibleUserId, один человек, он же согласует),
// либо тебе отдельно выдан доступ как обычному сотруднику (funds.accessUserIds).
function ownFundIds(db, userId) {
  const viaResponsible = db.get('budgetLines').filter({ responsibleUserId: userId }).value()
    .map(l => l.fundId);
  const viaAccess = db.get('funds').filter(f => Array.isArray(f.accessUserIds) && f.accessUserIds.includes(userId)).value()
    .map(f => f.id);
  return Array.from(new Set([...viaResponsible, ...viaAccess].filter(Boolean)));
}

// Движение по фондам за период: остаток на начало (на день перед `from`),
// поступило/выбыло за период (из проводок fundLedger), остаток на конец (на `to`).
function fundPeriodMovement(db, from, to) {
  return db.get('funds').filter(f => !f.archived).value().map(f => {
    const openingBalance = sumLedgerAsOf(db, 'fundLedger', 'fundId', f.id, addDays(from, -1));
    const closingBalance = sumLedgerAsOf(db, 'fundLedger', 'fundId', f.id, to);
    const entries = db.get('fundLedger').filter({ fundId: f.id }).value().filter(e => e.date >= from && e.date <= to);
    const inflow = round2(entries.filter(e => e.amount > 0).reduce((s, e) => s + Number(e.amount), 0));
    const outflow = round2(entries.filter(e => e.amount < 0).reduce((s, e) => s - Number(e.amount), 0));
    return {
      id: f.id, code: f.code, name: f.name, groupType: f.groupType, archived: !!f.archived,
      openingBalance, inflow, outflow, closingBalance
    };
  });
}

function postApprovedRequestToLedger(db, uuid, request, budgetLine) {
  db.get('fundLedger').push({
    id: uuid(),
    fundId: budgetLine.fundId,
    date: todayStr(),
    amount: -Math.abs(Number(request.amount)),
    type: 'payment',
    refType: 'request',
    refId: request.id,
    comment: `Заявка №${request.number}: ${request.purpose || ''}`.trim()
  }).write();
}

module.exports = {
  BASE_TYPES,
  BASE_LABELS,
  GROUP_PREFIX,
  periodOf,
  todayStr,
  fundBalance,
  fundLedgerHistory,
  accountBalance,
  accountBalanceAsOf,
  accountLedgerHistory,
  setLedgerBalance,
  totalFundsBalance,
  totalAccountsBalance,
  reconciliation,
  activeRuleForFund,
  activeRulesForFund,
  groupPercentSum,
  computeBasesForDate,
  distributeDay,
  budgetLineRemaining,
  buildApproverChain,
  isFullAccessUser,
  ownFundIds,
  postApprovedRequestToLedger,
  fundPeriodMovement
};
