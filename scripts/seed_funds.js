const { db, uuid } = require('../server/db');

const today = new Date().toISOString().slice(0, 10);

function upsertDirection(name) {
  let d = db.get('directions').find({ name }).value();
  if (!d) { d = { id: uuid(), name }; db.get('directions').push(d).write(); }
  return d.id;
}

const DIRECTIONS = {
  'Партнерская сеть': upsertDirection('Партнерская сеть'),
  'Прямые продажи': upsertDirection('Прямые продажи'),
  'Франшиза': upsertDirection('Франшиза'),
  'Платформа ДО': upsertDirection('Платформа ДО'),
  'Проценты по депозитам': upsertDirection('Проценты по депозитам'),
  'Прочий доход': upsertDirection('Прочий доход')
};

function upsertFund({ code, name, groupType }) {
  let fund = db.get('funds').find({ code }).value();
  if (fund) {
    db.get('funds').find({ id: fund.id }).assign({ name, groupType }).write();
  } else {
    fund = { id: uuid(), code, name, groupType };
    db.get('funds').push(fund).write();
  }
  return db.get('funds').find({ code }).value();
}

function upsertRule(fundId, percent, directionId, effectiveFrom) {
  const dirKey = directionId || null;
  const existing = db.get('allocationRules').find({ fundId, directionId: dirKey, effectiveFrom }).value();
  const payload = { percent, directionId: dirKey };
  if (existing) {
    db.get('allocationRules').find({ id: existing.id }).assign(payload).write();
  } else {
    db.get('allocationRules').push({ id: uuid(), fundId, effectiveFrom, ...payload }).write();
  }
}

// ---- ФП: Фонды прямых расходов (revenue) ----
const fp01 = upsertFund({ code: 'ФП01', name: 'Фонд выплаты комиссии по агентским договорам', groupType: 'revenue' });
upsertRule(fp01.id, 0.505, DIRECTIONS['Партнерская сеть'], today);

// ФП02 наполняется от двух направлений сразу — два отдельных правила по одному
// фонду, каждое со своим направлением и собственной историей версий.
const fp02 = upsertFund({ code: 'ФП02', name: 'Фонд организации образовательных услуг', groupType: 'revenue' });
upsertRule(fp02.id, 0.047, DIRECTIONS['Прямые продажи'], today);
upsertRule(fp02.id, 0.047, DIRECTIONS['Партнерская сеть'], today);

const fp03 = upsertFund({ code: 'ФП03', name: 'Фонд развития франшизы', groupType: 'revenue' });
upsertRule(fp03.id, 1.0, DIRECTIONS['Франшиза'], today);

// Налоги с выручки считаются от общего Дохода, а не от одного направления.
const fp04 = upsertFund({ code: 'ФП04', name: 'Фонд оплаты налогов с выручки', groupType: 'revenue' });
upsertRule(fp04.id, 0.032, null, today);

const fp05 = upsertFund({ code: 'ФП05', name: 'Фонд оплаты бонусов ЛПР', groupType: 'revenue' });
upsertRule(fp05.id, 0.018, DIRECTIONS['Прямые продажи'], today);

const fp09 = upsertFund({ code: 'ФП09', name: 'Фонд создания и продвижения платформы ДО', groupType: 'revenue' });
upsertRule(fp09.id, 1.0, DIRECTIONS['Платформа ДО'], today);

// ФМ06 исторически относится к фондам прямых расходов, несмотря на код (как и ФС01
// наоборот относится к марже) — формируется 100% от двух направлений дохода.
const fm06 = upsertFund({ code: 'ФМ06', name: 'Резервный фонд', groupType: 'revenue' });
upsertRule(fm06.id, 1.0, DIRECTIONS['Проценты по депозитам'], today);
upsertRule(fm06.id, 1.0, DIRECTIONS['Прочий доход'], today);

// ---- ФМ: Фонды маржинального дохода (margin) — % от Маржи, направление не нужно ----
const marginFunds = [
  ['ФМ01', 'Фонд маркетинга', 0.003],
  ['ФМ03', 'Фонд оплаты налогов с ФОТ', 0.07],
  ['ФМ14', 'Фонд оплаты налогов ИП', 0.017],
  ['ФМ05', 'Фонд оплаты труда', 0.375],
  ['ФМ25', 'Фонд погашения кредита', 0.04],
  ['ФМ04', 'Фонд управления', 0.15],
  ['ФМ07', 'Инвестиционный фонд', 0.21],
  ['ФМ30', 'Фонд аренды и содержания помещения', 0.037]
];
marginFunds.forEach(([code, name, percent]) => {
  const f = upsertFund({ code, name, groupType: 'margin' });
  upsertRule(f.id, percent, null, today);
});
// ФС01 исторически относится к группе маржинального дохода, несмотря на код.
const fs01 = upsertFund({ code: 'ФС01', name: 'Фонд программного обеспечения', groupType: 'margin' });
upsertRule(fs01.id, 0.046, null, today);

// ---- ФС: Фонды из скорректированного дохода (adjusted) — % от Скорр.дохода, должны давать 100% ----
const adjustedFunds = [
  ['ФС03', 'Фонд приобретения оборудования', 0.02],
  ['ФС04', 'Фонд офисных расходов', 0.27],
  ['ФС05', 'Фонд обучения персонала', 0.0],
  ['ФС06', 'Фонд сопровождения организации', 0.525],
  ['ФС08', 'Фонд продвижения', 0.115],
  ['ФС10', 'Фонд корпоративных расходов', 0.07]
];
adjustedFunds.forEach(([code, name, percent]) => {
  const f = upsertFund({ code, name, groupType: 'adjusted' });
  upsertRule(f.id, percent, null, today);
});

console.log('Готово. Всего фондов:', db.get('funds').value().length);
console.log('Всего правил:', db.get('allocationRules').value().length);
