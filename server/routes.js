const express = require('express');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { db, uuid } = require('./db');
const budget = require('./budget');

const router = express.Router();

const UPLOADS_DIR = path.join(__dirname, '..', 'data', 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => cb(null, `${uuid()}-${file.originalname.replace(/[\\/:*?"<>|]/g, '_')}`)
  }),
  limits: { fileSize: 20 * 1024 * 1024 }
});

function requireLogin(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Не авторизованы' });
  next();
}

function requireAdmin(req, res, next) {
  const user = db.get('users').find({ id: req.session.userId }).value();
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Только для администратора' });
  next();
}

// Таблица «Фонды» (остатки, движение, операции) доступна только админу,
// финансовому директору и казначею.
function requireFullAccess(req, res, next) {
  const user = db.get('users').find({ id: req.session.userId }).value();
  if (!budget.isFullAccessUser(db, user)) return res.status(403).json({ error: 'Доступно только казначею, финансовому директору и администратору' });
  next();
}

function publicUser(u) {
  if (!u) return null;
  return { id: u.id, name: u.name, login: u.login, role: u.role, mustChangePassword: !!u.mustChangePassword };
}

// ---------- Auth ----------

router.post('/login', (req, res) => {
  const { login, password } = req.body;
  const user = db.get('users').find({ login }).value();
  if (!user || !bcrypt.compareSync(password || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  req.session.userId = user.id;
  res.json({ user: publicUser(user) });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

router.get('/me', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  const settings = db.get('settings').value() || {};
  res.json({
    user: publicUser(user),
    fullAccess: budget.isFullAccessUser(db, user),
    isCfo: !!user && (user.id === settings.cfoUserId || user.role === 'admin')
  });
});

router.post('/me/change-password', requireLogin, (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 4) return res.status(400).json({ error: 'Пароль слишком короткий' });
  db.get('users').find({ id: req.session.userId })
    .assign({ passwordHash: bcrypt.hashSync(newPassword, 10), mustChangePassword: false })
    .write();
  res.json({ ok: true });
});

// ---------- Users (admin) ----------

router.get('/users', requireLogin, (req, res) => {
  res.json(db.get('users').map(publicUser).value());
});

router.post('/admin/users', requireAdmin, (req, res) => {
  const { name, login, password, role } = req.body;
  if (!name || !login || !password) return res.status(400).json({ error: 'Заполните все поля' });
  if (db.get('users').find({ login }).value()) return res.status(400).json({ error: 'Такой логин уже существует' });
  const user = {
    id: uuid(), name, login,
    passwordHash: bcrypt.hashSync(password, 10),
    role: role === 'admin' ? 'admin' : 'user',
    mustChangePassword: true
  };
  db.get('users').push(user).write();
  res.json({ user: publicUser(user) });
});

router.post('/admin/users/:id/reset-password', requireAdmin, (req, res) => {
  const user = db.get('users').find({ id: req.params.id }).value();
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  const tempPassword = uuid().slice(0, 8);
  db.get('users').find({ id: req.params.id })
    .assign({ passwordHash: bcrypt.hashSync(tempPassword, 10), mustChangePassword: true })
    .write();
  res.json({ password: tempPassword });
});

// ---------- Directions / Funds ----------

router.get('/directions', requireLogin, (req, res) => {
  res.json(db.get('directions').value());
});

router.post('/admin/directions', requireAdmin, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Укажите название направления' });
  const existing = db.get('directions').find({ name }).value();
  if (existing) return res.json(existing);
  const direction = { id: uuid(), name };
  db.get('directions').push(direction).write();
  res.json(direction);
});

router.get('/funds', requireLogin, (req, res) => {
  const funds = db.get('funds').value().map(f => ({
    ...f,
    balance: budget.fundBalance(db, f.id)
  }));
  res.json(funds);
});

router.get('/funds/:id/ledger', requireLogin, requireFullAccess, (req, res) => {
  res.json(budget.fundLedgerHistory(db, req.params.id));
});

// Сколько начислено в каждый фонд за период (например, за финансовую неделю
// ср-вт) — сумма по проводкам распределения выручки (refType daily-distribution),
// без ручных корректировок остатка и выплат по заявкам.
router.get('/funds/period-distribution', requireLogin, requireFullAccess, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'Укажите период' });
  const entries = db.get('fundLedger').value()
    .filter(e => e.refType === 'daily-distribution' && e.date >= from && e.date <= to);
  const byFund = {};
  entries.forEach(e => { byFund[e.fundId] = (byFund[e.fundId] || 0) + Number(e.amount); });
  const funds = db.get('funds').filter(f => !f.archived).value().map(f => ({
    id: f.id, code: f.code, name: f.name, groupType: f.groupType,
    amount: Math.round((byFund[f.id] || 0) * 100) / 100
  }));
  res.json({ from, to, funds });
});

// Остаток на начало ФН / поступило / выбыло / остаток на конец ФН —
// используется в таблице «Фонды» (за текущую ФН) и в отдельном отчёте за
// произвольный период; вкладка «Фонды» целиком доступна только
// казначею/финдиректору/админу.
router.get('/funds/period-movement', requireLogin, requireFullAccess, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'Укажите период' });
  res.json({ from, to, funds: budget.fundPeriodMovement(db, from, to) });
});

// Перемещение средств между фондами — доступно казначею, финансовому директору
// и админу. Три вида операций с фондами: перемещение между фондами, прочий
// приход (в фонд), прочий расход (из фонда). Каждая операция сохраняется как
// отдельная запись в fundOperations и отражается проводкой(ами) в fundLedger,
// связанной с ней через refId — так движение видно и в истории фонда, и как
// самостоятельная операция.
router.get('/funds/operations', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  if (!budget.isFullAccessUser(db, user)) {
    return res.status(403).json({ error: 'Доступно только казначею или финансовому директору' });
  }
  const list = db.get('fundOperations').sortBy('date').value().reverse();
  res.json(list);
});

