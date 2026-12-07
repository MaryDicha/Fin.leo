const path = require('path');
const fs = require('fs');
const low = require('lowdb');
const FileSync = require('lowdb/adapters/FileSync');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const adapter = new FileSync(path.join(DATA_DIR, 'db.json'));
const db = low(adapter);

db.defaults({
  users: [],
  directions: [],       // направления доходов (Прямые продажи, Партнёрская сеть, ...)
  accounts: [],         // расчётные счета и касса
  accountLedger: [],    // движения по счетам/кассе
  revenueEntries: [],   // выручка по направлениям, по датам
  funds: [],            // код/название/groupType (revenue=ФП, margin=ФМ, adjusted=ФС)
  allocationRules: [],  // правила: фонд <- %, база берётся из groupType фонда
  fundLedger: [],       // начисления в фонды и списания из фондов
  fundOperations: [],   // операции с фондами: перемещение, прочий приход, прочий расход
  budgetLines: [],
  budgetPlans: [],
  approvalRules: [],
  requests: [],
  approvalSteps: [],
  requestCounter: 0,
  settings: { treasurerUserId: null, cfoUserId: null }
}).write();

if (db.get('users').isEmpty().value()) {
  db.get('users').push({
    id: uuid(),
    name: 'Администратор',
    login: 'admin',
    passwordHash: bcrypt.hashSync('admin', 10),
    role: 'admin',
    mustChangePassword: true
  }).write();
}

module.exports = { db, uuid };