router.post('/funds/operations', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  if (!budget.isFullAccessUser(db, user)) {
    return res.status(403).json({ error: 'Выполнять операции с фондами может только казначей или финансовый директор' });
  }

  const { type, fromFundId, toFundId, amount, comment } = req.body;
  if (!['transfer', 'income', 'expense'].includes(type)) {
    return res.status(400).json({ error: 'Некорректный тип операции' });
  }
  const amountNum = Number(amount);
  if (!(amountNum > 0)) return res.status(400).json({ error: 'Сумма должна быть больше нуля' });

  if (type === 'transfer' && (!fromFundId || !toFundId)) {
    return res.status(400).json({ error: 'Выберите фонд-источник и фонд-получатель' });
  }
  if (type === 'transfer' && fromFundId === toFundId) {
    return res.status(400).json({ error: 'Выберите разные фонды' });
  }
  if (type === 'income' && !toFundId) return res.status(400).json({ error: 'Выберите фонд' });
  if (type === 'expense' && !fromFundId) return res.status(400).json({ error: 'Выберите фонд' });

  const fromFund = fromFundId ? db.get('funds').find({ id: fromFundId }).value() : null;
  const toFund = toFundId ? db.get('funds').find({ id: toFundId }).value() : null;
  if (fromFundId && !fromFund) return res.status(400).json({ error: 'Фонд-источник не найден' });
  if (toFundId && !toFund) return res.status(400).json({ error: 'Фонд-получатель не найден' });

  if (fromFund) {
    const fromBalance = budget.fundBalance(db, fromFund.id);
    if (fromBalance < amountNum) {
      return res.status(400).json({
        error: `Недостаточно средств в фонде «${fromFund.code}»: остаток ${fromBalance.toFixed(2)} руб., запрошено ${amountNum.toFixed(2)} руб.`
      });
    }
  }

  const operationId = uuid();
  const date = budget.todayStr();
  const note = comment || '';
  const operation = {
    id: operationId, type, fromFundId: fromFund ? fromFund.id : null, toFundId: toFund ? toFund.id : null,
    amount: amountNum, comment: note, date, userId: user.id
  };
  db.get('fundOperations').push(operation).write();

  if (type === 'transfer') {
    db.get('fundLedger').push({
      id: uuid(), fundId: fromFund.id, date, amount: -amountNum,
      type: 'transfer', refType: 'fund-operation', refId: operationId,
      comment: `Перемещение в фонд «${toFund.code}»${note ? ': ' + note : ''}`
    }).write();
    db.get('fundLedger').push({
      id: uuid(), fundId: toFund.id, date, amount: amountNum,
      type: 'transfer', refType: 'fund-operation', refId: operationId,
      comment: `Перемещение из фонда «${fromFund.code}»${note ? ': ' + note : ''}`
    }).write();
  } else if (type === 'income') {
    db.get('fundLedger').push({
      id: uuid(), fundId: toFund.id, date, amount: amountNum,
      type: 'income', refType: 'fund-operation', refId: operationId,
      comment: `Прочий приход${note ? ': ' + note : ''}`
    }).write();
  } else {
    db.get('fundLedger').push({
      id: uuid(), fundId: fromFund.id, date, amount: -amountNum,
      type: 'expense', refType: 'fund-operation', refId: operationId,
      comment: `Прочий расход${note ? ': ' + note : ''}`
    }).write();
  }

  res.json({ ok: true, operation });
});

function nextFundNumber(db, groupType, prefix) {
  const existing = db.get('funds').filter({ groupType }).value();
  let max = 0;
  existing.forEach(f => {
    const m = String(f.code || '').match(/(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  });
  return max + 1;
}

router.get('/funds/next-number', requireLogin, (req, res) => {
  const { groupType } = req.query;
  if (!budget.BASE_TYPES.includes(groupType)) return res.status(400).json({ error: 'Некорректный тип фонда' });
  res.json({ number: nextFundNumber(db, groupType) });
});

// Код фонда обычно = префикс по типу (ФП/ФМ/ФС) + номер (номер можно задать вручную,
// иначе берётся следующий свободный в рамках своего типа). Но тип фонда (какая база
// распределения) и буква в коде иногда расходятся (например ФС01 исторически относится
// к фондам маржинального дохода) — для такого случая code можно передать явно.
router.post('/admin/funds', requireAdmin, (req, res) => {
  const { name, groupType, number, code: explicitCode } = req.body;
  if (!name || !budget.BASE_TYPES.includes(groupType)) {
    return res.status(400).json({ error: 'Укажите название и тип фонда (ФП/ФМ/ФС)' });
  }
  let code = explicitCode;
  if (!code) {
    const prefix = budget.GROUP_PREFIX[groupType];
    const n = number ? Number(number) : nextFundNumber(db, groupType);
    code = prefix + String(n).padStart(2, '0');
  }

  let fund = db.get('funds').find({ code }).value();
  if (!fund) {
    fund = { id: uuid(), code, name, groupType };
    db.get('funds').push(fund).write();
  } else {
    db.get('funds').find({ code }).assign({ name, groupType }).write();
  }
  res.json(fund);
});

router.post('/admin/funds/:id/set-balance', requireAdmin, (req, res) => {
  const fund = db.get('funds').find({ id: req.params.id }).value();
  if (!fund) return res.status(404).json({ error: 'Фонд не найден' });
  const { targetBalance, date, comment } = req.body;
  budget.setLedgerBalance(db, uuid, 'fundLedger', 'fundId', fund.id, targetBalance, date, comment);
  res.json({ ok: true, balance: budget.fundBalance(db, fund.id) });
});

// В архив попадают неиспользуемые фонды — они пропадают из рабочих списков (выбор
// фонда для нового правила/операции), но остаются в общем списке с остатком и
// продолжают учитываться в сверке "фонды = счета", т.к. деньги в них никуда не делись.
router.post('/admin/funds/:id/archive', requireAdmin, (req, res) => {
  const fund = db.get('funds').find({ id: req.params.id }).value();
  if (!fund) return res.status(404).json({ error: 'Фонд не найден' });
  const archived = !!req.body.archived;
  db.get('funds').find({ id: fund.id }).assign({ archived }).write();
  res.json({ ok: true, archived });
});

// Обычные сотрудники без роли "ответственный ЦФО" (responsibleUserId статьи)
// тоже могут получить доступ к фонду — только на заведение заявок, без участия
// в согласовании. Ответственный ЦФО по статье один и всегда согласует первым
// шагом (см. budget.buildApproverChain) — это не меняется.
router.post('/admin/funds/:id/access', requireAdmin, (req, res) => {
  const fund = db.get('funds').find({ id: req.params.id }).value();
  if (!fund) return res.status(404).json({ error: 'Фонд не найден' });
  const userIds = Array.isArray(req.body.userIds) ? req.body.userIds.filter(Boolean) : [];
  db.get('funds').find({ id: fund.id }).assign({ accessUserIds: userIds }).write();
  res.json({ ok: true, accessUserIds: userIds });
});

// ---------- Счета и касса ----------

router.get('/accounts', requireLogin, (req, res) => {
  const accounts = db.get('accounts').value().map(a => ({
    ...a,
    balance: budget.accountBalance(db, a.id)
  }));
  res.json(accounts);
});

router.get('/accounts/last-entry-date', requireLogin, (req, res) => {
  const entries = db.get('accountLedger').value();
  const date = entries.reduce((max, e) => (!max || e.date > max) ? e.date : max, null);
  res.json({ date });
});

router.get('/accounts/:id/ledger', requireLogin, (req, res) => {
  res.json(budget.accountLedgerHistory(db, req.params.id));
});

// Остаток по каждому счёту/кассе на дату — чтобы при смене даты в форме ввода
// остатков показывать то, что уже было внесено на эту дату (а не пустое поле).
router.get('/accounts/balances-as-of', requireLogin, (req, res) => {
  const date = req.query.date || budget.todayStr();
  const balances = db.get('accounts').value().map(a => ({
    id: a.id, balance: budget.accountBalanceAsOf(db, a.id, date)
  }));
  res.json(balances);
});

router.post('/admin/accounts', requireAdmin, (req, res) => {
  const { name, type } = req.body;
  if (!name) return res.status(400).json({ error: 'Укажите название счёта/кассы' });
  const account = { id: uuid(), name, type: type === 'cash' ? 'cash' : 'bank' };
  db.get('accounts').push(account).write();
  res.json(account);
});

router.post('/admin/accounts/:id/set-balance', requireAdmin, (req, res) => {
  const account = db.get('accounts').find({ id: req.params.id }).value();
  if (!account) return res.status(404).json({ error: 'Счёт не найден' });
  const { targetBalance, date, comment } = req.body;
  budget.setLedgerBalance(db, uuid, 'accountLedger', 'accountId', account.id, targetBalance, date, comment);
  res.json({ ok: true, balance: budget.accountBalance(db, account.id) });
});

// ---------- Сверка: остатки фондов = остатки на счетах и в кассе ----------

router.get('/reconciliation', requireLogin, (req, res) => {
  res.json(budget.reconciliation(db));
});

// ---------- Выручка по направлениям ----------

router.get('/revenue', requireLogin, (req, res) => {
  const { from, to } = req.query;
  let list = db.get('revenueEntries').value();
  if (from) list = list.filter(e => e.date >= from);
  if (to) list = list.filter(e => e.date <= to);
  res.json(list.sort((a, b) => (a.date < b.date ? 1 : -1)));
});

router.post('/revenue', requireLogin, (req, res) => {
  const { directionId, date, amount, comment } = req.body;
  if (!directionId || !date || !amount) return res.status(400).json({ error: 'Заполните направление, дату и сумму' });
  const direction = db.get('directions').find({ id: directionId }).value();
  if (!direction) return res.status(400).json({ error: 'Направление не найдено' });

  const entry = { id: uuid(), directionId, date, amount: Number(amount), comment: comment || '' };
  db.get('revenueEntries').push(entry).write();
  const result = budget.distributeDay(db, uuid, date);

  res.json({ entry, ...result });
});

// Исправление некорректно внесённой выручки: меняем запись и пересчитываем начисления
// в фонды за старую и (если дата изменилась) новую дату с нуля.
router.put('/admin/revenue/:id', requireAdmin, (req, res) => {
  const entry = db.get('revenueEntries').find({ id: req.params.id }).value();
  if (!entry) return res.status(404).json({ error: 'Запись не найдена' });
  const { directionId, date, amount, comment } = req.body;
  if (!directionId || !date || !amount) return res.status(400).json({ error: 'Заполните направление, дату и сумму' });
  const direction = db.get('directions').find({ id: directionId }).value();
  if (!direction) return res.status(400).json({ error: 'Направление не найдено' });

  const oldDate = entry.date;
  db.get('revenueEntries').find({ id: entry.id }).assign({ directionId, date, amount: Number(amount), comment: comment || '' }).write();
  if (oldDate !== date) budget.distributeDay(db, uuid, oldDate);
  const result = budget.distributeDay(db, uuid, date);
  res.json({ ok: true, ...result });
});

// Удаление некорректно внесённой выручки: убираем запись и пересчитываем начисления
// в фонды за эту дату с нуля (distributeDay сам убирает старые постинги за дату).
router.delete('/admin/revenue/:id', requireAdmin, (req, res) => {
  const entry = db.get('revenueEntries').find({ id: req.params.id }).value();
  if (!entry) return res.status(404).json({ error: 'Запись не найдена' });
  db.get('revenueEntries').remove({ id: entry.id }).write();
  const result = budget.distributeDay(db, uuid, entry.date);
  res.json({ ok: true, ...result });
});

// Сводка за день: доход, каскад баз (ФП -> Маржа -> ФС) и сколько начислено в фонды.
router.get('/day-summary', requireLogin, (req, res) => {
  const date = req.query.date || budget.todayStr();
  const bases = budget.computeBasesForDate(db, date);
  const postings = db.get('fundLedger').filter({ refType: 'daily-distribution', refId: date }).value();
  const groupTotals = {};
  budget.BASE_TYPES.forEach(gt => { groupTotals[gt] = budget.groupPercentSum(db, gt, date); });
  res.json({ bases, postings, totalPosted: postings.reduce((s, p) => s + Number(p.amount), 0), groupTotals });
});

// Пересчитать распределение за день заново (на случай ручной правки записей).
router.post('/day-summary/recalculate', requireLogin, (req, res) => {
  const { date } = req.body;
  if (!date) return res.status(400).json({ error: 'Укажите дату' });
  res.json(budget.distributeDay(db, uuid, date));
});

// Та же сводка (Доход -> ФП -> Маржа -> ФМ -> Скорр.доход -> ФС), но просуммированная
// по всем дням периода — каждый день считается по правилам, действовавшим именно на
// эту дату, так что при изменении % в середине периода суммы остаются корректными.
router.get('/day-summary/range', requireLogin, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'Укажите период' });

  const totals = { revenue: 0, fpTotal: 0, marginBase: 0, fmTotal: 0, adjustedBase: 0, fsTotal: 0 };
  let d = new Date(from + 'T00:00:00');
  const end = new Date(to + 'T00:00:00');
  while (d <= end) {
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const bases = budget.computeBasesForDate(db, date);
    Object.keys(totals).forEach(k => { totals[k] += bases[k]; });
    d.setDate(d.getDate() + 1);
  }

  const postings = db.get('fundLedger').value()
    .filter(p => p.refType === 'daily-distribution' && p.refId >= from && p.refId <= to);
  const totalPosted = postings.reduce((s, p) => s + Number(p.amount), 0);

  res.json({ from, to, totals, totalPosted });
});

// ---------- Правила распределения по фондам (база: revenue | margin | adjusted) ----------

router.get('/allocation-rules', requireLogin, (req, res) => {
  res.json(db.get('allocationRules').value());
});

// Rules are versioned by effectiveFrom: saving the same (fund, direction, date) updates
// that version's percent; a different date creates a new version and leaves earlier
// versions untouched, so past daily distributions never change retroactively.
// The base is fixed by the fund's groupType: ФМ/ФС funds use the aggregate margin/
// adjusted base — no direction. ФП (revenue) funds draw from one specific revenue
// direction's own daily total — a fund can have SEVERAL concurrent rules, one per
// direction (e.g. ФП02 = 4.7% от "Прямых продаж" + 4.7% от "Партнёрской сети"), each
// saved as its own row here keyed by (fundId, directionId, effectiveFrom). Leaving
// directionId empty for a ФП fund means its base is the whole Доход, not one направление
// (e.g. "налоги с выручки" считаются от общего дохода).
router.post('/admin/allocation-rules', requireAdmin, (req, res) => {
  const { fundId, percent, effectiveFrom, directionId } = req.body;
  if (!fundId || !effectiveFrom) return res.status(400).json({ error: 'Укажите фонд и дату действия' });
  const fund = db.get('funds').find({ id: fundId }).value();
  if (!fund) return res.status(400).json({ error: 'Фонд не найден' });
  const dirKey = fund.groupType === 'revenue' ? (directionId || null) : null;
  const payload = { percent: Number(percent) || 0, directionId: dirKey };
  const existing = db.get('allocationRules').find({ fundId, directionId: dirKey, effectiveFrom }).value();
  if (existing) {
    db.get('allocationRules').find({ id: existing.id }).assign(payload).write();
  } else {
    db.get('allocationRules').push({ id: uuid(), fundId, effectiveFrom, ...payload }).write();
  }
  res.json({ ok: true });
});

// ---------- Budget lines (статьи) ----------

router.get('/budget-lines', requireLogin, (req, res) => {
  res.json(db.get('budgetLines').value());
});

router.get('/budget-lines/:id/remaining', requireLogin, (req, res) => {
  const period = req.query.period || budget.todayStr().slice(0, 7);
  res.json(budget.budgetLineRemaining(db, req.params.id, period));
});

// Bulk import of справочник статей.
// rows: [{ code, name, fundCode, fundName, responsibleName }]
router.post('/admin/budget-lines/import', requireAdmin, (req, res) => {
  const { rows } = req.body;
  if (!Array.isArray(rows)) return res.status(400).json({ error: 'Некорректные данные' });

  let created = 0, updated = 0;
  rows.forEach(row => {
    if (!row.code || !row.name) return;

    let fund = db.get('funds').find({ code: row.fundCode }).value();
    if (!fund && row.fundCode) {
      const prefix = row.fundCode.slice(0, 2);
      const groupType = Object.keys(budget.GROUP_PREFIX).find(k => budget.GROUP_PREFIX[k] === prefix) || 'margin';
      fund = { id: uuid(), code: row.fundCode, name: row.fundName || row.fundCode, groupType };
      db.get('funds').push(fund).write();
    }

    let responsibleUserId = null;
    if (row.responsibleName) {
      let user = db.get('users').find({ name: row.responsibleName }).value();
      if (!user) {
        const login = 'u_' + row.responsibleName.toLowerCase().replace(/[^a-zа-я0-9]+/gi, '_').slice(0, 30) + '_' + Math.floor(Math.random() * 1000);
        user = {
          id: uuid(), name: row.responsibleName, login,
          passwordHash: require('bcryptjs').hashSync('changeme', 10),
          role: 'user', mustChangePassword: true
        };
        db.get('users').push(user).write();
      }
      responsibleUserId = user.id;
    }

    const existing = db.get('budgetLines').find({ code: row.code }).value();
    if (existing) {
      db.get('budgetLines').find({ id: existing.id }).assign({
        name: row.name, fundId: fund ? fund.id : existing.fundId, responsibleUserId: responsibleUserId || existing.responsibleUserId
      }).write();
      updated++;
    } else {
      db.get('budgetLines').push({
        id: uuid(), code: row.code, name: row.name, fundId: fund ? fund.id : null, responsibleUserId
      }).write();
      created++;
    }
  });

  res.json({ ok: true, created, updated });
});

// Аналогично фондам: архивная статья не предлагается при подаче новой заявки/плана,
// но остаётся в списке статей и во всех уже поданных заявках и планах.
router.post('/admin/budget-lines/:id/archive', requireAdmin, (req, res) => {
  const line = db.get('budgetLines').find({ id: req.params.id }).value();
  if (!line) return res.status(404).json({ error: 'Статья не найдена' });
  const archived = !!req.body.archived;
  db.get('budgetLines').find({ id: line.id }).assign({ archived }).write();
  res.json({ ok: true, archived });
});

router.post('/admin/budget-plans', requireAdmin, (req, res) => {
  const { budgetLineId, period, planAmount } = req.body;
  if (!budgetLineId || !period) return res.status(400).json({ error: 'Укажите статью и период' });
  const existing = db.get('budgetPlans').find({ budgetLineId, period }).value();
  if (existing) {
    db.get('budgetPlans').find({ id: existing.id }).assign({ planAmount: Number(planAmount) }).write();
  } else {
    db.get('budgetPlans').push({ id: uuid(), budgetLineId, period, planAmount: Number(planAmount) }).write();
  }
  res.json({ ok: true });
});

router.get('/budget-plans', requireLogin, (req, res) => {
  const { budgetLineId, period } = req.query;
  let q = db.get('budgetPlans');
  if (budgetLineId) q = q.filter(p => p.budgetLineId === budgetLineId);
  if (period) q = q.filter(p => p.period === period);
  res.json(q.value());
});

// ---------- Visa chain settings (казначей / финансовый директор) ----------
// Фиксированные участники согласования для всех заявок — см. budget.buildApproverChain.

router.get('/settings', requireLogin, (req, res) => {
  res.json(db.get('settings').value() || {});
});

router.post('/admin/settings', requireAdmin, (req, res) => {
  const { treasurerUserId, cfoUserId } = req.body;
  db.get('settings').assign({
    treasurerUserId: treasurerUserId || null,
    cfoUserId: cfoUserId || null
  }).write();
  res.json(db.get('settings').value());
});

// ---------- Requests ----------

router.get('/requests', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  let list = db.get('requests').value();
  const fullAccess = budget.isFullAccessUser(db, user);

  const mine = req.query.mine === '1';
  if (mine) {
    list = list.filter(r => r.initiatorId === user.id);
  } else if (req.query.pendingForMe === '1') {
    // Админ видит и может провести любую визу — удобно, когда именно он тестирует
    // или подменяет согласующего, а не только те шаги, где approverUserId — он сам.
    const stepFilter = user.role === 'admin' ? { status: 'pending' } : { approverUserId: user.id, status: 'pending' };
    const myStepRequestIds = db.get('approvalSteps').filter(stepFilter).value().map(s => s.requestId);
    list = list.filter(r => myStepRequestIds.includes(r.id) && r.status === 'pending');
  } else {
    // «Все заявки по компании» — доступно только казначею, финдиректору и админу,
    // и не включает чужие черновики (они ещё не настоящие заявки компании).
    if (!fullAccess) return res.status(403).json({ error: 'Доступно только казначею и финансовому директору' });
    list = list.filter(r => r.status !== 'draft');
  }

  // Руководители ЦФО видят только заявки по своим фондам — но собственные
  // черновики без выбранного фонда всегда видны им самим.
  if (!fullAccess) {
    const own = budget.ownFundIds(db, user.id);
    list = list.filter(r => (mine && r.status === 'draft') || own.includes(r.fundId));
  }

  const enriched = list.map(r => ({
    ...r,
    steps: db.get('approvalSteps').filter({ requestId: r.id }).sortBy('order').value()
  }));
  res.json(enriched.sort((a, b) => (a.date < b.date ? 1 : -1)));
});

router.get('/requests/:id', requireLogin, (req, res) => {
  const r = db.get('requests').find({ id: req.params.id }).value();
  if (!r) return res.status(404).json({ error: 'Не найдено' });
  res.json({ ...r, steps: db.get('approvalSteps').filter({ requestId: r.id }).sortBy('order').value() });
});

// Перенос плановой даты оплаты — доступно только финансовому директору (и админу),
// например, если нужно сдвинуть оплату по кассовому разрыву.
router.put('/requests/:id/due-date', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  const settings = db.get('settings').value() || {};
  const isCfo = user.role === 'admin' || user.id === settings.cfoUserId;
  if (!isCfo) return res.status(403).json({ error: 'Переносить дату оплаты может только финансовый директор' });

  const request = db.get('requests').find({ id: req.params.id }).value();
  if (!request) return res.status(404).json({ error: 'Заявка не найдена' });
  if (request.status === 'rejected') return res.status(400).json({ error: 'Заявка отклонена' });

  const { dueDate } = req.body;
  if (!dueDate) return res.status(400).json({ error: 'Укажите новую дату оплаты' });
  db.get('requests').find({ id: request.id }).assign({ dueDate }).write();
  res.json({ ok: true, dueDate });
});

// Финансовый директор (и админ) может внести изменения в уже утверждённую
// заявку (сумма, статья, счёт, контрагент, назначение, комментарий, вложение,
// флаг «вне бюджета»). Если сумма или фонд меняются, списание из фонда,
// проведённое при утверждении, пересчитывается.
router.put('/requests/:id/edit-approved', requireLogin, upload.single('attachment'), (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  const settings = db.get('settings').value() || {};
  const isCfo = user.role === 'admin' || user.id === settings.cfoUserId;
  if (!isCfo) {
    removeUploadedFile(req.file);
    return res.status(403).json({ error: 'Изменять утверждённую заявку может только финансовый директор' });
  }

  const request = db.get('requests').find({ id: req.params.id }).value();
  if (!request) { removeUploadedFile(req.file); return res.status(404).json({ error: 'Заявка не найдена' }); }
  if (request.status !== 'approved') {
    removeUploadedFile(req.file);
    return res.status(400).json({ error: 'Изменять можно только утверждённую заявку' });
  }

  const { budgetLineId, accountId, amount, counterparty, purpose, comment, dueDate, offBudgetReason } = req.body;
  if (!budgetLineId || !accountId || !amount || !dueDate || !counterparty || !purpose || !comment) {
    removeUploadedFile(req.file);
    return res.status(400).json({ error: 'Заполните обязательные поля' });
  }
  const offBudget = req.body.offBudget === '1' || req.body.offBudget === 'true';
  if (offBudget && !offBudgetReason) {
    removeUploadedFile(req.file);
    return res.status(400).json({ error: 'Укажите причину сверхбюджетного платежа' });
  }

  const budgetLine = db.get('budgetLines').find({ id: budgetLineId }).value();
  if (!budgetLine) { removeUploadedFile(req.file); return res.status(400).json({ error: 'Статья не найдена' }); }
  const account = db.get('accounts').find({ id: accountId }).value();
  if (!account) { removeUploadedFile(req.file); return res.status(400).json({ error: 'Счёт/касса не найдены' }); }

  const newAmount = Number(amount);
  const period = budget.periodOf(dueDate);

  if (!offBudget) {
    // Остаток фонда проверяем «без учёта» текущего списания этой заявки: если
    // фонд не меняется, старое списание ей же и принадлежит — добавляем его
    // обратно, прежде чем сравнивать с новой суммой.
    const fundAvailable = budget.fundBalance(db, budgetLine.fundId)
      + (budgetLine.fundId === request.fundId ? Number(request.amount) : 0);
    if (fundAvailable < newAmount) {
      removeUploadedFile(req.file);
      return res.status(400).json({
        error: `Недостаточно средств в фонде «${budgetLine.code}»: остаток ${fundAvailable.toFixed(2)} руб., запрошено ${newAmount.toFixed(2)} руб.`
      });
    }
    const plans = db.get('budgetPlans').filter({ budgetLineId: budgetLine.id, period }).value();
    if (plans.length) {
      const planTotal = plans.reduce((s, p) => s + Number(p.planAmount), 0);
      const spentOthers = db.get('requests').filter(r => r.id !== request.id && r.budgetLineId === budgetLine.id
        && ['approved', 'paid'].includes(r.status) && budget.periodOf(r.dueDate) === period)
        .value().reduce((s, r) => s + Number(r.amount), 0);
      if (planTotal - spentOthers < newAmount) {
        removeUploadedFile(req.file);
        return res.status(400).json({
          error: `Превышен остаток плана по статье «${budgetLine.code}» на ${period}: остаток ${(planTotal - spentOthers).toFixed(2)} руб., запрошено ${newAmount.toFixed(2)} руб.`
        });
      }
    }
  }

  const attachmentFile = req.file
    ? { filename: req.file.filename, originalName: req.file.originalname }
    : request.attachmentFile;
  if (req.file && request.attachmentFile && request.attachmentFile.filename !== attachmentFile.filename) {
    fs.unlink(path.join(UPLOADS_DIR, request.attachmentFile.filename), () => {});
  }

  db.get('requests').find({ id: request.id }).assign({
    budgetLineId, fundId: budgetLine.fundId, accountId, amount: newAmount,
    counterparty, purpose, comment, attachmentFile, dueDate, offBudget, offBudgetReason: offBudget ? offBudgetReason : ''
  }).write();
  const updatedRequest = db.get('requests').find({ id: request.id }).value();

  // Пересчитываем списание из фонда: снимаем старую запись и проводим новую.
  db.get('fundLedger').remove(e => e.refType === 'request' && e.refId === request.id).write();
  if (budgetLine.fundId) {
    budget.postApprovedRequestToLedger(db, uuid, updatedRequest, budgetLine);
  }

  res.json({ request: updatedRequest });
});

// Отметить утверждённую заявку оплаченной — фактическое исполнение платежа
// ведёт казначей (или финдиректор/админ).
router.post('/requests/:id/mark-paid', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  if (!budget.isFullAccessUser(db, user)) {
    return res.status(403).json({ error: 'Отмечать оплату может только казначей или финансовый директор' });
  }
  const request = db.get('requests').find({ id: req.params.id }).value();
  if (!request) return res.status(404).json({ error: 'Заявка не найдена' });
  if (request.status !== 'approved') return res.status(400).json({ error: 'Отметить оплаченной можно только утверждённую заявку' });
  db.get('requests').find({ id: request.id }).assign({ status: 'paid' }).write();
  res.json({ ok: true, status: 'paid' });
});

// Финансовый директор на своей визе может не согласовывать/отклонять сразу, а
// перенести плановую дату оплаты на следующую финансовую неделю (+7 дней — ФН
// всегда ровно 7 дней, поэтому это тот же день недели через неделю) — заявка
// остаётся pending на той же визе, чтобы вернуться к решению позже.
router.post('/requests/:id/postpone', requireLogin, (req, res) => {
  const user = db.get('users').find({ id: req.session.userId }).value();
  const settings = db.get('settings').value() || {};
  const isCfo = user.role === 'admin' || user.id === settings.cfoUserId;
  if (!isCfo) return res.status(403).json({ error: 'Переносить заявку может только финансовый директор' });

  const request = db.get('requests').find({ id: req.params.id }).value();
  if (!request) return res.status(404).json({ error: 'Заявка не найдена' });
  if (!['pending', 'approved'].includes(request.status)) {
    return res.status(400).json({ error: 'Перенести можно только заявку на согласовании или утверждённую заявку' });
  }

  // На шаге согласования (pending) перенести может только текущий согласующий —
  // для уже утверждённой заявки это действие в принципе доступно только
  // финансовому директору/админу (проверка isCfo выше), без привязки к визам.
  if (request.status === 'pending') {
    const steps = db.get('approvalSteps').filter({ requestId: request.id }).sortBy('order').value();
    const currentStep = steps.find(s => s.status === 'pending');
    if (!currentStep || (currentStep.approverUserId !== user.id && user.role !== 'admin')) {
      return res.status(403).json({ error: 'Вы не являетесь согласующим на этом шаге' });
    }
  }

  const d = new Date(request.dueDate + 'T00:00:00');
  d.setDate(d.getDate() + 7);
  const dueDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  db.get('requests').find({ id: request.id }).assign({ dueDate }).write();
  res.json({ ok: true, dueDate });
});

function removeUploadedFile(file) {
  if (!file) return;
  fs.unlink(file.path, () => {});
}

// Общая логика «отправить на согласование» — используется и при создании новой
// заявки целиком, и при отправке ранее сохранённого черновика (existingRequest).
function finalizeSubmission(req, res, existingRequest) {
  const { budgetLineId, accountId, amount, counterparty, purpose, comment, dueDate, offBudgetReason } = req.body;
  if (!budgetLineId || !accountId || !amount || !dueDate || !counterparty || !purpose || !comment) {
    removeUploadedFile(req.file);
    return res.status(400).json({ error: 'Заполните обязательные поля' });
  }
  const offBudget = req.body.offBudget === '1' || req.body.offBudget === 'true';
  if (offBudget && !offBudgetReason) {
    removeUploadedFile(req.file);
    return res.status(400).json({ error: 'Укажите причину сверхбюджетного платежа' });
  }
  const attachmentFile = req.file
    ? { filename: req.file.filename, originalName: req.file.originalname }
    : (existingRequest ? existingRequest.attachmentFile : null);

  const budgetLine = db.get('budgetLines').find({ id: budgetLineId }).value();
  if (!budgetLine) { removeUploadedFile(req.file); return res.status(400).json({ error: 'Статья не найдена' }); }

  const initiator = db.get('users').find({ id: req.session.userId }).value();
  if (!budget.isFullAccessUser(db, initiator) && !budget.ownFundIds(db, initiator.id).includes(budgetLine.fundId)) {
    removeUploadedFile(req.file);
    return res.status(403).json({ error: 'Эта статья относится к фонду, который вам не доступен' });
  }

  const account = db.get('accounts').find({ id: accountId }).value();
  if (!account) { removeUploadedFile(req.file); return res.status(400).json({ error: 'Счёт/касса не найдены' }); }

  const period = budget.periodOf(dueDate);
  const fundRemaining = budgetLine.fundId ? budget.fundBalance(db, budgetLine.fundId) : null;
  const lineRemaining = budget.budgetLineRemaining(db, budgetLineId, period);

  // Жёсткий контроль остатков: если денег не хватает — заявку не отправляем на согласование.
  // Галка «Вне бюджета» (с указанием причины) позволяет провести заявку поверх лимита.
  if (!offBudget && fundRemaining !== null && fundRemaining < Number(amount)) {
    removeUploadedFile(req.file);
    return res.status(400).json({
      error: `Недостаточно средств в фонде «${budgetLine.code}»: остаток ${fundRemaining.toFixed(2)} руб., запрошено ${Number(amount).toFixed(2)} руб.`
    });
  }
  if (!offBudget && lineRemaining.remaining !== null && lineRemaining.remaining < Number(amount)) {
    removeUploadedFile(req.file);
    return res.status(400).json({
      error: `Превышен остаток плана по статье «${budgetLine.code}» на ${period}: остаток ${lineRemaining.remaining.toFixed(2)} руб., запрошено ${Number(amount).toFixed(2)} руб.`
    });
  }

  const chain = budget.buildApproverChain(db, budgetLine);
  // Если заявку подаёт сам руководитель ЦФО (первая виза в цепочке), его виза
  // проставляется автоматически — согласование продолжается со следующего шага.
  const autoApproveFirst = chain.length > 0 && chain[0] === req.session.userId;
  const allAutoApproved = autoApproveFirst && chain.length === 1;

  const fields = {
    budgetLineId, fundId: budgetLine.fundId, accountId, amount: Number(amount),
    counterparty, purpose, comment, attachmentFile, dueDate,
    offBudget, offBudgetReason: offBudget ? offBudgetReason : '',
    status: (!chain.length || allAutoApproved) ? 'approved' : 'pending',
    budgetWarning: {
      fundRemainingBefore: fundRemaining, fundInsufficient: false,
      lineRemainingBefore: lineRemaining.remaining, lineInsufficient: false
    }
  };

  let request;
  if (existingRequest) {
    if (req.file && existingRequest.attachmentFile && existingRequest.attachmentFile.filename !== attachmentFile.filename) {
      fs.unlink(path.join(UPLOADS_DIR, existingRequest.attachmentFile.filename), () => {});
    }
    db.get('requests').find({ id: existingRequest.id }).assign(fields).write();
    request = db.get('requests').find({ id: existingRequest.id }).value();
    db.get('approvalSteps').remove({ requestId: request.id }).write();
  } else {
    const counter = db.get('requestCounter').value() + 1;
    db.set('requestCounter', counter).write();
    request = { id: uuid(), number: counter, date: budget.todayStr(), initiatorId: req.session.userId, ...fields };
    db.get('requests').push(request).write();
  }

  chain.forEach((approverUserId, i) => {
    let status = 'waiting';
    if (i === 0) status = autoApproveFirst ? 'approved' : 'pending';
    else if (i === 1 && autoApproveFirst) status = 'pending';
    db.get('approvalSteps').push({
      id: uuid(), requestId: request.id, order: i + 1, approverUserId,
      status, date: status === 'approved' ? new Date().toISOString() : null,
      comment: status === 'approved' ? 'Автоматически: инициатор — ответственный по статье' : ''
    }).write();
  });

  if (!chain.length || allAutoApproved) {
    budget.postApprovedRequestToLedger(db, uuid, request, budgetLine);
  }

  res.json({ request, approverChain: chain });
}

function draftFieldsFromBody(req, existing) {
  const budgetLine = req.body.budgetLineId ? db.get('budgetLines').find({ id: req.body.budgetLineId }).value() : null;
  return {
    budgetLineId: req.body.budgetLineId || null,
    fundId: budgetLine ? budgetLine.fundId : null,
    accountId: req.body.accountId || null,
    amount: req.body.amount ? Number(req.body.amount) : null,
    counterparty: req.body.counterparty || '',
    purpose: req.body.purpose || '',
    comment: req.body.comment || '',
    attachmentFile: req.file
      ? { filename: req.file.filename, originalName: req.file.originalname }
      : (existing ? existing.attachmentFile : null),
    dueDate: req.body.dueDate || null,
    offBudget: req.body.offBudget === '1' || req.body.offBudget === 'true',
    offBudgetReason: req.body.offBudgetReason || ''
  };
}

router.post('/requests', requireLogin, upload.single('attachment'), (req, res) => {
  const isDraft = req.body.asDraft === '1' || req.body.asDraft === 'true';
  if (!isDraft) return finalizeSubmission(req, res, null);

  const counter = db.get('requestCounter').value() + 1;
  db.set('requestCounter', counter).write();
  const request = {
    id: uuid(), number: counter, date: budget.todayStr(), initiatorId: req.session.userId,
    status: 'draft', budgetWarning: null,
    ...draftFieldsFromBody(req, null)
  };
  db.get('requests').push(request).write();
  res.json({ request, approverChain: [] });
});

function findOwnDraft(req, res) {
  const request = db.get('requests').find({ id: req.params.id }).value();
  if (!request) { res.status(404).json({ error: 'Заявка не найдена' }); return null; }
  if (request.status !== 'draft') { res.status(400).json({ error: 'Это уже не черновик' }); return null; }
  if (request.initiatorId !== req.session.userId) { res.status(403).json({ error: 'Это не ваш черновик' }); return null; }
  return request;
}

// Сохранить изменения в черновике, не отправляя на согласование.
router.put('/requests/:id', requireLogin, upload.single('attachment'), (req, res) => {
  const request = findOwnDraft(req, res);
  if (!request) { removeUploadedFile(req.file); return; }
  if (req.file && request.attachmentFile) fs.unlink(path.join(UPLOADS_DIR, request.attachmentFile.filename), () => {});
  db.get('requests').find({ id: request.id }).assign(draftFieldsFromBody(req, request)).write();
  res.json({ request: db.get('requests').find({ id: request.id }).value() });
});

router.delete('/requests/:id', requireLogin, (req, res) => {
  const request = findOwnDraft(req, res);
  if (!request) return;
  if (request.attachmentFile) fs.unlink(path.join(UPLOADS_DIR, request.attachmentFile.filename), () => {});
  db.get('requests').remove({ id: request.id }).write();
  res.json({ ok: true });
});

// Отправить черновик на согласование — валидация и расчёт цепочки такие же,
// как при создании заявки целиком.
router.post('/requests/:id/submit', requireLogin, upload.single('attachment'), (req, res) => {
  const request = findOwnDraft(req, res);
  if (!request) { removeUploadedFile(req.file); return; }
  finalizeSubmission(req, res, request);
});

router.get('/requests/:id/attachment', requireLogin, (req, res) => {
  const r = db.get('requests').find({ id: req.params.id }).value();
  if (!r || !r.attachmentFile) return res.status(404).json({ error: 'Вложение не найдено' });
  const filePath = path.join(UPLOADS_DIR, r.attachmentFile.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Файл не найден' });
  res.download(filePath, r.attachmentFile.originalName);
});

router.post('/requests/:id/approve', requireLogin, (req, res) => {
  handleDecision(req, res, 'approved');
});

router.post('/requests/:id/reject', requireLogin, (req, res) => {
  const request = db.get('requests').find({ id: req.params.id }).value();
  if (request && request.status === 'approved') return rejectApprovedRequest(req, res, request);
  handleDecision(req, res, 'rejected');
});

// Финансовый директор (и админ) может отклонить уже утверждённую заявку —
// например, если ошибка обнаружилась после всех виз. Списание из фонда,
// проведённое при утверждении, снимается.
function rejectApprovedRequest(req, res, request) {
  const user = db.get('users').find({ id: req.session.userId }).value();
  const settings = db.get('settings').value() || {};
  const isCfo = user.role === 'admin' || user.id === settings.cfoUserId;
  if (!isCfo) return res.status(403).json({ error: 'Отклонить утверждённую заявку может только финансовый директор' });

  db.get('fundLedger').remove(e => e.refType === 'request' && e.refId === request.id).write();

  const steps = db.get('approvalSteps').filter({ requestId: request.id }).sortBy('order').value();
  const maxOrder = steps.length ? Math.max(...steps.map(s => s.order)) : 0;
  db.get('approvalSteps').push({
    id: uuid(), requestId: request.id, order: maxOrder + 1, approverUserId: user.id,
    status: 'rejected', date: new Date().toISOString(),
    comment: req.body.comment || 'Отклонена финансовым директором после утверждения'
  }).write();

  db.get('requests').find({ id: request.id }).assign({ status: 'rejected' }).write();
  res.json({ ok: true, status: 'rejected' });
}

function handleDecision(req, res, decision) {
  const request = db.get('requests').find({ id: req.params.id }).value();
  if (!request) return res.status(404).json({ error: 'Заявка не найдена' });
  if (request.status !== 'pending') return res.status(400).json({ error: 'Заявка уже обработана' });

  const steps = db.get('approvalSteps').filter({ requestId: request.id }).sortBy('order').value();
  const currentStep = steps.find(s => s.status === 'pending');
  if (!currentStep) return res.status(400).json({ error: 'Нет активного шага согласования' });
  const actingUser = db.get('users').find({ id: req.session.userId }).value();
  if (currentStep.approverUserId !== req.session.userId && actingUser.role !== 'admin') {
    return res.status(403).json({ error: 'Вы не являетесь согласующим на этом шаге' });
  }

  if (decision === 'rejected') {
    db.get('approvalSteps').find({ id: currentStep.id }).assign({
      status: 'rejected', date: new Date().toISOString(), comment: req.body.comment || ''
    }).write();
    db.get('requests').find({ id: request.id }).assign({ status: 'rejected' }).write();
    return res.json({ ok: true, status: 'rejected' });
  }

  const nextStep = steps.find(s => s.order === currentStep.order + 1);
  if (nextStep) {
    db.get('approvalSteps').find({ id: currentStep.id }).assign({
      status: 'approved', date: new Date().toISOString(), comment: req.body.comment || ''
    }).write();
    db.get('approvalSteps').find({ id: nextStep.id }).assign({ status: 'pending' }).write();
    return res.json({ ok: true, status: 'pending', nextApproverUserId: nextStep.approverUserId });
  }

  // Финальная виза — перед списанием ещё раз проверяем остаток фонда (он мог
  // измениться, пока заявка ждала согласования).
  const budgetLine = db.get('budgetLines').find({ id: request.budgetLineId }).value();
  const fundBal = budgetLine && budgetLine.fundId ? budget.fundBalance(db, budgetLine.fundId) : null;
  if (!request.offBudget && fundBal !== null && fundBal < Number(request.amount)) {
    return res.status(400).json({
      error: `Недостаточно средств в фонде для финального списания: остаток ${fundBal.toFixed(2)} руб., требуется ${Number(request.amount).toFixed(2)} руб.`
    });
  }

  db.get('approvalSteps').find({ id: currentStep.id }).assign({
    status: 'approved', date: new Date().toISOString(), comment: req.body.comment || ''
  }).write();
  db.get('requests').find({ id: request.id }).assign({ status: 'approved' }).write();
  if (budgetLine && budgetLine.fundId) {
    budget.postApprovedRequestToLedger(db, uuid, request, budgetLine);
  }
  res.json({ ok: true, status: 'approved' });
}

module.exports = router;
